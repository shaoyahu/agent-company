import { randomUUID } from 'node:crypto';
import { buildManagerContext } from './context.js';
import type { ManagerDecisionRunner } from './decisionRunner.js';
import type { ManagerRuntimeState } from './model.js';
import { validateManagerDecision } from './protocol.js';
import type { ValidatedManagerDecision } from './protocol.js';
import { selectRunnableManagerTasks } from './scheduler.js';
import { getDB } from '../store/db.js';
import type {
  DeliverableRepo,
  MessageRepo,
  ProjectRepo,
  TaskRepo,
} from '../store/repository.js';
import type {
  AgentConfig,
  ChatMessage,
  ManagerProjectMetadata,
  Project,
  Task,
} from '../types/company.js';

type ManagerProject = Project & { metadata: ManagerProjectMetadata };
type IdKind = 'task' | 'message';

interface AppliedDecision {
  project: Project;
  tasks: Task[];
  messages: ChatMessage[];
}

interface SchedulingOutcome {
  launched: number;
  capacityBlocked: boolean;
}

interface ScheduledWorker {
  task: Task;
  promise: Promise<void>;
}

interface CapacityWaiter {
  projectId: string;
  assigneeIds: Set<string>;
  wake(): void;
}

export interface ManagerRuntimeDeps {
  projectRepo: ProjectRepo;
  taskRepo: TaskRepo;
  messageRepo: MessageRepo;
  deliverableRepo: DeliverableRepo;
  decisionRunner: ManagerDecisionRunner;
  getAgents(): AgentConfig[];
  executeTask(task: Task): Promise<void>;
  sleep?(delayMs: number): Promise<void>;
  createId?(kind: IdKind): string;
  onProjectUpdate?(project: Project): void;
  onTaskUpdate?(task: Task): void;
  onMessage?(message: ChatMessage): void;
  onRuntimeError?(projectId: string, taskId: string, error: unknown): void;
}

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const RUNTIME_STATUSES = new Set<ManagerRuntimeState['status']>([
  'idle',
  'deciding',
  'executing',
  'waiting_user',
  'completed',
  'error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isManagerProject(project: Project): project is ManagerProject {
  return project.metadata.mode === 'manager'
    && typeof project.metadata.managerAgentId === 'string'
    && project.metadata.managerAgentId.trim().length > 0;
}

function runtimeState(metadata: Project['metadata']): ManagerRuntimeState {
  const raw = isRecord(metadata.managerRuntime) ? metadata.managerRuntime : {};
  const status = typeof raw.status === 'string'
      && RUNTIME_STATUSES.has(raw.status as ManagerRuntimeState['status'])
    ? raw.status as ManagerRuntimeState['status']
    : 'idle';
  const revision = Number.isSafeInteger(raw.revision) && Number(raw.revision) >= 0
    ? Number(raw.revision)
    : 0;
  return {
    status,
    revision,
    ...(typeof raw.lastDecisionAt === 'number'
      ? { lastDecisionAt: raw.lastDecisionAt }
      : {}),
    ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
    pendingUserInput: raw.pendingUserInput === true,
  };
}

function terminal(project: Project): boolean {
  return project.status === 'done'
    || project.status === 'failed'
    || runtimeState(project.metadata).status === 'completed';
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4_000);
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

let schedulingLock: Promise<unknown> = Promise.resolve();
const schedulingReservations = new Map<string, Task>();
const capacityWaiters = new Set<CapacityWaiter>();

function withSchedulingLock<T>(operation: () => Promise<T>): Promise<T> {
  const next = schedulingLock.catch(() => undefined).then(operation);
  schedulingLock = next;
  return next.finally(() => {
    if (schedulingLock === next) schedulingLock = Promise.resolve();
  });
}

export class ManagerRuntime {
  private readonly projectLocks = new Map<string, Promise<unknown>>();
  private readonly decisionInFlight = new Map<string, Promise<void>>();
  private readonly rerunRequested = new Set<string>();
  private readonly recoveredProjects = new Set<string>();
  private readonly capacityWaiters = new Map<string, CapacityWaiter>();
  private readonly activeWorkers = new Map<string, Set<Promise<void>>>();
  private readonly stoppedProjects = new Set<string>();
  private recoveryInFlight?: Promise<void>;
  private closeInFlight?: Promise<void>;
  private closed = false;

  constructor(private readonly deps: ManagerRuntimeDeps) {}

  startDetached(projectId: string): void {
    void this.start(projectId).catch(error => {
      void this.persistRuntimeError(projectId, error).catch(persistError => {
        this.reportDetachedError(projectId, 'manager-start', persistError);
      });
    });
  }

  async start(projectId: string): Promise<void> {
    if (!this.canRun(projectId)) return;
    const existing = this.decisionInFlight.get(projectId);
    if (existing) {
      this.rerunRequested.add(projectId);
      return existing;
    }

    let run!: Promise<void>;
    run = this.runUntilStable(projectId)
      .finally(() => {
        if (this.decisionInFlight.get(projectId) === run) {
          this.decisionInFlight.delete(projectId);
        }
      })
      .then(async () => {
        if (this.canRun(projectId) && this.rerunRequested.has(projectId)) {
          await this.start(projectId);
        }
      });
    this.decisionInFlight.set(projectId, run);
    return run;
  }

  async onUserMessage(projectId: string): Promise<void> {
    if (!this.canRun(projectId)) return;
    let shouldStart = false;
    await this.withProjectLock(projectId, async () => {
      if (!this.canRun(projectId)) return;
      let project = this.requireManagerProject(projectId);
      const state = runtimeState(project.metadata);
      if (project.status === 'failed' || state.status === 'error') {
        this.clearCapacityWaiter(projectId);
        return;
      }
      if (project.status === 'done' || state.status === 'completed') {
        this.deps.projectRepo.updateStatus(project.id, 'dev', 'dev');
        project = this.requireManagerProject(projectId);
      }
      this.clearCapacityWaiter(projectId);
      this.writeState(project, {
        status: 'idle',
        lastError: undefined,
        pendingUserInput: true,
      });
      shouldStart = !this.hasRunningTasks(projectId);
      if (shouldStart) this.rerunRequested.add(projectId);
    });
    if (shouldStart) this.startDetached(projectId);
  }

  async onTaskSettled(projectId: string): Promise<void> {
    if (!this.canRun(projectId)) return;
    if (this.hasRunningTasks(projectId)) return;
    this.rerunRequested.add(projectId);
    await this.start(projectId);
  }

  async retry(projectId: string): Promise<void> {
    if (!this.canRun(projectId)) return;
    await this.withProjectLock(projectId, async () => {
      if (!this.canRun(projectId)) return;
      const project = this.requireManagerProject(projectId);
      const state = runtimeState(project.metadata);
      if (terminal(project)) return;
      if (state.status !== 'error') {
        throw new Error(`项目“${projectId}”当前不需要重试`);
      }
      this.writeState(project, { status: 'idle', lastError: undefined });
      this.rerunRequested.add(projectId);
    });
    await this.start(projectId);
  }

  async recover(): Promise<void> {
    if (this.closed) return;
    if (this.recoveryInFlight) return this.recoveryInFlight;
    let recovery!: Promise<void>;
    recovery = this.recoverOnce().finally(() => {
      if (this.recoveryInFlight === recovery) this.recoveryInFlight = undefined;
    });
    this.recoveryInFlight = recovery;
    return recovery;
  }

  private async recoverOnce(): Promise<void> {
    for (const listedProject of this.deps.projectRepo.list()) {
      if (
        !isManagerProject(listedProject)
        || terminal(listedProject)
        || !this.canRun(listedProject.id)
        || this.recoveredProjects.has(listedProject.id)
      ) continue;
      await this.withProjectLock(listedProject.id, async () => {
        this.normalizeInterruptedState(this.requireManagerProject(listedProject.id));
      });
      if (!this.hasRunningTasks(listedProject.id)) {
        await this.start(listedProject.id);
      }
      this.recoveredProjects.add(listedProject.id);
    }
  }

  async stopProject(projectId: string): Promise<void> {
    this.stoppedProjects.add(projectId);
    this.rerunRequested.delete(projectId);
    this.recoveredProjects.delete(projectId);
    this.clearCapacityWaiter(projectId);
    await this.drainProjects(new Set([projectId]));
  }

  async close(): Promise<void> {
    if (this.closeInFlight) return this.closeInFlight;
    this.closed = true;
    const projectIds = new Set<string>([
      ...this.decisionInFlight.keys(),
      ...this.activeWorkers.keys(),
      ...this.projectLocks.keys(),
      ...this.capacityWaiters.keys(),
      ...this.deps.projectRepo.list()
        .filter(isManagerProject)
        .map(project => project.id),
    ]);
    for (const projectId of projectIds) {
      this.stoppedProjects.add(projectId);
      this.rerunRequested.delete(projectId);
      this.clearCapacityWaiter(projectId);
    }
    this.closeInFlight = (async () => {
      if (this.recoveryInFlight) {
        await Promise.allSettled([this.recoveryInFlight]);
      }
      await this.drainProjects(projectIds);
    })();
    return this.closeInFlight;
  }

  private withProjectLock<T>(
    projectId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.projectLocks.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.projectLocks.set(projectId, next);
    return next.finally(() => {
      if (this.projectLocks.get(projectId) === next) {
        this.projectLocks.delete(projectId);
      }
    });
  }

  private async runUntilStable(projectId: string): Promise<void> {
    do {
      if (!this.canRun(projectId)) return;
      this.rerunRequested.delete(projectId);
      const resumed = await this.runSchedulingWithRetries(projectId);
      if (
        resumed === null
        || resumed.launched > 0
        || this.hasRunningTasks(projectId)
        || resumed.capacityBlocked
      ) return;

      const decisionResult = await this.runDecisionWithRetries(projectId);
      if (decisionResult === 'failed') return;
      if (decisionResult === 'applied') {
        const scheduled = await this.runSchedulingWithRetries(projectId);
        if (scheduled === null) return;
        const current = this.requireManagerProject(projectId);
        if (
          runtimeState(current.metadata).pendingUserInput
          && !this.hasRunningTasks(projectId)
        ) {
          this.rerunRequested.add(projectId);
        }
      }
    } while (this.rerunRequested.delete(projectId));
  }

  private async runDecisionWithRetries(
    projectId: string,
  ): Promise<'applied' | 'stale' | 'skipped' | 'failed'> {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await this.runDecisionOnce(projectId);
      } catch (error) {
        if (!this.canRun(projectId)) return 'skipped';
        if (attempt < RETRY_DELAYS_MS.length) {
          await (this.deps.sleep ?? defaultSleep)(RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        await this.withProjectLock(projectId, async () => {
          const project = this.requireManagerProject(projectId);
          this.clearCapacityWaiter(projectId);
          if (terminal(project)) return;
          const updated = this.writeState(project, {
            status: 'error',
            lastError: boundedError(error),
          });
          this.rerunRequested.delete(projectId);
          this.emit(projectId, () => this.deps.onProjectUpdate?.(updated));
        });
        return 'failed';
      }
    }
    return 'failed';
  }

  private async runSchedulingWithRetries(
    projectId: string,
  ): Promise<SchedulingOutcome | null> {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await this.startRunnableTasks(projectId);
      } catch (error) {
        if (!this.canRun(projectId)) return null;
        if (attempt < RETRY_DELAYS_MS.length) {
          await (this.deps.sleep ?? defaultSleep)(RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        await this.withProjectLock(projectId, async () => {
          const project = this.requireManagerProject(projectId);
          this.clearCapacityWaiter(projectId);
          if (terminal(project)) return;
          const updated = this.writeState(project, {
            status: 'error',
            lastError: boundedError(error),
          });
          this.emit(projectId, () => this.deps.onProjectUpdate?.(updated));
        });
        return null;
      }
    }
    return null;
  }

  private async runDecisionOnce(
    projectId: string,
  ): Promise<'applied' | 'stale' | 'skipped'> {
    const snapshot = await this.withProjectLock(projectId, async () => {
      if (!this.canRun(projectId)) return null;
      const project = this.requireManagerProject(projectId);
      const state = runtimeState(project.metadata);
      if (
        terminal(project)
        || this.hasRunningTasks(projectId)
        || state.status === 'error'
        || (state.status === 'waiting_user' && !state.pendingUserInput)
      ) return null;

      const deciding = this.writeState(project, {
        status: 'deciding',
        lastError: undefined,
      });
      const agents = this.deps.getAgents();
      const manager = agents.find(
        agent => agent.id === deciding.metadata.managerAgentId,
      );
      if (!manager) {
        throw new Error(
          `项目“${projectId}”引用的主理人 Agent“${deciding.metadata.managerAgentId}”不存在`,
        );
      }
      return {
        latestBossMessageId: this.latestBossMessageId(projectId),
        manager,
        agents,
        context: buildManagerContext({
          project: deciding,
          manager,
          agents,
          tasks: this.deps.taskRepo.listByProject(projectId),
          messages: this.allProjectMessages(projectId),
          artifacts: this.deps.deliverableRepo.listByProject(projectId),
        }),
      };
    });
    if (!snapshot) return 'skipped';

    const decision = await this.deps.decisionRunner.decide({
      manager: snapshot.manager,
      context: snapshot.context,
    });

    const applied = await this.withProjectLock(projectId, async () => {
      if (!this.canRun(projectId)) return null;
      const project = this.requireManagerProject(projectId);
      if (this.latestBossMessageId(projectId) !== snapshot.latestBossMessageId) {
        const staleProject = this.writeState(project, {
          status: 'idle',
          pendingUserInput: true,
        });
        this.rerunRequested.add(projectId);
        this.emit(projectId, () => this.deps.onProjectUpdate?.(staleProject));
        return null;
      }

      const tasks = this.deps.taskRepo.listByProject(projectId);
      const validated = validateManagerDecision({
        decision,
        managerAgentId: project.metadata.managerAgentId,
        agents: snapshot.agents,
        existingTasks: tasks,
        runningTasks: tasks.filter(task => task.status === 'running'),
      });
      const result = this.applyDecision(project, snapshot.agents, validated);
      this.rerunRequested.delete(projectId);
      return result;
    });
    if (!applied) return 'stale';
    this.emitApplied(applied);
    return 'applied';
  }

  private applyDecision(
    project: ManagerProject,
    agents: AgentConfig[],
    decision: ValidatedManagerDecision,
  ): AppliedDecision {
    const apply = getDB().transaction((): AppliedDecision => {
      const createdTasks: Task[] = [];
      const createdMessages: ChatMessage[] = [];
      const generatedIds = new Map<string, string>();

      for (const dispatchAction of decision.dispatches) {
        const agent = agents.find(item => item.id === dispatchAction.assignee);
        if (!agent) throw new Error(`Agent“${dispatchAction.assignee}”不存在`);
        const id = this.createId('task');
        const task = this.deps.taskRepo.create({
          id,
          projectId: project.id,
          phase: project.phase,
          workflowIteration: 0,
          department: agent.department,
          assignee: agent.id,
          title: dispatchAction.title,
          prompt: dispatchAction.prompt,
          status: 'pending',
          inputFiles: [],
          outputFiles: [],
          dependsOn: dispatchAction.dependsOn.map(
            dependency => generatedIds.get(dependency) ?? dependency,
          ),
          attempts: 0,
          maxAttempts: 3,
          cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
        });
        generatedIds.set(dispatchAction.clientTaskId, id);
        createdTasks.push(task);
      }

      for (const action of decision.actions) {
        if (
          action.type !== 'report'
          && action.type !== 'ask_user'
          && action.type !== 'complete'
        ) continue;
        createdMessages.push(this.deps.messageRepo.create({
          id: this.createId('message'),
          projectId: project.id,
          channel: 'general',
          fromId: project.metadata.managerAgentId,
          fromName: agents.find(
            agent => agent.id === project.metadata.managerAgentId,
          )?.name ?? '主理人',
          fromRole: 'head',
          content: action.content,
          type: 'agent',
          mentions: [],
        }));
      }

      const state = runtimeState(project.metadata);
      const actionTypes = new Set(decision.actions.map(action => action.type));
      const status: ManagerRuntimeState['status'] = actionTypes.has('complete')
        ? 'completed'
        : actionTypes.has('ask_user')
          ? 'waiting_user'
          : actionTypes.has('dispatch') || actionTypes.has('wait')
            ? 'executing'
            : 'idle';
      if (status === 'completed') {
        this.clearCapacityWaiter(project.id);
        this.deps.projectRepo.updateStatus(project.id, 'done', 'done');
      }
      const updatedProject = this.writeState(
        this.requireManagerProject(project.id),
        {
          status,
          revision: state.revision + 1,
          lastDecisionAt: Date.now(),
          lastError: undefined,
          pendingUserInput: false,
        },
      );
      return {
        project: updatedProject,
        tasks: createdTasks,
        messages: createdMessages,
      };
    });
    return apply();
  }

  private async startRunnableTasks(
    projectId: string,
  ): Promise<SchedulingOutcome> {
    const scheduled = await withSchedulingLock(() =>
      this.withProjectLock(projectId, async () => {
        if (!this.canRun(projectId)) {
          this.clearCapacityWaiter(projectId);
          return {
            outcome: { launched: 0, capacityBlocked: false },
            tasks: [],
          };
        }
        const project = this.requireManagerProject(projectId);
        const projectTasks = this.deps.taskRepo.listByProject(projectId);
        const state = runtimeState(project.metadata);
        if (
          terminal(project)
          || state.pendingUserInput
          || state.status === 'error'
        ) {
          this.clearCapacityWaiter(projectId);
          return {
            outcome: { launched: 0, capacityBlocked: false },
            tasks: [],
          };
        }

        const agents = this.deps.getAgents();
        const reservedTasks = [...schedulingReservations.values()];
        const reservedIds = new Set(reservedTasks.map(task => task.id));
        const unreservedProjectTasks = projectTasks.filter(
          task => !reservedIds.has(task.id),
        );
        const projectTaskIds = new Set(projectTasks.map(task => task.id));
        const otherRunningTasks = this.deps.taskRepo.listByStatus('running')
          .filter(task =>
            !projectTaskIds.has(task.id) && !reservedIds.has(task.id)
          );
        const reservationTasks = reservedTasks.map(task => ({
          ...task,
          status: 'running' as const,
        }));
        const tasks = [
          ...unreservedProjectTasks,
          ...otherRunningTasks,
          ...reservationTasks,
        ];
        const runnable = selectRunnableManagerTasks({
          tasks,
          agents,
          managerAgentId: project.metadata.managerAgentId,
        });
        const locallyRunnable = selectRunnableManagerTasks({
          tasks: [
            ...unreservedProjectTasks,
            ...reservationTasks.filter(task => task.projectId === projectId),
          ],
          agents,
          managerAgentId: project.metadata.managerAgentId,
        });
        const runnableIds = new Set(runnable.map(task => task.id));
        const blockedAssigneeIds = new Set(
          locallyRunnable
            .filter(task => !runnableIds.has(task.id))
            .map(task => task.assignee),
        );
        if (runnable.length > 0) {
          const updated = this.writeState(project, { status: 'executing' });
          this.emit(projectId, () => this.deps.onProjectUpdate?.(updated));
        }
        for (const task of runnable) {
          schedulingReservations.set(task.id, task);
        }
        if (blockedAssigneeIds.size > 0) {
          this.registerCapacityWaiter(projectId, blockedAssigneeIds);
        } else {
          this.clearCapacityWaiter(projectId);
        }
        return {
          outcome: {
            launched: runnable.length,
            capacityBlocked: blockedAssigneeIds.size > 0,
          },
          tasks: runnable,
        };
      })
    );
    for (const task of scheduled.tasks) {
      if (!this.canRun(projectId)) {
        schedulingReservations.delete(task.id);
        continue;
      }
      const worker = {
        task,
        promise: Promise.resolve().then(() => this.deps.executeTask(task)),
      };
      let finishing!: Promise<void>;
      finishing = this.finishWorker(projectId, worker)
        .catch(error =>
          this.reportDetachedError(projectId, worker.task.id, error)
        )
        .finally(() => this.untrackWorker(projectId, finishing));
      this.trackWorker(projectId, finishing);
      void finishing;
    }
    return scheduled.outcome;
  }

  private async finishWorker(
    projectId: string,
    worker: ScheduledWorker,
  ): Promise<void> {
    let detachedError: unknown;
    try {
      await worker.promise;
    } catch (error) {
      try {
        await this.recordWorkerFailure(projectId, worker.task, error);
      } catch (recordError) {
        detachedError = recordError;
      }
    } finally {
      schedulingReservations.delete(worker.task.id);
      this.wakeCapacityWaiters(worker.task.assignee);
    }

    try {
      await this.onTaskSettled(projectId);
    } catch (error) {
      detachedError ??= error;
    }
    if (detachedError !== undefined) throw detachedError;
  }

  private registerCapacityWaiter(
    projectId: string,
    assigneeIds: Set<string>,
  ): void {
    this.clearCapacityWaiter(projectId);
    let waiter!: CapacityWaiter;
    waiter = {
      projectId,
      assigneeIds,
      wake: () => {
        if (!this.canRun(projectId)) return;
        if (this.capacityWaiters.get(projectId) !== waiter) return;
        this.capacityWaiters.delete(projectId);
        this.rerunRequested.add(projectId);
        void this.start(projectId).catch(error =>
          this.reportDetachedError(projectId, 'capacity-waiter', error)
        );
      },
    };
    this.capacityWaiters.set(projectId, waiter);
    capacityWaiters.add(waiter);
  }

  private clearCapacityWaiter(projectId: string): void {
    const waiter = this.capacityWaiters.get(projectId);
    if (!waiter) return;
    this.capacityWaiters.delete(projectId);
    capacityWaiters.delete(waiter);
  }

  private wakeCapacityWaiters(assigneeId: string): void {
    for (const waiter of capacityWaiters) {
      if (!waiter.assigneeIds.has(assigneeId)) continue;
      capacityWaiters.delete(waiter);
      waiter.wake();
    }
  }

  private trackWorker(projectId: string, worker: Promise<void>): void {
    const workers = this.activeWorkers.get(projectId) ?? new Set<Promise<void>>();
    workers.add(worker);
    this.activeWorkers.set(projectId, workers);
  }

  private untrackWorker(projectId: string, worker: Promise<void>): void {
    const workers = this.activeWorkers.get(projectId);
    if (!workers) return;
    workers.delete(worker);
    if (workers.size === 0) this.activeWorkers.delete(projectId);
  }

  private async drainProjects(projectIds: Set<string>): Promise<void> {
    while (true) {
      const pending: Promise<unknown>[] = [];
      for (const projectId of projectIds) {
        const decision = this.decisionInFlight.get(projectId);
        if (decision) pending.push(decision);
        const lock = this.projectLocks.get(projectId);
        if (lock) pending.push(lock);
        for (const worker of this.activeWorkers.get(projectId) ?? []) {
          pending.push(worker);
        }
      }
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  private canRun(projectId: string): boolean {
    return !this.closed && !this.stoppedProjects.has(projectId);
  }

  private reportDetachedError(
    projectId: string,
    taskId: string,
    error: unknown,
  ): void {
    try {
      if (this.deps.onRuntimeError) {
        this.deps.onRuntimeError(projectId, taskId, error);
        return;
      }
      console.error(
        `[manager] 项目 ${projectId} 任务 ${taskId} 的后台收尾失败:`,
        error,
      );
    } catch {
      // 后台链必须在这里终止，错误观察器不能制造新的未处理拒绝。
    }
  }

  private async persistRuntimeError(
    projectId: string,
    error: unknown,
  ): Promise<void> {
    if (!this.canRun(projectId)) return;
    await this.withProjectLock(projectId, async () => {
      if (!this.canRun(projectId)) return;
      const project = this.deps.projectRepo.get(projectId);
      if (!project || !isManagerProject(project) || terminal(project)) return;
      const updated = this.writeState(project, {
        status: 'error',
        lastError: boundedError(error),
      });
      this.rerunRequested.delete(projectId);
      this.clearCapacityWaiter(projectId);
      this.emit(projectId, () => this.deps.onProjectUpdate?.(updated));
    });
  }

  private async recordWorkerFailure(
    projectId: string,
    task: Task,
    error: unknown,
  ): Promise<void> {
    await this.withProjectLock(projectId, async () => {
      const current = this.deps.taskRepo.get(task.id);
      if (!current || current.status !== 'running') return;
      this.deps.taskRepo.recordResult(current.id, {
        inputTokens: current.cost.inputTokens,
        outputTokens: current.cost.outputTokens,
        durationMs: current.cost.durationMs,
        error: boundedError(error),
      }, current.attempts);
      const failed = this.deps.taskRepo.get(current.id);
      if (failed) {
        this.emit(projectId, () => this.deps.onTaskUpdate?.(failed));
      }
    });
  }

  private normalizeInterruptedState(project: ManagerProject): void {
    for (const task of this.deps.taskRepo.listByProject(project.id)) {
      if (task.status === 'running') {
        this.deps.taskRepo.updateStatus(task.id, 'pending');
      }
    }
    const state = runtimeState(project.metadata);
    if (state.status === 'deciding' || state.status === 'executing') {
      const updated = this.writeState(project, { status: 'idle' });
      this.emit(project.id, () => this.deps.onProjectUpdate?.(updated));
    }
  }

  private latestBossMessageId(projectId: string): string | undefined {
    return this.deps.messageRepo
      .latestByProjectAndSender(projectId, 'boss')?.id;
  }

  private allProjectMessages(projectId: string): ChatMessage[] {
    return this.deps.messageRepo.listByProject(projectId, Number.MAX_SAFE_INTEGER);
  }

  private hasRunningTasks(projectId: string): boolean {
    return this.deps.taskRepo.listByProject(projectId)
      .some(task => task.status === 'running');
  }

  private requireManagerProject(projectId: string): ManagerProject {
    const project = this.deps.projectRepo.get(projectId);
    if (!project) throw new Error(`项目“${projectId}”不存在`);
    if (!isManagerProject(project)) {
      throw new Error(`项目“${projectId}”不是主理人模式`);
    }
    return project;
  }

  private writeState(
    project: ManagerProject,
    patch: Partial<ManagerRuntimeState>,
  ): ManagerProject {
    const current = runtimeState(project.metadata);
    const managerRuntime: ManagerRuntimeState = {
      ...current,
      ...patch,
    };
    if (
      Object.hasOwn(patch, 'lastError')
      && patch.lastError === undefined
    ) {
      delete managerRuntime.lastError;
    }
    const updated = this.deps.projectRepo.updateMetadata(project.id, {
      ...project.metadata,
      managerRuntime,
    });
    if (!isManagerProject(updated)) {
      throw new Error(`项目“${project.id}”不是主理人模式`);
    }
    return updated;
  }

  private createId(kind: IdKind): string {
    return this.deps.createId?.(kind) ?? `${kind}-${randomUUID()}`;
  }

  private emitApplied(applied: AppliedDecision): void {
    this.emit(
      applied.project.id,
      () => this.deps.onProjectUpdate?.(applied.project),
    );
    for (const task of applied.tasks) {
      this.emit(applied.project.id, () => this.deps.onTaskUpdate?.(task));
    }
    for (const message of applied.messages) {
      this.emit(applied.project.id, () => this.deps.onMessage?.(message));
    }
  }

  private emit(projectId: string, callback: () => void): void {
    if (!this.canRun(projectId)) return;
    try {
      callback();
    } catch {
      // Persistence has committed; observer failures must not replay the decision.
    }
  }
}
