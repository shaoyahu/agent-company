import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

function source(path: string): string {
  const url = new URL(path, import.meta.url);
  return existsSync(url) ? readFileSync(url, 'utf8') : '';
}

const settingsSource = source(
  '../../src/features/execution/RepositoryExecutionSettings.tsx',
);
const policySource = source(
  '../../src/features/execution/PermissionPolicyEditor.tsx',
);
const cssSource = source('../../src/features/execution/execution.css');
const kanbanSource = source('../../src/components/KanbanBoard.tsx');
const mainSource = source('../../src/main.tsx');
const clientSource = source('../../src/api/client.ts');

test('仓库设置使用项目 Modal、Toast 和 useConfirm，不进入全局 Settings', () => {
  assert.match(settingsSource, /<Modal/);
  assert.match(settingsSource, /useToast\(\)/);
  assert.match(settingsSource, /useConfirm\(\)/);
  assert.match(settingsSource, /await confirm\(/);
  assert.doesNotMatch(settingsSource, /window\.confirm/);
  assert.match(kanbanSource, /代码仓库/);
  assert.match(kanbanSource, /<RepositoryExecutionSettings/);
  assert.doesNotMatch(kanbanSource, /window\.confirm/);
});

test('仓库状态明确展示规范路径、分支、HEAD、dirty 和工作区提示', () => {
  assert.match(settingsSource, /规范路径/);
  assert.match(settingsSource, /当前分支/);
  assert.match(settingsSource, /HEAD/);
  assert.match(settingsSource, /未提交修改/);
  assert.match(settingsSource, /未提交修改不会进入 Agent 工作区/);
  assert.match(settingsSource, /可信本机执行器/);
  assert.match(clientSource, /branch:\s*string \| null/);
  assert.match(clientSource, /head:\s*string/);
  assert.match(clientSource, /dirty:\s*boolean/);
  assert.match(clientSource, /lockedByExecutions:\s*boolean/);
  assert.match(clientSource, /executionCount:\s*number/);
  assert.match(settingsSource, /已有运行，绑定已锁定/);
  assert.doesNotMatch(settingsSource, /不会删除仓库、分支或已有运行/);
});

test('权限每项使用项目 Select 独立编辑并按 capability 提供决策', () => {
  assert.match(policySource, /<Select/);
  assert.doesNotMatch(policySource, /<select(?:\s|>)/);
  assert.match(policySource, /value: 'allow', label: '允许'/);
  assert.match(policySource, /value: 'ask', label: '每次询问'/);
  assert.match(policySource, /value: 'deny', label: '禁止'/);
  assert.match(policySource, /row\.supportsAsk/);
  assert.match(policySource, /该能力暂不支持逐次询问/);
  assert.match(policySource, /强制执行/);
  assert.match(policySource, /委托执行/);
  assert.match(policySource, /审计记录/);
  assert.match(policySource, /availablePermissions:\s*readonly string\[\]/);
  assert.match(policySource, /capabilities:\s*Readonly<Record/);
  assert.match(policySource, /groupPermissionRows\([\s\S]*availablePermissions/);
  assert.match(policySource, /row\.readOnly/);
});

test('仓库和权限使用独立加载错误状态，权限失败时编辑器保持禁用', () => {
  assert.match(settingsSource, /repository\.status/);
  assert.match(settingsSource, /permissions\.status/);
  assert.match(settingsSource, /permissions\.status !== 'ready'/);
  assert.doesNotMatch(settingsSource, /Promise\.all\(/);
});

test('权限 API 类型显式包含 enabled、capabilities 和 unavailableConnectors', () => {
  assert.match(clientSource, /enabled:\s*boolean/);
  assert.match(clientSource, /availablePermissions:\s*string\[\]/);
  assert.match(
    clientSource,
    /capabilities:\s*Record<string,\s*ExecutionCapability>/,
  );
  assert.match(clientSource, /supportsAsk:\s*boolean/);
  assert.match(clientSource, /unavailableConnectors:\s*UnavailableConnector\[\]/);
  assert.match(settingsSource, /请先绑定代码仓库/);
  assert.match(settingsSource, /不可用于权限配置/);
});

test('执行设置样式卡片圆角不超过 8px 且窄屏不横向溢出', () => {
  assert.match(mainSource, /features\/execution\/execution\.css/);
  assert.doesNotMatch(cssSource, /border-radius:\s*(?:9|[1-9]\d+)px/);
  assert.match(cssSource, /min-width:\s*0/);
  assert.match(cssSource, /overflow-wrap:\s*anywhere/);
  assert.match(cssSource, /@media\s*\(max-width:/);
});
