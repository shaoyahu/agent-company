import type { AgentRuntimeExecutionDependencies } from '../agent/runtime.js';
import type { TaskAuthorizerFactory } from '../orchestrator/index.js';
import {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBindingRepo,
} from '../store/execution.js';
import { CustomToolRepo } from '../store/customTools.js';
import { ProjectRepo } from '../store/repository.js';
import { ApprovalBroker } from './approvalBroker.js';
import { ArtifactStore } from './artifactStore.js';
import { ExecutionRecorder } from './executionRecorder.js';
import { ExecutionService } from './executionService.js';
import { GitGuard } from './gitGuard.js';
import { CliHarnessExecutor } from './harnessExecutor.js';
import type {
  ExecutionPermission,
  PermissionDecision,
} from './model.js';
import { PermissionPolicy } from './permissionPolicy.js';
import { ExecutionRealtime } from './realtime.js';
import { RepositoryManager } from './repositoryManager.js';

const ACTIVE_RUN_STATUSES = new Set([
  'created',
  'preparing',
  'running',
  'awaiting_approval',
  'verifying',
  'committing',
]);
const APPROVAL_REQUEST_TTL_MS = 5 * 60_000;

interface BoundProjectAuthorizerDeps {
  bindings: Pick<RepositoryBindingRepo, 'getByProject'>;
  runs: Pick<ExecutionRunRepo, 'listByProject'>;
  permissionPolicy: Pick<PermissionPolicy, 'resolve'>;
  approvalBroker: Pick<ApprovalBroker, 'request'>;
  now?: () => number;
}

export function createBoundProjectAuthorizerFactory(
  deps: BoundProjectAuthorizerDeps,
): TaskAuthorizerFactory {
  const now = deps.now ?? Date.now;
  return ({ project, task, agent }) => {
    if (!deps.bindings.getByProject(project.id)) return undefined;
    return async (
      permission: ExecutionPermission,
      operation: { toolName: string; input: Record<string, unknown> },
    ): Promise<PermissionDecision> => {
      const run = deps.runs.listByProject(project.id).find((candidate) => (
        ACTIVE_RUN_STATUSES.has(candidate.status)
        && candidate.agentId === agent.id
        && candidate.idempotencyKey.startsWith(`task:${task.id}:attempt:`)
      ));
      const resolution = deps.permissionPolicy.resolve({
        runId: run?.id ?? task.id,
        executorId: agent.id,
        agentId: agent.id,
        workflowNodeId: task.workflowNodeId,
        projectId: project.id,
        permission,
      });
      if (resolution.decision !== 'ask') return resolution.decision;
      if (!run || run.status !== 'running') return 'deny';
      return deps.approvalBroker.request({
        runId: run.id,
        permission,
        operation,
        expiresAt: now() + APPROVAL_REQUEST_TTL_MS,
      }, new AbortController().signal);
    };
  };
}

export function createExecutionRuntime(input: {
  dataDir: string;
  companyRoot: string;
}) {
  const projects = new ProjectRepo();
  const bindings = new RepositoryBindingRepo();
  const runs = new ExecutionRunRepo();
  const permissionPolicies = new PermissionPolicyRepo();
  const customTools = new CustomToolRepo();
  const approvals = new ApprovalRequestRepo();
  const events = new ExecutionEventRepo();
  const realtime = new ExecutionRealtime({ runs });
  const repositoryManager = new RepositoryManager({
    dataDir: input.dataDir,
    bindings,
    runs,
  });
  const permissionPolicy = new PermissionPolicy({ repo: permissionPolicies });
  const approvalBroker = new ApprovalBroker({
    approvals,
    runs,
    onRequested: approval => realtime.approvalRequested(approval),
    onRunUpdated: run => realtime.executionUpdated(run),
  });
  const recorder = new ExecutionRecorder({
    events,
    onEvent: event => realtime.executionEvent(event),
  });
  const artifacts = new ArtifactStore({ companyRoot: input.companyRoot });
  const gitGuard = new GitGuard({ artifacts, recorder });
  const executionService = new ExecutionService({
    runs,
    bindings,
    repositoryManager,
    permissionPolicy,
    approvalBroker,
    recorder,
    artifacts,
    gitGuard,
    createExecutor: ({ executorId, worktreePath }) => new CliHarnessExecutor({
      executorId,
      managedWorktreePath: worktreePath,
      recorder,
      approvalBroker,
    }),
    onRunUpdated: run => realtime.executionUpdated(run),
  });
  const agentRuntimeDependencies: AgentRuntimeExecutionDependencies = {
    executionService,
    repositoryManager,
    artifacts,
    repositoryBindings: bindings,
  };
  const authorizerFactory = createBoundProjectAuthorizerFactory({
    bindings,
    runs,
    permissionPolicy,
    approvalBroker,
  });

  return {
    projects,
    bindings,
    runs,
    permissionPolicies,
    approvals,
    events,
    repositoryManager,
    permissionPolicy,
    approvalBroker,
    recorder,
    artifacts,
    gitGuard,
    executionService,
    realtime,
    agentRuntimeDependencies,
    authorizerFactory,
    repositoryExecutionDependencies: {
      projects,
      bindings,
      repositoryManager,
      runs,
      customTools,
      permissionPolicies,
      approvals,
      events,
      artifacts,
      executionService,
      approvalBroker,
      realtime,
    },
  };
}
