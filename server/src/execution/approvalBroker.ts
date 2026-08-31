import { randomUUID } from 'node:crypto';
import {
  parseExecutionPermission,
  parsePermissionDecision,
  type ExecutionPermission,
  type PermissionDecision,
} from './model.js';
import {
  ApprovalRequestRepo,
  ExecutionRunRepo,
  validateApprovalOperation,
  type ApprovalRequest,
  type ExecutionRun,
} from '../store/execution.js';
import {
  ExecutionConflictError,
  ExecutionNotFoundError,
  ExecutionValidationError,
} from './domainErrors.js';

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface ApprovalRequestInput {
  runId: string;
  permission: ExecutionPermission;
  operation: Record<string, unknown>;
  expiresAt: number;
}

export interface ApprovalResolutionInput {
  runId: string;
  decision: PermissionDecision;
}

export interface ApprovalBrokerOptions {
  approvals?: ApprovalRequestRepo;
  runs?: ExecutionRunRepo;
  now?: () => number;
  onRequested?: (approval: ApprovalRequest) => void;
  onRunUpdated?: (run: ExecutionRun) => void;
}

interface ApprovalWaiter {
  runId: string;
  permission: ExecutionPermission;
  signal: AbortSignal;
  onAbort: () => void;
  timer: ReturnType<typeof setTimeout>;
  resolve: (decision: PermissionDecision) => void;
  reject: (error: Error) => void;
}

function validateRunId(runId: unknown): string {
  if (
    typeof runId !== 'string'
    || runId.trim() === ''
    || runId === '__proto__'
    || runId === 'constructor'
    || runId === 'prototype'
  ) {
    throw new ExecutionValidationError('执行运行 ID 无效');
  }
  return runId;
}

function validateExpiresAt(expiresAt: unknown, now: number): number {
  if (
    typeof expiresAt !== 'number'
    || !Number.isSafeInteger(expiresAt)
    || expiresAt <= now
  ) {
    throw new ExecutionValidationError('授权过期时间无效');
  }
  return expiresAt;
}

function statusError(status: ApprovalRequest['status']): Error {
  switch (status) {
    case 'resolved':
      return new ExecutionConflictError('授权请求已解决');
    case 'expired':
      return new ExecutionConflictError('授权请求已过期');
    case 'cancelled':
      return new ExecutionConflictError('授权请求已取消');
    case 'pending':
      return new ExecutionConflictError('授权请求仍在等待');
  }
}

function parsePermission(value: unknown): ExecutionPermission {
  try {
    return parseExecutionPermission(value);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new ExecutionValidationError(message, { cause });
  }
}

function parseDecision(value: unknown): PermissionDecision {
  try {
    return parsePermissionDecision(value);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new ExecutionValidationError(message, { cause });
  }
}

function storeFailure(context: string, error: unknown): AggregateError {
  const message = error instanceof Error ? error.message : String(error);
  return new AggregateError([error], `${context}：${message}`);
}

export class ApprovalBroker {
  private readonly approvals: ApprovalRequestRepo;
  private readonly runs: ExecutionRunRepo;
  private readonly now: () => number;
  private readonly onRequested?: (approval: ApprovalRequest) => void;
  private readonly onRunUpdated?: (run: ExecutionRun) => void;
  private readonly waiters = new Map<string, ApprovalWaiter>();

  constructor(options: ApprovalBrokerOptions = {}) {
    this.approvals = options.approvals ?? new ApprovalRequestRepo();
    this.runs = options.runs ?? new ExecutionRunRepo();
    this.now = options.now ?? Date.now;
    this.onRequested = options.onRequested;
    this.onRunUpdated = options.onRunUpdated;
    this.recoverPendingRequests();
  }

  request(
    input: ApprovalRequestInput,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    const runId = validateRunId(input.runId);
    const permission = parsePermission(input.permission);
    let operation: Record<string, unknown>;
    try {
      operation = validateApprovalOperation(input.operation);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new ExecutionValidationError(message, { cause });
    }
    const expiresAt = validateExpiresAt(input.expiresAt, this.now());
    if (signal.aborted) {
      return Promise.reject(new Error('运行已取消'));
    }

    const run = this.runs.get(runId);
    if (!run) throw new ExecutionNotFoundError('执行运行不存在');
    if (run.status !== 'running') {
      throw new ExecutionConflictError('执行运行当前不能请求授权');
    }

    const requestId = randomUUID();
    let requestPersisted = false;
    let abortRequested = false;
    const onAbort = () => {
      abortRequested = true;
      if (requestPersisted) {
        try {
          this.cancelRun(runId);
        } catch {
          // cancelRun 已拒绝当前运行的 waiter，listener 不得泄漏异常。
        }
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      return Promise.reject(new Error('运行已取消'));
    }

    let request: ApprovalRequest | null;
    try {
      request = this.approvals.createAndAwaitRun({
        id: requestId,
        executionRunId: runId,
        permission,
        operation,
        expiresAt,
      });
      requestPersisted = request !== null;
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      throw error;
    }
    if (!request) {
      signal.removeEventListener('abort', onAbort);
      throw new ExecutionConflictError('执行运行状态已变化，无法请求授权');
    }
    this.notifyRunUpdated(runId);

    if (abortRequested || signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      try {
        this.approvals.cancelRunAndRequests(
          runId,
          '运行已取消',
          this.now(),
        );
        return Promise.reject(new Error('运行已取消'));
      } catch (error) {
        return Promise.reject(storeFailure('取消运行失败', error));
      }
    }

    let resolvePending!: (decision: PermissionDecision) => void;
    let rejectPending!: (error: Error) => void;
    const pending = new Promise<PermissionDecision>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const timer = this.createExpirationTimer(request.id, expiresAt);
    this.waiters.set(request.id, {
      runId,
      permission,
      signal,
      onAbort,
      timer,
      resolve: resolvePending,
      reject: rejectPending,
    });
    if (abortRequested || signal.aborted) {
      const error = new Error('运行已取消');
      try {
        this.cancelRun(runId);
        this.settle(request.id, { error });
      } catch {
        // cancelRun 已使用包含 Store 原因的错误拒绝 waiter。
      }
    }
    if (!abortRequested && !signal.aborted) {
      try {
        this.onRequested?.(request);
      } catch {
        // 实时通知失败不能撤销已经进入等待态的授权。
      }
    }
    return pending;
  }

  resolve(id: string, input: ApprovalResolutionInput): void {
    const runId = validateRunId(input.runId);
    const decision = parseDecision(input.decision);
    if (decision === 'ask') {
      throw new ExecutionValidationError(
        '一次性授权决定只能是 allow 或 deny',
      );
    }

    const request = this.approvals.get(id);
    if (!request) throw new ExecutionNotFoundError('授权请求不存在');
    if (request.executionRunId !== runId) {
      throw new ExecutionConflictError('授权请求不属于当前运行');
    }
    if (request.status !== 'pending') throw statusError(request.status);

    const waiter = this.waiters.get(id);
    if (!waiter) {
      this.expireRequest(request, '授权等待因服务重启失效');
      throw new ExecutionConflictError('授权等待器不存在，请重新执行');
    }
    if (waiter.runId !== runId || waiter.permission !== request.permission) {
      throw new ExecutionConflictError('授权请求权限不匹配');
    }
    if (this.now() >= request.expiresAt) {
      this.expireRequest(request, '授权请求已过期');
      throw new ExecutionConflictError('授权请求已过期');
    }

    const run = this.runs.get(runId);
    if (!run) {
      const error = new ExecutionNotFoundError('执行运行不存在');
      this.closeAfterRunDrift(id, 'expired', error);
      throw error;
    }
    if (run.status === 'cancelled') {
      const error = new ExecutionConflictError('运行已取消');
      this.closeAfterRunDrift(id, 'cancelled', error);
      throw error;
    }
    if (run.status !== 'awaiting_approval') {
      const error = new ExecutionConflictError(
        '执行运行状态已变化，授权决定不再有效',
      );
      this.closeAfterRunDrift(id, 'expired', error);
      throw error;
    }

    let resolved: boolean;
    try {
      resolved = this.approvals.resolveAndResumeRun(id, decision);
    } catch (error) {
      this.settle(id, { error: storeFailure('解决授权失败', error) });
      throw error;
    }
    if (!resolved) {
      let state;
      try {
        state = this.approvals.closePendingForInactiveRun(id, 'expired');
      } catch (error) {
        this.settle(id, { error: storeFailure('解决授权失败', error) });
        throw error;
      }
      const error = state.requestStatus !== null
        && state.requestStatus !== 'pending'
        && !state.closed
        ? statusError(state.requestStatus)
        : state.runStatus === 'cancelled'
          ? new ExecutionConflictError('运行已取消')
          : new ExecutionConflictError(
              '执行运行状态已变化，授权决定不再有效',
            );
      this.settle(id, { error });
      throw error;
    }
      this.notifyRunUpdated(runId);
    this.settle(id, { decision });
  }

  cancelRun(runId: string): void {
    const parsedRunId = validateRunId(runId);
    const error = new Error('运行已取消');
    let cancelledIds: string[];
    try {
      cancelledIds = this.approvals.cancelRunAndRequests(
        parsedRunId,
        error.message,
        this.now(),
      );
    } catch (storeError) {
      const waiterError = storeFailure('取消运行失败', storeError);
      for (const [id, waiter] of this.waiters) {
        if (waiter.runId === parsedRunId) {
          this.settle(id, { error: waiterError });
        }
      }
      throw storeError;
    }
    const cancelled = new Set(cancelledIds);
      this.notifyRunUpdated(parsedRunId);
    for (const [id, waiter] of this.waiters) {
      if (waiter.runId === parsedRunId || cancelled.has(id)) {
        this.settle(id, { error });
      }
    }
  }

  private recoverPendingRequests(): void {
    this.approvals.recoverInconsistentRequests(
      '授权等待因服务重启失效',
      '服务重启：授权状态不一致，运行已终止',
      this.now(),
    );
  }

  private createExpirationTimer(
    id: string,
    expiresAt: number,
  ): ReturnType<typeof setTimeout> {
    const delay = Math.min(
      Math.max(expiresAt - this.now(), 0),
      MAX_TIMER_DELAY_MS,
    );
    const timer = setTimeout(() => {
      try {
        const request = this.approvals.get(id);
        if (!request || request.status !== 'pending') return;
        if (this.now() < request.expiresAt) {
          const waiter = this.waiters.get(id);
          if (waiter) {
            waiter.timer = this.createExpirationTimer(id, request.expiresAt);
          }
          return;
        }
        this.expireRequest(request, '授权请求已过期');
      } catch (error) {
        this.settle(id, {
          error: storeFailure('授权请求过期处理失败', error),
        });
      }
    }, delay);
    timer.unref?.();
    return timer;
  }

  private expireRequest(request: ApprovalRequest, message: string): void {
    try {
      if (!this.approvals.expireAndFailRun(request.id, message, this.now())) {
        this.approvals.closePendingForInactiveRun(request.id, 'expired');
      }
    } catch (error) {
      this.settle(request.id, {
        error: storeFailure('授权请求过期处理失败', error),
      });
      throw error;
    }
    const error = new Error(message);
    this.notifyRunUpdated(request.executionRunId);
    this.settle(request.id, { error });
  }

  private closeAfterRunDrift(
    id: string,
    status: 'expired' | 'cancelled',
    error: Error,
  ): void {
    try {
      this.approvals.closePendingForInactiveRun(id, status);
    } catch (storeError) {
      this.settle(id, {
        error: storeFailure('关闭失效授权失败', storeError),
      });
      throw storeError;
    }
    this.settle(id, { error });
  }

  private settle(
    id: string,
    outcome:
      | { decision: PermissionDecision; error?: never }
      | { decision?: never; error: Error },
  ): void {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    if (outcome.error) {
      waiter.reject(outcome.error);
    } else {
      waiter.resolve(outcome.decision);
    }
  }

  private notifyRunUpdated(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    try {
      this.onRunUpdated?.(run);
    } catch {
      // 实时通知失败不能回滚已经持久化的授权状态。
    }
  }
}
