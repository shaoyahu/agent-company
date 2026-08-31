import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createExecutionSettingsState,
  getEnforcementMeta,
  getPermissionMeta,
  getRepositoryBindingAction,
  groupPermissionRows,
  normalizeUnavailableConnectors,
  reduceExecutionSettingsState,
} from '../../src/features/execution/executionModel.js';

const hostileValues = [
  undefined,
  null,
  '',
  '   ',
  '__proto__',
  'constructor',
];

test('未知权限和非法策略安全回退为禁止', () => {
  for (const value of hostileValues) {
    assert.equal(getPermissionMeta(value).decisionFallback, 'deny');
    const groups = groupPermissionRows({
      'workspace.read': value as never,
    });
    assert.equal(
      groups.flatMap(group => group.rows)
        .find(row => row.permission === 'workspace.read')?.decision,
      'deny',
    );
  }
});

test('权限按文件、命令、Git、网络和 Connector 分组且不遗漏固定权限', () => {
  const groups = groupPermissionRows({
    'workspace.read': 'allow',
    'command.verify': 'ask',
    'git.inspect': 'allow',
    'network.general': 'deny',
    'connector.invoke:lark': 'ask',
  }, {
    'workspace.read': { enforcement: 'audited', supportsAsk: true },
    'command.verify': { enforcement: 'audited', supportsAsk: true },
    'git.inspect': { enforcement: 'audited', supportsAsk: true },
    'network.general': { enforcement: 'audited', supportsAsk: true },
    'connector.invoke:lark': { enforcement: 'enforced', supportsAsk: false },
  }, [
    'workspace.read',
    'command.verify',
    'git.inspect',
    'network.general',
    'connector.invoke:lark',
  ]);

  assert.deepEqual(groups.map(group => group.label), [
    '文件',
    '命令',
    'Git',
    '网络',
    'Connector',
    '其他',
  ]);
  assert.equal(
    groups.flatMap(group => group.rows).length,
    5,
  );
  assert.equal(
    groups[4]?.rows.find(row => row.permission === 'connector.invoke:lark')?.decision,
    'deny',
  );
});

test('执行强度显示中文且未知值安全回退', () => {
  assert.equal(getEnforcementMeta('enforced').label, '强制执行');
  assert.equal(getEnforcementMeta('delegated').label, '委托执行');
  assert.equal(getEnforcementMeta('audited').label, '审计记录');
  for (const value of hostileValues) {
    assert.equal(getEnforcementMeta(value).label, '未知强度');
  }
});

test('仓库与权限独立加载，一项失败不会清空另一项', () => {
  let state = createExecutionSettingsState();
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p1',
    generation: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'repositoryLoaded',
    projectId: 'p1',
    generation: 1,
    repository: {
      id: 'binding-1',
      projectId: 'p1',
      repositoryRoot: '/repo',
      repositoryIdentity: 'identity',
      branch: 'main',
      head: 'a'.repeat(40),
      dirty: false,
      lockedByExecutions: false,
      executionCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionsFailed',
    projectId: 'p1',
    generation: 1,
    error: '权限加载失败',
  });

  assert.equal(state.repository.status, 'ready');
  assert.equal(state.repository.value?.repositoryRoot, '/repo');
  assert.equal(state.permissions.status, 'error');
  assert.equal(state.permissions.value, null);
});

test('切换项目后丢弃旧项目的异步响应', () => {
  let state = createExecutionSettingsState();
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p1',
    generation: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p2',
    generation: 2,
  });
  const current = state;
  state = reduceExecutionSettingsState(state, {
    type: 'repositoryLoaded',
    projectId: 'p1',
    generation: 1,
    repository: null,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionsLoaded',
    projectId: 'p1',
    generation: 1,
    value: {
      enabled: true,
      permissions: { 'workspace.read': 'allow' },
      availablePermissions: ['workspace.read'],
      capabilities: {
        'workspace.read': { enforcement: 'audited', supportsAsk: true },
      },
      unavailableConnectors: [],
    },
  });

  assert.strictEqual(state, current);
  assert.equal(state.projectId, 'p2');
  assert.equal(state.repository.status, 'loading');
  assert.equal(state.permissions.status, 'loading');
});

test('切换项目后丢弃旧项目的绑定变更响应', () => {
  let state = createExecutionSettingsState();
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p1',
    generation: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p2',
    generation: 2,
  });
  const current = state;
  state = reduceExecutionSettingsState(state, {
    type: 'repositoryChanged',
    projectId: 'p1',
    generation: 1,
    repository: null,
  });

  assert.strictEqual(state, current);
  assert.equal(state.projectId, 'p2');
});

test('仓库绑定变化同步权限 enabled 状态', () => {
  let state = createExecutionSettingsState();
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p1',
    generation: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionsLoaded',
    projectId: 'p1',
    generation: 1,
    value: {
      enabled: false,
      permissions: { 'workspace.read': 'allow' },
      availablePermissions: ['workspace.read'],
      capabilities: {
        'workspace.read': { enforcement: 'audited', supportsAsk: true },
      },
      unavailableConnectors: [],
    },
  });
  state = reduceExecutionSettingsState(state, {
    type: 'repositoryChanged',
    projectId: 'p1',
    generation: 1,
    repository: {
      id: 'binding-1',
      projectId: 'p1',
      repositoryRoot: '/repo',
      repositoryIdentity: 'identity',
      branch: 'main',
      head: 'a'.repeat(40),
      dirty: false,
      lockedByExecutions: false,
      executionCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  assert.equal(state.permissions.value?.enabled, true);

  state = reduceExecutionSettingsState(state, {
    type: 'repositoryChanged',
    projectId: 'p1',
    generation: 1,
    repository: null,
  });
  assert.equal(state.permissions.value?.enabled, false);
});

test('同一权限并发保存只接受最新请求响应', () => {
  let state = createExecutionSettingsState();
  state = reduceExecutionSettingsState(state, {
    type: 'loadStarted',
    projectId: 'p1',
    generation: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionsLoaded',
    projectId: 'p1',
    generation: 1,
    value: {
      enabled: true,
      permissions: { 'workspace.read': 'ask' },
      availablePermissions: ['workspace.read'],
      capabilities: {
        'workspace.read': { enforcement: 'audited', supportsAsk: true },
      },
      unavailableConnectors: [],
    },
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionSaveStarted',
    permission: 'workspace.read',
    requestId: 1,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionSaveStarted',
    permission: 'workspace.read',
    requestId: 2,
  });
  state = reduceExecutionSettingsState(state, {
    type: 'permissionSaved',
    permission: 'workspace.read',
    requestId: 2,
    submittedDecision: 'allow',
    response: { 'workspace.read': 'allow' },
  });
  const latest = state;
  state = reduceExecutionSettingsState(state, {
    type: 'permissionSaved',
    permission: 'workspace.read',
    requestId: 1,
    submittedDecision: 'deny',
    response: { 'workspace.read': 'deny' },
  });

  assert.strictEqual(state, latest);
  assert.equal(state.permissions.value?.permissions['workspace.read'], 'allow');
  assert.equal(state.permissionRequestIds.has('workspace.read'), false);
});

test('锁定仓库允许同路径刷新，但禁止解绑和异仓重绑', () => {
  const repository = {
    repositoryRoot: '/repo',
    lockedByExecutions: true,
  };
  assert.deepEqual(getRepositoryBindingAction(repository, '/repo'), {
    kind: 'refresh',
    disabled: false,
    requiresConfirmation: false,
  });
  assert.deepEqual(getRepositoryBindingAction(repository, '/other'), {
    kind: 'locked',
    disabled: true,
    requiresConfirmation: false,
  });
});

test('available 中首次出现的 Connector 使用服务端强度和安全默认策略', () => {
  const groups = groupPermissionRows(
    {},
    {
      'connector.invoke:new-http': {
        enforcement: 'enforced',
        supportsAsk: false,
      },
    },
    ['connector.invoke:new-http'],
  );
  const row = groups.flatMap(group => group.rows)[0];
  assert.equal(row?.permission, 'connector.invoke:new-http');
  assert.equal(row?.decision, 'deny');
  assert.equal(row?.enforcement, 'enforced');
  assert.equal(row?.supportsAsk, false);
  assert.equal(row?.readOnly, false);
});

test('未知非 Connector 权限进入其他分组并固定只读禁止', () => {
  const groups = groupPermissionRows(
    { 'future.capability': 'allow' },
    {
      'future.capability': {
        enforcement: 'enforced',
        supportsAsk: true,
      },
    },
    ['future.capability'],
  );
  const other = groups.find(group => group.id === 'other');
  assert.equal(other?.label, '其他');
  assert.equal(other?.rows[0]?.permission, 'future.capability');
  assert.equal(other?.rows[0]?.decision, 'deny');
  assert.equal(other?.rows[0]?.readOnly, true);
  assert.match(other?.rows[0]?.description ?? '', /未知权限/);
});

test('权限行展示服务端返回的真实 enforcement', () => {
  const groups = groupPermissionRows(
    { 'git.destructive': 'deny' },
    {
      'git.destructive': {
        enforcement: 'audited',
        supportsAsk: true,
      },
    },
    ['git.destructive'],
  );
  assert.equal(
    groups.flatMap(group => group.rows)[0]?.enforcement,
    'audited',
  );
});

test('enforcement 缺失或非法时显示未知强度并固定只读禁止', () => {
  for (const capability of [
    undefined,
    null,
    {},
    { enforcement: 'unknown', supportsAsk: true },
    { enforcement: '__proto__', supportsAsk: true },
  ]) {
    const groups = groupPermissionRows(
      { 'workspace.write': 'allow' },
      capability === undefined
        ? {}
        : { 'workspace.write': capability as never },
      ['workspace.write'],
    );
    const row = groups.flatMap(group => group.rows)[0];
    assert.equal(row?.enforcement, 'unknown');
    assert.equal(row?.decision, 'deny');
    assert.equal(row?.readOnly, true);
    assert.equal(getEnforcementMeta(row?.enforcement).label, '未知强度');
  }
});

test('不支持 ask 的历史策略显示 deny 和能力提示', () => {
  const groups = groupPermissionRows(
    { 'connector.invoke:GitHub': 'ask' },
    {
      'connector.invoke:GitHub': {
        enforcement: 'enforced',
        supportsAsk: false,
      },
    },
    ['connector.invoke:GitHub'],
  );
  const row = groups.flatMap(group => group.rows)[0];
  assert.equal(row?.decision, 'deny');
  assert.equal(row?.supportsAsk, false);
  assert.equal(row?.askUnsupported, true);
  assert.equal(row?.readOnly, false);
});

test('不可用 Connector 列表过滤 hostile 和畸形输入', () => {
  for (const value of hostileValues) {
    assert.deepEqual(normalizeUnavailableConnectors(value), []);
  }
  assert.deepEqual(normalizeUnavailableConnectors([
    { id: 'legacy.tool', name: '旧工具' },
    null,
    { id: 'missing-name' },
    { id: '__proto__', name: 1 },
  ]), [
    { id: 'legacy.tool', name: '旧工具' },
  ]);
});
