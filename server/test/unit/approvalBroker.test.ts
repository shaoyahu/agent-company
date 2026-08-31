import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ApprovalBroker } from '../../src/execution/approvalBroker.js';
import {
  ExecutionConflictError,
  ExecutionNotFoundError,
  ExecutionValidationError,
} from '../../src/execution/domainErrors.js';
import type { ExecutionRunStatus } from '../../src/execution/model.js';
import { getDB } from '../../src/store/db.js';
import {
  ApprovalRequestRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dir: string;
let path: string;
let now: number;

before(() => {
  ({ dir, path } = freshDB());
});

after(() => {
  cleanupDB(dir, path);
});

beforeEach(() => {
  truncateAll();
  getDB().exec(`DELETE FROM projects`);
  new ProjectRepo().create({
    id: 'p1',
    title: '授权测试项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  new RepositoryBindingRepo().create({
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: '/tmp/repository',
    repositoryIdentity: 'repository-sha256',
  });
  now = 1_000;
});

function seedRun(
  id = 'run-1',
  status: ExecutionRunStatus = 'running',
) {
  return new ExecutionRunRepo().create({
    id,
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'binding-1',
    idempotencyKey: `p1:node-dev:${id}`,
    baseCommit: 'abc123',
    managedBranch: `agent/p1/${id}`,
    worktreePath: `/tmp/worktrees/p1/${id}`,
    status,
    permissionSnapshot: {
      'workspace.delete': 'ask',
    },
    reviewStatus: 'pending',
  });
}

function createBroker() {
  return new ApprovalBroker({
    approvals: new ApprovalRequestRepo(),
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
}

test('授权请求持久化并进入等待态后调用 onRequested', async () => {
  seedRun();
  const observed: string[] = [];
  const runStatuses: string[] = [];
  const broker = new ApprovalBroker({
    approvals: new ApprovalRequestRepo(),
    runs: new ExecutionRunRepo(),
    now: () => now,
    onRequested: (approval) => {
      observed.push(`${approval.id}:${approval.status}`);
    },
    onRunUpdated: (run) => runStatuses.push(run.status),
  });

  const pending = broker.request({
    runId: 'run-1',
    permission: 'workspace.delete',
    operation: { action: 'delete', path: 'src/old.ts' },
    expiresAt: now + 10_000,
  }, new AbortController().signal);
  const approval = new ApprovalRequestRepo().listPendingByRun('run-1')[0];
  assert.ok(approval);
  assert.deepEqual(observed, [`${approval.id}:pending`]);
  assert.deepEqual(runStatuses, ['awaiting_approval']);

  broker.resolve(approval.id, { runId: 'run-1', decision: 'deny' });
  assert.equal(await pending, 'deny');
  assert.deepEqual(runStatuses, ['awaiting_approval', 'running']);
});

function waiterCount(broker: ApprovalBroker): number {
  return (
    broker as unknown as {
      waiters: Map<string, unknown>;
    }
  ).waiters.size;
}

async function rejectUnlessSettled<T>(
  promise: Promise<T>,
  timeoutMs = 100,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('等待 Promise 未及时结束')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function observeProcessErrors(): {
  errors: unknown[];
  stop: () => void;
} {
  const errors: unknown[] = [];
  const onUncaughtException = (error: unknown) => {
    errors.push(error);
  };
  const onUnhandledRejection = (error: unknown) => {
    errors.push(error);
  };
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  return {
    errors,
    stop: () => {
      process.removeListener('uncaughtException', onUncaughtException);
      process.removeListener('unhandledRejection', onUnhandledRejection);
    },
  };
}

test('ask 创建真实 pending 请求并等待一次性决定', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);

  const request = approvals.listPendingByRun(run.id)[0]!;
  assert.deepEqual(request.operation, { path: 'src/old.ts' });
  assert.equal(runs.get(run.id)?.status, 'awaiting_approval');

  broker.resolve(request.id, {
    runId: run.id,
    decision: 'allow',
  });

  assert.equal(await pending, 'allow');
  assert.equal(approvals.get(request.id)?.decision, 'allow');
  assert.equal(runs.get(run.id)?.status, 'running');
  assert.equal(waiterCount(broker), 0);
});

test('授权请求严格匹配同一 run 和 permission', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  assert.throws(
    () => broker.resolve('missing-approval', {
      runId: run.id,
      decision: 'allow',
    }),
    ExecutionNotFoundError,
  );
  const pending = broker.request({
    runId: run.id,
    permission: 'command.installDependencies',
    operation: { command: 'npm', args: ['install'] },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const request = approvals.listPendingByRun(run.id)[0]!;

  assert.throws(
    () => broker.resolve(request.id, {
      runId: 'run-2',
      decision: 'allow',
    }),
    ExecutionConflictError,
  );

  getDB().prepare(
    `UPDATE approval_requests SET permission = ? WHERE id = ?`,
  ).run('workspace.delete', request.id);
  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    ExecutionConflictError,
  );

  getDB().prepare(
    `UPDATE approval_requests SET permission = ? WHERE id = ?`,
  ).run('command.installDependencies', request.id);
  broker.resolve(request.id, {
    runId: run.id,
    decision: 'deny',
  });
  assert.equal(await pending, 'deny');
});

test('一次性决定不能重复解决或复用于下一次请求', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const first = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/one.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const firstRequest = approvals.listPendingByRun(run.id)[0]!;
  broker.resolve(firstRequest.id, {
    runId: run.id,
    decision: 'allow',
  });
  assert.equal(await first, 'allow');
  assert.throws(
    () => broker.resolve(firstRequest.id, {
      runId: run.id,
      decision: 'allow',
    }),
    ExecutionConflictError,
  );

  const second = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/two.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const secondRequest = approvals.listPendingByRun(run.id)[0]!;
  assert.notEqual(secondRequest.id, firstRequest.id);
  broker.resolve(secondRequest.id, {
    runId: run.id,
    decision: 'deny',
  });
  assert.equal(await second, 'deny');
});

test('过期请求拒绝解决、拒绝等待器并使运行失败', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 10_000,
  }, new AbortController().signal);
  const request = approvals.listPendingByRun(run.id)[0]!;
  now += 10_000;

  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权请求已过期/,
  );
  await assert.rejects(pending, /授权请求已过期/);
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(runs.get(run.id)?.status, 'failed');
  assert.equal(waiterCount(broker), 0);
});

test('取消运行拒绝全部 pending 且后续不能恢复为允许', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'command.longRunning',
    operation: { command: 'npm test' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const request = approvals.listPendingByRun(run.id)[0]!;

  broker.cancelRun(run.id);
  await assert.rejects(pending, /运行已取消/);
  assert.equal(approvals.get(request.id)?.status, 'cancelled');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(runs.get(run.id)?.status, 'cancelled');
  assert.equal(waiterCount(broker), 0);
  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权请求已取消/,
  );
});

test('外部已取消的运行不能解决 pending 为允许', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const request = approvals.listPendingByRun(run.id)[0]!;
  assert.equal(
    runs.transition(run.id, 'awaiting_approval', 'cancelled'),
    true,
  );

  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /运行已取消/,
  );
  await assert.rejects(pending, /运行已取消/);
  assert.equal(approvals.get(request.id)?.status, 'cancelled');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(waiterCount(broker), 0);
});

test('AbortSignal 立即取消持久化请求并清理等待器', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const controller = new AbortController();
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, controller.signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;

  controller.abort();

  assert.equal(approvals.get(request.id)?.status, 'cancelled');
  assert.equal(runs.get(run.id)?.status, 'cancelled');
  await assert.rejects(pending, /运行已取消/);
  assert.equal(waiterCount(broker), 0);
  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权请求已取消/,
  );
});

test('已取消的 AbortSignal 不创建授权请求', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    broker.request({
      runId: run.id,
      permission: 'workspace.delete',
      operation: { path: 'src/old.ts' },
      expiresAt: now + 60_000,
    }, controller.signal),
    /运行已取消/,
  );
  assert.deepEqual(approvals.listPendingByRun(run.id), []);
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'running');
  assert.equal(waiterCount(broker), 0);
});

test('Broker 重启将遗留 pending 统一过期并使对应运行失败', () => {
  const run = seedRun('run-restart', 'awaiting_approval');
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  });

  createBroker();

  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
  assert.match(
    new ExecutionRunRepo().get(run.id)?.error ?? '',
    /授权等待因服务重启失效/,
  );
});

test('Broker 重启原子失败化 pending 关联的全部非终态运行', () => {
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const nonTerminalStatuses: readonly ExecutionRunStatus[] = [
    'created',
    'preparing',
    'running',
    'awaiting_approval',
    'verifying',
    'committing',
  ];
  for (const status of nonTerminalStatuses) {
    const run = seedRun(`run-restart-${status}`, status);
    approvals.create({
      id: `approval-restart-${status}`,
      executionRunId: run.id,
      permission: 'workspace.delete',
      operation: { path: `src/${status}.ts` },
      expiresAt: now + 60_000,
    });
  }

  createBroker();

  for (const status of nonTerminalStatuses) {
    const request = approvals.get(`approval-restart-${status}`);
    const run = runs.get(`run-restart-${status}`);
    assert.equal(request?.status, 'expired', status);
    assert.equal(request?.decision, undefined, status);
    assert.equal(run?.status, 'failed', status);
    assert.match(run?.error ?? '', /授权等待因服务重启失效/, status);
    assert.equal(run?.completedAt, now, status);
  }
});

test('Broker 重启只关闭终态运行的 pending 请求且不改运行状态', () => {
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const terminalStatuses: readonly ExecutionRunStatus[] = [
    'completed',
    'failed',
    'cancelled',
    'security_blocked',
  ];
  for (const status of terminalStatuses) {
    const run = seedRun(`run-terminal-${status}`, status);
    approvals.create({
      id: `approval-terminal-${status}`,
      executionRunId: run.id,
      permission: 'workspace.delete',
      operation: { path: `src/${status}.ts` },
      expiresAt: now + 60_000,
    });
  }

  createBroker();

  for (const status of terminalStatuses) {
    assert.equal(
      approvals.get(`approval-terminal-${status}`)?.status,
      'expired',
      status,
    );
    assert.equal(runs.get(`run-terminal-${status}`)?.status, status, status);
  }
});

test('Broker 重启将 resolved 但仍等待授权的历史运行标记失败', () => {
  const run = seedRun('run-resolved-restart', 'awaiting_approval');
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    status: 'resolved',
    decision: 'allow',
    resolvedAt: now - 1,
    expiresAt: now + 60_000,
  });

  createBroker();

  assert.equal(approvals.get(request.id)?.status, 'resolved');
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
  assert.match(
    new ExecutionRunRepo().get(run.id)?.error ?? '',
    /授权状态不一致/,
  );
});

test('解决授权时运行状态已漂移则过期请求并拒绝 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const controller = new AbortController();
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, controller.signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  assert.equal(runs.transition(run.id, 'awaiting_approval', 'failed'), true);

  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权决定不再有效/,
  );
  await assert.rejects(pending, /授权决定不再有效/);
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(waiterCount(broker), 0);
});

test('解决授权前运行外部完成会关闭 pending 并清理监听器', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const controller = new AbortController();
  const signal = controller.signal;
  const originalRemoveEventListener = signal.removeEventListener.bind(signal);
  let removeCalls = 0;
  Object.defineProperty(signal, 'removeEventListener', {
    configurable: true,
    value: (...args: Parameters<AbortSignal['removeEventListener']>) => {
      removeCalls += 1;
      return originalRemoveEventListener(...args);
    },
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().prepare(
    `UPDATE execution_runs SET status = 'completed' WHERE id = ?`,
  ).run(run.id);

  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权决定不再有效/,
  );
  await assert.rejects(pending, /授权决定不再有效/);
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(runs.get(run.id)?.status, 'completed');
  assert.equal(removeCalls, 1);
  assert.equal(waiterCount(broker), 0);
});

test('授权过期时运行已外部失败仍关闭 pending 并拒绝 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 1,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  assert.equal(runs.transition(run.id, 'awaiting_approval', 'failed'), true);
  now += 1;

  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'allow',
    }),
    /授权请求已过期/,
  );
  await assert.rejects(pending, /授权请求已过期/);
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(runs.get(run.id)?.status, 'failed');
  assert.equal(waiterCount(broker), 0);
});

test('取消授权时运行已漂移到 committing 仍取消 pending 并拒绝 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const runs = new ExecutionRunRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs,
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().prepare(
    `UPDATE execution_runs SET status = 'committing' WHERE id = ?`,
  ).run(run.id);

  broker.cancelRun(run.id);

  await assert.rejects(pending, /运行已取消/);
  assert.equal(approvals.get(request.id)?.status, 'cancelled');
  assert.equal(runs.get(run.id)?.status, 'committing');
  assert.equal(waiterCount(broker), 0);
});

test('显式解决写库失败时拒绝 waiter 并保留真实数据库错误', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_approval_resume
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'running'
    BEGIN
      SELECT RAISE(ABORT, 'Broker 故障注入');
    END
  `);

  try {
    assert.throws(
      () => broker.resolve(request.id, {
        runId: run.id,
        decision: 'allow',
      }),
      /Broker 故障注入/,
    );
    await assert.rejects(
      rejectUnlessSettled(pending),
      /解决授权失败.*Broker 故障注入/,
    );
    assert.equal(approvals.get(request.id)?.status, 'pending');
    assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'awaiting_approval');
    assert.equal(waiterCount(broker), 0);
  } finally {
    getDB().exec(`DROP TRIGGER fail_broker_approval_resume`);
  }

  createBroker();
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
});

test('显式解决已过期请求写库失败时仍拒绝 waiter', async () => {
  const run = seedRun('run-expired-resolve-failure');
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 10_000,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  now += 10_000;
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_expired_resolve
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'failed' AND OLD.id = 'run-expired-resolve-failure'
    BEGIN
      SELECT RAISE(ABORT, '过期解决故障注入');
    END
  `);

  try {
    assert.throws(
      () => broker.resolve(request.id, {
        runId: run.id,
        decision: 'allow',
      }),
      /过期解决故障注入/,
    );
    await assert.rejects(
      rejectUnlessSettled(pending),
      /授权请求过期处理失败.*过期解决故障注入/,
    );
    assert.equal(waiterCount(broker), 0);
  } finally {
    getDB().exec(`DROP TRIGGER fail_broker_expired_resolve`);
  }

  createBroker();
  assert.equal(approvals.get(request.id)?.status, 'expired');
});

test('显式解决运行漂移且关闭写库失败时仍拒绝 waiter', async () => {
  const run = seedRun('run-drift-resolve-failure');
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().prepare(
    `UPDATE execution_runs SET status = 'failed' WHERE id = ?`,
  ).run(run.id);
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_drift_close
    BEFORE UPDATE OF status ON approval_requests
    WHEN NEW.status = 'expired' AND OLD.id = '${request.id}'
    BEGIN
      SELECT RAISE(ABORT, '漂移关闭故障注入');
    END
  `);

  try {
    assert.throws(
      () => broker.resolve(request.id, {
        runId: run.id,
        decision: 'allow',
      }),
      /漂移关闭故障注入/,
    );
    await assert.rejects(
      rejectUnlessSettled(pending),
      /关闭失效授权失败.*漂移关闭故障注入/,
    );
    assert.equal(waiterCount(broker), 0);
  } finally {
    getDB().exec(`DROP TRIGGER fail_broker_drift_close`);
  }

  createBroker();
  assert.equal(approvals.get(request.id)?.status, 'expired');
});

test('timer 过期写库失败时拒绝 waiter 且不泄漏进程级异常', async () => {
  const run = seedRun('run-timer-failure');
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_timer_expire
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'failed' AND OLD.id = 'run-timer-failure'
    BEGIN
      SELECT RAISE(ABORT, 'timer 故障注入');
    END
  `);
  const observed = observeProcessErrors();

  try {
    const pending = broker.request({
      runId: run.id,
      permission: 'workspace.delete',
      operation: { path: 'src/old.ts' },
      expiresAt: now + 1,
    }, new AbortController().signal);
    void pending.catch(() => undefined);
    const request = approvals.listPendingByRun(run.id)[0]!;
    now += 1;

    await assert.rejects(
      rejectUnlessSettled(pending),
      /授权请求过期处理失败.*timer 故障注入/,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(observed.errors, []);
    assert.equal(waiterCount(broker), 0);
    assert.equal(approvals.get(request.id)?.status, 'pending');
    assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'awaiting_approval');
  } finally {
    observed.stop();
    getDB().exec(`DROP TRIGGER fail_broker_timer_expire`);
  }

  createBroker();
  assert.equal(approvals.listPendingByRun(run.id).length, 0);
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
});

test('Abort 写库失败时拒绝 waiter 且不从 listener 抛出', async () => {
  const run = seedRun('run-abort-failure');
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const controller = new AbortController();
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, controller.signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_abort_cancel
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'cancelled' AND OLD.id = 'run-abort-failure'
    BEGIN
      SELECT RAISE(ABORT, 'Abort 故障注入');
    END
  `);
  const observed = observeProcessErrors();

  try {
    assert.doesNotThrow(() => controller.abort());
    await assert.rejects(
      rejectUnlessSettled(pending),
      /取消运行失败.*Abort 故障注入/,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(observed.errors, []);
    assert.equal(waiterCount(broker), 0);
    assert.equal(approvals.get(request.id)?.status, 'pending');
    assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'awaiting_approval');
  } finally {
    observed.stop();
    getDB().exec(`DROP TRIGGER fail_broker_abort_cancel`);
  }

  createBroker();
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
});

test('显式取消写库失败时拒绝 waiter 后向调用方抛真实错误', async () => {
  const run = seedRun('run-explicit-cancel-failure');
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  void pending.catch(() => undefined);
  const request = approvals.listPendingByRun(run.id)[0]!;
  getDB().exec(`
    CREATE TEMP TRIGGER fail_broker_explicit_cancel
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'cancelled'
      AND OLD.id = 'run-explicit-cancel-failure'
    BEGIN
      SELECT RAISE(ABORT, '显式取消故障注入');
    END
  `);

  try {
    assert.throws(
      () => broker.cancelRun(run.id),
      /显式取消故障注入/,
    );
    await assert.rejects(
      rejectUnlessSettled(pending),
      /取消运行失败.*显式取消故障注入/,
    );
    assert.equal(waiterCount(broker), 0);
    assert.equal(approvals.get(request.id)?.status, 'pending');
    assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'awaiting_approval');
  } finally {
    getDB().exec(`DROP TRIGGER fail_broker_explicit_cancel`);
  }

  createBroker();
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'failed');
});

test('监听注册期间同步 abort 不留下请求或 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const controller = new AbortController();
  const signal = controller.signal;
  const originalAddEventListener = signal.addEventListener.bind(signal);
  Object.defineProperty(signal, 'addEventListener', {
    configurable: true,
    value: (...args: unknown[]) => {
      controller.abort();
      return (originalAddEventListener as (...values: unknown[]) => void)(...args);
    },
  });

  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, signal);
  void pending.catch(() => undefined);
  assert.equal(signal.aborted, true);
  assert.deepEqual(approvals.listPendingByRun(run.id), []);
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'running');
  assert.equal(waiterCount(broker), 0);
  await assert.rejects(pending, /运行已取消/);
});

test('授权创建事务期间同步 abort 会原子取消并清零 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const controller = new AbortController();
  getDB().function('abort_during_approval_create', () => {
    controller.abort();
    return 1;
  });
  getDB().exec(`
    CREATE TEMP TRIGGER abort_during_approval_create
    BEFORE UPDATE OF status ON execution_runs
    WHEN NEW.status = 'awaiting_approval'
    BEGIN
      SELECT abort_during_approval_create();
    END
  `);

  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: now + 60_000,
  }, controller.signal);
  void pending.catch(() => undefined);

  try {
    const row = getDB().prepare(
      `SELECT status FROM approval_requests WHERE execution_run_id = ?`,
    ).get(run.id) as { status: string } | undefined;
    assert.equal(row?.status, 'cancelled');
    assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'cancelled');
    assert.equal(waiterCount(broker), 0);
    await assert.rejects(pending, /运行已取消/);
  } finally {
    getDB().exec(`DROP TRIGGER abort_during_approval_create`);
  }
});

test('waiter 注册期间同步 abort 会清理已取消请求和 waiter', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });
  const controller = new AbortController();
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    controller.abort();
    return originalSetTimeout(handler, timeout, ...args);
  }) as typeof setTimeout;

  let pending: Promise<unknown>;
  try {
    pending = broker.request({
      runId: run.id,
      permission: 'workspace.delete',
      operation: { path: 'src/old.ts' },
      expiresAt: now + 60_000,
    }, controller.signal);
    void pending.catch(() => undefined);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  const request = getDB().prepare(
    `SELECT id, status FROM approval_requests WHERE execution_run_id = ?`,
  ).get(run.id) as { id: string; status: string };
  assert.equal(request.status, 'cancelled');
  assert.equal(new ExecutionRunRepo().get(run.id)?.status, 'cancelled');
  assert.equal(waiterCount(broker), 0);
  await assert.rejects(pending!, /运行已取消/);
});

test('请求参数和决定使用严格白名单', async () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const broker = new ApprovalBroker({
    approvals,
    runs: new ExecutionRunRepo(),
    now: () => now,
  });

  for (const permission of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
  ]) {
    assert.throws(
      () => broker.request({
        runId: run.id,
        permission: permission as never,
        operation: {},
        expiresAt: now + 60_000,
      }, new AbortController().signal),
      /未知执行权限/,
    );
  }

  for (const runId of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'prototype',
  ]) {
    assert.throws(
      () => broker.request({
        runId: runId as never,
        permission: 'workspace.delete',
        operation: {},
        expiresAt: now + 60_000,
      }, new AbortController().signal),
      /执行运行 ID 无效/,
    );
  }

  for (const operation of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    [],
  ]) {
    assert.throws(
      () => broker.request({
        runId: run.id,
        permission: 'workspace.delete',
        operation: operation as never,
        expiresAt: now + 60_000,
      }, new AbortController().signal),
      /授权操作必须是对象/,
    );
  }

  for (const expiresAt of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    -1,
    now,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(
      () => broker.request({
        runId: run.id,
        permission: 'workspace.delete',
        operation: {},
        expiresAt: expiresAt as never,
      }, new AbortController().signal),
      /授权过期时间无效/,
    );
  }

  const pending = broker.request({
    runId: run.id,
    permission: 'workspace.delete',
    operation: {},
    expiresAt: now + 60_000,
  }, new AbortController().signal);
  const request = approvals.listPendingByRun(run.id)[0]!;
  assert.throws(
    () => broker.resolve(request.id, {
      runId: run.id,
      decision: 'ask',
    }),
    ExecutionValidationError,
  );
  for (const decision of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
  ]) {
    assert.throws(
      () => broker.resolve(request.id, {
        runId: run.id,
        decision: decision as never,
      }),
      ExecutionValidationError,
    );
  }
  broker.resolve(request.id, {
    runId: run.id,
    decision: 'deny',
  });
  assert.equal(await pending, 'deny');
});
