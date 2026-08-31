import type { AgentConfig } from '../types/company.js';
import type { LLMMessage } from '../llm/types.js';
import type { Conversation, ConversationMessage } from './types.js';
import { conversationMessagesToLLM } from './messageAttachments.js';

const BLOCKED_IDS = new Set(['__proto__', 'constructor']);
const HISTORY_LIMIT = 100;

export interface DirectReplyDeps {
  getAgent(id: string): AgentConfig | undefined;
  getHistory(conversationId: string, limit: number): ConversationMessage[];
  executeAgent(
    agent: AgentConfig,
    messages: LLMMessage[],
    stream?: DirectReplyStream,
  ): Promise<string>;
}

export interface DirectReplyStream {
  messageId: string;
  onDelta(delta: string, content: string): void;
}

function requireAgentId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Agent id 必须是有效字符串');
  const id = value.trim();
  if (!id || BLOCKED_IDS.has(id)) throw new Error('Agent id 必须是有效字符串');
  return id;
}

export async function generateDirectReply(
  conversation: Conversation,
  agentId: string,
  deps: DirectReplyDeps,
  stream?: DirectReplyStream,
): Promise<string> {
  if (conversation.kind !== 'direct') {
    throw new Error('直接回复仅支持私聊会话');
  }
  const safeAgentId = requireAgentId(agentId);
  const agent = deps.getAgent(safeAgentId);
  if (!agent) throw new Error(`Agent '${safeAgentId}' 不存在`);
  if ((agent as AgentConfig & { enabled?: unknown }).enabled === false) {
    throw new Error(`Agent '${safeAgentId}' 未启用`);
  }

  const history = deps.getHistory(conversation.id, HISTORY_LIMIT);
  const reply = await deps.executeAgent(agent, conversationMessagesToLLM(history), stream);
  if (typeof reply !== 'string' || !reply.trim()) {
    throw new Error(`Agent '${safeAgentId}' 未返回有效回复`);
  }
  return reply;
}
