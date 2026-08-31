import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ArtifactStore } from '../../src/execution/artifactStore.js';
import { ExecutionRecorder } from '../../src/execution/executionRecorder.js';
import { ExecutionAlreadyRunningError, ExecutionService } from '../../src/execution/executionService.js';
import type { GitBaseline, GitGuardCommitInput, GitGuardContext } from '../../src/execution/gitGuard.js';
import type { HarnessExecutionRequest, HarnessExecutionResult, HarnessExecutor } from '../../src/execution/harnessExecutor.js';
import type { ExecutionPermission, PermissionDecision } from '../../src/execution/model.js';
import type { ManagedWorktree } from '../../src/execution/repositoryManager.js';
import { getDB, closeDB } from '../../src/store/db.js';
import {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import type { AgentConfig, Task } from '../../src/types/company.js';

interface WorkerInput {
  barrier: SharedArrayBuffer;
  companyRoot: string;
  dbPath: string;
  runId: string;
  sideEffectsPath: string;
  worktreeRoot: string;
}

const input = workerData as WorkerInput;

class WorkerRepositoryManager {
  readonly worktreeRoot = input.worktreeRoot;

  async createWorktree(
    binding: { id: string; projectId: string },
    runId: string,
    baseCommit: string,
  ): Promise<ManagedWorktree> {
    appendFileSync(input.sideEffectsPath, `worktree:${runId}\n`);
    const worktreePath = join(this.worktreeRoot, binding.projectId, runId);
    mkdirSync(worktreePath, { recursive: true });
    return {
      baseCommit,
      managedBranch: `agent/${binding.projectId}/${runId}`,
      worktreePath,
      sourceBranch: 'main',
      sourceDirty: false,
    };
  }

  async discardWorktree(): Promise<void> {}
}

class WorkerGitGuard {
  constructor(private readonly recorder: ExecutionRecorder) {}

  async captureBaseline(input: GitGuardContext): Promise<GitBaseline> {
    return {
      baseCommit: input.baseCommit,
      sourceHead: input.baseCommit,
      sourceBranch: 'main',
      managedBranch: `agent/${input.projectId}/${input.runId}`,
      remoteDigest: 'remote-digest',
      configDigest: 'config-digest',
      hooksDigest: 'hooks-digest',
    };
  }

  async commitVerifiedChanges(input: GitGuardCommitInput): Promise<{
    kind: 'committed';
    commit: string;
    changedFiles: Array<{ path: string; status: 'A' }>;
  }> {
    this.recorder.append(input.runId, 'verification', {
      command: input.verificationCommands[0]?.command ?? null,
      exitCode: 0,
    });
    await input.onVerified();
    return {
      kind: 'committed',
      commit: 'b'.repeat(40),
      changedFiles: [{ path: 'file.ts', status: 'A' }],
    };
  }
}

class WorkerExecutor implements HarnessExecutor {
  readonly id = 'cli';

  async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult> {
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
  }
}

function agent(): AgentConfig {
  return {
    id: 'agent-dev',
    name: '开发 Agent',
    department: 'dev',
    role: 'worker',
    llm: 'provider-1',
    systemPrompt: '完成开发任务',
    tools: [],
    executor: 'cli',
    cliTool: 'test-cli',
    cliModel: 'test-model',
  };
}

function task(): Task {
  return {
    id: 'concurrent',
    projectId: 'p1',
    phase: 'dev',
    workflowNodeId: 'node-dev',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'agent-dev',
    title: '并发执行',
    prompt: '验证幂等并发',
    status: 'running',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 3,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    createdAt: 1,
  };
}

async function main(): Promise<void> {
  getDB(input.dbPath);
  const runs = new ExecutionRunRepo();
  const bindings = new RepositoryBindingRepo();
  const approvals = new ApprovalRequestRepo();
  const recorder = new ExecutionRecorder({ events: new ExecutionEventRepo() });
  const artifacts = new ArtifactStore({ companyRoot: input.companyRoot });
  const service = new ExecutionService({
    runs,
    bindings,
    repositoryManager: new WorkerRepositoryManager(),
    permissionPolicy: {
      snapshot: () => ({
        'workspace.read': 'allow',
        'workspace.write': 'allow',
        'command.general': 'allow',
        'network.harness': 'allow',
        'git.inspect': 'allow',
        'command.verify': 'allow',
        'git.commitManagedBranch': 'allow',
      }) as Record<ExecutionPermission, PermissionDecision>,
    },
    approvalBroker: {
      request: async () => 'deny' as PermissionDecision,
      cancelRun: () => {},
    },
    recorder,
    artifacts,
    gitGuard: new WorkerGitGuard(recorder),
    createExecutor: () => new WorkerExecutor(),
    createRunId: () => input.runId,
  });

  parentPort?.postMessage({ type: 'ready' });
  const barrier = new Int32Array(input.barrier);
  Atomics.wait(barrier, 1, 0);

  try {
    const run = await service.start({
      projectId: 'p1',
      workflowNodeId: 'node-dev',
      task: task(),
      agent: agent(),
      executorId: 'cli',
      idempotencyKey: 'task:concurrent:attempt:0',
      baseCommit: 'a'.repeat(40),
      prompt: '验证幂等并发',
      verificationCommands: [{
        command: '/bin/sh',
        args: ['-c', 'exit 0'],
        timeoutMs: 5_000,
      }],
    });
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
      message: error instanceof Error ? error.message : String(error),
      errorName: error instanceof Error ? error.name : undefined,
      existingRunId: error instanceof ExecutionAlreadyRunningError
        ? error.existingRunId
        : undefined,
      existingRunStatus: error instanceof ExecutionAlreadyRunningError
        ? error.status
        : undefined,
      causeCode: typeof cause === 'object' && cause !== null
        ? String(Reflect.get(cause, 'code') ?? '')
        : undefined,
      causeMessage: cause instanceof Error ? cause.message : undefined,
    });
  } finally {
    closeDB();
  }
}

void main();
