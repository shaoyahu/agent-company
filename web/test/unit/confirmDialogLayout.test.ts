import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createModalStack,
  nextModalFocusIndex,
  type ModalAccessibilityNode,
} from '../../src/components/ui/modalStack.ts';
const modalSource = readFileSync(new URL('../../src/components/ui/Modal.tsx', import.meta.url), 'utf8');
const confirmSource = readFileSync(new URL('../../src/components/ui/useConfirm.tsx', import.meta.url), 'utf8');

test('Modal 支持 auto 高度,用于短内容二次确认弹窗', () => {
  assert.match(modalSource, /'auto'/);
  assert.match(modalSource, /isAutoHeight/);
  assert.match(modalSource, /height: isAutoHeight \? 'auto'/);
  assert.match(modalSource, /minHeight: isAutoHeight \? undefined : 280/);
});

test('useConfirm 二次确认弹窗使用 auto 高度,不套用 sm 固定高弹窗', () => {
  assert.match(confirmSource, /height="auto"/);
  assert.match(confirmSource, /size="sm"/);
});

// ==== 由 feat/local-repo-execution 合并引入的辅助声明 ====
function accessibilityNode(): ModalAccessibilityNode & {
  attributes: Map<string, string>;
} {
  const attributes = new Map<string, string>();
  return {
    attributes,
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
  };
}

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('Modal stack 只让最顶层响应 Escape', () => {
  const stack = createModalStack();
  const closed: string[] = [];
  stack.register('outer', accessibilityNode());
  stack.register('inner', accessibilityNode());

  assert.equal(stack.handleEscape('outer', 'Escape', () => closed.push('outer')), false);
  assert.equal(stack.handleEscape('inner', 'Enter', () => closed.push('inner')), false);
  assert.equal(stack.handleEscape('inner', 'Escape', () => closed.push('inner')), true);
  assert.deepEqual(closed, ['inner']);

  stack.unregister('inner');
  assert.equal(stack.handleEscape('outer', 'Escape', () => closed.push('outer')), true);
  assert.deepEqual(closed, ['inner', 'outer']);
})

test('Modal focus helper 在无焦点和 Tab 边界执行正反向循环', () => {
  assert.equal(nextModalFocusIndex(3, -1, false), 0);
  assert.equal(nextModalFocusIndex(3, -1, true), 0);
  assert.equal(nextModalFocusIndex(3, 2, false), 0);
  assert.equal(nextModalFocusIndex(3, 0, true), 2);
  assert.equal(nextModalFocusIndex(3, 1, false), null);
  assert.equal(nextModalFocusIndex(3, 1, true), null);
  assert.equal(nextModalFocusIndex(0, -1, false), null);
})

test('Modal stack 只让顶层执行 Tab focus trap', () => {
  const stack = createModalStack();
  stack.register('outer', accessibilityNode());
  stack.register('inner', accessibilityNode());
  assert.equal(stack.isTop('outer'), false);
  assert.equal(stack.isTop('inner'), true);
  stack.unregister('inner');
  assert.equal(stack.isTop('outer'), true);
})

test('Modal stack 每次注册和卸载都只暴露顶层真实 dialog 节点', () => {
  const stack = createModalStack();
  const outer = accessibilityNode();
  const inner = accessibilityNode();

  stack.register('outer', outer);
  assert.equal(outer.attributes.get('aria-modal'), 'true');
  assert.equal(outer.attributes.has('aria-hidden'), false);
  assert.equal(outer.attributes.has('inert'), false);

  stack.register('inner', inner);
  assert.equal(outer.attributes.has('aria-modal'), false);
  assert.equal(outer.attributes.get('aria-hidden'), 'true');
  assert.equal(outer.attributes.has('inert'), true);
  assert.equal(inner.attributes.get('aria-modal'), 'true');
  assert.equal(inner.attributes.has('aria-hidden'), false);
  assert.equal(inner.attributes.has('inert'), false);

  stack.unregister('inner');
  assert.equal(inner.attributes.has('aria-modal'), false);
  assert.equal(inner.attributes.has('aria-hidden'), false);
  assert.equal(inner.attributes.has('inert'), false);
  assert.equal(outer.attributes.get('aria-modal'), 'true');
  assert.equal(outer.attributes.has('aria-hidden'), false);
  assert.equal(outer.attributes.has('inert'), false);

  stack.unregister('outer');
  assert.equal(outer.attributes.has('aria-modal'), false);
})

test('Modal 接线提供 dialog ARIA、打开聚焦和关闭恢复焦点', () => {
  assert.match(modalSource, /role="dialog"/);
  assert.match(modalSource, /aria-modal=\{modalStack\.isTop\(modalId\) \? true : undefined\}/);
  assert.match(modalSource, /aria-labelledby=\{title \? titleId : undefined\}/);
  assert.match(modalSource, /modalStack\.register\(modalId,\s*shell\)/);
  assert.match(modalSource, /modalStack\.handleEscape/);
  assert.match(modalSource, /nextModalFocusIndex/);
  assert.match(modalSource, /e\.key === 'Tab'/);
  assert.match(modalSource, /modalStack\.isTop\(modalId\)/);
  assert.match(modalSource, /e\.shiftKey/);
  assert.match(modalSource, /focusables\[nextIndex\]\?\.focus\(\)/);
  assert.match(modalSource, /focusTarget\.focus\(\)/);
  assert.match(modalSource, /previousFocus\.focus\(\)/);
  assert.match(modalSource, /onCloseRef\.current/);
  assert.match(modalSource, /\}, \[modalId, open\]\);/);
})
