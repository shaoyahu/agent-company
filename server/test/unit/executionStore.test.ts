import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { getDB } from '../../src/store/db.js';
import {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { DomainConflictError } from '../../src/domainErrors.js';
import { ProjectRepo } from '../../src/store/repository.js';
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
  getDB().exec(`DELETE FROM projects`);
  new ProjectRepo().create({
    id: 'p1',
    title: '执行测试项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
});

function makeBinding(over: Record<string, unknown> = {}) {
  return {
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: '/tmp/repository',
    repositoryIdentity: 'repository-sha256',
    ...over,
  };
}

function makeRun(over: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'binding-1',
    idempotencyKey: 'p1:node-dev:1',
    baseCommit: 'abc123',
    managedBranch: 'agent/p1/run-1',
    worktreePath: '/tmp/worktrees/p1/run-1',
    status: 'created' as const,
    permissionSnapshot: {
      'workspace.read': 'allow',
      'workspace.write': 'ask',
      'git.remoteWrite': 'deny',
    },
    reviewStatus: 'pending' as const,
    ...over,
  };
}

function seedRun(): ReturnType<ExecutionRunRepo['create']> {
  new RepositoryBindingRepo().create(makeBinding());
  return new ExecutionRunRepo().create(makeRun());
}

test('RepositoryBindingRepo 创建、更新、查询和删除绑定', () => {
  const bindings = new RepositoryBindingRepo();
  const created = bindings.create(makeBinding());
  assert.equal(created.projectId, 'p1');
  assert.equal(bindings.get(created.id)?.repositoryRoot, '/tmp/repository');
  assert.equal(bindings.getByProject('p1')?.repositoryIdentity, 'repository-sha256');
  assert.deepEqual(bindings.list().map((item) => item.id), ['binding-1']);

  const updated = bindings.upsert({
    ...makeBinding(),
    repositoryRoot: '/tmp/repository-new',
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(bindings.getByProject('p1')?.repositoryRoot, '/tmp/repository-new');
  assert.equal(bindings.delete(created.id), true);
  assert.equal(bindings.get(created.id), null);
});

test('RepositoryBindingRepo.deleteIfUnused 仅删除同项目且没有运行的绑定', () => {
  const bindings = new RepositoryBindingRepo();
  const created = bindings.create(makeBinding());

  assert.equal(bindings.deleteIfUnused(created.id, 'other-project'), false);
  assert.equal(bindings.get(created.id)?.id, created.id);
  assert.equal(bindings.deleteIfUnused(created.id, 'p1'), true);
  assert.equal(bindings.get(created.id), null);
});

test('RepositoryBindingRepo.deleteIfUnused 存在运行时返回 false', () => {
  const bindings = new RepositoryBindingRepo();
  const created = bindings.create(makeBinding());
  new ExecutionRunRepo().create(makeRun());

  assert.equal(bindings.deleteIfUnused(created.id, 'p1'), false);
  assert.equal(bindings.get(created.id)?.id, created.id);
});

test('RepositoryBindingRepo.deleteIfUnused 将并发 FK 冲突映射为稳定领域错误', () => {
  const bindings = new RepositoryBindingRepo();
  const created = bindings.create(makeBinding());
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER inject_run_before_binding_delete
    BEFORE DELETE ON repository_bindings
    WHEN OLD.id = 'binding-1'
    BEGIN
      INSERT INTO execution_runs (
        id, project_id, workflow_node_id, agent_id, executor_id,
        repository_binding_id, idempotency_key, base_commit, managed_branch,
        worktree_path, status, permission_snapshot, review_status,
        cleanup_status, created_at, updated_at
      ) VALUES (
        'run-concurrent', 'p1', 'node-dev', 'agent-dev', 'claude-code',
        OLD.id, 'p1:concurrent', 'abc123', 'agent/p1/run-concurrent',
        '/tmp/worktrees/p1/run-concurrent', 'created',
        '{"workspace.read":"allow"}', 'pending', 'pending', 1, 1
      );
    END
  `);

  try {
    assert.throws(
      () => bindings.deleteIfUnused(created.id, 'p1'),
      (error) => (
        error instanceof DomainConflictError
        && error.message === '仓库绑定已有运行，不能删除'
      ),
    );
    assert.equal(bindings.get(created.id)?.id, created.id);
    assert.equal(new ExecutionRunRepo().get('run-concurrent'), null);
  } finally {
    db.exec(`DROP TRIGGER inject_run_before_binding_delete`);
  }
});

test('ExecutionRunRepo 创建、按项目查询并按幂等键读取', () => {
  const runs = new ExecutionRunRepo();
  new RepositoryBindingRepo().create(makeBinding());
  const created = runs.create(makeRun());
  assert.deepEqual(created.permissionSnapshot, {
    'workspace.read': 'allow',
    'workspace.write': 'ask',
    'git.remoteWrite': 'deny',
  });
  assert.equal(created.cleanupStatus, 'pending');
  assert.equal(created.cleanupBranchHead, null);
  assert.equal(created.cleanupOwner, null);
  assert.equal(created.cleanupLeaseUntil, null);
  assert.equal(runs.get(created.id)?.workflowNodeId, 'node-dev');
  assert.equal(runs.getByIdempotencyKey(created.idempotencyKey)?.id, created.id);
  assert.deepEqual(runs.listByProject('p1').map((run) => run.id), ['run-1']);
});

test('ExecutionRunRepo 创建时忽略伪造的清理状态和分支 HEAD', () => {
  const runs = new ExecutionRunRepo();
  new RepositoryBindingRepo().create(makeBinding());
  const created = runs.create({
    ...makeRun(),
    cleanupStatus: 'completed',
    cleanupBranchHead: 'a'.repeat(40),
  } as never);

  assert.equal(created.cleanupStatus, 'pending');
  assert.equal(created.cleanupBranchHead, null);
  assert.equal(runs.get(created.id)?.cleanupStatus, 'pending');
  assert.equal(runs.get(created.id)?.cleanupBranchHead, null);
});

test('ExecutionRunRepo 按仓库绑定查询和计数', () => {
  const runs = new ExecutionRunRepo();
  new RepositoryBindingRepo().create(makeBinding());
  runs.create(makeRun());
  runs.create(makeRun({
    id: 'run-2',
    idempotencyKey: 'p1:node-dev:2',
    managedBranch: 'agent/p1/run-2',
    worktreePath: '/tmp/worktrees/p1/run-2',
  }));

  assert.deepEqual(
    runs.listByBinding('binding-1').map((run) => run.id).sort(),
    ['run-1', 'run-2'],
  );
  assert.equal(runs.countByBinding('binding-1'), 2);
  for (const hostile of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
  ]) {
    assert.deepEqual(runs.listByBinding(hostile as string), []);
    assert.equal(runs.countByBinding(hostile as string), 0);
  }
});

test('ExecutionRunRepo 拒绝关联其他项目的仓库绑定', () => {
  const projects = new ProjectRepo();
  projects.create({
    id: 'p2',
    title: '其他项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  new RepositoryBindingRepo().create(makeBinding({ projectId: 'p2' }));

  const runs = new ExecutionRunRepo();
  assert.throws(
    () => runs.create(makeRun()),
    /仓库绑定与执行运行必须属于同一项目/,
  );
  assert.equal(runs.get('run-1'), null);
});

test('ExecutionRunRepo 使用期望状态原子迁移', () => {
  const runs = new ExecutionRunRepo();
  new RepositoryBindingRepo().create(makeBinding());
  const created = runs.create(makeRun());
  assert.equal(runs.transition(created.id, 'created', 'preparing'), true);
  assert.equal(runs.transition(created.id, 'created', 'running'), false);
  assert.equal(runs.get(created.id)?.status, 'preparing');
});

test('ExecutionRunRepo 单 SQL CAS 同时迁移状态和失败元数据', () => {
  const runs = new ExecutionRunRepo();
  const events = new ExecutionEventRepo();
  const created = seedRun();
  events.append(created.id, 'log', { message: '迁移前事件' });

  assert.equal(
    runs.transitionWithMetadata(created.id, 'created', 'failed', {
      error: '准备阶段失败',
      startedAt: 100,
      completedAt: 123,
    }),
    true,
  );
  assert.deepEqual(
    {
      status: runs.get(created.id)?.status,
      error: runs.get(created.id)?.error,
      startedAt: runs.get(created.id)?.startedAt,
      completedAt: runs.get(created.id)?.completedAt,
    },
    {
      status: 'failed',
      error: '准备阶段失败',
      startedAt: 100,
      completedAt: 123,
    },
  );
  assert.deepEqual(
    events.list(created.id, 0, 10).map((event) => ({
      sequence: event.sequence,
      type: event.type,
      payload: event.payload,
    })),
    [
      {
        sequence: 1,
        type: 'log',
        payload: { message: '迁移前事件' },
      },
      {
        sequence: 2,
        type: 'status',
        payload: {
          status: 'failed',
          error: '准备阶段失败',
        },
      },
    ],
  );
});

test('ExecutionRunRepo status 事件写入失败时回滚状态和元数据', () => {
  const runs = new ExecutionRunRepo();
  const events = new ExecutionEventRepo();
  const created = seedRun();
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_execution_status_event
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
    BEGIN
      SELECT RAISE(ABORT, 'status 事件故障注入');
    END
  `);

  try {
    assert.throws(
      () => runs.transitionWithMetadata(created.id, 'created', 'failed', {
        error: '不应持久化',
        startedAt: 100,
        completedAt: 123,
      }),
      /status 事件故障注入/,
    );
    assert.deepEqual(
      {
        status: runs.get(created.id)?.status,
        error: runs.get(created.id)?.error,
        startedAt: runs.get(created.id)?.startedAt,
        completedAt: runs.get(created.id)?.completedAt,
      },
      {
        status: 'created',
        error: undefined,
        startedAt: undefined,
        completedAt: undefined,
      },
    );
    assert.deepEqual(events.list(created.id, 0, 10), []);
  } finally {
    db.exec(`DROP TRIGGER fail_execution_status_event`);
  }
});

test('ExecutionRunRepo 并发终态 CAS 仅一个原因与状态同时胜出', () => {
  const first = new ExecutionRunRepo();
  const second = new ExecutionRunRepo();
  const created = seedRun();

  const results = [
    first.transitionWithMetadata(created.id, 'created', 'failed', {
      error: '普通失败',
      completedAt: 100,
    }),
    second.transitionWithMetadata(created.id, 'created', 'cancelled', {
      error: '并发取消',
      completedAt: 200,
    }),
  ];

  assert.deepEqual(results, [true, false]);
  assert.deepEqual(
    {
      status: first.get(created.id)?.status,
      error: first.get(created.id)?.error,
      completedAt: first.get(created.id)?.completedAt,
    },
    {
      status: 'failed',
      error: '普通失败',
      completedAt: 100,
    },
  );
});

test('ExecutionRunRepo 使用期望状态原子更新运行字段', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  assert.equal(runs.update(created.id, 'created', {
    error: '准备失败',
    startedAt: 100,
    completedAt: 200,
  }), true);
  assert.equal(runs.update(created.id, 'running', {
    error: '不应覆盖',
  }), false);
  assert.deepEqual(runs.get(created.id), {
    ...created,
    error: '准备失败',
    startedAt: 100,
    completedAt: 200,
    updatedAt: runs.get(created.id)?.updatedAt,
  });
});

test('ExecutionRunRepo 普通更新拒绝修改 reviewStatus 和 cleanupStatus', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();

  assert.throws(
    () => runs.update(created.id, 'created', {
      reviewStatus: 'discarded',
    } as never),
    /普通更新不能修改审查或清理状态/,
  );
  assert.throws(
    () => runs.update(created.id, 'created', {
      cleanupStatus: 'running',
    } as never),
    /普通更新不能修改审查或清理状态/,
  );
  assert.equal(runs.get(created.id)?.reviewStatus, 'pending');
  assert.equal(runs.get(created.id)?.cleanupStatus, 'pending');
});

test('ExecutionRunRepo 使用 CAS 转换 reviewStatus 并支持 rework 后 discarded', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();

  assert.equal(
    runs.transitionReview(created.id, 'pending', 'rework'),
    true,
  );
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'accepted'),
    false,
  );
  assert.equal(
    runs.transitionReview(created.id, 'rework', 'discarded'),
    true,
  );
  assert.throws(
    () => runs.transitionReview(created.id, 'discarded', 'pending'),
    /非法审查状态迁移/,
  );
  assert.equal(runs.get(created.id)?.reviewStatus, 'discarded');
});

test('ExecutionRunRepo cleanup claim 并发只有一个成功并可完成', () => {
  const first = new ExecutionRunRepo();
  const second = new ExecutionRunRepo();
  const created = seedRun();
  const firstOwner = randomUUID();
  const secondOwner = randomUUID();
  const now = 1_000;
  assert.equal(
    first.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );

  assert.deepEqual(
    [
      first.claimCleanup(created.id, firstOwner, now, 60_000),
      second.claimCleanup(created.id, secondOwner, now, 60_000),
    ],
    [true, false],
  );
  assert.equal(first.get(created.id)?.cleanupStatus, 'running');
  assert.equal(first.get(created.id)?.cleanupOwner, firstOwner);
  assert.equal(first.get(created.id)?.cleanupLeaseUntil, 61_000);
  assert.equal(first.finishCleanup(created.id, firstOwner), true);
  assert.equal(second.failCleanup(created.id, secondOwner), false);
  assert.equal(first.get(created.id)?.cleanupStatus, 'completed');
  assert.equal(first.get(created.id)?.cleanupOwner, null);
  assert.equal(first.get(created.id)?.cleanupLeaseUntil, null);
});

test('ExecutionRunRepo cleanup 未过期不可接管，过期后允许新 owner 恢复', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  const firstOwner = randomUUID();
  const secondOwner = randomUUID();
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );

  assert.equal(runs.claimCleanup(created.id, firstOwner, 1_000, 60_000), true);
  assert.equal(runs.claimCleanup(created.id, secondOwner, 60_999, 60_000), false);
  assert.equal(runs.finishCleanup(created.id, secondOwner), false);
  assert.equal(runs.failCleanup(created.id, secondOwner), false);
  assert.equal(runs.claimCleanup(created.id, secondOwner, 61_000, 60_000), true);
  assert.equal(runs.finishCleanup(created.id, firstOwner), false);
  assert.equal(runs.failCleanup(created.id, secondOwner), true);
  assert.equal(runs.claimCleanup(created.id, firstOwner, 62_000, 60_000), true);
  assert.deepEqual(
    {
      status: runs.get(created.id)?.cleanupStatus,
      owner: runs.get(created.id)?.cleanupOwner,
      leaseUntil: runs.get(created.id)?.cleanupLeaseUntil,
    },
    {
      status: 'running',
      owner: firstOwner,
      leaseUntil: 122_000,
    },
  );
});

test('ExecutionRunRepo cleanup 续租只允许未过期的当前 owner 原子更新', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  const firstOwner = randomUUID();
  const secondOwner = randomUUID();
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );
  assert.equal(runs.claimCleanup(created.id, firstOwner, 1_000, 120_000), true);

  assert.equal(
    runs.renewCleanupLease(created.id, secondOwner, 2_000, 123_000),
    false,
  );
  assert.equal(
    runs.renewCleanupLease(created.id, firstOwner, 2_000, 123_000),
    true,
  );
  assert.equal(runs.get(created.id)?.cleanupLeaseUntil, 123_000);
  assert.equal(
    runs.claimCleanup(created.id, secondOwner, 123_000, 120_000),
    true,
  );
  assert.equal(
    runs.renewCleanupLease(created.id, firstOwner, 123_001, 243_001),
    false,
  );
  assert.equal(runs.get(created.id)?.cleanupOwner, secondOwner);
});

test('ExecutionRunRepo cleanup 续租拒绝 hostile 时间和越界截止时间', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  const owner = randomUUID();
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );
  assert.equal(runs.claimCleanup(created.id, owner, 1_000, 120_000), true);

  for (const hostile of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'not-a-uuid',
  ]) {
    assert.throws(
      () => runs.renewCleanupLease(
        created.id,
        hostile as string,
        2_000,
        122_000,
      ),
      /清理 owner 无效/,
    );
  }
  for (const hostile of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
    1.5,
  ]) {
    assert.throws(
      () => runs.renewCleanupLease(
        created.id,
        owner,
        hostile as number,
        122_000,
      ),
      /清理时间无效/,
    );
  }
  for (const hostile of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2_000,
    602_001,
    1.5,
  ]) {
    assert.throws(
      () => runs.renewCleanupLease(
        created.id,
        owner,
        2_000,
        hostile as number,
      ),
      /清理租约截止时间无效/,
    );
  }
});

test('ExecutionRunRepo cleanup claim 使用默认租约并拒绝非法参数', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  const owner = randomUUID();
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );

  for (const hostile of [
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'not-a-uuid',
  ]) {
    assert.throws(
      () => runs.claimCleanup(created.id, hostile as string, 1_000, 60_000),
      /清理 owner 无效/,
    );
  }
  for (const hostile of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
    1.5,
  ]) {
    assert.throws(
      () => runs.claimCleanup(created.id, owner, hostile as number, 60_000),
      /清理时间无效/,
    );
  }
  for (const hostile of [
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    1.5,
    600_001,
  ]) {
    assert.throws(
      () => runs.claimCleanup(created.id, owner, 1_000, hostile as number),
      /清理租约无效/,
    );
  }

  assert.equal(runs.claimCleanup(created.id, owner, 1_000), true);
  assert.equal(runs.get(created.id)?.cleanupLeaseUntil, 121_000);
});

test('ExecutionRunRepo cleanup 分支 HEAD 只能由当前 owner 登记且不可替换', () => {
  const runs = new ExecutionRunRepo();
  const created = seedRun();
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const head = 'b'.repeat(40);
  assert.equal(
    runs.transitionReview(created.id, 'pending', 'discarded'),
    true,
  );
  assert.equal(runs.claimCleanup(created.id, owner, 1_000, 600_000), true);

  assert.equal(runs.setCleanupBranchHead(created.id, otherOwner, head), false);
  assert.equal(runs.setCleanupBranchHead(created.id, owner, head), true);
  assert.equal(
    runs.setCleanupBranchHead(created.id, owner, 'c'.repeat(40)),
    false,
  );
  assert.equal(runs.get(created.id)?.cleanupBranchHead, head);
});

test('ExecutionRunRepo 拒绝非法迁移', () => {
  const runs = new ExecutionRunRepo();
  new RepositoryBindingRepo().create(makeBinding());
  const created = runs.create(makeRun());
  assert.throws(
    () => runs.transition(created.id, 'created', 'completed'),
    /非法执行状态迁移/,
  );
});

test('损坏的 permission_snapshot 明确报错', () => {
  const runs = new ExecutionRunRepo();
  const run = seedRun();
  getDB()
    .prepare(`UPDATE execution_runs SET permission_snapshot = '[' WHERE id = ?`)
    .run(run.id);
  let caught: unknown;
  try {
    runs.get(run.id);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /执行权限快照 JSON 无效/);
  assert.ok(caught.cause instanceof SyntaxError);
});

test('执行运行拒绝未知状态、审查状态、权限和策略', () => {
  const runs = new ExecutionRunRepo();
  const run = seedRun();
  const db = getDB();

  db.prepare(`UPDATE execution_runs SET status = 'unknown' WHERE id = ?`).run(run.id);
  assert.throws(() => runs.get(run.id), /未知执行状态/);
  db.prepare(`UPDATE execution_runs SET status = 'created', review_status = 'unknown' WHERE id = ?`)
    .run(run.id);
  assert.throws(() => runs.get(run.id), /未知审查状态/);
  db.pragma('ignore_check_constraints = ON');
  db.prepare(`UPDATE execution_runs SET review_status = 'pending', cleanup_status = 'unknown' WHERE id = ?`)
    .run(run.id);
  db.pragma('ignore_check_constraints = OFF');
  assert.throws(() => runs.get(run.id), /未知清理状态/);
  db.prepare(
    `UPDATE execution_runs
     SET cleanup_status = 'pending', cleanup_branch_head = 123
     WHERE id = ?`,
  ).run(run.id);
  assert.throws(() => runs.get(run.id), /清理分支 HEAD 无效/);
  db.prepare(
    `UPDATE execution_runs
     SET cleanup_branch_head = NULL, cleanup_owner = 123
     WHERE id = ?`,
  ).run(run.id);
  assert.throws(() => runs.get(run.id), /清理 owner 无效/);
  db.prepare(
    `UPDATE execution_runs
     SET cleanup_owner = NULL, cleanup_lease_until = 'invalid'
     WHERE id = ?`,
  ).run(run.id);
  assert.throws(() => runs.get(run.id), /清理租约截止时间无效/);
  db.prepare(
    `UPDATE execution_runs
     SET cleanup_lease_until = NULL, permission_snapshot = ?
     WHERE id = ?`,
  )
    .run('{"__proto__":"allow"}', run.id);
  assert.throws(() => runs.get(run.id), /未知执行权限/);
  db.prepare(`UPDATE execution_runs SET permission_snapshot = ? WHERE id = ?`)
    .run('{"workspace.read":"always"}', run.id);
  assert.throws(() => runs.get(run.id), /未知权限策略/);
});

test('PermissionPolicyRepo 按作用域 upsert、查询和删除', () => {
  const policies = new PermissionPolicyRepo();
  const created = policies.upsert({
    scopeType: 'project',
    scopeId: 'p1',
    permission: 'workspace.write',
    decision: 'ask',
  });
  const updated = policies.upsert({
    scopeType: 'project',
    scopeId: 'p1',
    permission: 'workspace.write',
    decision: 'allow',
  });
  assert.equal(updated.id, created.id);
  assert.equal(
    policies.get('project', 'p1', 'workspace.write')?.decision,
    'allow',
  );
  assert.equal(
    policies.getProject('p1', 'workspace.write')?.decision,
    'allow',
  );
  assert.deepEqual(
    policies.listByProject('p1').map((policy) => policy.permission),
    ['workspace.write'],
  );
  assert.equal(policies.delete(created.id), true);
  assert.equal(policies.get('project', 'p1', 'workspace.write'), null);
});

test('PermissionPolicyRepo.upsertMany 第二条失败时回滚第一条', () => {
  const policies = new PermissionPolicyRepo();
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_second_permission_policy
    BEFORE INSERT ON permission_policies
    WHEN NEW.permission = 'workspace.write'
    BEGIN
      SELECT RAISE(ABORT, '第二条权限故障注入');
    END
  `);

  try {
    assert.throws(
      () => policies.upsertMany('project', 'p1', [
        {
          permission: 'workspace.read',
          decision: 'allow',
        },
        {
          permission: 'workspace.write',
          decision: 'deny',
        },
      ]),
      /第二条权限故障注入/,
    );
    assert.equal(
      policies.getProject('p1', 'workspace.read'),
      null,
      '第一条权限必须随事务回滚',
    );
    assert.equal(policies.getProject('p1', 'workspace.write'), null);
  } finally {
    db.exec(`DROP TRIGGER fail_second_permission_policy`);
  }
});

test('PermissionPolicyRepo 拒绝未知作用域、权限和策略', () => {
  const policies = new PermissionPolicyRepo();
  const policy = policies.upsert({
    scopeType: 'project',
    scopeId: 'p1',
    permission: 'workspace.write',
    decision: 'ask',
  });
  const db = getDB();

  db.prepare(`UPDATE permission_policies SET scope_type = 'unknown' WHERE id = ?`)
    .run(policy.id);
  assert.throws(() => policies.getById(policy.id), /未知权限作用域/);
  db.prepare(`UPDATE permission_policies SET scope_type = 'project', permission = '__proto__' WHERE id = ?`)
    .run(policy.id);
  assert.throws(() => policies.listByProject('p1'), /未知执行权限/);
  db.prepare(`UPDATE permission_policies SET permission = 'workspace.write', decision = 'always' WHERE id = ?`)
    .run(policy.id);
  assert.throws(() => policies.listByProject('p1'), /未知权限策略/);
});

test('ApprovalRequestRepo 保存 operation 并原子解决 pending 请求', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-1',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    status: 'pending',
    expiresAt: Date.now() + 60_000,
  });
  assert.deepEqual(request.operation, { path: 'src/old.ts' });
  assert.deepEqual(
    approvals.listPendingByRun(run.id).map((item) => item.id),
    ['approval-1'],
  );
  assert.equal(approvals.resolve(request.id, 'allow'), true);
  assert.equal(approvals.resolve(request.id, 'deny'), false);
  assert.equal(approvals.get(request.id)?.status, 'resolved');
  assert.equal(approvals.get(request.id)?.decision, 'allow');
});

test('ApprovalRequestRepo 创建请求和运行进入等待状态使用同一事务', () => {
  const run = seedRun();
  const runs = new ExecutionRunRepo();
  const events = new ExecutionEventRepo();
  assert.equal(runs.transition(run.id, 'created', 'preparing'), true);
  assert.equal(runs.transition(run.id, 'preparing', 'running'), true);
  const approvals = new ApprovalRequestRepo();
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_approval_awaiting
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
      AND json_extract(NEW.payload, '$.status') = 'awaiting_approval'
    BEGIN
      SELECT RAISE(ABORT, '创建授权故障注入');
    END
  `);

  try {
    assert.throws(
      () => approvals.createAndAwaitRun({
        id: 'approval-create-rollback',
        executionRunId: run.id,
        permission: 'workspace.delete',
        operation: { path: 'src/old.ts' },
        expiresAt: Date.now() + 60_000,
      }),
      /创建授权故障注入/,
    );
    assert.equal(approvals.get('approval-create-rollback'), null);
    assert.equal(runs.get(run.id)?.status, 'running');
    assert.equal(
      events.list(run.id, 0, 10).some(
        (event) => event.payload.status === 'awaiting_approval',
      ),
      false,
    );
  } finally {
    db.exec(`DROP TRIGGER fail_approval_awaiting`);
  }
});

test('ApprovalRequestRepo 解决请求和运行恢复使用同一事务', () => {
  const run = seedRun();
  const runs = new ExecutionRunRepo();
  const events = new ExecutionEventRepo();
  assert.equal(runs.transition(run.id, 'created', 'preparing'), true);
  assert.equal(runs.transition(run.id, 'preparing', 'running'), true);
  assert.equal(runs.transition(run.id, 'running', 'awaiting_approval'), true);
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-resolve-transaction',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: Date.now() + 60_000,
  });
  const db = getDB();
  db.exec(`
    CREATE TEMP TRIGGER fail_approval_resume
    BEFORE INSERT ON execution_events
    WHEN NEW.type = 'status'
      AND json_extract(NEW.payload, '$.status') = 'running'
    BEGIN
      SELECT RAISE(ABORT, '解决授权故障注入');
    END
  `);

  try {
    assert.throws(
      () => approvals.resolveAndResumeRun(request.id, 'allow'),
      /解决授权故障注入/,
    );
    assert.equal(approvals.get(request.id)?.status, 'pending');
    assert.equal(approvals.get(request.id)?.decision, undefined);
    assert.equal(runs.get(run.id)?.status, 'awaiting_approval');
    assert.equal(
      events.list(run.id, 0, 10).filter(
        (event) => event.payload.status === 'running',
      ).length,
      1,
    );
  } finally {
    db.exec(`DROP TRIGGER fail_approval_resume`);
  }

  assert.equal(approvals.resolveAndResumeRun(request.id, 'allow'), true);
  assert.equal(approvals.get(request.id)?.status, 'resolved');
  assert.equal(approvals.get(request.id)?.decision, 'allow');
  assert.equal(runs.get(run.id)?.status, 'running');
  assert.equal(
    events.list(run.id, 0, 10).filter(
      (event) => event.payload.status === 'running',
    ).length,
    2,
  );
});

test('ApprovalRequestRepo 运行状态不满足预期时保持授权 pending', () => {
  const run = seedRun();
  const runs = new ExecutionRunRepo();
  assert.equal(runs.transition(run.id, 'created', 'preparing'), true);
  assert.equal(runs.transition(run.id, 'preparing', 'running'), true);
  assert.equal(runs.transition(run.id, 'running', 'awaiting_approval'), true);
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-run-mismatch',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(runs.transition(run.id, 'awaiting_approval', 'failed'), true);

  assert.equal(approvals.resolveAndResumeRun(request.id, 'allow'), false);
  assert.equal(approvals.get(request.id)?.status, 'pending');
  assert.equal(approvals.get(request.id)?.decision, undefined);
  assert.equal(runs.get(run.id)?.status, 'failed');
});

test('ApprovalRequestRepo 原子关闭运行漂移后遗留的 pending 请求', () => {
  const run = seedRun();
  const runs = new ExecutionRunRepo();
  assert.equal(runs.transition(run.id, 'created', 'preparing'), true);
  assert.equal(runs.transition(run.id, 'preparing', 'running'), true);
  assert.equal(runs.transition(run.id, 'running', 'awaiting_approval'), true);
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-close-after-run-drift',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(runs.transition(run.id, 'awaiting_approval', 'failed'), true);

  assert.deepEqual(
    approvals.closePendingForInactiveRun(request.id, 'expired'),
    {
      requestStatus: 'expired',
      runStatus: 'failed',
      closed: true,
    },
  );
  assert.equal(approvals.get(request.id)?.status, 'expired');
  assert.equal(runs.get(run.id)?.status, 'failed');
  assert.deepEqual(
    approvals.closePendingForInactiveRun(request.id, 'cancelled'),
    {
      requestStatus: 'expired',
      runStatus: 'failed',
      closed: false,
    },
  );
});

test('ApprovalRequestRepo 过期和取消失败时整体回滚', () => {
  for (const scenario of [
    {
      id: 'expire',
      nextStatus: 'failed',
      mutate: (approvals: ApprovalRequestRepo, id: string) =>
        approvals.expireAndFailRun(id, '授权请求已过期', Date.now()),
    },
    {
      id: 'cancel',
      nextStatus: 'cancelled',
      mutate: (approvals: ApprovalRequestRepo, id: string) =>
        approvals.cancelAndCancelRun(id, '运行已取消', Date.now()),
    },
  ] as const) {
    truncateAll();
    getDB().exec(`DELETE FROM projects`);
    new ProjectRepo().create({
      id: 'p1',
      title: '执行测试项目',
      boss: '球球',
      status: 'dev',
      phase: 'dev',
      metadata: {},
    });
    const run = seedRun();
    const runs = new ExecutionRunRepo();
    assert.equal(runs.transition(run.id, 'created', 'preparing'), true);
    assert.equal(runs.transition(run.id, 'preparing', 'running'), true);
    assert.equal(runs.transition(run.id, 'running', 'awaiting_approval'), true);
    const approvals = new ApprovalRequestRepo();
    const request = approvals.create({
      id: `approval-${scenario.id}-rollback`,
      executionRunId: run.id,
      permission: 'workspace.delete',
      operation: { path: 'src/old.ts' },
      expiresAt: Date.now() + 60_000,
    });
    const trigger = `fail_approval_${scenario.id}`;
    getDB().exec(`
      CREATE TEMP TRIGGER ${trigger}
      BEFORE UPDATE OF status ON execution_runs
      WHEN NEW.status = '${scenario.nextStatus}'
      BEGIN
        SELECT RAISE(ABORT, '${scenario.id} 故障注入');
      END
    `);

    try {
      assert.throws(
        () => scenario.mutate(approvals, request.id),
        /故障注入/,
      );
      assert.equal(approvals.get(request.id)?.status, 'pending');
      assert.equal(runs.get(run.id)?.status, 'awaiting_approval');
    } finally {
      getDB().exec(`DROP TRIGGER ${trigger}`);
    }
  }
});

test('ApprovalRequestRepo 原子迁移 pending 到 expired 或 cancelled', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const expired = approvals.create({
    id: 'approval-expired',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/expired.ts' },
    expiresAt: Date.now() - 1,
  });
  const cancelled = approvals.create({
    id: 'approval-cancelled',
    executionRunId: run.id,
    permission: 'command.longRunning',
    operation: { command: 'npm test' },
    expiresAt: Date.now() + 60_000,
  });

  assert.equal(approvals.expire(expired.id), true);
  assert.equal(approvals.expire(expired.id), false);
  assert.equal(approvals.resolve(expired.id, 'allow'), false);
  assert.equal(approvals.get(expired.id)?.status, 'expired');
  assert.ok(approvals.get(expired.id)?.resolvedAt);

  assert.equal(approvals.cancel(cancelled.id), true);
  assert.equal(approvals.cancel(cancelled.id), false);
  assert.equal(approvals.resolve(cancelled.id, 'allow'), false);
  assert.equal(approvals.get(cancelled.id)?.status, 'cancelled');
  assert.ok(approvals.get(cancelled.id)?.resolvedAt);
});

test('ApprovalRequestRepo 写入拒绝非普通或不可持久化 operation 并保留原因', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const customPrototype = Object.create({ inherited: true }) as Record<string, unknown>;
  customPrototype.path = 'src/old.ts';
  const withToJSON = {
    path: 'src/old.ts',
    toJSON() {
      return { path: 'src/other.ts' };
    },
  };
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const hostileOperations: unknown[] = [
    new Date(),
    new Map(),
    new Set(),
    [],
    customPrototype,
    withToJSON,
    { callback: () => undefined },
    { token: Symbol('token') },
    { count: 1n },
    circular,
  ];

  for (const [index, operation] of hostileOperations.entries()) {
    let caught: unknown;
    try {
      approvals.create({
        id: `approval-hostile-${index}`,
        executionRunId: run.id,
        permission: 'workspace.delete',
        operation: operation as Record<string, unknown>,
        expiresAt: Date.now() + 60_000,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /授权操作无法序列化/);
    assert.ok(caught.cause instanceof Error);
    assert.equal(approvals.get(`approval-hostile-${index}`), null);
  }
});

test('ApprovalRequestRepo 校验 Proxy 时不触发任何 trap', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  let trapCount = 0;
  const handler: ProxyHandler<Record<string, unknown>> = {
    get() {
      trapCount += 1;
      return undefined;
    },
    getOwnPropertyDescriptor() {
      trapCount += 1;
      return undefined;
    },
    getPrototypeOf() {
      trapCount += 1;
      return Object.prototype;
    },
    has() {
      trapCount += 1;
      return false;
    },
    ownKeys() {
      trapCount += 1;
      return [];
    },
  };
  const callableHandler: ProxyHandler<() => void> = {
    apply() {
      trapCount += 1;
    },
    get() {
      trapCount += 1;
      return undefined;
    },
    getOwnPropertyDescriptor() {
      trapCount += 1;
      return undefined;
    },
    getPrototypeOf() {
      trapCount += 1;
      return Function.prototype;
    },
    has() {
      trapCount += 1;
      return false;
    },
    ownKeys() {
      trapCount += 1;
      return [];
    },
  };

  for (const [id, operation] of [
    ['root', new Proxy({ path: 'src/old.ts' }, handler)],
    ['nested', { nested: new Proxy({ path: 'src/old.ts' }, handler) }],
    ['callable', { nested: new Proxy(() => undefined, callableHandler) }],
  ] as const) {
    assert.throws(
      () => approvals.create({
        id: `approval-proxy-${id}`,
        executionRunId: run.id,
        permission: 'workspace.delete',
        operation,
        expiresAt: Date.now() + 60_000,
      }),
      /Proxy/,
    );
    assert.equal(approvals.get(`approval-proxy-${id}`), null);
  }
  assert.equal(trapCount, 0);
});

test('ApprovalRequestRepo 校验嵌套访问器时不执行 getter 或 setter', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  let accessorCalls = 0;
  const nested = {};
  Object.defineProperties(nested, {
    getter: {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return 'secret';
      },
    },
    setter: {
      enumerable: true,
      set(_value: unknown) {
        accessorCalls += 1;
      },
    },
  });

  assert.throws(
    () => approvals.create({
      id: 'approval-nested-accessor',
      executionRunId: run.id,
      permission: 'workspace.delete',
      operation: { nested },
      expiresAt: Date.now() + 60_000,
    }),
    /访问器/,
  );
  assert.equal(accessorCalls, 0);
  assert.equal(approvals.get('approval-nested-accessor'), null);
});

test('ApprovalRequestRepo 序列化安全副本且不调用污染的 Object.prototype.toJSON', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const original = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON');
  let toJSONCalls = 0;
  let requestId = '';

  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true,
    value() {
      toJSONCalls += 1;
      return { polluted: true };
    },
  });
  try {
    requestId = approvals.create({
      id: 'approval-polluted-to-json',
      executionRunId: run.id,
      permission: 'workspace.delete',
      operation: {
        path: 'src/old.ts',
        nested: [{ command: 'npm test' }],
      },
      expiresAt: Date.now() + 60_000,
    }).id;
  } finally {
    if (original) {
      Object.defineProperty(Object.prototype, 'toJSON', original);
    } else {
      delete (Object.prototype as { toJSON?: unknown }).toJSON;
    }
  }

  assert.equal(toJSONCalls, 0);
  assert.deepEqual(approvals.get(requestId)?.operation, {
    path: 'src/old.ts',
    nested: [{ command: 'npm test' }],
  });
});

test('ApprovalRequestRepo 回读拒绝非普通 JSON 对象并保留原因', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-invalid-operation-read',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: Date.now() + 60_000,
  });

  for (const operation of ['[]', 'null', '"text"', '{']) {
    getDB().prepare(
      `UPDATE approval_requests SET operation = ? WHERE id = ?`,
    ).run(operation, request.id);
    let caught: unknown;
    try {
      approvals.get(request.id);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /授权操作 JSON 无效/);
    assert.ok(caught.cause instanceof Error);
  }
});

test('ApprovalRequestRepo 拒绝损坏 JSON 和未知枚举', () => {
  const run = seedRun();
  const approvals = new ApprovalRequestRepo();
  const request = approvals.create({
    id: 'approval-1',
    executionRunId: run.id,
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    status: 'pending',
    expiresAt: Date.now() + 60_000,
  });
  const db = getDB();

  db.prepare(`UPDATE approval_requests SET operation = '[' WHERE id = ?`).run(request.id);
  assert.throws(() => approvals.get(request.id), /授权操作 JSON 无效/);
  db.prepare(`UPDATE approval_requests SET operation = '{}', status = 'unknown' WHERE id = ?`)
    .run(request.id);
  assert.throws(() => approvals.get(request.id), /未知授权状态/);
  db.prepare(`UPDATE approval_requests SET status = 'resolved', decision = 'always' WHERE id = ?`)
    .run(request.id);
  assert.throws(() => approvals.get(request.id), /未知权限策略/);
});

test('事件 sequence 在单次运行内单调递增并支持分页', () => {
  const run = seedRun();
  const events = new ExecutionEventRepo();
  assert.equal(events.append(run.id, 'started', {}).sequence, 1);
  assert.equal(events.append(run.id, 'log', { text: 'x' }).sequence, 2);
  assert.deepEqual(
    events.list(run.id, 1, 10).map((event) => event.sequence),
    [2],
  );
});

test('ExecutionEventRepo 拒绝非法分页参数', () => {
  const events = new ExecutionEventRepo();
  for (const afterSequence of [-1, 0.5]) {
    assert.throws(
      () => events.list('run-1', afterSequence, 100),
      /事件序号必须是非负安全整数/,
    );
  }
  for (const limit of [-1, 0, 0.5, 201]) {
    assert.throws(
      () => events.list('run-1', 0, limit),
      /事件分页数量必须是 1-200 的安全整数/,
    );
  }
});

test('ExecutionEventRepo 拒绝不可序列化、损坏 JSON 和未知事件类型', () => {
  const run = seedRun();
  const events = new ExecutionEventRepo();
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  let caught: unknown;
  try {
    events.append(run.id, 'log', circular);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /执行事件 payload 无法序列化/);
  assert.ok(caught.cause instanceof TypeError);

  const event = events.append(run.id, 'log', { text: 'x' });
  const db = getDB();
  db.prepare(`UPDATE execution_events SET payload = '[' WHERE id = ?`).run(event.id);
  assert.throws(() => events.list(run.id), /执行事件 payload JSON 无效/);
  db.prepare(`UPDATE execution_events SET payload = '{}', type = 'unknown' WHERE id = ?`)
    .run(event.id);
  assert.throws(() => events.list(run.id), /未知执行事件类型/);
});
