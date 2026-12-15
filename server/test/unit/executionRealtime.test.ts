import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  ExecutionRealtime,
  type ExecutionRealtimeEvent,
} from '../../src/execution/realtime.js';
import {
  toPublicApproval,
  toPublicExecutionEvent,
  toPublicExecutionRun,
} from '../../src/execution/executionDtos.js';
import { ExecutionRunRepo, RepositoryBindingRepo } from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import { getDB } from '../../src/store/db.js';
import { PATH_REDACTION_VECTORS } from '../../../test/fixtures/executionSafetyVectors.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dir: string;
let path: string;

before(() => {
  ({ dir, path } = freshDB());
});

after(() => {
  cleanupDB(dir, path);
});

beforeEach(() => {
  truncateAll();
  getDB().exec('DELETE FROM projects');
  new ProjectRepo().create({
    id: 'p1',
    title: '实时事件测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  new RepositoryBindingRepo().create({
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: '/Users/private/source',
    repositoryIdentity: 'identity-1',
  });
});

function seedRun() {
  return new ExecutionRunRepo().create({
    id: 'run-1',
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'binding-1',
    idempotencyKey: 'task:secret-attempt',
    baseCommit: 'a'.repeat(40),
    managedBranch: 'agent/p1/run-1',
    worktreePath: '/Users/private/worktrees/p1/run-1',
    status: 'running',
    permissionSnapshot: {
      'workspace.read': 'allow',
    },
    reviewStatus: 'pending',
  });
}

test('ExecutionRealtime 广播显式运行 DTO，不包含内部路径、幂等键和权限快照', () => {
  const runs = new ExecutionRunRepo();
  const realtime = new ExecutionRealtime({ runs });
  const received: ExecutionRealtimeEvent[] = [];
  realtime.subscribe((event) => received.push(event));

  realtime.executionUpdated({
    ...seedRun(),
    error: 'secret-token at /Users/private/worktrees/p1/run-1',
  });

  assert.deepEqual(received, [{
    type: 'execution_updated',
    run: {
      id: 'run-1',
      projectId: 'p1',
      workflowNodeId: 'node-dev',
      agentId: 'agent-dev',
      executorId: 'claude-code',
      baseCommit: 'a'.repeat(40),
      managedBranch: 'agent/p1/run-1',
      status: 'running',
      reviewStatus: 'pending',
      cleanupStatus: 'pending',
      startedAt: undefined,
      completedAt: undefined,
      createdAt: received[0]?.type === 'execution_updated'
        ? received[0].run.createdAt
        : 0,
      updatedAt: received[0]?.type === 'execution_updated'
        ? received[0].run.updatedAt
        : 0,
    },
  }]);
  const serialized = JSON.stringify(received);
  assert.doesNotMatch(serialized, /worktreePath|idempotencyKey|permissionSnapshot|error/);
  assert.doesNotMatch(serialized, /secret-token/);
  assert.doesNotMatch(serialized, /\/Users\/private/);
});

test('ExecutionRealtime 按 event type 白名单重建 payload 并清理敏感 key 和绝对路径', () => {
  const runs = new ExecutionRunRepo();
  seedRun();
  const realtime = new ExecutionRealtime({ runs });
  const received: ExecutionRealtimeEvent[] = [];
  realtime.subscribe((event) => received.push(event));

  realtime.executionEvent({
    id: 'event-1',
    executionRunId: 'run-1',
    sequence: 7,
    type: 'log',
    payload: {
      chunk: '失败于 /Users/private/worktrees/p1/run-1/src/index.ts:12',
      text: '读取 file:///Users/private/source/.env 后失败',
      stream: 'stderr',
      truncated: false,
      windows: '失败于 C:\\Users\\private\\worktrees\\p1\\run-1\\src\\index.ts',
      cwd: '/Users/private/worktrees/p1/run-1',
      accessKey: 'ak-secret',
      apiKey: 'sk-secret',
      authorization: 'Bearer private',
      cookie: 'session=private',
      error: 'raw stack',
      password: 'password-secret',
      secret: 'plain-secret',
      nested: { token: 'secret-token', path: 'src/index.ts' },
      unexpected: '必须丢弃',
    },
    truncated: false,
    createdAt: 20,
  });

  assert.deepEqual(received, [{
    type: 'execution_event',
    projectId: 'p1',
    runId: 'run-1',
    event: {
      id: 'event-1',
      executionRunId: 'run-1',
      sequence: 7,
      type: 'log',
      payload: {
        chunk: '失败于 [本机路径已隐藏]:12',
        text: '读取 [本机路径已隐藏] 后失败',
        stream: 'stderr',
        truncated: false,
      },
      truncated: false,
      createdAt: 20,
    },
  }]);
  assert.doesNotMatch(
    JSON.stringify(received),
    /accessKey|apiKey|authorization|cookie|error|password|secret|token|unexpected|file:\/\/|\/Users\/private|C:\\\\Users\\\\private/,
  );
});

test('ExecutionRealtime 授权 DTO 显示 scope、operation、enforcement 和 expiry', () => {
  const runs = new ExecutionRunRepo();
  seedRun();
  const realtime = new ExecutionRealtime({ runs });
  const received: ExecutionRealtimeEvent[] = [];
  realtime.subscribe((event) => received.push(event));

  realtime.approvalRequested({
    id: 'approval-1',
    executionRunId: 'run-1',
    permission: 'workspace.delete',
    operation: {
      action: 'delete',
      path: '/Users/private/source/old.ts',
      input: {
        path: 'src/old.ts',
        token: 'secret-token',
        nested: {
          authorization: 'Bearer private',
          value: '保留',
            extra: '保留',
        },
      },
      error: 'raw stack',
        extra: '保留',
    },
    status: 'pending',
    expiresAt: 60_000,
    createdAt: 10,
    updatedAt: 10,
  });

  assert.deepEqual(received, [{
    type: 'approval_requested',
    projectId: 'p1',
    approval: {
      id: 'approval-1',
      executionRunId: 'run-1',
      workflowNodeId: 'node-dev',
      agentId: 'agent-dev',
      executorId: 'claude-code',
      scope: { type: 'run', id: 'run-1' },
      permission: 'workspace.delete',
      operation: {
        action: 'delete',
        path: '[本机路径已隐藏]',
        input: {
          path: 'src/old.ts',
          nested: {
            value: '保留',
              extra: '保留',
          },
        },
          extra: '保留',
      },
      enforcement: 'audited',
      status: 'pending',
      expiresAt: 60_000,
      createdAt: 10,
      updatedAt: 10,
    },
  }]);
});

test('授权 operation 保留真实 edit、grep 和 bash 参数并递归删除归一化敏感键', () => {
  const run = seedRun();
  const baseApproval = {
    id: 'approval-tools',
    executionRunId: run.id,
    permission: 'workspace.write' as const,
    status: 'pending' as const,
    expiresAt: 60_000,
    createdAt: 10,
    updatedAt: 10,
  };
  const operation = {
    edit: {
      file_path: '/Users/alice/repo/src/index.ts',
      old_string: 'const before = true;',
      new_string: 'const after = true;',
      replace_all: false,
      'API-Key': 'private',
    },
    grep: {
      pattern: 'TODO',
      include: '*.ts',
      path: 'src',
      Access_Key: 'private',
    },
    bash: {
      command: 'npm test -- --runInBand',
      options: {
        timeout_ms: 30_000,
        AUTHORIZATION: 'Bearer private',
      },
    },
    nested: {
      safe: '保留',
      sessionToken: 'private',
      request_error: 'raw stack',
    },
  };

  assert.deepEqual(toPublicApproval({
    ...baseApproval,
    operation,
  }, run).operation, {
    edit: {
      file_path: '[本机路径已隐藏]',
      old_string: 'const before = true;',
      new_string: 'const after = true;',
      replace_all: false,
    },
    grep: {
      pattern: 'TODO',
      include: '*.ts',
      path: 'src',
    },
    bash: {
      command: 'npm test -- --runInBand',
      options: {
        timeout_ms: 30_000,
      },
    },
    nested: {
      safe: '保留',
    },
  });
});

test('授权安全摘要拒绝 Proxy、访问器和 toJSON，且限制字符串、深度、键数和数组长度', () => {
  const run = seedRun();
  const baseApproval = {
    id: 'approval-hostile',
    executionRunId: run.id,
    permission: 'workspace.write' as const,
    status: 'pending' as const,
    expiresAt: 60_000,
    createdAt: 10,
    updatedAt: 10,
  };
  let getterCalls = 0;
  let proxyTrapCalls = 0;
  const withGetter = {};
  Object.defineProperty(withGetter, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'private';
    },
  });
  const proxy = new Proxy({ command: 'rm -rf /tmp/private' }, {
    ownKeys() {
      proxyTrapCalls += 1;
      return ['command'];
    },
  });

  for (const operation of [
    proxy,
    withGetter,
    { command: 'echo safe', toJSON() { return { token: 'private' }; } },
  ]) {
    assert.deepEqual(toPublicApproval({
      ...baseApproval,
      operation,
    }, run).operation, {});
  }
  assert.equal(getterCalls, 0);
  assert.equal(proxyTrapCalls, 0);

  let deep: Record<string, unknown> = { leaf: '保留' };
  for (let index = 0; index < 20; index += 1) deep = { nested: deep };
  const bounded = toPublicApproval({
    ...baseApproval,
    operation: {
      text: 'x'.repeat(20_000),
      deep,
      keys: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`key_${index}`, index]),
      ),
      items: Array.from({ length: 200 }, (_, index) => index),
    },
  }, run).operation;
  assert.ok((bounded.text as string).length < 20_000);
  assert.ok(JSON.stringify(bounded.deep).length < JSON.stringify(deep).length);
  assert.ok(Object.keys(bounded.keys as object).length < 200);
  assert.ok((bounded.items as unknown[]).length < 200);
});

test('Server 路径脱敏覆盖共享标点向量且不误伤 HTTPS URL', () => {
  const run = seedRun();
  for (const [index, vector] of PATH_REDACTION_VECTORS.entries()) {
    const operation = toPublicApproval({
      id: `approval-path-${index}`,
      executionRunId: run.id,
      permission: 'workspace.read',
      operation: { summary: vector.input },
      status: 'pending',
      expiresAt: 60_000,
      createdAt: 10,
      updatedAt: 10,
    }, run).operation;
    assert.equal(operation.summary, vector.expected, vector.input);
  }
});

test('共享 public DTO 投影显式丢弃运行内部字段并供 HTTP 与 WS 复用', () => {
  const run = {
    ...seedRun(),
    error: 'raw error at file:///Users/private/source/index.ts',
    internalRowField: '不能透传',
  };
  const event = {
    id: 'event-1',
    executionRunId: run.id,
    sequence: 1,
    type: 'security' as const,
    payload: {
      code: 'security_blocked',
      message: 'blocked C:\\Users\\private\\source\\index.ts',
      error: 'raw stack',
      extra: true,
    },
    truncated: false,
    createdAt: 2,
  };
  const approval = {
    id: 'approval-1',
    executionRunId: run.id,
    permission: 'workspace.delete' as const,
    operation: {
      action: 'delete',
      path: '/Users/private/source/index.ts',
      password: 'private',
      extra: true,
    },
    status: 'pending' as const,
    expiresAt: 60_000,
    createdAt: 2,
    updatedAt: 2,
  };

  const publicRun = toPublicExecutionRun(run);
  const publicEvent = toPublicExecutionEvent(event);
  const publicApproval = toPublicApproval(approval, run);

  assert.deepEqual(Object.keys(publicRun).sort(), [
    'agentId',
    'baseCommit',
    'cleanupStatus',
    'completedAt',
    'createdAt',
    'executorId',
    'id',
    'managedBranch',
    'projectId',
    'reviewStatus',
    'startedAt',
    'status',
    'updatedAt',
    'workflowNodeId',
  ].sort());
  assert.deepEqual(publicEvent.payload, {
    code: 'security_blocked',
    message: 'blocked [本机路径已隐藏]',
  });
  assert.deepEqual(publicApproval.operation, {
    action: 'delete',
    path: '[本机路径已隐藏]',
    extra: true,
  });
});

test('ExecutionRealtime 忽略未知 run，取消订阅后不再发送，订阅者异常不阻断其他订阅者', () => {
  const realtime = new ExecutionRealtime({ runs: new ExecutionRunRepo() });
  const received: ExecutionRealtimeEvent[] = [];
  realtime.subscribe(() => {
    throw new Error('subscriber failed');
  });
  const unsubscribe = realtime.subscribe((event) => received.push(event));

  assert.doesNotThrow(() => realtime.executionUpdated(seedRun()));
  unsubscribe();
  realtime.executionUpdated(new ExecutionRunRepo().get('run-1')!);
  realtime.executionEvent({
    id: 'event-missing',
    executionRunId: 'missing',
    sequence: 1,
    type: 'log',
    payload: {},
    truncated: false,
    createdAt: 1,
  });

  assert.equal(received.length, 1);
});
