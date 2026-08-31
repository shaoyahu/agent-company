import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const mainSource = readFileSync(
  new URL('../../src/main.tsx', import.meta.url),
  'utf8',
);

const shellSource = readFileSync(
  new URL('../../src/app/AppShell.tsx', import.meta.url),
  'utf8',
);

const sidebarSource = readFileSync(
  new URL('../../src/app/AppSidebar.tsx', import.meta.url),
  'utf8',
);

const topbarSource = readFileSync(
  new URL('../../src/app/AppTopbar.tsx', import.meta.url),
  'utf8',
);

const inputSource = readFileSync(
  new URL('../../src/components/ui/Input.tsx', import.meta.url),
  'utf8',
);

const modalSource = readFileSync(
  new URL('../../src/components/ui/Modal.tsx', import.meta.url),
  'utf8',
);

const pageHeaderSource = readFileSync(
  new URL('../../src/components/ui/PageHeader.tsx', import.meta.url),
  'utf8',
);

const signalDeskCss = readFileSync(
  new URL('../../src/theme/signal-desk.css', import.meta.url),
  'utf8',
);

function parseHex(value: string): [number, number, number] {
  const hex = value.replace('#', '');
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function luminance(value: string): number {
  const channels = parseHex(value).map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function themeToken(selector: string, token: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = signalDeskCss.match(new RegExp(`${escapedSelector}\\s*\\{([\\s\\S]*?)\\}`));
  assert.ok(block, `missing theme block ${selector}`);
  const value = block[1].match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(value, `missing ${token} in ${selector}`);
  return value[1];
}

test('Signal Desk stylesheet is loaded after the legacy feature styles', () => {
  const indexImport = mainSource.indexOf("import './index.css'");
  const signalDeskImport = mainSource.indexOf("import './theme/signal-desk.css'");

  assert.ok(indexImport >= 0, 'missing index stylesheet import');
  assert.ok(signalDeskImport > indexImport, 'Signal Desk overrides must load last');
});

test('Signal Desk shell exposes accessible navigation landmarks', () => {
  assert.match(shellSource, /className="app-skip-link"/);
  assert.match(shellSource, /href="#app-content"/);
  assert.match(shellSource, /id="app-content"/);
  assert.match(sidebarSource, /公司操作系统/);
  assert.match(sidebarSource, /aria-label=\{item\.label\}/);
  assert.match(topbarSource, /aria-label="搜索页面和项目"/);
  assert.match(topbarSource, /aria-expanded=\{mobileNavOpen\}/);
  assert.match(topbarSource, /aria-controls="app-sidebar-navigation"/);
});

test('Signal Desk shared form and modal semantics stay accessible', () => {
  assert.match(inputSource, /htmlFor=\{controlId\}/);
  assert.match(inputSource, /aria-invalid=\{error \? true : rest\['aria-invalid'\]\}/);
  assert.match(inputSource, /aria-describedby=\{describedBy\}/);
  assert.match(modalSource, /querySelector<HTMLElement>\('\[autofocus\]'\)/);
  assert.match(modalSource, /aria-label=\{title \? undefined : ariaLabel \?\? '对话框'\}/);
  assert.match(modalSource, /id=\{titleId\}[\s\S]*?className="modal-header__title"/);
  assert.match(pageHeaderSource, /const stackActions = Boolean\(isNarrow && actions\)/);
});

test('Signal Desk stylesheet defines core art-direction tokens and workspaces', () => {
  const css = signalDeskCss;

  for (const token of [
    '--signal-acid',
    '--signal-ink',
    '--space-xl',
    '--motion-fast',
    '--ease-out-expo',
  ]) {
    assert.match(css, new RegExp(`${token}:`), `missing ${token}`);
  }

  for (const selector of [
    '.app-sidebar',
    '.dashboard-workbench',
    '.projects-list',
    '.project-board-layout',
    '.messages-workbench',
    '.organization-layout',
    '.workflow-canvas-shell',
    '.settings-layout',
    '.execution-review',
  ]) {
    assert.match(css, new RegExp(selector.replace('.', '\\.')));
  }

  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /\.ui-button\s*\{[^}]*var\(--ui-radius\)/s);
  assert.match(css, /\.page-header\s*\{[^}]*var\(--ui-page-pad-y\)/s);
  assert.match(css, /\.ui-field\[data-invalid='true'\][\s\S]*?var\(--danger\)/);
  assert.match(css, /\.ui-input:disabled,[\s\S]*?var\(--surface-2\)/);
});

test('工作台和消息流使用纯色背景，不叠加纵向网格', () => {
  for (const selector of [
    '.dashboard-page.dashboard-workbench',
    '.messages-record-stream',
  ]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = signalDeskCss.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`));
    assert.ok(block, `missing theme block ${selector}`);
    assert.match(block[1], /background:\s*var\(--canvas\)/);
    assert.doesNotMatch(block[1], /linear-gradient|background-size/);
  }
});

test('三套主题具有独立的导航材质、主色和明暗层级', () => {
  const consoleTheme = signalDeskCss.match(
    /:root,\s*:root\[data-ac-theme='console'\]\s*\{([\s\S]*?)\n\}/,
  );
  const workspaceTheme = signalDeskCss.match(
    /:root\[data-ac-theme='workspace'\]\s*\{([\s\S]*?)\n\}/,
  );
  const terminalTheme = signalDeskCss.match(
    /:root\[data-ac-theme='terminal'\]\s*\{([\s\S]*?)\n\}/,
  );

  assert.ok(consoleTheme && workspaceTheme && terminalTheme);
  assert.match(consoleTheme[1], /--theme-sidebar-bg:\s*#111713/);
  assert.match(workspaceTheme[1], /--theme-sidebar-bg:\s*#f8f2e8/);
  assert.match(workspaceTheme[1], /--accent:\s*#9b4f27/);
  assert.match(terminalTheme[1], /--theme-sidebar-bg:\s*#050b14/);
  assert.match(terminalTheme[1], /--canvas:\s*#08111f/);
  assert.match(terminalTheme[1], /--accent:\s*#58a6ff/);

  assert.match(
    signalDeskCss,
    /data-ac-theme='workspace'\][\s\S]*?font-family:\s*Georgia/,
  );
  assert.match(
    signalDeskCss,
    /data-ac-theme='terminal'\]\s+\.page-header[\s\S]*?linear-gradient/,
  );
});

test('Signal Desk 辅助文本 token 在浅色主题达到 WCAG AA', () => {
  for (const selector of [
    ':root,\n:root[data-ac-theme=\'console\']',
    ':root[data-ac-theme=\'workspace\']',
  ]) {
    for (const backgroundToken of ['--surface', '--canvas', '--surface-2']) {
      const background = themeToken(selector, backgroundToken);
      for (const token of ['--subtle', '--faint']) {
        assert.ok(
          contrast(themeToken(selector, token), background) >= 4.5,
          `${selector} ${token} on ${backgroundToken} contrast must be at least 4.5:1`,
        );
      }
    }
  }
});
