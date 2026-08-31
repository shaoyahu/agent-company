import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(
  new URL('../../src/components/settings/LLMSettings.tsx', import.meta.url),
  'utf8',
);

function functionBlock(name: string): string {
  const constStart = source.indexOf(`const ${name} =`);
  if (constStart !== -1) {
    const end = source.indexOf('};', constStart);
    assert.notEqual(end, -1, `${name} should have a closing brace`);
    return source.slice(constStart, end);
  }
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const end = source.indexOf('\n}\n\n/**', start);
  assert.notEqual(end, -1, `${name} should have a closing brace`);
  return source.slice(start, end + 3);
}

test('LLM 连接模板只填协议和端点，不自动填模型', () => {
  const selectTemplate = functionBlock('selectTemplate');
  assert.match(selectTemplate, /type:\s*template\.type/);
  assert.match(selectTemplate, /endpoint:\s*template\.endpoint/);
  assert.doesNotMatch(selectTemplate, /model/);
});

test('LLM 端点字段提供 OpenAI 和 Anthropic 兼容接口提示', () => {
  const endpointHelpTooltip = functionBlock('EndpointHelpTooltip');
  assert.match(source, /OpenAI 兼容/);
  assert.match(source, /\/v1\/chat\/completions/);
  assert.match(source, /Anthropic 兼容/);
  assert.match(source, /\/v1\/messages/);
  assert.match(endpointHelpTooltip, /role="tooltip"/);
  assert.match(endpointHelpTooltip, /onMouseEnter/);
  assert.match(endpointHelpTooltip, /onMouseLeave/);
  assert.match(endpointHelpTooltip, /onFocus/);
  assert.match(endpointHelpTooltip, /onBlur/);
  assert.doesNotMatch(source, /title=\{ENDPOINT_TOOLTIP\}/);
  assert.doesNotMatch(source, /选平台预设会自动填/);
});

test('LLM 新增使用展示名称且不让用户手填内部 id', () => {
  assert.match(source, /displayName/);
  assert.match(source, /label="提供商名称"/);
  assert.match(source, /placeholder="本地模型 \/ 备用线路"/);
  assert.doesNotMatch(source, /label="提供商 ID"/);
  assert.doesNotMatch(source, /onChange=\{e => setP\(\{ \.\.\.p, id: e\.target\.value \}\)\}/);
  assert.match(source, /if \(!editing\) delete body\.id/);
});

test('LLM 编辑走 PUT,新增走 POST', () => {
  assert.match(source, /if \(editing\) \{/);
  assert.match(source, /api\.updateProvider\(p\.id,/);
  assert.match(source, /api\.upsertProvider\(body\)/);
});

test('LLM 配置只保留协议化连接模板，不维护三方服务商预设列表', () => {
  assert.match(source, /CONNECTION_TEMPLATES/);
  assert.match(source, /OpenAI 兼容/);
  assert.match(source, /Anthropic 兼容/);
  assert.match(source, /本地 OpenAI 兼容/);

  assert.doesNotMatch(source, /const PLATFORMS/);
  assert.doesNotMatch(source, /PlatformPreset/);
  assert.doesNotMatch(source, /platformSearch/);
  assert.doesNotMatch(source, /filteredPlatforms/);
  assert.doesNotMatch(source, /Google Gemini|OpenRouter|DeepSeek|通义千问|豆包|智谱|Moonshot|Mistral/);
  assert.doesNotMatch(source, /PlatformIcon/);
});
