export interface ModalAccessibilityNode {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface ModalStack {
  register(id: string, node: ModalAccessibilityNode): void;
  unregister(id: string): void;
  isTop(id: string): boolean;
  handleEscape(id: string, key: string, onClose: () => void): boolean;
}

export function createModalStack(): ModalStack {
  const entries: Array<{ id: string; node: ModalAccessibilityNode }> = [];

  const resetNode = (node: ModalAccessibilityNode) => {
    node.removeAttribute('aria-modal');
    node.removeAttribute('aria-hidden');
    node.removeAttribute('inert');
  };

  const syncAccessibility = () => {
    entries.forEach(({ node }, index) => {
      if (index === entries.length - 1) {
        node.setAttribute('aria-modal', 'true');
        node.removeAttribute('aria-hidden');
        node.removeAttribute('inert');
        return;
      }
      node.removeAttribute('aria-modal');
      node.setAttribute('aria-hidden', 'true');
      node.setAttribute('inert', '');
    });
  };

  return {
    register(id, node) {
      const existing = entries.findIndex(entry => entry.id === id);
      if (existing >= 0) {
        resetNode(entries[existing]!.node);
        entries.splice(existing, 1);
      }
      entries.push({ id, node });
      syncAccessibility();
    },
    unregister(id) {
      let index = -1;
      for (let current = entries.length - 1; current >= 0; current -= 1) {
        if (entries[current]?.id === id) {
          index = current;
          break;
        }
      }
      if (index >= 0) {
        resetNode(entries[index]!.node);
        entries.splice(index, 1);
        syncAccessibility();
      }
    },
    isTop(id) {
      return entries.at(-1)?.id === id;
    },
    handleEscape(id, key, onClose) {
      if (key !== 'Escape' || entries.at(-1)?.id !== id) return false;
      onClose();
      return true;
    },
  };
}

export function nextModalFocusIndex(
  focusableCount: number,
  activeIndex: number,
  shiftKey: boolean,
): number | null {
  if (!Number.isSafeInteger(focusableCount) || focusableCount <= 0) {
    return null;
  }
  if (!Number.isSafeInteger(activeIndex) || activeIndex < 0) return 0;
  if (shiftKey && activeIndex === 0) return focusableCount - 1;
  if (!shiftKey && activeIndex === focusableCount - 1) return 0;
  return null;
}

export const modalStack = createModalStack();
