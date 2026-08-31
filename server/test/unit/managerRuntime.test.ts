import assert from 'node:assert/strict';
import { executionAsyncId } from 'node:async_hooks';
import { after, before, beforeEach, test } from 'node:test';
import { LLMRegistry } from '../../src/llm/registry.js';
import type { ManagerDecisionRunner } from '../../src/manager/decisionRunner.js';
import type { ManagerAction, ManagerDecision } from '../../src/manager/model.js';
import { ManagerRuntime } from '../../src/manager/runtime.js';
import { Orchestrator } from '../../src/orchestrator/index.js';
import { getDB } from '../../src/store/db.js';
import {
  DeliverableRepo,
  MessageRepo,
  ProjectRepo,
  TaskRepo,
} from '../../src/store/repository.js';
import type {
  AgentConfig,
  ChatMessage,
  CompanyConfig,
  Project,
  Task,
} from '../../src/types/company.js';
import { cleanupDB, freshDB } from '../helpers/db.js';

let dir: string;
let path: string;

before(() => {
  ({ dir, path } = freshDB());
});

after(() => {
  cleanupDB(dir, path);
});

beforeEach(() => {
  const projectRepo = new ProjectRepo();
  for (const project of projectRepo.list()) projectRepo.delete(project.id);
});

function managerState(status: Project['metadata']['managerRuntime']['status'] = 'idle') {
  return {
    status,
    revision: 0,
    pendingUserInput: false,
  };
}

function makeProject(
  projectRepo: ProjectRepo,
  status: Project['metadata']['managerRuntime']['status'] = 'idle',
): Project {
  return projectRepo.create({
    id: `project-${Date.now()}-${Math.random()}`,
    title: '状态化主理人项目',
    description: '验证并发调度',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {
      mode: 'manager',
      managerAgentId: 'manager',
      managerRuntime: managerState(status),
    },
  });
}

function makeAgent(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: 'worker',
    name: '执行 Agent',
    department: 'dev',
    role: 'worker',
    llm: 'test-llm',
    systemPrompt: '执行任务',
    tools: [],
    enabled: true,
    maxConcurrent: 1,
    ...overrides,
  };
}

const manager = makeAgent({
  id: 'manager',
  name: '项目主理人',
  role: 'head',
  systemPrompt: '负责项目调度',
});

function dispatch(
  clientTaskId: string,
  assignee: string,
  dependsOn: string[] = [],
): ManagerAction {
  return {
    type: 'dispatch',
    clientTaskId,
    title: clientTaskId,
    assignee,
    prompt: `执行 ${clientTaskId}`,
    dependsOn,
  };
}

function report(content: string): ManagerAction {
  return { type: 'report', content };
}

function complete(content: string): ManagerAction {
  return { type: 'complete', content };
}

function decision(...actions: ManagerAction[]): ManagerDecision {
  return { summary: '测试决策', actions };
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

interface HarnessOptions {
  agents?: AgentConfig[];
  decide?: ManagerDecisionRunner['decide'];
  decisions?: ManagerDecision[];
  executeTask?: (task: Task) => Promise<void>;
  sleep?: (delayMs: number) => Promise<void>;
  createId?: (kind: 'task' | 'message') => string;
  runtimeStatus?: Project['metadata']['managerRuntime']['status'];
  delegateClaim?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const projectRepo = new ProjectRepo();
  const taskRepo = new TaskRepo();
  const messageRepo = new MessageRepo();
  const deliverableRepo = new DeliverableRepo();
  const project = makeProject(projectRepo, options.runtimeStatus);
  const agents = options.agents ?? [
    manager,
    makeAgent({ id: 'frontend-agent', name: '前端 Agent' }),
    makeAgent({ id: 'qa-agent', name: '测试 Agent', department: 'qa' }),
  ];
  const contexts: Parameters<ManagerDecisionRunner['decide']>[0][] = [];
  const queued = [...(options.decisions ?? [])];
  let decisionCalls = 0;
  const executedTasks: Task[] = [];

  const decide: ManagerDecisionRunner['decide'] = async input => {
    contexts.push(input);
    decisionCalls += 1;
    if (options.decide) return options.decide(input);
    const next = queued.shift();
    if (!next) throw new Error('测试未提供下一次主理人决策');
    return next;
  };

  const runtime = new ManagerRuntime({
    projectRepo,
    taskRepo,
    messageRepo,
    deliverableRepo,
    decisionRunner: { decide },
    getAgents: () => agents,
    executeTask: async task => {
      if (options.delegateClaim) {
        executedTasks.push(task);
        await options.executeTask?.(task);
        return;
      }
      assert.equal(
        taskRepo.get(task.id)?.status,
        'pending',
        '执行路径必须接收 pending 任务并自行领取',
      );
      if (!taskRepo.claim(task.id, 'pending', task.attempts)) return;
      const claimed = taskRepo.get(task.id)!;
      executedTasks.push(claimed);
      if (options.executeTask) {
        await options.executeTask(claimed);
        return;
      }
      taskRepo.recordResult(claimed.id, {
        outputSummary: `${claimed.title} 已完成`,
        inputTokens: 1,
        outputTokens: 1,
        durationMs: 1,
      }, claimed.attempts);
    },
    sleep: options.sleep,
    createId: options.createId,
    onRuntimeError: () => {},
  });

  const publicMessages = (): ChatMessage[] =>
    messageRepo.listByChannel(project.id, 'general')
      .filter(message => message.fromId === manager.id);

  return {
    runtime,
    project,
    projectRepo,
    taskRepo,
    messageRepo,
    contexts,
    executedTasks,
    decisionCalls: () => decisionCalls,
    publicMessages,
  };
}

test('并行分派两个独立 worker、公开汇报且不把主理人当 worker', async () => {
  const harness = createHarness({
    decisions: [
      decision(
        dispatch('frontend', 'frontend-agent'),
        dispatch('tests', 'qa-agent'),
        report('实现与测试已并行启动。'),
      ),
      decision(complete('功能已完成。')),
    ],
  });

  await harness.runtime.start(harness.project.id);
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '主理人未在 worker 完成后结束项目',
  );

  assert.deepEqual(
    harness.executedTasks.map(task => task.assignee).sort(),
    ['frontend-agent', 'qa-agent'],
  );
  assert.ok(harness.taskRepo.listByProject(harness.project.id)
    .every(task => task.assignee !== manager.id));
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['实现与测试已并行启动。', '功能已完成。'],
  );
});

test('worker 执行期间用户输入立即置 pending、暂停新启动并进入下一次决策', {
  timeout: 2_000,
}, async () => {
  const firstTaskStarted = deferred<void>();
  const finishFirstTask = deferred<void>();
  let harness: ReturnType<typeof createHarness>;
  harness = createHarness({
    agents: [manager, makeAgent({ id: 'worker', maxConcurrent: 1 })],
    decisions: [
      decision(
        dispatch('first', 'worker'),
        dispatch('not-started-yet', 'worker', ['first']),
      ),
      decision(complete('已按深色主题调整。')),
    ],
    executeTask: async task => {
      firstTaskStarted.resolve();
      await finishFirstTask.promise;
      harness.taskRepo.recordResult(task.id, {
        outputSummary: '首个任务完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    },
  });

  await harness.runtime.start(harness.project.id);
  await firstTaskStarted.promise;
  harness.messageRepo.create({
    id: 'boss-dark-theme',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '改成深色主题',
    type: 'message',
    mentions: [],
  });
  await harness.runtime.onUserMessage(harness.project.id);

  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.pendingUserInput,
    true,
  );
  assert.deepEqual(harness.executedTasks.map(task => task.title), ['first']);

  finishFirstTask.resolve();
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '用户输入后未重新决策',
  );

  assert.equal(
    harness.executedTasks.some(task => task.title === 'not-started-yet'),
    false,
  );
  assert.match(
    harness.contexts.at(-1)!.context.messages.at(-1)!.content,
    /改成深色主题/,
  );
});

test('已完成项目收到新的老板消息后重新激活主理人', async () => {
  const harness = createHarness({
    runtimeStatus: 'completed',
    decisions: [decision(complete('已处理新增需求。'))],
  });
  harness.projectRepo.updateStatus(harness.project.id, 'done', 'done');
  harness.messageRepo.create({
    id: 'boss-after-complete',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '继续处理新增需求',
    type: 'message',
    mentions: [],
  });

  await harness.runtime.onUserMessage(harness.project.id);
  await waitFor(
    () => harness.decisionCalls() === 1,
    '已完成项目收到新消息后未重新决策',
  );

  const project = harness.projectRepo.get(harness.project.id)!;
  assert.equal(project.status, 'done');
  assert.equal(project.metadata.managerRuntime.status, 'completed');
  assert.equal(project.metadata.managerRuntime.revision, 1);
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['已处理新增需求。'],
  );
});

test('worker 失败回到主理人而不把项目标记为 failed', async () => {
  let harness: ReturnType<typeof createHarness>;
  harness = createHarness({
    decisions: [
      decision(dispatch('tests', 'qa-agent')),
      decision(complete('已记录失败并结束。')),
    ],
    executeTask: async () => {
      throw new Error('测试失败');
    },
  });

  await harness.runtime.start(harness.project.id);
  await waitFor(() => harness.decisionCalls() === 2, 'worker 失败后未重新决策');

  assert.notEqual(harness.projectRepo.get(harness.project.id)!.status, 'failed');
  assert.match(harness.contexts.at(-1)!.context.tasks[0]!.error!, /测试失败/);
});

test('把 pending 任务交给 Orchestrator 和 AgentRuntime 领取并执行', {
  timeout: 2_000,
}, async () => {
  const worker = makeAgent({
    id: 'frontend-agent',
    name: '真实执行 Agent',
    llm: 'worker-provider',
    tools: [],
  });
  const agents = [manager, worker];
  const company: CompanyConfig = {
    name: '测试公司',
    boss: '球球',
    departments: [{ id: 'dev', name: '研发', head: manager.id }],
    agents,
    llm_providers: [],
  };
  const registry = new LLMRegistry();
  (registry as any).providers.set('worker-provider', {
    async chat() {
      return {
        text: '真实执行完成',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  });
  (registry as any).metadata.set('worker-provider', {
    source: 'test',
    enabled: true,
    model: 'test-model',
    type: 'openai',
  });
  const orchestrator = new Orchestrator(registry, company, dir);
  const harness = createHarness({
    agents,
    decisions: [
      decision(dispatch('real-worker', worker.id)),
      decision(complete('真实执行链路完成。')),
    ],
    delegateClaim: true,
    executeTask: async task => {
      await orchestrator.executeTask(task);
    },
  });

  await harness.runtime.start(harness.project.id);
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '真实 AgentRuntime 未领取并完成 pending 任务',
  );

  const task = harness.taskRepo.listByProject(harness.project.id)[0]!;
  assert.equal(task.status, 'done');
  assert.equal(task.outputSummary, '真实执行完成');
});

test('决策提交后的调度失败只重试持久化任务，不重新调用主理人', async () => {
  const workerStarted = deferred<void>();
  const finishWorker = deferred<void>();
  let harness: ReturnType<typeof createHarness>;
  const persistedDecision = decision(
    dispatch('persisted-task', 'frontend-agent'),
    report('只提交一次'),
  );
  harness = createHarness({
    decisions: [
      persistedDecision,
      persistedDecision,
      decision(complete('调度完成')),
      decision(complete('调度完成')),
    ],
    sleep: async () => {},
    executeTask: async task => {
      workerStarted.resolve();
      await finishWorker.promise;
      harness.taskRepo.recordResult(task.id, {
        outputSummary: '完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    },
  });
  const listByStatus = harness.taskRepo.listByStatus.bind(harness.taskRepo);
  let schedulingFailures = 0;
  harness.taskRepo.listByStatus = status => {
    if (
      status === 'running'
      && schedulingFailures === 0
      && harness.taskRepo.listByProject(harness.project.id).length > 0
    ) {
      schedulingFailures += 1;
      throw new Error('调度读取临时失败');
    }
    return listByStatus(status);
  };

  await harness.runtime.start(harness.project.id);
  await workerStarted.promise;

  assert.equal(schedulingFailures, 1);
  assert.equal(harness.decisionCalls(), 1);
  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 1);
  assert.equal(harness.publicMessages().length, 1);
  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.revision,
    1,
  );

  finishWorker.resolve();
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '调度恢复后的 worker 未完成项目',
  );
});

test('failure-recording 拒绝不会产生 unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    const harness = createHarness({
      decisions: [decision(dispatch('failure-path', 'frontend-agent'))],
      executeTask: async () => {
        throw new Error('worker 失败');
      },
    });
    harness.taskRepo.recordResult = (() => {
      throw new Error('记录失败也失败');
    }) as TaskRepo['recordResult'];

    await harness.runtime.start(harness.project.id);
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', listener);
  }
});

test('onTaskSettled 拒绝不会产生 unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    let harness: ReturnType<typeof createHarness>;
    harness = createHarness({
      decisions: [decision(dispatch('settled-path', 'frontend-agent'))],
      executeTask: async task => {
        harness.taskRepo.recordResult(task.id, {
          outputSummary: '完成',
          inputTokens: 0,
          outputTokens: 0,
          durationMs: 1,
        }, task.attempts);
      },
    });
    harness.runtime.onTaskSettled = async () => {
      throw new Error('settled 回调失败');
    };

    await harness.runtime.start(harness.project.id);
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', listener);
  }
});

test('决策期间到达的新 boss 消息使旧决策失效并只应用重跑结果', {
  timeout: 2_000,
}, async () => {
  const firstDecisionEntered = deferred<void>();
  const releaseFirstDecision = deferred<ManagerDecision>();
  let calls = 0;
  const harness = createHarness({
    decide: async input => {
      calls += 1;
      if (calls === 1) {
        firstDecisionEntered.resolve();
        return releaseFirstDecision.promise;
      }
      assert.match(input.context.messages.at(-1)!.content, /补充需求/);
      return decision(complete('采用最新需求。'));
    },
  });

  const running = harness.runtime.start(harness.project.id);
  await firstDecisionEntered.promise;
  harness.messageRepo.create({
    id: 'new-boss-message',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '补充需求',
    type: 'message',
    mentions: [],
  });
  const userSignal = harness.runtime.onUserMessage(harness.project.id);
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)!
      .metadata.managerRuntime.pendingUserInput,
    '决策期间未及时持久化 pendingUserInput',
  );
  releaseFirstDecision.resolve(
    decision(dispatch('stale-task', 'frontend-agent'), report('过期汇报')),
  );
  await Promise.all([running, userSignal]);

  assert.equal(calls, 2);
  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 0);
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['采用最新需求。'],
  );
  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.revision,
    1,
  );
});

test('相同 createdAt 的新 boss 消息仍使旧决策失效', {
  timeout: 2_000,
}, async () => {
  const firstDecisionEntered = deferred<void>();
  const releaseFirstDecision = deferred<ManagerDecision>();
  let calls = 0;
  const harness = createHarness({
    decide: async input => {
      calls += 1;
      if (calls === 1) {
        firstDecisionEntered.resolve();
        return releaseFirstDecision.promise;
      }
      assert.equal(input.context.messages.at(-1)!.id, 'same-time-new');
      return decision(complete('采用同毫秒内的最新需求。'));
    },
  });
  harness.messageRepo.create({
    id: 'same-time-old',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '旧需求',
    type: 'message',
    mentions: [],
  });

  const running = harness.runtime.start(harness.project.id);
  await firstDecisionEntered.promise;
  harness.messageRepo.create({
    id: 'same-time-new',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '同毫秒内的新需求',
    type: 'message',
    mentions: [],
  });
  const db = getDB();
  db.prepare(
    `UPDATE messages SET created_at = ? WHERE id IN (?, ?)`,
  ).run(123_456, 'same-time-old', 'same-time-new');
  const userSignal = harness.runtime.onUserMessage(harness.project.id);
  releaseFirstDecision.resolve(
    decision(dispatch('stale-same-time', 'frontend-agent'), report('过期汇报')),
  );

  await Promise.all([running, userSignal]);

  assert.equal(calls, 2);
  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 0);
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['采用同毫秒内的最新需求。'],
  );
});

test('构建决策上下文时读取超过默认分页上限的最新 boss 消息', async () => {
  const harness = createHarness({
    decide: async input => {
      assert.equal(input.context.messages.at(-1)?.id, 'boss-204');
      return decision(complete('读取了最新消息'));
    },
    sleep: async () => {},
  });
  for (let index = 0; index < 205; index += 1) {
    harness.messageRepo.create({
      id: `boss-${index}`,
      projectId: harness.project.id,
      channel: 'general',
      fromId: 'boss',
      fromName: '球球',
      content: `消息 ${index}`,
      type: 'message',
      mentions: [],
    });
  }

  await harness.runtime.start(harness.project.id);

  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.status,
    'completed',
  );
});

test('重复 task-settled 信号不重复决策、建任务或发消息', async () => {
  const finishWorker = deferred<void>();
  let harness: ReturnType<typeof createHarness>;
  harness = createHarness({
    decisions: [
      decision(dispatch('only-once', 'frontend-agent'), report('只汇报一次')),
      decision(complete('完成一次')),
    ],
    executeTask: async task => {
      await finishWorker.promise;
      harness.taskRepo.recordResult(task.id, {
        outputSummary: '完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    },
  });

  await Promise.all([
    harness.runtime.onTaskSettled(harness.project.id),
    harness.runtime.onTaskSettled(harness.project.id),
    harness.runtime.onTaskSettled(harness.project.id),
  ]);
  await waitFor(() => harness.executedTasks.length === 1, 'worker 未启动');

  assert.equal(harness.decisionCalls(), 1);
  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 1);
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['只汇报一次'],
  );

  finishWorker.resolve();
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    'worker 完成后未结束项目',
  );
  assert.equal(harness.decisionCalls(), 2);
  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 1);
});

test('调度 worker 时尊重同一 Agent 在其他项目占用的容量', async () => {
  const harness = createHarness({
    decisions: [
      decision(dispatch('capacity-blocked', 'frontend-agent')),
    ],
    executeTask: async () => {},
  });
  const otherProject = harness.projectRepo.create({
    id: 'other-project',
    title: '其他项目',
    description: '',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  const otherTask = harness.taskRepo.create({
    id: 'other-running-task',
    projectId: otherProject.id,
    phase: 'dev',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'frontend-agent',
    title: '占用容量',
    prompt: '保持运行',
    status: 'pending',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 3,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });
  harness.taskRepo.updateStatus(otherTask.id, 'running');

  await harness.runtime.start(harness.project.id);

  assert.equal(harness.executedTasks.length, 0);
  assert.equal(
    harness.taskRepo.listByProject(harness.project.id)[0]!.status,
    'pending',
  );
});

test('两个 runtime 并发争抢同一 Agent 最后容量时依次各执行一次', async () => {
  const releaseClaim = deferred<void>();
  const started: string[] = [];
  const sharedWorker = makeAgent({
    id: 'frontend-agent',
    name: '共享 Agent',
    maxConcurrent: 1,
  });
  let first: ReturnType<typeof createHarness>;
  let second: ReturnType<typeof createHarness>;
  const execute = (harness: () => ReturnType<typeof createHarness>) =>
    async (task: Task) => {
      started.push(task.id);
      await releaseClaim.promise;
      const owner = harness();
      if (!owner.taskRepo.claim(task.id, 'pending', task.attempts)) return;
      owner.taskRepo.recordResult(task.id, {
        outputSummary: '完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    };
  first = createHarness({
    agents: [manager, sharedWorker],
    decisions: [
      decision(dispatch('first-project-task', sharedWorker.id)),
      decision(complete('第一个项目完成')),
    ],
    delegateClaim: true,
    executeTask: execute(() => first),
  });
  second = createHarness({
    agents: [manager, sharedWorker],
    decisions: [
      decision(dispatch('second-project-task', sharedWorker.id)),
      decision(complete('第二个项目完成')),
    ],
    delegateClaim: true,
    executeTask: execute(() => second),
  });

  await Promise.all([
    first.runtime.start(first.project.id),
    second.runtime.start(second.project.id),
  ]);

  assert.equal(started.length, 1);
  const pendingTasks = [
    ...first.taskRepo.listByProject(first.project.id),
    ...second.taskRepo.listByProject(second.project.id),
  ];
  assert.equal(
    pendingTasks.filter(task => task.status === 'pending').length,
    2,
    '执行器领取前两个任务都应保持 pending',
  );

  releaseClaim.resolve();
  await waitFor(
    () => [
      first.projectRepo.get(first.project.id),
      second.projectRepo.get(second.project.id),
    ].some(project => project?.status === 'done'),
    '获得容量的任务未完成项目',
  );
  await waitFor(
    () => [
      first.projectRepo.get(first.project.id),
      second.projectRepo.get(second.project.id),
    ].every(project => project?.status === 'done'),
    '容量释放后另一个项目未被唤醒并完成',
  );

  assert.equal(started.length, 2);
  assert.equal(new Set(started).size, 2);
  assert.deepEqual(
    [
      ...first.taskRepo.listByProject(first.project.id),
      ...second.taskRepo.listByProject(second.project.id),
    ].map(task => task.status),
    ['done', 'done'],
  );
});

test('executeTask 仅在项目锁和全局调度临界区释放后调用', async () => {
  let harness: ReturnType<typeof createHarness>;
  let schedulingAsyncId: number | undefined;
  let invokedWithProjectLock = true;
  let invokedInSchedulingContext = true;
  harness = createHarness({
    decisions: [
      decision(dispatch('outside-locks', 'frontend-agent')),
      decision(complete('锁外执行完成')),
    ],
    executeTask: async task => {
      invokedWithProjectLock = (
        harness.runtime as unknown as {
          projectLocks: Map<string, Promise<unknown>>;
        }
      ).projectLocks.has(harness.project.id);
      invokedInSchedulingContext = executionAsyncId() === schedulingAsyncId;
      harness.taskRepo.recordResult(task.id, {
        outputSummary: '完成',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    },
  });
  const listByStatus = harness.taskRepo.listByStatus.bind(harness.taskRepo);
  harness.taskRepo.listByStatus = status => {
    if (status === 'running') schedulingAsyncId = executionAsyncId();
    return listByStatus(status);
  };

  await harness.runtime.start(harness.project.id);
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '锁外执行后项目未完成',
  );

  assert.deepEqual(
    { invokedWithProjectLock, invokedInSchedulingContext },
    { invokedWithProjectLock: false, invokedInSchedulingContext: false },
  );
});

test('单次决策在中途写入失败时完整回滚', async () => {
  const harness = createHarness({
    decisions: [
      decision(
        dispatch('one', 'frontend-agent'),
        dispatch('two', 'qa-agent'),
        report('不应出现'),
      ),
      decision(
        dispatch('one', 'frontend-agent'),
        dispatch('two', 'qa-agent'),
        report('不应出现'),
      ),
      decision(
        dispatch('one', 'frontend-agent'),
        dispatch('two', 'qa-agent'),
        report('不应出现'),
      ),
      decision(
        dispatch('one', 'frontend-agent'),
        dispatch('two', 'qa-agent'),
        report('不应出现'),
      ),
    ],
    createId: kind => `${kind}-collision`,
    sleep: async () => {},
  });

  await harness.runtime.start(harness.project.id);

  assert.equal(harness.taskRepo.listByProject(harness.project.id).length, 0);
  assert.equal(harness.publicMessages().length, 0);
  const state = harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime;
  assert.equal(state.revision, 0);
  assert.equal(state.status, 'error');
});

test('主理人失败按 1s/2s/4s 重试并可在第四次成功', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const harness = createHarness({
    decide: async () => {
      attempts += 1;
      if (attempts < 4) throw new Error(`临时失败 ${attempts}`);
      return decision(complete('重试成功'));
    },
    sleep: async delayMs => {
      delays.push(delayMs);
    },
  });

  await harness.runtime.start(harness.project.id);

  assert.equal(attempts, 4);
  assert.deepEqual(delays, [1_000, 2_000, 4_000]);
  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.status,
    'completed',
  );
});

test('自动重试耗尽后暴露 error，manual retry 可恢复', async () => {
  const delays: number[] = [];
  let shouldFail = true;
  let attempts = 0;
  const harness = createHarness({
    decide: async () => {
      attempts += 1;
      if (shouldFail) throw new Error('主理人不可用');
      return decision(complete('手动重试成功'));
    },
    sleep: async delayMs => {
      delays.push(delayMs);
    },
  });

  await harness.runtime.start(harness.project.id);
  let state = harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime;
  assert.equal(attempts, 4);
  assert.equal(state.status, 'error');
  assert.match(state.lastError!, /主理人不可用/);

  harness.messageRepo.create({
    id: 'boss-manual-retry',
    projectId: harness.project.id,
    channel: 'general',
    fromId: 'boss',
    fromName: '球球',
    content: '请重试',
    type: 'message',
    mentions: [],
  });
  await harness.runtime.onUserMessage(harness.project.id);
  state = harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime;
  assert.match(state.lastError!, /主理人不可用/);

  shouldFail = false;
  await harness.runtime.retry(harness.project.id);

  state = harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime;
  assert.equal(attempts, 5);
  assert.equal(state.status, 'completed');
  assert.equal(state.lastError, undefined);
  assert.deepEqual(delays, [1_000, 2_000, 4_000]);
});

test('startDetached 观察顶层拒绝并持久化运行时错误', async () => {
  const runtimeErrors: unknown[] = [];
  const projectRepo = new ProjectRepo();
  const taskRepo = new TaskRepo();
  const messageRepo = new MessageRepo();
  const deliverableRepo = new DeliverableRepo();
  const project = makeProject(projectRepo);
  const updateMetadata = projectRepo.updateMetadata.bind(projectRepo);
  let rejectedErrorWrite = false;
  projectRepo.updateMetadata = (id, metadata) => {
    const state = metadata.managerRuntime as { status?: unknown } | undefined;
    if (state?.status === 'error' && !rejectedErrorWrite) {
      rejectedErrorWrite = true;
      throw new Error('首次错误状态写入失败');
    }
    return updateMetadata(id, metadata);
  };
  const runtime = new ManagerRuntime({
    projectRepo,
    taskRepo,
    messageRepo,
    deliverableRepo,
    decisionRunner: {
      async decide() {
        throw new Error('主理人不可用');
      },
    },
    getAgents: () => [manager, makeAgent({ id: 'worker' })],
    executeTask: async () => {},
    sleep: async () => {},
    onRuntimeError: (_projectId, _taskId, error) => {
      runtimeErrors.push(error);
    },
  });

  runtime.startDetached(project.id);

  await waitFor(
    () => projectRepo.get(project.id)?.metadata.managerRuntime.status === 'error',
    '后台拒绝未持久化为运行时错误',
  );
  const state = projectRepo.get(project.id)!.metadata.managerRuntime;
  assert.equal(rejectedErrorWrite, true);
  assert.match(state.lastError ?? '', /首次错误状态写入失败/);
  assert.deepEqual(runtimeErrors, []);
});

test('stopProject 等待活动决策并阻止决策落库和后续启动', {
  timeout: 2_000,
}, async () => {
  const decisionEntered = deferred<void>();
  const releaseDecision = deferred<ManagerDecision>();
  const harness = createHarness({
    decide: async () => {
      decisionEntered.resolve();
      return releaseDecision.promise;
    },
  });

  const running = harness.runtime.start(harness.project.id);
  await decisionEntered.promise;
  const stopping = harness.runtime.stopProject(harness.project.id);
  const beforeRelease = await Promise.race([
    stopping.then(() => 'stopped' as const),
    new Promise<'waiting'>(resolve =>
      setTimeout(() => resolve('waiting'), 20)
    ),
  ]);
  releaseDecision.resolve(decision(complete('不应提交')));
  await Promise.all([running, stopping]);

  assert.equal(beforeRelease, 'waiting');
  assert.equal(harness.projectRepo.get(harness.project.id)?.status, 'dev');
  assert.deepEqual(harness.publicMessages(), []);
  assert.equal(harness.decisionCalls(), 1);

  await harness.runtime.start(harness.project.id);
  assert.equal(harness.decisionCalls(), 1);
});

test('close 等待活动 worker 收尾并阻止完成回调再次决策', {
  timeout: 2_000,
}, async () => {
  const workerStarted = deferred<void>();
  const releaseWorker = deferred<void>();
  let harness: ReturnType<typeof createHarness>;
  harness = createHarness({
    decisions: [
      decision(dispatch('close-worker', 'frontend-agent')),
      decision(complete('不应再次决策')),
    ],
    executeTask: async task => {
      workerStarted.resolve();
      await releaseWorker.promise;
      harness.taskRepo.recordResult(task.id, {
        outputSummary: 'worker 已排空',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      }, task.attempts);
    },
  });

  await harness.runtime.start(harness.project.id);
  await workerStarted.promise;
  const closing = harness.runtime.close();
  const beforeRelease = await Promise.race([
    closing.then(() => 'closed' as const),
    new Promise<'waiting'>(resolve =>
      setTimeout(() => resolve('waiting'), 20)
    ),
  ]);
  releaseWorker.resolve();
  await closing;

  assert.equal(beforeRelease, 'waiting');
  assert.equal(
    harness.taskRepo.listByProject(harness.project.id)[0]?.status,
    'done',
  );
  assert.equal(harness.decisionCalls(), 1);
  await harness.runtime.start(harness.project.id);
  assert.equal(harness.decisionCalls(), 1);
});

test('recover 将中断状态归一化并且并发调用只恢复一次', async () => {
  let harness: ReturnType<typeof createHarness>;
  harness = createHarness({
    runtimeStatus: 'executing',
    decisions: [decision(complete('恢复完成'))],
  });
  const task = harness.taskRepo.create({
    id: 'interrupted-task',
    projectId: harness.project.id,
    phase: 'dev',
    workflowIteration: 0,
    department: 'dev',
    assignee: 'frontend-agent',
    title: '中断任务',
    prompt: '恢复后继续',
    status: 'pending',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 3,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  });
  harness.taskRepo.updateStatus(task.id, 'running');

  await Promise.all([harness.runtime.recover(), harness.runtime.recover()]);
  await waitFor(
    () => harness.projectRepo.get(harness.project.id)?.status === 'done',
    '恢复后项目未完成',
  );

  assert.equal(
    harness.executedTasks.filter(item => item.id === task.id).length,
    1,
  );
  assert.equal(harness.decisionCalls(), 1);
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['恢复完成'],
  );
});

test('recover 读取已持久化的 pendingUserInput 并恢复 waiting_user 决策', async () => {
  const harness = createHarness({
    runtimeStatus: 'waiting_user',
    decisions: [decision(complete('已恢复用户消息'))],
  });
  harness.projectRepo.updateMetadata(harness.project.id, {
    ...harness.project.metadata,
    managerRuntime: {
      ...harness.project.metadata.managerRuntime,
      status: 'waiting_user',
      pendingUserInput: true,
    },
  });

  await harness.runtime.recover();

  assert.equal(harness.decisionCalls(), 1);
  assert.equal(
    harness.projectRepo.get(harness.project.id)?.metadata.managerRuntime.status,
    'completed',
  );
  assert.deepEqual(
    harness.publicMessages().map(message => message.content),
    ['已恢复用户消息'],
  );
});

test('recover 首次归一化失败后可在下一次调用成功恢复', async () => {
  const harness = createHarness({
    runtimeStatus: 'deciding',
    decisions: [decision(complete('第二次恢复成功'))],
  });
  const updateMetadata = harness.projectRepo.updateMetadata
    .bind(harness.projectRepo);
  let failures = 0;
  harness.projectRepo.updateMetadata = (id, metadata) => {
    if (failures === 0) {
      failures += 1;
      throw new Error('恢复写入临时失败');
    }
    return updateMetadata(id, metadata);
  };

  await assert.rejects(
    harness.runtime.recover(),
    /恢复写入临时失败/,
  );
  await harness.runtime.recover();

  assert.equal(failures, 1);
  assert.equal(harness.decisionCalls(), 1);
  assert.equal(
    harness.projectRepo.get(harness.project.id)!.metadata.managerRuntime.status,
    'completed',
  );
});
