import { randomUUID } from 'node:crypto';
import { isProxy } from 'node:util/types';
import type Database from 'better-sqlite3';
import {
  DomainConflictError,
  DomainInternalError,
} from '../domainErrors.js';
import {
  assertExecutionTransition,
  parseExecutionPermission,
  parsePermissionDecision,
  type ExecutionPermission,
  type ExecutionRunStatus,
  type PermissionDecision,
} from '../execution/model.js';
import { getDB } from './db.js';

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
const REVIEW_STATUSES = new Set<ExecutionReviewStatus>([
  'pending',
  'accepted',
  'rework',
  'discarded',
]);
const CLEANUP_STATUSES = new Set<ExecutionCleanupStatus>([
  'pending',
  'running',
  'completed',
  'failed',
]);
const CLEANUP_BRANCH_HEAD_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const CLEANUP_OWNER_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const DEFAULT_CLEANUP_LEASE_MS = 120_000;
export const MAX_CLEANUP_LEASE_MS = 10 * 60_000;
const PERMISSION_SCOPE_TYPES = new Set<PermissionScopeType>([
  'system',
  'project',
  'workflow_node',
  'agent',
  'executor',
  'run',
]);
const APPROVAL_STATUSES = new Set<ApprovalRequestStatus>([
  'pending',
  'resolved',
  'expired',
  'cancelled',
]);
const EXECUTION_EVENT_TYPES = new Set<ExecutionEventType>([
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

export interface RepositoryBinding {
  id: string;
  projectId: string;
  repositoryRoot: string;
  repositoryIdentity: string;
  createdAt: number;
  updatedAt: number;
}

export type ExecutionReviewStatus =
  | 'pending'
  | 'accepted'
  | 'rework'
  | 'discarded';

export type ExecutionCleanupStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed';

export interface ExecutionRun {
  id: string;
  projectId: string;
  workflowNodeId?: string;
  agentId: string;
  executorId: string;
  repositoryBindingId: string;
  idempotencyKey: string;
  baseCommit: string;
  managedBranch: string;
  worktreePath: string;
  status: ExecutionRunStatus;
  permissionSnapshot: Record<ExecutionPermission, PermissionDecision>;
  reviewStatus: ExecutionReviewStatus;
  cleanupStatus: ExecutionCleanupStatus;
  cleanupBranchHead: string | null;
  cleanupOwner: string | null;
  cleanupLeaseUntil: number | null;
  startedAt?: number;
  completedAt?: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionRunUpdate {
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
}

export type ExecutionRunCreate = Omit<
  ExecutionRun,
  | 'createdAt'
  | 'updatedAt'
  | 'cleanupStatus'
  | 'cleanupBranchHead'
  | 'cleanupOwner'
  | 'cleanupLeaseUntil'
>;

export type PermissionScopeType =
  | 'system'
  | 'project'
  | 'workflow_node'
  | 'agent'
  | 'executor'
  | 'run';

export interface PermissionPolicyRecord {
  id: string;
  scopeType: PermissionScopeType;
  scopeId: string;
  permission: ExecutionPermission;
  decision: PermissionDecision;
  createdAt: number;
  updatedAt: number;
}

export type ApprovalRequestStatus =
  | 'pending'
  | 'resolved'
  | 'expired'
  | 'cancelled';

export interface ApprovalRequest {
  id: string;
  executionRunId: string;
  permission: ExecutionPermission;
  operation: Record<string, unknown>;
  status: ApprovalRequestStatus;
  decision?: PermissionDecision;
  expiresAt: number;
  resolvedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalRequestRunState {
  requestStatus: ApprovalRequestStatus | null;
  runStatus: ExecutionRunStatus | null;
  closed: boolean;
}

export type ExecutionEventType =
  | 'started'
  | 'status'
  | 'log'
  | 'command'
  | 'permission_requested'
  | 'permission_resolved'
  | 'verification'
  | 'artifact'
  | 'security';

export interface ExecutionEvent {
  id: string;
  executionRunId: string;
  sequence: number;
  type: ExecutionEventType;
  payload: Record<string, unknown>;
  truncated: boolean;
  createdAt: number;
}

type CreateApprovalRequest = Omit<
  ApprovalRequest,
  'id' | 'status' | 'decision' | 'resolvedAt' | 'createdAt' | 'updatedAt'
> & {
  id?: string;
  status?: ApprovalRequestStatus;
  decision?: PermissionDecision;
  resolvedAt?: number;
};

function parseJsonObject(value: unknown, errorMessage: string): Record<string, unknown> {
  if (typeof value !== 'string') throw new Error(errorMessage);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (cause) {
    throw new Error(errorMessage, { cause });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(errorMessage);
  }
  return parsed as Record<string, unknown>;
}

function stringifyJson(value: unknown, errorMessage: string): string {
  try {
    return JSON.stringify(value);
  } catch (cause) {
    throw new Error(errorMessage, { cause });
  }
}

function jsonValidationError(message: string): Error {
  return new Error(message);
}

function copyJsonValue(
  value: unknown,
  ancestors: WeakSet<object>,
): unknown {
  if (
    (typeof value === 'object' && value !== null)
    || typeof value === 'function'
  ) {
    if (isProxy(value)) {
      throw jsonValidationError('JSON 不能包含 Proxy');
    }
  }
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw jsonValidationError('JSON 数值必须是有限数');
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw jsonValidationError(`JSON 不支持 ${typeof value}`);
  }
  if (ancestors.has(value)) {
    throw jsonValidationError('JSON 不能包含循环引用');
  }

  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (
    (isArray && prototype !== Array.prototype)
    || (!isArray && prototype !== Object.prototype)
  ) {
    throw jsonValidationError('JSON 对象必须使用普通原型');
  }

  ancestors.add(value);
  try {
    if (isArray) {
      const array = value as unknown[];
      const lengthDescriptor = Object.getOwnPropertyDescriptor(array, 'length');
      if (
        !lengthDescriptor
        || !Object.hasOwn(lengthDescriptor, 'value')
        || !Number.isSafeInteger(lengthDescriptor.value)
        || lengthDescriptor.value < 0
      ) {
        throw jsonValidationError('JSON 数组长度无效');
      }
      const length = lengthDescriptor.value as number;
      const keys = Reflect.ownKeys(array);
      for (const key of keys) {
        if (typeof key === 'symbol') {
          throw jsonValidationError('JSON 不能包含 Symbol key');
        }
        if (key === 'length') continue;
        const index = Number(key);
        if (
          !Number.isSafeInteger(index)
          || index < 0
          || String(index) !== key
          || index >= length
        ) {
          throw jsonValidationError('JSON 数组不能包含自定义属性');
        }
      }
      const copy: unknown[] = [];
      Object.setPrototypeOf(copy, null);
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
        if (!descriptor) {
          throw jsonValidationError('JSON 数组不能包含空位');
        }
        if (!Object.hasOwn(descriptor, 'value')) {
          throw jsonValidationError('JSON 不能包含访问器属性');
        }
        Object.defineProperty(copy, String(index), {
          configurable: true,
          enumerable: true,
          value: copyJsonValue(descriptor.value, ancestors),
          writable: true,
        });
      }
      return copy;
    }

    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === 'symbol') {
        throw jsonValidationError('JSON 不能包含 Symbol key');
      }
      if (key === 'toJSON') {
        throw jsonValidationError('JSON 对象不能定义 own toJSON');
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        throw jsonValidationError('JSON 不能包含访问器属性');
      }
      if (!descriptor.enumerable) {
        throw jsonValidationError('JSON 只能包含可枚举数据属性');
      }
      Object.defineProperty(copy, key, {
        configurable: true,
        enumerable: true,
        value: copyJsonValue(descriptor.value, ancestors),
        writable: true,
      });
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

export function copySafeJsonValue(value: unknown): unknown {
  return copyJsonValue(value, new WeakSet());
}

function normalizeApprovalOperation(
  value: unknown,
): {
  operation: Record<string, unknown>;
  serializedOperation: string;
} {
  try {
    if (
      ((typeof value === 'object' && value !== null)
        || typeof value === 'function')
      && isProxy(value)
    ) {
      throw jsonValidationError('授权操作不能是 Proxy');
    }
    if (
      typeof value !== 'object'
      || value === null
      || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
    ) {
      throw jsonValidationError('授权操作必须是对象，且只能使用普通原型');
    }
    const safeCopy = copySafeJsonValue(value);
    const serializedOperation = JSON.stringify(safeCopy);
    const parsed: unknown = JSON.parse(serializedOperation);
    if (
      typeof parsed !== 'object'
      || parsed === null
      || Array.isArray(parsed)
      || Object.getPrototypeOf(parsed) !== Object.prototype
    ) {
      throw jsonValidationError('序列化后的授权操作不是普通对象');
    }
    return {
      operation: parsed as Record<string, unknown>,
      serializedOperation,
    };
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw new Error(`授权操作无法序列化：${error.message}`, { cause: error });
  }
}

export function validateApprovalOperation(
  value: unknown,
): Record<string, unknown> {
  return normalizeApprovalOperation(value).operation;
}

function parseApprovalOperation(value: unknown): Record<string, unknown> {
  try {
    if (typeof value !== 'string') {
      throw jsonValidationError('授权操作必须是 JSON 字符串');
    }
    const parsed: unknown = JSON.parse(value);
    try {
      return normalizeApprovalOperation(parsed).operation;
    } catch (error) {
      if (error instanceof Error && error.cause instanceof Error) {
        throw error.cause;
      }
      throw error;
    }
  } catch (cause) {
    throw new Error('授权操作 JSON 无效', {
      cause: cause instanceof Error ? cause : new Error(String(cause)),
    });
  }
}

function parseExecutionStatus(value: unknown): ExecutionRunStatus {
  if (
    typeof value === 'string'
    && EXECUTION_RUN_STATUSES.has(value as ExecutionRunStatus)
  ) {
    return value as ExecutionRunStatus;
  }
  throw new Error('未知执行状态');
}

function parseReviewStatus(value: unknown): ExecutionReviewStatus {
  if (
    typeof value === 'string'
    && REVIEW_STATUSES.has(value as ExecutionReviewStatus)
  ) {
    return value as ExecutionReviewStatus;
  }
  throw new Error('未知审查状态');
}

function parseCleanupStatus(value: unknown): ExecutionCleanupStatus {
  if (
    typeof value === 'string'
    && CLEANUP_STATUSES.has(value as ExecutionCleanupStatus)
  ) {
    return value as ExecutionCleanupStatus;
  }
  throw new Error('未知清理状态');
}

function parseCleanupBranchHead(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value === 'string'
    && CLEANUP_BRANCH_HEAD_RE.test(value)
  ) {
    return value;
  }
  throw new Error('清理分支 HEAD 无效');
}

function parseCleanupOwner(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && CLEANUP_OWNER_RE.test(value)) return value;
  throw new Error('清理 owner 无效');
}

function parseCleanupTime(value: unknown, errorMessage: string): number {
  if (
    typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
  ) {
    return value;
  }
  throw new Error(errorMessage);
}

function parseCleanupLeaseMs(value: unknown): number {
  const leaseMs = parseCleanupTime(value, '清理租约无效');
  if (leaseMs === 0 || leaseMs > MAX_CLEANUP_LEASE_MS) {
    throw new Error('清理租约无效');
  }
  return leaseMs;
}

function parseScopeType(value: unknown): PermissionScopeType {
  if (
    typeof value === 'string'
    && PERMISSION_SCOPE_TYPES.has(value as PermissionScopeType)
  ) {
    return value as PermissionScopeType;
  }
  throw new Error('未知权限作用域');
}

function parseApprovalStatus(value: unknown): ApprovalRequestStatus {
  if (
    typeof value === 'string'
    && APPROVAL_STATUSES.has(value as ApprovalRequestStatus)
  ) {
    return value as ApprovalRequestStatus;
  }
  throw new Error('未知授权状态');
}

function parseEventType(value: unknown): ExecutionEventType {
  if (
    typeof value === 'string'
    && EXECUTION_EVENT_TYPES.has(value as ExecutionEventType)
  ) {
    return value as ExecutionEventType;
  }
  throw new Error('未知执行事件类型');
}

function validatePermissionSnapshot(
  value: unknown,
): Record<ExecutionPermission, PermissionDecision> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('执行权限快照 JSON 无效');
  }
  const entries = Object.entries(value).map(([permission, decision]) => [
    parseExecutionPermission(permission),
    parsePermissionDecision(decision),
  ] as const);
  return Object.fromEntries(entries) as Record<
    ExecutionPermission,
    PermissionDecision
  >;
}

function parsePermissionSnapshot(
  value: unknown,
): Record<ExecutionPermission, PermissionDecision> {
  return validatePermissionSnapshot(
    parseJsonObject(value, '执行权限快照 JSON 无效'),
  );
}

function repositoryBindingFromRow(row: any): RepositoryBinding {
  return {
    id: row.id,
    projectId: row.project_id,
    repositoryRoot: row.repository_root,
    repositoryIdentity: row.repository_identity,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function executionRunFromRow(row: any): ExecutionRun {
  return {
    id: row.id,
    projectId: row.project_id,
    workflowNodeId: row.workflow_node_id ?? undefined,
    agentId: row.agent_id,
    executorId: row.executor_id,
    repositoryBindingId: row.repository_binding_id,
    idempotencyKey: row.idempotency_key,
    baseCommit: row.base_commit,
    managedBranch: row.managed_branch,
    worktreePath: row.worktree_path,
    status: parseExecutionStatus(row.status),
    permissionSnapshot: parsePermissionSnapshot(row.permission_snapshot),
    reviewStatus: parseReviewStatus(row.review_status),
    cleanupStatus: parseCleanupStatus(row.cleanup_status),
    cleanupBranchHead: parseCleanupBranchHead(row.cleanup_branch_head),
    cleanupOwner: parseCleanupOwner(row.cleanup_owner),
    cleanupLeaseUntil:
      row.cleanup_lease_until === null || row.cleanup_lease_until === undefined
        ? null
        : parseCleanupTime(row.cleanup_lease_until, '清理租约截止时间无效'),
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function permissionPolicyFromRow(row: any): PermissionPolicyRecord {
  return {
    id: row.id,
    scopeType: parseScopeType(row.scope_type),
    scopeId: row.scope_id,
    permission: parseExecutionPermission(row.permission),
    decision: parsePermissionDecision(row.decision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function approvalRequestFromRow(row: any): ApprovalRequest {
  return {
    id: row.id,
    executionRunId: row.execution_run_id,
    permission: parseExecutionPermission(row.permission),
    operation: parseApprovalOperation(row.operation),
    status: parseApprovalStatus(row.status),
    decision:
      row.decision === null || row.decision === undefined
        ? undefined
        : parsePermissionDecision(row.decision),
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function executionEventFromRow(row: any): ExecutionEvent {
  return {
    id: row.id,
    executionRunId: row.execution_run_id,
    sequence: row.sequence,
    type: parseEventType(row.type),
    payload: parseJsonObject(row.payload, '执行事件 payload JSON 无效'),
    truncated: row.truncated === 1,
    createdAt: row.created_at,
  };
}

export class RepositoryBindingRepo {
  private readonly db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(
    input: Omit<RepositoryBinding, 'createdAt' | 'updatedAt'>,
  ): RepositoryBinding {
    const now = Date.now();
    const binding = { ...input, createdAt: now, updatedAt: now };
    this.db.prepare(
      `INSERT INTO repository_bindings (
        id, project_id, repository_root, repository_identity, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      binding.id,
      binding.projectId,
      binding.repositoryRoot,
      binding.repositoryIdentity,
      binding.createdAt,
      binding.updatedAt,
    );
    return binding;
  }

  upsert(
    input: Omit<RepositoryBinding, 'createdAt' | 'updatedAt'>,
  ): RepositoryBinding {
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO repository_bindings (
        id, project_id, repository_root, repository_identity, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        repository_root = excluded.repository_root,
        repository_identity = excluded.repository_identity,
        updated_at = excluded.updated_at`,
    ).run(
      input.id,
      input.projectId,
      input.repositoryRoot,
      input.repositoryIdentity,
      now,
      now,
    );
    return this.getByProject(input.projectId)!;
  }

  get(id: string): RepositoryBinding | null {
    const row = this.db
      .prepare(`SELECT * FROM repository_bindings WHERE id = ?`)
      .get(id);
    return row ? repositoryBindingFromRow(row) : null;
  }

  getByProject(projectId: string): RepositoryBinding | null {
    const row = this.db
      .prepare(`SELECT * FROM repository_bindings WHERE project_id = ?`)
      .get(projectId);
    return row ? repositoryBindingFromRow(row) : null;
  }

  list(): RepositoryBinding[] {
    const rows = this.db
      .prepare(`SELECT * FROM repository_bindings ORDER BY created_at ASC`)
      .all();
    return rows.map(repositoryBindingFromRow);
  }

  delete(id: string): boolean {
    return this.db
      .prepare(`DELETE FROM repository_bindings WHERE id = ?`)
      .run(id).changes > 0;
  }

  deleteIfUnused(id: string, projectId: string): boolean {
    try {
      return this.db.transaction(() => (
        this.db.prepare(
          `DELETE FROM repository_bindings
           WHERE id = ?
             AND project_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM execution_runs
               WHERE repository_binding_id = repository_bindings.id
             )`,
        ).run(id, projectId).changes === 1
      ))();
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null
        ? Reflect.get(cause, 'code')
        : undefined;
      const message = cause instanceof Error ? cause.message : '';
      if (
        code === 'SQLITE_CONSTRAINT_FOREIGNKEY'
        || (
          code === 'SQLITE_CONSTRAINT_TRIGGER'
          && message === 'FOREIGN KEY constraint failed'
        )
      ) {
        throw new DomainConflictError(
          '仓库绑定已有运行，不能删除',
          { cause },
        );
      }
      throw new DomainInternalError('删除仓库绑定失败', { cause });
    }
  }
}

function transitionExecutionRunWithEvent(
  db: Database.Database,
  id: string,
  expectedStatus: ExecutionRunStatus,
  nextStatus: ExecutionRunStatus,
  patch: ExecutionRunUpdate,
): boolean {
  parseExecutionStatus(expectedStatus);
  parseExecutionStatus(nextStatus);
  try {
    assertExecutionTransition(expectedStatus, nextStatus);
  } catch (error) {
    const row = db.prepare(
      `SELECT status FROM execution_runs WHERE id = ?`,
    ).get(id) as { status: unknown } | undefined;
    if (!row || parseExecutionStatus(row.status) !== expectedStatus) {
      return false;
    }
    throw error;
  }
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error('执行运行更新字段不合法');
  }
  if (
    Object.hasOwn(patch, 'reviewStatus')
    || Object.hasOwn(patch, 'cleanupStatus')
    || Object.hasOwn(patch, 'cleanupBranchHead')
    || Object.hasOwn(patch, 'cleanupOwner')
    || Object.hasOwn(patch, 'cleanupLeaseUntil')
  ) {
    throw new Error('普通更新不能修改审查或清理状态');
  }

  const assignments = ['status = ?'];
  const values: unknown[] = [nextStatus];
  if (Object.hasOwn(patch, 'error')) {
    assignments.push('error = ?');
    values.push(patch.error ?? null);
  }
  if (Object.hasOwn(patch, 'startedAt')) {
    assignments.push('started_at = ?');
    values.push(patch.startedAt ?? null);
  }
  if (Object.hasOwn(patch, 'completedAt')) {
    assignments.push('completed_at = ?');
    values.push(patch.completedAt ?? null);
  }
  const now = Date.now();
  assignments.push('updated_at = ?');
  values.push(now, id, expectedStatus);
  const changed = db.prepare(
    `UPDATE execution_runs
     SET ${assignments.join(', ')}
     WHERE id = ? AND status = ?`,
  ).run(...values).changes;
  if (changed !== 1) return false;

  const payload: Record<string, unknown> = { status: nextStatus };
  if (Object.hasOwn(patch, 'error')) {
    payload.error = patch.error ?? null;
  }
  const next = db.prepare(
    `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
     FROM execution_events
     WHERE execution_run_id = ?`,
  ).get(id) as { sequence: number };
  db.prepare(
    `INSERT INTO execution_events (
      id, execution_run_id, sequence, type, payload, truncated, created_at
    ) VALUES (?, ?, ?, 'status', ?, 0, ?)`,
  ).run(
    randomUUID(),
    id,
    next.sequence,
    stringifyJson(payload, '执行状态事件 payload 无法序列化'),
    now,
  );
  return true;
}

export class ExecutionRunRepo {
  private readonly db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(input: ExecutionRunCreate): ExecutionRun {
    const now = Date.now();
    const run: ExecutionRun = {
      ...input,
      status: parseExecutionStatus(input.status),
      permissionSnapshot: validatePermissionSnapshot(input.permissionSnapshot),
      reviewStatus: parseReviewStatus(input.reviewStatus),
      cleanupStatus: 'pending',
      cleanupBranchHead: null,
      cleanupOwner: null,
      cleanupLeaseUntil: null,
      createdAt: now,
      updatedAt: now,
    };
    const permissionSnapshot = stringifyJson(
      run.permissionSnapshot,
      '执行权限快照无法序列化',
    );
    this.db.transaction(() => {
      const binding = this.db.prepare(
        `SELECT id FROM repository_bindings
         WHERE id = ? AND project_id = ?`,
      ).get(run.repositoryBindingId, run.projectId);
      if (!binding) {
        throw new Error('仓库绑定与执行运行必须属于同一项目');
      }
      this.db.prepare(
        `INSERT INTO execution_runs (
          id, project_id, workflow_node_id, agent_id, executor_id,
          repository_binding_id, idempotency_key, base_commit, managed_branch,
          worktree_path, status, permission_snapshot, review_status,
          cleanup_status, cleanup_branch_head, cleanup_owner,
          cleanup_lease_until, started_at, completed_at, error, created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id,
        run.projectId,
        run.workflowNodeId ?? null,
        run.agentId,
        run.executorId,
        run.repositoryBindingId,
        run.idempotencyKey,
        run.baseCommit,
        run.managedBranch,
        run.worktreePath,
        run.status,
        permissionSnapshot,
        run.reviewStatus,
        run.cleanupStatus,
        run.cleanupBranchHead,
          run.cleanupOwner,
          run.cleanupLeaseUntil,
        run.startedAt ?? null,
        run.completedAt ?? null,
        run.error ?? null,
        run.createdAt,
        run.updatedAt,
      );
    }).immediate();
    return run;
  }

  get(id: string): ExecutionRun | null {
    const row = this.db
      .prepare(`SELECT * FROM execution_runs WHERE id = ?`)
      .get(id);
    return row ? executionRunFromRow(row) : null;
  }

  getByIdempotencyKey(idempotencyKey: string): ExecutionRun | null {
    const row = this.db
      .prepare(`SELECT * FROM execution_runs WHERE idempotency_key = ?`)
      .get(idempotencyKey);
    return row ? executionRunFromRow(row) : null;
  }

  listByProject(projectId: string): ExecutionRun[] {
    const rows = this.db.prepare(
      `SELECT * FROM execution_runs
       WHERE project_id = ?
       ORDER BY created_at DESC`,
    ).all(projectId);
    return rows.map(executionRunFromRow);
  }

  listByBinding(repositoryBindingId: string): ExecutionRun[] {
    const rows = this.db.prepare(
      `SELECT * FROM execution_runs
       WHERE repository_binding_id = ?
       ORDER BY created_at DESC`,
    ).all(repositoryBindingId);
    return rows.map(executionRunFromRow);
  }

  countByBinding(repositoryBindingId: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS count FROM execution_runs
       WHERE repository_binding_id = ?`,
    ).get(repositoryBindingId) as { count: number };
    return row.count;
  }

  transition(
    id: string,
    expectedStatus: ExecutionRunStatus,
    nextStatus: ExecutionRunStatus,
  ): boolean {
    return this.transitionWithMetadata(id, expectedStatus, nextStatus, {});
  }

  transitionWithMetadata(
    id: string,
    expectedStatus: ExecutionRunStatus,
    nextStatus: ExecutionRunStatus,
    patch: ExecutionRunUpdate,
  ): boolean {
    return this.db.transaction(() => transitionExecutionRunWithEvent(
      this.db,
      id,
      expectedStatus,
      nextStatus,
      patch,
    ))();
  }

  update(
    id: string,
    expectedStatus: ExecutionRunStatus,
    patch: ExecutionRunUpdate,
  ): boolean {
    parseExecutionStatus(expectedStatus);
    if (
      Object.hasOwn(patch, 'reviewStatus')
      || Object.hasOwn(patch, 'cleanupStatus')
      || Object.hasOwn(patch, 'cleanupBranchHead')
        || Object.hasOwn(patch, 'cleanupOwner')
        || Object.hasOwn(patch, 'cleanupLeaseUntil')
    ) {
      throw new Error('普通更新不能修改审查或清理状态');
    }
    const assignments: string[] = [];
    const values: unknown[] = [];
    if (Object.hasOwn(patch, 'error')) {
      assignments.push('error = ?');
      values.push(patch.error ?? null);
    }
    if (Object.hasOwn(patch, 'startedAt')) {
      assignments.push('started_at = ?');
      values.push(patch.startedAt ?? null);
    }
    if (Object.hasOwn(patch, 'completedAt')) {
      assignments.push('completed_at = ?');
      values.push(patch.completedAt ?? null);
    }
    if (assignments.length === 0) {
      throw new Error('执行运行更新字段不能为空');
    }
    assignments.push('updated_at = ?');
    values.push(Date.now(), id, expectedStatus);
    return this.db.prepare(
      `UPDATE execution_runs
       SET ${assignments.join(', ')}
       WHERE id = ? AND status = ?`,
    ).run(...values).changes === 1;
  }

  transitionReview(
    id: string,
    expectedStatus: ExecutionReviewStatus,
    nextStatus: ExecutionReviewStatus,
  ): boolean {
    parseReviewStatus(expectedStatus);
    parseReviewStatus(nextStatus);
    const allowed = (
      expectedStatus === 'pending'
      && new Set<ExecutionReviewStatus>([
        'accepted',
        'rework',
        'discarded',
      ]).has(nextStatus)
    ) || (
      expectedStatus === 'rework'
      && nextStatus === 'discarded'
    );
    if (!allowed) {
      throw new Error('非法审查状态迁移');
    }
    return this.db.prepare(
      `UPDATE execution_runs
       SET review_status = ?, updated_at = ?
       WHERE id = ? AND review_status = ?`,
    ).run(nextStatus, Date.now(), id, expectedStatus).changes === 1;
  }

  claimCleanup(
    id: string,
    owner: string,
    now: number,
    leaseMs: number = DEFAULT_CLEANUP_LEASE_MS,
  ): boolean {
    const parsedOwner = parseCleanupOwner(owner);
    if (parsedOwner === null) throw new Error('清理 owner 无效');
    const parsedNow = parseCleanupTime(now, '清理时间无效');
    const parsedLeaseMs = parseCleanupLeaseMs(leaseMs);
    const leaseUntil = parsedNow + parsedLeaseMs;
    if (!Number.isSafeInteger(leaseUntil)) throw new Error('清理租约无效');
    return this.db.prepare(
      `UPDATE execution_runs
       SET cleanup_status = 'running',
           cleanup_owner = ?,
           cleanup_lease_until = ?,
           updated_at = ?
       WHERE id = ?
         AND review_status = 'discarded'
         AND (
           cleanup_status IN ('pending', 'failed')
           OR (
             cleanup_status = 'running'
             AND COALESCE(cleanup_lease_until, 0) <= ?
           )
         )`,
    ).run(parsedOwner, leaseUntil, Date.now(), id, parsedNow).changes === 1;
  }

  renewCleanupLease(
    id: string,
    owner: string,
    now: number,
    leaseUntil: number,
  ): boolean {
    const parsedOwner = parseCleanupOwner(owner);
    if (parsedOwner === null) throw new Error('清理 owner 无效');
    const parsedNow = parseCleanupTime(now, '清理时间无效');
    const parsedLeaseUntil = parseCleanupTime(
      leaseUntil,
      '清理租约截止时间无效',
    );
    if (
      parsedLeaseUntil <= parsedNow
      || parsedLeaseUntil - parsedNow > MAX_CLEANUP_LEASE_MS
    ) {
      throw new Error('清理租约截止时间无效');
    }
    return this.db.prepare(
      `UPDATE execution_runs
       SET cleanup_lease_until = ?,
           updated_at = ?
       WHERE id = ?
         AND cleanup_status = 'running'
         AND cleanup_owner = ?
         AND cleanup_lease_until > ?`,
    ).run(
      parsedLeaseUntil,
      Date.now(),
      id,
      parsedOwner,
      parsedNow,
    ).changes === 1;
  }

  setCleanupBranchHead(id: string, owner: string, branchHead: string): boolean {
    const parsedOwner = parseCleanupOwner(owner);
    if (parsedOwner === null) throw new Error('清理 owner 无效');
    const parsedHead = parseCleanupBranchHead(branchHead);
    if (parsedHead === null) throw new Error('清理分支 HEAD 无效');
    return this.db.prepare(
      `UPDATE execution_runs
       SET cleanup_branch_head = COALESCE(cleanup_branch_head, ?),
           updated_at = ?
       WHERE id = ?
         AND cleanup_status = 'running'
         AND cleanup_owner = ?
         AND (cleanup_branch_head IS NULL OR cleanup_branch_head = ?)`,
    ).run(parsedHead, Date.now(), id, parsedOwner, parsedHead).changes === 1;
  }

  finishCleanup(id: string, owner: string): boolean {
    const parsedOwner = parseCleanupOwner(owner);
    if (parsedOwner === null) throw new Error('清理 owner 无效');
    return this.setCleanupResult(id, parsedOwner, 'completed');
  }

  failCleanup(id: string, owner: string): boolean {
    const parsedOwner = parseCleanupOwner(owner);
    if (parsedOwner === null) throw new Error('清理 owner 无效');
    return this.setCleanupResult(id, parsedOwner, 'failed');
  }

  private setCleanupResult(
    id: string,
    owner: string,
    result: Extract<ExecutionCleanupStatus, 'completed' | 'failed'>,
  ): boolean {
    const parsedResult = parseCleanupStatus(result);
    if (parsedResult !== 'completed' && parsedResult !== 'failed') {
      throw new Error('非法清理完成状态');
    }
    return this.db.prepare(
      `UPDATE execution_runs
       SET cleanup_status = ?,
           cleanup_owner = NULL,
           cleanup_lease_until = NULL,
           updated_at = ?
       WHERE id = ?
         AND cleanup_status = 'running'
         AND cleanup_owner = ?`,
    ).run(parsedResult, Date.now(), id, owner).changes === 1;
  }
}

export class PermissionPolicyRepo {
  private readonly db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  getById(id: string): PermissionPolicyRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM permission_policies WHERE id = ?`)
      .get(id);
    return row ? permissionPolicyFromRow(row) : null;
  }

  upsert(
    input: Omit<PermissionPolicyRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): PermissionPolicyRecord {
    const scopeType = parseScopeType(input.scopeType);
    const permission = parseExecutionPermission(input.permission);
    const decision = parsePermissionDecision(input.decision);
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO permission_policies (
        id, scope_type, scope_id, permission, decision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_type, scope_id, permission) DO UPDATE SET
        decision = excluded.decision,
        updated_at = excluded.updated_at`,
    ).run(
      randomUUID(),
      scopeType,
      input.scopeId,
      permission,
      decision,
      now,
      now,
    );
    return this.get(scopeType, input.scopeId, permission)!;
  }

  upsertMany(
    scopeType: PermissionScopeType,
    scopeId: string,
    entries: ReadonlyArray<{
      permission: ExecutionPermission;
      decision: PermissionDecision;
    }>,
  ): PermissionPolicyRecord[] {
    const parsedScopeType = parseScopeType(scopeType);
    const parsedEntries = entries.map((entry) => ({
      permission: parseExecutionPermission(entry.permission),
      decision: parsePermissionDecision(entry.decision),
    }));
    return this.db.transaction(() => parsedEntries.map((entry) => (
      this.upsert({
        scopeType: parsedScopeType,
        scopeId,
        ...entry,
      })
    )))();
  }

  get(
    scopeType: PermissionScopeType,
    scopeId: string,
    permission: ExecutionPermission,
  ): PermissionPolicyRecord | null {
    const parsedScopeType = parseScopeType(scopeType);
    const parsedPermission = parseExecutionPermission(permission);
    const row = this.db.prepare(
      `SELECT * FROM permission_policies
       WHERE scope_type = ? AND scope_id = ? AND permission = ?`,
    ).get(parsedScopeType, scopeId, parsedPermission);
    return row ? permissionPolicyFromRow(row) : null;
  }

  getProject(
    projectId: string,
    permission: ExecutionPermission,
  ): PermissionPolicyRecord | null {
    return this.get('project', projectId, permission);
  }

  listByScope(
    scopeType: PermissionScopeType,
    scopeId: string,
  ): PermissionPolicyRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM permission_policies
       WHERE scope_type = ? AND scope_id = ?
       ORDER BY permission ASC`,
    ).all(parseScopeType(scopeType), scopeId);
    return rows.map(permissionPolicyFromRow);
  }

  listByProject(projectId: string): PermissionPolicyRecord[] {
    return this.listByScope('project', projectId);
  }

  delete(id: string): boolean {
    return this.db
      .prepare(`DELETE FROM permission_policies WHERE id = ?`)
      .run(id).changes > 0;
  }
}

export class ApprovalRequestRepo {
  private readonly db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(input: CreateApprovalRequest): ApprovalRequest {
    const prepared = this.prepareCreate(input);
    this.insert(prepared.request, prepared.serializedOperation);
    return prepared.request;
  }

  createAndAwaitRun(
    input: CreateApprovalRequest,
  ): ApprovalRequest | null {
    const prepared = this.prepareCreate(input);
    return this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT status FROM execution_runs WHERE id = ?`,
      ).get(input.executionRunId) as { status: unknown } | undefined;
      if (!row || parseExecutionStatus(row.status) !== 'running') return null;

      this.insert(prepared.request, prepared.serializedOperation);
      if (!transitionExecutionRunWithEvent(
        this.db,
        input.executionRunId,
        'running',
        'awaiting_approval',
        {},
      )) {
        throw new Error('执行运行状态已变化，无法请求授权');
      }
      return prepared.request;
    })();
  }

  resolveAndResumeRun(
    id: string,
    decision: PermissionDecision,
  ): boolean {
    return this.transitionRequestAndRun({
      id,
      requestStatus: 'resolved',
      decision: parsePermissionDecision(decision),
      expectedRunStatus: 'awaiting_approval',
      nextRunStatus: 'running',
    });
  }

  expireAndFailRun(
    id: string,
    error: string,
    completedAt: number,
  ): boolean {
    return this.transitionRequestAndRun({
      id,
      requestStatus: 'expired',
      expectedRunStatus: 'awaiting_approval',
      nextRunStatus: 'failed',
      error,
      completedAt,
    });
  }

  cancelAndCancelRun(
    id: string,
    error: string,
    completedAt: number,
  ): boolean {
    return this.transitionRequestAndRun({
      id,
      requestStatus: 'cancelled',
      expectedRunStatus: 'awaiting_approval',
      nextRunStatus: 'cancelled',
      error,
      completedAt,
    });
  }

  cancelRunAndRequests(
    executionRunId: string,
    error: string,
    completedAt: number,
  ): string[] {
    return this.db.transaction(() => {
      const runRow = this.db.prepare(
        `SELECT status FROM execution_runs WHERE id = ?`,
      ).get(executionRunId) as { status: unknown } | undefined;
      const requestRows = this.db.prepare(
        `SELECT id FROM approval_requests
         WHERE execution_run_id = ? AND status = 'pending'
         ORDER BY created_at ASC`,
      ).all(executionRunId) as Array<{ id: string }>;
      if (!runRow) return [];

      const runStatus = parseExecutionStatus(runRow.status);
      if (
        !new Set<ExecutionRunStatus>([
          'completed',
          'failed',
          'cancelled',
          'security_blocked',
        ]).has(runStatus)
        && (requestRows.length === 0 || runStatus === 'awaiting_approval')
      ) {
        if (!transitionExecutionRunWithEvent(
          this.db,
          executionRunId,
          runStatus,
          'cancelled',
          { error, completedAt },
        )) {
          throw new Error('执行运行状态已变化，无法取消授权');
        }
      }

      if (requestRows.length > 0) {
        const now = Date.now();
        const changed = this.db.prepare(
          `UPDATE approval_requests
           SET status = 'cancelled', resolved_at = ?, updated_at = ?
           WHERE execution_run_id = ? AND status = 'pending'`,
        ).run(now, now, executionRunId).changes;
        if (changed !== requestRows.length) {
          throw new Error('授权请求状态已变化，无法取消运行');
        }
      }
      return requestRows.map((row) => row.id);
    })();
  }

  closePendingForInactiveRun(
    id: string,
    nextStatus: 'expired' | 'cancelled',
  ): ApprovalRequestRunState {
    const parsedNextStatus = parseApprovalStatus(nextStatus);
    if (parsedNextStatus !== 'expired' && parsedNextStatus !== 'cancelled') {
      throw new Error('授权关闭状态无效');
    }
    return this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT
           approval_requests.status AS request_status,
           execution_runs.status AS run_status
         FROM approval_requests
         LEFT JOIN execution_runs
           ON execution_runs.id = approval_requests.execution_run_id
         WHERE approval_requests.id = ?`,
      ).get(id) as {
        request_status: unknown;
        run_status: unknown | null;
      } | undefined;
      if (!row) {
        return {
          requestStatus: null,
          runStatus: null,
          closed: false,
        };
      }

      let requestStatus = parseApprovalStatus(row.request_status);
      const runStatus = row.run_status === null
        ? null
        : parseExecutionStatus(row.run_status);
      let closed = false;
      if (requestStatus === 'pending' && runStatus !== 'awaiting_approval') {
        const now = Date.now();
        const changed = this.db.prepare(
          `UPDATE approval_requests
           SET status = ?, resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(parsedNextStatus, now, now, id).changes;
        if (changed !== 1) {
          throw new Error('授权请求状态已变化，无法关闭');
        }
        requestStatus = parsedNextStatus;
        closed = true;
      }
      return {
        requestStatus,
        runStatus,
        closed,
      };
    })();
  }

  recoverInconsistentRequests(
    restartError: string,
    inconsistentError: string,
    completedAt: number,
  ): void {
    this.db.transaction(() => {
      const pendingRows = this.db.prepare(
        `SELECT id, execution_run_id FROM approval_requests
         WHERE status = 'pending'
         ORDER BY created_at ASC`,
      ).all() as Array<{ id: string; execution_run_id: string }>;
      if (pendingRows.length > 0) {
        const now = Date.now();
        const changed = this.db.prepare(
          `UPDATE approval_requests
           SET status = 'expired', resolved_at = ?, updated_at = ?
           WHERE status = 'pending'`,
        ).run(now, now).changes;
        if (changed !== pendingRows.length) {
          throw new Error('遗留授权请求状态已变化，无法恢复');
        }

        const pendingRunIds = new Set(
          pendingRows.map((row) => row.execution_run_id),
        );
        for (const runId of pendingRunIds) {
          const runRow = this.db.prepare(
            `SELECT status FROM execution_runs WHERE id = ?`,
          ).get(runId) as { status: unknown } | undefined;
          if (!runRow) continue;
          const status = parseExecutionStatus(runRow.status);
          if (new Set<ExecutionRunStatus>([
            'completed',
            'failed',
            'cancelled',
            'security_blocked',
          ]).has(status)) {
            continue;
          }
          if (!transitionExecutionRunWithEvent(
            this.db,
            runId,
            status,
            'failed',
            { error: restartError, completedAt },
          )) {
            throw new Error('执行运行状态已变化，无法恢复授权');
          }
        }
      }

      const inconsistentRuns = this.db.prepare(
        `SELECT id FROM execution_runs
         WHERE status = 'awaiting_approval'`,
      ).all() as Array<{ id: string }>;
      for (const run of inconsistentRuns) {
        if (!transitionExecutionRunWithEvent(
          this.db,
          run.id,
          'awaiting_approval',
          'failed',
          { error: inconsistentError, completedAt },
        )) {
          throw new Error('执行运行状态已变化，无法修复授权不一致');
        }
      }
    })();
  }

  private prepareCreate(input: CreateApprovalRequest): {
    request: ApprovalRequest;
    serializedOperation: string;
  } {
    const now = Date.now();
    const {
      operation,
      serializedOperation,
    } = normalizeApprovalOperation(input.operation);
    const request: ApprovalRequest = {
      ...input,
      id: input.id ?? randomUUID(),
      permission: parseExecutionPermission(input.permission),
      operation,
      status: parseApprovalStatus(input.status ?? 'pending'),
      decision:
        input.decision === undefined
          ? undefined
          : parsePermissionDecision(input.decision),
      createdAt: now,
      updatedAt: now,
    };
    return {
      request,
      serializedOperation,
    };
  }

  private insert(
    request: ApprovalRequest,
    serializedOperation: string,
  ): void {
    this.db.prepare(
      `INSERT INTO approval_requests (
        id, execution_run_id, permission, operation, status, decision,
        expires_at, resolved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      request.id,
      request.executionRunId,
      request.permission,
      serializedOperation,
      request.status,
      request.decision ?? null,
      request.expiresAt,
      request.resolvedAt ?? null,
      request.createdAt,
      request.updatedAt,
    );
  }

  get(id: string): ApprovalRequest | null {
    const row = this.db
      .prepare(`SELECT * FROM approval_requests WHERE id = ?`)
      .get(id);
    return row ? approvalRequestFromRow(row) : null;
  }

  listPendingByRun(executionRunId: string): ApprovalRequest[] {
    const rows = this.db.prepare(
      `SELECT * FROM approval_requests
       WHERE execution_run_id = ? AND status = 'pending'
       ORDER BY created_at ASC`,
    ).all(executionRunId);
    return rows.map(approvalRequestFromRow);
  }

  listPending(): ApprovalRequest[] {
    const rows = this.db.prepare(
      `SELECT * FROM approval_requests
       WHERE status = 'pending'
       ORDER BY created_at ASC`,
    ).all();
    return rows.map(approvalRequestFromRow);
  }

  resolve(id: string, decision: PermissionDecision): boolean {
    const parsedDecision = parsePermissionDecision(decision);
    const now = Date.now();
    return this.db.prepare(
      `UPDATE approval_requests
       SET status = 'resolved', decision = ?, resolved_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(parsedDecision, now, now, id).changes === 1;
  }

  expire(id: string): boolean {
    return this.transitionPending(id, 'expired');
  }

  cancel(id: string): boolean {
    return this.transitionPending(id, 'cancelled');
  }

  private transitionRequestAndRun(input: {
    id: string;
    requestStatus: 'resolved' | 'expired' | 'cancelled';
    decision?: PermissionDecision;
    expectedRunStatus: ExecutionRunStatus;
    nextRunStatus: ExecutionRunStatus;
    error?: string;
    completedAt?: number;
  }): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT
           approval_requests.status AS request_status,
           approval_requests.execution_run_id AS execution_run_id,
           execution_runs.status AS run_status
         FROM approval_requests
         JOIN execution_runs
           ON execution_runs.id = approval_requests.execution_run_id
         WHERE approval_requests.id = ?`,
      ).get(input.id) as {
        request_status: unknown;
        execution_run_id: string;
        run_status: unknown;
      } | undefined;
      if (
        !row
        || parseApprovalStatus(row.request_status) !== 'pending'
        || parseExecutionStatus(row.run_status) !== input.expectedRunStatus
      ) {
        return false;
      }

      const now = Date.now();
      const changedRequest = this.db.prepare(
        `UPDATE approval_requests
         SET status = ?,
             decision = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(
        input.requestStatus,
        input.decision ?? null,
        now,
        now,
        input.id,
      ).changes;
      if (changedRequest !== 1) {
        throw new Error('授权请求状态已变化，无法完成迁移');
      }

      if (!transitionExecutionRunWithEvent(
        this.db,
        row.execution_run_id,
        input.expectedRunStatus,
        input.nextRunStatus,
        {
          ...(input.error === undefined ? {} : { error: input.error }),
          ...(input.completedAt === undefined
            ? {}
            : { completedAt: input.completedAt }),
        },
      )) {
        throw new Error('执行运行状态已变化，无法完成授权迁移');
      }
      return true;
    })();
  }

  private transitionPending(
    id: string,
    nextStatus: 'expired' | 'cancelled',
  ): boolean {
    const now = Date.now();
    return this.db.prepare(
      `UPDATE approval_requests
       SET status = ?, resolved_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(nextStatus, now, now, id).changes === 1;
  }
}

export class ExecutionEventRepo {
  private readonly db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  append(
    executionRunId: string,
    type: ExecutionEventType,
    payload: Record<string, unknown>,
    truncated = false,
  ): ExecutionEvent {
    const parsedType = parseEventType(type);
    const serializedPayload = stringifyJson(
      payload,
      '执行事件 payload 无法序列化',
    );
    parseJsonObject(serializedPayload, '执行事件 payload JSON 无效');

    return this.db.transaction(() => {
      const next = this.db.prepare(
        `SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
         FROM execution_events
         WHERE execution_run_id = ?`,
      ).get(executionRunId) as { sequence: number };
      const event: ExecutionEvent = {
        id: randomUUID(),
        executionRunId,
        sequence: next.sequence,
        type: parsedType,
        payload,
        truncated,
        createdAt: Date.now(),
      };
      this.db.prepare(
        `INSERT INTO execution_events (
          id, execution_run_id, sequence, type, payload, truncated, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        event.id,
        event.executionRunId,
        event.sequence,
        event.type,
        serializedPayload,
        event.truncated ? 1 : 0,
        event.createdAt,
      );
      return event;
    })();
  }

  list(
    executionRunId: string,
    afterSequence = 0,
    limit = 100,
  ): ExecutionEvent[] {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new Error('事件序号必须是非负安全整数');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error('事件分页数量必须是 1-200 的安全整数');
    }
    const rows = this.db.prepare(
      `SELECT * FROM execution_events
       WHERE execution_run_id = ? AND sequence > ?
       ORDER BY sequence ASC
       LIMIT ?`,
    ).all(executionRunId, afterSequence, limit);
    return rows.map(executionEventFromRow);
  }
}
