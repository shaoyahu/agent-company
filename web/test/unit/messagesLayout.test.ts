import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pageSource = readFileSync(
  new URL('../../src/features/messages/MessagesPage.tsx', import.meta.url),
  'utf8',
);
const cssSource = readFileSync(
  new URL('../../src/features/messages/messages.css', import.meta.url),
  'utf8',
);
const appSource = readFileSync(
  new URL('../../src/App.tsx', import.meta.url),
  'utf8',
);
const shellSource = readFileSync(
  new URL('../../src/app/AppShell.tsx', import.meta.url),
  'utf8',
);
const mainSource = readFileSync(
  new URL('../../src/main.tsx', import.meta.url),
  'utf8',
);

function cssBlock(selector: string): string {
  const match = cssSource.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `缺少 ${selector} 样式块`);
  return match[1];
}

function cssBlockByPattern(pattern: RegExp, label: string): string {
  const match = cssSource.match(pattern);
  assert.ok(match, `缺少 ${label} 样式块`);
  return match[1];
}

function mediaBlock(maxWidth: number): string {
  const marker = `@media (max-width: ${maxWidth}px)`;
  const start = cssSource.indexOf(marker);
  assert.notEqual(start, -1, `缺少 ${marker} 媒体查询`);
  const open = cssSource.indexOf('{', start);
  assert.notEqual(open, -1, `缺少 ${marker} 起始大括号`);

  let depth = 0;
  for (let i = open; i < cssSource.length; i += 1) {
    const char = cssSource[i];
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) return cssSource.slice(open + 1, i);
  }

  assert.fail(`缺少 ${marker} 结束大括号`);
}

function cssBlockInSource(source: string, selector: string): string {
  const match = source.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `缺少 ${selector} 样式块`);
  return match[1];
}

test('MessagesPage 默认只渲染会话列表和聊天区,详情由点击按钮打开', () => {
  const listPane = pageSource.indexOf('className="messages-list-pane messages-pane"');
  const chatPane = pageSource.indexOf('className="messages-chat-pane messages-pane"');

  assert.match(pageSource, /className="messages-layout messages-workbench"/);
  assert.match(pageSource, /data-details-open=\{detailsOpen && !!detail\}/);
  assert.ok(listPane > -1);
  assert.ok(chatPane > listPane);
  assert.match(pageSource, /detailsOpen/);
  assert.match(pageSource, /aria-label="打开会话详情"/);
  assert.match(pageSource, /detailsOpen && detail &&/);
});

test('消息工作台关闭详情时使用两列网格,打开详情时才启用三列', () => {
  const workbenchBlock = cssBlock('.messages-layout.messages-workbench');
  const openDetailsBlock = cssBlock('.messages-layout.messages-workbench[data-details-open="true"]');
  const paneBlock = cssBlockByPattern(
    /\.messages-list-pane,\s*\.messages-chat-pane,\s*\.messages-details-pane\s*\{([^}]*)\}/,
    '面板共享',
  );

  assert.match(workbenchBlock, /display:\s*grid/);
  assert.match(
    workbenchBlock,
    /grid-template-columns:\s*minmax\(260px,\s*320px\)\s+minmax\(0,\s*1fr\)/,
  );
  assert.doesNotMatch(workbenchBlock, /minmax\(280px,\s*332px\)/);
  assert.match(
    openDetailsBlock,
    /grid-template-columns:\s*minmax\(260px,\s*320px\)\s+minmax\(0,\s*1fr\)\s+minmax\(280px,\s*332px\)/,
  );
  assert.match(cssSource, /\.messages-layout\.messages-workbench\[data-details-open="true"\]/);
  assert.match(paneBlock, /min-width:\s*0/);
  assert.match(paneBlock, /min-height:\s*0/);
});

test('会话选中 rail 有独立左侧空间,不压住图标', () => {
  const itemBlock = cssBlock('.messages-conversation-item');
  const railBlock = cssBlock('.messages-conversation-active-rail');

  assert.match(itemBlock, /padding:\s*8px 8px 8px 18px/);
  assert.match(railBlock, /left:\s*7px/);
  assert.match(railBlock, /width:\s*3px/);
});

test('长消息不能撑破中间消息栏和三栏布局', () => {
  assert.match(cssBlock('.messages-timeline'), /min-width:\s*0/);
  assert.match(cssBlock('.messages-message'), /min-width:\s*0/);
  assert.match(cssBlock('.messages-message-content'), /min-width:\s*0/);
  assert.match(cssBlock('.messages-message-content'), /overflow-wrap:\s*anywhere/);
});

test('空消息态占满聊天区剩余空间,输入框固定在底部', () => {
  const stateBlock = cssBlock('.messages-timeline-state');
  assert.match(stateBlock, /flex:\s*1/);
  assert.match(stateBlock, /min-height:\s*0/);
});

test('成员操作菜单使用最高层 fixed 浮层,避免被详情面板或滚动列表裁剪', () => {
  const popoverBlock = cssBlock('.messages-member-menu-popover');
  assert.match(popoverBlock, /position:\s*fixed/);
  assert.match(popoverBlock, /z-index:\s*1000/);
  assert.doesNotMatch(popoverBlock, /position:\s*absolute/);
});

test('消息工作台窄屏规则覆盖详情打开状态,避免属性选择器保留三列', () => {
  const tabletBlock = mediaBlock(980);
  const phoneBlock = mediaBlock(720);
  const tabletWorkbenchBlock = cssBlockInSource(tabletBlock, '.messages-layout.messages-workbench');
  const tabletOpenDetailsBlock = cssBlockInSource(
    tabletBlock,
    '.messages-layout.messages-workbench[data-details-open="true"]',
  );
  const phoneWorkbenchBlock = cssBlockInSource(phoneBlock, '.messages-layout.messages-workbench');
  const phoneOpenDetailsBlock = cssBlockInSource(
    phoneBlock,
    '.messages-layout.messages-workbench[data-details-open="true"]',
  );

  assert.doesNotMatch(
    cssSource,
    /\.messages-(?:list|chat)-pane\s*\{[^}]*display:\s*none/,
  );
  assert.match(
    tabletWorkbenchBlock,
    /grid-template-columns:\s*minmax\(220px,\s*300px\)\s+minmax\(0,\s*1fr\)/,
  );
  assert.match(
    tabletOpenDetailsBlock,
    /grid-template-columns:\s*minmax\(220px,\s*300px\)\s+minmax\(0,\s*1fr\)/,
  );
  assert.match(phoneWorkbenchBlock, /grid-template-columns:\s*1fr/);
  assert.match(phoneWorkbenchBlock, /gap:\s*8px/);
  assert.match(phoneOpenDetailsBlock, /grid-template-columns:\s*1fr/);
  assert.match(phoneOpenDetailsBlock, /gap:\s*8px/);
  assert.doesNotMatch(
    `${tabletOpenDetailsBlock}\n${phoneOpenDetailsBlock}`,
    /minmax\(280px,\s*332px\)/,
  );
});

test('App 接入 MessagesPage 并透传 Agent、事件和连接状态', () => {
  assert.match(appSource, /case 'messages':/);
  assert.match(
    appSource,
    /<MessagesPage[\s\S]*?agents=\{company\.agents\}[\s\S]*?lastEvent=\{lastEvent\}[\s\S]*?connected=\{connected\}/,
  );
  assert.match(shellSource, /data-view=\{route\.view\}/);
  assert.match(mainSource, /features\/messages\/messages\.css/);
});

test('MessagesPage uses Operational Studio pane shell classes', () => {
  assert.match(pageSource, /messages-workbench/);
  assert.match(pageSource, /messages-pane/);
  assert.match(pageSource, /messages-pane-header/);
  assert.match(cssSource, /\.messages-workbench/);
  assert.match(cssSource, /\.messages-pane/);
  assert.match(cssSource, /\.messages-pane-header/);
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('消息布局始终使用横向 Flex 主区并约束详情抽屉宽度', () => {
  const paneBlock = cssBlockByPattern(
    /\.messages-list-pane,\s*\.messages-chat-pane,\s*\.messages-details-pane\s*\{([^}]*)\}/,
    '面板共享',
  );

  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?display:\s*flex/);
  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?width:\s*100%/);
  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?min-width:\s*0/);
  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?min-height:\s*0/);
  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?height:\s*100%/);
  assert.match(cssSource, /\.messages-layout\s*\{[\s\S]*?overflow:\s*hidden/);
  assert.match(paneBlock, /min-width:\s*0/);
  assert.match(
    cssSource,
    /\.messages-list-pane\s*\{[\s\S]*?flex:\s*0 0 clamp\(220px,\s*24vw,\s*300px\)/,
  );
  assert.match(
    cssSource,
    /\.messages-chat-pane\s*\{[\s\S]*?flex:\s*1 1 0/,
  );
  assert.match(
    cssSource,
    /\.messages-details-pane\s*\{[\s\S]*?width:\s*clamp\(260px,\s*28vw,\s*340px\)/,
  );
  assert.doesNotMatch(
    cssSource,
    /\.messages-layout\s*\{[\s\S]{0,180}?flex-direction:\s*column/,
  );
})

test('窄屏规则不得隐藏主面板或改写为其他布局模式', () => {
  assert.doesNotMatch(
    cssSource,
    /\.messages-(?:list|chat)-pane\s*\{[^}]*display:\s*none/,
  );
  assert.doesNotMatch(
    cssSource,
    /\.messages-layout\s*\{[^}]*display:\s*(?:grid|block)/,
  );
})
