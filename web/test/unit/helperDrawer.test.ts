import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(
  new URL('../../src/components/settings/HelperDrawer.tsx', import.meta.url),
  'utf8',
);

test('技能和工具助手回复使用共享 MarkdownText 渲染', () => {
  const assistantBlock = source.slice(source.indexOf('// assistant'));
  assert.match(source, /import \{ MarkdownText \} from '\.\.\/ui\/MarkdownText'/);
  assert.match(assistantBlock, /<MarkdownText\s+value=\{msg\.content\}\s+className="helper-drawer__markdown"/);
  assert.doesNotMatch(assistantBlock, /whiteSpace:\s*'pre-wrap'/);
});
