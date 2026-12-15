import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { ArtifactStore } from '../../src/execution/artifactStore.js';
import {
  DEFAULT_MAX_DIFF_BYTES,
  GitGuard,
  GitSecurityError,
  type GitGuardCommitInput,
} from '../../src/execution/gitGuard.js';
import { ExecutionRecorder } from '../../src/execution/executionRecorder.js';
import { RepositoryManager } from '../../src/execution/repositoryManager.js';
import { getDB } from '../../src/store/db.js';
import {
  ExecutionEventRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { DeliverableRepo, ProjectRepo } from '../../src/store/repository.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dbDir: string;
let dbPath: string;
let gitHome: string;
let gitGlobalConfig: string;
let temporaryPaths: string[] = [];
const originalHome = process.env.HOME;
const originalGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;

before(() => {
  gitHome = mkdtempSync(join(tmpdir(), 'agent-company-git-guard-home-'));
    gitGlobalConfig = join(gitHome, '.gitconfig');
  writeFileSync(gitGlobalConfig, '');
  process.env.HOME = gitHome;
  process.env.GIT_CONFIG_GLOBAL = gitGlobalConfig;
  ({ dir: dbDir, path: dbPath } = freshDB());
});

after(() => {
  cleanupDB(dbDir, dbPath);
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalGitConfigGlobal === undefined) {
    delete process.env.GIT_CONFIG_GLOBAL;
  } else {
    process.env.GIT_CONFIG_GLOBAL = originalGitConfigGlobal;
  }
  rmSync(gitHome, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(gitGlobalConfig, '');
  truncateAll();
  getDB().exec('DELETE FROM projects');
  new ProjectRepo().create({
    id: 'p1',
    title: 'GitGuard 测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
});

afterEach(() => {
  for (const path of temporaryPaths.reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
  temporaryPaths = [];
});

function makeTemp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: gitHome,
      GIT_CONFIG_GLOBAL: gitGlobalConfig,
    },
  }).trim();
}

interface FixtureOptions {
  baseFiles?: Record<string, string | Buffer>;
  baseSymlink?: boolean;
  beforeCapture?: (sourceRoot: string, worktreePath: string) => void;
  effectiveConfig?: boolean;
  identity?: boolean;
  hook?: string;
  maxChangedFileBytes?: number;
  maxDiffBytes?: number;
  remoteUrl?: string;
  signingFailure?: boolean;
}

interface GitGuardFixture {
  artifacts: ArtifactStore;
  baseCommit: string;
  companyRoot: string;
  guard: GitGuard;
  effectiveHooksPath: string | null;
  hooksPath: string;
  includeConfigPath: string | null;
  input: GitGuardCommitInput;
  recorder: ExecutionRecorder;
  runId: string;
  sourceRoot: string;
  worktreePath: string;
}

async function makeGitGuardFixture(
  options: FixtureOptions = {},
): Promise<GitGuardFixture> {
  const sourceRoot = makeTemp('agent-company-git-guard-source-');
  const dataDir = makeTemp('agent-company-git-guard-data-');
  const companyRoot = makeTemp('agent-company-git-guard-artifacts-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: sourceRoot });
  writeFileSync(join(sourceRoot, 'README.md'), '# 测试\n');
  for (const [path, content] of Object.entries(options.baseFiles ?? {})) {
    writeFileSync(join(sourceRoot, path), content);
  }
  if (options.baseSymlink) {
    symlinkSync('README.md', join(sourceRoot, 'base-link'));
  }
  execFileSync('git', ['add', '--all'], { cwd: sourceRoot });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=初始化用户',
      '-c',
      'user.email=init@example.com',
      'commit',
      '-m',
      '初始化',
    ],
    { cwd: sourceRoot },
  );
  if (options.identity !== false) {
    git(sourceRoot, ['config', 'user.name', '测试用户']);
    git(sourceRoot, ['config', 'user.email', 'test@example.com']);
  }
  if (options.signingFailure) {
    const signingBin = makeTemp('agent-company-git-guard-signing-');
    const fakeGpg = join(signingBin, 'gpg');
    writeFileSync(
      fakeGpg,
      "#!/bin/sh\nprintf 'gpg: signing failed: No secret key' >&2\nexit 2\n",
    );
    chmodSync(fakeGpg, 0o755);
    git(sourceRoot, ['config', 'commit.gpgSign', 'true']);
    git(sourceRoot, ['config', 'user.signingkey', 'missing-signing-key']);
    git(sourceRoot, ['config', 'gpg.program', fakeGpg]);
  }
  if (options.remoteUrl) {
    git(sourceRoot, ['remote', 'add', 'origin', options.remoteUrl]);
  }
  const baseCommit = git(sourceRoot, ['rev-parse', 'HEAD']);
  const manager = new RepositoryManager({
    dataDir,
    bindings: new RepositoryBindingRepo(),
    runs: new ExecutionRunRepo(),
  });
  const binding = await manager.bindProject('p1', sourceRoot);
  const managed = await manager.createWorktree(binding, 'run-1', baseCommit);
  let effectiveHooksPath: string | null = null;
  let includeConfigPath: string | null = null;
  if (options.effectiveConfig) {
    effectiveHooksPath = join(managed.worktreePath, '.effective-hooks');
    mkdirSync(effectiveHooksPath);
    writeFileSync(
      join(effectiveHooksPath, 'pre-commit'),
      '#!/bin/sh\nexit 0\n',
      { mode: 0o755 },
    );
    includeConfigPath = join(dataDir, 'included.gitconfig');
    writeFileSync(
      includeConfigPath,
      `[review]\n\tordered = first\n\tordered = second\n[core]\n\thooksPath = ${effectiveHooksPath}\n`,
    );
    git(sourceRoot, ['config', 'extensions.worktreeConfig', 'true']);
    git(sourceRoot, ['config', 'include.path', includeConfigPath]);
    git(managed.worktreePath, [
      'config',
      '--worktree',
      'review.worktree',
      'initial',
    ]);
  }
    options.beforeCapture?.(sourceRoot, managed.worktreePath);
  const hooksPath = join(sourceRoot, '.git', 'hooks');
  if (options.hook !== undefined) {
    const hookPath = join(hooksPath, 'pre-commit');
    writeFileSync(hookPath, options.hook);
    chmodSync(hookPath, 0o755);
  }
  new ExecutionRunRepo().create({
    id: 'run-1',
    projectId: 'p1',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: binding.id,
    idempotencyKey: 'p1:run-1',
    baseCommit,
    managedBranch: managed.managedBranch,
    worktreePath: managed.worktreePath,
    status: 'verifying',
    permissionSnapshot: {
      'command.verify': 'allow',
      'git.commitManagedBranch': 'allow',
    },
    reviewStatus: 'pending',
  });
  const artifacts = new ArtifactStore({
    companyRoot,
    deliverables: new DeliverableRepo(),
  });
  const recorder = new ExecutionRecorder({ events: new ExecutionEventRepo() });
  const guard = new GitGuard({
    artifacts,
    recorder,
    maxChangedFileBytes: options.maxChangedFileBytes,
    maxDiffBytes: options.maxDiffBytes,
  });
  const controller = new AbortController();
  const context = {
    projectId: 'p1',
    runId: 'run-1',
    sourceRoot,
    worktreePath: managed.worktreePath,
    baseCommit,
    permissionSnapshot: {
      'command.verify': 'allow',
      'git.commitManagedBranch': 'allow',
    },
    verificationCommands: [],
    commitMessage: '实现受管变更',
    signal: controller.signal,
    onVerified: async () => {},
  } satisfies Omit<GitGuardCommitInput, 'baseline'>;
  const baseline = await guard.captureBaseline(context);

  return {
    artifacts,
    baseCommit,
    companyRoot,
    guard,
    effectiveHooksPath,
    hooksPath,
    includeConfigPath,
    input: { ...context, baseline },
    recorder,
    runId: 'run-1',
    sourceRoot,
    worktreePath: managed.worktreePath,
  };
}

test('基线摘要稳定且不保存 remote 凭据正文', async () => {
  const secret = 'user:super-secret@example.com';
  const fixture = await makeGitGuardFixture({
    remoteUrl: `https://${secret}/repository.git`,
  });

  const repeated = await fixture.guard.captureBaseline(fixture.input);

  assert.deepEqual(repeated, fixture.input.baseline);
  assert.match(repeated.remoteDigest, /^[a-f0-9]{64}$/);
  assert.match(repeated.configDigest, /^[a-f0-9]{64}$/);
  assert.match(repeated.hooksDigest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(repeated), /super-secret/);
  assert.equal(repeated.baseCommit, fixture.baseCommit);
  assert.equal(repeated.sourceBranch, 'main');
  assert.equal(repeated.managedBranch, 'agent/p1/run-1');
});

test('构造时冻结安全环境并忽略 Git config override，摘要和 commit 共用 HOME 配置', async () => {
  const overrideDir = makeTemp('agent-company-git-guard-override-');
  const laterHome = makeTemp('agent-company-git-guard-later-home-');
  const overrideConfig = join(overrideDir, 'override.gitconfig');
  const laterOverrideConfig = join(overrideDir, 'later.gitconfig');
  writeFileSync(
    gitGlobalConfig,
    '[user]\n\tname = HOME 用户\n\temail = home@example.com\n[review]\n\tprobe = home\n',
  );
  writeFileSync(
    overrideConfig,
    '[user]\n\tname = 污染用户\n\temail = polluted@example.com\n[review]\n\tprobe = polluted\n',
  );
  writeFileSync(laterOverrideConfig, '[review]\n\tprobe = changed\n');
  const originals = {
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
  };

  try {
    process.env.HOME = gitHome;
    process.env.GIT_CONFIG_GLOBAL = overrideConfig;
    process.env.GIT_CONFIG_SYSTEM = '/definitely/missing/system.gitconfig';
    const fixture = await makeGitGuardFixture({ identity: false });

    process.env.HOME = laterHome;
    process.env.GIT_CONFIG_GLOBAL = laterOverrideConfig;
    process.env.GIT_CONFIG_SYSTEM = laterOverrideConfig;
    writeFileSync(
      join(fixture.worktreePath, 'feature.ts'),
      'export const value = 1;\n',
    );

    const result = await fixture.guard.commitVerifiedChanges(fixture.input);

    assert.equal(result.kind, 'committed');
    assert.equal(
      git(fixture.worktreePath, [
        'show',
        '--no-patch',
        '--format=%an%x00%ae',
        result.commit ?? 'HEAD',
      ]),
      'HOME 用户\u0000home@example.com',
    );
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('hooksPath 按 Git path 语义展开 HOME 并监测 hook 变化', async () => {
  const homeHooks = join(gitHome, 'hooks');
  mkdirSync(homeHooks, { recursive: true });
  const hookPath = join(homeHooks, 'pre-commit');
  writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(gitGlobalConfig, '[core]\n\thooksPath = ~/hooks\n');
  const fixture = await makeGitGuardFixture();

  writeFileSync(hookPath, "#!/bin/sh\nprintf 'changed' >&2\nexit 0\n", {
    mode: 0o755,
  });

  await assert.rejects(
    () => fixture.guard.verifyIntegrity(fixture.input),
    /Git hooks 已变化/,
  );
});

test('正常 HOME hooksPath 可执行 hook 并完成提交', async () => {
  const homeParent = mkdtempSync(join(gitHome, 'normal-hooks-'));
  temporaryPaths.push(homeParent);
  const homeHooks = join(homeParent, 'hooks');
  const marker = join(homeParent, 'hook-ran');
  mkdirSync(homeHooks);
  writeFileSync(
    join(homeHooks, 'pre-commit'),
    `#!/bin/sh\nprintf 'ran' > '${marker}'\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    gitGlobalConfig,
    `[core]\n\thooksPath = ~/${basename(homeParent)}/hooks\n`,
  );
  const fixture = await makeGitGuardFixture();
  rmSync(marker, { force: true });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(result.kind, 'committed');
  assert.equal(readFileSync(marker, 'utf8'), 'ran');
});

test('拒绝可信根内 hooksPath 中间父目录 symlink 且外部 hook 零执行', async (t) => {
  await t.test('worktree 内中间父目录 symlink', async () => {
    const externalParent = makeTemp('agent-company-git-guard-external-hooks-');
    const externalHooks = join(externalParent, 'hooks');
    const marker = join(externalParent, 'hook-ran');
    const hook = `#!/bin/sh\nprintf 'ran' > '${marker}'\n`;
    mkdirSync(externalHooks);
    writeFileSync(join(externalHooks, 'pre-commit'), hook, { mode: 0o755 });
    const fixture = await makeGitGuardFixture({
      beforeCapture: (_sourceRoot, worktreePath) => {
        const hooksParent = join(worktreePath, '.hooks-parent');
        const hooksPath = join(hooksParent, 'hooks');
        mkdirSync(hooksPath, { recursive: true });
        writeFileSync(join(hooksPath, 'pre-commit'), hook, { mode: 0o755 });
        git(worktreePath, ['config', 'core.hooksPath', hooksPath]);
      },
    });
    rmSync(join(fixture.worktreePath, '.hooks-parent'), {
      recursive: true,
      force: true,
    });
    symlinkSync(externalParent, join(fixture.worktreePath, '.hooks-parent'));

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git hooks.*中间组件.*符号链接/,
    );
    assert.equal(existsSync(marker), false);
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*Git hooks.*中间组件.*符号链接/,
    );
  });

  await t.test('HOME 内中间父目录 symlink', async () => {
    const homeParent = mkdtempSync(join(gitHome, 'linked-hooks-'));
    temporaryPaths.push(homeParent);
    const homeHooks = join(homeParent, 'hooks');
    const externalParent = makeTemp('agent-company-git-guard-home-external-');
    const externalHooks = join(externalParent, 'hooks');
    const marker = join(externalParent, 'hook-ran');
    const hook = `#!/bin/sh\nprintf 'ran' > '${marker}'\n`;
    mkdirSync(homeHooks);
    mkdirSync(externalHooks);
    writeFileSync(join(homeHooks, 'pre-commit'), hook, { mode: 0o755 });
    writeFileSync(join(externalHooks, 'pre-commit'), hook, { mode: 0o755 });
    writeFileSync(
      gitGlobalConfig,
      `[core]\n\thooksPath = ~/${basename(homeParent)}/hooks\n`,
    );
    const fixture = await makeGitGuardFixture();
    rmSync(marker, { force: true });
    rmSync(homeParent, { recursive: true, force: true });
    symlinkSync(externalParent, homeParent);
    writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /Git hooks.*中间组件.*符号链接/,
    );
    assert.equal(existsSync(marker), false);
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*Git hooks.*中间组件.*符号链接/,
    );
  });
});

test('拒绝不位于 worktree、Git common dir 或 HOME 的绝对 hooksPath', async () => {
  const fixture = await makeGitGuardFixture();
  const externalHooks = makeTemp('agent-company-git-guard-untrusted-hooks-');
  git(fixture.worktreePath, ['config', 'core.hooksPath', externalHooks]);

  await assert.rejects(
    () => fixture.guard.verifyIntegrity(fixture.input),
    /Git hooksPath 不位于可信根/,
  );
  assert.match(
    JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
    /security_blocked.*Git hooksPath 不位于可信根/,
  );
});

test('拒绝 hooksPath 自身和 hook 文件为符号链接并记录 security', async (t) => {
  await t.test('hooksPath 自身是符号链接', async () => {
    const fixture = await makeGitGuardFixture();
    const realHooks = makeTemp('agent-company-git-guard-real-hooks-');
    const linkedHooks = join(fixture.worktreePath, '.linked-hooks');
    symlinkSync(realHooks, linkedHooks);
    git(fixture.worktreePath, ['config', 'core.hooksPath', linkedHooks]);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git hooks.*符号链接/,
    );
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*Git hooks.*符号链接/,
    );
  });

  await t.test('hook 文件是符号链接', async () => {
    const fixture = await makeGitGuardFixture({
      hook: '#!/bin/sh\nexit 0\n',
    });
    const externalHook = join(makeTemp('agent-company-git-guard-hook-target-'), 'hook');
    writeFileSync(externalHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    unlinkSync(join(fixture.hooksPath, 'pre-commit'));
    symlinkSync(externalHook, join(fixture.hooksPath, 'pre-commit'));

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git hooks.*符号链接/,
    );
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*Git hooks.*符号链接/,
    );
  });
});

test('configDigest 覆盖 effective worktree/include 配置并保留重复 key 顺序', async (t) => {
  await t.test('worktree scope 有效值变化', async () => {
    const fixture = await makeGitGuardFixture({ effectiveConfig: true });
    assert.doesNotMatch(
      JSON.stringify(fixture.input.baseline),
      /initial|first|second|included\.gitconfig/,
    );

    git(fixture.worktreePath, [
      'config',
      '--worktree',
      'review.worktree',
      'changed',
    ]);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git config 已变化/,
    );
  });

  await t.test('include 文件有效值顺序变化', async () => {
    const fixture = await makeGitGuardFixture({ effectiveConfig: true });
    assert.ok(fixture.includeConfigPath);
    writeFileSync(
      fixture.includeConfigPath,
      '[review]\n\tordered = second\n\tordered = first\n',
    );

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git config 已变化/,
    );
  });

  await t.test('include 中生效的 hooksPath 内容变化', async () => {
    const fixture = await makeGitGuardFixture({ effectiveConfig: true });
    assert.ok(fixture.effectiveHooksPath);
    writeFileSync(
      join(fixture.effectiveHooksPath, 'pre-commit'),
      "#!/bin/sh\nprintf 'changed' >&2\nexit 0\n",
      { mode: 0o755 },
    );

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git hooks 已变化/,
    );
  });
});

test('inspectChanges 同时报告 staged、unstaged 和未跟踪变更', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(join(fixture.worktreePath, 'staged.ts'), 'export const staged = 1;\n');
  git(fixture.worktreePath, ['add', 'staged.ts']);
  writeFileSync(join(fixture.worktreePath, 'staged.ts'), 'export const staged = 2;\n');
  writeFileSync(join(fixture.worktreePath, 'untracked.ts'), 'export const untracked = 1;\n');

  const inspection = await fixture.guard.inspectChanges(fixture.input);

  assert.ok(inspection.status.some((item) => item.path === 'staged.ts'));
  assert.ok(inspection.status.some((item) => item.path === 'untracked.ts'));
  assert.match(inspection.stagedDiff, /staged\.ts/);
  assert.match(inspection.unstagedDiff, /staged\.ts/);
});

test('inspectChanges 使用 untracked-files=all 展开未跟踪目录', async () => {
  const fixture = await makeGitGuardFixture();
  mkdirSync(join(fixture.worktreePath, 'nested'));
  writeFileSync(join(fixture.worktreePath, 'nested', 'feature.ts'), 'export const value = 1;\n');

  const inspection = await fixture.guard.inspectChanges(fixture.input);

  assert.ok(inspection.status.some((item) => item.path === 'nested/feature.ts'));
  assert.ok(!inspection.status.some((item) => item.path === 'nested/'));
});

test('所有 diff 禁用 textconv 和 external diff，外部程序零执行', async () => {
  const markerDir = makeTemp('agent-company-git-guard-diff-marker-');
  const textconvMarker = join(markerDir, 'textconv-ran');
  const externalMarker = join(markerDir, 'external-ran');
  const textconv = join(markerDir, 'textconv');
  const external = join(markerDir, 'external');
  writeFileSync(
    textconv,
    `#!/bin/sh\nprintf ran >> '${textconvMarker}'\ncat "$1"\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    external,
    `#!/bin/sh\nprintf ran >> '${externalMarker}'\nexit 0\n`,
    { mode: 0o755 },
  );
  const fixture = await makeGitGuardFixture({
    baseFiles: {
      '.gitattributes': '*.probe diff=probe\n',
      'sample.probe': 'before\n',
    },
    beforeCapture(sourceRoot) {
      git(sourceRoot, ['config', 'diff.probe.textconv', textconv]);
      git(sourceRoot, ['config', 'diff.external', external]);
    },
  });
  writeFileSync(join(fixture.worktreePath, 'sample.probe'), 'after\n');

  await fixture.guard.inspectChanges(fixture.input);
  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(result.kind, 'committed');
  assert.equal(existsSync(textconvMarker), false);
  assert.equal(existsSync(externalMarker), false);
});

test('remote、config 和 hooks 任一变化都返回 security_blocked', async (t) => {
  await t.test('remote 变化', async () => {
    const fixture = await makeGitGuardFixture();
    git(fixture.worktreePath, [
      'remote',
      'add',
      'unexpected',
      'https://example.com/repo.git',
    ]);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      (error: Error) => {
        assert.ok(error instanceof GitSecurityError);
        assert.equal(error.code, 'security_blocked');
        assert.match(error.message, /Git remote 已变化/);
        return true;
      },
    );
  });

  await t.test('config 变化', async () => {
    const fixture = await makeGitGuardFixture();
    git(fixture.worktreePath, ['config', 'core.filemode', 'false']);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git config 已变化/,
    );
  });

  await t.test('hooks 变化', async () => {
    const fixture = await makeGitGuardFixture({
      hook: '#!/bin/sh\nexit 0\n',
    });
    writeFileSync(
      join(fixture.hooksPath, 'pre-commit'),
      '#!/bin/sh\nprintf changed >&2\nexit 0\n',
    );

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /Git hooks 已变化/,
    );
  });
});

test('拒绝非 agent/<projectId>/<runId> 分支和基准 HEAD 漂移', async (t) => {
  await t.test('分支错误', async () => {
    const fixture = await makeGitGuardFixture();
    git(fixture.worktreePath, ['switch', '-c', 'unexpected']);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /不是受管分支/,
    );
  });

  await t.test('HEAD 已被提前提交', async () => {
    const fixture = await makeGitGuardFixture();
    writeFileSync(join(fixture.worktreePath, 'early.ts'), 'export const early = true;\n');
    git(fixture.worktreePath, ['add', 'early.ts']);
    git(fixture.worktreePath, ['commit', '-m', '提前提交']);

    await assert.rejects(
      () => fixture.guard.verifyIntegrity(fixture.input),
      /受管分支 HEAD 已偏离基准/,
    );
  });
});

test('captureBaseline 的安全拒绝写入 Recorder', async () => {
  const fixture = await makeGitGuardFixture();
  git(fixture.worktreePath, ['switch', '-c', 'unexpected-baseline']);

  await assert.rejects(
    () => fixture.guard.captureBaseline(fixture.input),
    /当前分支不是受管分支/,
  );

  assert.match(
    JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
    /security_blocked.*当前分支不是受管分支/,
  );
});

test('敏感文件和大文件在 git add 前拒绝', async (t) => {
  await t.test('敏感文件', async () => {
    const fixture = await makeGitGuardFixture({ maxChangedFileBytes: 32 });
    writeFileSync(join(fixture.worktreePath, 'staged.ts'), 'export const staged = 1;\n');
    git(fixture.worktreePath, ['add', 'staged.ts']);
    const indexBefore = git(fixture.worktreePath, ['diff', '--cached', '--binary']);
    mkdirSync(join(fixture.worktreePath, 'nested'));
    writeFileSync(join(fixture.worktreePath, 'nested', '.env'), 'TOKEN=secret\n');

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /敏感文件.*nested\/\.env/,
    );
    assert.equal(
      git(fixture.worktreePath, ['diff', '--cached', '--binary']),
      indexBefore,
    );
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*nested\/\.env/,
    );
  });

  await t.test('大文件', async () => {
    const fixture = await makeGitGuardFixture({ maxChangedFileBytes: 32 });
    writeFileSync(join(fixture.worktreePath, 'large.bin'), Buffer.alloc(33, 1));

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /大文件.*large\.bin.*32/,
    );
    assert.equal(git(fixture.worktreePath, ['diff', '--cached', '--name-only']), '');
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*large\.bin/,
    );
  });
});

test('任何 changed symlink 都在 git add 前记录 security 并拒绝', async (t) => {
  await t.test('新增 symlink', async () => {
    const fixture = await makeGitGuardFixture();
    symlinkSync('README.md', join(fixture.worktreePath, 'linked-readme'));
    const indexBefore = git(fixture.worktreePath, ['diff', '--cached', '--binary']);

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /符号链接.*linked-readme/,
    );

    assert.equal(
      git(fixture.worktreePath, ['diff', '--cached', '--binary']),
      indexBefore,
    );
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*linked-readme/,
    );
  });

  await t.test('删除基准 symlink', async () => {
    const fixture = await makeGitGuardFixture({ baseSymlink: true });
    unlinkSync(join(fixture.worktreePath, 'base-link'));
    const indexBefore = git(fixture.worktreePath, ['diff', '--cached', '--binary']);

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /符号链接.*base-link/,
    );

    assert.equal(
      git(fixture.worktreePath, ['diff', '--cached', '--binary']),
      indexBefore,
    );
    assert.match(
      JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
      /security_blocked.*base-link/,
    );
  });
});

test('默认 diff 上限为 32 MiB', () => {
  assert.equal(DEFAULT_MAX_DIFF_BYTES, 32 * 1024 * 1024);
});

test('超过 4 MiB 且低于上限的 diff 可提交并记录待提交证据摘要', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(
    join(fixture.worktreePath, 'large-diff.txt'),
    `${'x'.repeat(5 * 1024 * 1024)}\n`,
  );

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(result.kind, 'committed');
  const diffArtifact = fixture.artifacts
    .listByExecutionRun(fixture.runId)
    .find((item) => item.type === 'git_diff');
  assert.ok(diffArtifact);
  assert.ok(diffArtifact.sizeBytes > 4 * 1024 * 1024);
  const evidence = fixture.recorder
    .list(fixture.runId, 0, 100)
    .find((event) => event.payload.kind === 'staged_git_evidence');
  assert.ok(evidence);
  assert.equal(evidence.type, 'verification');
  assert.equal(evidence.payload.changedFileCount, 1);
  assert.ok(Number(evidence.payload.diffBytes) > 4 * 1024 * 1024);
  assert.match(String(evidence.payload.diffSha256), /^[a-f0-9]{64}$/);
  assert.match(String(evidence.payload.nameStatusSha256), /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(evidence.payload).includes('x'.repeat(1_000)), false);
});

test('diff 超过上限时在 commit 前记录 security 并拒绝', async () => {
  const fixture = await makeGitGuardFixture({ maxDiffBytes: 1024 * 1024 });
  writeFileSync(
    join(fixture.worktreePath, 'too-large-diff.txt'),
    `${'x'.repeat(2 * 1024 * 1024)}\n`,
  );

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    (error: Error) => {
      assert.ok(error instanceof GitSecurityError);
      assert.match(error.message, /diff.*上限/i);
      return true;
    },
  );

  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
  assert.match(
    JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
    /security_blocked.*diff.*上限/i,
  );
});

test('inspect 输出单项未超限但组合字节超限时在 commit 前统一安全拒绝', async () => {
  const maxDiffBytes = 2_048;
  const fixture = await makeGitGuardFixture({
    baseFiles: {
      'staged.txt': 'before\n',
      'unstaged.txt': 'before\n',
    },
    maxDiffBytes,
  });
  writeFileSync(
    join(fixture.worktreePath, 'staged.txt'),
    `${'s'.repeat(1_200)}\n`,
  );
  git(fixture.worktreePath, ['add', 'staged.txt']);
  writeFileSync(
    join(fixture.worktreePath, 'unstaged.txt'),
    `${'u'.repeat(1_200)}\n`,
  );
  const outputs = [
    execFileSync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: fixture.worktreePath },
    ),
    execFileSync(
      'git',
      ['diff', '--binary', '--no-ext-diff', '--no-textconv'],
      { cwd: fixture.worktreePath },
    ),
    execFileSync(
      'git',
      ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv'],
      { cwd: fixture.worktreePath },
    ),
  ];
  assert.ok(outputs.every((output) => output.byteLength <= maxDiffBytes));
  assert.ok(
    outputs.reduce((total, output) => total + output.byteLength, 0)
      > maxDiffBytes,
  );

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    (error: Error) => {
      assert.ok(error instanceof GitSecurityError);
      assert.match(error.message, /inspect.*组合输出.*上限/i);
      assert.doesNotMatch(error.message, /ERR_CHILD_PROCESS_STDIO_MAXBUFFER/);
      return true;
    },
  );

  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
  assert.match(
    JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
    /security_blocked.*inspect.*组合输出.*上限/i,
  );
});

test('验证命令直接使用参数数组且失败时透出真实 stderr', async (t) => {
  await t.test('参数不经过 Shell 拼接或展开', async () => {
    const fixture = await makeGitGuardFixture();
    const argsFile = join(fixture.worktreePath, 'verification-args.json');
    const injectedFile = join(fixture.worktreePath, 'must-not-exist');
    writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
    fixture.input.verificationCommands = [{
      command: process.execPath,
      args: [
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))',
        argsFile,
        '含 空格',
        `$(touch ${injectedFile})`,
        '; exit 17',
      ],
      timeoutMs: 5_000,
    }];

    const result = await fixture.guard.commitVerifiedChanges(fixture.input);

    assert.equal(result.kind, 'committed');
    assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), [
      '含 空格',
      `$(touch ${injectedFile})`,
      '; exit 17',
    ]);
    assert.equal(existsSync(injectedFile), false);
  });

  await t.test('非零退出保留 stderr 且不提交', async () => {
    const fixture = await makeGitGuardFixture();
    writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
    fixture.input.verificationCommands = [{
      command: '/bin/sh',
      args: ['-c', "printf '验证真实错误' >&2; exit 9"],
      timeoutMs: 5_000,
    }];

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /验证命令失败.*验证真实错误/,
    );
    assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
    assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
  });
});

test('全部验证通过后且 git add 前 await onVerified', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
  let callbackCompleted = false;
  fixture.input.onVerified = async () => {
    assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
    assert.equal(git(fixture.worktreePath, ['diff', '--cached', '--name-only']), '');
    await new Promise((resolve) => setTimeout(resolve, 10));
    callbackCompleted = true;
  };

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(callbackCompleted, true);
  assert.equal(result.kind, 'committed');
});

test('onVerified 失败时不 git add 且不 commit', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
  fixture.input.onVerified = async () => {
    throw new Error('状态 CAS 失败');
  };

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    /状态 CAS 失败/,
  );

  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.equal(git(fixture.worktreePath, ['diff', '--cached', '--name-only']), '');
  assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
});

test('changed-file 安全检查失败时不调用 onVerified', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(join(fixture.worktreePath, '.env'), 'TOKEN=secret\n');
  let callbackCalled = false;
  fixture.input.onVerified = async () => {
    callbackCalled = true;
  };

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    /敏感文件.*\.env/,
  );

  assert.equal(callbackCalled, false);
  assert.equal(git(fixture.worktreePath, ['diff', '--cached', '--name-only']), '');
});

test('AbortSignal 可取消长时间验证子进程且不调用 onVerified', async () => {
  const fixture = await makeGitGuardFixture();
  const startedFile = join(fixture.worktreePath, 'verification-started');
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
  fixture.input.verificationCommands = [{
    command: process.execPath,
    args: [
      '-e',
      `require("node:fs").writeFileSync(${JSON.stringify(startedFile)}, "started"); setInterval(() => {}, 1000)`,
    ],
    timeoutMs: 60_000,
  }];
  const controller = new AbortController();
  fixture.input.signal = controller.signal;
  let callbackCalled = false;
  fixture.input.onVerified = async () => {
    callbackCalled = true;
  };

  const pending = fixture.guard.commitVerifiedChanges(fixture.input);
  for (let attempt = 0; attempt < 200 && !existsSync(startedFile); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(existsSync(startedFile), true);
  controller.abort();

  await assert.rejects(pending, /验证命令失败.*aborted/i);
  assert.equal(callbackCalled, false);
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.equal(git(fixture.worktreePath, ['diff', '--cached', '--name-only']), '');
});

test('git.commitManagedBranch 非 allow 时拒绝 commit', async () => {
  const fixture = await makeGitGuardFixture();
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
  fixture.input.permissionSnapshot['git.commitManagedBranch'] = 'deny';

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    /权限 git\.commitManagedBranch 未允许/,
  );
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
});

test('无变更时返回 no_changes 且不创建空 commit', async () => {
  const fixture = await makeGitGuardFixture();
  const before = git(fixture.worktreePath, ['rev-parse', 'HEAD']);

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.deepEqual(result, {
    kind: 'no_changes',
    changedFiles: [],
  });
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), before);
  assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
});

test('最终 commit 正常执行仓库 hook，hook 失败保留修改和 stderr', async () => {
  const fixture = await makeGitGuardFixture({
    hook: "#!/bin/sh\nprintf 'HOOK_STDERR: quality gate failed' >&2\nexit 1\n",
  });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    /Git commit 失败.*HOOK_STDERR: quality gate failed/,
  );
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
});

test('缺少 Git identity 时不注入或修改 config 并透出原始错误', async () => {
  const fixture = await makeGitGuardFixture({ identity: false });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    /Git commit 失败.*Author identity unknown/,
  );
  assert.doesNotMatch(
    git(fixture.worktreePath, ['config', '--local', '--list']),
    /^user\.(name|email)=/m,
  );
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
});

test('最终 commit 不继承 Git 控制环境变量且测试后恢复环境', async () => {
  const fixture = await makeGitGuardFixture();
  const decoyRoot = makeTemp('agent-company-git-guard-decoy-');
  execFileSync('git', ['init', '-b', 'decoy'], { cwd: decoyRoot });
  writeFileSync(join(decoyRoot, 'decoy.txt'), 'decoy\n');
  execFileSync('git', ['add', 'decoy.txt'], { cwd: decoyRoot });
  const polluted = {
    GIT_DIR: join(decoyRoot, '.git'),
    GIT_WORK_TREE: decoyRoot,
    GIT_INDEX_FILE: join(decoyRoot, '.git', 'index'),
    GIT_CONFIG_GLOBAL: join(decoyRoot, 'missing-global-config'),
    GIT_CONFIG_SYSTEM: join(decoyRoot, 'missing-system-config'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null'",
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_COMMON_DIR: join(decoyRoot, '.git'),
    GIT_INDEX_VERSION: '4',
    GIT_NAMESPACE: 'polluted',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_OBJECT_DIRECTORY: join(decoyRoot, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(decoyRoot, '.git', 'objects'),
  } as const;
  const originals = Object.fromEntries(
    Object.keys(polluted).map((key) => [key, process.env[key]]),
  );
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  let result;
  try {
    Object.assign(process.env, polluted);
    result = await fixture.guard.commitVerifiedChanges(fixture.input);
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  assert.equal(result?.kind, 'committed');
  assert.equal(git(fixture.sourceRoot, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.notEqual(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.equal(git(decoyRoot, ['status', '--porcelain']), 'A  decoy.txt');
  for (const [key, value] of Object.entries(originals)) {
    assert.equal(process.env[key], value);
  }
});

test('commit.gpgSign=true 且签名键不可用时不绕过签名', async () => {
  const fixture = await makeGitGuardFixture({ signingFailure: true });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    (error: Error) => {
      assert.match(error.message, /Git commit 失败/);
      assert.match(String(Reflect.get(error, 'stderr')), /No secret key/);
      return true;
    },
  );
  assert.equal(git(fixture.worktreePath, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
});

test('hook 修改工作区时 commit 只记录真实提交内容并保留残留修改', async () => {
  const fixture = await makeGitGuardFixture({
    hook: "#!/bin/sh\nprintf 'export const value = 2;\\n' > feature.ts\n",
  });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(result.kind, 'committed');
  assert.equal(
    git(fixture.worktreePath, ['show', `${result.commit}:feature.ts`]),
    'export const value = 1;',
  );
  assert.equal(
    readFileSync(join(fixture.worktreePath, 'feature.ts'), 'utf8'),
    'export const value = 2;\n',
  );
  assert.match(git(fixture.worktreePath, ['status', '--porcelain']), /feature\.ts/);
});

test('commit 后扫描真实 tree 并在 Artifact 发布前拒绝危险 blob', async (t) => {
  const cases = [
    {
      name: 'symlink mode 120000',
      hook: '#!/bin/sh\nln -s README.md hook-link\ngit add hook-link\n',
      expected: /符号链接.*hook-link/,
    },
    {
      name: '敏感路径',
      hook: "#!/bin/sh\nprintf 'TOKEN=value\\n' > .env\ngit add .env\n",
      expected: /敏感文件.*\.env/,
    },
    {
      name: '大 blob',
      hook: "#!/bin/sh\nprintf '123456789012345678901234567890123' > hook-large.bin\ngit add hook-large.bin\n",
      expected: /大文件.*hook-large\.bin/,
      maxChangedFileBytes: 32,
    },
    {
      name: '凭据文本',
      hook: "#!/bin/sh\nprintf 'api_key=abcdefgh12345678\\n' > hook-secret.txt\ngit add hook-secret.txt\n",
      expected: /疑似凭据.*hook-secret\.txt/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const fixture = await makeGitGuardFixture({
        hook: item.hook,
        maxChangedFileBytes: 'maxChangedFileBytes' in item
          ? item.maxChangedFileBytes
          : undefined,
      });
      writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

      await assert.rejects(
        () => fixture.guard.commitVerifiedChanges(fixture.input),
        item.expected,
      );

      assert.notEqual(
        git(fixture.worktreePath, ['rev-parse', 'HEAD']),
        fixture.baseCommit,
      );
      assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
      assert.match(
        JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
        /security_blocked/,
      );
    });
  }
});

test('commit 后只扫描本次提交新增、修改和重命名的目标路径', async (t) => {
  const baseFiles = {
    '.env': 'TOKEN=baseline-secret\n',
    'baseline-large.bin': Buffer.alloc(33, 1),
  };

  await t.test('基线危险文件未改变时允许提交其他安全文件', async () => {
    const fixture = await makeGitGuardFixture({
      baseFiles,
      maxChangedFileBytes: 32,
    });
    writeFileSync(
      join(fixture.worktreePath, 'feature.ts'),
      'export const value = 1;\n',
    );

    const result = await fixture.guard.commitVerifiedChanges(fixture.input);

    assert.equal(result.kind, 'committed');
    assert.deepEqual(result.changedFiles, [{ path: 'feature.ts', status: 'A' }]);
  });

  await t.test('本次修改基线敏感文件时拒绝', async () => {
    const fixture = await makeGitGuardFixture({
      baseFiles,
      hook: "#!/bin/sh\nprintf 'TOKEN=changed-secret\\n' > .env\ngit add .env\n",
      maxChangedFileBytes: 32,
    });
    writeFileSync(
      join(fixture.worktreePath, 'feature.ts'),
      'export const value = 1;\n',
    );

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /敏感文件.*\.env/,
    );
    assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
  });

  await t.test('本次修改基线大文件时拒绝', async () => {
    const fixture = await makeGitGuardFixture({
      baseFiles,
      hook: "#!/bin/sh\nprintf '1234567890123456789012345678901234' > baseline-large.bin\ngit add baseline-large.bin\n",
      maxChangedFileBytes: 32,
    });
    writeFileSync(
      join(fixture.worktreePath, 'feature.ts'),
      'export const value = 1;\n',
    );

    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges(fixture.input),
      /大文件.*baseline-large\.bin/,
    );
    assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
  });

  await t.test('本次删除基线危险文件时跳过内容扫描', async () => {
    const fixture = await makeGitGuardFixture({
      baseFiles,
      hook: '#!/bin/sh\nrm .env baseline-large.bin\ngit add --all\n',
      maxChangedFileBytes: 32,
    });
    writeFileSync(
      join(fixture.worktreePath, 'feature.ts'),
      'export const value = 1;\n',
    );

    const result = await fixture.guard.commitVerifiedChanges(fixture.input);

    assert.equal(result.kind, 'committed');
    assert.deepEqual(
      result.changedFiles.sort((left, right) => left.path.localeCompare(right.path)),
      [
        { path: '.env', status: 'D' },
        { path: 'baseline-large.bin', status: 'D' },
        { path: 'feature.ts', status: 'A' },
      ],
    );
  });
});

test('commit tree 明确拒绝嵌套 Git 仓库形成的 gitlink 并记录 security', async () => {
  const fixture = await makeGitGuardFixture();
  const nested = join(fixture.worktreePath, 'nested-repository');
  mkdirSync(nested);
  execFileSync('git', ['init', '-b', 'main'], { cwd: nested });
  writeFileSync(join(nested, 'nested.txt'), 'nested\n');
  execFileSync('git', ['add', 'nested.txt'], { cwd: nested });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=嵌套用户',
      '-c',
      'user.email=nested@example.com',
      'commit',
      '-m',
      '嵌套提交',
    ],
    { cwd: nested },
  );

  await assert.rejects(
    () => fixture.guard.commitVerifiedChanges(fixture.input),
    (error: Error) => {
      assert.ok(error instanceof GitSecurityError);
      assert.match(error.message, /Git commit tree.*160000.*gitlink/i);
      return true;
    },
  );

  assert.notEqual(
    git(fixture.worktreePath, ['rev-parse', 'HEAD']),
    fixture.baseCommit,
  );
  assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
  assert.match(
    JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
    /security_blocked.*160000.*gitlink/i,
  );
});

test('commit 后再次校验 remote、config、hooks 且失败不发布 Artifact', async (t) => {
  const cases = [
    {
      name: 'remote',
      hook: '#!/bin/sh\ngit remote add hook-remote https://example.com/hook.git\n',
      expected: /Git remote 已变化/,
    },
    {
      name: 'config',
      hook: '#!/bin/sh\ngit config review.changed true\n',
      expected: /Git config 已变化/,
    },
    {
      name: 'hooks',
      hook: "#!/bin/sh\nprintf '#!/bin/sh\\nexit 0\\n' > \"$0\"\n",
      expected: /Git hooks 已变化/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const fixture = await makeGitGuardFixture({ hook: item.hook });
      writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');

      await assert.rejects(
        () => fixture.guard.commitVerifiedChanges(fixture.input),
        item.expected,
      );

      assert.notEqual(
        git(fixture.worktreePath, ['rev-parse', 'HEAD']),
        fixture.baseCommit,
      );
      assert.deepEqual(fixture.artifacts.listByExecutionRun(fixture.runId), []);
      assert.match(
        JSON.stringify(fixture.recorder.list(fixture.runId, 0, 100)),
        /security_blocked/,
      );
    });
  }
});

test('只在 agent 分支创建 commit 且最终 Artifact 来自真实 commit', async () => {
  const fixture = await makeGitGuardFixture({
    baseFiles: {
      'feature.ts': 'export const oldValue = 1;\nexport const removed = true;\n',
    },
  });
  writeFileSync(join(fixture.worktreePath, 'feature.ts'), 'export const value = 1;\n');
  writeFileSync(
    join(fixture.worktreePath, 'binary.bin'),
    Buffer.from([0, 1, 2, 3, 255, 0, 9]),
  );

  const result = await fixture.guard.commitVerifiedChanges(fixture.input);

  assert.equal(result.kind, 'committed');
  assert.match(result.commit ?? '', /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  assert.equal(git(fixture.sourceRoot, ['branch', '--show-current']), 'main');
  assert.equal(git(fixture.sourceRoot, ['rev-parse', 'HEAD']), fixture.baseCommit);
  assert.deepEqual(
    result.changedFiles.map((item) => item.path).sort(),
    ['binary.bin', 'feature.ts'],
  );

  const expectedDiff = execFileSync(
    'git',
    ['diff', '--binary', '--no-ext-diff', `${fixture.baseCommit}..${result.commit}`],
    { cwd: fixture.worktreePath, encoding: 'utf8' },
  );
  const artifacts = fixture.artifacts.listByExecutionRun(fixture.runId);
  assert.deepEqual(
    artifacts.map((item) => item.type).sort(),
    ['changed_files', 'git_commit', 'git_diff'],
  );
  const diffArtifact = artifacts.find((item) => item.type === 'git_diff');
  const filesArtifact = artifacts.find((item) => item.type === 'changed_files');
  const commitArtifact = artifacts.find((item) => item.type === 'git_commit');
  assert.ok(diffArtifact);
  assert.ok(filesArtifact);
  assert.ok(commitArtifact);
  assert.deepEqual(diffArtifact.metadata, {
    baseCommit: fixture.baseCommit,
    commit: result.commit,
    managedBranch: 'agent/p1/run-1',
    changedFileCount: 2,
    additions: 1,
    deletions: 2,
  });
  assert.equal(
    readFileSync(join(fixture.companyRoot, diffArtifact.path), 'utf8'),
    expectedDiff,
  );
  assert.match(expectedDiff, /GIT binary patch/);
  assert.deepEqual(
    JSON.parse(readFileSync(join(fixture.companyRoot, filesArtifact.path), 'utf8')),
    result.changedFiles,
  );
  assert.equal(
    JSON.parse(readFileSync(join(fixture.companyRoot, commitArtifact.path), 'utf8')).commit,
    result.commit,
  );
});

test('公开输入拒绝 hostile ID、非法验证参数和越界超时', async () => {
  const fixture = await makeGitGuardFixture();
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    '../run-1',
  ]) {
    await assert.rejects(
      () => fixture.guard.captureBaseline({
        ...fixture.input,
        runId: value as string,
      }),
      /runId 不合法/,
    );
  }
  for (const command of [
    { command: '', args: [], timeoutMs: 1_000 },
    { command: 'node', args: 'x', timeoutMs: 1_000 },
    { command: 'node', args: [], timeoutMs: 0 },
    { command: 'node', args: [], timeoutMs: 300_001 },
  ]) {
    await assert.rejects(
      () => fixture.guard.commitVerifiedChanges({
        ...fixture.input,
        verificationCommands: [command as never],
      }),
      /验证命令参数不合法/,
    );
  }
});
