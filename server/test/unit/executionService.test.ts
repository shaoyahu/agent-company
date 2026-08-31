import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { ApprovalBroker } from '../../src/execution/approvalBroker.js';
import { ArtifactStore } from '../../src/execution/artifactStore.js';
import {
  ExecutionConflictError,
  ExecutionNotFoundError,
  ExecutionValidationError,
} from '../../src/execution/domainErrors.js';
import { ExecutionRecorder } from '../../src/execution/executionRecorder.js';
import {
  ExecutionService,
  type ExecutionServiceOptions,
  type StartExecutionInput,
} from '../../src/execution/executionService.js';
import type {
  CommitResult,
  GitBaseline,
  GitGuardCommitInput,
  GitGuardContext,
} from '../../src/execution/gitGuard.js';
import type {
  HarnessExecutionRequest,
  HarnessExecutionResult,
  HarnessExecutor,
} from '../../src/execution/harnessExecutor.js';
import type { ExecutionPermission, PermissionDecision } from '../../src/execution/model.js';
import { PermissionPolicy } from '../../src/execution/permissionPolicy.js';
import type {
  ManagedWorktree,
  RepositoryManager,
} from '../../src/execution/repositoryManager.js';
import { getDB } from '../../src/store/db.js';
import {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBindingRepo,
  type ExecutionRun,
} from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import type { AgentConfig, Task } from '../../src/types/company.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

const BASE_COMMIT = 'a'.repeat(40);
const RAW_SECRET = 'raw-secret-from-harness';

let dbDir: string;
let dbPath: string;
let temporaryPaths: string[] = [];

before(() => {
  ({ dir: dbDir, path: dbPath } = freshDB());
});

after(() => {
  cleanupDB(dbDir, dbPath);
});

beforeEach(() => {
  truncateAll();
  getDB().exec('DELETE FROM projects');
  new ProjectRepo().create({
    id: 'p1',
    title: 'ExecutionService 测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
});

afterEach(() => {
  for (const path of temporaryPaths.reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
  temporaryPaths = [];
});

function makeTemp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

function makeAgent(over: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-dev',
    name: '开发 Agent',
    department: 'dev',
    role: 'worker',
    llm: 'provider-1',
    systemPrompt: '完成开发任务',
    tools: [],
    executor: 'cli',
    cliTool: 'test-cli',
    cliModel: 'test-model',
    ...over,
  };
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'p1',
    phase: 'dev',
    workflowNodeId: 'node-dev',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'agent-dev',
    title: '实现执行状态机',
    prompt: '实现并验证状态机',
    status: 'running',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 3,
    cost: {
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
    },
    createdAt: 1,
    ...over,
  };
}

function makeStartInput(
  over: Partial<StartExecutionInput> = {},
): StartExecutionInput {
  return {
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    task: makeTask(),
    agent: makeAgent(),
    executorId: 'cli',
    idempotencyKey: 'task:task-1:attempt:0',
    baseCommit: BASE_COMMIT,
    prompt: '实现并验证状态机',
    verificationCommands: [{
      command: '/bin/sh',
      args: ['-c', 'exit 0'],
      timeoutMs: 5_000,
    }],
    ...over,
  };
}

class FakeRepositoryManager {
  readonly worktreeRoot: string;
  readonly createCalls: Array<{
    bindingId: string;
    runId: string;
    baseCommit: string;
  }> = [];
  readonly discardCalls: string[] = [];
  readonly reviewAtDiscard: string[] = [];

  constructor(
    private readonly runs: ExecutionRunRepo,
    private readonly sourceRoot: string,
    root: string,
  ) {
    this.worktreeRoot = root;
  }

  async createWorktree(
    binding: { id: string; projectId: string },
    runId: string,
    baseCommit: string,
  ): Promise<ManagedWorktree> {
    this.createCalls.push({
      bindingId: binding.id,
      runId,
      baseCommit,
    });
    const worktreePath = join(this.worktreeRoot, binding.projectId, runId);
    mkdirSync(worktreePath, { recursive: true });
    return {
      baseCommit,
      managedBranch: `agent/${binding.projectId}/${runId}`,
      worktreePath,
      sourceBranch: 'main',
      sourceDirty: false,
    };
  }

  async discardWorktree(runId: string): Promise<void> {
    this.discardCalls.push(runId);
    const run = this.runs.get(runId);
    this.reviewAtDiscard.push(run?.reviewStatus ?? 'missing');
    if (run) {
      rmSync(run.worktreePath, { recursive: true, force: true });
    }
  }

  repositoryRoot(): string {
    return this.sourceRoot;
  }
}

interface FakeGitGuardOptions {
  afterOnVerified?: () => Promise<void>;
  artifactError?: Error;
  beforeOnVerified?: () => Promise<void>;
  integrityError?: Error;
  verificationExitCode?: number;
  verificationWaitsForAbort?: boolean;
}

class FakeGitGuard {
  readonly baselineCalls: GitGuardContext[] = [];
  readonly commitInputs: GitGuardCommitInput[] = [];
  readonly verificationStatuses: ExecutionRun['status'][] = [];
  commitCalls = 0;
  aborted = false;

  constructor(
    private readonly runs: ExecutionRunRepo,
    private readonly artifacts: ArtifactStore,
    private readonly recorder: ExecutionRecorder,
    private readonly options: FakeGitGuardOptions,
  ) {}

  async captureBaseline(input: GitGuardContext): Promise<GitBaseline> {
    this.baselineCalls.push(input);
    if (this.options.integrityError) throw this.options.integrityError;
    return {
      baseCommit: input.baseCommit,
      sourceHead: input.baseCommit,
      sourceBranch: 'main',
      managedBranch: `agent/${input.projectId}/${input.runId}`,
      remoteDigest: 'remote-digest',
      configDigest: 'config-digest',
      hooksDigest: 'hooks-digest',
    };
  }

  async commitVerifiedChanges(
    input: GitGuardCommitInput,
  ): Promise<CommitResult> {
    this.commitInputs.push(input);
    this.verificationStatuses.push(this.runs.get(input.runId)!.status);
    this.recorder.append(input.runId, 'verification', {
      command: input.verificationCommands[0]?.command ?? null,
      exitCode: this.options.verificationExitCode ?? 0,
    });
    if (this.options.verificationWaitsForAbort) {
      await new Promise<void>((_resolve, reject) => {
        const abort = () => {
          this.aborted = true;
          reject(new Error('运行已取消'));
        };
        input.signal.addEventListener('abort', abort, { once: true });
        if (input.signal.aborted) abort();
      });
    }
    if (this.options.verificationExitCode) {
      throw new Error('验证命令失败: tests failed');
    }
    await this.options.beforeOnVerified?.();
    await input.onVerified();
    this.verificationStatuses.push(this.runs.get(input.runId)!.status);
    await this.options.afterOnVerified?.();
    this.commitCalls += 1;
    if (this.options.artifactError) throw this.options.artifactError;

    const metadata = {
      baseCommit: input.baseCommit,
      commit: 'b'.repeat(40),
      managedBranch: `agent/${input.projectId}/${input.runId}`,
    };
    await this.artifacts.writeText({
      projectId: input.projectId,
      executionRunId: input.runId,
      type: 'git_diff',
      fileName: 'git.diff',
      content: 'diff --git a/file.ts b/file.ts',
      metadata,
    });
    await this.artifacts.writeJson({
      projectId: input.projectId,
      executionRunId: input.runId,
      type: 'changed_files',
      fileName: 'changed-files.json',
      value: [{ path: 'file.ts', status: 'A' }],
      metadata,
    });
    await this.artifacts.writeJson({
      projectId: input.projectId,
      executionRunId: input.runId,
      type: 'git_commit',
      fileName: 'git-commit.json',
      value: { commit: 'b'.repeat(40) },
      metadata,
    });
    return {
      kind: 'committed',
      commit: 'b'.repeat(40),
      changedFiles: [{ path: 'file.ts', status: 'A' }],
    };
  }
}

interface FakeExecutorOptions {
  exitCode?: number | null;
  waitsForAbort?: boolean;
}

class FakeExecutor implements HarnessExecutor {
  readonly id = 'cli';
  readonly calls: HarnessExecutionRequest[] = [];
  aborted = false;

  constructor(
    private readonly recorder: ExecutionRecorder,
    private readonly options: FakeExecutorOptions,
  ) {}

  async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult> {
    this.calls.push(request);
    this.recorder.append(request.runId, 'log', {
      stream: 'stdout',
      chunk: `token=${RAW_SECRET}`,
    });
    if (this.options.waitsForAbort) {
      await new Promise<void>((_resolve, reject) => {
        const abort = () => {
          this.aborted = true;
          reject(new Error('运行已取消'));
        };
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
      });
    }
    return {
      exitCode: this.options.exitCode ?? 0,
      signal: null,
      stdout: `token=${RAW_SECRET}`,
      stderr: this.options.exitCode ? 'harness failed' : '',
      durationMs: 10,
      truncated: false,
      enforcement: {},
      command: '/bin/sh',
      args: [],
    };
  }
}

interface FixtureOptions extends FakeGitGuardOptions, FakeExecutorOptions {
  decisions?: Partial<Record<ExecutionPermission, PermissionDecision>>;
  failServiceArtifact?: 'test_report' | 'execution_log';
  onRunUpdated?: (run: ExecutionRun) => void;
}

interface ExecutionFixture {
  approvals: ApprovalRequestRepo;
  artifacts: ArtifactStore;
  broker: ApprovalBroker;
  companyRoot: string;
  events: ExecutionEventRepo;
  executor: FakeExecutor;
  gitGuard: FakeGitGuard;
  repositoryManager: FakeRepositoryManager;
  runId: string;
  runs: ExecutionRunRepo;
  service: ExecutionService;
  waitForStatus(status: ExecutionRun['status']): Promise<ExecutionRun>;
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface ConcurrencyWorkerResult {
  causeCode?: string;
  causeMessage?: string;
  errorName?: string;
  existingRunId?: string;
  existingRunStatus?: ExecutionRun['status'];
  status: 'fulfilled' | 'rejected';
  runId?: string;
  message?: string;
}

function startConcurrencyWorker(
  workerData: {
    barrier: SharedArrayBuffer;
    companyRoot: string;
    dbPath: string;
    runId: string;
    sideEffectsPath: string;
    worktreeRoot: string;
  },
  onReady: () => void,
): Promise<ConcurrencyWorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../helpers/executionServiceConcurrencyWorker.ts', import.meta.url),
      {
        execArgv: ['--import', 'tsx'],
        workerData,
      },
    );
    let result: ConcurrencyWorkerResult | undefined;
    worker.on('message', (message: unknown) => {
      if (
        typeof message !== 'object'
        || message === null
        || Array.isArray(message)
      ) {
        reject(new Error('并发 worker 返回无效消息'));
        return;
      }
      const type = Reflect.get(message, 'type');
      if (type === 'ready') {
        onReady();
        return;
      }
      if (type === 'result') {
        result = message as ConcurrencyWorkerResult;
      }
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`并发 worker 异常退出：${code}`));
        return;
      }
      if (!result) {
        reject(new Error('并发 worker 未返回结果'));
        return;
      }
      resolve(result);
    });
  });
}

function makeExecutionFixture(options: FixtureOptions = {}): ExecutionFixture {
  const root = makeTemp('agent-company-execution-service-');
  const companyRoot = join(root, 'company');
  const sourceRoot = join(root, 'source');
  const worktreeRoot = join(root, 'worktrees');
  mkdirSync(companyRoot);
  mkdirSync(sourceRoot);
  mkdirSync(worktreeRoot);

  const bindings = new RepositoryBindingRepo();
  bindings.create({
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: sourceRoot,
    repositoryIdentity: 'repository-identity',
  });
  const runs = new ExecutionRunRepo();
  const approvals = new ApprovalRequestRepo();
  const events = new ExecutionEventRepo();
  const recorder = new ExecutionRecorder({
    events,
    secrets: [RAW_SECRET],
  });
  const artifacts = new ArtifactStore({ companyRoot });
  const policyRepo = new PermissionPolicyRepo();
  for (const [permission, decision] of Object.entries(options.decisions ?? {})) {
    policyRepo.upsert({
      scopeType: 'project',
      scopeId: 'p1',
      permission: permission as ExecutionPermission,
      decision: decision as PermissionDecision,
    });
  }
  const policy = new PermissionPolicy({ repo: policyRepo });
  const broker = new ApprovalBroker({ approvals, runs });
  const repositoryManager = new FakeRepositoryManager(
    runs,
    sourceRoot,
    worktreeRoot,
  );
  const executor = new FakeExecutor(recorder, options);
  const gitGuard = new FakeGitGuard(runs, artifacts, recorder, options);
  const runId = 'run-1';
  const artifactWriter: ExecutionServiceOptions['artifacts'] =
    options.failServiceArtifact === undefined
      ? artifacts
      : {
          async writeJson(input) {
            if (input.type === options.failServiceArtifact) {
              throw new Error(`${input.type} Artifact 写入失败`);
            }
            return artifacts.writeJson(input);
          },
        };
  const service = new ExecutionService({
    runs,
    bindings,
    repositoryManager: repositoryManager as Pick<
      RepositoryManager,
      'worktreeRoot' | 'createWorktree' | 'discardWorktree'
    >,
    permissionPolicy: policy,
    approvalBroker: broker,
    recorder,
    artifacts: artifactWriter,
    gitGuard,
    createExecutor({ executorId, worktreePath }) {
      assert.equal(executorId, 'cli');
      assert.equal(worktreePath, join(worktreeRoot, 'p1', runId));
      return executor;
    },
    createRunId: () => runId,
      onRunUpdated: options.onRunUpdated,
  });

  return {
    approvals,
    artifacts,
    broker,
    companyRoot,
    events,
    executor,
    gitGuard,
    repositoryManager,
    runId,
    runs,
    service,
    async waitForStatus(status) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const run = runs.get(runId);
        if (run?.status === status) return run;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`等待状态 ${status} 超时`);
    },
  };
}

function seedRun(
  fixture: ExecutionFixture,
  status: ExecutionRun['status'],
  over: Partial<ExecutionRun> = {},
): ExecutionRun {
  const id = over.id ?? fixture.runId;
  const worktreePath = over.worktreePath
    ?? join(fixture.repositoryManager.worktreeRoot, 'p1', id);
  mkdirSync(worktreePath, { recursive: true });
  return fixture.runs.create({
    id,
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'cli',
    repositoryBindingId: 'binding-1',
    idempotencyKey: over.idempotencyKey ?? `task:${id}:attempt:0`,
    baseCommit: BASE_COMMIT,
    managedBranch: `agent/p1/${id}`,
    worktreePath,
    status,
    permissionSnapshot: {
      'workspace.read': 'allow',
      'workspace.write': 'allow',
      'command.general': 'allow',
      'network.harness': 'allow',
      'command.verify': 'allow',
      'git.commitManagedBranch': 'allow',
    } as Record<ExecutionPermission, PermissionDecision>,
    reviewStatus: over.reviewStatus ?? 'pending',
    startedAt: over.startedAt,
    completedAt: over.completedAt,
    error: over.error,
  });
}

test('代码运行按固定状态生成 commit 和 Artifact', async () => {
  const fixture = makeExecutionFixture();

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'completed');
  assert.deepEqual(
    fixture.events.list(run.id, 0, 200)
      .filter((event) => event.type === 'status')
      .map((event) => event.payload.status),
    ['preparing', 'running', 'verifying', 'committing', 'completed'],
  );
  assert.deepEqual(
    fixture.artifacts.listByExecutionRun(run.id)
      .map((item) => item.type)
      .sort(),
    ['changed_files', 'execution_log', 'git_commit', 'git_diff', 'test_report'],
  );
  assert.equal(fixture.executor.calls.length, 1);
  assert.equal(fixture.gitGuard.commitCalls, 1);
  assert.deepEqual(
    fixture.gitGuard.verificationStatuses,
    ['verifying', 'committing'],
  );
});

test('execution_log 只从已脱敏 Recorder 事件生成', async () => {
  const fixture = makeExecutionFixture();
  const run = await fixture.service.start(makeStartInput());
  const artifact = fixture.artifacts.listByExecutionRun(run.id)
    .find((item) => item.type === 'execution_log');
  assert.ok(artifact);

  const content = readFileSync(join(fixture.companyRoot, artifact.path), 'utf8');
  assert.doesNotMatch(content, new RegExp(RAW_SECRET));
  assert.match(content, /token=\*\*\*/);
});

test('ask 暂停为 awaiting_approval 并在同一次授权后恢复', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'command.general': 'ask' },
  });

  const started = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('awaiting_approval');
  const approval = fixture.approvals.listPendingByRun(fixture.runId)[0];
  assert.ok(approval);
  fixture.broker.resolve(approval.id, {
    runId: fixture.runId,
    decision: 'allow',
  });

  assert.equal((await started).status, 'completed');
  assert.equal(fixture.executor.calls.length, 1);
  assert.equal(
    fixture.executor.calls[0]?.permissionSnapshot['command.general'],
    'allow',
  );
});

test('ask 被拒绝后不启动 Executor 并返回中文权限错误', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'command.general': 'ask' },
  });

  const started = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('awaiting_approval');
  const approval = fixture.approvals.listPendingByRun(fixture.runId)[0];
  assert.ok(approval);
  fixture.broker.resolve(approval.id, {
    runId: fixture.runId,
    decision: 'deny',
  });

  await assert.rejects(started, /权限 command\.general 的授权被拒绝/);
  assert.equal(fixture.executor.calls.length, 0);
  assert.equal(fixture.runs.get(fixture.runId)?.status, 'failed');
});

test('deny 不启动对应操作并返回中文权限错误', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'command.general': 'deny' },
  });

  await assert.rejects(
    () => fixture.service.start(makeStartInput()),
    /权限 command\.general 已禁止/,
  );

  assert.equal(fixture.executor.calls.length, 0);
  assert.equal(fixture.runs.get(fixture.runId)?.status, 'failed');
});

test('git.inspect deny 时不调用 GitGuard 且 worktree 创建属于系统管理操作', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'git.inspect': 'deny' },
  });

  await assert.rejects(
    () => fixture.service.start(makeStartInput()),
    /权限 git\.inspect 已禁止/,
  );

  assert.equal(fixture.repositoryManager.createCalls.length, 1);
  assert.equal(fixture.gitGuard.baselineCalls.length, 0);
  assert.equal(fixture.gitGuard.commitInputs.length, 0);
  assert.equal(fixture.executor.calls.length, 0);
});

test('git.inspect ask 只授权一次且授权前不调用 GitGuard', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'git.inspect': 'ask' },
  });

  const started = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('awaiting_approval');
  assert.equal(fixture.repositoryManager.createCalls.length, 1);
  assert.equal(fixture.gitGuard.baselineCalls.length, 0);
  const approvals = fixture.approvals.listPendingByRun(fixture.runId);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.permission, 'git.inspect');
  fixture.broker.resolve(approvals[0]!.id, {
    runId: fixture.runId,
    decision: 'allow',
  });

  assert.equal((await started).status, 'completed');
  assert.equal(fixture.gitGuard.baselineCalls.length, 1);
  assert.equal(
    fixture.events.list(fixture.runId, 0, 200)
      .filter((event) => (
        event.type === 'permission_requested'
        && event.payload.permission === 'git.inspect'
      )).length,
    1,
  );
});

test('验证权限 deny 不调用 GitGuard commit', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'command.verify': 'deny' },
  });

  await assert.rejects(
    () => fixture.service.start(makeStartInput()),
    /权限 command\.verify 已禁止/,
  );

  assert.equal(fixture.executor.calls.length, 1);
  assert.equal(fixture.gitGuard.commitInputs.length, 0);
  assert.equal(fixture.gitGuard.commitCalls, 0);
});

test('提交权限 ask 在一次授权后以 allow 快照调用 GitGuard', async () => {
  const fixture = makeExecutionFixture({
    decisions: { 'git.commitManagedBranch': 'ask' },
  });

  const started = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('awaiting_approval');
  assert.equal(fixture.executor.calls.length, 1);
  const approval = fixture.approvals.listPendingByRun(fixture.runId)[0];
  assert.ok(approval);
  fixture.broker.resolve(approval.id, {
    runId: fixture.runId,
    decision: 'allow',
  });
  const run = await started;

  assert.equal(run.status, 'completed');
  assert.equal(
    fixture.gitGuard.commitInputs[0]
      ?.permissionSnapshot['git.commitManagedBranch'],
    'allow',
  );
});

test('测试失败不创建 commit 且运行 failed', async () => {
  const fixture = makeExecutionFixture({ verificationExitCode: 1 });

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'failed');
  assert.equal(fixture.gitGuard.commitCalls, 0);
  assert.match(run.error ?? '', /验证命令失败/);
  assert.equal(existsSync(run.worktreePath), true);
});

test('Harness 非零退出保留真实 stderr 并保持 worktree', async () => {
  const fixture = makeExecutionFixture({ exitCode: 1 });

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /harness failed/);
  assert.equal(fixture.gitGuard.commitCalls, 0);
  assert.equal(existsSync(run.worktreePath), true);
});

test('完整性异常进入 security_blocked 且不自动回滚', async () => {
  const integrityError = Object.assign(new Error('Git remote 已变化'), {
    code: 'security_blocked',
  });
  const fixture = makeExecutionFixture({ integrityError });

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'security_blocked');
  assert.match(run.error ?? '', /Git remote 已变化/);
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);
  assert.equal(existsSync(run.worktreePath), true);
});

test('取消通过 AbortSignal 终止 Executor 并保留 worktree', async () => {
  const fixture = makeExecutionFixture({ waitsForAbort: true });

  const pending = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('running');
  const cancelled = await fixture.service.cancel(fixture.runId);
  const run = await pending;

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(run.status, 'cancelled');
  assert.equal(fixture.executor.aborted, true);
  assert.equal(existsSync(fixture.runs.get(fixture.runId)!.worktreePath), true);
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);
});

test('取消 verifying 中的长验证并且不 commit', async () => {
  const fixture = makeExecutionFixture({ verificationWaitsForAbort: true });

  const pending = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('verifying');
  const cancelled = await fixture.service.cancel(fixture.runId);
  const run = await pending;

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(run.status, 'cancelled');
  assert.equal(fixture.gitGuard.aborted, true);
  assert.equal(fixture.gitGuard.commitCalls, 0);
});

test('cancel 在 verifying CAS 先赢时 onVerified 失败且不 commit', async () => {
  const beforeOnVerified = deferred();
  const releaseOnVerified = deferred();
  const fixture = makeExecutionFixture({
    async beforeOnVerified() {
      beforeOnVerified.resolve();
      await releaseOnVerified.promise;
    },
  });

  const pending = fixture.service.start(makeStartInput());
  await beforeOnVerified.promise;
  assert.equal(fixture.runs.get(fixture.runId)?.status, 'verifying');

  const cancelling = fixture.service.cancel(fixture.runId);
  await fixture.waitForStatus('cancelled');
  releaseOnVerified.resolve();
  const [cancelled, run] = await Promise.all([cancelling, pending]);

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(run.status, 'cancelled');
  assert.equal(fixture.gitGuard.commitCalls, 0);
  const terminalStatuses = fixture.events.list(fixture.runId, 0, 200)
    .filter((event) => (
      event.type === 'status'
      && ['completed', 'failed', 'cancelled', 'security_blocked']
        .includes(String(event.payload.status))
    ))
    .map((event) => event.payload.status);
  assert.deepEqual(terminalStatuses, ['cancelled']);
});

test('onVerified CAS 到 committing 先赢时 cancel 拒绝且只 commit 一次', async () => {
  const afterOnVerified = deferred();
  const releaseCommit = deferred();
  const fixture = makeExecutionFixture({
    async afterOnVerified() {
      afterOnVerified.resolve();
      await releaseCommit.promise;
    },
  });

  const pending = fixture.service.start(makeStartInput());
  await afterOnVerified.promise;
  assert.equal(fixture.runs.get(fixture.runId)?.status, 'committing');

  await assert.rejects(
    () => fixture.service.cancel(fixture.runId),
    /运行当前状态不能取消/,
  );
  assert.equal(fixture.gitGuard.commitCalls, 0);
  releaseCommit.resolve();
  const run = await pending;

  assert.equal(run.status, 'completed');
  assert.equal(fixture.gitGuard.commitCalls, 1);
  const terminalStatuses = fixture.events.list(fixture.runId, 0, 200)
    .filter((event) => (
      event.type === 'status'
      && ['completed', 'failed', 'cancelled', 'security_blocked']
        .includes(String(event.payload.status))
    ))
    .map((event) => event.payload.status);
  assert.deepEqual(terminalStatuses, ['completed']);
});

test('服务重启将所有中断状态标记 failed 并保留 worktree', async () => {
  const fixture = makeExecutionFixture();
  const originalTransitionWithMetadata =
    fixture.runs.transitionWithMetadata.bind(fixture.runs);
  let atomicFailureTransitions = 0;
  fixture.runs.transitionWithMetadata = (id, expected, next, patch) => {
    atomicFailureTransitions += 1;
    return originalTransitionWithMetadata(id, expected, next, patch);
  };
  const statuses = [
    'created',
    'preparing',
    'running',
    'awaiting_approval',
    'verifying',
    'committing',
  ] as const;
  const paths = statuses.map((status, index) => {
    const id = `run-recover-${index}`;
    return seedRun(fixture, status, {
      id,
      idempotencyKey: `recover:${index}`,
    }).worktreePath;
  });

  await fixture.service.recoverInterruptedRuns();

  for (let index = 0; index < statuses.length; index += 1) {
    const run = fixture.runs.get(`run-recover-${index}`);
    assert.equal(run?.status, 'failed');
    assert.match(run?.error ?? '', /服务重启/);
    assert.equal(existsSync(paths[index]!), true);
  }

  assert.equal(atomicFailureTransitions, statuses.length);
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);
});

test('运行创建、状态迁移和审查变更均在持久化后调用 onRunUpdated', async () => {
  const observed: Array<{
    status: ExecutionRun['status'];
    reviewStatus: ExecutionRun['reviewStatus'];
  }> = [];
  const fixture = makeExecutionFixture({
    onRunUpdated: (run) => observed.push({
      status: run.status,
      reviewStatus: run.reviewStatus,
    }),
  });

  const completed = await fixture.service.start(makeStartInput());
  await fixture.service.review(completed.id, 'accept');

  assert.deepEqual(observed, [
    { status: 'created', reviewStatus: 'pending' },
    { status: 'preparing', reviewStatus: 'pending' },
    { status: 'running', reviewStatus: 'pending' },
    { status: 'verifying', reviewStatus: 'pending' },
    { status: 'committing', reviewStatus: 'pending' },
    { status: 'completed', reviewStatus: 'pending' },
    { status: 'completed', reviewStatus: 'accepted' },
  ]);
});

test('同一幂等键并发 start 返回同一个 Promise 且 finally 后清理 in-flight', async () => {
  const reachedCommit = deferred();
  const releaseCommit = deferred();
  const fixture = makeExecutionFixture({
    async beforeOnVerified() {
      reachedCommit.resolve();
      await releaseCommit.promise;
    },
  });
  const input = makeStartInput({ idempotencyKey: 'task:t1:attempt:0' });

  const first = fixture.service.start(input);
  await reachedCommit.promise;
  const second = fixture.service.start(input);
  const settled = Promise.allSettled([first, second]);

  assert.equal(second, first);
  releaseCommit.resolve();
  const results = await settled;

  assert.equal(results.every((result) => result.status === 'fulfilled'), true);
  assert.equal(results[0]?.status === 'fulfilled' && results[0].value.id, fixture.runId);
  assert.equal(results[1]?.status === 'fulfilled' && results[1].value.id, fixture.runId);
  assert.equal(fixture.repositoryManager.createCalls.length, 1);
  assert.equal(fixture.executor.calls.length, 1);
  assert.equal(
    fixture.runs.getByIdempotencyKey(input.idempotencyKey)?.id,
    fixture.runId,
  );

  const completed = results[0]?.status === 'fulfilled'
    ? results[0].value
    : undefined;
  assert.ok(completed);
  assert.deepEqual(await fixture.service.start(input), completed);
});

test('同一幂等键已有任一 terminal run 时 start 返回现有 run 且无新副作用', async () => {
  const fixture = makeExecutionFixture();
  const terminalStatuses = [
    'completed',
    'failed',
    'cancelled',
    'security_blocked',
  ] as const;

  for (const status of terminalStatuses) {
    const id = `run-terminal-${status}`;
    const idempotencyKey = `task:terminal-${status}:attempt:0`;
    const existing = seedRun(fixture, status, {
      id,
      idempotencyKey,
      completedAt: 2,
      ...(status === 'completed' ? {} : { error: `终态 ${status}` }),
    });

    assert.deepEqual(fixture.service.getByIdempotencyKey(idempotencyKey), existing);
    const returned = await fixture.service.start(makeStartInput({ idempotencyKey }));

    assert.deepEqual(returned, existing);
  }
  assert.equal(fixture.repositoryManager.createCalls.length, 0);
  assert.equal(fixture.executor.calls.length, 0);
});

test('getByIdempotencyKey 拒绝 hostile 幂等键', () => {
  const fixture = makeExecutionFixture();

  for (const idempotencyKey of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    `task:${'x'.repeat(600)}`,
    'task:\0invalid',
  ]) {
    assert.throws(
      () => fixture.service.getByIdempotencyKey(idempotencyKey as string),
      /幂等键不合法/,
    );
  }
});

test('两个独立 SQLite worker 同时 start 同一幂等键仅一个产生副作用', async () => {
  const root = makeTemp('agent-company-execution-concurrency-');
  const companyRoot = join(root, 'company');
  const worktreeRoot = join(root, 'worktrees');
  const sourceRoot = join(root, 'source');
  const sideEffectsPath = join(root, 'side-effects.log');
  mkdirSync(companyRoot);
  mkdirSync(worktreeRoot);
  mkdirSync(sourceRoot);
  new RepositoryBindingRepo().create({
    id: 'binding-concurrent',
    projectId: 'p1',
    repositoryRoot: sourceRoot,
    repositoryIdentity: 'repository-concurrent',
  });

  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const barrier = new Int32Array(shared);
  let readyWorkers = 0;
  const onReady = () => {
    readyWorkers += 1;
    if (readyWorkers === 2) {
      Atomics.store(barrier, 1, 1);
      Atomics.notify(barrier, 1, 2);
    }
  };
  const common = {
    barrier: shared,
    companyRoot,
    dbPath,
    sideEffectsPath,
    worktreeRoot,
  };

  const results = await Promise.all([
    startConcurrencyWorker({ ...common, runId: 'run-worker-1' }, onReady),
    startConcurrencyWorker({ ...common, runId: 'run-worker-2' }, onReady),
  ]);

  assert.equal(readyWorkers, 2);
  assert.equal(
    results.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  const rejected = results.find((result) => result.status === 'rejected');
  assert.match(rejected?.message ?? '', /运行已存在/);
  assert.equal(rejected?.errorName, 'ExecutionAlreadyRunningError');
  assert.match(rejected?.existingRunId ?? '', /^run-worker-[12]$/);
  assert.ok([
    'created',
    'preparing',
    'running',
    'verifying',
    'committing',
    'completed',
  ].includes(rejected?.existingRunStatus ?? 'failed'));
  if (rejected?.causeCode !== undefined) {
    assert.equal(rejected.causeCode, 'SQLITE_CONSTRAINT_UNIQUE');
    assert.match(
      rejected.causeMessage ?? '',
      /UNIQUE constraint failed: execution_runs\.idempotency_key/,
    );
  }
  assert.equal(
    (
      getDB().prepare(
        `SELECT COUNT(*) AS count
         FROM execution_runs
         WHERE idempotency_key = ?`,
      ).get('task:concurrent:attempt:0') as { count: number }
    ).count,
    1,
  );
  const sideEffects = readFileSync(sideEffectsPath, 'utf8')
    .trim()
    .split('\n');
  assert.equal(
    sideEffects.filter((line) => line.startsWith('worktree:')).length,
    1,
  );
  assert.equal(
    sideEffects.filter((line) => line.startsWith('executor:')).length,
    1,
  );
});

test('CAS 状态漂移时不继续验证或 commit', async () => {
  const fixture = makeExecutionFixture();
  const originalExecute = fixture.executor.execute.bind(fixture.executor);
  fixture.executor.execute = async (request) => {
    const result = await originalExecute(request);
    assert.equal(
      fixture.runs.transition(request.runId, 'running', 'failed'),
      true,
    );
    return result;
  };

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'failed');
  assert.equal(fixture.gitGuard.commitCalls, 0);
});

test('onVerified 的 verifying -> committing CAS 失败时不 commit', async () => {
  const fixture = makeExecutionFixture();
  const originalTransition =
    fixture.runs.transitionWithMetadata.bind(fixture.runs);
  let rejected = false;
  fixture.runs.transitionWithMetadata = (id, expected, next, patch) => {
    if (!rejected && expected === 'verifying' && next === 'committing') {
      rejected = true;
      return false;
    }
    return originalTransition(id, expected, next, patch);
  };

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /无法从 verifying 迁移到 committing/);
  assert.equal(fixture.gitGuard.commitCalls, 0);
  assert.deepEqual(fixture.gitGuard.verificationStatuses, ['verifying']);
});

test('失败元数据 CAS 故障不会留下无原因终态', async () => {
  const fixture = makeExecutionFixture({ verificationExitCode: 1 });
  const originalTransitionWithMetadata =
    fixture.runs.transitionWithMetadata.bind(fixture.runs);
  fixture.runs.transitionWithMetadata = (id, expected, next, patch) => {
    if (next === 'failed' || next === 'security_blocked') {
      throw new Error('数据库写入故障');
    }
    return originalTransitionWithMetadata(id, expected, next, patch);
  };

  await assert.rejects(
    () => fixture.service.start(makeStartInput()),
    /数据库写入故障/,
  );

  const run = fixture.runs.get(fixture.runId);
  assert.equal(run?.status, 'verifying');
  assert.equal(run?.error, undefined);
  assert.equal(run?.completedAt, undefined);
});

test('并发失败 CAS 采用已写入完整原因的终态', async () => {
  const fixture = makeExecutionFixture({ verificationExitCode: 1 });
  const originalTransitionWithMetadata =
    fixture.runs.transitionWithMetadata.bind(fixture.runs);
  fixture.runs.transitionWithMetadata = (id, expected, next, patch) => {
    if (next !== 'failed') {
      return originalTransitionWithMetadata(id, expected, next, patch);
    }
    assert.equal(next, 'failed');
    assert.equal(
      originalTransitionWithMetadata(id, expected, 'security_blocked', {
        error: '并发安全阻断',
        completedAt: 456,
      }),
      true,
    );
    return originalTransitionWithMetadata(id, expected, next, patch);
  };

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'security_blocked');
  assert.equal(run.error, '并发安全阻断');
  assert.equal(run.completedAt, 456);
});

test('Git commit 或其 Artifact 失败时不宣称成功', async () => {
  const fixture = makeExecutionFixture({
    artifactError: new Error('Git Artifact 发布失败'),
  });

  const run = await fixture.service.start(makeStartInput());

  assert.equal(fixture.gitGuard.commitCalls, 1);
  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /Git Artifact 发布失败/);
  assert.equal(existsSync(run.worktreePath), true);
});

test('execution_log Artifact 失败时运行 failed', async () => {
  const fixture = makeExecutionFixture({
    failServiceArtifact: 'execution_log',
  });

  const run = await fixture.service.start(makeStartInput());

  assert.equal(fixture.gitGuard.commitCalls, 1);
  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /execution_log Artifact 写入失败/);
});

test('completed status 事件写入失败时回滚完成迁移并以 failed 收口', async () => {
  const fixture = makeExecutionFixture();
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_completed_status_event
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
      AND json_extract(NEW.payload, '$.status') = 'completed'
    BEGIN
      SELECT RAISE(ABORT, 'completed status 事件写入失败');
    END
  `);

  try {
    const run = await fixture.service.start(makeStartInput());

    assert.equal(run.status, 'failed');
    assert.match(run.error ?? '', /completed status 事件写入失败/);
    assert.equal(run.completedAt !== undefined, true);
    assert.equal(
      fixture.events.list(run.id, 0, 200).some(
        (event) => (
          event.type === 'status'
          && event.payload.status === 'completed'
        ),
      ),
      false,
    );
    assert.equal(
      fixture.events.list(run.id, 0, 200).some(
        (event) => (
          event.type === 'status'
          && event.payload.status === 'failed'
        ),
      ),
      true,
    );
  } finally {
    db.exec(`DROP TRIGGER fail_completed_status_event`);
  }
});

test('completed 与 failed status 事件都写入失败时抛出双重原因且不伪装终态', async () => {
  const fixture = makeExecutionFixture();
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_completed_status_event_twice
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
      AND json_extract(NEW.payload, '$.status') = 'completed'
    BEGIN
      SELECT RAISE(ABORT, 'completed status 事件写入失败');
    END;
    CREATE TEMP TRIGGER fail_failed_status_event
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
      AND json_extract(NEW.payload, '$.status') = 'failed'
    BEGIN
      SELECT RAISE(ABORT, 'failed status 事件写入失败');
    END
  `);

  try {
    await assert.rejects(
      () => fixture.service.start(makeStartInput()),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /completed status 事件写入失败/);
        assert.match(error.message, /failed status 事件写入失败/);
        return true;
      },
    );

    const run = fixture.runs.get(fixture.runId);
    assert.equal(run?.status, 'committing');
    assert.equal(run?.completedAt, undefined);
    assert.equal(
      fixture.events.list(fixture.runId, 0, 200).some(
        (event) => (
          event.type === 'status'
          && (
            event.payload.status === 'completed'
            || event.payload.status === 'failed'
          )
        ),
      ),
      false,
    );
  } finally {
    db.exec(`
      DROP TRIGGER fail_completed_status_event_twice;
      DROP TRIGGER fail_failed_status_event
    `);
  }
});

test('completed 状态与完成时间 CAS 失败时不能留下 completed 状态', async () => {
  const fixture = makeExecutionFixture();
  const originalTransition =
    fixture.runs.transitionWithMetadata.bind(fixture.runs);
  let failedOnce = false;
  fixture.runs.transitionWithMetadata = (id, expected, next, patch) => {
    if (
      !failedOnce
      && expected === 'committing'
      && next === 'completed'
      && Object.hasOwn(patch, 'completedAt')
    ) {
      failedOnce = true;
      return false;
    }
    return originalTransition(id, expected, next, patch);
  };

  const run = await fixture.service.start(makeStartInput());

  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /无法从 committing 迁移到 completed/);
});

test('discard 仅允许终态且先标记 discarded 再清理精确 worktree', async () => {
  const fixture = makeExecutionFixture({ waitsForAbort: true });
  const pending = fixture.service.start(makeStartInput());
  await fixture.waitForStatus('running');

  await assert.rejects(
    () => fixture.service.discard(fixture.runId),
    /只有终态运行才能废弃/,
  );
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);

  await fixture.service.cancel(fixture.runId);
  await pending;
  const discarded = await fixture.service.discard(fixture.runId);
  assert.equal(discarded.reviewStatus, 'discarded');
  assert.deepEqual(fixture.repositoryManager.reviewAtDiscard, ['discarded']);
  assert.deepEqual(fixture.repositoryManager.discardCalls, [fixture.runId]);
  assert.equal(existsSync(discarded.worktreePath), false);
});

test('accepted 运行不可 discard', async () => {
  const fixture = makeExecutionFixture();
  await fixture.service.start(makeStartInput());
  await fixture.service.review(fixture.runId, 'accept');

  await assert.rejects(
    () => fixture.service.discard(fixture.runId),
    /已接受的运行不能废弃/,
  );
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);
});

test('review accept 只更新审查状态且不 merge 或清理', async () => {
  const fixture = makeExecutionFixture();
  const completed = await fixture.service.start(makeStartInput());

  const accepted = await fixture.service.review(completed.id, 'accept');

  assert.equal(accepted.status, 'completed');
  assert.equal(accepted.reviewStatus, 'accepted');
  assert.equal(fixture.repositoryManager.discardCalls.length, 0);
  assert.equal(existsSync(accepted.worktreePath), true);
});

test('review rework 保留当前运行和 worktree', async () => {
  const fixture = makeExecutionFixture();
  const completed = await fixture.service.start(makeStartInput());

  const rework = await fixture.service.review(completed.id, 'rework');

  assert.equal(rework.id, completed.id);
  assert.equal(rework.reviewStatus, 'rework');
  assert.equal(existsSync(rework.worktreePath), true);
  assert.equal(fixture.executor.calls.length, 1);
});

test('review rework 后可真实废弃并删除 worktree', async () => {
  const fixture = makeExecutionFixture();
  const completed = await fixture.service.start(makeStartInput());
  const rework = await fixture.service.review(completed.id, 'rework');

  const discarded = await fixture.service.discard(rework.id);

  assert.equal(discarded.reviewStatus, 'discarded');
  assert.deepEqual(fixture.repositoryManager.reviewAtDiscard, ['discarded']);
  assert.deepEqual(fixture.repositoryManager.discardCalls, [rework.id]);
  assert.equal(existsSync(discarded.worktreePath), false);
});

test('discarded 运行仅在 cleanup pending 或 failed 时允许重试', async () => {
  const fixture = makeExecutionFixture();
  for (const cleanupStatus of ['pending', 'failed'] as const) {
    const id = `run-retry-${cleanupStatus}`;
    seedRun(fixture, 'completed', {
      id,
      reviewStatus: 'discarded',
      completedAt: 2,
    });
    if (cleanupStatus === 'failed') {
      getDB().prepare(
        'UPDATE execution_runs SET cleanup_status = ? WHERE id = ?',
      ).run(cleanupStatus, id);
    }
    await fixture.service.discard(id);
  }
  assert.deepEqual(fixture.repositoryManager.discardCalls, [
    'run-retry-pending',
    'run-retry-failed',
  ]);

  for (const cleanupStatus of ['running', 'completed'] as const) {
    const id = `run-blocked-${cleanupStatus}`;
    seedRun(fixture, 'completed', {
      id,
      reviewStatus: 'discarded',
      completedAt: 2,
    });
    getDB().prepare(
      `UPDATE execution_runs
       SET cleanup_status = ?,
           cleanup_owner = CASE WHEN ? = 'running' THEN '11111111-1111-4111-8111-111111111111' ELSE NULL END,
           cleanup_lease_until = CASE WHEN ? = 'running' THEN 9999999999999 ELSE NULL END
       WHERE id = ?`,
    ).run(cleanupStatus, cleanupStatus, cleanupStatus, id);

    await assert.rejects(
      () => fixture.service.discard(id),
      /清理状态不能再次废弃/,
    );
  }
  assert.deepEqual(fixture.repositoryManager.discardCalls, [
    'run-retry-pending',
    'run-retry-failed',
  ]);
});

test('cancel、discard、review 对 API 可预期失败抛出 typed error', async () => {
  const fixture = makeExecutionFixture();
  const completed = await fixture.service.start(makeStartInput());

  await assert.rejects(
    () => fixture.service.cancel(completed.id),
    ExecutionConflictError,
  );
  await assert.rejects(
    () => fixture.service.review('missing-run', 'accept'),
    ExecutionNotFoundError,
  );
  await assert.rejects(
    () => fixture.service.review(completed.id, 'unknown' as never),
    ExecutionValidationError,
  );

  await fixture.service.review(completed.id, 'accept');
  await assert.rejects(
    () => fixture.service.review(completed.id, 'rework'),
    ExecutionConflictError,
  );
  await assert.rejects(
    () => fixture.service.discard(completed.id),
    ExecutionConflictError,
  );
});

test('取消、废弃和审查拒绝 hostile runId', async () => {
  const fixture = makeExecutionFixture();
  for (const runId of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
  ]) {
    await assert.rejects(
      () => fixture.service.cancel(runId as string),
      ExecutionValidationError,
    );
    await assert.rejects(
      () => fixture.service.discard(runId as string),
      ExecutionValidationError,
    );
    await assert.rejects(
      () => fixture.service.review(runId as string, 'accept'),
      ExecutionValidationError,
    );
  }
});

test('start 拒绝不一致输入且不创建运行', async () => {
  const fixture = makeExecutionFixture();
  const input = makeStartInput({
    task: makeTask({ projectId: 'other-project' }),
  });

  await assert.rejects(
    () => fixture.service.start(input),
    /Task 与项目不匹配/,
  );
  assert.equal(fixture.runs.get(fixture.runId), null);
  assert.equal(fixture.executor.calls.length, 0);
});
