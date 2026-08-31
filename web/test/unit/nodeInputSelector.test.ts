import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

const source = await readFile(
  new URL('../../src/features/workflows/NodeInputSelector.tsx', import.meta.url),
  'utf8',
);
const model = await readFile(
  new URL('../../src/features/workflows/workflowModel.ts', import.meta.url),
  'utf8',
);
const styles = await readFile(
  new URL('../../src/features/workflows/workflows.css', import.meta.url),
  'utf8',
);

test('接收信息选择器使用 Portal、非透明菜单和 Esc 关闭', () => {
  assert.match(source, /createPortal\(.*document\.body/s);
  assert.match(source, /background:\s*['"]var\(--surface\)['"]/);
  assert.match(styles, /\.workflow-node-inputs__menu\s*\{[^}]*background:\s*var\(--surface\)/s);
  assert.match(source, /event\.key === 'Escape'/);
  assert.match(source, /pointerdown/);
});

test('循环体可选同一循环判断的上一轮结论，回线锚定顶部中点', async () => {
  const node = await readFile(
    new URL('../../src/features/workflows/WorkflowNode.tsx', import.meta.url),
    'utf8',
  );
  assert.match(model, /export function getLoopFeedbackInputNodes/);
  assert.match(source, /getLoopFeedbackInputNodes\(graph, nodeId\)/);
  assert.match(source, /上一轮结论/);
  assert.match(node, /workflow-node__handle--loop-top/);
  assert.match(
    styles,
    /\.workflow-node__handle--loop-top\s*\{[^}]*left:\s*50%[^}]*transform:\s*translate\(-50%,\s*-50%\)/s,
  );
});
