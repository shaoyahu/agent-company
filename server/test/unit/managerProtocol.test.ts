import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentConfig,
  ManagerProjectMetadata,
  Project,
  ProjectMode,
  Task,
} from '../../src/types/company.js';
import {
  parseManagerDecision,
  validateManagerDecision,
} from '../../src/manager/protocol.js';
import type { ManagerDecision } from '../../src/manager/model.js';

type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false;
type Assert<Condition extends true> = Condition;
type ProjectMetadataModeIsApiFacing = Assert<
  IsEqual<NonNullable<Project['metadata']['mode']>, ProjectMode>
>;
type ManagerMetadataIsApiFacing = Assert<
  IsEqual<
    Extract<Project['metadata'], { mode: 'manager' }>,
    ManagerProjectMetadata & Record<string, unknown>
  >
>;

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
  status: Task['status'] = 'done',
  dependsOn: string[] = [],
): Task {
  return {
    id,
    projectId: 'project-1',
    phase: 'dev',
    workflowIteration: 0,
    department: 'engineering',
    assignee: 'worker-a',
    title: id,
    prompt: '完成任务并返回结果',
    status,
    inputFiles: [],
    outputFiles: [],
    dependsOn,
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    createdAt: 1,
  };
}

function dispatch(
  clientTaskId = 'impl',
  assignee = 'worker-a',
  dependsOn: string[] = [],
) {
  return {
    type: 'dispatch' as const,
    clientTaskId,
    title: '实现功能',
    assignee,
    prompt: '实现功能并提交完整的变更摘要',
    dependsOn,
  };
}

function decisionWithDispatch(
  assignee = 'worker-a',
  overrides: Partial<ReturnType<typeof dispatch>> = {},
): ManagerDecision {
  return {
    summary: '开始执行',
    actions: [{ ...dispatch('impl', assignee), ...overrides }],
  };
}

function validate(
  decision: ManagerDecision,
  overrides: Partial<Parameters<typeof validateManagerDecision>[0]> = {},
) {
  return validateManagerDecision({
    decision,
    managerAgentId: 'manager',
    agents: [agent('worker-a')],
    existingTasks: [],
    runningTasks: [],
    ...overrides,
  });
}

test('parseManagerDecision accepts strict JSON and CLI fenced text', () => {
  const expected = {
    summary: '并行完成实现和测试',
    actions: [
      {
        type: 'dispatch',
        clientTaskId: 'impl',
        title: '实现功能',
        assignee: 'worker-a',
        prompt: '实现并提交变更摘要',
        dependsOn: [],
      },
      { type: 'report', content: '已开始执行。' },
    ],
  };
  assert.deepEqual(parseManagerDecision(JSON.stringify(expected)), expected);
  assert.deepEqual(
    parseManagerDecision(`结果如下：\n\`\`\`json\n${JSON.stringify(expected)}\n\`\`\``),
    expected,
  );
});

test('parseManagerDecision rejects empty, hostile, and non-object input', () => {
  for (const input of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.throws(() => parseManagerDecision(input), /主理人|JSON/);
  }
  assert.throws(() => parseManagerDecision('[]'), /调度协议必须是对象/);
  assert.throws(() => parseManagerDecision('"text"'), /调度协议必须是对象/);
});

test('parseManagerDecision requires exactly one raw object or one json fence', () => {
  const valid = JSON.stringify({ summary: '等待', actions: [{ type: 'wait' }] });
  assert.throws(
    () => parseManagerDecision(`说明：${valid}`),
    /只能返回一个 JSON 对象/,
  );
  assert.throws(
    () => parseManagerDecision(`\`\`\`json\n${valid}\n\`\`\`\n\`\`\`json\n${valid}\n\`\`\``),
    /只能返回一个 JSON 对象/,
  );
  assert.throws(
    () => parseManagerDecision(`\`\`\`text\n${valid}\n\`\`\``),
    /只能返回一个 JSON 对象/,
  );
});

test('parseManagerDecision rejects unknown keys and malformed actions', () => {
  const cases: unknown[] = [
    { summary: 'x', actions: [{ type: 'wait' }], extra: true },
    { summary: 'x', actions: [] },
    { summary: 'x', actions: [{ type: 'wait', extra: true }] },
    { summary: 'x', actions: [{ type: 'unknown' }] },
    { summary: 'x', actions: [{ type: 'report', content: '' }] },
    { summary: 'x', actions: [{ ...dispatch(), dependsOn: [null] }] },
  ];
  for (const value of cases) {
    assert.throws(() => parseManagerDecision(JSON.stringify(value)), /调度协议|action/);
  }
});

test('validateManagerDecision rejects actual sparse actions and dependsOn arrays', () => {
  const sparseActions: ManagerDecision['actions'] = [];
  sparseActions.length = 1;
  assert.equal(0 in sparseActions, false);
  assert.throws(
    () => validate({ summary: '稀疏动作', actions: sparseActions }),
    /第 1 个 action必须是对象/,
  );

  const sparseDependencies: string[] = [];
  sparseDependencies.length = 1;
  assert.equal(0 in sparseDependencies, false);
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { dependsOn: sparseDependencies })),
    /dependsOn 必须是字符串数组/,
  );
});

test('validateManagerDecision accepts existing and earlier batch dependencies', () => {
  const decision: ManagerDecision = {
    summary: '按顺序执行',
    actions: [
      dispatch('impl'),
      dispatch('test', 'worker-a', ['impl', 'existing']),
      { type: 'report', content: '已安排任务。' },
    ],
  };
  const result = validate(decision, { existingTasks: [task('existing')] });
  assert.deepEqual(result.summary, decision.summary);
  assert.deepEqual(result.actions, decision.actions);
  assert.deepEqual(result.dispatches, decision.actions.slice(0, 2));
});

test('validateManagerDecision rejects hostile top-level input with a protocol error', () => {
  for (const input of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.throws(
      () => validateManagerDecision(
        input as unknown as Parameters<typeof validateManagerDecision>[0],
      ),
      /校验参数必须是对象/,
    );
  }
});

test('validateManagerDecision rejects self assignment and dependency cycles', () => {
  assert.throws(
    () => validateManagerDecision({
      decision: decisionWithDispatch('manager'),
      managerAgentId: 'manager',
      agents: [agent('manager')],
      existingTasks: [],
      runningTasks: [],
    }),
    /主理人不能把任务分派给自己/,
  );
  const cyclicDecision: ManagerDecision = {
    summary: '循环依赖',
    actions: [
      dispatch('a', 'worker-a', ['b']),
      dispatch('b', 'worker-a', ['a']),
    ],
  };
  assert.throws(
    () => validate(cyclicDecision),
    /依赖形成环/,
  );
});

test('validateManagerDecision rejects duplicate, missing, forward, and self dependencies', () => {
  assert.throws(
    () => validate({
      summary: '重复',
      actions: [dispatch('same'), dispatch('same')],
    }),
    /clientTaskId.*重复/,
  );
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { dependsOn: ['missing'] })),
    /依赖的任务.*不存在/,
  );
  assert.throws(
    () => validate({
      summary: '前向依赖',
      actions: [dispatch('first', 'worker-a', ['later']), dispatch('later')],
    }),
    /不能引用后声明的任务/,
  );
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { dependsOn: ['impl'] })),
    /不能依赖自身/,
  );
});

test('validateManagerDecision rejects unavailable Agents and executors', () => {
  assert.throws(
    () => validate(decisionWithDispatch('missing')),
    /Agent.*不存在/,
  );
  assert.throws(
    () => validate(decisionWithDispatch(), { agents: [agent('worker-a', { enabled: false })] }),
    /Agent.*已禁用/,
  );
  assert.throws(
    () => validate(decisionWithDispatch(), { agents: [agent('worker-a', { llm: '' })] }),
    /执行器不可用/,
  );
  assert.throws(
    () => validate(decisionWithDispatch(), {
      agents: [agent('worker-a', { executor: 'cli', llm: '', cliTool: '', cliModel: '' })],
    }),
    /执行器不可用/,
  );
});

test('validateManagerDecision enforces dispatch text bounds', () => {
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { title: '   ' })),
    /标题不能为空/,
  );
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { title: 'x'.repeat(201) })),
    /标题不能超过 200/,
  );
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { prompt: '   ' })),
    /提示词不能为空/,
  );
  assert.throws(
    () => validate(decisionWithDispatch('worker-a', { prompt: 'x'.repeat(20_001) })),
    /提示词不能超过 20000/,
  );
});

test('validateManagerDecision rejects incompatible terminal action combinations', () => {
  for (const terminal of [
    { type: 'ask_user' as const, content: '请补充信息。' },
    { type: 'wait' as const },
    { type: 'complete' as const, content: '完成。' },
  ]) {
    assert.throws(
      () => validate(
        { summary: '分派后终止', actions: [dispatch(), terminal] },
        { runningTasks: [task('running', 'running')] },
      ),
      /分派任务时不能同时执行终止动作/,
    );
  }
  assert.throws(
    () => validate({
      summary: '多个终止动作',
      actions: [
        { type: 'ask_user', content: '请补充信息。' },
        { type: 'complete', content: '完成。' },
      ],
    }),
    /每次决策只能包含一个终止动作/,
  );
});

test('validateManagerDecision accepts report with dispatch or one valid terminal action', () => {
  assert.doesNotThrow(() => validate({
    summary: '分派并汇报',
    actions: [dispatch(), { type: 'report', content: '已安排任务。' }],
  }));
  assert.doesNotThrow(() => validate({
    summary: '询问并汇报',
    actions: [
      { type: 'report', content: '需要更多信息。' },
      { type: 'ask_user', content: '请补充信息。' },
    ],
  }));
  assert.doesNotThrow(() => validate(
    {
      summary: '等待并汇报',
      actions: [
        { type: 'report', content: '任务仍在运行。' },
        { type: 'wait' },
      ],
    },
    { runningTasks: [task('running', 'running')] },
  ));
  assert.doesNotThrow(() => validate({
    summary: '完成并汇报',
    actions: [
      { type: 'report', content: '所有任务已完成。' },
      { type: 'complete', content: '完成。' },
    ],
  }));
});

test('validateManagerDecision enforces wait and complete state constraints', () => {
  assert.throws(
    () => validate({ summary: '等待', actions: [{ type: 'wait' }] }),
    /没有运行中任务时不能等待/,
  );
  assert.throws(
    () => validate(
      { summary: '完成', actions: [{ type: 'complete', content: '完成。' }] },
      { runningTasks: [task('running', 'running')] },
    ),
    /仍有运行中任务时不能完成/,
  );
  assert.doesNotThrow(() => validate(
    { summary: '等待', actions: [{ type: 'wait' }] },
    { runningTasks: [task('running', 'running')] },
  ));
});
