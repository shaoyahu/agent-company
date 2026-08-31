import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const indexCss = readFileSync(
  new URL('../../src/index.css', import.meta.url),
  'utf8',
);

const themeCss = readFileSync(
  new URL('../../src/theme/themes.css', import.meta.url),
  'utf8',
);

const requiredThemeTokens = [
  '--surface-raised',
  '--surface-muted',
  '--line-strong',
  '--shadow-panel',
  '--shadow-popover',
  '--focus-ring',
];

function themeScope(selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = themeCss.match(new RegExp(`${escapedSelector}\\s*\\{(?<body>[\\s\\S]*?)\\n\\}`));
  assert.ok(match?.groups?.body, `missing theme scope ${selector}`);
  return match.groups.body;
}

test('Operational Studio tokens define raised, muted and strong surface semantics', () => {
  for (const token of requiredThemeTokens) {
    assert.match(indexCss, new RegExp(`${token}:`), `missing ${token}`);
  }
});

test('Operational Studio avoids pure white canvas and oversized global radii', () => {
  assert.doesNotMatch(indexCss, /--canvas:\s*#(?:fff|ffffff)\b/i);
  assert.match(indexCss, /--radius-lg:\s*8px/);
  assert.doesNotMatch(indexCss, /--radius(?:-[a-z]+)?:\s*(?:9|[1-9]\d+)px/);
});

test('each theme layer defines all Operational Studio tokens', () => {
  for (const selector of [
    ':root,\n:root[data-ac-theme=\'console\']',
    ':root[data-ac-theme=\'workspace\']',
    ':root[data-ac-theme=\'terminal\']',
  ]) {
    const body = themeScope(selector);
    for (const token of requiredThemeTokens) {
      assert.match(body, new RegExp(`${token}:`), `${selector} missing ${token}`);
    }
  }
});

test('terminal theme keeps Operational Studio tokens dark-compatible', () => {
  const body = themeScope(':root[data-ac-theme=\'terminal\']');

  assert.match(body, /--surface-raised:\s*#202823;/);
  assert.match(body, /--surface-muted:\s*#1c231f;/);
  assert.match(body, /--line-strong:\s*#4a5a50;/);
  assert.match(
    body,
    /--shadow-panel:\s*0 1px 0 rgba\(86, 197, 170, 0\.08\) inset, 0 16px 40px rgba\(0, 0, 0, 0\.38\);/,
  );
  assert.match(body, /--shadow-popover:\s*0 22px 54px rgba\(0, 0, 0, 0\.5\);/);
});
