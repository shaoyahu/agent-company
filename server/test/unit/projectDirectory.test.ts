import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateProjectDir } from '../../src/api/projectDirectory.js';
import {
  isPathWithin,
  validateProjectDir,
} from '../../src/api/projectDirectory.js';

test('macOS 真实临时目录通过规范化后的 tmp 白名单', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-company-dir-'));
  try {
    assert.deepEqual(
      validateProjectDir(directory),
      { dir: realpathSync(directory) },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('项目目录拒绝 hostile、相对、超长和白名单外路径', () => {
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'relative/path',
    `/${'x'.repeat(4097)}`,
    '/etc',
  ]) {
    const result = validateProjectDir(value);
    assert.ok('error' in result, `应拒绝 ${String(value)}`);
  }
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('路径边界不接受同前缀目录、父目录和 hostile 输入', () => {
  const root = join(tmpdir(), 'agent-company-worktrees');
  assert.equal(isPathWithin(root, root), true);
  assert.equal(isPathWithin(join(root, 'p1', 'run-1'), root), true);
  assert.equal(isPathWithin(`${root}-evil`, root), false);
  assert.equal(isPathWithin(tmpdir(), root), false);
  for (const value of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.equal(isPathWithin(value, root), false);
    assert.equal(isPathWithin(root, value), false);
  }
})
