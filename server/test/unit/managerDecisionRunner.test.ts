import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  CliRunInput,
  CliRunResult,
} from '../../src/agent/cliExecutor.js';
import type {
  ChatRequest,
  ChatResponse,
  LLMProvider,
  StreamChunk,
} from '../../src/llm/types.js';
import { buildManagerContext } from '../../src/manager/context.js';
import { createManagerDecisionRunner } from '../../src/manager/decisionRunner.js';
import type { AgentConfig, Project } from '../../src/types/company.js';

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

function manager(
  executor: NonNullable<AgentConfig['executor']>,
): AgentConfig {
  return agent('manager', {
    role: 'head',
    description: '总负责',
    systemPrompt: '负责拆解和验收',
    executor,
    cliTool: executor === 'cli' ? 'claude-code' : undefined,
    cliModel: executor === 'cli' ? 'sonnet' : undefined,
  });
}

function project(): Project {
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
  };
}

function sampleContext(managerAgent = manager('llm')) {
  return buildManagerContext({
    project: project(),
    manager: managerAgent,
    agents: [managerAgent, agent('frontend')],
    tasks: [],
    messages: [],
    artifacts: [],
  });
}

function validDecisionText(): string {
  return JSON.stringify({
    summary: '分派前端任务',
    actions: [
      {
        type: 'dispatch',
        clientTaskId: 'frontend-login',
        title: '实现登录页',
        assignee: 'frontend',
        prompt: '实现登录页并提交变更摘要',
        dependsOn: [],
      },
    ],
  });
}

function fakeProvider(
  calls: ChatRequest[],
  text: string,
  failure?: Error,
): LLMProvider {
  return {
    id: 'llm-1',
    type: 'openai',
    async chat(request): Promise<ChatResponse> {
      calls.push(request);
      if (failure) throw failure;
      return {
        text,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 20 },
      };
    },
    async *stream(): AsyncIterable<StreamChunk> {
      yield {
        type: 'done',
        response: {
          text,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 20 },
        },
      };
    },
  };
}

function successfulCli(output: string): CliRunResult {
  return {
    success: true,
    output,
    exitCode: 0,
    command: '/usr/bin/fake-cli',
    args: [],
    durationMs: 1,
  };
}

test('LLM manager receives own systemPrompt plus protocol and no tools', async () => {
  const calls: ChatRequest[] = [];
  const runner = createManagerDecisionRunner({
    getProvider: () => fakeProvider(calls, validDecisionText()),
    runCliAgent: async () => assert.fail('CLI must not run'),
    tempRoot: '/tmp/manager-tests',
  });

  const decision = await runner.decide({
    manager: manager('llm'),
    context: sampleContext(),
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]!.messages[0]!.content as string, /负责拆解和验收/);
  assert.match(calls[0]!.messages[0]!.content as string, /主理人不能成为 assignee/);
  assert.doesNotMatch(calls[0]!.messages[0]!.content as string, /actual-project/);
  assert.deepEqual(calls[0]!.tools, []);
  assert.equal(calls[0]!.maxTokens, 6000);
  assert.equal(calls[0]!.temperature, 0.2);
  assert.equal(decision.actions[0]?.type, 'dispatch');
});

test('CLI manager receives no actual projectDir and uses an isolated cwd', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'manager-tests-'));
  let captured: CliRunInput | undefined;
  const runner = createManagerDecisionRunner({
    getProvider: () => undefined,
    runCliAgent: async (input) => {
      captured = input;
      return successfulCli(validDecisionText());
    },
    tempRoot,
  });

  try {
    const managerAgent = manager('cli');
    managerAgent.tools = ['dangerous-application-tool'];
    managerAgent.skills = ['dangerous-application-skill'];
    const decision = await runner.decide({
      manager: managerAgent,
      context: sampleContext(managerAgent),
    });

    assert.deepEqual(captured?.agent, {
      id: 'manager',
      name: 'manager',
      department: 'engineering',
      role: 'head',
      llm: 'llm-1',
      systemPrompt: '负责拆解和验收',
      tools: [],
      executor: 'cli',
      cliTool: 'claude-code',
      cliModel: 'sonnet',
    });
    assert.equal('skills' in captured!.agent, false);
    assert.equal(captured?.projectDir, join(tempRoot, 'project-1', '7'));
    assert.ok(existsSync(captured!.projectDir!));
    assert.doesNotMatch(captured!.projectDir!, /actual-project/);
    assert.equal(captured?.task.assignee, 'manager');
    assert.equal(captured?.task.projectId, 'project-1');
    assert.equal(captured?.task.status, 'running');
    assert.match(captured?.promptOverride ?? '', /负责拆解和验收/);
    assert.match(captured?.promptOverride ?? '', /主理人不能成为 assignee/);
    assert.deepEqual(decision.summary, '分派前端任务');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('decision runner rejects manager identity mismatch before any invocation', async () => {
  let providerCalls = 0;
  let cliCalls = 0;
  const runner = createManagerDecisionRunner({
    getProvider: () => {
      providerCalls += 1;
      return fakeProvider([], validDecisionText());
    },
    runCliAgent: async () => {
      cliCalls += 1;
      return successfulCli(validDecisionText());
    },
    tempRoot: '/tmp/manager-tests',
  });
  const context = sampleContext();

  for (const executor of ['llm', 'cli'] as const) {
    await assert.rejects(
      () => runner.decide({
        manager: agent('other-manager', { executor }),
        context,
      }),
      /主理人.*ID.*不一致/,
    );
  }

  assert.equal(providerCalls, 0);
  assert.equal(cliCalls, 0);
});

test('CLI manager reports mkdir failures with Chinese decision context and detail', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'manager-tests-'));
  const blockedRoot = join(tempRoot, 'not-a-directory');
  await writeFile(blockedRoot, 'blocked');
  let cliCalls = 0;
  const runner = createManagerDecisionRunner({
    getProvider: () => undefined,
    runCliAgent: async () => {
      cliCalls += 1;
      return successfulCli(validDecisionText());
    },
    tempRoot: blockedRoot,
  });

  try {
    await assert.rejects(
      () => runner.decide({
        manager: manager('cli'),
        context: sampleContext(manager('cli')),
      }),
      (error: Error) => {
        assert.match(error.message, /主理人 CLI 决策失败/);
        assert.match(error.message, /ENOTDIR|not a directory/);
        return true;
      },
    );
    assert.equal(cliCalls, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CLI manager parses output only after a successful execution', async () => {
  const runner = createManagerDecisionRunner({
    getProvider: () => undefined,
    runCliAgent: async () => ({
      ...successfulCli(validDecisionText()),
      success: false,
      exitCode: 2,
      output: 'CLI 原始失败详情',
    }),
    tempRoot: '/tmp/manager-tests',
  });

  await assert.rejects(
    () => runner.decide({
      manager: manager('cli'),
      context: sampleContext(manager('cli')),
    }),
    /CLI 原始失败详情/,
  );
});

test('LLM manager reports unavailable providers and invocation failures', async () => {
  const unavailable = createManagerDecisionRunner({
    getProvider: () => undefined,
    runCliAgent: async () => assert.fail('CLI must not run'),
    tempRoot: '/tmp/manager-tests',
  });
  await assert.rejects(
    () => unavailable.decide({
      manager: manager('llm'),
      context: sampleContext(),
    }),
    /LLM.*llm-1.*不可用/,
  );

  const failed = createManagerDecisionRunner({
    getProvider: () => fakeProvider([], '', new Error('上游超时')),
    runCliAgent: async () => assert.fail('CLI must not run'),
    tempRoot: '/tmp/manager-tests',
  });
  await assert.rejects(
    () => failed.decide({
      manager: manager('llm'),
      context: sampleContext(),
    }),
    /上游超时/,
  );
});

test('decision runner rejects hostile decide inputs', async () => {
  const runner = createManagerDecisionRunner({
    getProvider: () => fakeProvider([], validDecisionText()),
    runCliAgent: async () => assert.fail('CLI must not run'),
    tempRoot: '/tmp/manager-tests',
  });
  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    await assert.rejects(
      () => runner.decide(
        value as unknown as Parameters<typeof runner.decide>[0],
      ),
      /主理人决策输入/,
    );
  }
});
