import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const settingsSource = readFileSync(
  new URL('../../src/components/SettingsView.tsx', import.meta.url),
  'utf8',
);
const dataSettingsSource = readFileSync(
  new URL('../../src/components/settings/DataSettings.tsx', import.meta.url),
  'utf8',
);

test('设置页包含数据 tab 并渲染 DataSettings', () => {
  assert.match(settingsSource, /id:\s*'data'/);
  assert.match(settingsSource, /label:\s*'数据'/);
  assert.match(settingsSource, /<DataSettings \/>/);
});

test('DataSettings 使用统一确认弹窗，危险操作不触发系统安全备份', () => {
  assert.match(dataSettingsSource, /api\.exportData\(\)/);
  assert.match(dataSettingsSource, /api\.importData/);
  assert.match(dataSettingsSource, /api\.resetData\(\)/);
  assert.match(dataSettingsSource, /useConfirm/);
  assert.match(dataSettingsSource, /confirmDialog/);
  assert.doesNotMatch(dataSettingsSource, /window\.confirm/);
  assert.doesNotMatch(dataSettingsSource, /安全备份/);
  assert.match(dataSettingsSource, /一键还原/);
  assert.match(dataSettingsSource, /导出数据/);
  assert.match(dataSettingsSource, /导入数据/);
});

test('一键还原展示至少一秒的加载弹窗，成功后由完成按钮刷新应用', () => {
  assert.match(dataSettingsSource, /useState<'idle' \| 'loading' \| 'success'>\('idle'\)/);
  assert.match(dataSettingsSource, /const RESET_MIN_LOADING_MS = 1_000/);
  assert.match(dataSettingsSource, /await new Promise<void>\(resolve => window\.setTimeout\(resolve, remaining\)\)/);
  assert.match(dataSettingsSource, /restoreState === 'loading'/);
  assert.match(dataSettingsSource, /正在还原/);
  assert.match(dataSettingsSource, /restoreState === 'success'/);
  assert.match(dataSettingsSource, /还原成功/);
  assert.match(dataSettingsSource, /完成/);
  assert.match(dataSettingsSource, /onClick=\{\(\) => window\.location\.reload\(\)\}/);
});
