import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';

type RuntimeStatus = 'idle' | 'deciding' | 'executing' | 'waiting_user' | 'completed' | 'error';
type Tone = 'neutral' | 'info' | 'accent' | 'warn' | 'ok' | 'danger';

interface ManagerProjectViewModule {
  isManagerProjectMetadata(metadata: unknown): boolean;
  parseManagerRuntime(metadata: unknown): {
    status: RuntimeStatus;
    revision: number;
    lastDecisionAt: number | null;
    lastError: string | null;
    pendingUserInput: boolean;
  };
  getManagerRuntimeStatusMeta(status: unknown): {
    label: string;
    tone: Tone;
  };
  getPublicManagerTaskSummaries(tasks: unknown): Array<{
    title: string;
    assignee: string;
    status: string;
    statusLabel: string;
    tone: Tone;
  }>;
  transitionManagerReplyLoading(
    current: boolean,
    event:
      | { type: 'send_started' }
      | { type: 'send_succeeded' }
      | { type: 'send_failed' }
      | { type: 'manager_message' }
      | {
          type: 'runtime_observed';
          recover?: boolean;
          runtime: {
            status: RuntimeStatus;
            revision: number;
            lastDecisionAt: number | null;
            lastError: string | null;
            pendingUserInput: boolean;
          };
        },
  ): boolean;
}

const modulePath = '../../src/features/projects/managerProjectView.js';

async function loadManagerProjectView(): Promise<ManagerProjectViewModule> {
  const loaded = await import(modulePath).catch(() => null);
  assert.ok(loaded, 'managerProjectView 纯 helper 模块应存在');
  return loaded as unknown as ManagerProjectViewModule;
}

const signalDeskCss = readFileSync(
  new URL('../../src/theme/signal-desk.css', import.meta.url),
  'utf8',
);

const idleRuntime = {
  status: 'idle' as const,
  revision: 0,
  lastDecisionAt: null,
  lastError: null,
  pendingUserInput: false,
};

const bossMessage = {
  id: 'message-boss',
  projectId: 'project-1',
  channel: 'general',
  fromId: 'boss',
  fromName: '老板',
  fromRole: 'Boss',
  content: '请推进',
  type: 'message' as const,
  mentions: [],
  createdAt: 1,
};

const chatProps = {
  projectId: 'project-1',
  messages: [bossMessage],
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
};

test('主理人运行状态映射覆盖六种持久化状态并安全兜底未知值', async () => {
  const { getManagerRuntimeStatusMeta } = await loadManagerProjectView();
  const expected = {
    idle: { label: '待命', tone: 'neutral' },
    deciding: { label: '决策中', tone: 'info' },
    executing: { label: '执行中', tone: 'accent' },
    waiting_user: { label: '等待用户', tone: 'warn' },
    completed: { label: '已完成', tone: 'ok' },
    error: { label: '运行异常', tone: 'danger' },
  } as const;

  for (const [status, meta] of Object.entries(expected)) {
    assert.deepEqual(getManagerRuntimeStatusMeta(status), meta);
  }
  for (const status of [undefined, null, '', '   ', '__proto__', 'constructor', 'paused']) {
    assert.deepEqual(getManagerRuntimeStatusMeta(status), expected.idle);
  }
});

test('主理人 runtime 解析保留待处理输入和错误并拒绝畸形 metadata', async () => {
  const {
    isManagerProjectMetadata,
    parseManagerRuntime,
  } = await loadManagerProjectView();

  assert.equal(isManagerProjectMetadata({ mode: 'manager' }), true);
  assert.equal(isManagerProjectMetadata({ mode: 'solo' }), false);
  for (const metadata of [undefined, null, '', '   ', '__proto__', 'constructor', []]) {
    assert.equal(isManagerProjectMetadata(metadata), false);
  }
  assert.deepEqual(parseManagerRuntime({
    managerRuntime: {
      status: 'error',
      revision: 7,
      lastDecisionAt: 123,
      lastError: '  调度队列失败  ',
      pendingUserInput: true,
    },
  }), {
    status: 'error',
    revision: 7,
    lastDecisionAt: 123,
    lastError: '调度队列失败',
    pendingUserInput: true,
  });

  for (const metadata of [
    undefined,
    null,
    '',
    '   ',
    [],
    '__proto__',
    'constructor',
    { managerRuntime: null },
    {
      managerRuntime: {
        status: 'paused',
        revision: -1,
        lastDecisionAt: Number.NaN,
        lastError: 42,
        pendingUserInput: 'true',
      },
    },
  ]) {
    assert.doesNotThrow(() => parseManagerRuntime(metadata));
    assert.deepEqual(parseManagerRuntime(metadata), {
      status: 'idle',
      revision: 0,
      lastDecisionAt: null,
      lastError: null,
      pendingUserInput: false,
    });
  }
});

test('公开任务摘要只输出标题、负责人和安全状态信息', async () => {
  const { getPublicManagerTaskSummaries } = await loadManagerProjectView();
  const summaries = getPublicManagerTaskSummaries([
    {
      id: 'task-1',
      title: '  接口联调  ',
      assignee: 'worker-1',
      status: 'running',
      prompt: '不得公开的执行提示',
      outputSummary: '不得公开的执行结果',
      error: '不得公开的执行错误',
    },
    {
      id: 'task-2',
      title: '',
      assignee: null,
      status: '__proto__',
      prompt: 'secret',
    },
  ]);

  assert.deepEqual(summaries, [
    {
      title: '接口联调',
      assignee: 'worker-1',
      status: 'running',
      statusLabel: '进行中',
      tone: 'warn',
    },
    {
      title: '未命名任务',
      assignee: '未分配',
      status: 'unknown',
      statusLabel: '未知状态',
      tone: 'neutral',
    },
  ]);
  for (const summary of summaries) {
    assert.deepEqual(
      Object.keys(summary).sort(),
      ['assignee', 'status', 'statusLabel', 'title', 'tone'],
    );
    assert.equal('prompt' in summary, false);
    assert.equal('outputSummary' in summary, false);
    assert.equal('error' in summary, false);
  }
  for (const tasks of [undefined, null, '', '   ', '__proto__', 'constructor', {}]) {
    assert.deepEqual(getPublicManagerTaskSummaries(tasks), []);
  }
});

test('主理人发送成功后保持等待，直到回复或非工作 runtime 到达', async () => {
  const { transitionManagerReplyLoading } = await loadManagerProjectView();
  assert.equal(typeof transitionManagerReplyLoading, 'function');

  let loading = transitionManagerReplyLoading(false, { type: 'send_started' });
  assert.equal(loading, true);
  loading = transitionManagerReplyLoading(loading, { type: 'send_succeeded' });
  assert.equal(loading, true, '/say 成功不能提前清除等待态');

  for (const status of ['deciding', 'executing'] as const) {
    loading = transitionManagerReplyLoading(false, {
      type: 'runtime_observed',
      recover: true,
      runtime: { ...idleRuntime, status },
    });
    assert.equal(loading, true, `重载后 ${status} 应恢复等待态`);
  }
  loading = transitionManagerReplyLoading(false, {
    type: 'runtime_observed',
    recover: true,
    runtime: { ...idleRuntime, pendingUserInput: true },
  });
  assert.equal(loading, true, '重载后 pendingUserInput 应恢复等待态');

  loading = transitionManagerReplyLoading(true, { type: 'manager_message' });
  assert.equal(loading, false);
  loading = transitionManagerReplyLoading(loading, {
    type: 'runtime_observed',
    runtime: { ...idleRuntime, status: 'deciding' },
  });
  assert.equal(loading, false, '回复后的旧工作态快照不能重新点亮等待态');
  for (const status of ['idle', 'waiting_user', 'completed', 'error'] as const) {
    loading = transitionManagerReplyLoading(true, {
      type: 'runtime_observed',
      runtime: { ...idleRuntime, status },
    });
    assert.equal(loading, false, `${status} 应结束等待态`);
  }
  assert.equal(
    transitionManagerReplyLoading(true, { type: 'send_failed' }),
    false,
  );
});

test('主理人工作台渲染常开对话、运行 live region、等待气泡和公开任务字段', async () => {
  const board = await import('../../src/components/KanbanBoard.js') as {
    ProjectWorkspace?: ComponentType<any>;
    ProjectHeaderActions?: ComponentType<any>;
  };
  assert.equal(typeof board.ProjectWorkspace, 'function');
  assert.equal(typeof board.ProjectHeaderActions, 'function');

  const html = renderToStaticMarkup(createElement(board.ProjectWorkspace!, {
    mode: 'manager',
    runtime: {
      ...idleRuntime,
      status: 'deciding',
      revision: 2,
      lastError: '决策失败详情',
      pendingUserInput: true,
    },
    tasks: [{
      id: 'task-1',
      title: '公开任务标题',
      assignee: 'worker-1',
      status: 'running',
      prompt: '私密提示词',
      outputSummary: '私密输出摘要',
      error: '私密任务错误',
    }],
    kanban: createElement('div', { 'data-region': 'kanban' }, 'Kanban 内容'),
    chatProps: { ...chatProps, awaitingReply: true, open: false, mobile: true },
  }));
  const actions = renderToStaticMarkup(createElement(board.ProjectHeaderActions!, {
    mode: 'manager',
    busy: false,
    onTick() {},
    onRunAll() {},
  }));

  assert.match(html, /class="project-board-layout project-board-layout--manager"/);
  assert.match(
    html,
    /class="manager-runtime-strip[^"]*" aria-label="主理人运行状态" role="status" aria-live="polite"/,
  );
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /class="project-chat-panel project-chat-panel--manager"/);
  assert.match(html, /width:100%/);
  assert.match(html, /role="status" aria-live="polite"[^>]*>.*Agent 正在回复/s);
  assert.match(html, /<details class="manager-task-summary">/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /公开任务标题/);
  assert.match(html, /worker-1/);
  assert.match(html, /进行中/);
  assert.doesNotMatch(html, /私密提示词|私密输出摘要|私密任务错误/);
  assert.doesNotMatch(html, /data-region="kanban"|Kanban 内容/);
  assert.doesNotMatch(html, /展开协作面板|收起协作面板|project-chat-overlay/);
  assert.doesNotMatch(actions, /Tick 一次|跑完所有/);
});

test('创造模式和 SOLO 模式保留各自看板、推进和对话控制', async () => {
  const board = await import('../../src/components/KanbanBoard.js') as {
    ProjectWorkspace?: ComponentType<any>;
    ProjectHeaderActions?: ComponentType<any>;
  };
  assert.equal(typeof board.ProjectWorkspace, 'function');
  assert.equal(typeof board.ProjectHeaderActions, 'function');

  const creative = renderToStaticMarkup(createElement(board.ProjectWorkspace!, {
    mode: 'creative',
    runtime: idleRuntime,
    tasks: [],
    kanban: createElement('div', { 'data-region': 'kanban' }, '创造模式看板'),
    chatProps: { ...chatProps, messages: [], open: false },
  }));
  const creativeActions = renderToStaticMarkup(createElement(board.ProjectHeaderActions!, {
    mode: 'creative',
    busy: false,
    onTick() {},
    onRunAll() {},
  }));
  assert.match(creative, /data-region="kanban"/);
  assert.match(creative, /展开协作面板/);
  assert.match(creativeActions, /Tick 一次/);
  assert.match(creativeActions, /跑完所有/);

  const solo = renderToStaticMarkup(createElement(board.ProjectWorkspace!, {
    mode: 'solo',
    runtime: idleRuntime,
    tasks: [],
    kanban: createElement('div', { 'data-region': 'kanban' }, '不应出现的看板'),
    chatProps,
  }));
  const soloActions = renderToStaticMarkup(createElement(board.ProjectHeaderActions!, {
    mode: 'solo',
    busy: false,
    onTick() {},
    onRunAll() {},
  }));
  assert.match(solo, /class="project-chat-panel project-chat-panel--solo"/);
  assert.match(solo, /收起协作面板/);
  assert.match(solo, /role="status" aria-live="polite"[^>]*>.*Agent 正在回复/s);
  assert.doesNotMatch(solo, /data-region="kanban"/);
  assert.equal(soloActions, '');
});

test('主理人工作台移动端取消固定聊天宽度且不使用覆盖层', () => {
  assert.match(
    signalDeskCss,
    /\.project-chat-panel--manager\s*\{[^}]*width:\s*100%\s*!important/s,
  );
  assert.match(
    signalDeskCss,
    /\.manager-runtime-strip\s*\{\s*display:\s*flex;[^}]*flex-wrap:\s*wrap/s,
  );
  assert.match(
    signalDeskCss,
    /@media \(max-width: 760px\)[\s\S]*?\.project-chat-panel--manager\s*\{[^}]*position:\s*static[^}]*width:\s*100%\s*!important/s,
  );
  assert.doesNotMatch(
    signalDeskCss,
    /\.project-chat-panel--manager\s*\{[^}]*width:\s*360px/s,
  );
});
