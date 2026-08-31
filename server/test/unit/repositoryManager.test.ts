import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  ExecutionConflictError,
  ExecutionNotFoundError,
  ExecutionValidationError,
  RepositoryNotGitError,
} from '../../src/execution/domainErrors.js';
import { runGit } from '../../src/execution/gitCommand.js';
import { RepositoryManager } from '../../src/execution/repositoryManager.js';
import { getDB } from '../../src/store/db.js';
import {
  ExecutionRunRepo,
  RepositoryBindingRepo,
  type ExecutionRun,
  type RepositoryBinding,
} from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dbDir: string;
let dbPath: string;
let temporaryPaths: string[] = [];
let gitHome: string;
let gitGlobalConfig: string;
const originalHome = process.env.HOME;
const originalGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;

before(() => {
  gitHome = mkdtempSync(join(tmpdir(), 'agent-company-git-home-'));
  gitGlobalConfig = join(gitHome, 'global.gitconfig');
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
    title: '仓库执行测试',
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

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(path)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`等待测试路径超时: ${path}`);
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(): { root: string; head: string } {
  const root = makeTemp('agent-company-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  writeFileSync(join(root, 'README.md'), '# 测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: root });
  const head = git(root, ['rev-parse', 'HEAD']);
  return { root, head };
}

function makeManager(dataDir = makeTemp('agent-company-data-')): RepositoryManager {
  return new RepositoryManager({
    dataDir,
    bindings: new RepositoryBindingRepo(),
    runs: new ExecutionRunRepo(),
  });
}

function makeRun(
  binding: RepositoryBinding,
  managed: { managedBranch: string; worktreePath: string; baseCommit: string },
  over: Partial<ExecutionRun> = {},
): ExecutionRun {
  const now = Date.now();
  return {
    id: 'run-1',
    projectId: binding.projectId,
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: binding.id,
    idempotencyKey: 'p1:run-1',
    baseCommit: managed.baseCommit,
    managedBranch: managed.managedBranch,
    worktreePath: managed.worktreePath,
    status: 'completed',
    permissionSnapshot: {
      'workspace.read': 'allow',
    },
    reviewStatus: 'discarded',
    cleanupStatus: 'pending',
    cleanupBranchHead: null,
    cleanupOwner: null,
    cleanupLeaseUntil: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function persistRun(
  binding: RepositoryBinding,
  managed: { managedBranch: string; worktreePath: string; baseCommit: string },
  over: Partial<ExecutionRun> = {},
): ExecutionRun {
  return new ExecutionRunRepo().create(makeRun(binding, managed, over));
}

test('runGit 使用参数数组执行并在失败时保留 Git stderr', async () => {
  const plain = makeTemp('agent-company-plain-');
  await assert.rejects(
    () => runGit(['rev-parse', '--show-toplevel'], { cwd: plain }),
    /fatal: not a git repository/,
  );
});

test('runGit 中文错误保留退出码、stdout、stderr 和原始原因', async () => {
  const cwd = makeTemp('agent-company-git-error-');
  let caught: unknown;
  try {
    await runGit([
      '-c',
      "alias.task3=!printf '标准输出'; printf '标准错误' >&2; exit 7",
      'task3',
    ], { cwd });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof Error);
  assert.match(caught.message, /Git 命令执行失败.*标准错误/);
  assert.equal(Reflect.get(caught, 'code'), 7);
  assert.equal(Reflect.get(caught, 'signal'), null);
  assert.equal(Reflect.get(caught, 'stdout'), '标准输出');
  assert.equal(Reflect.get(caught, 'stderr'), '标准错误');
  assert.ok(caught.cause instanceof Error);
});

test('runGit 中文错误保留终止 signal', async () => {
  const cwd = makeTemp('agent-company-git-signal-');
  const bin = makeTemp('agent-company-git-bin-');
  const executable = join(bin, 'git');
  writeFileSync(
    executable,
    "#!/bin/sh\nprintf 'signal-out'\nprintf 'signal-err' >&2\nkill -TERM $$\n",
  );
  chmodSync(executable, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  let caught: unknown;
  try {
    await runGit(['status'], { cwd });
  } catch (error) {
    caught = error;
  } finally {
    process.env.PATH = originalPath;
  }

  assert.ok(caught instanceof Error);
  assert.equal(Reflect.get(caught, 'code'), null);
  assert.equal(Reflect.get(caught, 'signal'), 'SIGTERM');
  assert.equal(Reflect.get(caught, 'stdout'), 'signal-out');
  assert.equal(Reflect.get(caught, 'stderr'), 'signal-err');
  assert.ok(caught.cause instanceof Error);
});

test('拒绝非 Git 目录', async () => {
  const plain = makeTemp('agent-company-plain-');
  await assert.rejects(
    () => makeManager().inspectRepository(plain),
    (error: unknown) => {
      assert.ok(error instanceof ExecutionValidationError);
      assert.match(error.message, /不是 Git 仓库/);
      assert.ok(error.cause instanceof Error);
      return true;
    },
  );
});

for (const operation of [
  { name: 'merge', marker: '.git/MERGE_HEAD', directory: false },
  { name: 'rebase', marker: '.git/rebase-merge', directory: true },
  { name: 'cherry-pick', marker: '.git/CHERRY_PICK_HEAD', directory: false },
  { name: 'bisect', marker: '.git/BISECT_LOG', directory: false },
] as const) {
  test(`拒绝 ${operation.name} Git 中间状态`, async () => {
    const repo = initRepo();
    const marker = join(repo.root, operation.marker);
    if (operation.directory) {
      mkdirSync(marker, { recursive: true });
    } else {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, `${repo.head}\n`);
    }

    await assert.rejects(
      () => makeManager().inspectRepository(repo.root),
      new RegExp(`${operation.name} 中间状态`),
    );
  });
}

test('注册时规范化仓库根目录并持久化稳定身份', async () => {
  const repo = initRepo();
  const nested = join(repo.root, 'src');
  const alias = join(makeTemp('agent-company-alias-'), 'repository');
  mkdirSync(nested);
  symlinkSync(repo.root, alias);
  const manager = makeManager();

  const binding = await manager.bindProject('p1', nested);
  const second = await manager.bindProject('p1', alias);

  assert.equal(binding.repositoryRoot, realpathSync(repo.root));
  assert.match(binding.repositoryIdentity, /^[a-f0-9]{64}$/);
  assert.equal(second.id, binding.id);
  assert.equal(second.repositoryIdentity, binding.repositoryIdentity);
  assert.equal(new RepositoryBindingRepo().getByProject('p1')?.id, binding.id);
});

test('普通目录绑定失败返回明确 RepositoryNotGitError', async () => {
  const plainDirectory = makeTemp('agent-company-not-git-');

  await assert.rejects(
    () => makeManager().bindProject('p1', plainDirectory),
    (error: unknown) => {
      assert.ok(error instanceof RepositoryNotGitError);
      assert.equal(error.code, 'REPOSITORY_NOT_GIT');
      assert.match(error.message, /不是 Git 仓库/);
      return true;
    },
  );
});

test('bare Git 仓库不是 RepositoryNotGitError，不能迁移降级为旧目录', async () => {
  const bareRepository = makeTemp('agent-company-bare-git-');
  execFileSync('git', ['init', '--bare'], { cwd: bareRepository });

  await assert.rejects(
    () => makeManager().bindProject('p1', bareRepository),
    (error: unknown) => {
      assert.ok(error instanceof ExecutionValidationError);
      assert.equal(error instanceof RepositoryNotGitError, false);
      assert.match((error as Error).message, /不是 Git 工作树/);
      return true;
    },
  );
});

test('创建 worktree 时禁用真实 post-checkout hook', async () => {
  const repo = initRepo();
  const marker = join(repo.root, 'post-checkout-ran');
  const hook = join(repo.root, '.git', 'hooks', 'post-checkout');
  writeFileSync(
    hook,
    `#!/bin/sh\nprintf 'ran' > '${marker}'\nexit 1\n`,
  );
  chmodSync(hook, 0o755);
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);

  const managed = await manager.createWorktree(binding, 'run-1', repo.head);

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(existsSync(marker), false);
});

test('注册前拒绝 local clean filter 且不执行真实外部命令', async () => {
  const repo = initRepo();
  const marker = join(repo.root, 'filter-ran');
  const filter = join(repo.root, 'filter.sh');
  writeFileSync(join(repo.root, '.gitattributes'), '*.md filter=task3\n');
  execFileSync('git', ['add', '.gitattributes'], { cwd: repo.root });
  execFileSync('git', ['commit', '-m', '添加属性'], { cwd: repo.root });
  writeFileSync(
    filter,
    `#!/bin/sh\nprintf 'ran' > '${marker}'\ncat\n`,
  );
  chmodSync(filter, 0o755);
  execFileSync(
    'git',
    ['config', 'filter.task3.clean', filter],
    { cwd: repo.root },
  );
  writeFileSync(join(repo.root, 'README.md'), '# 已修改\n');

  await assert.rejects(
    () => makeManager().bindProject('p1', repo.root),
    /外部 Git filter.*第一期不支持/,
  );
  assert.equal(existsSync(marker), false);
});

test('注册时检查 global 作用域并拒绝 benign filter', async () => {
  const repo = initRepo();
  writeFileSync(
    gitGlobalConfig,
    '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n',
  );

  await assert.rejects(
    () => makeManager().bindProject('p1', repo.root),
    /外部 Git filter.*第一期不支持/,
  );
});

test('已有运行时禁止把项目 binding 改到不同仓库', async () => {
  const original = initRepo();
  const replacement = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', original.root);
  persistRun(
    binding,
    {
      baseCommit: original.head,
      managedBranch: 'agent/p1/run-1',
      worktreePath: join(manager.worktreeRoot, 'p1', 'run-1'),
    },
    { reviewStatus: 'pending', status: 'created' },
  );

  await assert.rejects(
    () => manager.bindProject('p1', replacement.root),
    (error: unknown) => {
      assert.ok(error instanceof ExecutionConflictError);
      assert.match(error.message, /已有运行.*不能更换仓库/);
      return true;
    },
  );
  assert.equal(
    new RepositoryBindingRepo().getByProject('p1')?.repositoryRoot,
    realpathSync(original.root),
  );
});

test('detached HEAD 仓库返回空分支但保留确定 commit', async () => {
  const repo = initRepo();
  execFileSync('git', ['checkout', '--detach', repo.head], { cwd: repo.root });

  const inspected = await makeManager().inspectRepository(repo.root);

  assert.equal(inspected.branch, null);
  assert.equal(inspected.head, repo.head);
  assert.equal(inspected.dirty, false);
  assert.equal(inspected.operationInProgress, null);
});

test('拒绝将运行数据目录中的仓库注册为源仓库', async () => {
  const dataDir = makeTemp('agent-company-data-');
  const repositoryRoot = join(dataDir, 'source');
  mkdirSync(repositoryRoot);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryRoot });

  await assert.rejects(
    () => makeManager(dataDir).bindProject('p1', repositoryRoot),
    /运行数据目录/,
  );
});

test('仓库检查拒绝 hostile 路径且绑定拒绝 hostile projectId', async () => {
  const manager = makeManager();
  for (const value of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'relative/path',
  ]) {
    await assert.rejects(
      () => manager.inspectRepository(value as string),
      /项目目录|绝对路径|不能为空|不合法/,
    );
  }

  const repo = initRepo();
  for (const projectId of [
    undefined,
    null,
    '',
    '   ',
    '.',
    '..',
    '../escape',
    'a/b',
    'a\\b',
    '__proto__',
    'constructor',
  ]) {
    await assert.rejects(
      () => manager.bindProject(projectId as string, repo.root),
      /projectId 不合法/,
    );
  }
});

test('脏工作目录只记录状态且不自动 stash、commit 或修改文件', async () => {
  const repo = initRepo();
  writeFileSync(join(repo.root, 'dirty.txt'), '未提交\n');
  const beforeStatus = git(repo.root, ['status', '--porcelain']);
  const beforeHead = git(repo.root, ['rev-parse', 'HEAD']);

  const inspected = await makeManager().inspectRepository(repo.root);

  assert.equal(inspected.dirty, true);
  assert.equal(git(repo.root, ['status', '--porcelain']), beforeStatus);
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), beforeHead);
  assert.equal(existsSync(join(repo.root, 'dirty.txt')), true);
});

test('从指定 commit 创建唯一 agent 分支和 worktree 且源工作区不变', async () => {
  const repo = initRepo();
  writeFileSync(join(repo.root, 'second.txt'), '第二次提交\n');
  execFileSync('git', ['add', 'second.txt'], { cwd: repo.root });
  execFileSync('git', ['commit', '-m', '第二次提交'], { cwd: repo.root });
  writeFileSync(join(repo.root, 'dirty.txt'), '未提交\n');
  const sourceStatus = git(repo.root, ['status', '--porcelain']);
  const sourceHead = git(repo.root, ['rev-parse', 'HEAD']);
  assert.notEqual(sourceHead, repo.head);
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);

  const managed = await manager.createWorktree(binding, 'run-1', repo.head);

  assert.equal(managed.managedBranch, 'agent/p1/run-1');
  assert.equal(managed.baseCommit, repo.head);
  assert.equal(
    realpathSync(managed.worktreePath).startsWith(
      `${realpathSync(manager.worktreeRoot)}/`,
    ),
    true,
  );
  assert.equal(git(managed.worktreePath, ['rev-parse', 'HEAD']), repo.head);
  assert.equal(git(repo.root, ['branch', '--show-current']), 'main');
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), sourceHead);
  assert.equal(git(repo.root, ['status', '--porcelain']), sourceStatus);
});

test('创建 worktree 拒绝伪造的仓库 binding', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');

  await assert.rejects(
    () => manager.createWorktree({
      ...binding,
      id: 'forged-binding',
    }, 'run-1', repo.head),
    /仓库绑定不存在|仓库绑定不匹配/,
  );

  assert.equal(existsSync(expectedPath), false);
  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
});

test('创建 worktree 拒绝持久化后已陈旧的仓库 binding', async () => {
  const original = initRepo();
  const replacement = initRepo();
  const manager = makeManager();
  const stale = await manager.bindProject('p1', original.root);
  const replacementInspection = await manager.inspectRepository(replacement.root);
  new RepositoryBindingRepo().upsert({
    id: stale.id,
    projectId: stale.projectId,
    repositoryRoot: replacementInspection.root,
    repositoryIdentity: replacementInspection.identity,
  });
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');

  await assert.rejects(
    () => manager.createWorktree(stale, 'run-1', original.head),
    /仓库绑定不匹配|仓库绑定已变化/,
  );

  assert.equal(existsSync(expectedPath), false);
  for (const repositoryRoot of [original.root, replacement.root]) {
    assert.throws(
      () => execFileSync(
        'git',
        ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
        { cwd: repositoryRoot },
      ),
    );
  }
});

test('拒绝不存在的基准 commit 和 hostile runId', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);

  await assert.rejects(
    () => manager.createWorktree(binding, 'run-1', '0'.repeat(40)),
    /基准 commit 不存在/,
  );
  for (const runId of [
    undefined,
    null,
    '',
    '   ',
    '.',
    '..',
    '../escape',
    'a/b',
    'a\\b',
    '__proto__',
    'constructor',
  ]) {
    await assert.rejects(
      () => manager.createWorktree(binding, runId as string, repo.head),
      /runId 不合法/,
    );
  }
});

test('cat-file 失败的底层 Git stderr 出现在外层错误 message', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-cat-file-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "cat-file" ]; then',
      '  printf "cat-file 底层失败详情\\n" >&2',
      '  exit 41',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await assert.rejects(
      () => manager.createWorktree(binding, 'run-1', repo.head),
      /基准 commit 不存在.*cat-file 底层失败详情/,
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test('同仓库并发创建通过锁串行化', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);

  const [first, second] = await Promise.all([
    manager.createWorktree(binding, 'run-1', repo.head),
    manager.createWorktree(binding, 'run-2', repo.head),
  ]);

  assert.notEqual(first.worktreePath, second.worktreePath);
  assert.notEqual(first.managedBranch, second.managedBranch);
  assert.equal(git(first.worktreePath, ['rev-parse', 'HEAD']), repo.head);
  assert.equal(git(second.worktreePath, ['rev-parse', 'HEAD']), repo.head);
});

test('并行汇合按出口编号顺序合并分支提交到新的集成 worktree', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const first = await manager.createWorktree(binding, 'branch-1', repo.head);
  const second = await manager.createWorktree(binding, 'branch-2', repo.head);
  writeFileSync(join(first.worktreePath, 'first.txt'), '分支一\n');
  execFileSync('git', ['add', 'first.txt'], { cwd: first.worktreePath });
  execFileSync('git', ['commit', '-m', '分支一提交'], { cwd: first.worktreePath });
  writeFileSync(join(second.worktreePath, 'second.txt'), '分支二\n');
  execFileSync('git', ['add', 'second.txt'], { cwd: second.worktreePath });
  execFileSync('git', ['commit', '-m', '分支二提交'], { cwd: second.worktreePath });

  const integrated = await manager.createIntegrationWorktree(
    binding,
    'join-1',
    repo.head,
    [
      { sourceHandle: 'parallel-2', managedBranch: second.managedBranch },
      { sourceHandle: 'parallel-1', managedBranch: first.managedBranch },
    ],
  );

  assert.equal(integrated.managedBranch, 'agent/p1/join-1');
  assert.equal(existsSync(join(integrated.worktreePath, 'first.txt')), true);
  assert.equal(existsSync(join(integrated.worktreePath, 'second.txt')), true);
  const firstParentLog = git(integrated.worktreePath, [
    'log',
    '--first-parent',
    '--format=%s',
    '--max-count=3',
  ]);
  assert.deepEqual(firstParentLog.split('\n'), [
    '合并并行分支 parallel-2',
    '合并并行分支 parallel-1',
    '初始化',
  ]);
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), repo.head);
});

  test('并行汇合冲突时抛出可恢复的冲突错误并保留集成 worktree 信息', async () => {
    const repo = initRepo();
    const manager = makeManager();
    const binding = await manager.bindProject('p1', repo.root);
    const branch1 = await manager.createWorktree(binding, 'run-conflict-a', repo.head);
    writeFileSync(join(branch1.worktreePath, 'same.txt'), '分支1内容\n');
    execFileSync('git', ['add', 'same.txt'], { cwd: branch1.worktreePath });
    execFileSync('git', ['commit', '-m', '分支1修改'], { cwd: branch1.worktreePath });

    const branch2 = await manager.createWorktree(binding, 'run-conflict-b', repo.head);
    writeFileSync(join(branch2.worktreePath, 'same.txt'), '分支2内容\n');
    execFileSync('git', ['add', 'same.txt'], { cwd: branch2.worktreePath });
    execFileSync('git', ['commit', '-m', '分支2修改'], { cwd: branch2.worktreePath });

    await assert.rejects(
      () => manager.createIntegrationWorktree(binding, 'join-conflict', repo.head, [
        { sourceHandle: 'parallel-1', managedBranch: branch1.managedBranch },
        { sourceHandle: 'parallel-2', managedBranch: branch2.managedBranch },
      ]),
      (error) => {
        assert.equal(error instanceof ExecutionConflictError, true);
        assert.equal((error as any).code, 'PARALLEL_MERGE_CONFLICT');
        assert.equal((error as any).sourceHandle, 'parallel-2');
        assert.equal((error as any).managedBranch, 'agent/p1/join-conflict');
        assert.equal(existsSync((error as any).worktreePath), true);
        return true;
      },
    );
  });

test('废弃精确运行只删除对应受管 worktree 和 agent 分支', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const first = await manager.createWorktree(binding, 'run-1', repo.head);
  const second = await manager.createWorktree(binding, 'run-2', repo.head);
  const run = persistRun(binding, first);

  await manager.discardWorktree(run.id);

  assert.equal(existsSync(first.worktreePath), false);
  assert.equal(existsSync(second.worktreePath), true);
  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
  assert.equal(
    git(repo.root, ['show-ref', '--verify', 'refs/heads/agent/p1/run-2'])
      .length > 0,
    true,
  );
  assert.equal(
    new ExecutionRunRepo().get(run.id)?.cleanupStatus,
    'completed',
  );
  assert.equal(git(repo.root, ['branch', '--show-current']), 'main');
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), repo.head);
});

test('废弃 API 只接收 runId 并从持久化读取运行', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);

  await manager.discardWorktree(run.id);

  assert.equal(existsSync(managed.worktreePath), false);
  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
});

test('废弃排队期间 reviewStatus 改变时锁内回读并拒绝删除', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const state = makeTemp('agent-company-discard-lock-state-');
  const lockHeld = join(state, 'lock-held');
  const release = join(state, 'release');
  const discardRead = join(state, 'discard-read');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-discard-lock-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      `if [ "$5" = "rev-parse" ] && [ "$6" = "--git-common-dir" ] && [ -f '${lockHeld}' ]; then`,
      `  touch '${discardRead}'`,
      'fi',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  touch '${lockHeld}'`,
      `  while [ ! -f '${release}' ]; do sleep 0.01; done`,
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  let blocker: Promise<unknown> | undefined;
  let discard: Promise<void> | undefined;

  try {
    blocker = manager.createWorktree(binding, 'run-2', repo.head);
    await waitForPath(lockHeld);
    discard = manager.discardWorktree(run.id);
    await waitForPath(discardRead);
    assert.equal(
      getDB().prepare(
        `UPDATE execution_runs
         SET review_status = 'pending'
         WHERE id = ?`,
      ).run(run.id).changes,
      1,
    );
    writeFileSync(release, '');
    await blocker;
    await assert.rejects(discard, /未标记为 discarded/);
  } finally {
    if (!existsSync(release)) writeFileSync(release, '');
    process.env.PATH = originalPath;
    await blocker?.catch(() => undefined);
    await discard?.catch(() => undefined);
  }

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(
    git(repo.root, ['show-ref', '--verify', 'refs/heads/agent/p1/run-1'])
      .length > 0,
    true,
  );
  assert.equal(new ExecutionRunRepo().get(run.id)?.cleanupStatus, 'pending');
});

test('脏 worktree 废弃失败时不强制删除目录或分支', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  writeFileSync(join(managed.worktreePath, 'dirty.txt'), '保留\n');

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /Git 命令执行失败/,
  );

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(existsSync(join(managed.worktreePath, 'dirty.txt')), true);
  assert.equal(
    git(repo.root, ['show-ref', '--verify', 'refs/heads/agent/p1/run-1'])
      .length > 0,
    true,
  );
  assert.equal(new ExecutionRunRepo().get(run.id)?.cleanupStatus, 'failed');
});

test('Git 清理和失败状态持久化都失败时保留两个错误', async () => {
  const repo = initRepo();
  const runs = new ExecutionRunRepo();
  const manager = new RepositoryManager({
    dataDir: makeTemp('agent-company-data-'),
    bindings: new RepositoryBindingRepo(),
    runs,
  });
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  writeFileSync(join(managed.worktreePath, 'dirty.txt'), '保留\n');
  const persistenceError = new Error('清理失败状态写入失败');
  runs.failCleanup = () => {
    throw persistenceError;
  };

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /清理失败且状态持久化失败/);
      assert.equal(error.errors.length, 2);
      assert.ok(error.errors[0] instanceof Error);
      assert.match(error.errors[0].message, /Git 命令执行失败/);
      assert.equal(error.errors[1], persistenceError);
      return true;
    },
  );

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    repo.head,
  );
});

test('废弃操作拒绝非受管路径、非精确 agent 分支和绑定错配', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const db = getDB();

  db.prepare(`UPDATE execution_runs SET worktree_path = ? WHERE id = ?`)
    .run(repo.root, run.id);
  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /不是受管 worktree/,
  );
  db.prepare(`UPDATE execution_runs SET worktree_path = ? WHERE id = ?`)
    .run(managed.worktreePath, run.id);
  db.prepare(`UPDATE execution_runs SET managed_branch = 'main' WHERE id = ?`)
    .run(run.id);
  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /不是受管分支/,
  );
  db.prepare(`UPDATE execution_runs SET managed_branch = ? WHERE id = ?`)
    .run('agent/p1/run-2', run.id);
  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /不是受管分支/,
  );
  new ProjectRepo().create({
    id: 'p2',
    title: '其他仓库执行测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  const other = new RepositoryBindingRepo().create({
    id: 'binding-p2',
    projectId: 'p2',
    repositoryRoot: binding.repositoryRoot,
    repositoryIdentity: binding.repositoryIdentity,
  });
  db.prepare(`UPDATE execution_runs SET repository_binding_id = ? WHERE id = ?`)
    .run(other.id, run.id);
  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /仓库绑定不存在或与运行不匹配/,
  );

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(
    git(repo.root, ['show-ref', '--verify', 'refs/heads/agent/p1/run-1'])
      .length > 0,
    true,
  );
});

test('废弃操作拒绝受管目录中的符号链接逃逸', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const projectRoot = join(manager.worktreeRoot, 'p1');
  mkdirSync(projectRoot, { recursive: true });
  const linkedPath = join(projectRoot, 'run-link');
  symlinkSync(repo.root, linkedPath);
  const run = persistRun(
    binding,
    {
      baseCommit: repo.head,
      managedBranch: 'agent/p1/run-link',
      worktreePath: linkedPath,
    },
    { id: 'run-link' },
  );

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /不是受管 worktree|符号链接/,
  );
  assert.equal(git(repo.root, ['branch', '--show-current']), 'main');
  assert.equal(existsSync(join(repo.root, 'README.md')), true);
});

test('创建操作拒绝符号链接形式的项目 worktree 目录', async () => {
  const repo = initRepo();
  const dataDir = makeTemp('agent-company-data-');
  const outside = makeTemp('agent-company-outside-');
  const manager = makeManager(dataDir);
  const binding = await manager.bindProject('p1', repo.root);
  mkdirSync(manager.worktreeRoot, { recursive: true });
  symlinkSync(outside, join(manager.worktreeRoot, 'p1'));

  await assert.rejects(
    () => manager.createWorktree(binding, 'run-1', repo.head),
    /符号链接|受管 worktree/,
  );
  assert.equal(existsSync(join(outside, 'run-1')), false);
});

test('废弃操作拒绝 hostile runId', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  persistRun(binding, managed);

  for (const runId of [
    undefined,
    null,
    '',
    '   ',
    '.',
    '..',
    '../escape',
    'a/b',
    'a\\b',
    '__proto__',
    'constructor',
  ]) {
    await assert.rejects(
      () => manager.discardWorktree(runId as string),
      /runId 不合法/,
    );
  }
  assert.equal(existsSync(managed.worktreePath), true);
});

test('废弃操作对不存在运行抛出 typed not-found', async () => {
  await assert.rejects(
    () => makeManager().discardWorktree('missing-run'),
    ExecutionNotFoundError,
  );
});

test('废弃操作拒绝持久化 reviewStatus 为 pending 的运行', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const persisted = persistRun(binding, managed, { reviewStatus: 'pending' });

  await assert.rejects(
    () => manager.discardWorktree(persisted.id),
    ExecutionConflictError,
  );
  assert.equal(existsSync(managed.worktreePath), true);
});

test('废弃操作拒绝仍处于活动状态的运行', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const persisted = persistRun(binding, managed, {
    reviewStatus: 'discarded',
    status: 'running',
  });

  await assert.rejects(
    () => manager.discardWorktree(persisted.id),
    ExecutionConflictError,
  );
  assert.equal(existsSync(managed.worktreePath), true);
});

test('worktree add 在真实 hook 失败后精确补偿本次目录和分支', async () => {
  const repo = initRepo();
  const marker = join(repo.root, 'failing-hook-ran');
  const hook = join(repo.root, '.git', 'hooks', 'post-checkout');
  writeFileSync(
    hook,
    `#!/bin/sh\nprintf 'ran' > '${marker}'\nexit 1\n`,
  );
  chmodSync(hook, 0o755);
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-hook-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$1" = "-c" ] && [ "$2" = "core.hooksPath=/dev/null" ]; then',
      '  shift 4',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await assert.rejects(
      () => manager.createWorktree(binding, 'run-1', repo.head),
      /Git 命令执行失败/,
    );
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(expectedPath), false);
  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
});

test('worktree add 失败后绝不删除未登记的普通目录', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-ordinary-dir-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      '  mkdir -p "$9"',
      '  printf "用户文件\\n" > "$9/keep.txt"',
      '  printf "注入的 worktree add 失败\\n" >&2',
      '  exit 31',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  let caught: unknown;
  try {
    await manager.createWorktree(binding, 'run-1', repo.head);
  } catch (error) {
    caught = error;
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(join(expectedPath, 'keep.txt')), true);
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /补偿未完成/);
});

test('worktree add 失败后不删除分支不匹配的登记 worktree', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-foreign-worktree-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  '${actualGit}' -c core.hooksPath=/dev/null -c core.fsmonitor=false \\`,
      '    worktree add -b agent/p1/foreign "$9" "${10}"',
      '  printf "注入的 worktree add 失败\\n" >&2',
      '  exit 32',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  let caught: unknown;
  try {
    await manager.createWorktree(binding, 'run-1', repo.head);
  } catch (error) {
    caught = error;
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(expectedPath), true);
  assert.equal(git(expectedPath, ['branch', '--show-current']), 'agent/p1/foreign');
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /补偿未完成/);
});

test('worktree add 失败后清理 path、branch、HEAD 精确登记的残留', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-exact-worktree-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  '${actualGit}' "$@"`,
      '  code=$?',
      '  if [ "$code" -eq 0 ]; then',
      '    printf "注入的登记后失败\\n" >&2',
      '    exit 33',
      '  fi',
      '  exit "$code"',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await assert.rejects(
      () => manager.createWorktree(binding, 'run-1', repo.head),
      /注入的登记后失败/,
    );
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(expectedPath), false);
  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
});

test('补偿 Git 失败的 stderr 出现在创建失败外层错误 message', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const expectedPath = join(manager.worktreeRoot, 'p1', 'run-1');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-git-compensation-error-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  '${actualGit}' "$@"`,
      '  code=$?',
      '  if [ "$code" -eq 0 ]; then',
      '    printf "创建阶段底层失败详情\\n" >&2',
      '    exit 42',
      '  fi',
      '  exit "$code"',
      'fi',
      'if [ "$5" = "worktree" ] && [ "$6" = "remove" ]; then',
      '  printf "补偿阶段底层失败详情\\n" >&2',
      '  exit 43',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await assert.rejects(
      () => manager.createWorktree(binding, 'run-1', repo.head),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /创建受管 worktree 失败/);
        assert.match(error.message, /创建阶段底层失败详情/);
        assert.match(error.message, /补偿阶段底层失败详情/);
        return true;
      },
    );
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(expectedPath), true);
});

test('废弃可恢复目录已删除但受管分支仍存在的状态', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const runs = new ExecutionRunRepo();
  const owner = randomUUID();
  assert.equal(runs.claimCleanup(run.id, owner, Date.now()), true);
  assert.equal(runs.setCleanupBranchHead(run.id, owner, repo.head), true);
  assert.equal(runs.failCleanup(run.id, owner), true);
  rmSync(managed.worktreePath, { recursive: true, force: true });

  await manager.discardWorktree(run.id);

  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
  assert.equal(runs.get(run.id)?.cleanupStatus, 'completed');
  assert.equal(runs.get(run.id)?.cleanupBranchHead, repo.head);
});

test('废弃可从租约已过期的 running 状态恢复部分清理', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const runs = new ExecutionRunRepo();
  const owner = randomUUID();
  assert.equal(runs.claimCleanup(run.id, owner, Date.now(), 600_000), true);
  assert.equal(runs.setCleanupBranchHead(run.id, owner, repo.head), true);
  getDB().prepare(
    `UPDATE execution_runs SET cleanup_lease_until = ? WHERE id = ?`,
  ).run(Date.now() - 1, run.id);
  rmSync(managed.worktreePath, { recursive: true, force: true });

  await manager.discardWorktree(run.id);

  assert.throws(
    () => execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/heads/agent/p1/run-1'],
      { cwd: repo.root },
    ),
  );
  assert.equal(runs.get(run.id)?.cleanupStatus, 'completed');
  assert.equal(runs.get(run.id)?.cleanupBranchHead, repo.head);
});

test('新 Manager 不接管未过期 cleanup，租约过期后恢复', async () => {
  const repo = initRepo();
  const dataDir = makeTemp('agent-company-cleanup-lease-');
  const firstManager = makeManager(dataDir);
  const secondManager = makeManager(dataDir);
  const binding = await firstManager.bindProject('p1', repo.root);
  const managed = await firstManager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const runs = new ExecutionRunRepo();
  const previousOwner = randomUUID();
  assert.equal(
    runs.claimCleanup(run.id, previousOwner, Date.now(), 600_000),
    true,
  );
  assert.equal(
    runs.setCleanupBranchHead(run.id, previousOwner, repo.head),
    true,
  );

  await assert.rejects(
    () => secondManager.discardWorktree(run.id),
    /清理状态已被其他操作占用/,
  );
  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    repo.head,
  );

  getDB().prepare(
    `UPDATE execution_runs SET cleanup_lease_until = ? WHERE id = ?`,
  ).run(Date.now() - 1, run.id);

  await secondManager.discardWorktree(run.id);

  assert.equal(existsSync(managed.worktreePath), false);
  assert.equal(runs.get(run.id)?.cleanupStatus, 'completed');
  assert.equal(runs.get(run.id)?.cleanupOwner, null);
  assert.equal(runs.get(run.id)?.cleanupLeaseUntil, null);
});

test('RepositoryManager 拒绝越界或 hostile cleanup lease', () => {
  for (const cleanupLeaseMs of [
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    1.5,
    59_999,
    600_001,
  ]) {
    assert.throws(
      () => new RepositoryManager({
        dataDir: makeTemp('agent-company-invalid-lease-'),
        cleanupLeaseMs,
      } as never),
      /清理租约无效/,
    );
  }
  for (const gitTimeoutMs of [
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    1.5,
    300_001,
  ]) {
    assert.throws(
      () => new RepositoryManager({
        dataDir: makeTemp('agent-company-invalid-git-timeout-'),
        gitTimeoutMs,
      } as never),
      /Git 超时无效/,
    );
  }
  assert.throws(
    () => new RepositoryManager({
      dataDir: makeTemp('agent-company-invalid-lease-ratio-'),
      gitTimeoutMs: 40_000,
      cleanupLeaseMs: 79_999,
    }),
    /清理租约.*Git 超时/,
  );
  assert.doesNotThrow(
    () => new RepositoryManager({
      dataDir: makeTemp('agent-company-max-timeouts-'),
      gitTimeoutMs: 300_000,
      cleanupLeaseMs: 600_000,
    }),
  );
});

test('废弃拒绝删除无登记且无持久化 HEAD 的同名分支', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  execFileSync(
    'git',
    ['worktree', 'remove', managed.worktreePath],
    { cwd: repo.root },
  );

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /缺少完整 worktree 登记或持久化 HEAD 证明/,
  );

  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    repo.head,
  );
  assert.deepEqual(
    {
      status: new ExecutionRunRepo().get(run.id)?.cleanupStatus,
      head: new ExecutionRunRepo().get(run.id)?.cleanupBranchHead,
    },
    {
      status: 'failed',
      head: null,
    },
  );
});

test('废弃拒绝删除 HEAD 不同的同名重建分支', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const runs = new ExecutionRunRepo();
  const owner = randomUUID();
  assert.equal(runs.claimCleanup(run.id, owner, Date.now()), true);
  assert.equal(runs.setCleanupBranchHead(run.id, owner, repo.head), true);
  assert.equal(runs.failCleanup(run.id, owner), true);
  execFileSync(
    'git',
    ['worktree', 'remove', managed.worktreePath],
    { cwd: repo.root },
  );
  execFileSync(
    'git',
    ['update-ref', '-d', `refs/heads/${managed.managedBranch}`, repo.head],
    { cwd: repo.root },
  );
  writeFileSync(join(repo.root, 'second.txt'), '第二个提交\n');
  execFileSync('git', ['add', 'second.txt'], { cwd: repo.root });
  execFileSync('git', ['commit', '-m', '第二个提交'], { cwd: repo.root });
  const replacementHead = git(repo.root, ['rev-parse', 'HEAD']);
  execFileSync(
    'git',
    ['branch', managed.managedBranch, replacementHead],
    { cwd: repo.root },
  );

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /分支 HEAD 与清理登记不一致/,
  );

  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    replacementHead,
  );
  assert.equal(runs.get(run.id)?.cleanupStatus, 'failed');
});

test('删除命令前分支 ref 移动时原子删除失败并保留新 ref', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  writeFileSync(join(repo.root, 'replacement.txt'), '替代提交\n');
  execFileSync('git', ['add', 'replacement.txt'], { cwd: repo.root });
  execFileSync('git', ['commit', '-m', '替代提交'], { cwd: repo.root });
  const replacementHead = git(repo.root, ['rev-parse', 'HEAD']);
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-update-ref-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "update-ref" ] && [ "$6" = "-d" ]; then',
      `  '${actualGit}' update-ref "$7" '${replacementHead}'`,
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await assert.rejects(
      () => manager.discardWorktree(run.id),
      /Git 命令执行失败/,
    );
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    replacementHead,
  );
  assert.equal(new ExecutionRunRepo().get(run.id)?.cleanupStatus, 'failed');
});

test('废弃在目录和受管分支均不存在时幂等成功', async () => {
  const repo = initRepo();
  const manager = makeManager();
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const runs = new ExecutionRunRepo();
  const owner = randomUUID();
  assert.equal(runs.claimCleanup(run.id, owner, Date.now(), 600_000), true);
  assert.equal(runs.setCleanupBranchHead(run.id, owner, repo.head), true);
  getDB().prepare(
    `UPDATE execution_runs SET cleanup_lease_until = ? WHERE id = ?`,
  ).run(Date.now() - 1, run.id);
  execFileSync(
    'git',
    ['worktree', 'remove', managed.worktreePath],
    { cwd: repo.root },
  );
  execFileSync(
    'git',
    ['update-ref', '-d', `refs/heads/${managed.managedBranch}`, repo.head],
    { cwd: repo.root },
  );

  await manager.discardWorktree(run.id);

  assert.equal(existsSync(managed.worktreePath), false);
  assert.equal(runs.get(run.id)?.cleanupStatus, 'completed');
});

test('两个 Manager 对同一 canonical git common dir 串行创建', async () => {
  const repo = initRepo();
  const sourceParent = makeTemp('agent-company-secondary-source-');
  const secondaryRoot = join(sourceParent, 'repository');
  execFileSync(
    'git',
    ['worktree', 'add', '-b', 'source-secondary', secondaryRoot, repo.head],
    { cwd: repo.root },
  );
  new ProjectRepo().create({
    id: 'p2',
    title: '第二仓库执行测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  const dataDir = makeTemp('agent-company-shared-data-');
  const firstManager = makeManager(dataDir);
  const secondManager = makeManager(dataDir);
  const firstBinding = await firstManager.bindProject('p1', repo.root);
  const secondBinding = await secondManager.bindProject('p2', secondaryRoot);
  assert.equal(
    realpathSync(git(repo.root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])),
    realpathSync(git(secondaryRoot, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])),
  );

  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const state = makeTemp('agent-company-git-lock-state-');
  const lock = join(state, 'active');
  const overlap = join(state, 'overlap');
  const bin = makeTemp('agent-company-git-lock-wrapper-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  if mkdir '${lock}' 2>/dev/null; then`,
      '    sleep 0.3',
      `    '${actualGit}' "$@"`,
      '    code=$?',
      `    rmdir '${lock}'`,
      '    exit "$code"',
      '  fi',
      `  touch '${overlap}'`,
      `  while [ -d '${lock}' ]; do sleep 0.05; done`,
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;

  try {
    await Promise.all([
      firstManager.createWorktree(firstBinding, 'run-1', repo.head),
      secondManager.createWorktree(secondBinding, 'run-2', repo.head),
    ]);
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(existsSync(overlap), false);
});

test('创建等待 Git 时并发改绑按 project 串行并因已有运行拒绝', async () => {
  const original = initRepo();
  const replacement = initRepo();
  const dataDir = makeTemp('agent-company-project-lock-data-');
  const firstManager = makeManager(dataDir);
  const secondManager = makeManager(dataDir);
  const binding = await firstManager.bindProject('p1', original.root);
  persistRun(
    binding,
    {
      baseCommit: original.head,
      managedBranch: 'agent/p1/existing-run',
      worktreePath: join(firstManager.worktreeRoot, 'p1', 'existing-run'),
    },
    {
      id: 'existing-run',
      idempotencyKey: 'p1:existing-run',
      reviewStatus: 'pending',
      status: 'created',
    },
  );
  const state = makeTemp('agent-company-project-lock-state-');
  const createWaiting = join(state, 'create-waiting');
  const release = join(state, 'release');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-project-lock-bin-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "add" ]; then',
      `  touch '${createWaiting}'`,
      `  while [ ! -f '${release}' ]; do sleep 0.01; done`,
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  let create: Promise<unknown> | undefined;
  let rebind: Promise<RepositoryBinding> | undefined;
  let earlyResult: 'pending' | 'resolved' | 'rejected' = 'pending';

  try {
    create = firstManager.createWorktree(binding, 'run-2', original.head);
    await waitForPath(createWaiting);
    rebind = secondManager.bindProject('p1', replacement.root);
    earlyResult = await Promise.race([
      rebind.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      new Promise<'pending'>((resolvePromise) => {
        setTimeout(() => resolvePromise('pending'), 200);
      }),
    ]);
    writeFileSync(release, '');
    await create;
    await assert.rejects(rebind, /已有运行.*不能更换仓库/);
  } finally {
    if (!existsSync(release)) writeFileSync(release, '');
    process.env.PATH = originalPath;
    await create?.catch(() => undefined);
    await rebind?.catch(() => undefined);
  }

  assert.equal(earlyResult, 'pending');
  assert.equal(
    new RepositoryBindingRepo().getByProject('p1')?.repositoryRoot,
    realpathSync(original.root),
  );
});

test('改绑持有 project lock 时创建回读 binding 版本并拒绝陈旧输入', async () => {
  const original = initRepo();
  const replacement = initRepo();
  const dataDir = makeTemp('agent-company-binding-version-data-');
  const firstManager = makeManager(dataDir);
  const secondManager = makeManager(dataDir);
  const staleBinding = await firstManager.bindProject('p1', original.root);
  const state = makeTemp('agent-company-binding-version-state-');
  const bindWaiting = join(state, 'bind-waiting');
  const bindGate = join(state, 'bind-gate');
  const release = join(state, 'release');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-binding-version-bin-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "rev-parse" ] && [ "$6" = "--is-inside-work-tree" ]; then',
      `  if mkdir '${bindGate}' 2>/dev/null; then`,
      `    touch '${bindWaiting}'`,
      `    while [ ! -f '${release}' ]; do sleep 0.01; done`,
      `    rmdir '${bindGate}'`,
      '  fi',
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  let rebind: Promise<RepositoryBinding> | undefined;
  let create: Promise<unknown> | undefined;
  let earlyResult: 'pending' | 'resolved' | 'rejected' = 'pending';

  try {
    rebind = secondManager.bindProject('p1', replacement.root);
    await waitForPath(bindWaiting);
    create = firstManager.createWorktree(staleBinding, 'run-1', original.head);
    earlyResult = await Promise.race([
      create.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      new Promise<'pending'>((resolvePromise) => {
        setTimeout(() => resolvePromise('pending'), 200);
      }),
    ]);
    writeFileSync(release, '');
    await rebind;
    await assert.rejects(create, /仓库绑定不匹配|仓库绑定已变化/);
  } finally {
    if (!existsSync(release)) writeFileSync(release, '');
    process.env.PATH = originalPath;
    await rebind?.catch(() => undefined);
    await create?.catch(() => undefined);
  }

  assert.equal(earlyResult, 'pending');
  assert.equal(
    new RepositoryBindingRepo().getByProject('p1')?.repositoryRoot,
    realpathSync(replacement.root),
  );
});

test('cleanup lease 被其他 owner 接管后旧 owner 不执行 worktree remove', async () => {
  const repo = initRepo();
  const runs = new ExecutionRunRepo();
  const manager = new RepositoryManager({
    dataDir: makeTemp('agent-company-cleanup-takeover-data-'),
    bindings: new RepositoryBindingRepo(),
    runs,
  });
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const otherOwner = randomUUID();
  const setCleanupBranchHead = runs.setCleanupBranchHead.bind(runs);
  runs.setCleanupBranchHead = (runId, owner, branchHead) => {
    const stored = setCleanupBranchHead(runId, owner, branchHead);
    assert.equal(stored, true);
    getDB().prepare(
      `UPDATE execution_runs SET cleanup_lease_until = ? WHERE id = ?`,
    ).run(Date.now() - 1, runId);
    assert.equal(
      new ExecutionRunRepo().claimCleanup(
        runId,
        otherOwner,
        Date.now(),
        120_000,
      ),
      true,
    );
    return true;
  };

  await assert.rejects(
    () => manager.discardWorktree(run.id),
    /清理租约续期失败/,
  );

  assert.equal(existsSync(managed.worktreePath), true);
  assert.equal(
    git(repo.root, ['rev-parse', `refs/heads/${managed.managedBranch}`]),
    repo.head,
  );
  assert.equal(new ExecutionRunRepo().get(run.id)?.cleanupOwner, otherOwner);
});

test('长 worktree remove 后再次续租再删除分支 ref', async () => {
  const repo = initRepo();
  const runs = new ExecutionRunRepo();
  const manager = new RepositoryManager({
    dataDir: makeTemp('agent-company-cleanup-renew-data-'),
    bindings: new RepositoryBindingRepo(),
    runs,
    gitTimeoutMs: 1_000,
    cleanupLeaseMs: 2_000,
  });
  const binding = await manager.bindProject('p1', repo.root);
  const managed = await manager.createWorktree(binding, 'run-1', repo.head);
  const run = persistRun(binding, managed);
  const state = makeTemp('agent-company-cleanup-renew-state-');
  const removeStarted = join(state, 'remove-started');
  const updateRefStarted = join(state, 'update-ref-started');
  const release = join(state, 'release');
  const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = makeTemp('agent-company-cleanup-renew-bin-');
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'if [ "$5" = "worktree" ] && [ "$6" = "remove" ]; then',
      `  touch '${removeStarted}'`,
      '  sleep 0.15',
      'fi',
      'if [ "$5" = "update-ref" ] && [ "$6" = "-d" ]; then',
      `  touch '${updateRefStarted}'`,
      `  while [ ! -f '${release}' ]; do sleep 0.01; done`,
      'fi',
      `exec '${actualGit}' "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  let discard: Promise<void> | undefined;
  let removeLeaseUntil: number | null | undefined;
  let updateRefLeaseUntil: number | null | undefined;

  try {
    discard = manager.discardWorktree(run.id);
    await waitForPath(removeStarted);
    removeLeaseUntil = runs.get(run.id)?.cleanupLeaseUntil;
    await waitForPath(updateRefStarted);
    updateRefLeaseUntil = runs.get(run.id)?.cleanupLeaseUntil;
    writeFileSync(release, '');
    await discard;
  } finally {
    if (!existsSync(release)) writeFileSync(release, '');
    process.env.PATH = originalPath;
    await discard?.catch(() => undefined);
  }

  assert.equal(typeof removeLeaseUntil, 'number');
  assert.equal(typeof updateRefLeaseUntil, 'number');
  assert.ok(updateRefLeaseUntil! > removeLeaseUntil!);
  assert.equal(runs.get(run.id)?.cleanupStatus, 'completed');
});
