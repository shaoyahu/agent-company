import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ArtifactStore } from '../../src/execution/artifactStore.js';
import { ExecutionRecorder } from '../../src/execution/executionRecorder.js';
import {
  ExecutionService,
  type StartExecutionInput,
} from '../../src/execution/executionService.js';
import type {
  GitBaseline,
  GitGuardCommitInput,
  GitGuardContext,
} from '../../src/execution/gitGuard.js';
import type {
  HarnessExecutionRequest,
  HarnessExecutionResult,
} from '../../src/execution/harnessExecutor.js';
import type {
  ExecutionPermission,
  PermissionDecision,
} from '../../src/execution/model.js';
import { closeDB, getDB } from '../../src/store/db.js';
import {
  ExecutionEventRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';

interface WorkerInput {
  barrier: SharedArrayBuffer;
  companyRoot: string;
  dbPath: string;
  runId: string;
  sideEffectsPath: string;
  worktreeRoot: string;
}

const input = workerData as WorkerInput;
const barrier = new Int32Array(input.barrier);
const db = getDB(input.dbPath);
db.pragma('busy_timeout = 5000');

const baseRuns = new ExecutionRunRepo();
let waitedAtIdempotencyBarrier = false;
const runs = {
  create: baseRuns.create.bind(baseRuns),
  get: baseRuns.get.bind(baseRuns),
  getByIdempotencyKey(idempotencyKey: string) {
    const existing = baseRuns.getByIdempotencyKey(idempotencyKey);
    if (!waitedAtIdempotencyBarrier) {
      waitedAtIdempotencyBarrier = true;
      Atomics.add(barrier, 0, 1);
      parentPort?.postMessage({ type: 'ready' });
      Atomics.wait(barrier, 1, 0);
    }
    return existing;
  },
  listByBinding: baseRuns.listByBinding.bind(baseRuns),
  transitionWithMetadata: baseRuns.transitionWithMetadata.bind(baseRuns),
  transitionReview: baseRuns.transitionReview.bind(baseRuns),
};

const recorder = new ExecutionRecorder({
  events: new ExecutionEventRepo(),
});
const artifacts = new ArtifactStore({ companyRoot: input.companyRoot });

const service = new ExecutionService({
  runs,
  bindings: new RepositoryBindingRepo(),
  repositoryManager: {
    worktreeRoot: input.worktreeRoot,
    async createWorktree(binding, runId, baseCommit) {
      appendFileSync(input.sideEffectsPath, `worktree:${runId}\n`);
      const worktreePath = join(input.worktreeRoot, binding.projectId, runId);
      mkdirSync(worktreePath, { recursive: true });
      return {
        baseCommit,
        managedBranch: `agent/${binding.projectId}/${runId}`,
        sourceBranch: 'main',
        sourceDirty: false,
        worktreePath,
      };
    },
    async discardWorktree() {},
  },
  permissionPolicy: {
    snapshot() {
      return {
        'workspace.read': 'allow',
        'workspace.write': 'allow',
        'command.general': 'allow',
        'network.harness': 'allow',
        'command.verify': 'allow',
        'git.commitManagedBranch': 'allow',
        'git.inspect': 'allow',
      } as Record<ExecutionPermission, PermissionDecision>;
    },
  },
  approvalBroker: {
    request() {
      throw new Error('并发测试不应请求授权');
    },
    cancelRun() {},
  },
  recorder,
  artifacts,
  gitGuard: {
    async captureBaseline(context: GitGuardContext): Promise<GitBaseline> {
      return {
        baseCommit: context.baseCommit,
        sourceHead: context.baseCommit,
        sourceBranch: 'main',
        managedBranch: `agent/${context.projectId}/${context.runId}`,
        remoteDigest: 'remote-digest',
        configDigest: 'config-digest',
        hooksDigest: 'hooks-digest',
      };
    },
    async commitVerifiedChanges(commitInput: GitGuardCommitInput) {
      await commitInput.onVerified();
      return {
        kind: 'committed' as const,
        commit: 'b'.repeat(40),
        changedFiles: [],
      };
    },
  },
  createExecutor() {
    return {
      id: 'cli',
      async execute(
        request: HarnessExecutionRequest,
      ): Promise<HarnessExecutionResult> {
        appendFileSync(input.sideEffectsPath, `executor:${request.runId}\n`);
        return {
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          durationMs: 1,
          truncated: false,
          enforcement: {},
          command: '/bin/sh',
          args: [],
        };
      },
    };
  },
  createRunId: () => input.runId,
});

const startInput: StartExecutionInput = {
  projectId: 'p1',
  workflowNodeId: 'node-dev',
  task: {
    id: 'task-concurrent',
    projectId: 'p1',
    phase: 'dev',
    workflowNodeId: 'node-dev',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'agent-dev',
    title: '并发幂等测试',
    prompt: '验证真实并发幂等',
    status: 'running',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: {
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
    },
    createdAt: 1,
  },
  agent: {
    id: 'agent-dev',
    name: '开发 Agent',
    department: 'dev',
    role: 'worker',
    llm: 'provider-1',
    systemPrompt: '验证真实并发幂等',
    tools: [],
    executor: 'cli',
    cliTool: 'test-cli',
    cliModel: 'test-model',
  },
  executorId: 'cli',
  idempotencyKey: 'task:concurrent:attempt:0',
  baseCommit: 'a'.repeat(40),
  prompt: '验证真实并发幂等',
  verificationCommands: [],
};

try {
  const run = await service.start(startInput);
  parentPort?.postMessage({
    type: 'result',
    status: 'fulfilled',
    runId: run.id,
  });
} catch (error) {
  const cause = error instanceof Error ? error.cause : undefined;
  parentPort?.postMessage({
    type: 'result',
    status: 'rejected',
    errorName: error instanceof Error ? error.name : undefined,
    message: error instanceof Error ? error.message : String(error),
    existingRunId: typeof error === 'object' && error !== null
      ? Reflect.get(error, 'existingRunId')
      : undefined,
    existingRunStatus: typeof error === 'object' && error !== null
      ? Reflect.get(error, 'status')
      : undefined,
    causeCode: typeof cause === 'object' && cause !== null
      ? Reflect.get(cause, 'code')
      : undefined,
    causeMessage: cause instanceof Error ? cause.message : String(cause ?? ''),
  });
} finally {
  closeDB();
}
