import { useEffect, useRef } from 'react';
import {
  Copy,
  RefreshCw,
  Repeat2,
  Undo2,
  User,
} from 'lucide-react';
import type { Agent, ConversationMessage } from '../../api/client';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { renderAgentAvatar } from '../../components/ui/renderAgentAvatar';
import { formatAttachmentSize } from '../dashboard/attachments';
import { getConversationSenderName } from './messageModel';

interface ConversationTimelineProps {
  messages: ConversationMessage[];
  agents: Agent[];
  loading: boolean;
  error: string | null;
  activeAction: string | null;
  onCopy(message: ConversationMessage): void;
  onRollback(message: ConversationMessage): void;
  onResend(message: ConversationMessage): void;
  onRegenerate(message: ConversationMessage): void;
}

function formatMessageTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function ConversationTimeline({
  messages,
  agents,
  loading,
  error,
  activeAction,
  onCopy,
  onRollback,
  onResend,
  onRegenerate,
}: ConversationTimelineProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const ordered = [...messages].sort(
    (left, right) => left.sequence - right.sequence,
  );
  const lastMessage = ordered[ordered.length - 1];

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [ordered.length, lastMessage?.id, lastMessage?.content.length]);

  if (loading) {
    return <div className="messages-timeline-state">正在加载消息...</div>;
  }
  if (error) {
    return (
      <div className="messages-timeline-state messages-state--error" role="alert">
        消息加载失败：{error}
      </div>
    );
  }
  if (ordered.length === 0) {
    return <div className="messages-timeline-state">暂无消息</div>;
  }

  const avatarForMessage = (message: ConversationMessage) => {
    if (message.senderType === 'human') {
      return (
        <span className="messages-message-avatar-icon is-human" aria-label="我">
          <User size={15} strokeWidth={1.8} />
          <span>我</span>
        </span>
      );
    }
    if (message.senderType === 'agent') {
      const agent = agents.find((item) => item.id === message.senderId);
      return renderAgentAvatar(agent?.avatar, { size: 34, fontSize: 15 });
    }
    return null;
  };

  return (
    <div className="messages-timeline messages-record-stream">
      {ordered.map((message) => {
        const own = message.senderType === 'human';
        const avatar = avatarForMessage(message);
        const content = (
          <MarkdownText className="messages-message-content" value={message.content} />
        );
        return (
          <article
            key={message.id}
            className={`messages-message${own ? ' is-own' : ''} is-${message.senderType}`}
          >
            {avatar && (
              <span className="messages-message-avatar" aria-hidden={message.senderType !== 'human'}>
                {avatar}
              </span>
            )}
            <div className="messages-message-body">
              <div className="messages-message-meta">
                <span>{getConversationSenderName(message, agents)}</span>
                <span>#{message.sequence}</span>
                <time>{formatMessageTime(message.createdAt)}</time>
              </div>
              {message.senderType === 'system' ? content : (
                <div className="messages-message-card">
                  {content}
                </div>
              )}
              {message.attachments && message.attachments.length > 0 && (
                <div className="messages-message-attachments">
                  {message.attachments.map((attachment, index) => {
                    const imageSrc = attachment.mimeType?.startsWith('image/')
                      ? `data:${attachment.mimeType};base64,${attachment.contentBase64}`
                      : '';
                    return (
                      <div
                        key={`${attachment.name}-${index}`}
                        className="messages-message-attachment"
                        title={`${attachment.name} · ${formatAttachmentSize(attachment.size)}`}
                      >
                        {imageSrc ? (
                          <img src={imageSrc} alt={attachment.name} />
                        ) : (
                          <span>{attachment.name}</span>
                        )}
                        <small>{formatAttachmentSize(attachment.size)}</small>
                      </div>
                    );
                  })}
                </div>
              )}
              {message.senderType !== 'system' && (
                <div className="messages-message-actions">
                  <button
                    type="button"
                    aria-label="复制消息"
                    title="复制"
                    disabled={activeAction !== null}
                    onClick={() => onCopy(message)}
                  >
                    <Copy size={14} />
                  </button>
                  {message.senderType === 'human' ? (
                    <>
                      <button
                        type="button"
                        aria-label="回退到此消息"
                        title="回退"
                        disabled={activeAction !== null}
                        onClick={() => onRollback(message)}
                      >
                        <Undo2 size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label="重新发送"
                        title="重新发送"
                        disabled={activeAction !== null}
                        onClick={() => onResend(message)}
                      >
                        <Repeat2 size={14} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label="重新生成"
                      title="重新生成"
                      disabled={activeAction !== null}
                      onClick={() => onRegenerate(message)}
                    >
                      <RefreshCw
                        className={activeAction === `regenerate:${message.id}` ? 'is-spinning' : ''}
                        size={14}
                      />
                    </button>
                  )}
                </div>
              )}
            </div>
          </article>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}
