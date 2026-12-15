import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ProjectHeaderActions,
  ProjectWorkspace,
} from '../../src/components/KanbanBoard.js';
import {
  buildCreateProjectPayload,
  getProjectCreatedOptions,
} from '../../src/components/dashboard/ChatInputBox.js';

const chatInputSource = readFileSync(
  new URL('../../src/components/dashboard/ChatInputBox.tsx', import.meta.url),
  'utf8',
);

const appSource = readFileSync(
  new URL('../../src/App.tsx', import.meta.url),
  'utf8',
);

const apiSource = readFileSync(
  new URL('../../src/api/client.ts', import.meta.url),
  'utf8',
);

test('ChatInputBox 提供创造模式和 SOLO 模式，创建参数保持模式隔离', () => {
  assert.match(chatInputSource, /创造模式/);
  assert.match(chatInputSource, /SOLO 模式/);
  const common = {
    text: '推进任务',
    projectDir: '/tmp/project',
    workflowId: 'standard',
    agentId: 'solo-agent',
    managerAgentId: 'manager-agent',
    responseMode: 'planned' as const,
    executionPolicy: 'auto' as const,
    attachments: [],
  };
  assert.deepEqual(buildCreateProjectPayload({
    ...common,
    mode: 'creative',
  }), {
    title: '新的创造项目',
    initialMessage: '推进任务',
    projectDir: '/tmp/project',
    mode: 'creative',
    workflowId: 'standard',
    responseMode: 'planned',
    executionPolicy: 'auto',
  });
  assert.deepEqual(buildCreateProjectPayload({
    ...common,
    mode: 'solo',
  }), {
    title: '新的 SOLO 对话',
    initialMessage: '推进任务',
    projectDir: '/tmp/project',
    mode: 'solo',
    agentId: 'solo-agent',
    responseMode: 'planned',
    executionPolicy: 'auto',
  });
  assert.deepEqual(getProjectCreatedOptions('creative'), { autoStart: true });
  assert.deepEqual(getProjectCreatedOptions('solo'), { autoStart: false });
});

test('ChatInputBox 根据三种项目模式切换任务提示', () => {
  assert.match(chatInputSource, /creative: '描述目标、交付物与约束，团队将按所选流程协作推进…'/);
  assert.match(chatInputSource, /solo: '告诉当前 Agent 具体要完成的任务或要解决的问题…'/);
  assert.match(chatInputSource, /manager: '说明目标、优先级与约束，由主理人拆解任务并协调团队推进…'/);
  assert.match(chatInputSource, /placeholder=\{PROJECT_MODE_PLACEHOLDERS\[projectMode\]\}/);
});

test('ChatInputBox 创造模式选择 workflow,SOLO 模式才选择 Agent', () => {
  assert.match(chatInputSource, /api\.workflows\(\)/);
  assert.match(chatInputSource, /projectMode === 'solo' && \(/);
  assert.match(chatInputSource, /projectMode === 'creative' && \(/);
  assert.match(chatInputSource, /WorkflowMenu/);
});

test('App 创建 SOLO 项目后不自动 tick', () => {
  assert.match(appSource, /autoStart/);
  assert.match(appSource, /if \(!options\?\.autoStart\) return/);
  assert.match(appSource, /await api\.tick\(projectId\)/);
});

test('KanbanBoard 在 SOLO 项目中隐藏任务推进区域只保留对话', () => {
  const workspace = renderToStaticMarkup(createElement(ProjectWorkspace, {
    mode: 'solo',
    runtime: {
      status: 'idle',
      revision: 0,
      lastDecisionAt: null,
      lastError: null,
      pendingUserInput: false,
    },
    tasks: [],
    kanban: createElement('div', { 'data-region': 'kanban' }, '任务推进区域'),
    chatProps: {
      projectId: 'project-1',
      messages: [],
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
  const actions = renderToStaticMarkup(createElement(ProjectHeaderActions, {
    mode: 'solo',
    busy: false,
    onTick() {},
    onRunAll() {},
  }));

  assert.match(workspace, /project-chat-panel--solo/);
  assert.match(workspace, /收起协作面板/);
  assert.doesNotMatch(workspace, /data-region="kanban"|任务推进区域/);
  assert.equal(actions, '');
});

test('API 类型支持项目 mode 和 agent 消息类型', () => {
  assert.match(apiSource, /mode\?: 'creative' \| 'solo'/);
  assert.match(apiSource, /'message' \| 'system' \| 'agent' \| 'tool' \| 'thought'/);
});

// ==== 由 feat/local-repo-execution 合并引入的辅助声明 ====
const boardSource = readFileSync(
  new URL('../../src/components/KanbanBoard.tsx', import.meta.url),
  'utf8',
);

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
