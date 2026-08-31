import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  CliRunInput,
  CliRunResult,
} from '../agent/cliExecutor.js';
import type { LLMProvider } from '../llm/types.js';
import type { AgentConfig, Task } from '../types/company.js';
import type { ManagerContext } from './context.js';
import { formatManagerPrompt } from './context.js';
import type { ManagerDecision } from './model.js';
import { parseManagerDecision } from './protocol.js';

export interface ManagerDecisionRunner {
  decide(input: {
    manager: AgentConfig;
    context: ManagerContext;
  }): Promise<ManagerDecision>;
}

export interface DecisionRunnerDeps {
  getProvider(id: string): LLMProvider | undefined;
  runCliAgent(input: CliRunInput): Promise<CliRunResult>;
  tempRoot: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertDecisionInput(
  input: unknown,
): asserts input is Parameters<ManagerDecisionRunner['decide']>[0] {
  if (
    !isRecord(input)
    || !isRecord(input.manager)
    || !isRecord(input.context)
  ) {
    throw new Error('主理人决策输入无效');
  }
}

function safePathSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label}不能为空`);
  const segment = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
  return /^\.+$/.test(segment) ? '_' : segment;
}

async function invokeLlmManager(
  deps: DecisionRunnerDeps,
  manager: AgentConfig,
  prompt: string,
): Promise<string> {
  const provider = deps.getProvider(manager.llm);
  if (!provider) {
    throw new Error(`主理人 Agent “${manager.id}”引用的 LLM “${manager.llm}”不可用`);
  }
  try {
    const response = await provider.chat({
      messages: [{ role: 'system', content: prompt }],
      tools: [],
      maxTokens: 6000,
      temperature: 0.2,
    });
    return response.text;
  } catch (error) {
    throw new Error(
      `主理人决策失败：调用 LLM “${manager.llm}”失败：${errorMessage(error)}`,
    );
  }
}

function syntheticManagerTask(
  manager: AgentConfig,
  context: ManagerContext,
  prompt: string,
): Task {
  const now = Date.now();
  return {
    id: `manager-decision-${context.revision}`,
    projectId: context.project.id,
    phase: context.project.phase,
    workflowIteration: 0,
    department: manager.department,
    assignee: manager.id,
    title: `主理人决策 #${context.revision}`,
    prompt,
    status: 'running',
    inputFiles: [],
    outputFiles: [],
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    cost: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
    createdAt: now,
    startedAt: now,
  };
}

function cliManagerAgent(manager: AgentConfig): AgentConfig {
  return {
    id: manager.id,
    name: manager.name,
    department: manager.department,
    role: manager.role,
    llm: manager.llm,
    systemPrompt: manager.systemPrompt,
    tools: [],
    executor: 'cli',
    cliTool: manager.cliTool,
    cliModel: manager.cliModel,
  };
}

async function invokeCliManager(
  deps: DecisionRunnerDeps,
  manager: AgentConfig,
  context: ManagerContext,
  prompt: string,
): Promise<string> {
  const projectId = safePathSegment(context.project.id, '主理人项目 ID');
  if (!Number.isSafeInteger(context.revision) || context.revision < 0) {
    throw new Error('主理人上下文 revision 无效');
  }
  const isolatedDir = resolve(
    deps.tempRoot,
    projectId,
    String(context.revision),
  );

  let result: CliRunResult;
  try {
    await mkdir(isolatedDir, { recursive: true });
    result = await deps.runCliAgent({
      agent: cliManagerAgent(manager),
      task: syntheticManagerTask(manager, context, prompt),
      projectDir: isolatedDir,
      promptOverride: prompt,
    });
  } catch (error) {
    throw new Error(`主理人 CLI 决策失败：${errorMessage(error)}`);
  }
  if (!result.success) {
    const detail = result.output.trim()
      || `CLI 退出码：${result.exitCode ?? '未知'}`;
    throw new Error(`主理人 CLI 决策失败：${detail}`);
  }
  return result.output;
}

export function createManagerDecisionRunner(
  deps: DecisionRunnerDeps,
): ManagerDecisionRunner {
  return {
    async decide(input) {
      assertDecisionInput(input);
      if (input.manager.id !== input.context.manager.id) {
        throw new Error('主理人 Agent ID 与上下文主理人 ID 不一致');
      }
      const prompt = formatManagerPrompt(input.context);
      const text = (input.manager.executor ?? 'llm') === 'cli'
        ? await invokeCliManager(deps, input.manager, input.context, prompt)
        : await invokeLlmManager(deps, input.manager, prompt);
      return parseManagerDecision(text);
    },
  };
}
