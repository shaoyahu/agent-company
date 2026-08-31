import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  CliHarnessExecutor,
  MAX_HARNESS_OUTPUT_CHARS,
  tokenizeArgs,
  type HarnessExecutionRequest,
} from '../../src/execution/harnessExecutor.js';
import type {
  ApprovalRequestInput,
} from '../../src/execution/approvalBroker.js';
import type { ExecutionRecorder } from '../../src/execution/executionRecorder.js';
import type {
  ExecutionPermission,
  PermissionDecision,
} from '../../src/execution/model.js';
import type { StoredCustomTool } from '../../src/store/customTools.js';
import type { AgentConfig } from '../../src/types/company.js';

interface RecordedEvent {
  runId: string;
  type: string;
  payload: Record<string, unknown>;
}

const temporaryPaths: string[] = [];

afterEach(() => {
  for (const path of temporaryPaths.reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
  temporaryPaths.length = 0;
});

function makeTemp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

function makeWorktree(): string {
  const path = join(makeTemp('agent-company-harness-'), 'worktree');
  mkdirSync(path);
  return realpathSync(path);
}

function makeAgent(over: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-1',
    name: '开发 Agent',
    department: 'dev',
    role: 'worker',
    llm: 'provider-1',
    systemPrompt: '',
    tools: [],
    executor: 'cli',
    cliTool: 'test-cli',
    cliModel: 'test-model',
    ...over,
  };
}

function makeTool(
  over: Partial<StoredCustomTool['config']> & {
    name?: string;
    enabled?: boolean;
  } = {},
): StoredCustomTool {
  return {
    id: 'tool-1',
    name: over.name ?? 'test-cli',
    type: 'cli',
    description: '测试 CLI',
    enabled: over.enabled ?? true,
    createdAt: 1,
    updatedAt: 1,
    config: {
      command: '/bin/sh',
      argsTemplate: '-c "printf harness-ok"',
      timeoutMs: 5_000,
      ...over,
    },
  };
}

function makeRecorder(events: RecordedEvent[]): Pick<ExecutionRecorder, 'append'> {
  return {
    append(runId, type, payload) {
      events.push({ runId, type, payload });
      return {} as never;
    },
  };
}

function makeRequest(
  worktreePath: string,
  over: Partial<HarnessExecutionRequest> = {},
): HarnessExecutionRequest {
  return {
    runId: 'run-1',
    projectId: 'p1',
    taskId: 't1',
    worktreePath,
    prompt: '修复测试',
    agent: makeAgent(),
    permissionSnapshot: {
      'workspace.read': 'allow',
      'workspace.write': 'allow',
      'command.general': 'allow',
      'network.harness': 'allow',
    } as Record<ExecutionPermission, PermissionDecision>,
    verificationCommands: [],
    signal: new AbortController().signal,
    ...over,
  };
}

function makeExecutor(
  worktreePath: string,
  tool: StoredCustomTool,
  events: RecordedEvent[] = [],
  over: {
    terminationGraceMs?: number;
    terminationCleanupMs?: number;
    approvalBroker?: {
      request(
        input: ApprovalRequestInput,
        signal: AbortSignal,
      ): Promise<PermissionDecision>;
    };
  } = {},
): CliHarnessExecutor {
  return new CliHarnessExecutor({
    managedWorktreePath: worktreePath,
    recorder: makeRecorder(events),
    toolLookup: (name) => name === tool.name ? tool : null,
    terminationGraceMs: over.terminationGraceMs ?? 100,
    terminationCleanupMs: over.terminationCleanupMs,
    approvalBroker: over.approvalBroker,
  });
}

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待测试路径超时: ${path}`);
}

async function waitForPid(path: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(path)) {
      const pid = Number(readFileSync(path, 'utf8').trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待测试 PID 超时: ${path}`);
}

function assertProcessGroupMissing(pid: number): void {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  assert.fail(`execute 返回时进程组 ${pid} 仍存在`);
}

test('CLI Harness 使用显式 Executor ID 作为权限作用域', () => {
  const worktreePath = makeWorktree();
  const executor = new CliHarnessExecutor({
    executorId: 'cli-tool-1',
    managedWorktreePath: worktreePath,
    recorder: makeRecorder([]),
    toolLookup: () => makeTool(),
  });
  assert.equal(executor.id, 'cli-tool-1');
});

test('CLI Harness 只在精确受管 worktree 中运行并使用最小环境', async () => {
  const worktreePath = makeWorktree();
  const events: RecordedEvent[] = [];
  const secretKeys = {
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    GIT_DIR: process.env.GIT_DIR,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };
  Object.assign(process.env, {
    AWS_SECRET_ACCESS_KEY: 'host-aws-secret',
    GIT_DIR: '/tmp/attacker-git-dir',
    NODE_OPTIONS: '--require=/tmp/attacker.cjs',
  });
  const tool = makeTool({
    argsTemplate:
      '-c "printf \'%s|%s|%s|%s|%s\' \\"$PWD\\" \\"$AWS_SECRET_ACCESS_KEY\\" \\"$GIT_DIR\\" \\"$EXPLICIT_VALUE\\" \\"$TOOL_SECRET\\""',
    env: {
      EXPLICIT_VALUE: 'configured-value',
      TOOL_SECRET: 'configured-secret',
    },
  });

  try {
    const result = await makeExecutor(worktreePath, tool, events).execute(
      makeRequest(worktreePath),
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, null);
    assert.equal(
      result.stdout,
      `${worktreePath}|||configured-value|configured-secret`,
    );
    assert.equal(result.stderr, '');
    assert.equal(result.truncated, false);
    assert.equal(result.enforcement['workspace.write'], 'audited');
    assert.equal(result.enforcement['command.general'], 'audited');
    assert.equal(
      Object.values(result.enforcement).includes('enforced'),
      false,
    );

    const commandEvent = events.find((event) => event.type === 'command');
    assert.deepEqual(commandEvent?.payload.configuredEnv, {
      EXPLICIT_VALUE: '***',
      TOOL_SECRET: '***',
    });
    assert.doesNotMatch(JSON.stringify(events), /configured-secret|host-aws-secret/);
    assert.ok(events.some(
      (event) => event.type === 'log'
        && event.payload.stream === 'stdout'
        && String(event.payload.text).includes(worktreePath),
    ));
  } finally {
    for (const [key, value] of Object.entries(secretKeys)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('CLI Harness 在 Recorder 写入前脱敏工具环境值，但结果保留真实输出', async () => {
  const worktreePath = makeWorktree();
  const events: RecordedEvent[] = [];
  const tool = makeTool({
    argsTemplate: '-c "printf \\"$TOOL_SECRET\\""',
    env: { TOOL_SECRET: 'configured-secret' },
  });

  const result = await makeExecutor(worktreePath, tool, events).execute(
    makeRequest(worktreePath),
  );

  assert.equal(result.stdout, 'configured-secret');
  assert.doesNotMatch(JSON.stringify(events), /configured-secret/);
  assert.match(JSON.stringify(events), /\*\*\*/);
});

test('CLI Harness 对跨 stdout chunk 的工具环境值做完整脱敏', async () => {
  const worktreePath = makeWorktree();
  const events: RecordedEvent[] = [];
  const tool = makeTool({
    argsTemplate:
      '-c "printf sensitive-; sleep 0.05; printf value-1234"',
    env: { TOOL_SECRET: 'sensitive-value-1234' },
  });

  const result = await makeExecutor(worktreePath, tool, events).execute(
    makeRequest(worktreePath),
  );
  const recordedOutput = events
    .filter((event) => event.type === 'log')
    .map((event) => String(event.payload.text))
    .join('');

  assert.equal(result.stdout, 'sensitive-value-1234');
  assert.equal(recordedOutput, '***');
});

test('CLI Harness 拒绝非受管路径和指向受管路径的符号链接', async () => {
  const worktreePath = makeWorktree();
  const outside = makeTemp('agent-company-harness-outside-');
  const link = join(makeTemp('agent-company-harness-link-'), 'worktree-link');
  symlinkSync(worktreePath, link);
  const executor = makeExecutor(worktreePath, makeTool());

  await assert.rejects(
    () => executor.execute(makeRequest(outside)),
    /不是受管 worktree/,
  );
  await assert.rejects(
    () => executor.execute(makeRequest(link)),
    /不是受管 worktree|符号链接/,
  );
});

test('CLI Harness 拒绝构造后被替换的受管 worktree', async () => {
  const worktreePath = makeWorktree();
  const executor = makeExecutor(worktreePath, makeTool());
  const moved = `${worktreePath}-moved`;
  renameSync(worktreePath, moved);
  mkdirSync(worktreePath);

  await assert.rejects(
    () => executor.execute(makeRequest(worktreePath)),
    /受管 worktree 已变化/,
  );
});

test('CLI Harness 拒绝非对象请求并返回中文错误', async () => {
  const worktreePath = makeWorktree();
  const executor = makeExecutor(worktreePath, makeTool());

  for (const request of [undefined, null, '', [], 1]) {
    await assert.rejects(
      () => executor.execute(request as never),
      /CLI Harness 请求不合法/,
    );
  }
});

test('CLI Harness 拒绝非法终止期限和 ApprovalBroker', () => {
  const worktreePath = makeWorktree();
  const base = {
    managedWorktreePath: worktreePath,
    recorder: makeRecorder([]),
    toolLookup: () => makeTool(),
  };
  const invalidDurations = [
    null,
    '',
    0,
    -1,
    1.5,
    30_001,
  ];
  for (const terminationCleanupMs of invalidDurations) {
    assert.throws(
      () => new CliHarnessExecutor({
        ...base,
        terminationCleanupMs: terminationCleanupMs as never,
      }),
      /终止清理期限/,
    );
  }
  for (const terminationGraceMs of invalidDurations) {
    assert.throws(
      () => new CliHarnessExecutor({
        ...base,
        terminationGraceMs: terminationGraceMs as never,
      }),
      /终止宽限期/,
    );
  }
  for (const approvalBroker of [null, '', {}, { request: true }]) {
    assert.throws(
      () => new CliHarnessExecutor({
        ...base,
        approvalBroker: approvalBroker as never,
      }),
      /ApprovalBroker 不合法/,
    );
  }
});

test('CLI Harness 逐 token 拒绝全部 sandbox 和权限绕过形式', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    'exec --dangerously-bypass-approvals-and-sandbox',
    'exec --dangerously-skip-permissions',
    'exec --yolo',
    'exec -y',
    'exec --sandbox danger-full-access',
    'exec --sandbox=danger-full-access',
    'exec --permission-mode bypassPermissions',
    'exec --permission-mode=bypassPermissions',
    'exec --permission-mode bypass-permissions',
    'exec --permission-mode=bypass-permissions',
    'exec --permission-mode bypass_permissions',
    'exec --permission-mode=bypass_permissions',
  ]) {
    const tool = makeTool({
      argsTemplate,
    });
    const executor = makeExecutor(worktreePath, tool);
    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath)),
      /拒绝.*sandbox|权限绕过/,
      argsTemplate,
    );
  }
});

test('CLI Harness 拒绝 dangerously-bypass-hook-trust 的等号和大小写变体', async () => {
  const worktreePath = makeWorktree();
  const markerPath = join(worktreePath, 'spawned');
  for (const dangerousFlag of [
    '--dangerously-bypass-hook-trust',
    '--dangerously-bypass-hook-trust=true',
    '--DANGEROUSLY-BYPASS-HOOK-TRUST',
    '--Dangerously-Bypass-Hook-Trust=TRUE',
  ]) {
    const executor = makeExecutor(worktreePath, makeTool({
      argsTemplate: `-c "touch '${markerPath}'" harness ${dangerousFlag}`,
    }));

    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath)),
      /拒绝.*sandbox|权限绕过/,
      dangerousFlag,
    );
    assert.equal(existsSync(markerPath), false, `${dangerousFlag} 不得触发 spawn`);
  }
});

test('CLI Harness 拒绝紧凑 -sVALUE sandbox 参数', async () => {
  const worktreePath = makeWorktree();
  for (const compactSandbox of [
    '-sdanger-full-access',
    '-sread-only',
  ]) {
    const executor = makeExecutor(
      worktreePath,
      makeTool({ argsTemplate: `exec ${compactSandbox}` }),
    );

    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath)),
      /拒绝.*sandbox|权限绕过/,
      compactSandbox,
    );
  }
});

test('trae-cli 保留分离 -s VALUE 和 --sandbox=VALUE 的安全 sandbox 参数', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    'exec -s read-only',
    'exec --sandbox=workspace-write',
  ]) {
    const tool = makeTool({
      name: 'trae-cli',
      command: '/bin/echo',
      argsTemplate,
    });
    const result = await makeExecutor(worktreePath, tool).execute(
      makeRequest(worktreePath, {
        agent: makeAgent({ cliTool: 'trae-cli' }),
      }),
    );

    assert.equal(result.exitCode, 0, argsTemplate);
    assert.deepEqual(result.args, tokenizeArgs(argsTemplate), argsTemplate);
  }
});

test('CLI Harness 逐 token 拒绝工作目录和额外目录覆盖', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    'exec --add-dir /tmp',
    'exec --add-dir=/tmp',
    'exec --cd /tmp',
    'exec --cd=/tmp',
    'exec --cwd /tmp',
    'exec --cwd=/tmp',
    'exec -C /tmp',
    'exec -C=/tmp',
    'exec -C/tmp',
    'exec --directory /tmp',
    'exec --directory=/tmp',
  ]) {
    const executor = makeExecutor(worktreePath, makeTool({ argsTemplate }));
    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath)),
      /拒绝.*目录覆盖/,
      argsTemplate,
    );
  }
});

test('CLI Harness 不把普通 prompt 中的参数文本误判为 CLI 参数', async () => {
  const worktreePath = makeWorktree();
  const executor = makeExecutor(worktreePath, makeTool({
    command: '/bin/echo',
    argsTemplate: '{{prompt}}',
  }));
  const prompt = [
    '-y',
    '-sdanger-full-access',
    '--dangerously-bypass-hook-trust=true',
    '--cwd',
    '/tmp',
    '-C/tmp',
    '--add-dir=/tmp',
  ].join(' ');

  const result = await executor.execute(makeRequest(worktreePath, {
    prompt,
  }));

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.args, [prompt]);
  assert.equal(result.stdout, `${prompt}\n`);
});

test('trae-cli 的 sandbox 补全不受纯 prompt token 内容影响', async () => {
  const worktreePath = makeWorktree();
  const tool = makeTool({
    name: 'trae-cli',
    command: '/bin/echo',
    argsTemplate: 'exec {{prompt}}',
  });
  const result = await makeExecutor(worktreePath, tool).execute(
    makeRequest(worktreePath, {
      agent: makeAgent({ cliTool: 'trae-cli' }),
      prompt: '--sandbox=read-only',
    }),
  );

  assert.deepEqual(result.args, [
    'exec',
    '--sandbox=read-only',
    '--sandbox',
    'workspace-write',
  ]);
});

test('CLI Harness 拒绝把 placeholder 嵌入危险 option 或 value', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    '--{{prompt}}',
    '--sandbox={{prompt}}',
    '--sandbox {{prompt}}',
    '--permission-mode={{model}}',
    '--permission-mode {{model}}',
    '--dangerously-bypass-approvals-and-sandbox={{prompt}}',
    '-y={{prompt}}',
    '--cwd={{prompt}}',
    '--cwd {{prompt}}',
  ]) {
    const executor = makeExecutor(worktreePath, makeTool({ argsTemplate }));
    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath, {
        prompt: 'danger-full-access',
      })),
      /占位符.*危险|拒绝.*目录覆盖/,
      argsTemplate,
    );
  }
});

test('CLI Harness 只放行指向受管 worktree 的精确 cwd 模板', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    '-c "printf \\"$PWD\\"" --cwd {{cwd}}',
    '-c "printf \\"$PWD\\"" --cwd={{cwd}}',
    '-c "printf \\"$PWD\\"" --cd {{cwd}}',
    '-c "printf \\"$PWD\\"" -C {{cwd}}',
  ]) {
    const result = await makeExecutor(
      worktreePath,
      makeTool({ argsTemplate }),
    ).execute(makeRequest(worktreePath));

    assert.equal(result.exitCode, 0, argsTemplate);
    assert.equal(result.stdout, worktreePath, argsTemplate);
    assert.ok(result.args.includes(worktreePath)
      || result.args.includes(`--cwd=${worktreePath}`), argsTemplate);
  }
});

test('CLI Harness 拒绝非精确 cwd 模板、其他 placeholder 和额外目录', async () => {
  const worktreePath = makeWorktree();
  for (const argsTemplate of [
    '--cwd /tmp',
    '--cwd={cwd}',
    '--cwd {{prompt}}',
    '--cwd={{prompt}}',
    '--cd={{cwd}}',
    '-C={{cwd}}',
    '-C/tmp',
    '-C{{cwd}}',
    '--directory {{cwd}}',
    '--add-dir {{cwd}}',
  ]) {
    const executor = makeExecutor(worktreePath, makeTool({ argsTemplate }));
    await assert.rejects(
      () => executor.execute(makeRequest(worktreePath)),
      /拒绝.*目录覆盖/,
      argsTemplate,
    );
  }
});

test('CLI Harness 对每项启动必需权限的 deny 都在 spawn 前拒绝', async () => {
  const worktreePath = makeWorktree();
  const markerPath = join(worktreePath, 'spawned');
  const requiredPermissions = [
    'workspace.read',
    'workspace.write',
    'command.general',
    'network.harness',
  ] as const satisfies readonly ExecutionPermission[];

  for (const permission of requiredPermissions) {
    const executor = makeExecutor(worktreePath, makeTool({
      argsTemplate: `-c "touch '${markerPath}'"`,
    }));
    const request = makeRequest(worktreePath);
    request.permissionSnapshot = {
      ...request.permissionSnapshot,
      [permission]: 'deny',
    };

    await assert.rejects(
      () => executor.execute(request),
      new RegExp(`权限 ${permission} 未授权`),
    );
    assert.equal(existsSync(markerPath), false, `${permission}=deny 时不得 spawn`);
  }
});

test('CLI Harness 对 ask 通过 broker 请求一次授权后执行', async () => {
  const worktreePath = makeWorktree();
  const calls: Array<{
    input: ApprovalRequestInput;
    signal: AbortSignal;
  }> = [];
  const startedAt = Date.now();
  const broker = {
    async request(input: ApprovalRequestInput, signal: AbortSignal) {
      calls.push({ input, signal });
      return 'allow' as const;
    },
  };
  const request = makeRequest(worktreePath, {
    permissionSnapshot: {
      ...makeRequest(worktreePath).permissionSnapshot,
      'command.general': 'ask',
    },
  });

  const result = await makeExecutor(worktreePath, makeTool(), [], {
    approvalBroker: broker,
  }).execute(request);

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.signal, request.signal);
  assert.equal(calls[0]?.input.runId, request.runId);
  assert.equal(calls[0]?.input.permission, 'command.general');
  assert.deepEqual(calls[0]?.input.operation, {
    runId: request.runId,
    executorId: 'cli',
    permission: 'command.general',
  });
  assert.ok(calls[0]!.input.expiresAt >= startedAt + 5 * 60_000);
  assert.ok(calls[0]!.input.expiresAt <= Date.now() + 5 * 60_000);
});

test('CLI Harness 对 broker deny 拒绝执行且不 spawn', async () => {
  const worktreePath = makeWorktree();
  const markerPath = join(worktreePath, 'spawned');
  let calls = 0;
  const request = makeRequest(worktreePath, {
    permissionSnapshot: {
      ...makeRequest(worktreePath).permissionSnapshot,
      'workspace.write': 'ask',
    },
  });

  await assert.rejects(
    () => makeExecutor(worktreePath, makeTool({
      argsTemplate: `-c "touch '${markerPath}'"`,
    }), [], {
      approvalBroker: {
        async request() {
          calls += 1;
          return 'deny';
        },
      },
    }).execute(request),
    /权限 workspace\.write 的授权被拒绝/,
  );
  assert.equal(calls, 1);
  assert.equal(existsSync(markerPath), false);
});

test('CLI Harness 等待 ask 授权时响应 abort 且不 spawn', async () => {
  const worktreePath = makeWorktree();
  const markerPath = join(worktreePath, 'spawned');
  const controller = new AbortController();
  let calls = 0;
  const request = makeRequest(worktreePath, {
    signal: controller.signal,
    permissionSnapshot: {
      ...makeRequest(worktreePath).permissionSnapshot,
      'network.harness': 'ask',
    },
  });
  const pending = makeExecutor(worktreePath, makeTool({
    argsTemplate: `-c "touch '${markerPath}'"`,
  }), [], {
    approvalBroker: {
      request(_input, signal) {
        calls += 1;
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('运行已取消')),
            { once: true },
          );
        });
      },
    },
  }).execute(request);

  await Promise.resolve();
  controller.abort();

  await assert.rejects(() => pending, /运行已取消/);
  assert.equal(calls, 1);
  assert.equal(existsSync(markerPath), false);
});

test('CLI Harness 无 broker 时明确拒绝 ask', async () => {
  const worktreePath = makeWorktree();
  const request = makeRequest(worktreePath, {
    permissionSnapshot: {
      ...makeRequest(worktreePath).permissionSnapshot,
      'workspace.read': 'ask',
    },
  });

  await assert.rejects(
    () => makeExecutor(worktreePath, makeTool()).execute(request),
    /权限 workspace\.read 需要授权，但未配置 ApprovalBroker/,
  );
});

test('CLI Harness 分块记录 stdout/stderr，保留 OAuth URL 且总输出有界', async () => {
  const worktreePath = makeWorktree();
  const events: RecordedEvent[] = [];
  const tool = makeTool({
    argsTemplate:
      '-c "printf \'open https://example.com/device?code=ABCD \'; printf \'stderr-detail \' >&2; yes x | head -c 80000"',
  });

  const result = await makeExecutor(worktreePath, tool, events).execute(
    makeRequest(worktreePath),
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.oauthUrl, 'https://example.com/device?code=ABCD');
  assert.equal(result.truncated, true);
  assert.ok(
    result.stdout.length + result.stderr.length <= MAX_HARNESS_OUTPUT_CHARS,
  );
  assert.match(result.stderr, /stderr-detail/);
  const logs = events.filter((event) => event.type === 'log');
  assert.ok(logs.some((event) => event.payload.stream === 'stdout'));
  assert.ok(logs.some((event) => event.payload.stream === 'stderr'));
  assert.ok(logs.some((event) => event.payload.truncated === true));
});

test('CLI Harness 能从多个 stdout chunk 拼出完整 OAuth URL', async () => {
  const worktreePath = makeWorktree();
  const tool = makeTool({
    argsTemplate:
      '-c "printf https://example.com/dev; sleep 0.05; printf \'ice?code=ABCD \'"',
  });

  const result = await makeExecutor(worktreePath, tool).execute(
    makeRequest(worktreePath),
  );

  assert.equal(result.oauthUrl, 'https://example.com/device?code=ABCD');
});

test('CLI Harness 保留非零退出码、stdout 和 stderr', async () => {
  const worktreePath = makeWorktree();
  const tool = makeTool({
    argsTemplate: '-c "printf out; printf err >&2; exit 7"',
  });

  const result = await makeExecutor(worktreePath, tool).execute(
    makeRequest(worktreePath),
  );

  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
});

test('CLI Harness 保留真实终止 signal', async () => {
  const worktreePath = makeWorktree();
  const tool = makeTool({
    argsTemplate: '-c "printf before-signal; kill -TERM $$"',
  });

  const result = await makeExecutor(worktreePath, tool).execute(
    makeRequest(worktreePath),
  );

  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.stdout, 'before-signal');
});

test('CLI Harness 超时后终止整个进程组，SIGTERM 宽限期后发送 SIGKILL', async () => {
  const worktreePath = makeWorktree();
  const pidFile = join(worktreePath, 'group.pid');
  const tool = makeTool({
    argsTemplate:
      `-c "trap '' TERM; echo $$ > '${pidFile}'; /bin/sh -c 'trap \\"\\" TERM; while :; do :; done' & while :; do :; done"`,
    timeoutMs: 300,
  });

  const result = await makeExecutor(worktreePath, tool, [], {
    terminationGraceMs: 80,
  }).execute(makeRequest(worktreePath));

  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'SIGKILL');
  const groupId = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(groupId));
  assertProcessGroupMissing(groupId);
});

test('CLI Harness Abort 会终止整个进程组并在有界宽限期后升级 SIGKILL', async () => {
  const worktreePath = makeWorktree();
  const pidFile = join(worktreePath, 'abort-group.pid');
  const controller = new AbortController();
  const tool = makeTool({
    argsTemplate:
      `-c "trap '' TERM; echo $$ > '${pidFile}'; /bin/sh -c 'trap \\"\\" TERM; while :; do :; done' & while :; do :; done"`,
    timeoutMs: 5_000,
  });
  const pending = makeExecutor(worktreePath, tool, [], {
    terminationGraceMs: 50,
  }).execute(makeRequest(worktreePath, { signal: controller.signal }));
  await waitForPath(pidFile);

  controller.abort();
  const result = await pending;

  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'SIGKILL');
  const groupId = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(groupId));
  assertProcessGroupMissing(groupId);
});

test('CLI Harness 组长收到 TERM 退出后仍等待并清理忽略 TERM 的后代', async () => {
  const worktreePath = makeWorktree();
  const leaderPidFile = join(worktreePath, 'leader.pid');
  const descendantPidFile = join(worktreePath, 'descendant.pid');
  const heartbeatFile = join(worktreePath, 'heartbeat');
  const controller = new AbortController();
  const tool = makeTool({
    argsTemplate:
      `-c "trap 'exit 0' TERM; echo $$ > '${leaderPidFile}'; `
      + `/bin/sh -c 'trap \\"\\" TERM; echo $$ > \\"${descendantPidFile}\\"; `
      + `while :; do echo x >> \\"${heartbeatFile}\\"; sleep 0.02; done' `
      + '>/dev/null 2>&1 & while :; do :; done"',
    timeoutMs: 5_000,
  });
  const terminationGraceMs = 80;
  const pending = makeExecutor(worktreePath, tool, [], {
    terminationGraceMs,
  }).execute(makeRequest(worktreePath, { signal: controller.signal }));
  await waitForPath(descendantPidFile);
  await waitForPath(heartbeatFile);
  const groupId = await waitForPid(leaderPidFile);

  try {
    const abortedAt = Date.now();
    controller.abort();
    const result = await pending;

    assert.ok(
      Date.now() - abortedAt >= terminationGraceMs,
      'execute 必须等待 SIGKILL 升级完成',
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, null);
    assertProcessGroupMissing(groupId);
  } finally {
    try {
      process.kill(-groupId, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
});

test('CLI Harness 清理期限内进程组仍存在时返回真实错误', async () => {
  const worktreePath = makeWorktree();
  const originalKill = process.kill;
  let killedGroup: number | undefined;
  const tool = makeTool({
    argsTemplate: '-c "trap \'\' TERM; while :; do :; done"',
    timeoutMs: 300,
  });
  (process as { kill: typeof process.kill }).kill = ((
    pid: number,
    signal?: number | NodeJS.Signals,
  ) => {
    if (signal === 0 && pid === killedGroup) return true;
    const result = originalKill(pid, signal);
    if (signal === 'SIGKILL' && pid < 0) killedGroup = pid;
    return result;
  }) as typeof process.kill;

  try {
    await assert.rejects(
      () => makeExecutor(worktreePath, tool, [], {
        terminationGraceMs: 40,
        terminationCleanupMs: 50,
      }).execute(makeRequest(worktreePath)),
      /CLI 进程组 \d+ 在清理期限内未终止/,
    );
  } finally {
    (process as { kill: typeof process.kill }).kill = originalKill;
    if (killedGroup !== undefined) {
      try {
        originalKill(killedGroup, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
});

test('通用 CLI Harness 不依据工具名称或参数伪造 delegated 能力', async () => {
  const worktreePath = makeWorktree();
  const tool = makeTool({
    name: 'trae-cli',
    argsTemplate: '-c "printf audited" harness --sandbox workspace-write',
  });

  const result = await makeExecutor(worktreePath, tool).execute(
    makeRequest(worktreePath, {
      agent: makeAgent({ cliTool: 'trae-cli' }),
    }),
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'audited');
  assert.deepEqual(
    new Set(Object.values(result.enforcement)),
    new Set(['audited']),
  );
});
