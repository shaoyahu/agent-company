import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  DEFAULT_PERMISSION_POLICY,
  PermissionPolicy,
  classifyToolPermission,
} from '../../src/execution/permissionPolicy.js';
import { PermissionPolicyRepo } from '../../src/store/execution.js';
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
});

const scope = {
  runId: 'run-1',
  executorId: 'executor-1',
  agentId: 'agent-1',
  workflowNodeId: 'node-1',
  projectId: 'project-1',
};

test('默认策略完整且未知权限拒绝', () => {
  const policy = new PermissionPolicy();

  assert.deepEqual(DEFAULT_PERMISSION_POLICY, {
    'workspace.read': 'allow',
    'workspace.write': 'allow',
    'workspace.delete': 'ask',
    'workspace.readOutside': 'deny',
    'workspace.writeOutside': 'deny',
    'workspace.sensitiveRead': 'deny',
    'command.verify': 'allow',
    'command.general': 'allow',
    'command.installDependencies': 'ask',
    'command.longRunning': 'ask',
    'command.systemMutation': 'deny',
    'git.inspect': 'allow',
    'git.commitManagedBranch': 'allow',
    'git.modifyCurrentBranch': 'deny',
    'git.destructive': 'deny',
    'git.historyRewrite': 'deny',
    'git.remoteWrite': 'deny',
    'git.remoteConfig': 'deny',
    'git.merge': 'deny',
    'network.harness': 'allow',
    'network.general': 'deny',
  });

  for (const permission of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'unknown.permission',
  ]) {
    assert.throws(
      () => policy.resolve({
        ...scope,
        permission: permission as never,
      }),
      /未知执行权限/,
    );
  }
});

test('策略严格按 run 到 system default 的顺序解析', () => {
  const repo = new PermissionPolicyRepo();
  const policy = new PermissionPolicy({ repo });
  const entries = [
    ['system', 'default', 'deny'],
    ['project', scope.projectId, 'ask'],
    ['workflow_node', scope.workflowNodeId, 'allow'],
    ['agent', scope.agentId, 'deny'],
    ['executor', scope.executorId, 'ask'],
    ['run', scope.runId, 'allow'],
  ] as const;

  for (const [scopeType, scopeId, decision] of entries) {
    repo.upsert({
      scopeType,
      scopeId,
      permission: 'workspace.delete',
      decision,
    });
  }

  assert.deepEqual(
    policy.resolve({ ...scope, permission: 'workspace.delete' }),
    {
      permission: 'workspace.delete',
      decision: 'allow',
      scopeType: 'run',
      scopeId: scope.runId,
    },
  );

  for (const expected of [
    ['executor', scope.executorId, 'ask'],
    ['agent', scope.agentId, 'deny'],
    ['workflow_node', scope.workflowNodeId, 'allow'],
    ['project', scope.projectId, 'ask'],
    ['system', 'default', 'deny'],
  ] as const) {
    const current = repo.get(
      policy.resolve({ ...scope, permission: 'workspace.delete' }).scopeType as never,
      policy.resolve({ ...scope, permission: 'workspace.delete' }).scopeId,
      'workspace.delete',
    );
    assert.ok(current);
    assert.equal(repo.delete(current.id), true);
    const [scopeType, scopeId, decision] = expected;
    assert.deepEqual(
      policy.resolve({ ...scope, permission: 'workspace.delete' }),
      {
        permission: 'workspace.delete',
        decision,
        scopeType,
        scopeId,
      },
    );
  }
});

test('运行级策略不影响其他运行且无节点时跳过节点作用域', () => {
  const repo = new PermissionPolicyRepo();
  const policy = new PermissionPolicy({ repo });
  repo.upsert({
    scopeType: 'workflow_node',
    scopeId: scope.workflowNodeId,
    permission: 'workspace.delete',
    decision: 'deny',
  });
  repo.upsert({
    scopeType: 'run',
    scopeId: scope.runId,
    permission: 'workspace.delete',
    decision: 'allow',
  });

  assert.equal(
    policy.resolve({ ...scope, permission: 'workspace.delete' }).decision,
    'allow',
  );
  assert.equal(
    policy.resolve({
      ...scope,
      runId: 'run-2',
      permission: 'workspace.delete',
    }).decision,
    'deny',
  );
  assert.equal(
    policy.resolve({
      ...scope,
      runId: 'run-2',
      workflowNodeId: undefined,
      permission: 'workspace.delete',
    }).decision,
    'ask',
  );
});

test('Connector 默认 deny，历史 ask 也按 deny 生效', () => {
  const repo = new PermissionPolicyRepo();
  const policy = new PermissionPolicy({ repo });

  assert.equal(
    policy.resolve({
      ...scope,
      permission: 'connector.invoke:github',
    }).decision,
    'deny',
  );
  assert.equal(
    policy.resolve({
      ...scope,
      permission: 'connector.publish:github',
    }).decision,
    'deny',
  );

  repo.upsert({
    scopeType: 'agent',
    scopeId: scope.agentId,
    permission: 'connector.invoke:github',
    decision: 'ask',
  });
  assert.equal(
    policy.resolve({
      ...scope,
      permission: 'connector.invoke:github',
    }).decision,
    'deny',
  );
});

test('snapshot 合并固定权限、Connector 权限和各级覆盖', () => {
  const repo = new PermissionPolicyRepo();
  const policy = new PermissionPolicy({ repo });
  repo.upsert({
    scopeType: 'system',
    scopeId: 'default',
    permission: 'connector.invoke:github',
    decision: 'deny',
  });
  repo.upsert({
    scopeType: 'project',
    scopeId: scope.projectId,
    permission: 'workspace.write',
    decision: 'ask',
  });
  repo.upsert({
    scopeType: 'run',
    scopeId: scope.runId,
    permission: 'connector.invoke:github',
    decision: 'allow',
  });

  const snapshot = policy.snapshot(scope);
  assert.equal(snapshot['workspace.read'], 'allow');
  assert.equal(snapshot['workspace.write'], 'ask');
  assert.equal(snapshot['connector.invoke:github'], 'allow');
  assert.equal(Object.keys(snapshot).length, 22);
});

test('内置工具只通过显式白名单映射权限', () => {
  const cases = [
    ['read', 'workspace.read'],
    ['glob', 'workspace.read'],
    ['grep', 'workspace.read'],
    ['list_files', 'workspace.read'],
    ['write', 'workspace.write'],
    ['edit', 'workspace.write'],
    ['bash', 'command.general'],
    ['web_fetch', 'network.general'],
  ] as const;

  for (const [toolName, permission] of cases) {
    assert.equal(classifyToolPermission(toolName, {}), permission);
  }
});

test('未知、自定义 HTTP 和自定义 CLI 工具不降级为 command.general', () => {
  for (const toolName of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'custom_http',
    'custom_cli',
    'media_generate',
  ]) {
    assert.throws(
      () => classifyToolPermission(toolName as never, {}),
      /未知工具权限映射/,
    );
  }
});

test('resolve 和 snapshot 拒绝 hostile 作用域 ID', () => {
  const policy = new PermissionPolicy();
  for (const key of [
    'runId',
    'executorId',
    'agentId',
    'workflowNodeId',
    'projectId',
  ] as const) {
    for (const value of [
      null,
      '',
      '   ',
      '__proto__',
      'constructor',
      'prototype',
    ]) {
      const hostileScope = {
        ...scope,
        [key]: value,
      };
      assert.throws(
        () => policy.resolve({
          ...hostileScope,
          permission: 'workspace.read',
        } as never),
        /权限作用域 ID 无效/,
      );
      assert.throws(
        () => policy.snapshot(hostileScope as never),
        /权限作用域 ID 无效/,
      );
    }
  }

  for (const key of ['runId', 'executorId', 'agentId', 'projectId'] as const) {
    const hostileScope = {
      ...scope,
      [key]: undefined,
    };
    assert.throws(
      () => policy.resolve({
        ...hostileScope,
        permission: 'workspace.read',
      } as never),
      /权限作用域 ID 无效/,
    );
    assert.throws(
      () => policy.snapshot(hostileScope as never),
      /权限作用域 ID 无效/,
    );
  }

  assert.doesNotThrow(() => policy.snapshot({
    ...scope,
    workflowNodeId: undefined,
  }));
});
