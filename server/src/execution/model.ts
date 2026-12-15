export const EXECUTION_PERMISSIONS = [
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
] as const;

export type ExecutionPermission =
  | (typeof EXECUTION_PERMISSIONS)[number]
  | `connector.invoke:${string}`
  | `connector.publish:${string}`;
export type PermissionDecision = 'allow' | 'ask' | 'deny';
export type EnforcementLevel = 'enforced' | 'delegated' | 'audited';
export type ExecutionRunStatus =
  | 'created'
  | 'preparing'
  | 'running'
  | 'awaiting_approval'
  | 'verifying'
  | 'committing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'security_blocked';
export const ARTIFACT_TYPES = [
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
] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

const FIXED_PERMISSIONS = new Set<string>(EXECUTION_PERMISSIONS);
const PERMISSION_DECISIONS = new Set<PermissionDecision>(['allow', 'ask', 'deny']);
const ARTIFACT_TYPE_SET = new Set<string>(ARTIFACT_TYPES);
const CONNECTOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONNECTOR_PERMISSION_RE = /^connector\.(invoke|publish):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);

const EXECUTION_RUN_STATUSES = new Set<ExecutionRunStatus>([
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
]);
const EMPTY_TRANSITIONS = new Set<ExecutionRunStatus>();
const EXECUTION_TRANSITIONS = new Map<ExecutionRunStatus, ReadonlySet<ExecutionRunStatus>>([
  ['created', new Set(['preparing', 'failed', 'cancelled'])],
  ['preparing', new Set(['running', 'failed', 'cancelled', 'security_blocked'])],
  ['running', new Set(['awaiting_approval', 'verifying', 'failed', 'cancelled', 'security_blocked'])],
  ['awaiting_approval', new Set(['running', 'failed', 'cancelled', 'security_blocked'])],
  ['verifying', new Set(['committing', 'completed', 'failed', 'cancelled', 'security_blocked'])],
  ['committing', new Set(['completed', 'failed', 'security_blocked'])],
  ['completed', EMPTY_TRANSITIONS],
  ['failed', EMPTY_TRANSITIONS],
  ['cancelled', EMPTY_TRANSITIONS],
  ['security_blocked', EMPTY_TRANSITIONS],
]);

export function parseExecutionPermission(value: unknown): ExecutionPermission {
  if (typeof value === 'string' && FIXED_PERMISSIONS.has(value)) {
    return value as ExecutionPermission;
  }

  if (typeof value === 'string') {
    const match = CONNECTOR_PERMISSION_RE.exec(value);
    const connectorId = match?.[2];
    if (connectorId) {
      try {
        parseConnectorId(connectorId);
        return value as ExecutionPermission;
      } catch {
        // 统一转换为权限解析错误。
      }
    }
  }

  throw new Error('未知执行权限');
}

export function parseConnectorId(value: unknown): string {
  if (
    typeof value !== 'string'
    || !CONNECTOR_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value.toLowerCase())
  ) {
    throw new Error('Connector ID 不合法');
  }
  return value;
}

export function executionPermissionSupportsAsk(
  permission: ExecutionPermission,
): boolean {
  return !permission.startsWith('connector.');
}

export function executionPermissionEnforcement(
  permission: ExecutionPermission,
): EnforcementLevel {
  return permission === 'git.commitManagedBranch'
    || permission.startsWith('connector.')
    ? 'enforced'
    : 'audited';
}

export function parsePermissionDecision(value: unknown): PermissionDecision {
  if (typeof value === 'string' && PERMISSION_DECISIONS.has(value as PermissionDecision)) {
    return value as PermissionDecision;
  }
  throw new Error('未知权限策略');
}

export function parseArtifactType(value: unknown): ArtifactType {
  if (typeof value === 'string' && ARTIFACT_TYPE_SET.has(value)) {
    return value as ArtifactType;
  }
  throw new Error('未知产物类型');
}

export function assertExecutionTransition(from: unknown, to: unknown): void {
  if (
    typeof from !== 'string'
    || typeof to !== 'string'
    || !EXECUTION_RUN_STATUSES.has(from as ExecutionRunStatus)
    || !EXECUTION_RUN_STATUSES.has(to as ExecutionRunStatus)
  ) {
    throw new Error('非法执行状态迁移');
  }

  const allowed = EXECUTION_TRANSITIONS.get(from as ExecutionRunStatus) ?? EMPTY_TRANSITIONS;
  if (!allowed.has(to as ExecutionRunStatus)) {
    throw new Error('非法执行状态迁移');
  }
}
