import type {
  ApprovalRequest,
  ExecutionArtifact,
  ExecutionEvent,
  ExecutionRun,
} from '../../api/client';

const EXECUTION_STATUSES = new Set<ExecutionRun['status']>([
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
const REVIEW_STATUSES = new Set<ExecutionRun['reviewStatus']>([
  'pending',
  'accepted',
  'rework',
  'discarded',
]);
const CLEANUP_STATUSES = new Set<ExecutionRun['cleanupStatus']>([
  'pending',
  'running',
  'completed',
  'failed',
]);
const EXECUTION_EVENT_TYPES = new Set<ExecutionEvent['type']>([
  'started',
  'status',
  'log',
  'command',
  'permission_requested',
  'permission_resolved',
  'verification',
  'artifact',
  'security',
]);
const APPROVAL_STATUSES = new Set<ApprovalRequest['status']>([
  'pending',
  'resolved',
  'expired',
  'cancelled',
]);
const ARTIFACT_TYPES = new Set<ExecutionArtifact['type']>([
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
]);
const ENFORCEMENT_LEVELS = new Set(['enforced', 'delegated', 'audited']);
const PERMISSION_DECISIONS = new Set(['allow', 'ask', 'deny']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_PARTS = [
  'accesskey',
  'apikey',
  'authorization',
  'cookie',
  'error',
  'password',
  'secret',
  'token',
] as const;
const MAX_SUMMARY_DEPTH = 6;
const MAX_SUMMARY_OBJECT_KEYS = 64;
const MAX_SUMMARY_TOTAL_KEYS = 256;
const MAX_SUMMARY_ARRAY_LENGTH = 32;
const MAX_SUMMARY_STRING_LENGTH = 4_096;
const SUMMARY_TRUNCATED = '[已截断]';
const SUMMARY_DEPTH_LIMIT = '[已达摘要深度上限]';
const SUMMARY_CIRCULAR = '[循环引用已隐藏]';
const REJECTED_VALUE = Symbol('rejected-value');
const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s"'`<>,;)]+/gi;
const FILE_URL_IN_TEXT_RE =
  /file:\/\/\/(?:[A-Za-z]:[\\/])?[^\s"'`<>|,;)，。；：！？、]+/gi;
const POSIX_PATH_IN_TEXT_RE =
  /(^|[\s"'`=(:,\[])(\/(?!\/)[^\s"'`<>:,;)，。；：！？、]+)/g;
const WINDOWS_PATH_IN_TEXT_RE =
  /(^|[\s"'`=(:,\[])([A-Za-z]:[\\/][^\s"'`<>|,;)，。；：！？、]+)/g;

const EVENT_PAYLOAD_KEYS: Record<ExecutionEvent['type'], ReadonlySet<string>> = {
  started: new Set(['status', 'executorId', 'taskId', 'message']),
  status: new Set(['status', 'previousStatus', 'message']),
  log: new Set(['stream', 'text', 'chunk', 'truncated']),
  command: new Set([
    'phase',
    'executorId',
    'taskId',
    'command',
    'args',
    'configuredEnv',
    'enforcement',
    'exitCode',
    'signal',
    'durationMs',
    'truncated',
    'timeoutMs',
    'purpose',
  ]),
  permission_requested: new Set(['permission', 'executorId']),
  permission_resolved: new Set(['permission', 'decision']),
  verification: new Set([
    'kind',
    'baseCommit',
    'diffBytes',
    'diffSha256',
    'nameStatusBytes',
    'nameStatusSha256',
    'changedFileCount',
    'command',
    'args',
    'exitCode',
    'signal',
    'stdout',
    'stderr',
    'durationMs',
  ]),
  artifact: new Set(['artifactId', 'type', 'fileName', 'sha256']),
  security: new Set(['code', 'message']),
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string'
    && value === value.trim()
    && value.length > 0
    && !UNSAFE_KEYS.has(value);
}

function isOptionalSafeId(value: unknown): value is string | undefined {
  return value === undefined || isSafeId(value);
}

function isOptionalTime(value: unknown): value is number | undefined {
  return value === undefined
    || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function sanitizeString(value: string): string {
  const protectedUrls: string[] = [];
  const protectedValue = value.replace(HTTP_URL_IN_TEXT_RE, (url) => {
    const marker = `\u0000http-url-${protectedUrls.length}\u0000`;
    protectedUrls.push(url);
    return marker;
  });
  const sanitized = protectedValue
    .replace(FILE_URL_IN_TEXT_RE, '[本机路径已隐藏]')
    .replace(
      WINDOWS_PATH_IN_TEXT_RE,
      (_match, prefix: string) => `${prefix}[本机路径已隐藏]`,
    )
    .replace(
      POSIX_PATH_IN_TEXT_RE,
      (_match, prefix: string) => `${prefix}[本机路径已隐藏]`,
    );
  return sanitized.replace(
    /\u0000http-url-(\d+)\u0000/g,
    (_match, index: string) => protectedUrls[Number(index)] ?? '',
  );
}

function isSensitiveKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return true;
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return SENSITIVE_KEY_PARTS.some(part => normalized.includes(part));
}

interface SummaryState {
  remainingKeys: number;
  seen: WeakSet<object>;
}

function objectDescriptors(
  value: object,
): Record<string, PropertyDescriptor> | typeof REJECTED_VALUE {
  let prototype: object | null;
  let descriptors: Record<string, PropertyDescriptor>;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return REJECTED_VALUE;
  }
  if (
    prototype !== Object.prototype
    && prototype !== Array.prototype
    && prototype !== null
  ) {
    return REJECTED_VALUE;
  }
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      key === 'toJSON'
      || descriptor.get !== undefined
      || descriptor.set !== undefined
    ) {
      return REJECTED_VALUE;
    }
  }
  return descriptors;
}

function sanitizeBoundedValue(
  value: unknown,
  state: SummaryState,
  depth: number,
): unknown | typeof REJECTED_VALUE {
  if (typeof value === 'string') {
    const sanitized = sanitizeString(value);
    return sanitized.length <= MAX_SUMMARY_STRING_LENGTH
      ? sanitized
      : `${sanitized.slice(0, MAX_SUMMARY_STRING_LENGTH)}${SUMMARY_TRUNCATED}`;
  }
  if (
    value === null
    || (typeof value === 'number' && Number.isFinite(value))
    || typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object') return REJECTED_VALUE;
  if (depth >= MAX_SUMMARY_DEPTH) return SUMMARY_DEPTH_LIMIT;
  const descriptors = objectDescriptors(value);
  if (descriptors === REJECTED_VALUE) return REJECTED_VALUE;
  if (state.seen.has(value)) return SUMMARY_CIRCULAR;
  state.seen.add(value);

  if (Array.isArray(value)) {
    const result: unknown[] = [];
    const length = Math.min(value.length, MAX_SUMMARY_ARRAY_LENGTH);
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        result.push(null);
        continue;
      }
      const sanitized = sanitizeBoundedValue(
        descriptor.value,
        state,
        depth + 1,
      );
      if (sanitized === REJECTED_VALUE) return REJECTED_VALUE;
      result.push(sanitized);
    }
    return result;
  }

  const result: Record<string, unknown> = {};
  let objectKeyCount = 0;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor.enumerable || isSensitiveKey(key)) continue;
    if (
      objectKeyCount >= MAX_SUMMARY_OBJECT_KEYS
      || state.remainingKeys <= 0
    ) {
      break;
    }
    objectKeyCount += 1;
    state.remainingKeys -= 1;
    const sanitized = sanitizeBoundedValue(
      descriptor.value,
      state,
      depth + 1,
    );
    if (sanitized === REJECTED_VALUE) return REJECTED_VALUE;
    result[key] = sanitized;
  }
  return result;
}

function sanitizeValue(value: unknown): unknown {
  const sanitized = sanitizeBoundedValue(value, {
    remainingKeys: MAX_SUMMARY_TOTAL_KEYS,
    seen: new WeakSet(),
  }, 0);
  return sanitized === REJECTED_VALUE ? undefined : sanitized;
}

function sanitizeOperation(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeValue(value);
  if (!isRecord(sanitized)) return {};
  try {
    structuredClone(value);
  } catch {
    return {};
  }
  return sanitized;
}

function projectRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const descriptors = objectDescriptors(value);
  if (descriptors === REJECTED_VALUE) return {};
  const result: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (isSensitiveKey(key)) continue;
    const descriptor = descriptors[key];
    if (
      !descriptor?.enumerable
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ) {
      continue;
    }
    const sanitized = sanitizeValue(descriptor.value);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

export function parsePublicExecutionRun(value: unknown): ExecutionRun | null {
  if (
    !isRecord(value)
    || !isSafeId(value.id)
    || !isSafeId(value.projectId)
    || !isOptionalSafeId(value.workflowNodeId)
    || !isSafeId(value.agentId)
    || !isSafeId(value.executorId)
    || typeof value.baseCommit !== 'string'
    || typeof value.managedBranch !== 'string'
    || typeof value.status !== 'string'
    || !EXECUTION_STATUSES.has(value.status as ExecutionRun['status'])
    || typeof value.reviewStatus !== 'string'
    || !REVIEW_STATUSES.has(value.reviewStatus as ExecutionRun['reviewStatus'])
    || typeof value.cleanupStatus !== 'string'
    || !CLEANUP_STATUSES.has(value.cleanupStatus as ExecutionRun['cleanupStatus'])
    || !isOptionalTime(value.startedAt)
    || !isOptionalTime(value.completedAt)
    || !isOptionalTime(value.createdAt)
    || value.createdAt === undefined
    || !isOptionalTime(value.updatedAt)
    || value.updatedAt === undefined
  ) {
    return null;
  }
  return {
    id: value.id,
    projectId: value.projectId,
    ...(value.workflowNodeId === undefined
      ? {}
      : { workflowNodeId: value.workflowNodeId }),
    agentId: value.agentId,
    executorId: value.executorId,
    baseCommit: value.baseCommit,
    managedBranch: value.managedBranch,
    status: value.status as ExecutionRun['status'],
    reviewStatus: value.reviewStatus as ExecutionRun['reviewStatus'],
    cleanupStatus: value.cleanupStatus as ExecutionRun['cleanupStatus'],
    ...(value.startedAt === undefined ? {} : { startedAt: value.startedAt }),
    ...(value.completedAt === undefined
      ? {}
      : { completedAt: value.completedAt }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function parsePublicExecutionEvent(
  value: unknown,
  runId?: string,
): ExecutionEvent | null {
  if (
    !isRecord(value)
    || !isSafeId(value.id)
    || !isSafeId(value.executionRunId)
    || (runId !== undefined && value.executionRunId !== runId)
    || !Number.isSafeInteger(value.sequence)
    || (value.sequence as number) <= 0
    || typeof value.type !== 'string'
    || !EXECUTION_EVENT_TYPES.has(value.type as ExecutionEvent['type'])
    || !isRecord(value.payload)
    || typeof value.truncated !== 'boolean'
    || typeof value.createdAt !== 'number'
    || !Number.isFinite(value.createdAt)
    || value.createdAt < 0
  ) {
    return null;
  }
  const type = value.type as ExecutionEvent['type'];
  return {
    id: value.id,
    executionRunId: value.executionRunId,
    sequence: value.sequence as number,
    type,
    payload: projectRecord(value.payload, EVENT_PAYLOAD_KEYS[type]),
    truncated: value.truncated,
    createdAt: value.createdAt,
  };
}

export function parsePublicApproval(value: unknown): ApprovalRequest | null {
  if (
    !isRecord(value)
    || !isRecord(value.scope)
    || !isSafeId(value.id)
    || !isSafeId(value.executionRunId)
    || !isOptionalSafeId(value.workflowNodeId)
    || !isSafeId(value.agentId)
    || !isSafeId(value.executorId)
    || value.scope.type !== 'run'
    || value.scope.id !== value.executionRunId
    || typeof value.permission !== 'string'
    || value.permission.trim() === ''
    || !isRecord(value.operation)
    || typeof value.enforcement !== 'string'
    || !ENFORCEMENT_LEVELS.has(value.enforcement)
    || typeof value.status !== 'string'
    || !APPROVAL_STATUSES.has(value.status as ApprovalRequest['status'])
    || (
      value.decision !== undefined
      && (
        typeof value.decision !== 'string'
        || !PERMISSION_DECISIONS.has(value.decision)
      )
    )
    || !isOptionalTime(value.expiresAt)
    || value.expiresAt === undefined
    || !isOptionalTime(value.resolvedAt)
    || !isOptionalTime(value.createdAt)
    || value.createdAt === undefined
    || !isOptionalTime(value.updatedAt)
    || value.updatedAt === undefined
  ) {
    return null;
  }
  return {
    id: value.id,
    executionRunId: value.executionRunId,
    ...(value.workflowNodeId === undefined
      ? {}
      : { workflowNodeId: value.workflowNodeId }),
    agentId: value.agentId,
    executorId: value.executorId,
    scope: { type: 'run', id: value.executionRunId },
    permission: value.permission as ApprovalRequest['permission'],
    operation: sanitizeOperation(value.operation),
    enforcement: value.enforcement as ApprovalRequest['enforcement'],
    status: value.status as ApprovalRequest['status'],
    ...(value.decision === undefined
      ? {}
      : { decision: value.decision as ApprovalRequest['decision'] }),
    expiresAt: value.expiresAt,
    ...(value.resolvedAt === undefined
      ? {}
      : { resolvedAt: value.resolvedAt }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function parsePublicArtifact(value: unknown): ExecutionArtifact | null {
  if (
    !isRecord(value)
    || !isSafeId(value.id)
    || typeof value.type !== 'string'
    || !ARTIFACT_TYPES.has(value.type as ExecutionArtifact['type'])
    || typeof value.fileName !== 'string'
    || value.fileName.trim() === ''
    || (
      value.size !== undefined
      && (!Number.isSafeInteger(value.size) || (value.size as number) < 0)
    )
    || (value.sha !== undefined && typeof value.sha !== 'string')
    || !isRecord(value.metadata)
  ) {
    return null;
  }
  const metadata = sanitizeValue(value.metadata);
  return {
    id: value.id,
    type: value.type as ExecutionArtifact['type'],
    fileName: value.fileName,
    ...(value.size === undefined ? {} : { size: value.size as number }),
    ...(value.sha === undefined ? {} : { sha: value.sha }),
    metadata: isRecord(metadata) ? metadata : {},
  };
}

function parseArray<T>(
  value: unknown,
  parser: (item: unknown) => T | null,
  label: string,
): T[] {
  if (!Array.isArray(value)) throw new Error(`${label}响应格式不合法`);
  const parsed = value.map(parser);
  if (parsed.some(item => item === null)) {
    throw new Error(`${label}响应格式不合法`);
  }
  return parsed as T[];
}

export function parseExecutionListResponse(
  value: unknown,
): { executions: ExecutionRun[] } {
  if (!isRecord(value)) throw new Error('运行列表响应格式不合法');
  return {
    executions: parseArray(
      value.executions,
      parsePublicExecutionRun,
      '运行列表',
    ),
  };
}

export function parseExecutionDetailResponse(value: unknown): {
  execution: ExecutionRun;
  approvals: ApprovalRequest[];
  artifacts: ExecutionArtifact[];
} {
  if (!isRecord(value)) throw new Error('运行详情响应格式不合法');
  const execution = parsePublicExecutionRun(value.execution);
  if (!execution) throw new Error('运行详情响应格式不合法');
  return {
    execution,
    approvals: parseArray(
      value.approvals,
      parsePublicApproval,
      '运行授权',
    ),
    artifacts: parseArray(
      value.artifacts,
      parsePublicArtifact,
      '运行产物',
    ),
  };
}

export function parseExecutionEventsResponse(value: unknown): {
  events: ExecutionEvent[];
  afterSequence: number;
  limit: number;
} {
  if (
    !isRecord(value)
    || !Number.isSafeInteger(value.afterSequence)
    || (value.afterSequence as number) < 0
    || !Number.isSafeInteger(value.limit)
    || (value.limit as number) <= 0
  ) {
    throw new Error('运行事件响应格式不合法');
  }
  return {
    events: parseArray(
      value.events,
      item => parsePublicExecutionEvent(item),
      '运行事件',
    ),
    afterSequence: value.afterSequence as number,
    limit: value.limit as number,
  };
}

export function parseExecutionMutationResponse(
  value: unknown,
): { execution: ExecutionRun } {
  if (!isRecord(value)) throw new Error('运行操作响应格式不合法');
  const execution = parsePublicExecutionRun(value.execution);
  if (!execution) throw new Error('运行操作响应格式不合法');
  return { execution };
}

export function parseApprovalMutationResponse(
  value: unknown,
): { approval: ApprovalRequest } {
  if (!isRecord(value)) throw new Error('授权操作响应格式不合法');
  const approval = parsePublicApproval(value.approval);
  if (!approval) throw new Error('授权操作响应格式不合法');
  return { approval };
}
