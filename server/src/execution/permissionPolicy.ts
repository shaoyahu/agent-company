import {
  EXECUTION_PERMISSIONS,
  executionPermissionSupportsAsk,
  parseExecutionPermission,
  type ExecutionPermission,
  type PermissionDecision,
} from './model.js';
import {
  PermissionPolicyRepo,
  type PermissionScopeType,
} from '../store/execution.js';

export const DEFAULT_PERMISSION_POLICY: Readonly<
  Record<(typeof EXECUTION_PERMISSIONS)[number], PermissionDecision>
> = Object.freeze({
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

const SYSTEM_SCOPE_ID = 'default';
const UNSAFE_SCOPE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const TOOL_PERMISSION = new Map<string, ExecutionPermission>([
  ['read', 'workspace.read'],
  ['glob', 'workspace.read'],
  ['grep', 'workspace.read'],
  ['list_files', 'workspace.read'],
  ['write', 'workspace.write'],
  ['edit', 'workspace.write'],
  ['bash', 'command.general'],
  ['web_fetch', 'network.general'],
]);

export interface PermissionScope {
  runId: string;
  executorId: string;
  agentId: string;
  workflowNodeId?: string;
  projectId: string;
}

export interface PermissionResolution {
  permission: ExecutionPermission;
  decision: PermissionDecision;
  scopeType: PermissionScopeType;
  scopeId: string;
}

export interface PermissionPolicyOptions {
  repo?: PermissionPolicyRepo;
}

function validateScopeId(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim() === ''
    || UNSAFE_SCOPE_IDS.has(value)
  ) {
    throw new Error('权限作用域 ID 无效');
  }
  return value;
}

function scopeEntries(
  scope: PermissionScope,
): ReadonlyArray<readonly [PermissionScopeType, string]> {
  const entries: Array<readonly [PermissionScopeType, string]> = [
    ['run', validateScopeId(scope.runId)],
    ['executor', validateScopeId(scope.executorId)],
    ['agent', validateScopeId(scope.agentId)],
  ];
  if (scope.workflowNodeId !== undefined) {
    entries.push([
      'workflow_node',
      validateScopeId(scope.workflowNodeId),
    ]);
  }
  entries.push(
    ['project', validateScopeId(scope.projectId)],
    ['system', SYSTEM_SCOPE_ID],
  );
  return entries;
}

export function defaultPermissionDecision(
  permission: ExecutionPermission,
): PermissionDecision {
  if (Object.hasOwn(DEFAULT_PERMISSION_POLICY, permission)) {
    return DEFAULT_PERMISSION_POLICY[
      permission as (typeof EXECUTION_PERMISSIONS)[number]
    ];
  }
  if (permission.startsWith('connector.')) return 'deny';
  throw new Error('未知执行权限');
}

export function effectivePermissionDecision(
  permission: ExecutionPermission,
  decision: PermissionDecision,
): PermissionDecision {
  return decision === 'ask' && !executionPermissionSupportsAsk(permission)
    ? 'deny'
    : decision;
}

export class PermissionPolicy {
  private readonly repo: PermissionPolicyRepo;

  constructor(options: PermissionPolicyOptions = {}) {
    this.repo = options.repo ?? new PermissionPolicyRepo();
  }

  resolve(
    request: PermissionScope & { permission: ExecutionPermission },
  ): PermissionResolution {
    const permission = parseExecutionPermission(request.permission);
    for (const [scopeType, scopeId] of scopeEntries(request)) {
      const record = this.repo.get(scopeType, scopeId, permission);
      if (record) {
        return {
          permission,
          decision: effectivePermissionDecision(permission, record.decision),
          scopeType,
          scopeId,
        };
      }
    }
    return {
      permission,
      decision: defaultPermissionDecision(permission),
      scopeType: 'system',
      scopeId: SYSTEM_SCOPE_ID,
    };
  }

  snapshot(
    scope: PermissionScope,
  ): Record<ExecutionPermission, PermissionDecision> {
    const snapshot = {
      ...DEFAULT_PERMISSION_POLICY,
    } as Record<ExecutionPermission, PermissionDecision>;
    const entries = [...scopeEntries(scope)].reverse();
    for (const [scopeType, scopeId] of entries) {
      for (const record of this.repo.listByScope(scopeType, scopeId)) {
        snapshot[record.permission] = effectivePermissionDecision(
          record.permission,
          record.decision,
        );
      }
    }
    return snapshot;
  }
}

export function classifyToolPermission(
  toolName: string,
  input: Record<string, unknown>,
): ExecutionPermission {
  void input;
  const permission = TOOL_PERMISSION.get(toolName);
  if (!permission) throw new Error('未知工具权限映射');
  return permission;
}
