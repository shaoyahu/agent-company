import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type {
  ApprovalRequest,
  ExecutionEvent,
  ExecutionRun,
} from '../../src/api/client.ts';
import {
  advanceProjectGeneration,
  advanceSelectedRunGeneration,
  approvalActionState,
  appendExecutionEvent,
  boundedPayloadText,
  captureExecutionContext,
  captureProjectRequestContext,
  createExecutionReviewGenerationState,
  executionActionGate,
  executionConnectionRefresh,
  isExecutionContextCurrent,
  isProjectRequestContextCurrent,
  mergeApproval,
  mergeApprovalList,
  mergeApprovalsForRun,
  mergeExecutionEventPage,
  mergeExecutionRun,
  mergeExecutionRunList,
  nextExecutionSequence,
  createApprovalPromptState,
  dismissApprovalPrompt,
  extractParallelIntegrationConflict,
  receiveApprovalPrompt,
  resetApprovalPromptForProject,
  upsertProjectExecution,
} from '../../src/features/execution/executionReviewModel.ts';
import {
  parseExecutionDetailResponse,
  parseExecutionEventsResponse,
  parseExecutionListResponse,
  parsePublicApproval,
} from '../../src/features/execution/executionDtos.ts';
import { PATH_REDACTION_VECTORS } from '../../../test/fixtures/executionSafetyVectors.ts';

const panelSource = readFileSync(
  new URL('../../src/features/execution/ExecutionReviewPanel.tsx', import.meta.url),
  'utf8',
);
const approvalSource = readFileSync(
  new URL('../../src/features/execution/ExecutionApprovalDialog.tsx', import.meta.url),
  'utf8',
);
const boardSource = readFileSync(
  new URL('../../src/components/KanbanBoard.tsx', import.meta.url),
  'utf8',
);
const cssSource = readFileSync(
  new URL('../../src/features/execution/execution.css', import.meta.url),
  'utf8',
);

function run(overrides: Partial<ExecutionRun> = {}): ExecutionRun {
  return {
    id: 'run-1',
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    baseCommit: 'a'.repeat(40),
    managedBranch: 'agent/p1/run-1',
    status: 'completed',
    reviewStatus: 'pending',
    cleanupStatus: 'pending',
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function event(sequence: number, overrides: Partial<ExecutionEvent> = {}): ExecutionEvent {
  return {
    id: `event-${sequence}`,
    executionRunId: 'run-1',
    sequence,
    type: 'log',
    payload: { chunk: `日志 ${sequence}` },
    truncated: false,
    createdAt: sequence,
    ...overrides,
  };
}

function approval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: 'approval-1',
    executionRunId: 'run-1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    scope: { type: 'run', id: 'run-1' },
    permission: 'workspace.write',
    operation: {},
    enforcement: 'audited',
    status: 'pending',
    expiresAt: 10_000,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

test('运行状态门禁只允许合法时机执行 accept、rework、cancel 和 discard', () => {
  assert.deepEqual(executionActionGate(run()), {
    canAccept: true,
    canRework: true,
    canCancel: false,
    canDiscard: true,
  });
  assert.deepEqual(executionActionGate(run({ status: 'running' })), {
    canAccept: false,
    canRework: false,
    canCancel: true,
    canDiscard: false,
  });
  assert.deepEqual(executionActionGate(run({
    reviewStatus: 'accepted',
  })), {
    canAccept: false,
    canRework: false,
    canCancel: false,
    canDiscard: false,
  });
  assert.deepEqual(executionActionGate(run({
    reviewStatus: 'rework',
  })), {
    canAccept: false,
    canRework: false,
    canCancel: false,
    canDiscard: true,
  });
  for (const cleanupStatus of ['pending', 'failed'] as const) {
    assert.equal(executionActionGate(run({
      reviewStatus: 'discarded',
      cleanupStatus,
    })).canDiscard, true);
  }
  for (const cleanupStatus of ['running', 'completed'] as const) {
    assert.equal(executionActionGate(run({
      reviewStatus: 'discarded',
      cleanupStatus,
    })).canDiscard, false);
  }
  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.doesNotThrow(() => executionActionGate(value as never));
    assert.deepEqual(executionActionGate(value as never), {
      canAccept: false,
      canRework: false,
      canCancel: false,
      canDiscard: false,
    });
  }
});

test('延迟 HTTP 初始页与中途 WS 事件合并去重且 cursor 只跟随 HTTP 页', () => {
  const afterRealtime = appendExecutionEvent(
    [],
    event(150),
    'p1',
    'run-1',
    'p1',
  );
  const firstPage = mergeExecutionEventPage(
    afterRealtime,
    [event(1), event(2), event(150, { payload: { text: 'HTTP 去重' } })],
    0,
    100,
  );
  assert.deepEqual(firstPage.events.map(item => item.sequence), [1, 2, 150]);
  assert.deepEqual(firstPage.events.find(item => item.sequence === 150)?.payload, {
    text: 'HTTP 去重',
  });
  assert.equal(firstPage.cursor, 150);
  assert.equal(firstPage.hasMore, false);

  const realtimeHighSequenceOnly = mergeExecutionEventPage(
    [event(150)],
    [event(1), event(2)],
    0,
    100,
  );
  assert.equal(realtimeHighSequenceOnly.cursor, 2);
});

test('运行请求上下文同时校验项目代际、选中运行代际、projectId 和 runId', () => {
  const context = captureExecutionContext(3, 5, 'p1', 'run-1');
  assert.equal(isExecutionContextCurrent(context, 3, 5, 'p1', 'run-1'), true);
  assert.equal(isExecutionContextCurrent(context, 4, 5, 'p1', 'run-1'), false);
  assert.equal(isExecutionContextCurrent(context, 3, 6, 'p1', 'run-1'), false);
  assert.equal(isExecutionContextCurrent(context, 3, 5, 'p2', 'run-1'), false);
  assert.equal(isExecutionContextCurrent(context, 3, 5, 'p1', 'run-2'), false);
});

test('面板打开切换项目后，选中运行 effect 不会使新项目 loadRuns 响应失效', () => {
  let state = advanceProjectGeneration(
    createExecutionReviewGenerationState(),
  );
  const oldProjectRequest = captureProjectRequestContext(state, 'p1');
  state = advanceSelectedRunGeneration(state);
  assert.equal(
    isProjectRequestContextCurrent(oldProjectRequest, state, 'p1'),
    true,
  );

  state = advanceProjectGeneration(state);
  const newProjectRequest = captureProjectRequestContext(state, 'p2');
  state = advanceSelectedRunGeneration(state);
  assert.equal(
    isProjectRequestContextCurrent(oldProjectRequest, state, 'p2'),
    false,
  );
  assert.equal(
    isProjectRequestContextCurrent(newProjectRequest, state, 'p2'),
    true,
  );
});

test('连接代际增加要求回读列表、当前详情并从 HTTP cursor 补事件', () => {
  assert.deepEqual(executionConnectionRefresh(2, 3, 'run-1', 42), {
    shouldReloadRuns: true,
    detailRunId: 'run-1',
    eventAfterSequence: 42,
  });
  assert.deepEqual(executionConnectionRefresh(3, 3, 'run-1', 42), {
    shouldReloadRuns: false,
    detailRunId: null,
    eventAfterSequence: null,
  });
});

test('授权仅 pending 且未过期时可操作', () => {
  const pending = {
    id: 'approval-1',
    executionRunId: 'run-1',
    agentId: 'agent-1',
    executorId: 'executor-1',
    scope: { type: 'run' as const, id: 'run-1' },
    permission: 'workspace.delete' as const,
    operation: {},
    enforcement: 'audited' as const,
    status: 'pending' as const,
    expiresAt: 2_000,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.deepEqual(approvalActionState(pending, 1_000), {
    canResolve: true,
    message: null,
  });
  assert.deepEqual(approvalActionState({ ...pending, expiresAt: 1_000 }, 1_000), {
    canResolve: false,
    message: '授权请求已过期',
  });
  assert.deepEqual(approvalActionState({ ...pending, status: 'resolved' }, 1_000), {
    canResolve: false,
    message: '授权请求已处理',
  });
  for (const value of [undefined, null, '', '__proto__', 'constructor']) {
    assert.equal(approvalActionState(value, 1_000).canResolve, false);
  }
});

test('运行实时更新只合并当前项目并按时间倒序', () => {
  const existing = [
    run({ id: 'run-old', createdAt: 1 }),
    run({ id: 'run-new', createdAt: 3 }),
  ];
  const updated = upsertProjectExecution(
    existing,
    run({ id: 'run-old', createdAt: 1, updatedAt: 8, status: 'failed' }),
    'p1',
  );
  assert.deepEqual(updated.map(item => item.id), ['run-new', 'run-old']);
  assert.equal(updated[1]?.status, 'failed');
  assert.strictEqual(
    upsertProjectExecution(updated, run({ projectId: 'old-project' }), 'p1'),
    updated,
  );
});

test('延迟 HTTP 运行列表与详情不会覆盖较新的 WS 状态', () => {
  const websocketRun = run({
    status: 'completed',
    completedAt: 20,
    updatedAt: 20,
  });
  const delayedHttpRun = run({
    status: 'running',
    updatedAt: 10,
  });
  assert.equal(
    mergeExecutionRun(websocketRun, delayedHttpRun).status,
    'completed',
  );
  assert.equal(
    mergeExecutionRunList([websocketRun], [delayedHttpRun], 'p1')[0]?.status,
    'completed',
  );
  assert.equal(
    mergeExecutionRun(
      websocketRun,
      run({ status: 'verifying', updatedAt: 20 }),
    ).status,
    'completed',
  );
  assert.equal(
    mergeExecutionRun(
      run({ status: 'verifying', updatedAt: 20 }),
      run({ status: 'running', updatedAt: 20 }),
    ).status,
    'verifying',
  );
});

test('延迟 HTTP pending 授权不会覆盖较新的 resolved 或 expired 状态', () => {
  const pending = approval({ status: 'pending', updatedAt: 10 });
  const resolved = approval({
    status: 'resolved',
    decision: 'allow',
    resolvedAt: 20,
    updatedAt: 20,
  });
  const expired = approval({
    status: 'expired',
    resolvedAt: 20,
    updatedAt: 20,
  });
  assert.equal(mergeApproval(resolved, pending).status, 'resolved');
  assert.equal(mergeApproval(expired, pending).status, 'expired');
  assert.equal(
    mergeApproval(
      resolved,
      approval({ status: 'pending', updatedAt: 20 }),
    ).status,
    'resolved',
  );
  assert.equal(
    mergeApprovalList([resolved], [pending])[0]?.status,
    'resolved',
  );
});

test('详情、HTTP 和 WS 授权仅合并当前运行且终态按 id 替换', () => {
  const current = approval({ id: 'approval-current' });
  const otherRun = approval({
    id: 'approval-other',
    executionRunId: 'run-2',
  });
  const crossRunCollision = approval({
    id: current.id,
    executionRunId: 'run-2',
    status: 'resolved',
    decision: 'deny',
    updatedAt: 20,
  });
  const resolved = approval({
    id: current.id,
    status: 'resolved',
    decision: 'allow',
    resolvedAt: 20,
    updatedAt: 20,
  });

  assert.deepEqual(
    mergeApprovalsForRun([current], [otherRun, crossRunCollision], 'run-1'),
    [current],
  );
  assert.deepEqual(
    mergeApprovalsForRun([current], [resolved], 'run-1'),
    [resolved],
  );
  assert.deepEqual(
    mergeApprovalsForRun([otherRun], [current], 'run-1'),
    [current],
  );
});

test('关闭授权后同一 id 的重复 render 或 event 不重开，仅新 id 打开', () => {
  let state = createApprovalPromptState<ApprovalRequest>('p1');
  const first = approval({ id: 'approval-1' });

  state = receiveApprovalPrompt(state, first, 'run-1', 100);
  assert.equal(state.activeApproval?.id, 'approval-1');

  state = dismissApprovalPrompt(state);
  assert.equal(state.activeApproval, null);
  assert.equal(state.handledApprovalIds.has('approval-1'), true);

  state = receiveApprovalPrompt(state, first, 'run-1', 100);
  state = receiveApprovalPrompt(
    state,
    approval({ id: 'approval-1', updatedAt: 3 }),
    'run-1',
    100,
  );
  assert.equal(state.activeApproval, null);

  state = receiveApprovalPrompt(
    state,
    approval({ id: 'approval-2' }),
    'run-1',
    100,
  );
  assert.equal(state.activeApproval?.id, 'approval-2');
});

test('授权提示忽略跨运行事件，终态关闭同 id，项目切换清空已处理集合', () => {
  let state = createApprovalPromptState<ApprovalRequest>('p1');
  state = receiveApprovalPrompt(
    state,
    approval({ id: 'approval-other', executionRunId: 'run-2' }),
    'run-1',
    100,
  );
  assert.equal(state.activeApproval, null);

  state = receiveApprovalPrompt(
    state,
    approval({ id: 'approval-1' }),
    'run-1',
    100,
  );
  state = receiveApprovalPrompt(
    state,
    approval({
      id: 'approval-1',
      status: 'expired',
      updatedAt: 20,
    }),
    'run-1',
    100,
  );
  assert.equal(state.activeApproval, null);
  assert.equal(state.handledApprovalIds.has('approval-1'), true);

  state = resetApprovalPromptForProject(state, 'p2');
  assert.equal(state.projectId, 'p2');
  assert.equal(state.handledApprovalIds.size, 0);
  state = receiveApprovalPrompt(
    state,
    approval({ id: 'approval-1' }),
    'run-1',
    100,
  );
  assert.equal(state.activeApproval?.id, 'approval-1');
});

test('HTTP 运行响应按 public DTO 白名单重建且不保留敏感 extra', () => {
  const rawRun = {
    ...run(),
    worktreePath: '/Users/private/worktree',
    idempotencyKey: 'task:secret',
    permissionSnapshot: { 'workspace.read': 'allow' },
    error: 'raw error',
    extra: '必须丢弃',
  };
  const list = parseExecutionListResponse({
    executions: [rawRun],
    extra: '必须丢弃',
  });
  assert.equal(list.executions.length, 1);
  assert.equal('worktreePath' in list.executions[0]!, false);
  assert.equal('error' in list.executions[0]!, false);

  const detail = parseExecutionDetailResponse({
    execution: rawRun,
    approvals: [{
      id: 'approval-1',
      executionRunId: 'run-1',
      agentId: 'agent-dev',
      executorId: 'claude-code',
      scope: { type: 'run', id: 'run-1' },
      permission: 'workspace.delete',
      operation: {
        action: 'delete',
        input: { path: 'src/a.ts', token: 'secret', extra: true },
        error: 'raw error',
        extra: true,
      },
      enforcement: 'audited',
      status: 'pending',
      expiresAt: 100,
      createdAt: 1,
      updatedAt: 1,
      extra: true,
    }],
    artifacts: [{
      id: 'artifact-1',
      type: 'git_diff',
      fileName: 'git.diff',
      size: 10,
      sha: 'a'.repeat(64),
      metadata: {
        contentPreview: 'diff',
        apiKey: 'secret',
        sourcePath: 'C:\\Users\\private\\source',
      },
      path: '/Users/private/artifact',
      extra: true,
    }],
    extra: true,
  });
  assert.deepEqual(detail.approvals[0]?.operation, {
    action: 'delete',
    input: { path: 'src/a.ts', extra: true },
    extra: true,
  });
  assert.deepEqual(detail.artifacts[0], {
    id: 'artifact-1',
    type: 'git_diff',
    fileName: 'git.diff',
    size: 10,
    sha: 'a'.repeat(64),
    metadata: {
      contentPreview: 'diff',
      sourcePath: '[本机路径已隐藏]',
    },
  });

  const page = parseExecutionEventsResponse({
    events: [{
      ...event(1),
      payload: { text: 'ok', token: 'secret', extra: true },
      extra: true,
    }],
    afterSequence: 0,
    limit: 100,
    extra: true,
  });
  assert.deepEqual(page.events[0]?.payload, { text: 'ok' });
});

test('并行汇合冲突从项目 metadata 安全提取给项目页展示', () => {
  const conflict = extractParallelIntegrationConflict({
    workflowRuntime: {
      parallelGroups: {
        join: {
          integrationConflict: {
            error: '合并并行分支 parallel-2 失败',
            sourceHandle: 'parallel-2',
            managedBranch: 'agent/p1/join-conflict',
            worktreePath: '/worktrees/p1/join-conflict',
            token: 'secret',
          },
        },
      },
    },
  });

  assert.deepEqual(conflict, {
    joinNodeId: 'join',
    error: '合并并行分支 parallel-2 失败',
    sourceHandle: 'parallel-2',
    managedBranch: 'agent/p1/join-conflict',
    worktreePath: '/worktrees/p1/join-conflict',
  });

  for (const metadata of [
    undefined,
    null,
    '',
    { workflowRuntime: null },
    { workflowRuntime: { parallelGroups: { constructor: {} } } },
  ]) {
    assert.equal(extractParallelIntegrationConflict(metadata), null);
  }
});

test('项目页展示并行汇合冲突 worktree，避免只停在失败状态', () => {
  assert.match(boardSource, /extractParallelIntegrationConflict/);
  assert.match(boardSource, /并行汇合冲突/);
  assert.match(boardSource, /parallelConflict\.worktreePath/);
  assert.match(boardSource, /parallelConflict\.managedBranch/);
});

test('Web 授权 DTO 保留真实工具参数并与 Server 共用路径脱敏向量', () => {
  const parsed = parsePublicApproval({
    ...approval(),
    operation: {
      edit: {
        file_path: '/Users/alice/repo/src/index.ts',
        old_string: 'before',
        new_string: 'after',
        replace_all: true,
        Api_Token: 'private',
      },
      grep: {
        pattern: 'TODO',
        include: '*.ts',
      },
      bash: {
        command: 'npm test',
        cookie: 'private',
      },
    },
  });
  assert.deepEqual(parsed?.operation, {
    edit: {
      file_path: '[本机路径已隐藏]',
      old_string: 'before',
      new_string: 'after',
      replace_all: true,
    },
    grep: {
      pattern: 'TODO',
      include: '*.ts',
    },
    bash: {
      command: 'npm test',
    },
  });

  for (const vector of PATH_REDACTION_VECTORS) {
    const result = parsePublicApproval({
      ...approval(),
      operation: { summary: vector.input },
    });
    assert.equal(result?.operation.summary, vector.expected, vector.input);
  }
});

test('Web 授权安全摘要不执行访问器或 toJSON，并拒绝异常 Proxy 与有界截断', () => {
  let getterCalls = 0;
  let toJSONCalls = 0;
  const withGetter = {};
  Object.defineProperty(withGetter, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'private';
    },
  });
  const hostileProxy = new Proxy({}, {
    ownKeys() {
      throw new Error('不得展开 Proxy');
    },
  });
  const transparentProxy = new Proxy({ command: 'echo unsafe' }, {});

  for (const operation of [
    withGetter,
    hostileProxy,
    {
      command: 'echo safe',
      toJSON() {
        toJSONCalls += 1;
        return { command: 'unsafe' };
      },
    },
  ]) {
    assert.doesNotThrow(() => parsePublicApproval({
      ...approval(),
      operation,
    }));
    assert.deepEqual(parsePublicApproval({
      ...approval(),
      operation,
    })?.operation, {});
  }
  assert.equal(getterCalls, 0);
  assert.equal(toJSONCalls, 0);
  assert.deepEqual(parsePublicApproval({
    ...approval(),
    operation: transparentProxy,
  })?.operation, {});

  let deep: Record<string, unknown> = { leaf: '保留' };
  for (let index = 0; index < 20; index += 1) deep = { nested: deep };
  const bounded = parsePublicApproval({
    ...approval(),
    operation: {
      text: 'x'.repeat(20_000),
      deep,
      keys: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`key_${index}`, index]),
      ),
      items: Array.from({ length: 200 }, (_, index) => index),
    },
  })?.operation;
  assert.ok(bounded);
  assert.ok((bounded.text as string).length < 20_000);
  assert.ok(Object.keys(bounded.keys as object).length < 200);
  assert.ok((bounded.items as unknown[]).length < 200);
});

test('运行事件按 sequence 去重递增，旧项目和旧运行事件不会覆盖当前详情', () => {
  const initial = [event(2)];
  assert.deepEqual(
    appendExecutionEvent(initial, event(1), 'p1', 'run-1', 'p1')
      .map(item => item.sequence),
    [1, 2],
  );
  assert.deepEqual(
    appendExecutionEvent(initial, event(2, { payload: { chunk: '更新' } }), 'p1', 'run-1', 'p1'),
    [event(2, { payload: { chunk: '更新' } })],
  );
  assert.strictEqual(
    appendExecutionEvent(initial, event(3), 'old-project', 'run-1', 'p1'),
    initial,
  );
  assert.strictEqual(
    appendExecutionEvent(initial, event(3, { executionRunId: 'old-run' }), 'p1', 'run-1', 'p1'),
    initial,
  );
  assert.equal(nextExecutionSequence([event(2), event(9), event(4)]), 9);
  assert.equal(nextExecutionSequence([]), 0);
});

test('日志和 diff 文本有硬上限且 hostile payload 不抛', () => {
  const bounded = boundedPayloadText({ chunk: 'x'.repeat(50_000) }, 12_000);
  assert.ok(bounded.length <= 12_100);
  assert.match(bounded, /已截断/);
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    { toJSON() { throw new Error('boom'); } },
  ]) {
    assert.doesNotThrow(() => boundedPayloadText(value));
  }
});

test('运行审查面板提供完整中文 Tabs、分页加载和明确操作反馈', () => {
  for (const label of ['概览', '变更文件', 'Diff', '验证', '执行日志', '授权']) {
    assert.match(panelSource, new RegExp(`['"]${label}['"]`));
  }
  assert.match(panelSource, /afterSequence/);
  assert.match(panelSource, /limit:\s*EVENT_PAGE_SIZE/);
  assert.match(panelSource, /EVENT_PAGE_SIZE\s*=\s*100/);
  assert.match(panelSource, /setEventCursor/);
  assert.doesNotMatch(panelSource, /nextExecutionSequence\(events\)/);
  assert.match(panelSource, /已接受，未自动合并/);
  assert.match(panelSource, /useConfirm/);
  assert.match(panelSource, /取消运行/);
  assert.match(panelSource, /废弃运行/);
  assert.doesNotMatch(panelSource, /window\.confirm/);
});

test('审查面板合并 HTTP/WS 事件并按连接代际回读', () => {
  assert.match(panelSource, /connectionGeneration/);
  assert.match(panelSource, /mergeExecutionEventPage/);
  assert.match(panelSource, /const mergedRun = mergeExecutionRun/);
  assert.match(panelSource, /mergedRun\.status !== 'awaiting_approval'/);
  assert.doesNotMatch(
    panelSource,
    /lastEvent\.run\.status !== 'awaiting_approval'/,
  );
  assert.match(panelSource, /executionConnectionRefresh/);
  assert.match(panelSource, /eventCursorRef/);
  assert.doesNotMatch(panelSource, /replace\s*\?\s*\[\]\s*:\s*current/);
});

test('所有 mutation 和 confirm 都校验 generation、projectId、runId 上下文', () => {
  assert.match(panelSource, /captureExecutionContext/);
  assert.match(panelSource, /isExecutionContextCurrent/);
  assert.match(panelSource, /projectIdRef/);
  assert.match(panelSource, /projectGeneration/);
  assert.match(panelSource, /selectedRunGeneration/);
  assert.match(panelSource, /cancelConfirm/);
  assert.match(panelSource, /dismissApprovalPrompt/);
  assert.doesNotMatch(panelSource, /\bgenerationRef\b/);
  assert.match(panelSource, /current\.activeApproval\?\.executionRunId === selectedRunId/);
});

test('Artifact 仅显示公开文件名并从安全 metadata 读取有界预览', () => {
  assert.match(panelSource, /artifact\.fileName/);
  assert.match(panelSource, /artifact\.metadata\.contentPreview/);
  assert.match(panelSource, /artifact\.metadata\.contentTruncated/);
  assert.match(panelSource, /内容预览已截断/);
  assert.doesNotMatch(panelSource, /artifact\.path/);
});

test('授权 Dialog 只提供拒绝和允许一次，并展示完整授权上下文', () => {
  assert.match(approvalSource, /本次操作/);
  assert.match(approvalSource, /作用范围/);
  assert.match(approvalSource, /执行强度/);
  assert.match(approvalSource, /过期时间/);
  assert.match(approvalSource, /允许一次/);
  assert.match(approvalSource, /拒绝/);
  assert.match(approvalSource, /已安全隔离|委托执行器限制|仅事后审计/);
  assert.doesNotMatch(approvalSource, /永久授权|始终允许/);
  assert.match(approvalSource, /approvalActionState/);
  assert.match(approvalSource, /disabled=\{busy \|\| !actionState\.canResolve\}/);
  assert.match(approvalSource, /此请求已失效/);
});

test('运行详情 Tabs 提供 tablist、tab、tabpanel 和 aria-selected', () => {
  assert.match(panelSource, /role="tablist"/);
  assert.match(panelSource, /role="tab"/);
  assert.match(panelSource, /aria-selected=\{tab === item\.id\}/);
  assert.match(panelSource, /role="tabpanel"/);
});

test('项目页提供带图标和 tooltip 的运行审查入口并复用全局 WebSocket', () => {
  assert.match(boardSource, /ExecutionReviewPanel/);
  assert.match(boardSource, /运行审查/);
  assert.match(boardSource, /title="查看运行审查"/);
  assert.match(boardSource, /lastEvent=\{lastEvent\}/);
  assert.doesNotMatch(boardSource, /useWebSocket\(\)/);
});

test('审查布局约束长文本、圆角和移动端不重叠', () => {
  assert.match(cssSource, /\.execution-code-block[\s\S]*max-height:/);
  assert.match(cssSource, /\.execution-code-block[\s\S]*overflow:/);
  assert.match(cssSource, /overflow-wrap:\s*anywhere/);
  assert.match(cssSource, /@media \(max-width: 720px\)/);
  assert.doesNotMatch(cssSource, /border-radius:\s*(?:9|[1-9]\d+)px/);
});
