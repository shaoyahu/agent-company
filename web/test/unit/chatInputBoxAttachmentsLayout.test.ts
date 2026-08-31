import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(
  new URL('../../src/components/dashboard/ChatInputBox.tsx', import.meta.url),
  'utf8',
);

const dashboardCss = readFileSync(
  new URL('../../src/features/dashboard/dashboard.css', import.meta.url),
  'utf8',
);

test('附件按钮启用真实文件选择并展示附件 chip', () => {
  assert.match(source, /fileInputRef/);
  assert.match(source, /type="file"/);
  assert.match(source, /multiple/);
  assert.match(source, /attachments\.map/);
  assert.match(source, /removeAttachment/);
  assert.doesNotMatch(source, /附件功能开发中/);
});

test('创建项目时把附件随 createProject 提交,成功后清空附件', () => {
  assert.match(source, /attachments:/);
  assert.match(source, /setAttachments\(\[\]\)/);
});

test('清空输入按钮语义明确且无输入时禁用', () => {
  assert.match(source, /Trash2|X/);
  assert.match(source, /title="清空输入"/);
  assert.match(source, /disabled=\{!text\.trim\(\)\}/);
  assert.doesNotMatch(source, /RefreshCw/);
});

test('输入框使用独立输入面板和 focus 强调样式', () => {
  assert.match(source, /className="chat-input-box__panel"/);
  assert.match(dashboardCss, /\.chat-input-box__operation-panel:focus-within/);
  assert.match(dashboardCss, /box-shadow: 0 0 0 3px var\(--focus-ring\), var\(--shadow-panel\)/);
  assert.match(dashboardCss, /\.chat-input-box__textarea:focus-visible[\s\S]*?outline: none/);
});

test('ChatInputBox uses one Operational Studio operation panel', () => {
  assert.match(source, /chat-input-box__operation-panel/);
  assert.match(source, /chat-input-box__toolbelt/);
  assert.match(source, /chat-input-box__primary-action/);
  assert.match(dashboardCss, /\.chat-input-box__operation-panel/);
  assert.match(dashboardCss, /\.chat-input-box__toolbelt/);
  assert.match(dashboardCss, /\.chat-input-box__primary-action/);
});

test('创造模式在工作流加载失败或为空时保留 standard fallback', () => {
  assert.match(source, /const DEFAULT_WORKFLOW_ID = 'standard'/);
  assert.match(source, /useState\(DEFAULT_WORKFLOW_ID\)/);
  assert.match(source, /setWorkflowId\(d\.workflows\[0\]\?\.id \?\? DEFAULT_WORKFLOW_ID\)/);
  assert.match(source, /setWorkflowId\(DEFAULT_WORKFLOW_ID\)/);
});
