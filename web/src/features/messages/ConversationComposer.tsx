import { Send, X } from 'lucide-react';
import type { ClipboardEvent } from 'react';
import type { Agent } from '../../api/client';
import { MentionTextarea } from '../../components/chat/MentionTextarea';
import { Button } from '../../components/ui/Button';
import {
  fileToProjectAttachment,
  formatAttachmentSize,
  type ProjectAttachment,
} from '../dashboard/attachments';

interface ConversationComposerProps {
  value: string;
  agents: Agent[];
  sending: boolean;
  disabled?: boolean;
  attachments: ProjectAttachment[];
  directAgentStatus?: {
    name: string;
    label: string;
    tone: 'neutral' | 'accent' | 'danger';
  } | null;
  onChange(value: string): void;
  onAttachmentsChange(attachments: ProjectAttachment[]): void;
  onSend(): void;
}

export function ConversationComposer({
  value,
  agents,
  sending,
  disabled = false,
  attachments,
  directAgentStatus = null,
  onChange,
  onAttachmentsChange,
  onSend,
}: ConversationComposerProps) {
  const canSend = !disabled && !sending && (value.trim().length > 0 || attachments.length > 0);

  const removeAttachment = (index: number) => {
    onAttachmentsChange(attachments.filter((_, i) => i !== index));
  };

  const handlePaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = Array.from(event.clipboardData.items)
      .filter(item => item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (imageFiles.length === 0) return;
    event.preventDefault();
    const converted = await Promise.all(imageFiles.map((file, index) =>
      fileToProjectAttachment(file, file.name || `粘贴图片-${attachments.length + index + 1}.png`),
    ));
    onAttachmentsChange([...attachments, ...converted].slice(0, 8));
  };

  return (
    <div className="messages-composer-wrap">
      {directAgentStatus && (
        <div className="messages-composer-status-row">
          <div
            className={`messages-composer-status is-${directAgentStatus.tone}`}
            role={directAgentStatus.tone === 'danger' ? 'alert' : 'status'}
          >
            <span className="messages-composer-status-name">{directAgentStatus.name}</span>
            <span className="messages-composer-status-dot" />
            <span>{directAgentStatus.label}</span>
          </div>
        </div>
      )}
      <div className="messages-composer-shell">
        <div className="messages-composer-input">
          <MentionTextarea
            value={value}
            onChange={onChange}
            onSend={onSend}
            agents={agents}
            busy={disabled || sending}
            placeholder="输入消息，使用 @ 提及 Agent"
            onPaste={handlePaste}
          />
          {attachments.length > 0 && (
            <div className="messages-composer-attachments">
              {attachments.map((attachment, index) => (
                <span
                  key={`${attachment.name}-${index}`}
                  className="messages-composer-attachment"
                  title={`${attachment.name} · ${formatAttachmentSize(attachment.size)}`}
                >
                  <span className="messages-composer-attachment-name">
                    {attachment.name}
                  </span>
                  <span className="messages-composer-attachment-size">
                    {formatAttachmentSize(attachment.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(index)}
                    title="移除附件"
                    className="messages-composer-attachment-remove"
                  >
                    <X size={12} strokeWidth={1.75} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="messages-composer-actions">
          <Button
            className="messages-send-button"
            variant="ghost"
            size="md"
            icon={<Send size={18} />}
            loading={sending}
            disabled={!canSend}
            onClick={onSend}
            aria-label="发送消息"
            title="发送消息"
          />
        </div>
      </div>
    </div>
  );
}
