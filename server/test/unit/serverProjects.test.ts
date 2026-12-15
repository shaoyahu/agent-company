import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { AgentRuntime } from '../../src/agent/runtime.js';
import { createServer } from '../../src/api/server.js';
import { startAgentCompanyServer } from '../../src/bootstrap.js';
import { LLMRegistry } from '../../src/llm/registry.js';
import { ManagerRuntime } from '../../src/manager/runtime.js';
import { Orchestrator } from '../../src/orchestrator/index.js';
import { CustomToolRepo } from '../../src/store/customTools.js';
import { closeDB, getDB } from '../../src/store/db.js';
import { AgentRepo, DepartmentRepo } from '../../src/store/org.js';
import {
  DeliverableRepo,
  MessageRepo,
  ProjectRepo,
  TaskRepo,
} from '../../src/store/repository.js';
import { PermissionPolicyRepo } from '../../src/store/execution.js';
import { WorkflowRepo } from '../../src/store/workflows.js';
import type { AgentConfig, CompanyConfig } from '../../src/types/company.js';
import type { WorkflowGraph } from '../../src/workflows/model.js';
import { cleanupDB, freshDB } from '../helpers/db.js';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  migrateLegacyExecutionSettings,
  startAgentCompanyServer,
} from '../../src/bootstrap.js';
import { createExecutionRuntime } from '../../src/execution/runtime.js';
import {
  ExecutionEventRepo,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
let dbDir = '';
let dbPath = '';
const roots: string[] = [];

function agent(id = 'default-agent'): AgentConfig {
  return {
    id,
    name: '默认 Agent',
    department: '研发',
    role: 'worker',
    llm: 'test-llm',
    systemPrompt: '',
    tools: [],
    enabled: true,
  };
}

function fakeRegistry(enabled = true, requests?: any[][]): LLMRegistry {
  const registry = new LLMRegistry();
  (registry as any).providers.set('test-llm', {
    id: 'test-llm',
    type: 'openai',
    async chat(request: { messages: any[] }) {
      requests?.push(request.messages);
      return {
        text: '任务完成',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
    async *stream() {},
  });
  (registry as any).metadata.set('test-llm', {
    source: 'test',
    enabled,
    model: 'test-model',
    type: 'openai',
  });
  return registry;
}

function graph(): WorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'stage',
        type: 'stage',
        stage: 'implementation',
        name: '实现',
        description: '',
        agentId: '',
        inputNodeIds: ['start'],
        prompt: '完成实现',
      },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-stage', source: 'start', target: 'stage', type: 'default' },
      { id: 'stage-end', source: 'stage', target: 'end', type: 'default' },
    ],
  };
}

async function makeServer(
  agents: AgentConfig[] = [agent()],
  requests?: any[][],
  managerRuntime?: {
    start(projectId: string): Promise<void>;
    onUserMessage(projectId: string): Promise<void>;
  },
  repositoryExecution?: any,
) {
  const companyRoot = mkdtempSync(join(tmpdir(), 'agent-company-project-api-'));
  roots.push(companyRoot);
  const registry = fakeRegistry(true, requests);
  const config: CompanyConfig = {
    name: '测试公司',
    boss: '球球',
    departments: [{ id: '研发', name: '研发', head: '' }],
    agents,
    llm_providers: [],
  };
  const orchestrator = new Orchestrator(
    registry,
    config,
    companyRoot,
    {},
    undefined,
    undefined,
    undefined,
    managerRuntime,
  );
  const server = await createServer({
    orchestrator,
    llmRegistry: registry,
    companyRoot,
    bossName: '球球',
    providerRepo: {} as any,
    configService: {
      agents: () => agents,
      departments: () => config.departments,
      merged: () => config,
    } as any,
    repositoryExecution,
  }, { host: '127.0.0.1', port: 0 });
  return { companyRoot, orchestrator, registry, server };
}

function waitForSocketEvent(
  socket: WebSocket,
  predicate: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', onMessage);
      reject(new Error('等待 WebSocket 事件超时'));
    }, 2_000);
    const onMessage = (data: WebSocket.RawData) => {
      let event: unknown;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (
        typeof event !== 'object'
        || event === null
        || Array.isArray(event)
        || !predicate(event as Record<string, unknown>)
      ) return;
      clearTimeout(timeout);
      socket.off('message', onMessage);
      resolve(event as Record<string, unknown>);
    };
    socket.on('message', onMessage);
  });
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  closeDB();
  ({ dir: dbDir, path: dbPath } = freshDB());
});

after(() => {
  closeDB();
  cleanupDB(dbDir, dbPath);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('GET /api/workflows 返回可删除的标准软件开发流程', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({ method: 'GET', url: '/api/workflows' });
    assert.equal(response.statusCode, 200);
    const workflow = response.json().workflows.find((item: { id: string }) => item.id === 'standard');
    assert.equal(workflow.name, '标准软件开发流程');
    assert.equal(workflow.builtIn, true);
    assert.equal('stages' in workflow, false);
    assert.equal('templates' in workflow, false);
    assert.equal('legacyCompatible' in workflow, false);
  } finally {
    await server.app.close();
  }
});

test('流程 CRUD 使用 Agent 驱动 graph 合约', async () => {
  const { server } = await makeServer();
  try {
    const create = await server.app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { id: 'implementation', name: '实现流程', graph: graph() },
    });
    assert.equal(create.statusCode, 200);
    assert.deepEqual(create.json().workflow.graph, graph());

    const list = await server.app.inject({ method: 'GET', url: '/api/workflows' });
    assert.deepEqual(
      list.json().workflows.find((item: { id: string }) => item.id === 'implementation').graph,
      graph(),
    );

    const remove = await server.app.inject({ method: 'DELETE', url: '/api/workflows/implementation' });
    assert.equal(remove.statusCode, 200);
  } finally {
    await server.app.close();
  }
});

test('更新工具拒绝 null 请求体，不抛出服务端错误', async () => {
  const { server } = await makeServer();
  try {
    new CustomToolRepo().upsert({
      id: 'tool-null-body',
      name: '空请求体回归',
      type: 'prompt',
      description: '',
      config: { template: '你好' },
      enabled: true,
    });

    const response = await server.app.inject({
      method: 'PUT',
      url: '/api/tools/tool-null-body',
      payload: null,
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /请求体必须是对象/);
  } finally {
    await server.app.close();
  }
});

test('更新 Agent 拒绝 null 请求体，不进行空更新', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'PUT',
      url: '/api/agents/default-agent',
      payload: null,
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /请求体必须是对象/);
  } finally {
    await server.app.close();
  }
});

test('创造模式项目将空 Agent 解析为首个可用 Agent 并保存独立快照', async () => {
  const { server } = await makeServer();
  const workflow = new WorkflowRepo().upsert({
    id: 'implementation',
    name: '实现流程',
    graph: graph(),
  });
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '流程项目', workflowId: workflow.id, initialMessage: '实现一个页面' },
    });
    assert.equal(response.statusCode, 200);
    const project = response.json();
    assert.equal(project.metadata.workflowSnapshot.nodes.find((node: { id: string }) => node.id === 'stage').agentId, 'default-agent');
    assert.equal(project.metadata.workflowId, workflow.id);
  } finally {
    await server.app.close();
  }
});

test('创造模式在没有可用 Agent 时返回中文预检错误', async () => {
  const { server } = await makeServer([]);
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '不可执行项目' },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /没有启用且 LLM 可用的默认 Agent/);
  } finally {
    await server.app.close();
  }
});

test('SOLO 项目要求并保存显式 Agent', async () => {
  const { server } = await makeServer();
  try {
    const missing = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '缺 Agent', mode: 'solo' },
    });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error, /必须选择 Agent/);

    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: 'SOLO 项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json().metadata.soloAgentId, 'default-agent');
  } finally {
    await server.app.close();
  }
});

test('POST /api/projects 使用 managerAgentId 创建主理人项目', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const { server } = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start() {},
      async onUserMessage() {},
    },
  );
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: 'canonical 主理人项目',
        initialMessage: '实现契约对齐',
        mode: 'manager',
        managerAgentId: manager.id,
      },
    });

    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().metadata.managerAgentId, manager.id);
  } finally {
    await server.app.close();
  }
});

test('POST /api/projects 拒绝冲突的 managerAgentId 和 agentId', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const legacyManager = agent('legacy-manager');
  legacyManager.role = 'head';
  const started: string[] = [];
  const { server } = await makeServer(
    [manager, legacyManager, agent('worker')],
    undefined,
    {
      async start(projectId) {
        started.push(projectId);
      },
      async onUserMessage() {},
    },
  );
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '冲突主理人项目',
        initialMessage: '不应创建',
        mode: 'manager',
        managerAgentId: manager.id,
        agentId: legacyManager.id,
      },
    });

    assert.equal(response.statusCode, 400, response.body);
    assert.match(response.json().error, /managerAgentId.*agentId.*冲突/);
    assert.equal(new ProjectRepo().list().length, 0);
    assert.deepEqual(started, []);
  } finally {
    await server.app.close();
  }
});

test('creative 和 SOLO 创建的未知基础设施错误保持 500 语义', async () => {
  const { orchestrator, server } = await makeServer();
  orchestrator.createProject = async () => {
    throw new Error('数据库写入失败');
  };
  try {
    for (const payload of [
      { title: 'creative 基础设施失败', mode: 'creative' },
      { title: 'SOLO 基础设施失败', mode: 'solo', agentId: 'default-agent' },
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload,
      });
      assert.equal(response.statusCode, 500);
      assert.match(response.json().error, /数据库写入失败/);
    }
  } finally {
    await server.app.close();
  }
});

test('POST /api/projects 创建主理人元数据并只启动一次主理人运行时', async () => {
  const startedWith: string[] = [];
  const messageCountsAtStart: number[] = [];
  const notifiedWith: string[] = [];
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  const { companyRoot, server } = await makeServer(
    [manager, worker],
    undefined,
    {
      async start(projectId) {
        startedWith.push(projectId);
        messageCountsAtStart.push(
          new MessageRepo().listByProject(projectId)
            .filter(message => message.fromId === 'boss').length,
        );
      },
      async onUserMessage(projectId) {
        notifiedWith.push(projectId);
      },
    },
  );
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '主理人项目',
        initialMessage: '实现登录功能',
        projectDir: companyRoot,
        mode: 'manager',
        agentId: manager.id,
        thinking: false,
        autoApprove: 'prompt',
      },
    });

    assert.equal(response.statusCode, 200, response.body);
    const project = response.json();
    assert.equal(project.metadata.mode, 'manager');
    assert.equal(project.metadata.managerAgentId, manager.id);
    assert.deepEqual(project.metadata.managerRuntime, {
      status: 'idle',
      revision: 0,
      pendingUserInput: false,
    });
    assert.equal(project.metadata.projectDir, realpathSync(companyRoot));
    assert.equal(project.metadata.thinking, false);
    assert.equal(project.metadata.autoApprove, 'prompt');
    assert.equal('workflowSnapshot' in project.metadata, false);
    assert.equal('workflowRuntime' in project.metadata, false);
    assert.deepEqual(startedWith, [project.id]);
    assert.deepEqual(messageCountsAtStart, [1]);
    assert.deepEqual(notifiedWith, []);

    const detail = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}`,
    });
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().tasks, []);
    assert.equal(
      detail.json().messages.filter(
        (message: { fromId: string; content: string }) =>
          message.fromId === 'boss' && message.content === '实现登录功能',
      ).length,
      1,
    );
  } finally {
    await server.app.close();
  }
});

test('POST /api/projects 使用 executionPolicy 初始化项目权限策略并回显 responseMode', async () => {
  const permissionPolicies = new PermissionPolicyRepo();
  const { server } = await makeServer(
    [agent('solo-agent')],
    undefined,
    undefined,
    {
      repositoryManager: {} as any,
      customTools: { list: () => [] },
      permissionPolicies,
      approvals: {} as any,
      events: {} as any,
      artifacts: {} as any,
      executionService: {} as any,
      approvalBroker: {} as any,
    },
  );
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '执行策略项目',
        initialMessage: '先确认再执行',
        mode: 'solo',
        agentId: 'solo-agent',
        executionPolicy: 'confirm',
        responseMode: 'direct',
      },
    });

    assert.equal(response.statusCode, 200, response.body);
    const project = response.json();
    assert.equal(project.metadata.executionPolicy, 'confirm');
    assert.equal(project.metadata.responseMode, 'direct');
    assert.equal(project.metadata.thinking, undefined);
    assert.equal(project.metadata.autoApprove, undefined);

    const decisionByPermission = Object.fromEntries(
      permissionPolicies
        .listByProject(project.id)
        .map(record => [record.permission, record.decision]),
    );
    assert.equal(decisionByPermission['workspace.read'], 'allow');
    assert.equal(decisionByPermission['workspace.write'], 'ask');
    assert.equal(decisionByPermission['command.general'], 'ask');
    assert.equal(decisionByPermission['git.commitManagedBranch'], 'ask');
    assert.equal(decisionByPermission['network.general'], 'ask');
    assert.equal(decisionByPermission['git.remoteWrite'], 'deny');
  } finally {
    await server.app.close();
  }
});

test('主理人创建拒绝缺失、非字符串或空白 initialMessage 且不持久化', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const started: string[] = [];
  const { server } = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start(projectId) {
        started.push(projectId);
      },
      async onUserMessage() {},
    },
  );
  try {
    const payloads: Array<Record<string, unknown>> = [
      { title: '缺少目标', mode: 'manager', agentId: manager.id },
      { title: '空目标', mode: 'manager', agentId: manager.id, initialMessage: '' },
      { title: '空白目标', mode: 'manager', agentId: manager.id, initialMessage: '   ' },
      { title: '非字符串目标', mode: 'manager', agentId: manager.id, initialMessage: null },
    ];
    for (const payload of payloads) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /initialMessage/);
    }
    assert.equal(new ProjectRepo().list().length, 0);
    assert.equal(
      (getDB().prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count,
      0,
    );
    assert.deepEqual(started, []);
  } finally {
    await server.app.close();
  }
});

test('主理人创建在持久化后不等待运行时完成', {
  timeout: 2_000,
}, async () => {
  const createGate = deferred<void>();
  const manager = agent('manager');
  manager.role = 'head';
  const { server } = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start() {
        await createGate.promise;
      },
      async onUserMessage() {},
    },
  );
  try {
    const createPromise = server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '低延迟主理人项目',
        initialMessage: '立即接收',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    const createOutcome = await Promise.race([
      createPromise.then(() => 'accepted' as const),
      new Promise<'blocked'>(resolve =>
        setTimeout(() => resolve('blocked'), 50)
      ),
    ]);
    createGate.resolve();
    const created = await createPromise;
    assert.equal(createOutcome, 'accepted');
    assert.equal(created.statusCode, 200, created.body);
  } finally {
    createGate.resolve();
    await server.app.close();
  }
});

test('/say 等待 pendingUserInput 持久化但不等待主理人决策', {
  timeout: 2_000,
}, async () => {
  const stateWriteGate = deferred<void>();
  const decisionEntered = deferred<void>();
  const decisionGate = deferred<{
    summary: string;
    actions: Array<{ type: 'complete'; content: string }>;
  }>();
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  const projectRepo = new ProjectRepo();
  const runtime = new ManagerRuntime({
    projectRepo,
    taskRepo: new TaskRepo(),
    messageRepo: new MessageRepo(),
    deliverableRepo: new DeliverableRepo(),
    decisionRunner: {
      async decide() {
        decisionEntered.resolve();
        return decisionGate.promise;
      },
    },
    getAgents: () => [manager, worker],
    executeTask: async () => {},
    onRuntimeError: () => {},
  });
  const { orchestrator, server } = await makeServer(
    [manager, worker],
    undefined,
    runtime,
  );
  const project = await orchestrator.createProject({
    title: '持久化用户输入',
    boss: '球球',
    mode: 'manager',
    projectOwnerAgentId: manager.id,
  });
  projectRepo.updateMetadata(project.id, {
    ...project.metadata,
    managerRuntime: {
      ...project.metadata.managerRuntime,
      status: 'waiting_user',
    },
  });
  (runtime as unknown as {
    projectLocks: Map<string, Promise<unknown>>;
  }).projectLocks.set(project.id, stateWriteGate.promise);

  try {
    const sayPromise = server.app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/say`,
      payload: { content: '恢复执行' },
    });
    const beforeStateWrite = await Promise.race([
      sayPromise.then(() => 'accepted' as const),
      new Promise<'waiting'>(resolve =>
        setTimeout(() => resolve('waiting'), 30)
      ),
    ]);
    assert.equal(beforeStateWrite, 'waiting');

    stateWriteGate.resolve();
    const said = await sayPromise;
    assert.equal(said.statusCode, 200, said.body);
    assert.equal(
      projectRepo.get(project.id)?.metadata.managerRuntime.pendingUserInput,
      true,
    );
    await decisionEntered.promise;
    assert.equal(
      projectRepo.get(project.id)?.metadata.managerRuntime.status,
      'deciding',
    );
  } finally {
    stateWriteGate.resolve();
    decisionGate.resolve({
      summary: '完成',
      actions: [{ type: 'complete', content: '恢复完成' }],
    });
    await runtime.close();
    await server.app.close();
  }
});

test('主理人启动拒绝发生在持久化后仍返回成功且不重复项目或消息', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  let starts = 0;
  const { server } = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start() {
        starts += 1;
        throw new Error('主理人后台启动失败');
      },
      async onUserMessage() {},
    },
  );
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '拒绝后仍接受',
        initialMessage: '只持久化一次',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    await new Promise(resolve => setTimeout(resolve, 0));

    const projects = new ProjectRepo().list()
      .filter(project => project.title === '拒绝后仍接受');
    assert.equal(starts, 1);
    assert.equal(projects.length, 1);
    assert.equal(
      new MessageRepo().listByProject(projects[0]!.id)
        .filter(message =>
          message.fromId === 'boss' && message.content === '只持久化一次'
        ).length,
      1,
    );

    const said = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projects[0]!.id}/say`,
      payload: { content: '拒绝也只保存一次' },
    });
    assert.equal(said.statusCode, 200, said.body);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(
      new MessageRepo().listByProject(projects[0]!.id)
        .filter(message =>
          message.fromId === 'boss' && message.content === '拒绝也只保存一次'
        ).length,
      1,
    );
  } finally {
    await server.app.close();
  }
});

test('主理人项目拒绝缺失或禁用的主理人以及无可用执行 Agent', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  const { server } = await makeServer([manager, worker], undefined, {
    async start() {},
    async onUserMessage() {},
  });
  try {
    const missing = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '缺主理人', initialMessage: '开始', mode: 'manager' },
    });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error, /必须选择主理人/);

    manager.enabled = false;
    const disabled = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '禁用主理人',
        initialMessage: '开始',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(disabled.statusCode, 400);
    assert.match(disabled.json().error, /主理人.*不存在或未启用/);

    manager.enabled = true;
    worker.enabled = false;
    const noWorkers = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '无执行 Agent',
        initialMessage: '开始',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(noWorkers.statusCode, 400);
    assert.match(noWorkers.json().error, /至少需要一个可用的执行 Agent/);

    worker.enabled = true;
    worker.llm = '';
    worker.executor = 'cli';
    worker.cliTool = 'missing-cli';
    worker.cliModel = 'test-model';
    const invalidWorker = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '执行器配置失效',
        initialMessage: '开始',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(invalidWorker.statusCode, 400);
    assert.match(
      invalidWorker.json().error,
      /至少需要一个可用的执行 Agent/,
    );
  } finally {
    await server.app.close();
  }
});

test('主理人 CLI 命令不可执行时拒绝创建且不持久化项目', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  manager.llm = '';
  manager.executor = 'cli';
  manager.cliTool = 'missing-manager-command';
  manager.cliModel = 'test-model';
  const started: string[] = [];
  const { server } = await makeServer([manager, agent('worker')], undefined, {
    async start(projectId) {
      started.push(projectId);
    },
    async onUserMessage() {},
  });
  new CustomToolRepo().upsert({
    id: 'missing-manager-command',
    name: 'missing-manager-command',
    type: 'cli',
    description: '命令不存在',
    config: {
      command: '/definitely/missing/manager-cli',
      argsTemplate: '',
      staticModels: ['test-model'],
    },
    enabled: true,
  });
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '不可执行主理人',
        initialMessage: '不能持久化',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /不存在或不可执行/);
    assert.equal(
      new ProjectRepo().list().some(project => project.title === '不可执行主理人'),
      false,
    );
    assert.deepEqual(started, []);
  } finally {
    await server.app.close();
  }
});

test('worker 选择的 CLI 模型不可用时拒绝创建且不持久化项目', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  worker.llm = '';
  worker.executor = 'cli';
  worker.cliTool = 'worker-model-check';
  worker.cliModel = 'removed-model';
  const started: string[] = [];
  const { server } = await makeServer([manager, worker], undefined, {
    async start(projectId) {
      started.push(projectId);
    },
    async onUserMessage() {},
  });
  new CustomToolRepo().upsert({
    id: 'worker-model-check',
    name: 'worker-model-check',
    type: 'cli',
    description: '模型不可用',
    config: {
      command: '/bin/sh',
      argsTemplate: '',
      staticModels: ['available-model'],
    },
    enabled: true,
  });
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '不可用 worker 模型',
        initialMessage: '不能持久化',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /至少需要一个可用的执行 Agent/);
    assert.equal(
      new ProjectRepo().list().some(project => project.title === '不可用 worker 模型'),
      false,
    );
    assert.deepEqual(started, []);
  } finally {
    await server.app.close();
  }
});

test('POST /api/projects/:id/say 只通知一次主理人运行时', async () => {
  const startedWith: string[] = [];
  const notifiedWith: string[] = [];
  const manager = agent('manager');
  manager.role = 'head';
  const context = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start(projectId) {
        startedWith.push(projectId);
      },
      async onUserMessage(projectId) {
        notifiedWith.push(projectId);
      },
    },
  );
  const { server } = context;
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '主理人继续沟通',
        initialMessage: '先实现基础功能',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    const projectId = created.json().id;

    const response = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/say`,
      payload: { content: '补充暗色模式' },
    });

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(startedWith, [projectId]);
    assert.deepEqual(notifiedWith, [projectId]);
    const detail = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
    });
    assert.equal(
      detail.json().messages.filter(
        (message: { fromId: string; content: string }) =>
          message.fromId === 'boss' && message.content === '补充暗色模式',
      ).length,
      1,
    );
  } finally {
    await server.app.close();
  }
});

test('主理人公开消息通过现有 WebSocket message 事件广播且不泄露私有上下文', async () => {
  let orchestrator: Orchestrator;
  const manager = agent('manager');
  manager.role = 'head';
  const context = await makeServer(
    [manager, agent('worker')],
    undefined,
    {
      async start(projectId) {
        const message = new MessageRepo().create({
          id: `manager-public-${projectId}`,
          projectId,
          channel: 'general',
          fromId: manager.id,
          fromName: manager.name,
          fromRole: 'head',
          content: '已拆解并开始执行。',
          type: 'agent',
          mentions: [],
        });
        orchestrator.getEvents().onMessage?.(message);
      },
      async onUserMessage() {},
    },
  );
  orchestrator = context.orchestrator;
  const { server } = context;
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  try {
    await waitForSocketOpen(socket);
    const eventPromise = waitForSocketEvent(
      socket,
      event => event.type === 'message'
        && (event.message as { fromId?: unknown } | undefined)?.fromId === manager.id,
    );
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: 'WebSocket 主理人项目',
        initialMessage: '实现公开进度',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(created.statusCode, 200, created.body);

    const event = await eventPromise;
    assert.equal(event.projectId, created.json().id);
    assert.equal(event.channel, 'general');
    assert.equal(
      (event.message as { content: string }).content,
      '已拆解并开始执行。',
    );
    assert.equal('prompt' in event, false);
    assert.equal('context' in event, false);
    assert.equal('workerOutput' in event, false);
  } finally {
    socket.close();
    await server.app.close();
  }
});

test('真实主理人 worker 执行只在存储保留原文，项目 API 不返回私有字段或 worker 消息', async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  const context = await makeServer(
    [manager, worker],
    undefined,
    {
      async start() {},
      async onUserMessage() {},
    },
  );
  const { companyRoot, orchestrator, registry, server } = context;
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '主理人私有执行',
        initialMessage: '执行敏感任务',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    const projectId = created.json().id as string;
    const taskRepo = new TaskRepo();
    const makeWorkerTask = (id: string, prompt: string) => taskRepo.create({
      id,
      projectId,
      phase: 'dev',
      workflowIteration: 0,
      department: worker.department,
      assignee: worker.id,
      title: `任务 ${id}`,
      prompt,
      status: 'pending',
      inputFiles: [],
      outputFiles: [],
      dependsOn: [],
      attempts: 0,
      maxAttempts: 1,
      cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    });

    const completed = makeWorkerTask(
      'manager-api-private-success',
      '不能出现在项目详情的任务提示',
    );
    await orchestrator.executeTask(completed);
    assert.equal(
      taskRepo.get(completed.id)?.outputSummary,
      '任务完成',
      '真实 AgentRuntime 仍应持久化 worker 结果',
    );

    worker.llm = 'missing-private-provider';
    const failed = makeWorkerTask(
      'manager-api-private-failure',
      '不能出现在项目详情的失败提示',
    );
    await orchestrator.executeTask(failed);
    assert.match(
      taskRepo.get(failed.id)?.error ?? '',
      /不可用的 LLM/,
      '真实 AgentRuntime 仍应持久化 worker 错误',
    );

    worker.llm = 'test-llm';
    const historical = makeWorkerTask(
      'manager-api-historical-worker-message',
      '历史 worker 消息也不能公开',
    );
    await new AgentRuntime(registry, companyRoot).runTask(
      historical,
      worker,
      companyRoot,
    );
    assert.ok(
      new MessageRepo().listByProject(projectId)
        .some(message => message.taskId === historical.id),
      '测试前置条件：数据库中应存在历史 worker 消息',
    );

    const detailResponse = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
    });
    assert.equal(detailResponse.statusCode, 200, detailResponse.body);
    const detail = detailResponse.json();
    assert.equal(detail.tasks.length, 3);
    for (const task of detail.tasks) {
      assert.equal('prompt' in task, false);
      assert.equal('outputSummary' in task, false);
      assert.equal('error' in task, false);
      assert.equal('inputFiles' in task, false);
      assert.equal('outputFiles' in task, false);
    }
    assert.deepEqual(
      detail.messages.map((message: { fromId: string }) => message.fromId),
      ['boss'],
    );

    const messagesResponse = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/messages`,
    });
    assert.equal(messagesResponse.statusCode, 200, messagesResponse.body);
    assert.deepEqual(
      messagesResponse.json().map((message: { fromId: string }) => message.fromId),
      ['boss'],
    );
  } finally {
    await server.app.close();
  }
});

test('项目行缺失时消息接口返回 404 且 WebSocket 丢弃未分类消息和任务', async () => {
  const { orchestrator, server } = await makeServer();
  const projectRepo = new ProjectRepo();
  const taskRepo = new TaskRepo();
  const messageRepo = new MessageRepo();
  const project = projectRepo.create({
    id: 'deleted-manager-project',
    title: '待删除主理人项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {
      mode: 'manager',
      managerAgentId: 'manager',
    },
  });
  const task = taskRepo.create({
    id: 'deleted-manager-task',
    projectId: project.id,
    phase: 'dev',
    workflowIteration: 0,
    department: '研发',
    assignee: 'worker',
    title: '删除竞态任务',
    prompt: '删除后不能广播的 prompt',
    status: 'pending',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });
  const message = messageRepo.create({
    id: 'deleted-manager-message',
    projectId: project.id,
    channel: 'general',
    fromId: 'worker',
    fromName: '执行 Agent',
    fromRole: 'worker',
    content: '删除后不能广播的 worker 原文',
    type: 'agent',
    mentions: [],
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const received: Array<Record<string, unknown>> = [];
  socket.on('message', data => {
    try {
      const event = JSON.parse(data.toString()) as unknown;
      if (typeof event === 'object' && event !== null && !Array.isArray(event)) {
        received.push(event as Record<string, unknown>);
      }
    } catch {}
  });
  try {
    await waitForSocketOpen(socket);
    const db = getDB();
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
    db.pragma('foreign_keys = ON');

    const response = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/messages`,
    });
    assert.equal(response.statusCode, 404);

    orchestrator.getEvents().onTaskUpdate?.(task);
    orchestrator.getEvents().onMessage?.(message);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(
      received.some(event =>
        (event.type === 'task_update'
          && (event.task as { id?: unknown } | undefined)?.id === task.id)
        || (event.type === 'message'
          && (event.message as { id?: unknown } | undefined)?.id === message.id)
      ),
      false,
    );
  } finally {
    socket.close();
    await server.app.close();
  }
});

test('DELETE 主理人项目等待真实 worker 排空后才级联删除', {
  timeout: 5_000,
}, async () => {
  const manager = agent('manager');
  manager.role = 'head';
  const worker = agent('worker');
  const workerEntered = deferred<void>();
  const releaseWorker = deferred<void>();
  const runtimeErrors: unknown[] = [];
  const companyRoot = mkdtempSync(join(tmpdir(), 'manager-delete-api-'));
  roots.push(companyRoot);
  const registry = fakeRegistry();
  (registry as any).providers.set('test-llm', {
    id: 'test-llm',
    type: 'openai',
    async chat() {
      workerEntered.resolve();
      await releaseWorker.promise;
      return {
        text: '删除前完成',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
    async *stream() {},
  });
  const config: CompanyConfig = {
    name: '删除测试公司',
    boss: '球球',
    departments: [{ id: '研发', name: '研发', head: manager.id }],
    agents: [manager, worker],
    llm_providers: [],
  };
  let orchestrator: Orchestrator;
  let decisions = 0;
  const managerRuntime = new ManagerRuntime({
    projectRepo: new ProjectRepo(),
    taskRepo: new TaskRepo(),
    messageRepo: new MessageRepo(),
    deliverableRepo: new DeliverableRepo(),
    decisionRunner: {
      async decide() {
        decisions += 1;
        return decisions === 1
          ? {
              summary: '开始执行',
              actions: [{
                type: 'dispatch',
                clientTaskId: 'delete-worker',
                title: '删除期间运行',
                assignee: worker.id,
                prompt: '完成后才能删除',
                dependsOn: [],
              }],
            }
          : {
              summary: '完成',
              actions: [{ type: 'complete', content: '已完成' }],
            };
      },
    },
    getAgents: () => config.agents,
    executeTask: task => orchestrator.executeTask(task).then(() => undefined),
    onRuntimeError: (_projectId, _taskId, error) => runtimeErrors.push(error),
  });
  orchestrator = new Orchestrator(
    registry,
    config,
    companyRoot,
    {},
    undefined,
    undefined,
    undefined,
    managerRuntime,
  );
  const server = await createServer({
    orchestrator,
    llmRegistry: registry,
    companyRoot,
    bossName: '球球',
    providerRepo: {} as any,
    configService: {
      agents: () => config.agents,
      departments: () => config.departments,
      merged: () => config,
    } as any,
  }, { host: '127.0.0.1', port: 0 });

  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        title: '运行中删除',
        initialMessage: '开始',
        mode: 'manager',
        agentId: manager.id,
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    const projectId = created.json().id as string;
    await workerEntered.promise;

    const deleting = server.app.inject({
      method: 'DELETE',
      url: `/api/projects/${projectId}`,
    });
    const beforeRelease = await Promise.race([
      deleting.then(() => 'deleted' as const),
      new Promise<'waiting'>(resolve =>
        setTimeout(() => resolve('waiting'), 20)
      ),
    ]);
    releaseWorker.resolve();
    const deleted = await deleting;

    assert.equal(beforeRelease, 'waiting');
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.equal(new ProjectRepo().get(projectId), null);
    assert.deepEqual(new TaskRepo().listByProject(projectId), []);
    assert.deepEqual(runtimeErrors, []);
  } finally {
    releaseWorker.resolve();
    await managerRuntime.close();
    await server.app.close();
  }
});

test('创建主理人项目时自动绑定 Git projectDir 并进入受管 worker 执行', {
  timeout: 20_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'manager-auto-bind-data-'));
  const companyRoot = mkdtempSync(join(tmpdir(), 'manager-auto-bind-company-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'manager-auto-bind-project-'));
  roots.push(dataDir, companyRoot, projectDir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  writeFileSync(join(projectDir, 'README.md'), '# 自动绑定测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: projectDir });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: projectDir });

  closeDB();
  getDB(join(dataDir, 'company.db'));
  new DepartmentRepo().upsert({
    id: 'dev',
    name: '研发',
    head: 'manager',
  });
  const dispatched = join(dataDir, 'manager-dispatched');
  const managerScript = join(companyRoot, 'manager-auto-bind-decision.sh');
  const workerScript = join(companyRoot, 'manager-auto-bind-worker.sh');
  writeFileSync(
    managerScript,
    `#!/bin/sh
if [ -f '${dispatched}' ]; then
  printf '%s\n' '{"summary":"自动绑定完成","actions":[{"type":"complete","content":"自动绑定完成"}]}'
else
  touch '${dispatched}'
  printf '%s\n' '{"summary":"派发自动绑定 worker","actions":[{"type":"dispatch","clientTaskId":"auto-bind-worker","title":"自动绑定任务","assignee":"worker","prompt":"写入自动绑定产物","dependsOn":[]}]}'
fi
`,
  );
  writeFileSync(
    workerScript,
    `#!/bin/sh
printf '%s\n' 'worker 已在受管工作区完成' > auto-bind-worker-output.txt
printf '%s\n' 'worker 已在受管工作区完成'
`,
  );
  chmodSync(managerScript, 0o755);
  chmodSync(workerScript, 0o755);
  const toolRepo = new CustomToolRepo();
  toolRepo.upsert({
    id: 'manager-auto-bind-cli',
    name: 'manager-auto-bind-cli',
    type: 'cli',
    description: '自动绑定主理人',
    config: {
      command: managerScript,
      argsTemplate: '',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  toolRepo.upsert({
    id: 'worker-auto-bind-cli',
    name: 'worker-auto-bind-cli',
    type: 'cli',
    description: '自动绑定 worker',
    config: {
      command: workerScript,
      argsTemplate: '',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  const agentRepo = new AgentRepo();
  agentRepo.upsert({
    id: 'manager',
    name: '主理人',
    department: 'dev',
    role: 'head',
    llm: '',
    systemPrompt: '负责自动绑定测试',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-auto-bind-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  agentRepo.upsert({
    id: 'worker',
    name: '执行 Agent',
    department: 'dev',
    role: 'worker',
    llm: '',
    systemPrompt: '负责执行',
    tools: [],
    executor: 'cli',
    cliTool: 'worker-auto-bind-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  closeDB();

  const running = await startAgentCompanyServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    const created = await fetch(`${running.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '自动绑定主理人项目',
        initialMessage: '执行自动绑定任务',
        projectDir,
        mode: 'manager',
        agentId: 'manager',
      }),
    });
    const project = await created.json() as { id: string; error?: string };
    assert.equal(created.status, 200, project.error);

    await waitFor(
      () => new ProjectRepo().get(project.id)?.status === 'done',
      '自动绑定主理人项目未完成',
      10_000,
    );

    const repository = await fetch(
      `${running.origin}/api/projects/${project.id}/repository`,
    );
    assert.equal(repository.status, 200);
    const repositoryBody = await repository.json() as {
      repository: { repositoryRoot: string } | null;
    };
    assert.equal(repositoryBody.repository?.repositoryRoot, realpathSync(projectDir));

    const executions = await fetch(
      `${running.origin}/api/projects/${project.id}/executions`,
    );
    assert.equal(executions.status, 200);
    const executionBody = await executions.json() as {
      executions: Array<{ status: string; reviewStatus: string }>;
    };
    assert.equal(executionBody.executions.length, 1);
    assert.equal(executionBody.executions[0]?.status, 'completed');
    assert.equal(executionBody.executions[0]?.reviewStatus, 'pending');
    assert.equal(existsSync(join(projectDir, 'auto-bind-worker-output.txt')), false);
  } finally {
    await running.close();
  }
});

test('启动恢复后在绑定仓库执行真实主理人 CLI worker 并保留 execution review', {
  timeout: 20_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'manager-recovery-data-'));
  const companyRoot = mkdtempSync(join(tmpdir(), 'manager-recovery-company-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'manager-recovery-project-'));
  roots.push(dataDir, companyRoot, projectDir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  writeFileSync(join(projectDir, 'README.md'), '# 主理人恢复测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: projectDir });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: projectDir });
  closeDB();
  getDB(join(dataDir, 'company.db'));
  new DepartmentRepo().upsert({
    id: 'dev',
    name: '研发',
    head: 'manager',
  });
  const managerMarker = join(dataDir, 'manager-dispatched');
  const managerScript = join(companyRoot, 'manager-decision.sh');
  const workerScript = join(companyRoot, 'manager-worker.sh');
  writeFileSync(
    managerScript,
    `#!/bin/sh
if [ -f '${managerMarker}' ]; then
  printf '%s\n' '{"summary":"恢复完成","actions":[{"type":"complete","content":"恢复完成"}]}'
else
  touch '${managerMarker}'
  printf '%s\n' '{"summary":"派发 worker","actions":[{"type":"dispatch","clientTaskId":"bound-worker","title":"绑定仓库任务","assignee":"worker","prompt":"写入恢复产物","dependsOn":[]}]}'
fi
`,
  );
  writeFileSync(
    workerScript,
    `#!/bin/sh
printf '%s\n' 'worker 已完成' > manager-worker-output.txt
printf '%s\n' 'worker 已完成'
`,
  );
  chmodSync(managerScript, 0o755);
  chmodSync(workerScript, 0o755);
  const toolRepo = new CustomToolRepo();
  toolRepo.upsert({
    id: 'manager-test-cli',
    name: 'manager-test-cli',
    type: 'cli',
    description: '主理人恢复测试',
    config: {
      command: managerScript,
      argsTemplate: '',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  toolRepo.upsert({
    id: 'manager-worker-cli',
    name: 'manager-worker-cli',
    type: 'cli',
    description: '绑定仓库 worker 测试',
    config: {
      command: workerScript,
      argsTemplate: '',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  const agentRepo = new AgentRepo();
  agentRepo.upsert({
    id: 'manager',
    name: '主理人',
    department: 'dev',
    role: 'head',
    llm: '',
    systemPrompt: '负责恢复',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-test-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  agentRepo.upsert({
    id: 'worker',
    name: '执行 Agent',
    department: 'dev',
    role: 'worker',
    llm: '',
    systemPrompt: '负责执行',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-worker-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  new ProjectRepo().create({
    id: 'recover-manager-project',
    title: '恢复主理人项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {
      mode: 'manager',
      managerAgentId: 'manager',
      managerRuntime: {
        status: 'deciding',
        revision: 0,
        pendingUserInput: false,
      },
      projectDir: realpathSync(projectDir),
      thinking: false,
      autoApprove: 'always',
    },
  });
  closeDB();

  const running = await startAgentCompanyServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    await waitFor(
      () => new ProjectRepo().get('recover-manager-project')?.status === 'done',
      '恢复后的主理人项目未完成',
      10_000,
    );
    const detail = await fetch(
      `${running.origin}/api/projects/recover-manager-project`,
    );
    assert.equal(detail.status, 200);
    const body = await detail.json() as {
      project: {
        status: string;
        metadata: {
          managerRuntime: { status: string };
          projectDir?: string;
          thinking?: boolean;
          autoApprove?: string;
        };
      };
      tasks: Array<{
        status: string;
        workflowNodeId?: string;
        outputSummary?: string;
      }>;
      messages: Array<{ fromId: string; content: string }>;
    };
    assert.equal(body.project.status, 'done');
    assert.equal(body.project.metadata.managerRuntime.status, 'completed');
    assert.equal(body.project.metadata.projectDir, realpathSync(projectDir));
    assert.equal(body.project.metadata.thinking, false);
    assert.equal(body.project.metadata.autoApprove, 'always');
    assert.equal(body.tasks.length, 1);
    assert.equal(body.tasks[0]?.status, 'done');
    assert.equal(body.tasks[0]?.workflowNodeId, undefined);
    assert.equal(body.tasks[0]?.outputSummary, undefined);
    assert.match(
      new TaskRepo().listByProject('recover-manager-project')[0]
        ?.outputSummary ?? '',
      /Artifact/,
    );
    assert.equal(
      body.messages.filter(message =>
        message.fromId === 'manager' && message.content === '恢复完成'
      ).length,
      1,
    );

    const executions = await fetch(
      `${running.origin}/api/projects/recover-manager-project/executions`,
    );
    assert.equal(executions.status, 200);
    const executionBody = await executions.json() as {
      executions: Array<{
        id: string;
        status: string;
        reviewStatus: string;
        workflowNodeId?: string;
      }>;
    };
    assert.equal(executionBody.executions.length, 1);
    assert.equal(executionBody.executions[0]?.status, 'completed');
    assert.equal(executionBody.executions[0]?.reviewStatus, 'pending');
    assert.equal(executionBody.executions[0]?.workflowNodeId, undefined);
  } finally {
    await running.close();
  }
});

test('主理人受管 CLI 的 WebSocket 仅广播生命周期元数据且 review 保留完整内容', {
  timeout: 20_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'manager-realtime-data-'));
  const companyRoot = mkdtempSync(join(tmpdir(), 'manager-realtime-company-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'manager-realtime-project-'));
  roots.push(dataDir, companyRoot, projectDir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  writeFileSync(join(projectDir, 'README.md'), '# 主理人实时事件测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: projectDir });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: projectDir });

  closeDB();
  getDB(join(dataDir, 'company.db'));
  new DepartmentRepo().upsert({
    id: 'dev',
    name: '研发',
    head: 'manager',
  });
  const managerWaiting = join(dataDir, 'manager-waiting');
  const releaseManager = join(dataDir, 'release-manager');
  const managerDispatched = join(dataDir, 'manager-dispatched');
  const managerScript = join(companyRoot, 'manager-realtime-decision.sh');
  const workerScript = join(companyRoot, 'manager-realtime-worker.sh');
  writeFileSync(
    managerScript,
    `#!/bin/sh
if [ -f '${managerDispatched}' ]; then
  printf '%s\n' '{"summary":"实时测试完成","actions":[{"type":"complete","content":"实时测试完成"}]}'
else
  touch '${managerWaiting}'
  while [ ! -f '${releaseManager}' ]; do sleep 0.02; done
  touch '${managerDispatched}'
  printf '%s\n' '{"summary":"派发私有任务","actions":[{"type":"dispatch","clientTaskId":"private-worker","title":"私有任务","assignee":"worker","prompt":"绝密 worker prompt","dependsOn":[]}]}'
fi
`,
  );
  writeFileSync(
    workerScript,
    `#!/bin/sh
printf '%s\n' 'worker 私有原始输出'
printf '%s\n' '受管执行完成' > managed-output.txt
`,
  );
  chmodSync(managerScript, 0o755);
  chmodSync(workerScript, 0o755);
  const toolRepo = new CustomToolRepo();
  toolRepo.upsert({
    id: 'manager-realtime-cli',
    name: 'manager-realtime-cli',
    type: 'cli',
    description: '主理人实时测试',
    config: {
      command: managerScript,
      argsTemplate: '',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  toolRepo.upsert({
    id: 'manager-realtime-worker-cli',
    name: 'manager-realtime-worker-cli',
    type: 'cli',
    description: '主理人受管 worker 实时测试',
    config: {
      command: workerScript,
      argsTemplate: '--prompt {prompt:q}',
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  new AgentRepo().upsert({
    id: 'manager',
    name: '主理人',
    department: 'dev',
    role: 'head',
    llm: '',
    systemPrompt: '负责调度',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-realtime-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  new AgentRepo().upsert({
    id: 'worker',
    name: '执行 Agent',
    department: 'dev',
    role: 'worker',
    llm: '',
    systemPrompt: '负责执行',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-realtime-worker-cli',
    cliModel: 'test-model',
    enabled: true,
  });
  closeDB();

  const running = await startAgentCompanyServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    companyRoot,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
  const socketEvents: Array<Record<string, unknown>> = [];
  socket.on('message', data => {
    try {
      const event = JSON.parse(data.toString()) as unknown;
      if (typeof event === 'object' && event !== null && !Array.isArray(event)) {
        socketEvents.push(event as Record<string, unknown>);
      }
    } catch {}
  });
  try {
    await waitForSocketOpen(socket);
    const created = await fetch(`${running.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '主理人实时事件项目',
        initialMessage: '执行一个私有任务',
        projectDir,
        mode: 'manager',
        agentId: 'manager',
      }),
    });
    const project = await created.json() as { id: string; error?: string };
    assert.equal(created.status, 200, project.error);
    await waitFor(
      () => existsSync(managerWaiting),
      '主理人决策未进入等待状态',
      5_000,
    );

    const bound = await fetch(`${running.origin}/api/projects/${project.id}/repository`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(bound.status, 200, await bound.text());
    writeFileSync(releaseManager, 'go\n');

    await waitFor(
      () => new ProjectRepo().get(project.id)?.status === 'done',
      '主理人实时事件项目未完成',
      10_000,
    );
    await new Promise(resolve => setTimeout(resolve, 20));

    const realtimeEvents = socketEvents.filter(event =>
      event.type === 'execution_updated'
      || event.type === 'execution_event'
      || event.type === 'approval_requested'
    );
    assert.ok(realtimeEvents.length > 0, '应收到真实受管 CLI execution 事件');
    for (const event of realtimeEvents) {
      if (event.type === 'execution_event') {
        assert.deepEqual(
          (event.event as { payload?: unknown }).payload,
          {},
          '主理人 execution_event 只能包含生命周期元数据',
        );
      }
      if (event.type === 'approval_requested') {
        assert.deepEqual(
          (event.approval as { operation?: unknown }).operation,
          {},
          '主理人 approval 不能广播操作参数',
        );
      }
    }
    const realtimeJson = JSON.stringify(realtimeEvents);
    assert.doesNotMatch(realtimeJson, /绝密 worker prompt|worker 私有原始输出/);
    assert.doesNotMatch(realtimeJson, /"args"|"stdout"|"stderr"|"error"/);

    const executions = await fetch(
      `${running.origin}/api/projects/${project.id}/executions`,
    );
    assert.equal(executions.status, 200);
    const executionBody = await executions.json() as {
      executions: Array<{ id: string }>;
    };
    assert.equal(executionBody.executions.length, 1);
    const review = await fetch(
      `${running.origin}/api/executions/${executionBody.executions[0]!.id}/events?limit=200`,
    );
    assert.equal(review.status, 200);
    const reviewJson = JSON.stringify(await review.json());
    assert.match(reviewJson, /绝密 worker prompt/);
    assert.match(reviewJson, /worker 私有原始输出/);
  } finally {
    socket.close();
    await running.close();
  }
});

test('Server close 等待主理人 worker 排空后才关闭数据库', {
  timeout: 5_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'manager-close-data-'));
  const companyRoot = mkdtempSync(join(tmpdir(), 'manager-close-company-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'manager-close-project-'));
  roots.push(dataDir, companyRoot, projectDir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  writeFileSync(join(projectDir, 'README.md'), '# 主理人关服测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: projectDir });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: projectDir });
  closeDB();
  getDB(join(dataDir, 'company.db'));
  new DepartmentRepo().upsert({
    id: 'dev',
    name: '研发',
    head: 'manager',
  });
  const toolRepo = new CustomToolRepo();
  toolRepo.upsert({
    id: 'manager-close-decision',
    name: 'manager-close-decision',
    type: 'cli',
    description: '关服测试主理人',
    config: {
      command: '/bin/echo',
      argsTemplate:
        `'{"summary":"开始","actions":[{"type":"dispatch","clientTaskId":"close-worker","title":"关服排空","assignee":"worker","prompt":"等待释放","dependsOn":[]}]}'`,
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  toolRepo.upsert({
    id: 'manager-close-worker',
    name: 'manager-close-worker',
    type: 'cli',
    description: '关服测试 worker',
    config: {
      command: '/bin/sh',
      argsTemplate:
        `-c 'touch "${join(dataDir, 'worker-started')}"; while [ ! -f "${join(dataDir, 'worker-release')}" ]; do sleep 0.01; done; touch "${join(dataDir, 'worker-finished')}"; printf worker-finished'`,
      staticModels: ['test-model'],
      timeoutMs: 5_000,
    },
    enabled: true,
  });
  const agentRepo = new AgentRepo();
  agentRepo.upsert({
    id: 'manager',
    name: '主理人',
    department: 'dev',
    role: 'head',
    llm: '',
    systemPrompt: '',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-close-decision',
    cliModel: 'test-model',
    enabled: true,
  });
  agentRepo.upsert({
    id: 'worker',
    name: '执行 Agent',
    department: 'dev',
    role: 'worker',
    llm: '',
    systemPrompt: '',
    tools: [],
    executor: 'cli',
    cliTool: 'manager-close-worker',
    cliModel: 'test-model',
    enabled: true,
  });
  new ProjectRepo().create({
    id: 'close-manager-project',
    title: '关服排空',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {
      mode: 'manager',
      managerAgentId: 'manager',
      managerRuntime: {
        status: 'idle',
        revision: 0,
        pendingUserInput: false,
      },
      projectDir,
    },
  });
  closeDB();

  const running = await startAgentCompanyServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    companyRoot,
  });
  const releasePath = join(projectDir, 'worker-release');
  const externalReleasePath = join(dataDir, 'worker-release');
  try {
    await waitFor(
      () => existsSync(join(dataDir, 'worker-started')),
      'worker 未开始执行',
      2_000,
    );
    const closing = running.close();
    const beforeRelease = await Promise.race([
      closing.then(() => 'closed' as const),
      new Promise<'waiting'>(resolve =>
        setTimeout(() => resolve('waiting'), 30)
      ),
    ]);
    writeFileSync(externalReleasePath, 'release');
    await closing;
    await waitFor(
      () => existsSync(join(dataDir, 'worker-finished')),
      'worker 未在关服前排空',
      2_000,
    );

    assert.equal(beforeRelease, 'waiting');
  } finally {
    writeFileSync(releasePath, 'release');
    writeFileSync(externalReleasePath, 'release');
    await running.close();
  }
});

test('创建项目拒绝非字符串标题而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: { text: 'bad' }, mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /title/);
  } finally {
    await server.app.close();
  }
});

test('Agent 对话拒绝非法消息角色和内容', async () => {
  const { server } = await makeServer();
  try {
    for (const messages of [
      [null],
      [{ role: 'system', content: '越权指令' }],
      [{ role: 'user', content: { text: '非文本' } }],
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/agents/default-agent/chat',
        payload: { messages },
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /messages/);
    }
  } finally {
    await server.app.close();
  }
});

test('Agent 测试拒绝非字符串 prompt 和 systemPrompt', async () => {
  const { server } = await makeServer();
  try {
    for (const [payload, field] of [
      [{ prompt: { text: 'bad' } }, 'prompt'],
      [{ prompt: 'hello', systemPrompt: { text: 'bad' } }, 'systemPrompt'],
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/agents/default-agent/test',
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, new RegExp(field));
    }
  } finally {
    await server.app.close();
  }
});

test('部门保存拒绝包含非字符串成员的 teams', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/departments',
      payload: {
        id: 'invalid-team-members',
        name: '无效团队',
        teams: ['valid', { id: 'invalid' }],
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /teams/);
  } finally {
    await server.app.close();
  }
});

test('部门保存拒绝非字符串负责人', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/departments',
      payload: {
        id: 'invalid-head',
        name: '无效负责人',
        head: { id: 'bad' },
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /head/);
  } finally {
    await server.app.close();
  }
});

test('Agent 保存拒绝包含非字符串成员的 tools 和 skills', async () => {
  const { server } = await makeServer();
  try {
    for (const payload of [
      { tools: ['read', { name: 'bad' }] },
      { skills: ['planning', { name: 'bad' }] },
    ]) {
      const response = await server.app.inject({
        method: 'PUT',
        url: '/api/agents/default-agent',
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /(tools|skills)/);
    }
  } finally {
    await server.app.close();
  }
});

test('Agent 保存拒绝非字符串文本字段', async () => {
  const { server } = await makeServer();
  try {
    for (const payload of [
      { name: { text: 'bad' } },
      { systemPrompt: { text: 'bad' } },
    ]) {
      const response = await server.app.inject({
        method: 'PUT',
        url: '/api/agents/default-agent',
        payload,
      });
      assert.equal(response.statusCode, 400);
    }
  } finally {
    await server.app.close();
  }
});

test('项目发言拒绝非数组附件而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '附件校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);

    const response = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${created.json().id}/say`,
      payload: { content: '请查看附件', attachments: { name: 'not-an-array' } },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /attachments 必须是数组/);
  } finally {
    await server.app.close();
  }
});

test('项目发言拒绝非字符串内容和频道而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '消息字段校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);
    const projectId = created.json().id;

    for (const payload of [
      { content: { text: 'bad' } },
      { content: '正常文本', channel: { name: 'bad' } },
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/say`,
        payload,
      });
      assert.equal(response.statusCode, 400);
    }
  } finally {
    await server.app.close();
  }
});

test('项目发言把图片附件作为 vision block 传给 SOLO LLM', async () => {
  const requests: any[][] = [];
  const { server } = await makeServer([agent()], requests);
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '图片理解项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);

    const imageData = Buffer.from('fake png bytes').toString('base64');
    const response = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${created.json().id}/say`,
      payload: {
        content: '请描述这张图',
        attachments: [{
          name: 'screen.png',
          size: Buffer.from(imageData, 'base64').length,
          mimeType: 'image/png',
          contentBase64: imageData,
        }],
      },
    });

    assert.equal(response.statusCode, 200);
    const latestRequest = requests.at(-1);
    assert.ok(latestRequest, '应触发 SOLO LLM 回复');
    const latestUser = [...latestRequest].reverse().find((message) => message.role === 'user');
    assert.ok(latestUser, 'LLM 请求应包含用户消息');
    assert.ok(Array.isArray(latestUser.content), '用户消息应使用多模态 content blocks');
    assert.deepEqual(latestUser.content.at(-1), {
      type: 'image',
      data: imageData,
      mimeType: 'image/png',
    });
  } finally {
    await server.app.close();
  }
});

test('完整推进项目拒绝非对象和超范围 maxTicks', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '推进校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);

    for (const payload of [null, { maxTicks: 0 }, { maxTicks: 101 }, { maxTicks: Number.NaN }]) {
      const response = await server.app.inject({
        method: 'POST',
        url: `/api/projects/${created.json().id}/run-to-completion`,
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /maxTicks|请求体/);
    }
  } finally {
    await server.app.close();
  }
});

test('项目消息列表拒绝非法或超范围 limit', async () => {
  const { server } = await makeServer();
  try {
    for (const limit of ['abc', '0', '-1', '1.5', '501']) {
      const response = await server.app.inject({
        method: 'GET',
        url: `/api/projects/missing-project/messages?limit=${limit}`,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /limit/);
    }
  } finally {
    await server.app.close();
  }
});

// ==== 由 feat/local-repo-execution 合并引入的辅助声明 ====
function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function initGitRepository(): { root: string; head: string } {
  const root = makeRoot('agent-company-legacy-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, 'README.md'), '# 旧项目\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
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
    { cwd: root },
  );
  return {
    root,
    head: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
  };
}

function createLegacyProject(
  id: string,
  metadata: Record<string, unknown>,
): void {
  new ProjectRepo().create({
    id,
    title: `旧项目 ${id}`,
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata,
  });
}

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('旧 projectDir 仅在真实 Git 校验后迁移绑定，非 Git 目录保持旧值', async () => {
  const gitRepository = initGitRepository();
  const plainDirectory = makeRoot('agent-company-legacy-plain-');
  createLegacyProject('legacy-git', { projectDir: gitRepository.root });
  createLegacyProject('legacy-plain', { projectDir: plainDirectory });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-company-'),
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(
    runtime.bindings.getByProject('legacy-git')?.repositoryRoot,
    realpathSync(gitRepository.root),
  );
  assert.equal(
    Object.hasOwn(new ProjectRepo().get('legacy-git')!.metadata, 'projectDir'),
    false,
  );
  assert.equal(runtime.bindings.getByProject('legacy-plain'), null);
  assert.equal(
    new ProjectRepo().get('legacy-plain')?.metadata.projectDir,
    plainDirectory,
  );
  assert.equal(
    Object.hasOwn(
      new ProjectRepo().get('legacy-plain')!.metadata,
      'executionMigrationBlockedReason',
    ),
    false,
  );
})

test('真实含外部 filter 的 Git 仓库迁移失败后阻断直连，修复后重新迁移清除阻断', async () => {
  const gitRepository = initGitRepository();
  execFileSync(
    'git',
    ['config', 'filter.unsafe.clean', '/bin/sh -c "cat"'],
    { cwd: gitRepository.root },
  );
  createLegacyProject('legacy-unsafe-git', {
    projectDir: gitRepository.root,
    autoApprove: 'always',
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-unsafe-'),
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(runtime.bindings.getByProject('legacy-unsafe-git'), null);
  const blocked = new ProjectRepo().get('legacy-unsafe-git')!.metadata;
  assert.equal(blocked.projectDir, gitRepository.root);
  assert.match(
    String(blocked.executionMigrationBlockedReason),
    /外部 Git filter/,
  );

  execFileSync(
    'git',
    ['config', '--unset-all', 'filter.unsafe.clean'],
    { cwd: gitRepository.root },
  );
  await migrateLegacyExecutionSettings(runtime);

  assert.ok(runtime.bindings.getByProject('legacy-unsafe-git'));
  const migrated = new ProjectRepo().get('legacy-unsafe-git')!.metadata;
  assert.equal(Object.hasOwn(migrated, 'projectDir'), false);
  assert.equal(Object.hasOwn(migrated, 'autoApprove'), false);
  assert.equal(
    Object.hasOwn(migrated, 'executionMigrationBlockedReason'),
    false,
  );
})

test('旧 autoApprove 显式迁移为独立策略且未知值默认拒绝', async () => {
  const gitRepository = initGitRepository();
  for (const [id, autoApprove] of [
    ['legacy-always', 'always'],
    ['legacy-prompt', 'prompt'],
    ['legacy-never', 'never'],
    ['legacy-invalid', 'unexpected'],
  ] as const) {
    createLegacyProject(id, {
      projectDir: gitRepository.root,
      autoApprove,
    });
  }
  new CustomToolRepo().upsert({
    id: 'publisher',
    name: '发布工具',
    type: 'http',
    description: '',
    config: { url: 'https://example.com/publish' },
    enabled: true,
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-policy-'),
  });
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-always',
    permission: 'git.remoteWrite',
    decision: 'allow',
  });
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-always',
    permission: 'connector.publish:publisher',
    decision: 'allow',
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(
    Object.hasOwn(
      new ProjectRepo().get('legacy-always')!.metadata,
      'autoApprove',
    ),
    false,
  );
  const expected = new Map([
    ['legacy-always', ['allow', 'allow', 'deny']],
    ['legacy-prompt', ['ask', 'ask', 'ask']],
    ['legacy-never', ['deny', 'deny', 'deny']],
    ['legacy-invalid', ['deny', 'deny', 'deny']],
  ]);
  for (const [projectId, decisions] of expected) {
    assert.deepEqual(
      [
        runtime.permissionPolicies.getProject(projectId, 'workspace.write')?.decision,
        runtime.permissionPolicies.getProject(projectId, 'command.general')?.decision,
        runtime.permissionPolicies.getProject(projectId, 'network.general')?.decision,
      ],
      decisions,
    );
    for (const permission of [
      'git.remoteWrite',
      'git.merge',
      'git.destructive',
      'connector.publish:publisher',
    ] as const) {
      assert.equal(
        runtime.permissionPolicies.getProject(projectId, permission)?.decision,
        projectId === 'legacy-always'
          && (
            permission === 'git.remoteWrite'
            || permission === 'connector.publish:publisher'
          )
          ? 'allow'
          : 'deny',
        `${projectId} 的 ${permission} 应保留已有策略或补默认拒绝`,
      );
    }
  }
})

test('重复旧配置迁移不重复绑定或策略，也不覆盖用户已修改策略', async () => {
  const gitRepository = initGitRepository();
  createLegacyProject('legacy-idempotent', {
    projectDir: gitRepository.root,
    autoApprove: 'prompt',
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-idempotent-'),
  });

  await migrateLegacyExecutionSettings(runtime);
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-idempotent',
    permission: 'workspace.write',
    decision: 'deny',
  });
  await migrateLegacyExecutionSettings(runtime);

  assert.equal(runtime.bindings.list().length, 1);
  assert.equal(
    runtime.permissionPolicies.listByProject('legacy-idempotent')
      .filter((item) => item.permission === 'workspace.write').length,
    1,
  );
  assert.equal(
    runtime.permissionPolicies
      .getProject('legacy-idempotent', 'workspace.write')?.decision,
    'deny',
  );
})

test('真实 bootstrap 将遗留 awaiting_approval 运行标记失败并保留 worktree', async () => {
  const dataDir = makeRoot('agent-company-bootstrap-data-');
  const companyRoot = makeRoot('agent-company-bootstrap-company-');
  const gitRepository = initGitRepository();
  closeDB();
  const bootstrapDbPath = join(dataDir, 'company.db');
  getDB(bootstrapDbPath);
  const bootstrapRuntime = createExecutionRuntime({ dataDir, companyRoot });
  createLegacyProject('bootstrap-project', {});
  bootstrapRuntime.bindings.create({
    id: 'bootstrap-binding',
    projectId: 'bootstrap-project',
    repositoryRoot: realpathSync(gitRepository.root),
    repositoryIdentity: 'bootstrap-identity',
  });
  const worktreePath = join(dataDir, 'worktrees', 'bootstrap-project', 'run-1');
  mkdirSync(worktreePath, { recursive: true });
  bootstrapRuntime.runs.create({
    id: 'run-1',
    projectId: 'bootstrap-project',
    agentId: 'agent-1',
    executorId: 'executor-1',
    repositoryBindingId: 'bootstrap-binding',
    idempotencyKey: 'bootstrap:run-1',
    baseCommit: gitRepository.head,
    managedBranch: 'agent/bootstrap-project/run-1',
    worktreePath,
    status: 'awaiting_approval',
    permissionSnapshot: {},
    reviewStatus: 'pending',
  });
  closeDB();

  const server = await startAgentCompanyServer({
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    const run = new ExecutionRunRepo().get('run-1');
    assert.equal(run?.status, 'failed');
    assert.match(run?.error ?? '', /服务重启/);
    assert.equal(realpathSync(run!.worktreePath), realpathSync(worktreePath));
    const statusEvents = new ExecutionEventRepo().list('run-1', 0, 20)
      .filter((event) => event.type === 'status');
    assert.equal(statusEvents.at(-1)?.payload.status, 'failed');
    assert.match(String(statusEvents.at(-1)?.payload.error ?? ''), /服务重启/);
  } finally {
    await server.close();
    closeDB();
    getDB(dbPath);
  }
})
