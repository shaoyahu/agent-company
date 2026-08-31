import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Agent } from '../../src/api/client.js';
import type { ProjectAttachment } from '../../src/features/dashboard/attachments.js';
import {
  agentRoleLabel,
  buildCreateProjectPayload,
  getDefaultManagerAgentId,
  getManagerCandidates,
  getProjectCreatedOptions,
  getProjectModeTransition,
  getProjectTitle,
  hasDistinctConfiguredWorker,
  isConfiguredAgent,
  isProjectCreationDisabled,
  isManagerSelectionReady,
  isProjectModeReady,
} from '../../src/components/dashboard/ChatInputBox.js';

const chatInputSource = readFileSync(
  new URL('../../src/components/dashboard/ChatInputBox.tsx', import.meta.url),
  'utf8',
);

const dashboardCss = readFileSync(
  new URL('../../src/features/dashboard/dashboard.css', import.meta.url),
  'utf8',
);

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    department: '研发',
    role: 'worker',
    llm: 'default-llm',
    systemPrompt: '',
    tools: [],
    enabled: true,
    executor: 'llm',
    ...overrides,
  };
}

test('经理候选包含已启用且执行器配置完整的 LLM 与 CLI Agent', () => {
  const llmAgent = agent('llm-manager');
  const implicitLlmAgent = agent('implicit-llm-manager', { executor: undefined });
  const cliAgent = agent('cli-manager', {
    executor: 'cli',
    llm: '',
    cliTool: 'claude-code',
    cliModel: 'sonnet',
  });
  const disabled = agent('disabled', { enabled: false });
  const missingLlm = agent('missing-llm', { llm: '   ' });
  const missingCliModel = agent('missing-cli-model', {
    executor: 'cli',
    cliTool: 'claude-code',
    cliModel: '',
  });
  const unknownExecutor = agent('unknown-executor', {
    executor: '__proto__' as Agent['executor'],
  });

  assert.equal(isConfiguredAgent(undefined), false);
  assert.equal(isConfiguredAgent(null), false);
  assert.deepEqual(
    getManagerCandidates([
      llmAgent,
      implicitLlmAgent,
      cliAgent,
      disabled,
      missingLlm,
      missingCliModel,
      unknownExecutor,
    ]).map(candidate => candidate.id),
    ['llm-manager', 'implicit-llm-manager', 'cli-manager'],
  );
});

test('经理模式要求所选主理人之外还有配置完整的启用 worker', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');
  const disabledWorker = agent('disabled-worker', { enabled: false });
  const incompleteWorker = agent('incomplete-worker', {
    executor: 'cli',
    llm: '',
    cliTool: 'claude-code',
    cliModel: '',
  });

  assert.equal(hasDistinctConfiguredWorker([manager, worker], manager.id), true);
  assert.equal(hasDistinctConfiguredWorker([worker], worker.id), false);
  assert.equal(
    hasDistinctConfiguredWorker([manager, disabledWorker, incompleteWorker], manager.id),
    false,
  );
});

test('经理创建只接受仍在候选列表且拥有独立 worker 的选择', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');
  const disabledManager = agent('disabled-manager', {
    role: 'head',
    enabled: false,
  });

  assert.equal(isManagerSelectionReady([manager, worker], manager.id), true);
  assert.equal(isManagerSelectionReady([manager, worker], 'missing'), false);
  assert.equal(isManagerSelectionReady([disabledManager, worker], disabledManager.id), false);
  assert.equal(isManagerSelectionReady([worker], worker.id), false);
  assert.equal(isManagerSelectionReady([], '__proto__'), false);
});

test('经理默认值优先保留有效选择，否则选择能留下独立 worker 的候选', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');

  assert.equal(getDefaultManagerAgentId([manager, worker], manager.id), manager.id);
  assert.equal(getDefaultManagerAgentId([manager, worker], worker.id), manager.id);
  assert.equal(getDefaultManagerAgentId([worker], ''), worker.id);
  assert.equal(getDefaultManagerAgentId([], '__proto__'), '');
});

test('Agent 角色展示使用中文并安全兜底未知值', () => {
  assert.equal(agentRoleLabel('head'), '负责人');
  assert.equal(agentRoleLabel('leader'), '组长');
  assert.equal(agentRoleLabel('worker'), '执行者');
  assert.equal(agentRoleLabel('__proto__'), '未知角色');
  assert.equal(agentRoleLabel('constructor'), '未知角色');
  assert.equal(agentRoleLabel(undefined), '未知角色');
});

test('模式切换关闭旧菜单并为经理模式选择可用默认主理人', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');

  assert.deepEqual(
    getProjectModeTransition('manager', [manager, worker], worker.id),
    {
      projectMode: 'manager',
      managerAgentId: manager.id,
      showAgentMenu: false,
      showWorkflowMenu: false,
    },
  );
  assert.deepEqual(
    getProjectModeTransition('solo', [manager, worker], manager.id),
    {
      projectMode: 'solo',
      managerAgentId: manager.id,
      showAgentMenu: false,
      showWorkflowMenu: false,
    },
  );
  assert.deepEqual(
    getProjectModeTransition('creative', [manager, worker], manager.id),
    {
      projectMode: 'creative',
      managerAgentId: manager.id,
      showAgentMenu: false,
      showWorkflowMenu: false,
    },
  );
});

test('三种模式分别校验流程、SOLO Agent 与主理人团队就绪状态', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');
  const selection = {
    workflowId: 'standard',
    agentId: 'solo-agent',
    managerAgentId: manager.id,
    agents: [manager, worker],
  };

  assert.equal(isProjectModeReady('creative', selection), true);
  assert.equal(
    isProjectModeReady('creative', { ...selection, workflowId: '   ' }),
    false,
  );
  assert.equal(isProjectModeReady('solo', selection), true);
  assert.equal(
    isProjectModeReady('solo', { ...selection, agentId: '' }),
    false,
  );
  assert.equal(isProjectModeReady('manager', selection), true);
  assert.equal(
    isProjectModeReady('manager', {
      ...selection,
      managerAgentId: worker.id,
      agents: [worker],
    }),
    false,
  );
  assert.equal(
    isProjectModeReady(
      '__proto__' as 'manager',
      selection,
    ),
    false,
  );
});

test('创建禁用状态同时受内容、目录、模式选择和创建中状态约束', () => {
  const manager = agent('manager', { role: 'head' });
  const worker = agent('worker');
  const ready = {
    mode: 'manager' as const,
    text: '  完成发布准备  ',
    projectDir: '/tmp/manager-project',
    workflowId: 'standard',
    agentId: 'solo-agent',
    managerAgentId: manager.id,
    agents: [manager, worker],
    creating: false,
  };

  assert.equal(isProjectCreationDisabled(ready), false);
  assert.equal(
    isProjectCreationDisabled({ ...ready, text: '   ' }),
    true,
  );
  assert.equal(
    isProjectCreationDisabled({ ...ready, projectDir: '' }),
    true,
  );
  assert.equal(
    isProjectCreationDisabled({
      ...ready,
      agents: [manager],
    }),
    true,
  );
  assert.equal(
    isProjectCreationDisabled({ ...ready, creating: true }),
    true,
  );
});

test('三种模式生成明确且互不混用的项目标题', () => {
  assert.equal(getProjectTitle('creative'), '新的创造项目');
  assert.equal(getProjectTitle('solo'), '新的 SOLO 对话');
  assert.equal(getProjectTitle('manager'), '新的主理人项目');
});

test('经理模式生成精确请求并保留设置与附件', () => {
  const attachments: ProjectAttachment[] = [{
    name: '需求.txt',
    size: 3,
    mimeType: 'text/plain',
    contentBase64: 'eHl6',
  }];
  const payload = buildCreateProjectPayload({
    mode: 'manager',
    text: '  完成发布准备  ',
    projectDir: '/tmp/manager-project',
    workflowId: 'standard',
    agentId: 'solo-agent',
    managerAgentId: 'manager-1',
    responseMode: 'direct',
    executionPolicy: 'confirm',
    attachments,
  });

  assert.deepEqual(payload, {
    title: '新的主理人项目',
    initialMessage: '完成发布准备',
    projectDir: '/tmp/manager-project',
    mode: 'manager',
    managerAgentId: 'manager-1',
    responseMode: 'direct',
    executionPolicy: 'confirm',
    attachments,
  });
  assert.equal(Object.hasOwn(payload, 'agentId'), false);
  assert.equal(Object.hasOwn(payload, 'workflowId'), false);
});

test('创造与 SOLO 请求继续只携带各自模式选择', () => {
  const common = {
    text: '  推进任务  ',
    projectDir: '/tmp/project',
    workflowId: 'standard',
    agentId: 'solo-agent',
    managerAgentId: 'manager-1',
    responseMode: 'planned' as const,
    executionPolicy: 'auto' as const,
    attachments: [] as ProjectAttachment[],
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
});

test('创建完成仅创造模式要求前端自动启动', () => {
  assert.deepEqual(
    getProjectCreatedOptions('creative'),
    { autoStart: true },
  );
  assert.deepEqual(
    getProjectCreatedOptions('solo'),
    { autoStart: false },
  );
  assert.deepEqual(
    getProjectCreatedOptions('manager'),
    { autoStart: false },
  );
});

test('ChatInputBox 提供可访问的主理人模式控件和状态反馈', () => {
  assert.match(chatInputSource, /主理人模式/);
  assert.match(chatInputSource, /aria-label="项目模式"/);
  assert.match(chatInputSource, /aria-pressed=\{active\}/);
  assert.match(chatInputSource, /className="chat-input-box__manager-trigger"/);
  assert.match(chatInputSource, /className="chat-input-box__manager-status"/);
  assert.match(chatInputSource, /role="status"/);
  assert.match(chatInputSource, /aria-live="polite"/);
});

test('ChatInputBox 首页展示执行策略并用按钮直接切换响应风格', () => {
  assert.match(chatInputSource, /执行策略/);
  assert.match(chatInputSource, /自动执行/);
  assert.match(chatInputSource, /执行前确认/);
  assert.match(chatInputSource, /只读规划/);
  assert.match(chatInputSource, /先规划再执行/);
  assert.match(chatInputSource, /直接执行/);
  assert.match(chatInputSource, /aria-label="响应风格"/);
  assert.match(chatInputSource, /setResponseMode\(mode => mode === 'planned' \? 'direct' : 'planned'\)/);
  assert.doesNotMatch(chatInputSource, /高级设置/);
  assert.doesNotMatch(chatInputSource, /chat-input-box__advanced-menu/);
  assert.doesNotMatch(chatInputSource, /始终授权/);
  assert.doesNotMatch(chatInputSource, /从不授权/);
  assert.doesNotMatch(chatInputSource, /<Brain[\s\S]*?>\s*思考/);
});

test('ChatInputBox 输入框容器允许工具菜单浮出边界', () => {
  assert.match(
    dashboardCss,
    /\.chat-input-box__operation-panel\s*\{[^}]*overflow:\s*visible/s,
  );
});

test('经理控件在桌面避免文字重叠并在移动端换行', () => {
  assert.match(dashboardCss, /\.chat-input-box__manager-controls\s*\{[^}]*min-width:\s*0/s);
  assert.match(dashboardCss, /\.chat-input-box__manager-status\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(
    dashboardCss,
    /@media \(max-width: 720px\)[\s\S]*?\.chat-input-box__manager-controls\s*\{[^}]*width:\s*100%/s,
  );
  assert.match(
    dashboardCss,
    /@media \(max-width: 720px\)[\s\S]*?\.chat-input-box__manager-status\s*\{[^}]*white-space:\s*normal/s,
  );
});
