import type { ContentBlock, LLMMessage } from '../llm/types.js';
import type { ConversationAttachment, ConversationMessage } from './types.js';

function imageBlocksFromAttachments(attachments: ConversationAttachment[] | undefined): ContentBlock[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments
    .filter((attachment) => attachment.mimeType?.startsWith('image/'))
    .map((attachment) => ({
      type: 'image' as const,
      data: attachment.contentBase64,
      mimeType: attachment.mimeType!,
    }));
}

export function conversationMessageToLLM(message: ConversationMessage): LLMMessage {
  const role = message.senderType === 'human'
    ? 'user'
    : message.senderType === 'agent'
      ? 'assistant'
      : 'system';
  const imageBlocks = imageBlocksFromAttachments(message.attachments);
  return {
    role,
    content: imageBlocks.length > 0
      ? [
          { type: 'text', text: message.content },
          ...imageBlocks,
        ]
      : message.content,
    name: `${message.senderType}:${message.senderId}`,
  };
}

export function conversationMessagesToLLM(messages: ConversationMessage[]): LLMMessage[] {
  return messages.map(conversationMessageToLLM);
}

export function imageBlocksFromConversationMessages(messages: ConversationMessage[]): ContentBlock[] {
  return messages.flatMap((message) => imageBlocksFromAttachments(message.attachments));
}
