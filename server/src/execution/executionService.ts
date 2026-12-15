import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import type { AgentConfig, Task } from '../types/company.js';
import {
  ExecutionRunRepo,
  RepositoryBindingRepo,
  type ExecutionRun,
  type ExecutionReviewStatus,
} from '../store/execution.js';
import type { ApprovalBroker } from './approvalBroker.js';
import type { ArtifactStore, WriteJsonArtifactInput } from './artifactStore.js';
import type { ExecutionRecorder } from './executionRecorder.js';
import type {
  GitBaseline,
  GitGuard,
  GitGuardCommitInput,
  GitGuardContext,
  VerificationCommand,
} from './gitGuard.js';
import type {
  HarnessExecutor,
  HarnessExecutionResult,
} from './harnessExecutor.js';
import type {
  ExecutionPermission,
  ExecutionRunStatus,
  PermissionDecision,
} from './model.js';
import type { PermissionPolicy } from './permissionPolicy.js';
import type { RepositoryManager } from './repositoryManager.js';
import {
  ExecutionConflictError,
  ExecutionInternalError,
  ExecutionNotFoundError,
  ExecutionValidationError,
} from './domainErrors.js';

const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const ACTIVE_STATUSES = new Set<ExecutionRunStatus>([
  'created',
  'preparing',
  'running',
  'awaiting_approval',
  'verifying',
  'committing',
]);
const CANCELLABLE_STATUSES = new Set<ExecutionRunStatus>([
  'created',
  'preparing',
  'running',
  'awaiting_approval',
  'verifying',
]);
const TERMINAL_STATUSES = new Set<ExecutionRunStatus>([
  'completed',
  'failed',
  'cancelled',
  'security_blocked',
]);
const LAUNCH_PERMISSIONS = [
  'workspace.read',
  'workspace.write',
  'command.general',
  'network.harness',
] as const satisfies readonly ExecutionPermission[];
const APPROVAL_REQUEST_TTL_MS = 5 * 60_000;

type RunStore = Pick<
  ExecutionRunRepo,
  | 'create'
  | 'get'
  | 'getByIdempotencyKey'
  | 'listByBinding'
  | 'transitionWithMetadata'
  | 'transitionReview'
>;
type BindingStore = Pick<
  RepositoryBindingRepo,
  'getByProject' | 'list'
>;
type RepositoryManagerPort = Pick<
  RepositoryManager,
  'worktreeRoot' | 'createWorktree' | 'discardWorktree'
>;
type PermissionPolicyPort = Pick<PermissionPolicy, 'snapshot'>;
type ApprovalBrokerPort = Pick<ApprovalBroker, 'request' | 'cancelRun'>;
type RecorderPort = Pick<ExecutionRecorder, 'append' | 'list'>;
type ArtifactWriter = Pick<ArtifactStore, 'writeJson'>;
type GitGuardPort = Pick<
  GitGuard,
  'captureBaseline' | 'commitVerifiedChanges'
>;

export interface StartExecutionInput {
  projectId: string;
  workflowNodeId?: string;
  task: Task;
  agent: AgentConfig;
  executorId: string;
  idempotencyKey: string;
  baseCommit: string;
  prompt: string;
  verificationCommands: VerificationCommand[];
}

export interface ExecutorFactoryInput {
  executorId: string;
  worktreePath: string;
}

export interface ExecutionServiceOptions {
  runs?: RunStore;
  bindings?: BindingStore;
  repositoryManager: RepositoryManagerPort;
  permissionPolicy: PermissionPolicyPort;
  approvalBroker: ApprovalBrokerPort;
  recorder: RecorderPort;
  artifacts: ArtifactWriter;
  gitGuard: GitGuardPort;
  createExecutor(input: ExecutorFactoryInput): HarnessExecutor;
  createRunId?: () => string;
  now?: () => number;
  onRunUpdated?: (run: ExecutionRun) => void;
}

export type ExecutionReviewDecision = 'accept' | 'rework';

interface ActiveExecution {
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
}

export class ExecutionAlreadyRunningError extends ExecutionConflictError {
  readonly code = 'execution_already_running';
  readonly existingRunId: string;
  readonly status: ExecutionRunStatus;

  constructor(existing: Pick<ExecutionRun, 'id' | 'status'>, options?: ErrorOptions) {
    super(
      `运行已存在（运行进行中）：${existing.id}，状态 ${existing.status}`,
      options,
    );
    this.name = 'ExecutionAlreadyRunningError';
    this.existingRunId = existing.id;
    this.status = existing.status;
  }
}

class PermissionDeniedError extends Error {}

class SecurityBlockedError extends Error {
  readonly code = 'security_blocked';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertManagedId(name: string, value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new ExecutionValidationError(`${name} 不合法`);
  }
  return value;
}

function assertIdempotencyKey(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim() === ''
    || value.length > 512
    || value.includes('\0')
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new ExecutionValidationError('幂等键不合法');
  }
  return value;
}

function assertStartInput(input: StartExecutionInput): StartExecutionInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ExecutionValidationError('执行输入不合法');
  }
  const projectId = assertManagedId('项目 ID', input.projectId);
  const executorId = assertManagedId('Executor ID', input.executorId);
  assertIdempotencyKey(input.idempotencyKey);
  if (!COMMIT_SHA_RE.test(input.baseCommit)) {
    throw new ExecutionValidationError('基准 commit 不合法');
  }
  if (typeof input.prompt !== 'string') {
    throw new ExecutionValidationError('执行 prompt 不合法');
  }
  if (!Array.isArray(input.verificationCommands)) {
    throw new ExecutionValidationError('验证命令必须是数组');
  }
  if (typeof input.task !== 'object' || input.task === null) {
    throw new ExecutionValidationError('Task 不合法');
  }
  assertManagedId('Task ID', input.task.id);
  if (input.task.projectId !== projectId) {
    throw new ExecutionValidationError('Task 与项目不匹配');
  }
  if (typeof input.agent !== 'object' || input.agent === null) {
    throw new ExecutionValidationError('Agent 配置不合法');
  }
  assertManagedId('Agent ID', input.agent.id);
  if (
    input.workflowNodeId !== undefined
    && assertManagedId('流程节点 ID', input.workflowNodeId)
      !== input.task.workflowNodeId
  ) {
    throw new ExecutionValidationError('Task 与流程节点不匹配');
  }
  void executorId;
  return input;
}

function isSecurityError(error: unknown): boolean {
  if (error instanceof SecurityBlockedError) return true;
  if (typeof error !== 'object' || error === null) return false;
  return Reflect.get(error, 'code') === 'security_blocked';
}

function isPermissionError(error: unknown): error is PermissionDeniedError {
  return error instanceof PermissionDeniedError;
}

function harnessFailure(result: HarnessExecutionResult): Error {
  const detail = result.stderr.trim()
    || result.stdout.trim()
    || (result.signal ? `signal ${result.signal}` : `exit ${result.exitCode}`);
  return new Error(`Harness 执行失败: ${detail}`);
}

export class ExecutionService {
  private readonly runs: RunStore;
  private readonly bindings: BindingStore;
  private readonly repositoryManager: RepositoryManagerPort;
  private readonly permissionPolicy: PermissionPolicyPort;
  private readonly approvalBroker: ApprovalBrokerPort;
  private readonly recorder: RecorderPort;
  private readonly artifacts: ArtifactWriter;
  private readonly gitGuard: GitGuardPort;
  private readonly createExecutor: ExecutionServiceOptions['createExecutor'];
  private readonly createRunId: () => string;
  private readonly now: () => number;
  private readonly onRunUpdated?: (run: ExecutionRun) => void;
  private readonly active = new Map<string, ActiveExecution>();
  private readonly inFlightByIdempotency = new Map<string, Promise<ExecutionRun>>();

  constructor(options: ExecutionServiceOptions) {
    if (!options || typeof options !== 'object') {
      throw new Error('ExecutionService 配置不合法');
    }
    if (
      !options.repositoryManager
      || typeof options.repositoryManager.createWorktree !== 'function'
      || typeof options.repositoryManager.discardWorktree !== 'function'
      || typeof options.repositoryManager.worktreeRoot !== 'string'
      || !isAbsolute(options.repositoryManager.worktreeRoot)
    ) {
      throw new Error('RepositoryManager 不合法');
    }
    if (!options.permissionPolicy || typeof options.permissionPolicy.snapshot !== 'function') {
      throw new Error('PermissionPolicy 不合法');
    }
    if (
      !options.approvalBroker
      || typeof options.approvalBroker.request !== 'function'
      || typeof options.approvalBroker.cancelRun !== 'function'
    ) {
      throw new Error('ApprovalBroker 不合法');
    }
    if (
      !options.recorder
      || typeof options.recorder.append !== 'function'
      || typeof options.recorder.list !== 'function'
    ) {
      throw new Error('ExecutionRecorder 不合法');
    }
    if (!options.artifacts || typeof options.artifacts.writeJson !== 'function') {
      throw new Error('ArtifactStore 不合法');
    }
    if (
      !options.gitGuard
      || typeof options.gitGuard.captureBaseline !== 'function'
      || typeof options.gitGuard.commitVerifiedChanges !== 'function'
    ) {
      throw new Error('GitGuard 不合法');
    }
    if (typeof options.createExecutor !== 'function') {
      throw new Error('HarnessExecutor factory 不合法');
    }
    if (
      options.createRunId !== undefined
      && typeof options.createRunId !== 'function'
    ) {
      throw new Error('运行 ID factory 不合法');
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new Error('时钟不合法');
    }
    if (
      options.onRunUpdated !== undefined
      && typeof options.onRunUpdated !== 'function'
    ) {
      throw new Error('运行更新回调不合法');
    }
    this.runs = options.runs ?? new ExecutionRunRepo();
    this.bindings = options.bindings ?? new RepositoryBindingRepo();
    this.repositoryManager = options.repositoryManager;
    this.permissionPolicy = options.permissionPolicy;
    this.approvalBroker = options.approvalBroker;
    this.recorder = options.recorder;
    this.artifacts = options.artifacts;
    this.gitGuard = options.gitGuard;
    this.createExecutor = options.createExecutor;
    this.createRunId = options.createRunId ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.onRunUpdated = options.onRunUpdated;
  }

  getByIdempotencyKey(idempotencyKey: string): ExecutionRun | null {
    return this.runs.getByIdempotencyKey(assertIdempotencyKey(idempotencyKey));
  }

  start(input: StartExecutionInput): Promise<ExecutionRun> {
    let safeInput: StartExecutionInput;
    let idempotencyKey: string;
    try {
      safeInput = assertStartInput(input);
      idempotencyKey = assertIdempotencyKey(safeInput.idempotencyKey);
    } catch (error) {
      return Promise.reject(error);
    }

    const inFlight = this.inFlightByIdempotency.get(idempotencyKey);
    if (inFlight) return inFlight;

    const pending = this.startNew(safeInput, idempotencyKey);
    this.inFlightByIdempotency.set(idempotencyKey, pending);
    const clear = () => {
      if (this.inFlightByIdempotency.get(idempotencyKey) === pending) {
        this.inFlightByIdempotency.delete(idempotencyKey);
      }
    };
    void pending.finally(clear).catch(() => undefined);
    return pending;
  }

  private async startNew(
    safeInput: StartExecutionInput,
    idempotencyKey: string,
  ): Promise<ExecutionRun> {
    const existing = this.runs.getByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (TERMINAL_STATUSES.has(existing.status)) return existing;
      throw new ExecutionAlreadyRunningError(existing);
    }
    const binding = this.bindings.getByProject(safeInput.projectId);
    if (!binding) {
      throw new ExecutionNotFoundError('项目未绑定 Git 仓库');
    }

    const runId = assertManagedId('运行 ID', this.createRunId());
    const worktreePath = resolve(
      this.repositoryManager.worktreeRoot,
      safeInput.projectId,
      runId,
    );
    const managedBranch = `agent/${safeInput.projectId}/${runId}`;
    const permissionSnapshot = this.permissionPolicy.snapshot({
      runId,
      executorId: safeInput.executorId,
      agentId: safeInput.agent.id,
      workflowNodeId: safeInput.workflowNodeId,
      projectId: safeInput.projectId,
    });
    try {
        const created = this.runs.create({
        id: runId,
        projectId: safeInput.projectId,
        workflowNodeId: safeInput.workflowNodeId,
        agentId: safeInput.agent.id,
        executorId: safeInput.executorId,
        repositoryBindingId: binding.id,
        idempotencyKey,
        baseCommit: safeInput.baseCommit,
        managedBranch,
        worktreePath,
        status: 'created',
        permissionSnapshot,
        reviewStatus: 'pending',
      });
        this.notifyRunUpdated(created);
    } catch (error) {
      const conflicting = this.runs.getByIdempotencyKey(idempotencyKey);
      if (conflicting) {
        if (TERMINAL_STATUSES.has(conflicting.status)) {
          return conflicting;
        }
        throw new ExecutionAlreadyRunningError(conflicting, { cause: error });
      }
      throw error;
    }

    let resolveDone!: () => void;
    const active: ActiveExecution = {
      controller: new AbortController(),
      done: new Promise<void>((resolveDonePromise) => {
        resolveDone = resolveDonePromise;
      }),
      resolveDone: () => resolveDone(),
    };
    this.active.set(runId, active);

    try {
      this.transition(runId, 'created', 'preparing');
      const worktree = await this.repositoryManager.createWorktree(
        binding,
        runId,
        safeInput.baseCommit,
      );
      this.throwIfCancelled(runId, active.controller.signal);
      if (
        resolve(worktree.worktreePath) !== worktreePath
        || worktree.managedBranch !== managedBranch
        || worktree.baseCommit !== safeInput.baseCommit
      ) {
        throw new SecurityBlockedError('RepositoryManager 返回了非预期 worktree');
      }

      this.transition(runId, 'preparing', 'running', {
        startedAt: this.now(),
      });
      const effectivePermissions = { ...permissionSnapshot };
      await this.authorizePermissions(
        runId,
        safeInput.executorId,
        ['git.inspect'],
        effectivePermissions,
        active.controller.signal,
      );
      const gitContext: GitGuardContext = {
        projectId: safeInput.projectId,
        runId,
        sourceRoot: binding.repositoryRoot,
        worktreePath,
        baseCommit: safeInput.baseCommit,
      };
      const baseline = await this.gitGuard.captureBaseline(gitContext);
      this.throwIfCancelled(runId, active.controller.signal);

      await this.authorizePermissions(
        runId,
        safeInput.executorId,
        LAUNCH_PERMISSIONS,
        effectivePermissions,
        active.controller.signal,
      );
      const executor = this.createExecutor({
        executorId: safeInput.executorId,
        worktreePath,
      });
      if (!executor || executor.id !== safeInput.executorId) {
        throw new Error('HarnessExecutor 与请求不匹配');
      }
      const result = await executor.execute({
        runId,
        projectId: safeInput.projectId,
        taskId: safeInput.task.id,
        taskTitle: safeInput.task.title,
        worktreePath,
        prompt: safeInput.prompt,
        agent: safeInput.agent,
        permissionSnapshot: effectivePermissions,
        verificationCommands: safeInput.verificationCommands,
        signal: active.controller.signal,
      });
      this.throwIfCancelled(runId, active.controller.signal);
      if (result.exitCode !== 0 || result.signal !== null) {
        throw harnessFailure(result);
      }

      await this.authorizePermissions(
        runId,
        safeInput.executorId,
        [
          ...(safeInput.verificationCommands.length > 0
            ? ['command.verify' as const]
            : []),
          'git.commitManagedBranch',
        ],
        effectivePermissions,
        active.controller.signal,
      );
      this.transition(runId, 'running', 'verifying');
      this.throwIfCancelled(runId, active.controller.signal);
      await this.commitAndPublish(
        safeInput,
        gitContext,
        baseline,
        effectivePermissions,
        active.controller.signal,
      );
      this.transition(runId, 'committing', 'completed', {
        completedAt: this.now(),
      });
        return this.requireRun(runId);
    } catch (error) {
      const current = this.runs.get(runId);
      if (current?.status === 'cancelled') return current;
      let failed: ExecutionRun;
      try {
        failed = this.failRun(
          runId,
          isSecurityError(error) ? 'security_blocked' : 'failed',
          error,
        );
      } catch (failureError) {
        throw new AggregateError(
          [error, failureError],
          `执行失败且失败收口失败：${errorMessage(error)}；${errorMessage(failureError)}`,
        );
      }
      if (isPermissionError(error)) throw error;
      return failed;
    } finally {
      active.resolveDone();
      if (this.active.get(runId) === active) {
        this.active.delete(runId);
      }
    }
  }

  async cancel(runIdInput: string): Promise<ExecutionRun> {
    const runId = assertManagedId('运行 ID', runIdInput);
    const before = this.requireRun(runId);
    if (!CANCELLABLE_STATUSES.has(before.status)) {
      throw new ExecutionConflictError('运行当前状态不能取消');
    }

    const active = this.active.get(runId);
    active?.controller.abort();
    this.approvalBroker.cancelRun(runId);
    let cancelled = this.requireRun(runId);
    if (cancelled.status !== 'cancelled') {
      try {
        cancelled = this.transition(runId, before.status, 'cancelled', {
          error: '运行已取消',
          completedAt: this.now(),
        });
      } catch (error) {
        cancelled = this.requireRun(runId);
        if (cancelled.status !== 'cancelled') {
          if (cancelled.status === before.status) {
            throw new ExecutionInternalError(
              `取消运行写入失败：${errorMessage(error)}`,
              { cause: error },
            );
          }
          throw new ExecutionConflictError('执行运行状态已变化，无法取消');
        }
      }
      } else {
        this.notifyRunUpdated(cancelled);
    }
    await active?.done;
    return this.requireRun(runId);
  }

  async discard(runIdInput: string): Promise<ExecutionRun> {
    const runId = assertManagedId('运行 ID', runIdInput);
    let run = this.requireRun(runId);
    if (!TERMINAL_STATUSES.has(run.status)) {
      throw new ExecutionConflictError('只有终态运行才能废弃');
    }
    if (run.reviewStatus === 'accepted') {
      throw new ExecutionConflictError('已接受的运行不能废弃');
    }
    if (
      run.cleanupStatus === 'running'
      || run.cleanupStatus === 'completed'
    ) {
      throw new ExecutionConflictError('当前清理状态不能再次废弃');
    }
    if (
      run.reviewStatus === 'pending'
      || run.reviewStatus === 'rework'
    ) {
      if (!this.runs.transitionReview(
        runId,
        run.reviewStatus,
        'discarded',
      )) {
        throw new ExecutionConflictError('运行审查状态已变化，无法废弃');
      }
      run = this.requireRun(runId);
        this.notifyRunUpdated(run);
    } else if (run.reviewStatus !== 'discarded') {
      throw new ExecutionConflictError('运行审查状态不能废弃');
    }
    await this.repositoryManager.discardWorktree(runId);
    return this.requireRun(runId);
  }

  async review(
    runIdInput: string,
    decision: ExecutionReviewDecision,
  ): Promise<ExecutionRun> {
    const runId = assertManagedId('运行 ID', runIdInput);
    const run = this.requireRun(runId);
    if (!TERMINAL_STATUSES.has(run.status)) {
      throw new ExecutionConflictError('只有终态运行才能审查');
    }
    const nextStatus: ExecutionReviewStatus = decision === 'accept'
      ? 'accepted'
      : decision === 'rework'
        ? 'rework'
        : (() => {
            throw new ExecutionValidationError('未知审查决定');
          })();
    if (!this.runs.transitionReview(runId, 'pending', nextStatus)) {
      throw new ExecutionConflictError('运行审查状态已变化，无法审查');
    }
      return this.notifyRunUpdated(this.requireRun(runId));
  }

  async recoverInterruptedRuns(): Promise<ExecutionRun[]> {
    const recovered: ExecutionRun[] = [];
    const seen = new Set<string>();
    for (const binding of this.bindings.list()) {
      for (const run of this.runs.listByBinding(binding.id)) {
        if (seen.has(run.id) || !ACTIVE_STATUSES.has(run.status)) continue;
        seen.add(run.id);
        recovered.push(this.failRun(
          run.id,
          'failed',
          new Error('服务重启，运行已中断'),
        ));
      }
    }
    return recovered;
  }

  private async authorizePermissions(
    runId: string,
    executorId: string,
    permissions: readonly ExecutionPermission[],
    snapshot: Record<ExecutionPermission, PermissionDecision>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const permission of new Set(permissions)) {
      this.throwIfCancelled(runId, signal);
      const decision = snapshot[permission];
      if (decision === 'deny') {
        throw new PermissionDeniedError(`权限 ${permission} 已禁止`);
      }
      if (decision === 'allow') continue;
      if (decision !== 'ask') {
        throw new PermissionDeniedError(`权限 ${permission} 未配置`);
      }

      this.recorder.append(runId, 'permission_requested', {
        permission,
        executorId,
      });
      const pending = this.approvalBroker.request({
        runId,
        permission,
        operation: {
          runId,
          executorId,
          permission,
        },
        expiresAt: this.now() + APPROVAL_REQUEST_TTL_MS,
      }, signal);
      const awaiting = this.requireRun(runId);
      if (awaiting.status !== 'awaiting_approval') {
        throw new Error('授权请求未进入 awaiting_approval');
      }
      const resolved = await pending;
      this.throwIfCancelled(runId, signal);
      if (this.requireRun(runId).status !== 'running') {
        throw new Error('授权后运行未恢复为 running');
      }
      this.recorder.append(runId, 'permission_resolved', {
        permission,
        decision: resolved,
      });
      if (resolved !== 'allow') {
        throw new PermissionDeniedError(`权限 ${permission} 的授权被拒绝`);
      }
      snapshot[permission] = 'allow';
    }
  }

  private async commitAndPublish(
    input: StartExecutionInput,
    context: GitGuardContext,
    baseline: GitBaseline,
    permissionSnapshot: Record<ExecutionPermission, PermissionDecision>,
    signal: AbortSignal,
  ): Promise<void> {
    const commitInput: GitGuardCommitInput = {
      ...context,
      baseline,
      permissionSnapshot,
      verificationCommands: input.verificationCommands,
      commitMessage: `执行任务：${input.task.title}`,
      signal,
      onVerified: () => {
        this.throwIfCancelled(context.runId, signal);
        this.transition(context.runId, 'verifying', 'committing');
      },
    };
    await this.gitGuard.commitVerifiedChanges(commitInput);

    const verificationEvents = this.listAllEvents(context.runId)
      .filter((event) => event.type === 'verification');
    await this.writeArtifact({
      projectId: input.projectId,
      executionRunId: context.runId,
      type: 'test_report',
      fileName: 'test-report.json',
      value: verificationEvents,
      metadata: {
        taskId: input.task.id,
        verificationCommandCount: input.verificationCommands.length,
      },
    });

    const executionEvents = this.listAllEvents(context.runId);
    await this.writeArtifact({
      projectId: input.projectId,
      executionRunId: context.runId,
      type: 'execution_log',
      fileName: 'execution-log.json',
      value: executionEvents,
      metadata: {
        taskId: input.task.id,
        source: 'execution_recorder',
      },
    });
  }

  private async writeArtifact(input: WriteJsonArtifactInput): Promise<void> {
    const artifact = await this.artifacts.writeJson(input);
    this.recorder.append(input.executionRunId, 'artifact', {
      artifactId: artifact.id,
      type: artifact.type,
      path: artifact.path,
      sha256: artifact.sha256 ?? null,
    });
  }

  private listAllEvents(runId: string): ReturnType<RecorderPort['list']> {
    const events: ReturnType<RecorderPort['list']> = [];
    let afterSequence = 0;
    while (true) {
      const page = this.recorder.list(runId, afterSequence, 100);
      events.push(...page);
      if (page.length < 100) return events;
      const last = page.at(-1);
      if (!last) return events;
      afterSequence = last.sequence;
    }
  }

  private transition(
    runId: string,
    expected: ExecutionRunStatus,
    next: ExecutionRunStatus,
    patch: {
      error?: string | null;
      startedAt?: number | null;
      completedAt?: number | null;
    } = {},
  ): ExecutionRun {
    if (!this.runs.transitionWithMetadata(runId, expected, next, patch)) {
      throw new Error(
        `执行运行状态已变化，无法从 ${expected} 迁移到 ${next}`,
      );
    }
    return this.notifyRunUpdated(this.requireRun(runId));
  }

  private failRun(
    runId: string,
    status: 'failed' | 'security_blocked',
    error: unknown,
  ): ExecutionRun {
    const current = this.requireRun(runId);
    if (TERMINAL_STATUSES.has(current.status)) return current;
    const message = errorMessage(error);
    if (!this.runs.transitionWithMetadata(
      runId,
      current.status,
      status,
      {
        error: message,
        completedAt: this.now(),
      },
    )) {
      const changed = this.requireRun(runId);
      if (
        TERMINAL_STATUSES.has(changed.status)
        && changed.error !== undefined
        && changed.completedAt !== undefined
      ) {
        return changed;
      }
      throw new Error('执行运行状态已变化，无法记录失败', { cause: error });
    }
    return this.notifyRunUpdated(this.requireRun(runId));
  }

  private throwIfCancelled(runId: string, signal: AbortSignal): void {
    const run = this.requireRun(runId);
    if (signal.aborted || run.status === 'cancelled') {
      throw new Error('运行已取消');
    }
  }

  private requireRun(runId: string): ExecutionRun {
    const run = this.runs.get(runId);
    if (!run) throw new ExecutionNotFoundError('执行运行不存在');
    return run;
  }

  private notifyRunUpdated(run: ExecutionRun): ExecutionRun {
    try {
      this.onRunUpdated?.(run);
    } catch {
      // 实时通知失败不能回滚已经持久化的运行状态。
    }
    return run;
  }
}
