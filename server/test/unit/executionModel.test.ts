import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXECUTION_PERMISSIONS,
  assertExecutionTransition,
  parseArtifactType,
  parseConnectorId,
  parseExecutionPermission,
  parsePermissionDecision,
  type ExecutionRunStatus,
} from '../../src/execution/model.js';

test('执行权限清单保持固定白名单', () => {
  assert.deepEqual(EXECUTION_PERMISSIONS, [
    'workspace.read',
    'workspace.write',
    'workspace.delete',
    'workspace.readOutside',
    'workspace.writeOutside',
    'workspace.sensitiveRead',
    'command.verify',
    'command.general',
    'command.installDependencies',
    'command.longRunning',
    'command.systemMutation',
    'git.inspect',
    'git.commitManagedBranch',
    'git.modifyCurrentBranch',
    'git.destructive',
    'git.historyRewrite',
    'git.remoteWrite',
    'git.remoteConfig',
    'git.merge',
    'network.harness',
    'network.general',
  ]);
});

test('权限解析接受固定权限和安全的 Connector 权限', () => {
  for (const permission of EXECUTION_PERMISSIONS) {
    assert.equal(parseExecutionPermission(permission), permission);
  }

  assert.equal(parseExecutionPermission('connector.invoke:a'), 'connector.invoke:a');
  assert.equal(
    parseExecutionPermission(`connector.publish:${'a'.repeat(64)}`),
    `connector.publish:${'a'.repeat(64)}`,
  );
  assert.equal(parseExecutionPermission('connector.invoke:github'), 'connector.invoke:github');
  assert.equal(parseExecutionPermission('connector.publish:artifact_store-1'), 'connector.publish:artifact_store-1');
  assert.equal(parseExecutionPermission('connector.invoke:GitHub_Actions-1'), 'connector.invoke:GitHub_Actions-1');
  assert.equal(parseConnectorId('GitHub_Actions-1'), 'GitHub_Actions-1');
});

test('权限解析拒绝 hostile input 和未知值', () => {
  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor', 'git.push', 0, {}, []]) {
    assert.throws(() => parseExecutionPermission(value), /未知执行权限/);
  }
});

test('Connector 权限拒绝空 ID、危险名称和非法字符', () => {
  for (const value of [
    'connector.invoke:',
    'connector.publish:   ',
    'connector.invoke:__proto__',
    'connector.invoke:__PROTO__',
    'connector.publish:constructor',
    'connector.publish:Constructor',
    'connector.invoke:PROTOTYPE',
    'connector.invoke:github/actions',
    'connector.invoke:github:actions',
    'connector.invoke:.github',
    'connector.invoke:_github',
    'connector.invoke:-github',
    'connector.invoke:github.',
    'connector.invoke:中文',
    `connector.invoke:${'a'.repeat(65)}`,
  ]) {
    assert.throws(() => parseExecutionPermission(value), /未知执行权限/);
  }
});

test('Connector ID parser 与权限 parser 使用同一安全约束', () => {
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    '__PROTO__',
    'constructor',
    'Constructor',
    'prototype',
    'PROTOTYPE',
    '_github',
    '-github',
    'github/actions',
    '中文',
    'a'.repeat(65),
  ]) {
    assert.throws(() => parseConnectorId(value), /Connector ID 不合法/);
  }
});

test('权限决策只接受 allow ask deny', () => {
  assert.equal(parsePermissionDecision('allow'), 'allow');
  assert.equal(parsePermissionDecision('ask'), 'ask');
  assert.equal(parsePermissionDecision('deny'), 'deny');

  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor', 'always', 0, {}, []]) {
    assert.throws(() => parsePermissionDecision(value), /权限策略/);
  }
});

test('产物类型解析只接受明确白名单', () => {
  for (const type of [
    'git_diff',
    'git_commit',
    'changed_files',
    'test_report',
    'execution_log',
    'prd',
    'design',
    'code',
    'test',
    'doc',
    'video',
    'audio',
    'image',
    'other',
  ]) {
    assert.equal(parseArtifactType(type), type);
  }
});

test('产物类型解析拒绝 hostile input 和未知值', () => {
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'prototype',
    'unknown',
    0,
    {},
    [],
  ]) {
    assert.throws(() => parseArtifactType(value), /未知产物类型/);
  }
});

test('执行状态迁移严格匹配明确允许边集合', () => {
  const statuses: readonly ExecutionRunStatus[] = [
    'created',
    'preparing',
    'running',
    'awaiting_approval',
    'verifying',
    'committing',
    'completed',
    'failed',
    'cancelled',
    'security_blocked',
  ];
  const allowedEdges = new Set([
    'created->preparing',
    'created->failed',
    'created->cancelled',
    'preparing->running',
    'preparing->failed',
    'preparing->cancelled',
    'preparing->security_blocked',
    'running->awaiting_approval',
    'running->verifying',
    'running->failed',
    'running->cancelled',
    'running->security_blocked',
    'awaiting_approval->running',
    'awaiting_approval->failed',
    'awaiting_approval->cancelled',
    'awaiting_approval->security_blocked',
    'verifying->committing',
    'verifying->completed',
    'verifying->failed',
    'verifying->cancelled',
    'verifying->security_blocked',
    'committing->completed',
    'committing->failed',
    'committing->security_blocked',
  ]);

  for (const from of statuses) {
    for (const to of statuses) {
      const edge = `${from}->${to}`;
      if (allowedEdges.has(edge)) {
        assert.doesNotThrow(() => assertExecutionTransition(from, to), edge);
      } else {
        assert.throws(() => assertExecutionTransition(from, to), /非法执行状态迁移/, edge);
      }
    }
  }
});

test('执行状态拒绝未知值和原型链键', () => {
  for (const [from, to] of [
    [undefined, 'preparing'],
    [null, 'preparing'],
    ['', 'preparing'],
    ['   ', 'preparing'],
    ['__proto__', 'preparing'],
    ['constructor', 'preparing'],
    ['created', undefined],
    ['created', null],
    ['created', ''],
    ['created', '   '],
    ['created', '__proto__'],
    ['created', 'constructor'],
  ]) {
    assert.throws(() => assertExecutionTransition(from, to), /非法执行状态迁移/);
  }
});
