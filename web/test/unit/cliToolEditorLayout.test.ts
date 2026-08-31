import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const source = readFileSync(
  resolve(process.cwd(), 'src/components/settings/ToolsSettings.tsx'),
  'utf8',
);
const helperDrawerSource = readFileSync(
  resolve(process.cwd(), 'src/components/settings/HelperDrawer.tsx'),
  'utf8',
);

test('CLI 底层字段默认收进高级配置', () => {
  assert.match(source, /<details/);
  assert.match(source, /高级配置/);
});

test('CLI 测试使用模型列表语义且不要求 input JSON', () => {
  assert.match(source, /type === 'cli' \? '测试模型列表' : '运行'/);
  assert.match(source, /type === 'cli' \? '检测到的模型' : 'output'/);
  assert.match(source, /\{type !== 'cli' && \(\s*<Field label="input \(JSON\)"/);
});

test('非 CLI 工具测试拒绝非法 input JSON，不静默改为默认空对象', () => {
  assert.match(source, /测试输入不是合法 JSON/);
  assert.doesNotMatch(source, /try\s*\{\s*input = JSON\.parse\(testInput\);\s*\}\s*catch\s*\{\s*\}/);
});

test('工具设置不再提供已禁用的 Shell 创建入口或助手建议', () => {
  assert.doesNotMatch(source, /\['http', 'shell', 'prompt', 'cli'\]/);
  assert.match(source, /\['http', 'prompt', 'cli'\]/);
  assert.doesNotMatch(helperDrawerSource, /创建一个 shell tool/);
  assert.doesNotMatch(helperDrawerSource, /shell tool 怎么写/);
});
