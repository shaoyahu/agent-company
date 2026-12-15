import type {
  EnforcementLevel,
  PermissionDecision,
  RepositoryBinding,
  UnavailableConnector,
} from '../../api/client';
export type { EnforcementLevel } from '../../api/client';
export type DisplayEnforcementLevel = EnforcementLevel | 'unknown';

export type PermissionGroupId =
  | 'workspace'
  | 'command'
  | 'git'
  | 'network'
  | 'connector'
  | 'other';

export interface PermissionMeta {
  group: PermissionGroupId;
  label: string;
  description: string;
  decisionFallback: 'deny';
}

export interface PermissionRow extends PermissionMeta {
  permission: string;
  decision: PermissionDecision;
  enforcement: DisplayEnforcementLevel;
  supportsAsk: boolean;
  askUnsupported: boolean;
  readOnly: boolean;
}

export interface PermissionGroup {
  id: PermissionGroupId;
  label: string;
  rows: PermissionRow[];
}

const GROUPS: ReadonlyArray<{
  id: PermissionGroupId;
  label: string;
}> = [
  { id: 'workspace', label: '文件' },
  { id: 'command', label: '命令' },
  { id: 'git', label: 'Git' },
  { id: 'network', label: '网络' },
  { id: 'connector', label: 'Connector' },
  { id: 'other', label: '其他' },
];

const UNKNOWN_PERMISSION_META: PermissionMeta = {
  group: 'other',
  label: '未知权限',
  description: '未知权限无法安全编辑，固定按禁止处理',
  decisionFallback: 'deny',
};

function permission(
  group: PermissionGroupId,
  label: string,
  description: string,
): PermissionMeta {
  return {
    group,
    label,
    description,
    decisionFallback: 'deny',
  };
}

const FIXED_PERMISSION_META = new Map<string, PermissionMeta>([
  ['workspace.read', permission('workspace', '读取工作区', '读取 Agent 工作区内文件')],
  ['workspace.write', permission('workspace', '写入工作区', '修改 Agent 工作区内文件')],
  ['workspace.delete', permission('workspace', '删除工作区文件', '删除 Agent 工作区内文件')],
  ['workspace.readOutside', permission('workspace', '读取工作区外文件', '访问受管工作区之外的文件')],
  ['workspace.writeOutside', permission('workspace', '写入工作区外文件', '修改受管工作区之外的文件')],
  ['workspace.sensitiveRead', permission('workspace', '读取敏感文件', '读取凭据或其他敏感本机文件')],
  ['command.verify', permission('command', '运行验证命令', '运行阶段中显式配置的验证命令')],
  ['command.general', permission('command', '运行一般命令', '执行本机命令行程序')],
  ['command.installDependencies', permission('command', '安装依赖', '执行依赖安装命令')],
  ['command.longRunning', permission('command', '运行长时命令', '执行可能长期占用资源的命令')],
  ['command.systemMutation', permission('command', '修改系统', '执行可能修改本机系统状态的命令')],
  ['git.inspect', permission('git', '检查仓库', '读取 Git 状态、引用和提交信息')],
  ['git.commitManagedBranch', permission('git', '提交受管分支', '在 Agent 受管分支创建提交')],
  ['git.modifyCurrentBranch', permission('git', '修改当前分支', '直接修改用户当前分支')],
  ['git.destructive', permission('git', '破坏性 Git 操作', '删除引用或丢弃已有 Git 数据')],
  ['git.historyRewrite', permission('git', '重写历史', '变基、重置或修改既有提交历史')],
  ['git.remoteWrite', permission('git', '写入远端', '向 Git 远端推送引用')],
  ['git.remoteConfig', permission('git', '修改远端配置', '增加、删除或修改 Git 远端')],
  ['git.merge', permission('git', '合并结果', '将 Agent 结果合并到其他分支')],
  ['network.harness', permission('network', '执行器网络', '由本机执行器访问网络')],
  ['network.general', permission('network', '一般网络访问', '通过受管网络工具访问外部服务')],
]);

const ENFORCEMENT_META = new Map<DisplayEnforcementLevel, {
  label: string;
  description: string;
}>([
  ['enforced', {
    label: '强制执行',
    description: '由 Agent Company 在操作边界直接阻止',
  }],
  ['delegated', {
    label: '委托执行',
    description: '由受信任的执行器或 Connector 执行限制',
  }],
  ['audited', {
    label: '审计记录',
    description: '记录并审查操作，不能替代系统级沙箱',
  }],
  ['unknown', {
    label: '未知强度',
    description: '无法确认执行强度，按最低信任处理',
  }],
]);

const UNKNOWN_ENFORCEMENT_META = ENFORCEMENT_META.get('unknown')!;

function connectorMeta(value: string): PermissionMeta | undefined {
  const match = /^connector\.(invoke|publish):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(
    value,
  );
  if (!match) return undefined;
  if (['__proto__', 'constructor', 'prototype'].includes(match[2]!.toLowerCase())) {
    return undefined;
  }
  const action = match[1] === 'invoke' ? '调用' : '发布';
  return permission(
    'connector',
    `${action} ${match[2]}`,
    `${action} Connector“${match[2]}”`,
  );
}

export function getPermissionMeta(value: unknown): PermissionMeta {
  if (typeof value !== 'string') return UNKNOWN_PERMISSION_META;
  return FIXED_PERMISSION_META.get(value)
    ?? connectorMeta(value)
    ?? UNKNOWN_PERMISSION_META;
}

export function getEnforcementMeta(value: unknown): {
  label: string;
  description: string;
} {
  if (typeof value !== 'string') return UNKNOWN_ENFORCEMENT_META;
  return ENFORCEMENT_META.get(value as EnforcementLevel)
    ?? UNKNOWN_ENFORCEMENT_META;
}

function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor
    && Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ? descriptor.value
    : undefined;
}

export function normalizeUnavailableConnectors(
  value: unknown,
): UnavailableConnector[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const id = ownValue(item, 'id');
    const name = ownValue(item, 'name');
    return typeof id === 'string' && typeof name === 'string'
      ? [{ id, name }]
      : [];
  });
}

function decision(value: unknown, supportsAsk: boolean): PermissionDecision {
  if (value === 'ask') return supportsAsk ? 'ask' : 'deny';
  if (value === 'allow' || value === 'deny') return value;
  return 'deny';
}

function capability(value: unknown): {
  enforcement: DisplayEnforcementLevel;
  supportsAsk: boolean;
  valid: boolean;
} {
  const enforcement = ownValue(value, 'enforcement');
  const supportsAsk = ownValue(value, 'supportsAsk');
  if (
    (enforcement === 'enforced'
      || enforcement === 'delegated'
      || enforcement === 'audited')
    && typeof supportsAsk === 'boolean'
  ) {
    return { enforcement, supportsAsk, valid: true };
  }
  return { enforcement: 'unknown', supportsAsk: false, valid: false };
}

export function groupPermissionRows(
  policy: unknown,
  capabilitiesByPermission: unknown = undefined,
  availablePermissions: readonly unknown[] | undefined = undefined,
): PermissionGroup[] {
  const source = availablePermissions ?? [
    ...FIXED_PERMISSION_META.keys(),
    ...(typeof policy === 'object' && policy !== null && !Array.isArray(policy)
      ? Object.keys(policy)
      : []),
  ];
  const names = [...new Set(
    source.filter((value): value is string => typeof value === 'string'),
  )].sort();

  return GROUPS.map(group => ({
    ...group,
    rows: names.flatMap((permissionName) => {
      const meta = getPermissionMeta(permissionName);
      if (meta.group !== group.id) return [];
      const known = FIXED_PERMISSION_META.has(permissionName)
        || connectorMeta(permissionName) !== undefined;
      const rawDecision = ownValue(policy, permissionName);
      const currentCapability = capability(
        ownValue(capabilitiesByPermission, permissionName),
      );
      return [{
        permission: permissionName,
        ...meta,
        decision: known && currentCapability.valid
          ? decision(rawDecision, currentCapability.supportsAsk)
          : 'deny',
        enforcement: known
          ? currentCapability.enforcement
          : 'unknown',
        supportsAsk: currentCapability.supportsAsk,
        askUnsupported: rawDecision === 'ask'
          && !currentCapability.supportsAsk,
        readOnly: !known || !currentCapability.valid,
      }];
    }),
  }));
}

export function applyPermissionResult(
  current: Readonly<Record<string, PermissionDecision>>,
  permissionName: string,
  response: unknown,
  submittedDecision: PermissionDecision,
): Record<string, PermissionDecision> {
  return {
    ...current,
    [permissionName]: decision(
      ownValue(response, permissionName) ?? submittedDecision,
      !permissionName.startsWith('connector.'),
    ),
  };
}

export type ExecutionPermissionSettings =
  import('../../api/client').ExecutionPermissionSettings;

type LoadState<T> =
  | { status: 'idle'; value: null; error: null }
  | { status: 'loading'; value: null; error: null }
  | { status: 'ready'; value: T; error: null }
  | { status: 'error'; value: null; error: string };

export interface ExecutionSettingsState {
  projectId: string | null;
  generation: number;
  repository: LoadState<RepositoryBinding | null>;
  permissions: LoadState<ExecutionPermissionSettings>;
  permissionRequestIds: ReadonlyMap<string, number>;
}

export type ExecutionSettingsAction =
  | { type: 'loadStarted'; projectId: string; generation: number }
  | {
      type: 'repositoryLoaded';
      projectId: string;
      generation: number;
      repository: RepositoryBinding | null;
    }
  | {
      type: 'repositoryFailed';
      projectId: string;
      generation: number;
      error: string;
    }
  | {
      type: 'permissionsLoaded';
      projectId: string;
      generation: number;
      value: ExecutionPermissionSettings;
    }
  | {
      type: 'permissionsFailed';
      projectId: string;
      generation: number;
      error: string;
    }
  | {
      type: 'permissionSaveStarted';
      permission: string;
      requestId: number;
    }
  | {
      type: 'permissionSaved';
      permission: string;
      requestId: number;
      response: unknown;
      submittedDecision: PermissionDecision;
    }
  | {
      type: 'permissionSaveFailed';
      permission: string;
      requestId: number;
    }
  | {
      type: 'repositoryChanged';
      projectId: string;
      generation: number;
      repository: RepositoryBinding | null;
    };

const IDLE_LOAD_STATE = {
  status: 'idle',
  value: null,
  error: null,
} as const;

function isCurrentLoad(
  state: ExecutionSettingsState,
  action: { projectId: string; generation: number },
): boolean {
  return state.projectId === action.projectId
    && state.generation === action.generation;
}

export function createExecutionSettingsState(): ExecutionSettingsState {
  return {
    projectId: null,
    generation: 0,
    repository: IDLE_LOAD_STATE,
    permissions: IDLE_LOAD_STATE,
    permissionRequestIds: new Map(),
  };
}

export function reduceExecutionSettingsState(
  state: ExecutionSettingsState,
  action: ExecutionSettingsAction,
): ExecutionSettingsState {
  if (action.type === 'loadStarted') {
    return {
      projectId: action.projectId,
      generation: action.generation,
      repository: { status: 'loading', value: null, error: null },
      permissions: { status: 'loading', value: null, error: null },
      permissionRequestIds: new Map(),
    };
  }
  if (
    'projectId' in action
    && 'generation' in action
    && !isCurrentLoad(state, action)
  ) {
    return state;
  }
  if (action.type === 'repositoryLoaded') {
    return {
      ...state,
      repository: {
        status: 'ready',
        value: action.repository,
        error: null,
      },
    };
  }
  if (action.type === 'repositoryFailed') {
    return {
      ...state,
      repository: { status: 'error', value: null, error: action.error },
    };
  }
  if (action.type === 'permissionsLoaded') {
    return {
      ...state,
      permissions: { status: 'ready', value: action.value, error: null },
    };
  }
  if (action.type === 'permissionsFailed') {
    return {
      ...state,
      permissions: { status: 'error', value: null, error: action.error },
    };
  }
  if (action.type === 'permissionSaveStarted') {
    const permissionRequestIds = new Map(state.permissionRequestIds);
    permissionRequestIds.set(action.permission, action.requestId);
    return { ...state, permissionRequestIds };
  }
  if (
    action.type === 'permissionSaved'
    || action.type === 'permissionSaveFailed'
  ) {
    if (state.permissionRequestIds.get(action.permission) !== action.requestId) {
      return state;
    }
    const permissionRequestIds = new Map(state.permissionRequestIds);
    permissionRequestIds.delete(action.permission);
    if (
      action.type === 'permissionSaveFailed'
      || state.permissions.status !== 'ready'
    ) {
      return { ...state, permissionRequestIds };
    }
    return {
      ...state,
      permissionRequestIds,
      permissions: {
        ...state.permissions,
        value: {
          ...state.permissions.value,
          permissions: applyPermissionResult(
            state.permissions.value.permissions,
            action.permission,
            action.response,
            action.submittedDecision,
          ),
        },
      },
    };
  }
  if (action.type === 'repositoryChanged') {
    return {
      ...state,
      repository: {
        status: 'ready',
        value: action.repository,
        error: null,
      },
      permissions: state.permissions.status === 'ready'
        ? {
            ...state.permissions,
            value: {
              ...state.permissions.value,
              enabled: action.repository !== null,
            },
          }
        : state.permissions,
    };
  }
  return state;
}

export function getRepositoryBindingAction(
  repository: Pick<
    RepositoryBinding,
    'repositoryRoot' | 'lockedByExecutions'
  > | null,
  path: string,
): {
  kind: 'bind' | 'refresh' | 'rebind' | 'locked';
  disabled: boolean;
  requiresConfirmation: boolean;
} {
  if (!repository) {
    return { kind: 'bind', disabled: false, requiresConfirmation: false };
  }
  if (path.trim() === repository.repositoryRoot) {
    return { kind: 'refresh', disabled: false, requiresConfirmation: false };
  }
  if (repository.lockedByExecutions) {
    return { kind: 'locked', disabled: true, requiresConfirmation: false };
  }
  return { kind: 'rebind', disabled: false, requiresConfirmation: true };
}
