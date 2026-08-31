import type {
  ApprovalRequest,
  ExecutionEvent,
  ExecutionRunRealtime,
} from '../../api/client';

const CANCELLABLE_STATUSES = new Set([
  'created',
  'preparing',
  'running',
  'awaiting_approval',
  'verifying',
]);
const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'security_blocked',
]);
const DEFAULT_TEXT_LIMIT = 12_000;
const RUN_STATUS_PROGRESS = new Map<ExecutionRunRealtime['status'], number>([
  ['created', 0],
  ['preparing', 1],
  ['running', 2],
  ['awaiting_approval', 3],
  ['verifying', 4],
  ['committing', 5],
  ['completed', 6],
  ['failed', 6],
  ['cancelled', 6],
  ['security_blocked', 6],
]);
const REVIEW_STATUS_PROGRESS = new Map<
  ExecutionRunRealtime['reviewStatus'],
  number
>([
  ['pending', 0],
  ['rework', 1],
  ['accepted', 2],
  ['discarded', 2],
]);
const CLEANUP_STATUS_PROGRESS = new Map<
  ExecutionRunRealtime['cleanupStatus'],
  number
>([
  ['pending', 0],
  ['running', 1],
  ['failed', 2],
  ['completed', 3],
]);
const APPROVAL_STATUS_PROGRESS = new Map<ApprovalRequest['status'], number>([
  ['pending', 0],
  ['resolved', 1],
  ['expired', 1],
  ['cancelled', 1],
]);

export interface ExecutionActionGate {
  canAccept: boolean;
  canRework: boolean;
  canCancel: boolean;
  canDiscard: boolean;
}

export interface ParallelIntegrationConflict {
  joinNodeId: string;
  error: string;
  sourceHandle: string;
  managedBranch: string;
  worktreePath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownValue(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor
    && Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ? descriptor.value
    : undefined;
}

function ownString(value: unknown, key: string): string | null {
  const raw = ownValue(value, key);
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
}

export function extractParallelIntegrationConflict(
  metadata: unknown,
): ParallelIntegrationConflict | null {
  const runtime = ownValue(metadata, 'workflowRuntime');
  const parallelGroups = ownValue(runtime, 'parallelGroups');
  if (!isRecord(parallelGroups)) return null;
  for (const [joinNodeId, group] of Object.entries(parallelGroups)) {
    if (
      joinNodeId === '__proto__'
      || joinNodeId === 'constructor'
      || joinNodeId === 'prototype'
    ) {
      continue;
    }
    const conflict = ownValue(group, 'integrationConflict');
    const error = ownString(conflict, 'error');
    const sourceHandle = ownString(conflict, 'sourceHandle');
    const managedBranch = ownString(conflict, 'managedBranch');
    const worktreePath = ownString(conflict, 'worktreePath');
    if (error && sourceHandle && managedBranch && worktreePath) {
      return {
        joinNodeId,
        error,
        sourceHandle,
        managedBranch,
        worktreePath,
      };
    }
  }
  return null;
}

export function executionActionGate(value: unknown): ExecutionActionGate {
  if (!isRecord(value)) {
    return {
      canAccept: false,
      canRework: false,
      canCancel: false,
      canDiscard: false,
    };
  }
  const status = typeof value.status === 'string' ? value.status : '';
  const reviewStatus = typeof value.reviewStatus === 'string'
    ? value.reviewStatus
    : '';
  const terminal = TERMINAL_STATUSES.has(status);
  const pendingReview = reviewStatus === 'pending';
  const cleanupStatus = typeof value.cleanupStatus === 'string'
    ? value.cleanupStatus
    : '';
  const retryableCleanup = cleanupStatus === 'pending'
    || cleanupStatus === 'failed';
  return {
    canAccept: terminal && pendingReview,
    canRework: terminal && pendingReview,
    canCancel: CANCELLABLE_STATUSES.has(status),
    canDiscard: terminal
      && reviewStatus !== 'accepted'
      && retryableCleanup
      && (
        reviewStatus === 'pending'
        || reviewStatus === 'rework'
        || reviewStatus === 'discarded'
      ),
  };
}

export function upsertProjectExecution(
  current: readonly ExecutionRunRealtime[],
  incoming: ExecutionRunRealtime,
  projectId: string,
): ExecutionRunRealtime[] {
  if (incoming.projectId !== projectId) return current as ExecutionRunRealtime[];
  const existing = current.find(run => run.id === incoming.id);
  const next = current.filter(run => run.id !== incoming.id);
  next.push(mergeExecutionRun(existing, incoming));
  return next.sort((left, right) => (
    right.createdAt - left.createdAt || right.updatedAt - left.updatedAt
  ));
}

function higherProgress<T extends string>(
  existing: T,
  incoming: T,
  progress: ReadonlyMap<T, number>,
): T {
  const existingProgress = progress.get(existing) ?? -1;
  const incomingProgress = progress.get(incoming) ?? -1;
  return existingProgress > incomingProgress ? existing : incoming;
}

export function mergeExecutionRun<T extends ExecutionRunRealtime>(
  existing: T | undefined,
  incoming: T,
): T {
  if (!existing || incoming.updatedAt > existing.updatedAt) return incoming;
  if (incoming.updatedAt < existing.updatedAt) return existing;
  return {
    ...existing,
    ...incoming,
    status: higherProgress(
      existing.status,
      incoming.status,
      RUN_STATUS_PROGRESS,
    ),
    reviewStatus: higherProgress(
      existing.reviewStatus,
      incoming.reviewStatus,
      REVIEW_STATUS_PROGRESS,
    ),
    cleanupStatus: higherProgress(
      existing.cleanupStatus,
      incoming.cleanupStatus,
      CLEANUP_STATUS_PROGRESS,
    ),
  };
}

export function mergeExecutionRunList<T extends ExecutionRunRealtime>(
  current: readonly T[],
  incoming: readonly T[],
  projectId: string,
): T[] {
  const byId = new Map(
    current
      .filter(run => run.projectId === projectId)
      .map(run => [run.id, run] as const),
  );
  for (const run of incoming) {
    if (run.projectId !== projectId) continue;
    byId.set(run.id, mergeExecutionRun(byId.get(run.id), run));
  }
  return [...byId.values()].sort((left, right) => (
    right.createdAt - left.createdAt || right.updatedAt - left.updatedAt
  ));
}

export function mergeApproval<T extends ApprovalRequest>(
  existing: T | undefined,
  incoming: T,
): T {
  if (!existing || incoming.updatedAt > existing.updatedAt) return incoming;
  if (incoming.updatedAt < existing.updatedAt) return existing;
  if (
    (APPROVAL_STATUS_PROGRESS.get(existing.status) ?? -1)
    <= (APPROVAL_STATUS_PROGRESS.get(incoming.status) ?? -1)
  ) {
    return incoming;
  }
  return {
    ...incoming,
    status: existing.status,
    ...(existing.decision === undefined
      ? {}
      : { decision: existing.decision }),
    ...(existing.resolvedAt === undefined
      ? {}
      : { resolvedAt: existing.resolvedAt }),
  };
}

export function mergeApprovalList<T extends ApprovalRequest>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const byId = new Map(current.map(item => [item.id, item] as const));
  for (const approval of incoming) {
    byId.set(
      approval.id,
      mergeApproval(byId.get(approval.id), approval),
    );
  }
  return [...byId.values()].sort((left, right) => (
    right.createdAt - left.createdAt || right.updatedAt - left.updatedAt
  ));
}

export function mergeApprovalsForRun<T extends ApprovalRequest>(
  current: readonly T[],
  incoming: readonly T[],
  selectedRunId: string,
): T[] {
  return mergeApprovalList(
    current.filter(item => item.executionRunId === selectedRunId),
    incoming.filter(item => item.executionRunId === selectedRunId),
  );
}

export interface ApprovalPromptState<T extends ApprovalRequest> {
  projectId: string;
  activeApproval: T | null;
  handledApprovalIds: ReadonlySet<string>;
}

export function createApprovalPromptState<T extends ApprovalRequest>(
  projectId: string,
): ApprovalPromptState<T> {
  return {
    projectId,
    activeApproval: null,
    handledApprovalIds: new Set(),
  };
}

export function resetApprovalPromptForProject<T extends ApprovalRequest>(
  state: ApprovalPromptState<T>,
  projectId: string,
): ApprovalPromptState<T> {
  return state.projectId === projectId
    ? state
    : createApprovalPromptState<T>(projectId);
}

export function dismissApprovalPrompt<T extends ApprovalRequest>(
  state: ApprovalPromptState<T>,
): ApprovalPromptState<T> {
  if (!state.activeApproval) return state;
  const handledApprovalIds = new Set(state.handledApprovalIds);
  handledApprovalIds.add(state.activeApproval.id);
  return {
    ...state,
    activeApproval: null,
    handledApprovalIds,
  };
}

export function receiveApprovalPrompt<T extends ApprovalRequest>(
  state: ApprovalPromptState<T>,
  incoming: T,
  selectedRunId: string,
  now: number,
): ApprovalPromptState<T> {
  if (incoming.executionRunId !== selectedRunId) return state;
  const activeApproval = state.activeApproval?.id === incoming.id
    ? mergeApproval(state.activeApproval, incoming)
    : incoming;
  if (!approvalActionState(activeApproval, now).canResolve) {
    const handledApprovalIds = new Set(state.handledApprovalIds);
    handledApprovalIds.add(incoming.id);
    return {
      ...state,
      activeApproval: state.activeApproval?.id === incoming.id
        ? null
        : state.activeApproval,
      handledApprovalIds,
    };
  }
  if (state.handledApprovalIds.has(incoming.id)) return state;
  return {
    ...state,
    activeApproval,
  };
}

export function reconcileApprovalPrompt<T extends ApprovalRequest>(
  state: ApprovalPromptState<T>,
  approvals: readonly T[],
  selectedRunId: string,
  now: number,
): ApprovalPromptState<T> {
  if (!state.activeApproval) return state;
  if (state.activeApproval.executionRunId !== selectedRunId) {
    return { ...state, activeApproval: null };
  }
  const incoming = approvals.find(item => (
    item.executionRunId === selectedRunId
    && item.id === state.activeApproval?.id
  ));
  return incoming
    ? receiveApprovalPrompt(state, incoming, selectedRunId, now)
    : state;
}

export function appendExecutionEvent(
  current: readonly ExecutionEvent[],
  incoming: ExecutionEvent,
  eventProjectId: string,
  selectedRunId: string,
  activeProjectId: string,
): ExecutionEvent[] {
  if (
    eventProjectId !== activeProjectId
    || incoming.executionRunId !== selectedRunId
  ) {
    return current as ExecutionEvent[];
  }
  const next = current.filter(event => event.sequence !== incoming.sequence);
  next.push(incoming);
  return next.sort((left, right) => left.sequence - right.sequence);
}

export function nextExecutionSequence(events: readonly ExecutionEvent[]): number {
  return events.reduce(
    (maximum, event) => (
      Number.isSafeInteger(event.sequence) && event.sequence > maximum
        ? event.sequence
        : maximum
    ),
    0,
  );
}

export interface ExecutionEventPageState {
  events: ExecutionEvent[];
  cursor: number;
  hasMore: boolean;
}

export function mergeExecutionEventPage(
  current: readonly ExecutionEvent[],
  httpEvents: readonly ExecutionEvent[],
  afterSequence: number,
  pageSize: number,
): ExecutionEventPageState {
  const bySequence = new Map<number, ExecutionEvent>();
  for (const event of current) bySequence.set(event.sequence, event);
  for (const event of httpEvents) bySequence.set(event.sequence, event);
  const httpMaximum = httpEvents.reduce(
    (maximum, event) => Math.max(maximum, event.sequence),
    afterSequence,
  );
  return {
    events: [...bySequence.values()].sort(
      (left, right) => left.sequence - right.sequence,
    ),
    cursor: httpMaximum,
    hasMore: httpEvents.length === pageSize,
  };
}

export interface ExecutionRequestContext {
  projectGeneration: number;
  selectedRunGeneration: number;
  projectId: string;
  runId: string;
}

export function captureExecutionContext(
  projectGeneration: number,
  selectedRunGeneration: number,
  projectId: string,
  runId: string,
): ExecutionRequestContext {
  return {
    projectGeneration,
    selectedRunGeneration,
    projectId,
    runId,
  };
}

export function isExecutionContextCurrent(
  context: ExecutionRequestContext,
  projectGeneration: number,
  selectedRunGeneration: number,
  projectId: string,
  runId: string | null,
): boolean {
  return context.projectGeneration === projectGeneration
    && context.selectedRunGeneration === selectedRunGeneration
    && context.projectId === projectId
    && context.runId === runId;
}

export interface ExecutionReviewGenerationState {
  projectGeneration: number;
  selectedRunGeneration: number;
}

export interface ProjectRequestContext {
  projectGeneration: number;
  projectId: string;
}

export function createExecutionReviewGenerationState(): ExecutionReviewGenerationState {
  return {
    projectGeneration: 0,
    selectedRunGeneration: 0,
  };
}

export function advanceProjectGeneration(
  state: ExecutionReviewGenerationState,
): ExecutionReviewGenerationState {
  return {
    ...state,
    projectGeneration: state.projectGeneration + 1,
  };
}

export function advanceSelectedRunGeneration(
  state: ExecutionReviewGenerationState,
): ExecutionReviewGenerationState {
  return {
    ...state,
    selectedRunGeneration: state.selectedRunGeneration + 1,
  };
}

export function captureProjectRequestContext(
  state: ExecutionReviewGenerationState,
  projectId: string,
): ProjectRequestContext {
  return {
    projectGeneration: state.projectGeneration,
    projectId,
  };
}

export function isProjectRequestContextCurrent(
  context: ProjectRequestContext,
  state: ExecutionReviewGenerationState,
  projectId: string,
): boolean {
  return context.projectGeneration === state.projectGeneration
    && context.projectId === projectId;
}

export interface ExecutionConnectionRefresh {
  shouldReloadRuns: boolean;
  detailRunId: string | null;
  eventAfterSequence: number | null;
}

export function executionConnectionRefresh(
  previousGeneration: unknown,
  nextGeneration: unknown,
  selectedRunId: string | null,
  eventCursor: number,
): ExecutionConnectionRefresh {
  if (
    !Number.isSafeInteger(previousGeneration)
    || !Number.isSafeInteger(nextGeneration)
    || (previousGeneration as number) < 0
    || (nextGeneration as number) < 0
    || previousGeneration === nextGeneration
  ) {
    return {
      shouldReloadRuns: false,
      detailRunId: null,
      eventAfterSequence: null,
    };
  }
  return {
    shouldReloadRuns: true,
    detailRunId: selectedRunId,
    eventAfterSequence: selectedRunId ? Math.max(0, eventCursor) : null,
  };
}

export function approvalActionState(
  value: unknown,
  now: number,
): { canResolve: boolean; message: string | null } {
  if (!isRecord(value)) {
    return { canResolve: false, message: '授权请求已失效' };
  }
  if (value.status === 'expired') {
    return { canResolve: false, message: '授权请求已过期' };
  }
  if (value.status === 'resolved') {
    return { canResolve: false, message: '授权请求已处理' };
  }
  if (value.status === 'cancelled') {
    return { canResolve: false, message: '授权请求已取消' };
  }
  if (
    value.status !== 'pending'
    || typeof value.expiresAt !== 'number'
    || !Number.isFinite(value.expiresAt)
  ) {
    return { canResolve: false, message: '授权请求已失效' };
  }
  if (value.expiresAt <= now) {
    return { canResolve: false, message: '授权请求已过期' };
  }
  return { canResolve: true, message: null };
}

export function boundedPayloadText(
  value: unknown,
  maxChars = DEFAULT_TEXT_LIMIT,
): string {
  const safeLimit = Number.isSafeInteger(maxChars) && maxChars > 0
    ? maxChars
    : DEFAULT_TEXT_LIMIT;
  let text: string;
  try {
    text = typeof value === 'string'
      ? value
      : JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = '[内容无法安全显示]';
  }
  if (text.length <= safeLimit) return text;
  return `${text.slice(0, safeLimit)}\n\n[内容已截断，仅显示前 ${safeLimit} 个字符]`;
}
