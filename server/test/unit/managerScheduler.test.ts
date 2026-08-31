import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectRunnableManagerTasks } from '../../src/manager/scheduler.js';
import type { AgentConfig, Task } from '../../src/types/company.js';

function agent(
  id: string,
  overrides: Partial<AgentConfig> = {},
): AgentConfig {
  return {
    id,
    name: id,
    department: 'engineering',
    role: 'worker',
    llm: 'llm-1',
    systemPrompt: '完成分派的任务',
    tools: [],
    enabled: true,
    ...overrides,
  };
}

function task(
  id: string,
  assignee: string,
  status: Task['status'],
  dependsOn: string[] = [],
  createdAt = 1,
): Task {
  return {
    id,
    projectId: 'project-1',
    phase: 'implementation',
    workflowIteration: 0,
    department: 'engineering',
    assignee,
    title: id,
    prompt: `完成任务 ${id}`,
    status,
    inputFiles: [],
    outputFiles: [],
    dependsOn,
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    createdAt,
  };
}

const pending = (
  id: string,
  assignee: string,
  dependsOn: string[] = [],
  createdAt = 1,
) => task(id, assignee, 'pending', dependsOn, createdAt);

const running = (id: string, assignee: string) =>
  task(id, assignee, 'running');

const done = (id: string, assignee: string) =>
  task(id, assignee, 'done');

const failed = (id: string, assignee: string) =>
  task(id, assignee, 'failed');

test('starts independent workers in parallel and caps each Agent', () => {
  const selected = selectRunnableManagerTasks({
    tasks: [
      pending('a1', 'agent-a'),
      pending('a2', 'agent-a'),
      pending('b1', 'agent-b'),
      running('a0', 'agent-a'),
    ],
    agents: [
      agent('agent-a', { maxConcurrent: 2 }),
      agent('agent-b', { maxConcurrent: 1 }),
    ],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected.map(item => item.id), ['a1', 'b1']);
});

test('requires all dependencies done and never schedules the manager', () => {
  const selected = selectRunnableManagerTasks({
    tasks: [
      pending('blocked', 'agent-a', ['failed-dep']),
      pending('self', 'manager'),
      failed('failed-dep', 'agent-b'),
    ],
    agents: [agent('agent-a'), agent('manager')],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected, []);
});

test('selects deterministically by creation time then task id without mutating input', () => {
  const tasks = [
    pending('z-last', 'agent-a', [], 3),
    pending('z-tie', 'agent-a', [], 2),
    pending('a-tie', 'agent-a', [], 2),
  ];
  const originalOrder = tasks.map(item => item.id);

  const selected = selectRunnableManagerTasks({
    tasks,
    agents: [agent('agent-a', { maxConcurrent: 3 })],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected.map(item => item.id), ['a-tie', 'z-tie', 'z-last']);
  assert.deepEqual(tasks.map(item => item.id), originalOrder);
});

test('counts running tasks and selections against default per-Agent capacity', () => {
  const selected = selectRunnableManagerTasks({
    tasks: [
      pending('default-first', 'default-agent'),
      pending('default-second', 'default-agent'),
      pending('busy-pending', 'busy-agent'),
      running('busy-running', 'busy-agent'),
      pending('clamped-first', 'clamped-agent'),
      pending('clamped-second', 'clamped-agent'),
    ],
    agents: [
      agent('default-agent'),
      agent('busy-agent'),
      agent('clamped-agent', { maxConcurrent: 0 }),
    ],
    managerAgentId: 'manager',
  });

  assert.deepEqual(
    selected.map(item => item.id),
    ['clamped-first', 'default-first'],
  );
});

test('does not select tasks assigned to unknown or disabled Agents', () => {
  const selected = selectRunnableManagerTasks({
    tasks: [
      pending('unknown', 'missing-agent'),
      pending('disabled', 'disabled-agent'),
      pending('enabled', 'enabled-agent'),
    ],
    agents: [
      agent('disabled-agent', { enabled: false }),
      agent('enabled-agent'),
    ],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected.map(item => item.id), ['enabled']);
});

test('treats unknown and malformed dependency references as not runnable', () => {
  const malformedDependencies: unknown[] = [
    ['missing'],
    [''],
    ['   '],
    ['__proto__'],
    ['constructor'],
    [null],
    [undefined],
    null,
  ];
  const tasks = malformedDependencies.map((dependsOn, index) => ({
    ...pending(`blocked-${index}`, 'agent-a'),
    dependsOn: dependsOn as string[],
  }));
  tasks.push(pending('ready', 'agent-a', ['completed']));
  tasks.push(done('completed', 'agent-b'));

  const selected = selectRunnableManagerTasks({
    tasks,
    agents: [
      agent('agent-a', { maxConcurrent: 2 }),
      agent('agent-b'),
    ],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected.map(item => item.id), ['ready']);
});

test('treats a purely sparse dependency array as not runnable without mutating it', () => {
  const dependsOn = Array<string>(1);

  const selected = selectRunnableManagerTasks({
    tasks: [pending('sparse', 'agent-a', dependsOn)],
    agents: [agent('agent-a')],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected, []);
  assert.equal(dependsOn.length, 1);
  assert.equal(Object.hasOwn(dependsOn, 0), false);
});

test('treats a mixed sparse dependency array as not runnable without mutating it', () => {
  const dependsOn = ['completed'];
  dependsOn.length = 2;

  const selected = selectRunnableManagerTasks({
    tasks: [
      pending('mixed-sparse', 'agent-a', dependsOn),
      done('completed', 'agent-b'),
    ],
    agents: [agent('agent-a'), agent('agent-b')],
    managerAgentId: 'manager',
  });

  assert.deepEqual(selected, []);
  assert.deepEqual(dependsOn, ['completed', ,]);
  assert.equal(Object.hasOwn(dependsOn, 1), false);
});
