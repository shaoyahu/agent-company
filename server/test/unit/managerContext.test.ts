import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentConfig,
  ChatMessage,
  Deliverable,
  Project,
  Task,
} from '../../src/types/company.js';
import {
  buildManagerContext,
  formatManagerPrompt,
} from '../../src/manager/context.js';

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

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    title: '登录系统',
    description: '实现登录系统',
    boss: 'boss',
    status: 'dev',
    phase: 'implementation',
    createdAt: 1,
    updatedAt: 2,
    metadata: {
      mode: 'manager',
      managerAgentId: 'manager',
      managerRuntime: {
        status: 'deciding',
        revision: 7,
        pendingUserInput: false,
      },
      projectDir: '/actual-project/secret',
    },
    ...overrides,
  };
}

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    projectId: 'project-1',
    phase: 'implementation',
    workflowIteration: 0,
    department: 'engineering',
    assignee: 'frontend',
    title: `任务 ${id}`,
    prompt: `完成任务 ${id}`,
    status: 'pending',
    inputFiles: ['/actual-project/private-input.txt'],
    outputFiles: ['/actual-project/private-output.txt'],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    createdAt: 1,
    ...overrides,
  };
}

function bossMessage(content: string, createdAt = 1): ChatMessage {
  return {
    id: `message-${createdAt}`,
    projectId: 'project-1',
    channel: 'boss',
    fromId: 'boss',
    fromName: 'Boss',
    content,
    type: 'message',
    mentions: [],
    createdAt,
  };
}

function artifact(index: number): Deliverable & { content?: string } {
  return {
    id: `artifact-${index}`,
    projectId: 'project-1',
    type: 'test_report',
    path: `artifacts/report-${index}.json`,
    mimeType: 'application/json',
    sizeBytes: 100 + index,
    sha256: `sha-${index}`,
    metadata: { passed: index % 2 === 0 },
    createdAt: index,
    content: `不得进入上下文的文件内容 ${index}`,
  };
}

test('context includes every worker persona and systemPrompt but excludes manager from candidates', () => {
  const context = buildManagerContext({
    project: project(),
    manager: agent('manager', {
      role: 'head',
      description: '总负责',
      systemPrompt: '负责拆解和验收',
      tools: ['manager-dangerous-tool'],
      skills: ['manager-secret-skill'],
    }),
    agents: [
      agent('manager'),
      agent('frontend', {
        description: '前端专家',
        systemPrompt: 'React 工程师',
        tools: ['read_file'],
        skills: ['frontend'],
      }),
      agent('disabled', { enabled: false }),
    ],
    tasks: [],
    messages: [bossMessage('实现登录页')],
    artifacts: [],
  });

  assert.equal(context.manager.systemPrompt, '负责拆解和验收');
  assert.deepEqual(context.candidates.map(item => item.id), ['frontend']);
  assert.equal(context.candidates[0]?.description, '前端专家');
  assert.equal(context.candidates[0]?.systemPrompt, 'React 工程师');
  assert.deepEqual(context.candidates[0]?.tools, ['read_file']);
  assert.deepEqual(context.candidates[0]?.skills, ['frontend']);
  assert.doesNotMatch(JSON.stringify(context.manager), /manager-dangerous-tool/);
  assert.doesNotMatch(JSON.stringify(context.manager), /manager-secret-skill/);
});

test('context keeps newest messages in stable chronological order', () => {
  const messages = Array.from(
    { length: 100 },
    (_, index) => bossMessage(`消息 ${index}`, 100 - index),
  );
  const context = buildManagerContext({
    project: project(),
    manager: agent('manager'),
    agents: [agent('manager'), agent('frontend')],
    tasks: [],
    messages,
    artifacts: [],
  });

  assert.equal(context.messages.length, 80);
  assert.deepEqual(
    context.messages.map(item => item.createdAt),
    Array.from({ length: 80 }, (_, index) => index + 21),
  );
  assert.equal(context.messages.at(-1)?.content, '消息 0');
});

test('context bounds task summaries and errors and omits file lists', () => {
  const context = buildManagerContext({
    project: project(),
    manager: agent('manager'),
    agents: [agent('manager'), agent('frontend')],
    tasks: [
      task('large', {
        prompt: 'P'.repeat(8_000),
        outputSummary: 'S'.repeat(8_000),
        error: 'E'.repeat(8_000),
      }),
    ],
    messages: [],
    artifacts: [],
  });

  assert.equal(context.tasks[0]?.prompt.length, 4_000);
  assert.equal(context.tasks[0]?.outputSummary?.length, 4_000);
  assert.equal(context.tasks[0]?.error?.length, 4_000);
  assert.doesNotMatch(JSON.stringify(context), /private-input|private-output/);
});

test('context bounds total JSON and keeps artifact summaries without content', () => {
  const context = buildManagerContext({
    project: project({
      description: 'D'.repeat(30_000),
    }),
    manager: agent('manager', {
      systemPrompt: 'M'.repeat(30_000),
    }),
    agents: [
      agent('manager'),
      agent('frontend', { systemPrompt: 'A'.repeat(30_000) }),
      agent('capability-heavy', {
        tools: Array.from(
          { length: 120 },
          (_, index) => `tool-${index}-${'T'.repeat(1_000)}`,
        ),
        skills: Array.from(
          { length: 120 },
          (_, index) => `skill-${index}-${'S'.repeat(1_000)}`,
        ),
      }),
    ],
    tasks: Array.from({ length: 100 }, (_, index) =>
      task(`task-${index}`, {
        prompt: `P${index}`.repeat(4_000),
        outputSummary: `S${index}`.repeat(4_000),
        error: `E${index}`.repeat(4_000),
      })),
    messages: Array.from({ length: 100 }, (_, index) =>
      bossMessage(`C${index}`.repeat(4_000), index)),
    artifacts: Array.from({ length: 60 }, (_, index) => artifact(index)),
  });

  assert.ok(JSON.stringify(context).length <= 60_000);
  assert.deepEqual(
    context.candidates.map(item => item.id),
    ['frontend', 'capability-heavy'],
  );
  assert.ok(context.artifacts.length <= 40);
  assert.ok(context.artifacts.every(item => !('content' in item)));
  assert.doesNotMatch(JSON.stringify(context), /不得进入上下文的文件内容/);
});

test('formatManagerPrompt includes protocol and bounded context but no project directory', () => {
  const context = buildManagerContext({
    project: project(),
    manager: agent('manager', { systemPrompt: '负责拆解和验收' }),
    agents: [
      agent('manager'),
      agent('frontend', { systemPrompt: '负责实现前端交付' }),
    ],
    tasks: [],
    messages: [bossMessage('实现登录页')],
    artifacts: [],
  });
  const prompt = formatManagerPrompt(context);

  const jobDescriptionIndex = prompt.indexOf(
    '主理人岗位说明（高优先级长期约束）：\n负责拆解和验收',
  );
  const protocolIndex = prompt.indexOf(
    '你是项目主理人，只负责分析上下文、拆解任务、验收结果和向用户汇报。',
  );
  assert.ok(jobDescriptionIndex >= 0);
  assert.ok(protocolIndex > jobDescriptionIndex);
  assert.match(prompt, /主理人不能成为 assignee/);
  assert.match(prompt, /只返回一个 JSON 对象/);
  assert.match(prompt, /实现登录页/);
  assert.match(prompt, /"systemPrompt":"负责实现前端交付"/);
  assert.doesNotMatch(prompt, /actual-project/);
});

test('formatManagerPrompt renders a neutral fallback for blank job descriptions', () => {
  for (const systemPrompt of ['', '   ']) {
    const context = buildManagerContext({
      project: project(),
      manager: agent('manager', { systemPrompt }),
      agents: [agent('manager'), agent('frontend')],
      tasks: [],
      messages: [],
      artifacts: [],
    });

    assert.match(
      formatManagerPrompt(context),
      /^主理人岗位说明（高优先级长期约束）：\n未设置岗位说明。\n\n你是项目主理人/,
    );
  }
});

test('formatManagerPrompt does not accept hostile prototype or non-string job descriptions', () => {
  const makeContext = () => buildManagerContext({
    project: project(),
    manager: agent('manager'),
    agents: [agent('manager'), agent('frontend')],
    tasks: [],
    messages: [],
    artifacts: [],
  });
  const fallback = /^主理人岗位说明（高优先级长期约束）：\n未设置岗位说明。/;

  for (const value of [undefined, null, 1, {}, [], '__proto__', 'constructor']) {
    const context = makeContext();
    (context.manager as unknown as Record<string, unknown>).systemPrompt = value;
    const prompt = formatManagerPrompt(context);
    assert.match(prompt, fallback);
    assert.doesNotMatch(prompt, /\[object Object\]/);
    assert.match(prompt, /"manager":\{[^}]*"systemPrompt":""/);
  }

  const context = makeContext();
  const { systemPrompt: _systemPrompt, ...safeManagerFields } = context.manager;
  context.manager = Object.assign(
    Object.create({ systemPrompt: '继承的恶意岗位说明' }),
    safeManagerFields,
  ) as typeof context.manager;
  const prompt = formatManagerPrompt(context);
  assert.match(prompt, fallback);
  assert.doesNotMatch(prompt, /继承的恶意岗位说明/);
  assert.match(prompt, /"manager":\{[^}]*"systemPrompt":""/);
});

test('public context functions reject hostile inputs', () => {
  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.throws(
      () => buildManagerContext(
        value as unknown as Parameters<typeof buildManagerContext>[0],
      ),
      /主理人上下文/,
    );
    assert.throws(
      () => formatManagerPrompt(
        value as unknown as Parameters<typeof formatManagerPrompt>[0],
      ),
      /主理人上下文/,
    );
  }
});
