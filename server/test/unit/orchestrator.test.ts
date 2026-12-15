import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { closeDB } from '../../src/store/db.js';
import { freshDB, cleanupDB } from '../helpers/db.js';
import { Orchestrator } from '../../src/orchestrator/index.js';
import { DEFAULT_WORKFLOW } from '../../src/orchestrator/templates.js';
import { LLMRegistry } from '../../src/llm/registry.js';
import { MessageRepo, ProjectRepo, TaskRepo } from '../../src/store/repository.js';
import { WorkflowNodeOutputRepo } from '../../src/store/workflowNodeOutputs.js';
import type {
  CompanyConfig,
  WorkflowDefinition,
} from '../../src/types/company.js';
import type {
  ChatRequest,
  ChatResponse,
  LLMProvider,
} from '../../src/llm/types.js';
import { ExecutionAlreadyRunningError } from '../../src/execution/executionService.js';
import type { AgentRuntimeExecutionDependencies } from '../../src/agent/runtime.js';
import type { WorkflowGraph } from '../../src/workflows/model.js';
import { execFileSync } from 'node:child_process';
import { createExecutionRuntime } from '../../src/execution/runtime.js';
import { CustomToolRepo } from '../../src/store/customTools.js';
import { DeliverableRepo, TaskRepo } from '../../src/store/repository.js';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
let dbDir: string;
let dbPath: string;
let companyRoot: string;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

before(() => {
  ({ dir: dbDir, path: dbPath } = freshDB());
  companyRoot = mkdtempSync(join(tmpdir(), 'orchestrator-test-'));
});

after(() => {
  rmSync(companyRoot, { recursive: true, force: true });
  cleanupDB(dbDir, dbPath);
});

beforeEach(() => {
  const db = new Database(dbPath);
  for (const table of [
    'workflow_node_outputs',
    'messages',
    'agent_status',
    'deliverables',
    'tasks',
    'projects',
    'custom_tools',
    'llm_providers',
    'departments',
    'agents',
  ]) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.close();
});

function makeCompany(): CompanyConfig {
  return {
    name: '测试公司',
    boss: '球球',
    description: '',
    departments: [{ id: 'dev', name: '研发', head: 'a-dev' }],
    agents: [
      {
        id: 'a-dev',
        name: '开发 Agent',
        department: 'dev',
        role: 'worker',
        llm: 'p1',
        systemPrompt: '',
        tools: [],
      },
        {
          id: 'a-cli',
          name: 'CLI 开发 Agent',
          department: 'dev',
          role: 'worker',
          llm: 'p1',
          systemPrompt: '',
          tools: [],
          executor: 'cli',
          cliTool: 'claude-code',
          cliModel: 'test-model',
        },
      {
        id: 'a-judge',
        name: '判断 Agent',
        department: 'dev',
        role: 'worker',
        llm: 'p1',
        systemPrompt: '',
        tools: [],
      },
    ],
    llm_providers: [
      { id: 'p1', type: 'openai', apiKey: 'sk-test', model: 'test-model' } as any,
    ],
  };
}

class ScriptedProvider implements LLMProvider {
  readonly id = 'p1';
  readonly type = 'openai' as const;
  readonly requests: ChatRequest[] = [];

  constructor(private readonly responses: string[]) {}

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request);
    const text = this.responses.shift();
    if (!text) throw new Error('测试 Agent 判断缺少响应');
    return {
      text,
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

    async *stream(): AsyncIterable<never> {
      return;
    }
  }

  function makeManagedExecution(
    over: Partial<AgentRuntimeExecutionDependencies> = {},
  ): AgentRuntimeExecutionDependencies {
    const baseCommit = '1'.repeat(40);
    return {
      repositoryBindings: {
        getByProject: projectId => ({
          id: 'binding-1',
          projectId,
          repositoryRoot: '/repo',
          repositoryIdentity: 'repo-id',
          branch: 'main',
          head: baseCommit,
          dirty: false,
          lockedByExecutions: true,
          executionCount: 2,
          createdAt: 1,
          updatedAt: 1,
        }),
      },
      repositoryManager: {
        inspectRepository: async () => ({
          root: '/repo',
          identity: 'repo-id',
          branch: 'main',
          head: baseCommit,
          dirty: false,
        }),
        createIntegrationWorktree: async (_binding, runId) => ({
          baseCommit,
          managedBranch: `agent/p1/${runId}`,
          worktreePath: `/worktrees/p1/${runId}`,
          sourceBranch: 'main',
          sourceDirty: false,
        }),
      },
      executionService: {
        start: async () => { throw new Error('不应启动执行'); },
        getByIdempotencyKey: (key: string) => {
          const taskId = /^task:([^:]+):attempt:\d+$/.exec(key)?.[1];
          const task = taskId ? new TaskRepo().get(taskId) : null;
          if (!task?.workflowNodeId) return null;
          return {
            id: key,
            projectId: task.projectId,
            workflowNodeId: task.workflowNodeId,
            agentId: task.assignee,
            executorId: 'claude-code',
            repositoryBindingId: 'binding-1',
            idempotencyKey: key,
            baseCommit,
            managedBranch: `agent/${task.projectId}/${task.workflowNodeId}`,
            worktreePath: `/worktrees/${task.projectId}/${task.workflowNodeId}`,
            status: 'completed',
            permissionSnapshot: {},
            reviewStatus: 'pending',
            cleanupStatus: 'pending',
            cleanupBranchHead: null,
            cleanupOwner: null,
            cleanupLeaseUntil: null,
            createdAt: 1,
            updatedAt: 1,
          };
        },
      },
      artifacts: {
        listByExecutionRunAndProject: () => [],
        writeJson: async () => { throw new Error('不应写产物'); },
      },
      ...over,
    };
  }

  function makeOrchestrator(
    responses: string[] = [],
    managedExecution?: AgentRuntimeExecutionDependencies,
    managerRuntime?: {
      start(projectId: string): Promise<void>;
      onUserMessage(projectId: string): Promise<void>;
    },
  ): {
  orchestrator: Orchestrator;
  provider: ScriptedProvider;
} {
  const registry = new LLMRegistry();
  const provider = new ScriptedProvider(responses);
  (registry as any).providers.set('p1', provider);
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  return {
      orchestrator: new Orchestrator(
        registry,
        makeCompany(),
        companyRoot,
        {},
        undefined,
        undefined,
        managedExecution,
        managerRuntime,
      ),
    provider,
  };
}

function workflow(id: string, name: string, graph: WorkflowGraph): WorkflowDefinition {
  return {
    id,
    name,
    description: '',
    graph,
    createdAt: 1,
    updatedAt: 1,
  };
}

function stage(
  id: string,
  name: string,
  agentId = 'a-dev',
  inputNodeIds: string[] = [],
) {
  return {
    id,
    type: 'stage' as const,
    stage: id,
    name,
    description: `${name}说明`,
    agentId,
    inputNodeIds,
    prompt: `${name}提示词`,
  };
}

function makeSingleStageWorkflow(agentId = 'a-dev'): WorkflowDefinition {
  return workflow('single-stage', '单 Agent 阶段', {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      stage('build', '构建功能', agentId),
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-build', source: 'start', target: 'build', type: 'default' },
      { id: 'build-end', source: 'build', target: 'end', type: 'default' },
    ],
  });
}

function makeConditionalWorkflow(): WorkflowDefinition {
  return workflow('conditional', '条件 Agent 判断', {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      stage('prepare', '准备输入'),
      {
        id: 'condition',
        type: 'condition',
        name: '是否继续',
        description: '由判断 Agent 选择出口',
        inputNodeIds: ['prepare'],
      },
      stage('matched', '命中后执行', 'a-dev', ['prepare']),
      { id: 'fallback', type: 'end' },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-prepare', source: 'start', target: 'prepare', type: 'default' },
      { id: 'prepare-condition', source: 'prepare', target: 'condition', type: 'default' },
      {
        id: 'condition-matched',
        source: 'condition',
        target: 'matched',
        type: 'condition',
        condition: {
          type: 'llm_judgment',
          agentId: 'a-judge',
          prompt: '输入满足继续条件时选择命中出口',
          inputNodeIds: ['prepare'],
        },
      },
      { id: 'condition-fallback', source: 'condition', target: 'fallback', type: 'default' },
      { id: 'matched-end', source: 'matched', target: 'end', type: 'default' },
    ],
  });
}

function makeLoopWorkflow(includePreviousDecision = false): WorkflowDefinition {
  return workflow('paired-loop', '配对循环', {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'review-start', type: 'loop_start', loopId: 'review', maxIterations: 3 },
      stage(
        'review-stage',
        '循环评审',
        'a-dev',
        includePreviousDecision ? ['review-end'] : [],
      ),
      {
        id: 'review-end',
        type: 'loop_end',
        loopId: 'review',
        startNodeId: 'review-start',
        name: '循环是否结束',
        description: '由判断 Agent 决定继续或结束',
        inputNodeIds: ['review-stage'],
        exitCondition: {
          type: 'llm_judgment',
          agentId: 'a-judge',
          prompt: '评审完成时决定循环继续或结束',
          inputNodeIds: ['review-stage'],
        },
      },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-loop', source: 'start', target: 'review-start', type: 'default' },
      { id: 'loop-stage', source: 'review-start', target: 'review-stage', type: 'default' },
      { id: 'stage-loop-end', source: 'review-stage', target: 'review-end', type: 'default' },
      { id: 'loop-back', source: 'review-end', target: 'review-start', type: 'loop_back' },
      { id: 'loop-exit', source: 'review-end', target: 'end', type: 'default' },
    ],
  });
}

  function makeParallelWorkflow(agentId = 'a-cli'): WorkflowDefinition {
  return workflow('parallel', '并行流程', {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'split',
        type: 'parallel_split',
        name: '并行开发',
        description: '',
      },
      stage('branch-a', '分支 A', agentId),
      stage('branch-b', '分支 B', agentId),
      {
        id: 'join',
        type: 'parallel_join',
        name: '并行汇合',
        description: '',
      },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-split', source: 'start', target: 'split', type: 'default' },
      { id: 'split-b', source: 'split', target: 'branch-b', type: 'default', sourceHandle: 'parallel-2' },
      { id: 'split-a', source: 'split', target: 'branch-a', type: 'default', sourceHandle: 'parallel-1' },
      { id: 'branch-a-join', source: 'branch-a', target: 'join', type: 'default' },
      { id: 'branch-b-join', source: 'branch-b', target: 'join', type: 'default' },
      { id: 'join-end', source: 'join', target: 'end', type: 'default' },
    ],
  });
}

function holdNewTasks(orchestrator: Orchestrator): void {
  orchestrator.executeTask = async (task) => {
    new TaskRepo().updateStatus(task.id, 'running');
  };
}

async function completeCurrentTask(
  orchestrator: Orchestrator,
  projectId: string,
  outputSummary: string,
  outputFiles: string[] = [],
) {
  const task = new TaskRepo()
    .listByProject(projectId)
    .find((item) => item.status === 'pending' || item.status === 'running');
  assert.ok(task, '缺少当前阶段任务');
  new TaskRepo().recordResult(task.id, {
    outputFiles,
    outputSummary,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  });
  return orchestrator.tick(projectId);
}

async function createLoopProject(
  orchestrator: Orchestrator,
  title: string,
  workflowDefinition = makeLoopWorkflow(),
) {
  const project = await orchestrator.createProject({
    title,
    boss: '球球',
    workflow: workflowDefinition,
  });
  await orchestrator.tick(project.id);
  return project;
}

test('createProject:单 Agent 阶段仅创建一条内部任务', async () => {
  const { orchestrator } = makeOrchestrator();
  const project = await orchestrator.createProject({
    title: '单阶段项目',
    boss: '球球',
    workflow: makeSingleStageWorkflow(),
  });

  const tasks = new TaskRepo().listByProject(project.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.workflowNodeId, 'build');
  assert.equal(tasks[0]?.assignee, 'a-dev');
  assert.match(tasks[0]?.prompt ?? '', /构建功能提示词/);
});

test('createProject:主理人项目保存运行时元数据且不创建流程快照或任务', async () => {
  const { orchestrator } = makeOrchestrator();
  const project = await orchestrator.createProject({
    title: '主理人项目',
    description: '由主理人动态调度',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: 'a-judge',
    projectDir: companyRoot,
    thinking: false,
    autoApprove: 'prompt',
    initialMessage: '完成登录功能',
  });

  assert.deepEqual(project.metadata, {
    mode: 'manager',
    managerAgentId: 'a-judge',
    managerRuntime: {
      status: 'idle',
      revision: 0,
      pendingUserInput: false,
    },
    projectOwnerAgentId: 'a-judge',
    projectDir: companyRoot,
    thinking: false,
    autoApprove: 'prompt',
  });
  assert.deepEqual(new TaskRepo().listByProject(project.id), []);
  assert.deepEqual(new WorkflowNodeOutputRepo().listByProject(project.id), []);
});

test('createProject:主理人项目要求主理人和另一个可执行 Agent', async () => {
  const { orchestrator } = makeOrchestrator();
  await assert.rejects(
    orchestrator.createProject({
      title: '缺主理人',
      boss: '球球',
      mode: 'manager',
    }),
    /必须选择主理人/,
  );

  const registry = new LLMRegistry();
  const company = makeCompany();
  company.agents = [{
    ...company.agents[0]!,
    id: 'only-manager',
    role: 'head',
  }];
  (registry as any).providers.set('p1', new ScriptedProvider([]));
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const noWorkerOrchestrator = new Orchestrator(
    registry,
    company,
    companyRoot,
  );
  await assert.rejects(
    noWorkerOrchestrator.createProject({
      title: '无执行 Agent',
      boss: '球球',
      mode: 'manager',
      projectOwnerAgentId: 'only-manager',
    }),
    /至少需要一个可用的执行 Agent/,
  );

  company.agents.push({
    ...company.agents[0]!,
    id: 'stale-cli-worker',
    name: '失效 CLI Worker',
    role: 'worker',
    llm: '',
    executor: 'cli',
    cliTool: 'missing-cli',
    cliModel: 'test-model',
  });
  await assert.rejects(
    noWorkerOrchestrator.createProject({
      title: '执行器配置失效',
      boss: '球球',
      mode: 'manager',
      projectOwnerAgentId: 'only-manager',
    }),
    /至少需要一个可用的执行 Agent/,
  );
});

test('tick 和用户消息只委托给注入的主理人运行时', async () => {
  const started: string[] = [];
  const notified: string[] = [];
  const { orchestrator } = makeOrchestrator([], undefined, {
    async start(projectId) {
      started.push(projectId);
    },
    async onUserMessage(projectId) {
      notified.push(projectId);
    },
  });
  const project = await orchestrator.createProject({
    title: '主理人调度',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: 'a-judge',
  });

  const ticked = await orchestrator.tick(project.id);
  await orchestrator.notifyManagerUserMessage(project.id);

  assert.equal(ticked.id, project.id);
  assert.deepEqual(started, [project.id]);
  assert.deepEqual(notified, [project.id]);
});

test('主理人 worker 执行不广播包含原始输出的 AgentRuntime 事件', async () => {
  const rawEvents: unknown[] = [];
  const registry = new LLMRegistry();
  const provider = new ScriptedProvider(['worker 原始输出']);
  (registry as any).providers.set('p1', provider);
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const orchestrator = new Orchestrator(
    registry,
    makeCompany(),
    companyRoot,
    {
      onAgentEvent: event => rawEvents.push(event),
    },
  );
  const project = await orchestrator.createProject({
    title: '隐藏 worker 原始输出',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: 'a-judge',
  });
  const task = new TaskRepo().create({
    id: 'manager-private-worker-task',
    projectId: project.id,
    phase: project.phase,
    workflowIteration: 0,
    department: 'dev',
    assignee: 'a-dev',
    title: '执行私有任务',
    prompt: '不要公开原始输出',
    status: 'pending',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });

  await orchestrator.executeTask(task);

  assert.deepEqual(rawEvents, []);
  assert.equal(new TaskRepo().get(task.id)?.outputSummary, 'worker 原始输出');
  assert.deepEqual(new MessageRepo().listByProject(project.id), []);
  assert.equal(
    (orchestrator as unknown as {
      privateAgentTaskIds: Set<string>;
    }).privateAgentTaskIds.has(task.id),
    false,
  );
});

test('已在运行的主理人任务在终态事件后释放私有标记', async () => {
  const rawEvents: unknown[] = [];
  const { orchestrator } = makeOrchestrator();
  orchestrator.bindEvents({
    onAgentEvent: event => rawEvents.push(event),
  });
  const project = await orchestrator.createProject({
    title: '重复运行隐私清理',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: 'a-judge',
  });
  const task = new TaskRepo().create({
    id: 'manager-already-running-private-task',
    projectId: project.id,
    phase: project.phase,
    workflowIteration: 0,
    department: 'dev',
    assignee: 'a-dev',
    title: '观察已有运行',
    prompt: '已有运行终态前保持私有',
    status: 'running',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });
  const internals = orchestrator as unknown as {
    agentRuntime: {
      runTask: () => Promise<never>;
      emit: (event: unknown) => void;
    };
    privateAgentTaskIds: Set<string>;
  };
  internals.agentRuntime.runTask = async () => {
    throw new ExecutionAlreadyRunningError({
      id: 'existing-manager-run',
      status: 'running',
    });
  };

  const signal = await orchestrator.executeTask(task);
  assert.ok(signal instanceof ExecutionAlreadyRunningError);
  assert.equal(internals.privateAgentTaskIds.has(task.id), true);

  internals.agentRuntime.emit({
    type: 'text',
    taskId: task.id,
    text: '仍在运行的私有输出',
  });
  assert.deepEqual(rawEvents, []);
  assert.equal(internals.privateAgentTaskIds.has(task.id), true);

  internals.agentRuntime.emit({
    type: 'done',
    taskId: task.id,
    result: {
      taskId: task.id,
      success: true,
      outputFiles: [],
      outputSummary: '已有运行完成',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 1,
    },
  });
  assert.deepEqual(rawEvents, []);
  assert.equal(internals.privateAgentTaskIds.has(task.id), false);
});

test('主理人任务行和项目行消失后 AgentRuntime 事件仍 fail closed', async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const rawEvents: unknown[] = [];
  const registry = new LLMRegistry();
  (registry as any).providers.set('p1', {
    id: 'p1',
    type: 'openai',
    async chat() {
      entered.resolve();
      await release.promise;
      return {
        text: '删除后的私有输出',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
    async *stream() {},
  });
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const orchestrator = new Orchestrator(
    registry,
    makeCompany(),
    companyRoot,
    {
      onAgentEvent: event => rawEvents.push(event),
    },
  );
  const project = await orchestrator.createProject({
    title: '删除竞态隐私',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: 'a-judge',
  });
  const task = new TaskRepo().create({
    id: 'manager-deleted-private-task',
    projectId: project.id,
    phase: project.phase,
    workflowIteration: 0,
    department: 'dev',
    assignee: 'a-dev',
    title: '删除期间执行',
    prompt: '删除后也不能公开',
    status: 'pending',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });

  const running = orchestrator.executeTask(task);
  await entered.promise;
  new ProjectRepo().delete(project.id);
  release.resolve();
  await running;

  assert.deepEqual(rawEvents, []);
});

test('createProject:内置流程将空 Agent 统一解析为第一个启用 Agent', async () => {
  const { orchestrator } = makeOrchestrator();
  const project = await orchestrator.createProject({
    title: '默认流程项目',
    boss: '球球',
    workflow: DEFAULT_WORKFLOW,
  });
  const snapshot = project.metadata.workflowSnapshot as WorkflowGraph;
  const stages = snapshot.nodes.filter((node) => node.type === 'stage');
  const loopEnd = snapshot.nodes.find((node) => node.type === 'loop_end');

  assert.deepEqual(stages.map((node) => node.agentId), ['a-dev', 'a-dev', 'a-dev', 'a-dev', 'a-dev']);
  assert.equal(loopEnd?.type, 'loop_end');
  if (loopEnd?.type !== 'loop_end') throw new Error('内置流程缺少循环判断节点');
  assert.equal(loopEnd.exitCondition.agentId, 'a-dev');
  assert.equal(new TaskRepo().listByProject(project.id)[0]?.workflowNodeId, 'prd');
});

test('createProject:无启用 Agent 时内置流程在创建前返回中文错误', async () => {
  const registry = new LLMRegistry();
  const company = makeCompany();
  company.agents = [];
  const orchestrator = new Orchestrator(registry, company, companyRoot);

  await assert.rejects(
    orchestrator.createProject({
      title: '未配置 Agent 的默认流程项目',
      boss: '球球',
      workflow: DEFAULT_WORKFLOW,
    }),
    /阶段节点“prd”未选择 Agent，且公司没有启用的 Agent 可作为默认值/,
  );
});

test('tick:条件 Agent 判断命中条件出口并写入控制结果', async () => {
  const { orchestrator, provider } = makeOrchestrator([
    '输入符合继续条件\n[[匹配: 是]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: '条件命中项目',
    boss: '球球',
    workflow: makeConditionalWorkflow(),
  });

  const advanced = await completeCurrentTask(orchestrator, project.id, '准备完成');
  const outputs = new WorkflowNodeOutputRepo().listByProject(project.id);
  const conditionOutput = outputs.find((item) => item.workflowNodeId === 'condition');

  assert.equal(advanced.phase, 'matched');
  assert.equal(provider.requests.length, 1);
  assert.deepEqual(conditionOutput?.controlResult, { type: 'condition', matched: true });
  assert.deepEqual(
    conditionOutput?.inputSnapshot.map((input) => input.outputText),
    ['【准备输入】\n准备完成'],
  );
});

test('tick:条件 Agent 判断未命中时走默认出口', async () => {
  const { orchestrator, provider } = makeOrchestrator([
    '输入不满足继续条件\n[[匹配: 否]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: '条件默认项目',
    boss: '球球',
    workflow: makeConditionalWorkflow(),
  });

  const completed = await completeCurrentTask(orchestrator, project.id, '准备失败');

  assert.equal(completed.status, 'done');
  assert.equal(completed.phase, 'prepare');
  assert.equal(provider.requests.length, 1);
  assert.deepEqual(
    new TaskRepo().listByProject(project.id).map((task) => task.workflowNodeId),
    ['prepare'],
  );
});

test('tick:并行分支同时创建任务并由汇合节点收口到结束', async () => {
    const { orchestrator } = makeOrchestrator([], makeManagedExecution());
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: '并行执行项目',
    boss: '球球',
    workflow: makeParallelWorkflow(),
  });

  await orchestrator.tick(project.id);
  const tasks = new TaskRepo().listByProject(project.id);
  assert.deepEqual(
    tasks.map((task) => [task.workflowNodeId, task.status]).sort(),
    [
      ['branch-a', 'running'],
      ['branch-b', 'running'],
    ],
  );

  new TaskRepo().recordResult(tasks[0]!.id, {
    outputFiles: [],
    outputSummary: '第一个分支完成',
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  });
  const waiting = await orchestrator.tick(project.id);
  assert.equal(waiting.status, 'idea');
  assert.equal(waiting.phase, 'join');

  new TaskRepo().recordResult(tasks[1]!.id, {
    outputFiles: [],
    outputSummary: '第二个分支完成',
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  });
  const completed = await orchestrator.tick(project.id);
  const outputs = new WorkflowNodeOutputRepo().listByProject(project.id);

  assert.equal(completed.status, 'done');
  assert.equal(completed.phase, 'join');
    const joinOutputText = outputs.find((output) => output.workflowNodeId === 'join')?.outputText ?? '';
    assert.match(joinOutputText, /^并行分支已汇合/);
    assert.match(joinOutputText, /集成 worktree：\/worktrees\/p1\//);
  assert.deepEqual(
    outputs
      .filter((output) => output.workflowNodeId.startsWith('branch-'))
      .map((output) => [output.workflowNodeId, output.status])
      .sort(),
    [
      ['branch-a', 'completed'],
      ['branch-b', 'completed'],
    ],
  );
});

  test('tick:并行分支未绑定 Git 仓库时拒绝静默汇合', async () => {
    const { orchestrator } = makeOrchestrator();
    const project = await orchestrator.createProject({
      title: '未绑定并行项目',
      boss: '球球',
      workflow: makeParallelWorkflow(),
    });

    await assert.rejects(
      () => orchestrator.tick(project.id),
      /并行分支执行要求项目先绑定 Git 仓库/,
    );
  });

  test('tick:并行分支拒绝非 CLI Agent 以保证独立 worktree', async () => {
    const { orchestrator } = makeOrchestrator([], makeManagedExecution());
    const project = await orchestrator.createProject({
      title: '非 CLI 并行项目',
      boss: '球球',
      workflow: makeParallelWorkflow('a-dev'),
    });

    await assert.rejects(
      () => orchestrator.tick(project.id),
      /并行分支节点“branch-a”必须使用 CLI Agent/,
    );
  });

  test('tick:并行分支同步完成后同一次推进直接创建集成 worktree', async () => {
    let mergeCalls = 0;
    const { orchestrator } = makeOrchestrator([], makeManagedExecution({
      repositoryManager: {
        inspectRepository: async () => ({
          root: '/repo',
          identity: 'repo-id',
          branch: 'main',
          head: '1'.repeat(40),
          dirty: false,
        }),
        createIntegrationWorktree: async (_binding, runId) => {
          mergeCalls += 1;
          return {
            baseCommit: '1'.repeat(40),
            managedBranch: `agent/p1/${runId}`,
            worktreePath: `/worktrees/p1/${runId}`,
            sourceBranch: 'main',
            sourceDirty: false,
          };
        },
      },
    }));
    orchestrator.executeTask = async (task) => {
      new TaskRepo().updateStatus(task.id, 'running');
      new TaskRepo().recordResult(task.id, {
        outputFiles: [],
        outputSummary: `${task.workflowNodeId} 完成`,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
      });
    };
    const project = await orchestrator.createProject({
      title: '同步并行项目',
      boss: '球球',
      workflow: makeParallelWorkflow(),
    });

    const completed = await orchestrator.tick(project.id);

    assert.equal(completed.status, 'done');
    assert.equal(mergeCalls, 1);
    assert.equal(
      new WorkflowNodeOutputRepo()
        .listByProject(project.id)
        .find((output) => output.workflowNodeId === 'join')
        ?.outputText
        .includes('集成 worktree'),
      true,
    );
  });

  test('tick:并行分支 blocked 时汇合失败且不创建集成 worktree', async () => {
    let mergeCalls = 0;
    const { orchestrator } = makeOrchestrator([], makeManagedExecution({
      repositoryManager: {
        inspectRepository: async () => ({
          root: '/repo',
          identity: 'repo-id',
          branch: 'main',
          head: '1'.repeat(40),
          dirty: false,
        }),
        createIntegrationWorktree: async () => {
          mergeCalls += 1;
          throw new Error('blocked 分支不应汇合');
        },
      },
    }));
    holdNewTasks(orchestrator);
    const project = await orchestrator.createProject({
      title: '阻断并行项目',
      boss: '球球',
      workflow: makeParallelWorkflow(),
    });
    await orchestrator.tick(project.id);
    const tasks = new TaskRepo().listByProject(project.id);
    const blockedTask = tasks.find(task => task.workflowNodeId === 'branch-b');
    assert.ok(blockedTask);
    new TaskRepo().updateStatus(blockedTask.id, 'blocked');

    const blocked = await orchestrator.tick(project.id);
    const joinOutput = new WorkflowNodeOutputRepo()
      .listByProject(project.id)
      .find((output) => output.workflowNodeId === 'join');

    assert.equal(blocked.status, 'failed');
    assert.equal(mergeCalls, 0);
    assert.equal(joinOutput?.status, 'failed');
    assert.match(joinOutput?.error ?? '', /并行分支任务被阻断/);
  });

  test('tick:并行汇合冲突时保留集成 worktree 信息供人工处理', async () => {
    const { ExecutionConflictError } = await import('../../src/execution/domainErrors.js');
    const conflict = new ExecutionConflictError('合并并行分支 parallel-2 失败: 冲突');
    Object.assign(conflict, {
      code: 'PARALLEL_MERGE_CONFLICT',
      sourceHandle: 'parallel-2',
      managedBranch: 'agent/p1/join-conflict',
      worktreePath: '/worktrees/p1/join-conflict',
    });
    const { orchestrator } = makeOrchestrator([], makeManagedExecution({
      repositoryManager: {
        inspectRepository: async () => ({
          root: '/repo',
          identity: 'repo-id',
          branch: 'main',
          head: '1'.repeat(40),
          dirty: false,
        }),
        createIntegrationWorktree: async () => {
          throw conflict;
        },
      },
    }));
    holdNewTasks(orchestrator);
    const project = await orchestrator.createProject({
      title: '冲突并行项目',
      boss: '球球',
      workflow: makeParallelWorkflow(),
    });
    await orchestrator.tick(project.id);
    const tasks = new TaskRepo().listByProject(project.id);
    for (const task of tasks) {
      new TaskRepo().recordResult(task.id, {
        outputFiles: [],
        outputSummary: `${task.workflowNodeId} 完成`,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
      });
    }

    const failed = await orchestrator.tick(project.id);
    const runtime = failed.metadata.workflowRuntime as any;
    const joinOutput = new WorkflowNodeOutputRepo()
      .listByProject(project.id)
      .find((output) => output.workflowNodeId === 'join');

    assert.equal(failed.status, 'failed');
    assert.equal(failed.phase, 'join');
    assert.equal(runtime.parallelGroups.join.integration, undefined);
    assert.equal(runtime.parallelGroups.join.integrationConflict?.worktreePath, '/worktrees/p1/join-conflict');
    assert.equal(runtime.parallelGroups.join.integrationConflict?.managedBranch, 'agent/p1/join-conflict');
    assert.equal(runtime.parallelGroups.join.integrationConflict?.sourceHandle, 'parallel-2');
    assert.match(runtime.parallelGroups.join.integrationConflict?.error ?? '', /合并并行分支 parallel-2 失败/);
    assert.equal(joinOutput?.status, 'failed');
    assert.match(joinOutput?.error ?? '', /合并并行分支 parallel-2 失败/);
  });

test('tick:并行汇合使用分支执行共同 baseCommit 创建集成 worktree', async () => {
  const registry = new LLMRegistry();
  const provider = new ScriptedProvider([]);
  (registry as any).providers.set('p1', provider);
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const oldBase = '1'.repeat(40);
  const movedHead = '2'.repeat(40);
  let receivedBaseCommit = '';
  let receivedBranches: Array<{ sourceHandle: string; managedBranch: string }> = [];
  const managedExecution = {
    repositoryBindings: {
      getByProject: () => ({
        id: 'binding-1',
        projectId: 'p1',
        repositoryRoot: '/repo',
        repositoryIdentity: 'repo-id',
        branch: 'main',
        head: oldBase,
        dirty: false,
        lockedByExecutions: true,
        executionCount: 2,
        createdAt: 1,
        updatedAt: 1,
      }),
    },
    repositoryManager: {
      inspectRepository: async () => ({
        root: '/repo',
        identity: 'repo-id',
        branch: 'main',
        head: movedHead,
        dirty: false,
      }),
      createIntegrationWorktree: async (_binding, _runId, baseCommit, branches) => {
        receivedBaseCommit = baseCommit;
        receivedBranches = branches;
        return {
          baseCommit,
          managedBranch: 'agent/p1/integration-join-run',
          worktreePath: '/worktrees/p1/integration-join-run',
          sourceBranch: 'main',
          sourceDirty: false,
        };
      },
    },
    executionService: {
      start: async () => { throw new Error('不应启动执行'); },
      getByIdempotencyKey: (key: string) => {
        const branch = key.includes('task-a') ? 'agent/p1/branch-a' : 'agent/p1/branch-b';
        return {
          id: key,
          projectId: 'p1',
          workflowNodeId: key.includes('task-a') ? 'branch-a' : 'branch-b',
          agentId: 'a-dev',
          executorId: 'claude-code',
          repositoryBindingId: 'binding-1',
          idempotencyKey: key,
          baseCommit: oldBase,
          managedBranch: branch,
          worktreePath: `/worktrees/p1/${branch.split('/').at(-1)}`,
          status: 'completed',
          permissionSnapshot: {},
          reviewStatus: 'pending',
          cleanupStatus: 'pending',
          cleanupBranchHead: null,
          cleanupOwner: null,
          cleanupLeaseUntil: null,
          createdAt: 1,
          updatedAt: 1,
        };
      },
    },
    artifacts: {
      listByExecutionRunAndProject: () => [],
      writeJson: async () => { throw new Error('不应写产物'); },
    },
  } satisfies AgentRuntimeExecutionDependencies;
  const orchestrator = new Orchestrator(
    registry,
    makeCompany(),
    companyRoot,
    {},
    undefined,
    undefined,
    managedExecution,
  );
  new ProjectRepo().create({
    id: 'p1',
    title: '并行汇合 base 项目',
    boss: '球球',
    status: 'idea',
    phase: 'join',
    metadata: {},
  });
  const tasks = new TaskRepo();
  tasks.create({
    id: 'task-a',
    projectId: 'p1',
    phase: 'branch-a',
    workflowNodeId: 'branch-a',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'a-dev',
    title: '分支 A',
    prompt: '',
    status: 'done',
    inputFiles: [],
    outputFiles: [],
    outputSummary: '',
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });
  tasks.create({
    id: 'task-b',
    projectId: 'p1',
    phase: 'branch-b',
    workflowNodeId: 'branch-b',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'a-dev',
    title: '分支 B',
    prompt: '',
    status: 'done',
    inputFiles: [],
    outputFiles: [],
    outputSummary: '',
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });

  const integration = await (orchestrator as any).createParallelIntegration(
    { id: 'p1' },
    {
      runId: 'join-run',
      splitNodeId: 'split',
      joinNodeId: 'join',
      iteration: 0,
      branches: [
        { sourceHandle: 'parallel-2', nodeId: 'branch-b', runId: 'run-b', taskIds: ['task-b'], status: 'completed' },
        { sourceHandle: 'parallel-1', nodeId: 'branch-a', runId: 'run-a', taskIds: ['task-a'], status: 'completed' },
      ],
    },
  );

  assert.equal(integration?.managedBranch, 'agent/p1/integration-join-run');
  assert.equal(receivedBaseCommit, oldBase);
  assert.deepEqual(receivedBranches.map(branch => branch.sourceHandle), ['parallel-2', 'parallel-1']);
});

test('tick:配对循环判断继续时创建下一轮任务并写入控制结果', async () => {
  const { orchestrator } = makeOrchestrator([
    '继续完善评审结果\n[[循环: 继续]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await createLoopProject(orchestrator, '循环继续项目');

  const advanced = await completeCurrentTask(orchestrator, project.id, '第一轮结果');
  const tasks = new TaskRepo().listByProject(project.id);
  const loopOutput = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .find((item) => item.workflowNodeId === 'review-end' && item.iteration === 0);

  assert.equal(advanced.status, 'idea');
  assert.deepEqual(tasks.map((task) => task.workflowIteration), [0, 1]);
  assert.equal(tasks[1]?.workflowNodeId, 'review-stage');
  assert.deepEqual(loopOutput?.controlResult, { type: 'loop', action: 'continue' });
});

test('tick:配对循环判断结束时走默认出口', async () => {
  const { orchestrator } = makeOrchestrator([
    '评审已完成\n[[循环: 结束]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await createLoopProject(orchestrator, '循环结束项目');

  const completed = await completeCurrentTask(orchestrator, project.id, '第一轮已完成');
  const loopOutput = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .find((item) => item.workflowNodeId === 'review-end');

  assert.equal(completed.status, 'done');
  assert.deepEqual(
    new TaskRepo().listByProject(project.id).map((task) => task.workflowIteration),
    [0],
  );
  assert.deepEqual(loopOutput?.controlResult, { type: 'loop', action: 'end' });
});

test('tick:配对循环达到上限时结束且不创建额外任务', async () => {
  const { orchestrator } = makeOrchestrator([
    '继续\n[[循环: 继续]]',
    '继续\n[[循环: 继续]]',
    '继续\n[[循环: 继续]]',
    '仍请求继续\n[[循环: 继续]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await createLoopProject(orchestrator, '循环上限项目');

  await completeCurrentTask(orchestrator, project.id, '第零轮');
  await completeCurrentTask(orchestrator, project.id, '第一轮');
  await completeCurrentTask(orchestrator, project.id, '第二轮');
  const completed = await completeCurrentTask(orchestrator, project.id, '第三轮');

  assert.equal(completed.status, 'done');
  assert.deepEqual(
    new TaskRepo().listByProject(project.id).map((task) => task.workflowIteration),
    [0, 1, 2, 3],
  );
});

test('tick:循环判断仅接收当前轮次输入', async () => {
  const { orchestrator } = makeOrchestrator([
    '第一轮需要继续\n[[循环: 继续]]',
    '第二轮可以结束\n[[循环: 结束]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await createLoopProject(orchestrator, '循环输入隔离项目');

  await completeCurrentTask(orchestrator, project.id, '第一轮独有输出');
  await completeCurrentTask(orchestrator, project.id, '第二轮独有输出');

  const loopOutputs = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .filter((item) => item.workflowNodeId === 'review-end')
    .sort((left, right) => left.iteration - right.iteration);
  assert.deepEqual(
    loopOutputs.map((item) => item.inputSnapshot[0]?.outputText),
    ['【循环评审】\n第一轮独有输出', '【循环评审】\n第二轮独有输出'],
  );
});

test('tick:循环体首轮忽略判断输入，下一轮接收上一轮判断结论', async () => {
  const { orchestrator } = makeOrchestrator([
    '第一轮需要继续\n[[循环: 继续]]',
    '第二轮可以结束\n[[循环: 结束]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await createLoopProject(
    orchestrator,
    '循环判断反馈输入项目',
    makeLoopWorkflow(true),
  );

  await completeCurrentTask(orchestrator, project.id, '第一轮评审输出');
  const firstRound = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .filter((item) => item.workflowNodeId === 'review-stage')
    .sort((left, right) => left.iteration - right.iteration);
  assert.deepEqual(firstRound[0]?.inputSnapshot, []);

  await completeCurrentTask(orchestrator, project.id, '第二轮评审输出');
  const stageOutputs = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .filter((item) => item.workflowNodeId === 'review-stage')
    .sort((left, right) => left.iteration - right.iteration);
  assert.deepEqual(
    stageOutputs.map((item) => item.inputSnapshot.map((input) => input.outputText)),
    [[], ['节点类型：loop_end\n命中边：loop-back\n原因：第一轮需要继续']],
  );
});

test('tick:内置流程返工轮复用循环外输入并接收上一轮判断结论', async () => {
  const { orchestrator } = makeOrchestrator([
    'QA 存在阻断问题\n[[循环: 继续]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: '内置流程返工输入项目',
    boss: '球球',
    workflow: DEFAULT_WORKFLOW,
  });
  await orchestrator.tick(project.id);

  await completeCurrentTask(orchestrator, project.id, '需求输出');
  await completeCurrentTask(orchestrator, project.id, '方案输出');
  await completeCurrentTask(orchestrator, project.id, '第一轮研发输出');
  await completeCurrentTask(orchestrator, project.id, '第一轮 QA 输出');

  const feedbackInputs = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .filter((item) => item.workflowNodeId === 'development' && item.iteration === 1)
    .flatMap(item => item.inputSnapshot.map(input => input.outputText));
  assert.deepEqual(feedbackInputs, [
    '【需求分析】\n需求输出',
    '【方案设计】\n方案输出',
    '节点类型：loop_end\n命中边：qa-rework-back\n原因：QA 存在阻断问题',
  ]);
});

test('createProject:不可用 Agent 返回中文错误', async () => {
  const { orchestrator } = makeOrchestrator();

  await assert.rejects(
    orchestrator.createProject({
      title: '不可用 Agent 项目',
      boss: '球球',
      workflow: makeSingleStageWorkflow('missing-agent'),
    }),
    /阶段节点“build”引用的 Agent “missing-agent”不存在或未启用/,
  );
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('tick:阶段节点持久化 Artifact ID 并向下游注入有界摘要', async () => {
  const { orchestrator } = makeOrchestrator();
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: 'Artifact 下游输入项目',
    boss: '球球',
    workflow: workflow('artifact-flow', 'Artifact 流程', {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        stage('build', '研发实现'),
        stage('qa', '质量验证', 'a-dev', ['build']),
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-build', source: 'start', target: 'build', type: 'default' },
        { id: 'build-qa', source: 'build', target: 'qa', type: 'default' },
        { id: 'qa-end', source: 'qa', target: 'end', type: 'default' },
      ],
    }),
  });
  const artifacts = new DeliverableRepo();
  artifacts.create({
    id: 'diff-1',
    projectId: project.id,
    type: 'git_diff',
    path: 'projects/p1/artifacts/run-1/git.diff',
    sizeBytes: 1_024,
    metadata: {},
  });
  artifacts.create({
    id: 'test-1',
    projectId: project.id,
    type: 'test_report',
    path: 'projects/p1/artifacts/run-1/test-report.json',
    sizeBytes: 256,
    metadata: { status: 'passed' },
  });
  await orchestrator.tick(project.id);

  await completeCurrentTask(
    orchestrator,
    project.id,
    '实现完成',
    ['artifact:diff-1', 'artifact:test-1'],
  );

  const buildOutput = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .find((item) => item.workflowNodeId === 'build');
  const qaTask = new TaskRepo()
    .listByProject(project.id)
    .find((item) => item.workflowNodeId === 'qa');
  assert.deepEqual(buildOutput?.outputArtifactIds, ['diff-1', 'test-1']);
  assert.match(qaTask?.prompt ?? '', /【代码变更】/);
  assert.match(qaTask?.prompt ?? '', /Artifact: git_diff/);
  assert.match(qaTask?.prompt ?? '', /【测试报告】/);
  assert.match(qaTask?.prompt ?? '', /状态: 通过/);
  assert.ok((qaTask?.prompt.length ?? 0) < 8_000);
  assert.doesNotMatch(qaTask?.prompt ?? '', /diff --git/);
})

test('tick:development 验证失败证据进入 QA 和 loop_end 后触发返工', async () => {
  const { orchestrator } = makeOrchestrator([
    '验证失败，需要返工\n[[循环: 继续]]',
  ]);
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: '验证失败返工项目',
    boss: '球球',
    workflow: DEFAULT_WORKFLOW,
  });
  await orchestrator.tick(project.id);
  await completeCurrentTask(orchestrator, project.id, '需求输出');
  await completeCurrentTask(orchestrator, project.id, '方案输出');

  const development = new TaskRepo()
    .listByProject(project.id)
    .find((task) => task.workflowNodeId === 'development');
  assert.ok(development);
  new DeliverableRepo().create({
    id: 'failed-test-report',
    projectId: project.id,
    taskId: development.id,
    type: 'test_report',
    path: 'projects/p1/artifacts/run-failed/test-report.json',
    metadata: {
      status: 'failed',
      failureSummary: '单元测试失败 1 项',
    },
  });
  new TaskRepo().recordResult(development.id, {
    outputFiles: ['artifact:failed-test-report'],
    outputSummary: '验证失败：单元测试失败 1 项',
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 1,
    error: '验证命令失败',
  });

  await orchestrator.tick(project.id);
  const qa = new TaskRepo()
    .listByProject(project.id)
    .find((task) => task.workflowNodeId === 'qa' && task.workflowIteration === 0);
  assert.ok(qa);
  assert.match(qa.prompt, /验证失败：单元测试失败 1 项/);
  assert.match(qa.prompt, /Artifact: test_report/);
  assert.match(qa.prompt, /状态: 失败/);

  await completeCurrentTask(orchestrator, project.id, 'QA 确认验证失败');
  const rework = new TaskRepo()
    .listByProject(project.id)
    .find((task) => task.workflowNodeId === 'development' && task.workflowIteration === 1);
  assert.ok(rework);
  assert.match(rework.prompt, /验证失败，需要返工/);
})

test('tick:多个上游 Artifact 共用 8 个和 4000 字符总预算', async () => {
  const { orchestrator } = makeOrchestrator();
  holdNewTasks(orchestrator);
  const project = await orchestrator.createProject({
    title: 'Artifact 总预算项目',
    boss: '球球',
    workflow: workflow('artifact-budget', 'Artifact 总预算', {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        stage('source-a', '来源 A'),
        stage('source-b', '来源 B'),
        stage('qa', '质量验证', 'a-dev', ['source-a', 'source-b']),
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-a', source: 'start', target: 'source-a', type: 'default' },
        { id: 'a-b', source: 'source-a', target: 'source-b', type: 'default' },
        { id: 'b-qa', source: 'source-b', target: 'qa', type: 'default' },
        { id: 'qa-end', source: 'qa', target: 'end', type: 'default' },
      ],
    }),
  });
  const artifacts = new DeliverableRepo();
  const artifactIds = Array.from({ length: 12 }, (_, index) => (
    `artifact-${index}-${'x'.repeat(500)}`
  ));
  for (const [index, id] of artifactIds.entries()) {
    artifacts.create({
      id,
      projectId: project.id,
      type: index % 2 === 0 ? 'git_diff' : 'test_report',
      path: `projects/p1/artifacts/run-${index}/${'p'.repeat(280)}`,
      metadata: index % 2 === 0
        ? { changedFileCount: index + 1, additions: index + 2, deletions: index + 3 }
        : { status: 'failed' },
    });
  }
  await orchestrator.tick(project.id);
  await completeCurrentTask(
    orchestrator,
    project.id,
    '来源 A 输出',
    artifactIds.slice(0, 6).map((id) => `artifact:${id}`),
  );
  await completeCurrentTask(
    orchestrator,
    project.id,
    '来源 B 输出',
    artifactIds.slice(6).map((id) => `artifact:${id}`),
  );

  const qa = new TaskRepo()
    .listByProject(project.id)
    .find((task) => task.workflowNodeId === 'qa');
  assert.ok(qa);
  const artifactCount = (qa.prompt.match(/Artifact: /g) ?? []).length;
  assert.ok(artifactCount > 0 && artifactCount <= 8);
  assert.doesNotMatch(qa.prompt, new RegExp(artifactIds[8]!));
  assert.ok(qa.prompt.length <= 4_500, `prompt 长度 ${qa.prompt.length} 超出总预算`);
  assert.match(qa.prompt, /文件数: 1，新增: 2，删除: 3/);
})

test('executeTask:通过 authorizer factory 为 Runtime 注入任务级授权器', async () => {
  const registry = new LLMRegistry();
  const provider = new ScriptedProvider(['未使用']);
  (registry as any).providers.set('p1', provider);
  (registry as any).metadata.set('p1', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const company = makeCompany();
  const factoryCalls: Array<{
    projectId: string;
    taskId: string;
    agentId: string;
  }> = [];
  const authorize = async () => 'allow' as const;
  const orchestrator = new Orchestrator(
    registry,
    company,
    companyRoot,
    {},
    undefined,
    ({ project, task, agent }) => {
      factoryCalls.push({
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      return authorize;
    },
  );
  const project = await orchestrator.createProject({
    title: '授权器注入项目',
    boss: '球球',
    workflow: makeSingleStageWorkflow(),
  });
  const task = new TaskRepo().listByProject(project.id)[0];
  assert.ok(task);
  let receivedAuthorize: unknown;
  (orchestrator as any).agentRuntime.runTask = async (
    _task: unknown,
    _agent: unknown,
    _projectDir: unknown,
    _channel: unknown,
    opts: { authorize?: unknown },
  ) => {
    receivedAuthorize = opts.authorize;
    return {
      taskId: task.id,
      success: true,
      outputFiles: [],
      outputSummary: '完成',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
    };
  };

  await orchestrator.executeTask(task);

  assert.deepEqual(factoryCalls, [{
    projectId: project.id,
    taskId: task.id,
    agentId: 'a-dev',
  }]);
  assert.equal(receivedAuthorize, authorize);
})

test('tick:运行冲突保持节点运行中，外部胜者完成后成功推进且 attempts 不增', async () => {
  const { orchestrator } = makeOrchestrator();
  const project = await orchestrator.createProject({
    title: '跨进程并发项目',
    boss: '球球',
    workflow: makeSingleStageWorkflow(),
  });
  const task = new TaskRepo().listByProject(project.id)[0];
  assert.ok(task);
  const conflict = new ExecutionAlreadyRunningError({
    id: 'run-winner',
    status: 'running',
  });
  (orchestrator as any).agentRuntime = {
    async runTask() {
      new TaskRepo().updateStatus(task.id, 'running');
      throw conflict;
    },
  };

  const waiting = await orchestrator.tick(project.id);
  const runningTask = new TaskRepo().get(task.id);
  const runningOutput = new WorkflowNodeOutputRepo()
    .listByProject(project.id)
    .find((output) => output.workflowNodeId === 'build');
  assert.equal(waiting.status, 'idea');
  assert.equal(runningTask?.status, 'running');
  assert.equal(runningTask?.attempts, 0);
  assert.equal(runningTask?.error, undefined);
  assert.equal(runningOutput?.status, 'running');

  new TaskRepo().recordResult(task.id, {
    outputFiles: [],
    outputSummary: '外部胜者完成',
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 1,
  }, 0);
  const completed = await orchestrator.tick(project.id);
  const completedTask = new TaskRepo().get(task.id);
  assert.equal(completed.status, 'done');
  assert.equal(completedTask?.status, 'done');
  assert.equal(completedTask?.attempts, 0);
  assert.equal(completedTask?.error, undefined);
  assert.equal(
    new WorkflowNodeOutputRepo()
      .listByProject(project.id)
      .filter((output) => output.status === 'failed')
      .length,
    0,
  );

  let lateCalls = 0;
  (orchestrator as any).agentRuntime = {
    async runTask(staleTask: { status: string }) {
      lateCalls += 1;
      assert.equal(staleTask.status, 'pending');
      return {
        taskId: task.id,
        success: true,
        outputFiles: [],
        outputSummary: '外部胜者完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
        executionRunId: 'run-winner',
        artifactIds: [],
      };
    },
  };
  await orchestrator.executeTask(task);
  const afterLateObserver = await orchestrator.tick(project.id);

  assert.equal(lateCalls, 1);
  assert.equal(afterLateObserver.status, 'done');
  assert.equal(new TaskRepo().get(task.id)?.status, 'done');
  assert.equal(new TaskRepo().get(task.id)?.attempts, 0);
  assert.equal(
    new WorkflowNodeOutputRepo()
      .listByProject(project.id)
      .filter((output) => output.status === 'failed')
      .length,
    0,
  );
})

test('未绑定仓库的旧项目继续使用 Agent Company 自有项目目录', async () => {
  const { orchestrator } = makeOrchestrator();
  const project = await orchestrator.createProject({
    title: '未绑定旧项目',
    boss: '球球',
    workflow: makeSingleStageWorkflow(),
  });
  const task = new TaskRepo().listByProject(project.id)[0];
  assert.ok(task);
  const calls: string[] = [];
  (orchestrator as any).agentRuntime.runTask = async (
    currentTask: { id: string },
    _agent: unknown,
    projectDir: string,
  ) => {
    calls.push(projectDir);
    new TaskRepo().recordResult(currentTask.id, {
      outputFiles: [],
      outputSummary: '旧目录执行完成',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 1,
    });
    return {
      taskId: currentTask.id,
      success: true,
      outputFiles: [],
      outputSummary: '旧目录执行完成',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 1,
    };
  };

  await orchestrator.executeTask(task);

  assert.deepEqual(calls, [join(companyRoot, 'projects', project.id)]);
})

test('真实 Git 开发、QA 拒绝和返工创建独立 commit 且源分支不变', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-company-orchestrator-e2e-'));
  try {
    const sourceRoot = join(root, 'source');
    const dataDir = join(root, 'data');
    const artifactRoot = join(root, 'company');
    mkdirSync(sourceRoot);
    mkdirSync(dataDir);
    mkdirSync(artifactRoot);
    execFileSync('git', ['init', '-b', 'main'], { cwd: sourceRoot });
    writeFileSync(join(sourceRoot, 'README.md'), '# 源仓库\n');
    execFileSync('git', ['add', 'README.md'], { cwd: sourceRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=测试用户',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        '初始化',
      ],
      { cwd: sourceRoot },
    );
    execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: sourceRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sourceRoot });
    const sourceBranch = execFileSync(
      'git',
      ['branch', '--show-current'],
      { cwd: sourceRoot, encoding: 'utf8' },
    ).trim();
    const sourceHead = execFileSync(
      'git',
      ['rev-parse', 'HEAD'],
      { cwd: sourceRoot, encoding: 'utf8' },
    ).trim();
    const sourceReadme = readFileSync(join(sourceRoot, 'README.md'), 'utf8');

    const harnessScript = join(root, 'fixture-harness.cjs');
    writeFileSync(harnessScript, [
      "const { mkdirSync, writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const prompt = process.argv.slice(2).join(' ');",
      "mkdirSync(join(process.cwd(), 'src'), { recursive: true });",
      "const revision = prompt.includes('第 1 轮') ? 'revision-2' : 'revision-1';",
      "writeFileSync(join(process.cwd(), 'src', 'feature.txt'), `${revision}\\n`);",
      "process.stdout.write(`已写入 ${revision}\\n`);",
    ].join('\n'));
    const verifyScript = join(root, 'verify.cjs');
    writeFileSync(verifyScript, [
      "const { existsSync, readFileSync } = require('node:fs');",
      "const path = 'src/feature.txt';",
      "if (!existsSync(path) || !/^revision-[12]\\n$/.test(readFileSync(path, 'utf8'))) process.exit(1);",
      "process.stdout.write('fixture verification passed\\n');",
    ].join('\n'));
    new CustomToolRepo().upsert({
      id: 'fixture-harness',
      name: 'fixture-harness',
      type: 'cli',
      description: '只修改夹具仓库中的确定性 Harness',
      config: {
        command: process.execPath,
        argsTemplate: `${harnessScript} {prompt:q}`,
        timeoutMs: 30_000,
      },
      enabled: true,
    });

    const provider = new ScriptedProvider([
      'QA 读取 diff 与测试报告后拒绝：需要返工。',
      'QA 存在阻断问题\n[[循环: 继续]]',
      'QA 读取第二轮证据后通过。',
      '返工已完成\n[[循环: 结束]]',
    ]);
    const registry = new LLMRegistry();
    (registry as any).providers.set('p1', provider);
    (registry as any).metadata.set('p1', {
      source: 'test',
      enabled: true,
      model: 'test-model',
      type: 'openai',
    });
    const runtime = createExecutionRuntime({
      dataDir,
      companyRoot: artifactRoot,
    });
    const company = makeCompany();
    company.agents = [
      {
        ...company.agents[0]!,
        id: 'dev-cli',
        name: '开发 Harness',
        executor: 'cli',
        cliTool: 'fixture-harness',
        cliModel: 'fixture',
      },
      {
        ...company.agents[1]!,
        id: 'qa-agent',
        name: 'QA Agent',
        executor: 'llm',
        cliTool: undefined,
        cliModel: undefined,
      },
    ];
    const orchestrator = new Orchestrator(
      registry,
      company,
      artifactRoot,
      {},
      undefined,
      runtime.authorizerFactory,
      runtime.agentRuntimeDependencies,
    );
    const verificationCommands = [{
      command: process.execPath,
      args: [verifyScript],
      timeoutMs: 30_000,
    }];
    const project = await orchestrator.createProject({
      title: '真实 Git 返工项目',
      boss: '球球',
      workflow: workflow('git-rework', '真实 Git 返工', {
        version: 1,
        nodes: [
          { id: 'start', type: 'start' },
          stage('requirements', '需求确认', 'qa-agent', ['start']),
          { id: 'loop-start', type: 'loop_start', loopId: 'qa-rework', maxIterations: 3 },
          {
            ...stage('development', '研发实现', 'dev-cli', ['requirements', 'loop-end']),
            verificationCommands,
          },
          stage('qa', 'QA 验收', 'qa-agent', ['development']),
          {
            id: 'loop-end',
            type: 'loop_end',
            loopId: 'qa-rework',
            startNodeId: 'loop-start',
            name: 'QA 返工判断',
            description: '',
            inputNodeIds: ['development', 'qa'],
            exitCondition: {
              type: 'llm_judgment',
              agentId: 'qa-agent',
              prompt: '存在问题时继续，否则结束',
              inputNodeIds: ['development', 'qa'],
            },
          },
          { id: 'end', type: 'end' },
        ],
        edges: [
          { id: 'start-requirements', source: 'start', target: 'requirements', type: 'default' },
          { id: 'requirements-loop', source: 'requirements', target: 'loop-start', type: 'default' },
          { id: 'loop-development', source: 'loop-start', target: 'development', type: 'default' },
          { id: 'development-qa', source: 'development', target: 'qa', type: 'default' },
          { id: 'qa-loop-end', source: 'qa', target: 'loop-end', type: 'default' },
          { id: 'loop-rework', source: 'loop-end', target: 'loop-start', type: 'loop_back' },
          { id: 'loop-finish', source: 'loop-end', target: 'end', type: 'default' },
        ],
      }),
      initialMessage: '实现真实文件变更',
    });
    await runtime.repositoryManager.bindProject(project.id, sourceRoot);
    const requirement = new TaskRepo()
      .listByProject(project.id)
      .find((task) => task.workflowNodeId === 'requirements');
    assert.ok(requirement);
    new TaskRepo().recordResult(requirement.id, {
      outputFiles: [],
      outputSummary: '需求节点完成',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 1,
    });

    const completed = await orchestrator.tick(project.id);

    assert.equal(completed.status, 'done');
    const developmentTasks = new TaskRepo()
      .listByProject(project.id)
      .filter((task) => task.workflowNodeId === 'development');
    assert.deepEqual(
      developmentTasks.map((task) => task.workflowIteration),
      [0, 1],
    );
    const runs = runtime.runs.listByProject(project.id);
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.equal(run.status, 'completed');
      assert.match(run.managedBranch, new RegExp(`^agent/${project.id}/`));
      assert.equal(existsSync(run.worktreePath), true);
      assert.equal(
        execFileSync(
          'git',
          ['rev-list', '--count', `${sourceHead}..${run.managedBranch}`],
          { cwd: sourceRoot, encoding: 'utf8' },
        ).trim(),
        '1',
      );
      assert.deepEqual(
        runtime.artifacts.listByExecutionRunAndProject(project.id, run.id)
          .map((artifact) => artifact.type)
          .filter((type) => type === 'git_diff' || type === 'test_report')
          .sort(),
        ['git_diff', 'test_report'],
      );
    }
    const firstRun = runs.find((run) => (
      run.idempotencyKey === `task:${developmentTasks[0]!.id}:attempt:0`
    ));
    const secondRun = runs.find((run) => (
      run.idempotencyKey === `task:${developmentTasks[1]!.id}:attempt:0`
    ));
    assert.ok(firstRun);
    assert.ok(secondRun);
    assert.equal(
      readFileSync(join(firstRun.worktreePath, 'src', 'feature.txt'), 'utf8'),
      'revision-1\n',
    );
    assert.equal(
      readFileSync(join(secondRun.worktreePath, 'src', 'feature.txt'), 'utf8'),
      'revision-2\n',
    );
    assert.equal(
      provider.requests.some((request) => {
        const prompt = JSON.stringify(request.messages);
        return prompt.includes('Artifact: git_diff')
          && prompt.includes('Artifact: test_report');
      }),
      true,
    );
    assert.equal(
      developmentTasks[1]!.prompt.includes('QA 存在阻断问题'),
      true,
    );
    assert.equal(
      execFileSync('git', ['branch', '--show-current'], {
        cwd: sourceRoot,
        encoding: 'utf8',
      }).trim(),
      sourceBranch,
    );
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: sourceRoot,
        encoding: 'utf8',
      }).trim(),
      sourceHead,
    );
    assert.equal(readFileSync(join(sourceRoot, 'README.md'), 'utf8'), sourceReadme);
    assert.equal(existsSync(join(sourceRoot, 'src', 'feature.txt')), false);
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: sourceRoot,
        encoding: 'utf8',
      }),
      '',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})
