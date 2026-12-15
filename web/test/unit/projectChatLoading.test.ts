import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProjectWorkspace } from '../../src/components/KanbanBoard.js';
import { readFileSync } from 'node:fs';

const idleRuntime = {
  status: 'idle' as const,
  revision: 0,
  lastDecisionAt: null,
  lastError: null,
  pendingUserInput: false,
};

test('项目对话发送后在消息流里展示等待 Agent 回复状态', () => {
  const html = renderToStaticMarkup(createElement(ProjectWorkspace, {
    mode: 'creative',
    runtime: idleRuntime,
    tasks: [],
    chatProps: {
      projectId: 'project-1',
      messages: [],
      input: '',
      setInput() {},
      attachments: [],
      setAttachments() {},
      onSend() {},
      busy: false,
      awaitingReply: true,
      open: true,
      mobile: false,
      onToggle() {},
      agents: [],
    },
  }));

  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /Agent 正在回复/);
});

test('SOLO 项目最后一条仍是老板消息时展示等待回复状态', () => {
  const html = renderToStaticMarkup(createElement(ProjectWorkspace, {
    mode: 'solo',
    runtime: idleRuntime,
    tasks: [],
    chatProps: {
      projectId: 'project-1',
      messages: [{
        id: 'message-1',
        projectId: 'project-1',
        channel: 'general',
        fromId: 'boss',
        fromName: '老板',
        fromRole: 'Boss',
        content: '继续推进',
        type: 'message',
        mentions: [],
        createdAt: 1,
      }],
      input: '',
      setInput() {},
      attachments: [],
      setAttachments() {},
      onSend() {},
      busy: false,
      awaitingReply: false,
      open: true,
      mobile: false,
      onToggle() {},
      agents: [],
    },
  }));

  assert.match(html, /project-chat-panel--solo/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /Agent 正在回复/);
});

// ==== 由 feat/local-repo-execution 合并引入的辅助声明 ====
const boardSource = readFileSync(
  new URL('../../src/components/KanbanBoard.tsx', import.meta.url),
  'utf8',
);

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('消息流滚动依赖等待态变化', () => {
  assert.match(boardSource, /\[messages\.length, showReplyLoading\]/);
})
