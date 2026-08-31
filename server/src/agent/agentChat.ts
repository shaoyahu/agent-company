import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { LLMMessage, LLMProvider } from '../llm/types.js';
import type { AgentConfig } from '../types/company.js';
import { tools as builtinTools } from './tools.js';

export interface AgentChatResponse {
  success: boolean;
  text?: string;
  toolCalls?: Array<{ name: string; input: unknown; output: string }>;
  usage?: { inputTokens: number; outputTokens: number };
  durationMs: number;
  stopReason?: string;
  executor: 'llm' | 'cli';
  command?: string;
  args?: string[];
  exitCode?: number | null;
  oauthUrl?: string;
  error?: string;
}

interface CliAgentOnceResult {
  validationError?: string;
  response?: AgentChatResponse;
}

export interface AgentChatExecutionDeps {
  companyRoot: string;
  getProvider(id: string): LLMProvider | undefined;
  onTextDelta?(delta: string, content: string): void;
  forceTextStream?: boolean;
  executeCliAgentOnce(
    agent: AgentConfig,
    prompt: string,
    phase: 'test' | 'chat',
    projectDir?: string,
  ): Promise<CliAgentOnceResult>;
}

function toPlainText(content: LLMMessage['content']): string {
  if (typeof content === 'string') return content;
  return content.map((block) => {
    if (block.type === 'text') return block.text;
    if (block.type === 'image') return `[image: ${block.mimeType}]`;
    return '';
  }).join('');
}

function cliHistory(messages: LLMMessage[]): string {
  return messages
    .slice(-6)
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => {
      const sender = typeof message.name === 'string' && message.name.trim()
        ? message.name
        : message.role;
      return `[${sender}] ${toPlainText(message.content)}`;
    })
    .join('\n');
}

function messagesContainImages(messages: LLMMessage[]): boolean {
  return messages.some((message) =>
    Array.isArray(message.content)
    && message.content.some((block) => block.type === 'image'),
  );
}

async function streamWithoutTools(
  provider: LLMProvider,
  request: {
    messages: LLMMessage[];
    maxTokens: number;
    temperature: number;
  },
  onTextDelta: (delta: string, content: string) => void,
): Promise<AgentChatResponse> {
  const start = Date.now();
  let text = '';
  let finalResponse: Awaited<ReturnType<LLMProvider['chat']>> | undefined;

  for await (const chunk of provider.stream({
    ...request,
    tools: [],
  })) {
    if (chunk.type === 'text' && chunk.text) {
      text += chunk.text;
      onTextDelta(chunk.text, text);
    } else if (chunk.type === 'done') {
      finalResponse = chunk.response;
    } else if (chunk.type === 'error') {
      return {
        success: false,
        error: chunk.error ?? '流式回复失败',
        durationMs: Date.now() - start,
        executor: 'llm',
      };
    }
  }

  const finalText = finalResponse?.text ?? text;
  if (!text && finalText) onTextDelta(finalText, finalText);
  return {
    success: true,
    text: finalText,
    toolCalls: [],
    usage: finalResponse?.usage ?? { inputTokens: 0, outputTokens: 0 },
    durationMs: Date.now() - start,
    stopReason: finalResponse?.stopReason ?? 'end_turn',
    executor: 'llm',
  };
}

export async function executeAgentChat(
  agent: AgentConfig,
  inputMessages: LLMMessage[],
  deps: AgentChatExecutionDeps,
  systemPrompt?: string,
): Promise<{ response?: AgentChatResponse; requestError?: string }> {
  if ((agent.executor ?? 'llm') === 'cli') {
    const lastUser = [...inputMessages].reverse().find((message) => message.role === 'user');
    if (!lastUser) return { requestError: '未找到用户消息' };
    const result = await deps.executeCliAgentOnce(
      agent,
      cliHistory(inputMessages) || toPlainText(lastUser.content),
      'chat',
    );
    if (result.validationError) return { requestError: result.validationError };
    return { response: result.response };
  }

  const provider = deps.getProvider(agent.llm);
  if (!provider) {
    return {
      requestError: `Agent '${agent.id}' 引用了不可用的 LLM '${agent.llm}'`,
    };
  }

  const start = Date.now();
  try {
    const toolDefs = builtinTools.listForNames(agent.tools);
    const ctx: any = {
      cwd: resolve(deps.companyRoot, 'projects'),
      companyRoot: deps.companyRoot,
      agentId: agent.id,
      taskId: `chat-${randomUUID()}`,
    };
    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt ?? agent.systemPrompt },
      ...inputMessages,
    ];
    const tools = messagesContainImages(inputMessages) ? [] : toolDefs;
    if (deps.onTextDelta && (deps.forceTextStream || tools.length === 0)) {
      return {
        response: await streamWithoutTools(
          provider,
          {
            messages,
            maxTokens: 2000,
            temperature: 0.7,
          },
          deps.onTextDelta,
        ),
      };
    }
    let totalIn = 0;
    let totalOut = 0;
    const toolCallsTrace: Array<{ name: string; input: unknown; output: string }> = [];

    for (let i = 0; i < 5; i++) {
      const response = await provider.chat({
        messages,
        tools,
        maxTokens: 2000,
        temperature: 0.7,
      });
      totalIn += response.usage.inputTokens;
      totalOut += response.usage.outputTokens;
      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
      });
      for (const toolCall of response.toolCalls) {
        toolCallsTrace.push({
          name: toolCall.name,
          input: toolCall.input,
          output: '',
        });
      }
      if (response.toolCalls.length === 0 || response.stopReason === 'end_turn') {
        return {
          response: {
            success: true,
            text: response.text,
            toolCalls: toolCallsTrace,
            usage: { inputTokens: totalIn, outputTokens: totalOut },
            durationMs: Date.now() - start,
            stopReason: response.stopReason,
            executor: 'llm',
          },
        };
      }

      for (const toolCall of response.toolCalls) {
        const handler = builtinTools.get(toolCall.name);
        let output = '';
        if (!handler) {
          output = `未知工具: ${toolCall.name}`;
        } else {
          try {
            const result = await handler(toolCall.input, ctx);
            output = (result.output ?? '').toString();
          } catch (error) {
            output = `工具执行失败: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        const trace = toolCallsTrace.find(
          (item) => item.name === toolCall.name && item.output === '',
        );
        if (trace) trace.output = output;
        messages.push({ role: 'tool', toolCallId: toolCall.id, content: output });
      }
    }

    const last = [...messages].reverse().find((message) => message.role === 'assistant');
    return {
      response: {
        success: true,
        text: last ? toPlainText(last.content) : '',
        toolCalls: toolCallsTrace,
        usage: { inputTokens: totalIn, outputTokens: totalOut },
        durationMs: Date.now() - start,
        stopReason: 'max_iterations',
        executor: 'llm',
      },
    };
  } catch (error) {
    return {
      response: {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - start,
        executor: 'llm',
      },
    };
  }
}
