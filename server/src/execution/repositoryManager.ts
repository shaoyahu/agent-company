import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  isPathWithin,
  validateProjectDir,
} from '../api/projectDirectory.js';
import {
  DEFAULT_CLEANUP_LEASE_MS,
  ExecutionRunRepo,
  MAX_CLEANUP_LEASE_MS,
  RepositoryBindingRepo,
  type ExecutionRun,
  type RepositoryBinding,
} from '../store/execution.js';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  GitCommandError,
  MAX_GIT_TIMEOUT_MS,
  runGit,
} from './gitCommand.js';
import {
  ExecutionConflictError,
  ExecutionNotFoundError,
  ParallelMergeConflictError,
  ExecutionSecurityError,
  ExecutionValidationError,
  RepositoryNotGitError,
} from './domainErrors.js';

const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const ACTIVE_RUN_STATUSES = new Set([
  'created',
  'preparing',
  'running',
  'awaiting_approval',
  'verifying',
  'committing',
]);
const repositoryLocks = new Map<string, Promise<void>>();
const projectBindingLocks = new Map<string, Promise<void>>();

export interface RepositoryInspection {
  root: string;
  commonDir: string;
  identity: string;
  head: string;
  branch: string | null;
  dirty: boolean;
  operationInProgress:
    | 'merge'
    | 'rebase'
    | 'cherry-pick'
    | 'bisect'
    | null;
}

export interface ManagedWorktree {
  baseCommit: string;
  managedBranch: string;
  worktreePath: string;
  sourceBranch: string | null;
  sourceDirty: boolean;
}

export interface ParallelBranchMergeSource {
  sourceHandle: string;
  managedBranch: string;
}

interface RegisteredWorktree {
  path: string;
  head: string | null;
  branch: string | null;
}

export interface RepositoryManagerOptions {
  dataDir: string;
  bindings?: RepositoryBindingRepo;
  runs?: ExecutionRunRepo;
  cleanupLeaseMs?: number;
  gitTimeoutMs?: number;
}

function assertManagedId(name: 'projectId' | 'runId', value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new ExecutionValidationError(`${name} 不合法`);
  }
  return value;
}

function resolveGitPath(cwd: string, value: string): string {
  return realpathSync(resolve(cwd, value));
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function gitErrorCode(cause: unknown): unknown {
  if (typeof cause !== 'object' || cause === null) return undefined;
  return Reflect.get(cause, 'code')
    ?? Reflect.get(Reflect.get(cause, 'cause') ?? {}, 'code');
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isNotGitRepositoryFailure(cause: unknown): boolean {
  return cause instanceof GitCommandError
    && (cause.code === 128 || cause.code === '128')
    && /not a git repository/i.test(cause.stderr);
}

function parallelExitNumber(sourceHandle: unknown): number {
  if (typeof sourceHandle !== 'string') {
    throw new ExecutionValidationError('并行分支出口不合法');
  }
  const matched = /^parallel-([1-9]\d*)$/.exec(sourceHandle);
  if (!matched) {
    throw new ExecutionValidationError('并行分支出口不合法');
  }
  const exitNumber = Number(matched[1]);
  if (!Number.isSafeInteger(exitNumber)) {
    throw new ExecutionValidationError('并行分支出口不合法');
  }
  return exitNumber;
}

export class RepositoryManager {
  readonly worktreeRoot: string;

  private readonly dataDir: string;
  private readonly bindings: RepositoryBindingRepo;
  private readonly runs: ExecutionRunRepo;
  private readonly cleanupOwner: string;
  private readonly cleanupLeaseMs: number;
  private readonly gitTimeoutMs: number;

  constructor(options: RepositoryManagerOptions) {
    const validated = validateProjectDir(options?.dataDir);
    if ('error' in validated) {
      throw new Error(`运行数据目录不合法: ${validated.error}`);
    }
    this.dataDir = validated.dir;
    this.worktreeRoot = join(this.dataDir, 'worktrees');
    this.bindings = options.bindings ?? new RepositoryBindingRepo();
    this.runs = options.runs ?? new ExecutionRunRepo();
    const gitTimeoutMs = options.gitTimeoutMs === undefined
      ? DEFAULT_GIT_TIMEOUT_MS
      : options.gitTimeoutMs;
    if (
      typeof gitTimeoutMs !== 'number'
      || !Number.isSafeInteger(gitTimeoutMs)
      || gitTimeoutMs <= 0
      || gitTimeoutMs > MAX_GIT_TIMEOUT_MS
    ) {
      throw new Error('Git 超时无效');
    }
    const cleanupLeaseMs = options.cleanupLeaseMs === undefined
      ? DEFAULT_CLEANUP_LEASE_MS
      : options.cleanupLeaseMs;
    if (
      typeof cleanupLeaseMs !== 'number'
      || !Number.isSafeInteger(cleanupLeaseMs)
      || cleanupLeaseMs <= 0
      || cleanupLeaseMs > MAX_CLEANUP_LEASE_MS
    ) {
      throw new Error('清理租约无效');
    }
    if (cleanupLeaseMs < 2 * gitTimeoutMs) {
      throw new Error('清理租约无效: 不得小于 Git 超时的 2 倍');
    }
    this.cleanupOwner = randomUUID();
    this.cleanupLeaseMs = cleanupLeaseMs;
    this.gitTimeoutMs = gitTimeoutMs;
  }

  async inspectRepository(path: string): Promise<RepositoryInspection> {
    const validated = validateProjectDir(path);
    if ('error' in validated) {
      throw new ExecutionValidationError(validated.error);
    }

    let insideOutput: string;
    try {
      insideOutput = await this.runGit(
        ['rev-parse', '--is-inside-work-tree'],
        validated.dir,
      ).then((result) => result.stdout.trim());
    } catch (cause) {
      if (isNotGitRepositoryFailure(cause)) {
        throw new RepositoryNotGitError(
          `不是 Git 仓库: ${errorMessage(cause)}`,
          { cause },
        );
      }
      throw new ExecutionValidationError(
        `Git 仓库检查失败: ${errorMessage(cause)}`,
        { cause },
      );
    }
    if (insideOutput !== 'true') {
      throw new ExecutionValidationError('目录不是 Git 工作树');
    }

    let rootOutput: string;
    let commonDirOutput: string;
    try {
      [rootOutput, commonDirOutput] = await Promise.all([
        this.runGit(['rev-parse', '--show-toplevel'], validated.dir)
          .then((result) => result.stdout.trim()),
        this.runGit(['rev-parse', '--git-common-dir'], validated.dir)
          .then((result) => result.stdout.trim()),
      ]);
    } catch (cause) {
      throw new ExecutionValidationError(
        `Git 仓库路径读取失败: ${errorMessage(cause)}`,
        { cause },
      );
    }

    const root = realpathSync(rootOutput);
    if (isPathWithin(root, this.dataDir)) {
      throw new ExecutionSecurityError(
        '源仓库不能位于 Agent Company 运行数据目录',
      );
    }
    const commonDir = resolveGitPath(validated.dir, commonDirOutput);
    let head: string;
    try {
      head = await this.runGit(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        root,
      ).then((result) => result.stdout.trim());
    } catch (cause) {
      throw new ExecutionValidationError(
        `Git 仓库 HEAD 不可用: ${errorMessage(cause)}`,
        { cause },
      );
    }
    const identity = createHash('sha256')
      .update(root)
      .update('\0')
      .update(commonDir)
      .digest('hex');
    const operationInProgress = await this.detectOperation(root);
    if (operationInProgress) {
      throw new ExecutionValidationError(
        `仓库处于 ${operationInProgress} 中间状态`,
      );
    }
    await this.assertNoExternalFilters(root);

    const [branch, status] = await Promise.all([
      this.currentBranch(root),
      this.runGit(
        ['status', '--porcelain=v1', '--untracked-files=normal'],
        root,
      ).then((result) => result.stdout),
    ]);
    return {
      root,
      commonDir,
      identity,
      head,
      branch,
      dirty: status.length > 0,
      operationInProgress: null,
    };
  }

  async bindProject(projectId: string, path: string): Promise<RepositoryBinding> {
    const safeProjectId = assertManagedId('projectId', projectId);
    return this.withProjectBindingLock(safeProjectId, async () => {
      const inspected = await this.inspectRepository(path);
      const existing = this.bindings.getByProject(safeProjectId);
      if (
        existing
        && (
          existing.repositoryRoot !== inspected.root
          || existing.repositoryIdentity !== inspected.identity
        )
        && this.runs.countByBinding(existing.id) > 0
      ) {
        throw new ExecutionConflictError('项目已有运行，不能更换仓库绑定');
      }
      return this.bindings.upsert({
        id: existing?.id ?? randomUUID(),
        projectId: safeProjectId,
        repositoryRoot: inspected.root,
        repositoryIdentity: inspected.identity,
      });
    });
  }

  async createWorktree(
    binding: RepositoryBinding,
    runId: string,
    baseCommit: string,
  ): Promise<ManagedWorktree> {
    const safeRunId = assertManagedId('runId', runId);
    if (typeof baseCommit !== 'string' || !COMMIT_SHA_RE.test(baseCommit)) {
      throw new Error('基准 commit 不合法');
    }
    const projectId = assertManagedId(
      'projectId',
      typeof binding === 'object' && binding !== null
        ? binding.projectId
        : undefined,
    );
    return this.withProjectBindingLock(projectId, async () => {
      const persistedBinding = this.requireMatchingBinding(binding);
      const commonDir = await this.canonicalGitCommonDir(
        persistedBinding.repositoryRoot,
      );
      return this.withRepositoryLock(commonDir, async () => {
        const lockedBinding = this.requireMatchingBinding(binding);
        const inspected = await this.inspectRepository(
          lockedBinding.repositoryRoot,
        );
        if (
          inspected.root !== lockedBinding.repositoryRoot
          || inspected.identity !== lockedBinding.repositoryIdentity
          || inspected.commonDir !== commonDir
        ) {
          throw new Error('仓库绑定已变化');
        }
        try {
          await this.runGit(
            ['cat-file', '-e', `${baseCommit}^{commit}`],
            inspected.root,
          );
        } catch (cause) {
          throw new Error(`基准 commit 不存在: ${errorMessage(cause)}`, {
            cause,
          });
        }

        const projectRoot = this.ensureManagedProjectRoot(projectId);
        const worktreePath = join(projectRoot, safeRunId);
        if (pathExists(worktreePath)) {
          throw new Error('受管 worktree 已存在');
        }
        const managedBranch = `agent/${projectId}/${safeRunId}`;
        if (await this.branchExists(inspected.root, managedBranch)) {
          throw new Error('受管分支已存在');
        }

        try {
          await this.runGit(
            [
              'worktree',
              'add',
              '-b',
              managedBranch,
              worktreePath,
              baseCommit,
            ],
            inspected.root,
          );
        } catch (cause) {
          try {
            await this.compensateFailedWorktree(
              inspected.root,
              projectRoot,
              worktreePath,
              managedBranch,
              baseCommit,
            );
          } catch (compensationCause) {
            throw new Error(
              `创建受管 worktree 失败: ${errorMessage(cause)}；`
                + `精确补偿未完成: ${errorMessage(compensationCause)}`,
              {
                cause: new AggregateError([cause, compensationCause]),
              },
            );
          }
          throw cause;
        }
        const canonicalWorktree = realpathSync(worktreePath);
        if (!isPathWithin(canonicalWorktree, projectRoot)) {
          throw new Error('创建的路径不是受管 worktree');
        }
        return {
          baseCommit,
          managedBranch,
          worktreePath: canonicalWorktree,
          sourceBranch: inspected.branch,
          sourceDirty: inspected.dirty,
        };
      });
    });
  }

  async createIntegrationWorktree(
    binding: RepositoryBinding,
    runId: string,
    baseCommit: string,
    branches: ParallelBranchMergeSource[],
  ): Promise<ManagedWorktree> {
    const safeRunId = assertManagedId('runId', runId);
    if (typeof baseCommit !== 'string' || !COMMIT_SHA_RE.test(baseCommit)) {
      throw new Error('基准 commit 不合法');
    }
    if (!Array.isArray(branches) || branches.length < 2) {
      throw new ExecutionValidationError('并行汇合至少需要两个分支');
    }
    const projectId = assertManagedId(
      'projectId',
      typeof binding === 'object' && binding !== null
        ? binding.projectId
        : undefined,
    );
    const branchPrefix = `agent/${projectId}/`;
    const seenHandles = new Set<string>();
    const seenBranches = new Set<string>();
    const orderedBranches = branches
      .map((branch) => {
        if (
          typeof branch !== 'object'
          || branch === null
          || typeof branch.managedBranch !== 'string'
          || !branch.managedBranch.startsWith(branchPrefix)
          || !MANAGED_ID_RE.test(branch.managedBranch.slice(branchPrefix.length))
        ) {
          throw new ExecutionValidationError('并行分支来源不合法');
        }
        const exitNumber = parallelExitNumber(branch.sourceHandle);
        if (seenHandles.has(branch.sourceHandle)) {
          throw new ExecutionValidationError('并行分支出口重复');
        }
        if (seenBranches.has(branch.managedBranch)) {
          throw new ExecutionValidationError('并行分支来源重复');
        }
        seenHandles.add(branch.sourceHandle);
        seenBranches.add(branch.managedBranch);
        return { ...branch, exitNumber };
      })
      .sort((left, right) => left.exitNumber - right.exitNumber);

    return this.withProjectBindingLock(projectId, async () => {
      const persistedBinding = this.requireMatchingBinding(binding);
      const commonDir = await this.canonicalGitCommonDir(
        persistedBinding.repositoryRoot,
      );
      return this.withRepositoryLock(commonDir, async () => {
        const lockedBinding = this.requireMatchingBinding(binding);
        const inspected = await this.inspectRepository(
          lockedBinding.repositoryRoot,
        );
        if (
          inspected.root !== lockedBinding.repositoryRoot
          || inspected.identity !== lockedBinding.repositoryIdentity
          || inspected.commonDir !== commonDir
        ) {
          throw new Error('仓库绑定已变化');
        }
        try {
          await this.runGit(
            ['cat-file', '-e', `${baseCommit}^{commit}`],
            inspected.root,
          );
        } catch (cause) {
          throw new Error(`基准 commit 不存在: ${errorMessage(cause)}`, {
            cause,
          });
        }
        for (const branch of orderedBranches) {
          if (!await this.branchExists(inspected.root, branch.managedBranch)) {
            throw new ExecutionValidationError(
              `并行分支不存在: ${branch.sourceHandle}`,
            );
          }
        }

        const projectRoot = this.ensureManagedProjectRoot(projectId);
        const worktreePath = join(projectRoot, safeRunId);
        if (pathExists(worktreePath)) {
          throw new Error('受管 worktree 已存在');
        }
        const managedBranch = `agent/${projectId}/${safeRunId}`;
        if (await this.branchExists(inspected.root, managedBranch)) {
          throw new Error('受管分支已存在');
        }

        try {
          await this.runGit(
            [
              'worktree',
              'add',
              '-b',
              managedBranch,
              worktreePath,
              baseCommit,
            ],
            inspected.root,
          );
        } catch (cause) {
          try {
            await this.compensateFailedWorktree(
              inspected.root,
              projectRoot,
              worktreePath,
              managedBranch,
              baseCommit,
            );
          } catch (compensationCause) {
            throw new Error(
              `创建受管 worktree 失败: ${errorMessage(cause)}；`
                + `精确补偿未完成: ${errorMessage(compensationCause)}`,
              {
                cause: new AggregateError([cause, compensationCause]),
              },
            );
          }
          throw cause;
        }

        const canonicalWorktree = realpathSync(worktreePath);
        if (!isPathWithin(canonicalWorktree, projectRoot)) {
          throw new Error('创建的路径不是受管 worktree');
        }
        for (const branch of orderedBranches) {
          try {
            await this.runGit(
              [
                'merge',
                '--no-ff',
                '-m',
                `合并并行分支 ${branch.sourceHandle}`,
                branch.managedBranch,
              ],
              canonicalWorktree,
            );
          } catch (cause) {
              throw new ParallelMergeConflictError(
              `合并并行分支 ${branch.sourceHandle} 失败: ${errorMessage(cause)}`,
                branch.sourceHandle,
                managedBranch,
                canonicalWorktree,
              { cause },
            );
          }
        }
        return {
          baseCommit,
          managedBranch,
          worktreePath: canonicalWorktree,
          sourceBranch: inspected.branch,
          sourceDirty: inspected.dirty,
        };
      });
    });
  }

  async discardWorktree(runIdInput: string): Promise<void> {
    const runId = assertManagedId('runId', runIdInput);
    const initialRun = this.runs.get(runId);
    if (!initialRun) throw new ExecutionNotFoundError('执行运行不存在');
    const initialBinding = this.bindings.get(initialRun.repositoryBindingId);
    if (!initialBinding) {
      throw new ExecutionNotFoundError('仓库绑定不存在');
    }
    if (initialBinding.projectId !== initialRun.projectId) {
      throw new ExecutionSecurityError('仓库绑定不存在或与运行不匹配');
    }

    const commonDir = await this.canonicalGitCommonDir(
      initialBinding.repositoryRoot,
    );
    await this.withRepositoryLock(commonDir, async () => {
      const persisted = this.runs.get(runId);
      if (!persisted) throw new ExecutionNotFoundError('执行运行不存在');
      const binding = this.bindings.get(persisted.repositoryBindingId);
      if (!binding) {
        throw new ExecutionNotFoundError('仓库绑定不存在');
      }
      if (binding.projectId !== persisted.projectId) {
        throw new ExecutionSecurityError('仓库绑定不存在或与运行不匹配');
      }
      if (
        binding.id !== initialBinding.id
        || binding.projectId !== initialBinding.projectId
        || binding.repositoryRoot !== initialBinding.repositoryRoot
        || binding.repositoryIdentity !== initialBinding.repositoryIdentity
      ) {
        throw new ExecutionConflictError('仓库绑定已变化');
      }
      if (persisted.reviewStatus !== 'discarded') {
        throw new ExecutionConflictError(
          '运行未标记为 discarded，不能废弃 worktree',
        );
      }
      if (ACTIVE_RUN_STATUSES.has(persisted.status)) {
        throw new ExecutionConflictError(
          '运行仍处于活动状态，不能废弃 worktree',
        );
      }

      const projectId = assertManagedId('projectId', persisted.projectId);
      const expectedBranch = `agent/${projectId}/${runId}`;
      if (persisted.managedBranch !== expectedBranch) {
        throw new Error('不是受管分支');
      }
      const projectRoot = this.ensureManagedProjectRoot(projectId);
      const expectedPath = join(projectRoot, runId);
      if (
        typeof persisted.worktreePath !== 'string'
        || !isAbsolute(persisted.worktreePath)
        || resolve(persisted.worktreePath) !== expectedPath
      ) {
        throw new Error('不是受管 worktree');
      }
      const branchRef = `refs/heads/${expectedBranch}`;
      const worktreeExists = pathExists(expectedPath);
      if (worktreeExists) {
        if (lstatSync(expectedPath).isSymbolicLink()) {
          throw new Error('不是受管 worktree');
        }
        const canonicalPath = realpathSync(expectedPath);
        if (
          canonicalPath !== expectedPath
          || !isPathWithin(canonicalPath, projectRoot)
        ) {
          throw new Error('不是受管 worktree');
        }
      }

      let registered: RegisteredWorktree[];
      try {
        registered = await this.registeredWorktrees(binding.repositoryRoot);
      } catch (cause) {
          this.rethrowAfterCleanupFailure(persisted, cause);
      }
      const pathRegistration = registered.find(
        (worktree) => worktree.path === expectedPath,
      );
      const branchRegistration = registered.find(
        (worktree) => worktree.branch === branchRef,
      );
      let cleanupHead: string;
      if (pathRegistration) {
        if (
          pathRegistration.branch !== branchRef
          || pathRegistration.head === null
          || !COMMIT_SHA_RE.test(pathRegistration.head)
          || (
            branchRegistration !== undefined
            && branchRegistration !== pathRegistration
          )
        ) {
          this.markCleanupFailed(persisted);
          throw new Error('worktree 登记的路径、分支或 HEAD 不完整');
        }
        cleanupHead = pathRegistration.head;
      } else {
        if (worktreeExists || branchRegistration) {
          this.markCleanupFailed(persisted);
          throw new Error('worktree 登记的路径、分支或 HEAD 不完整');
        }
        if (persisted.cleanupBranchHead === null) {
          this.markCleanupFailed(persisted);
          throw new Error('缺少完整 worktree 登记或持久化 HEAD 证明');
        }
        cleanupHead = persisted.cleanupBranchHead;
      }

      if (
        persisted.cleanupBranchHead !== null
        && persisted.cleanupBranchHead !== cleanupHead
      ) {
        this.markCleanupFailed(persisted);
        throw new Error('worktree HEAD 与清理登记不一致');
      }
      if (persisted.cleanupStatus === 'completed') {
        const branchHead = await this.branchHead(
          binding.repositoryRoot,
          expectedBranch,
        );
        if (!worktreeExists && !pathRegistration && branchHead === null) return;
        throw new ExecutionConflictError('清理已完成但受管资源仍存在');
      }
      if (!this.runs.claimCleanup(
        persisted.id,
        this.cleanupOwner,
        Date.now(),
        this.cleanupLeaseMs,
      )) {
          throw new ExecutionConflictError('清理状态已被其他操作占用');
      }
      if (!this.runs.setCleanupBranchHead(
        persisted.id,
        this.cleanupOwner,
        cleanupHead,
      )) {
        this.markCleanupFailed(persisted);
          throw new ExecutionConflictError('清理状态或分支 HEAD 不匹配');
      }

      try {
        if (pathRegistration) {
          this.renewCleanupLease(persisted.id);
          await this.runGit(
            worktreeExists
              ? ['worktree', 'remove', expectedPath]
              : ['worktree', 'remove', '--force', expectedPath],
            binding.repositoryRoot,
          );
        }

        const currentBranchHead = await this.branchHead(
          binding.repositoryRoot,
          expectedBranch,
        );
        if (
          currentBranchHead !== null
          && currentBranchHead !== cleanupHead
        ) {
          throw new Error('分支 HEAD 与清理登记不一致');
        }
        if (currentBranchHead !== null) {
          this.renewCleanupLease(persisted.id);
          await this.runGit(
            ['update-ref', '-d', branchRef, cleanupHead],
            binding.repositoryRoot,
          );
        }
        if (!this.runs.finishCleanup(persisted.id, this.cleanupOwner)) {
          throw new Error('清理完成状态写入失败');
        }
      } catch (cause) {
        this.rethrowAfterCleanupFailure(persisted, cause);
      }
    });
  }

  private requireMatchingBinding(binding: RepositoryBinding): RepositoryBinding {
    if (
      typeof binding !== 'object'
      || binding === null
      || typeof binding.id !== 'string'
    ) {
      throw new Error('仓库绑定不匹配');
    }
    const persisted = this.bindings.get(binding.id);
    if (!persisted) throw new Error('仓库绑定不存在');
    if (
      persisted.projectId !== binding.projectId
      || persisted.repositoryRoot !== binding.repositoryRoot
      || persisted.repositoryIdentity !== binding.repositoryIdentity
      || persisted.createdAt !== binding.createdAt
      || persisted.updatedAt !== binding.updatedAt
    ) {
      throw new Error('仓库绑定不匹配');
    }
    return persisted;
  }

  private async currentBranch(root: string): Promise<string | null> {
    try {
      const result = await this.runGit(
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        root,
      );
      return result.stdout.trim() || null;
    } catch (cause) {
      if (gitErrorCode(cause) === 1) return null;
      throw cause;
    }
  }

  private async assertNoExternalFilters(root: string): Promise<void> {
    try {
      const configured = await this.runGit([
        'config',
        '--show-origin',
        '--show-scope',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|smudge|process)$',
      ], root);
      if (configured.stdout.trim()) {
        throw new ExecutionSecurityError(
          `检测到外部 Git filter，第一期不支持此类仓库: ${configured.stdout.trim()}`,
        );
      }
    } catch (cause) {
      if (gitErrorCode(cause) === 1) return;
      throw cause;
    }
  }

  private async canonicalGitCommonDir(root: string): Promise<string> {
    const commonDir = await this.runGit(
      ['rev-parse', '--git-common-dir'],
      root,
    ).then((result) => result.stdout.trim());
    return resolveGitPath(root, commonDir);
  }

  private async detectOperation(
    root: string,
  ): Promise<RepositoryInspection['operationInProgress']> {
    const markers = [
      ['merge', 'MERGE_HEAD'],
      ['rebase', 'rebase-merge'],
      ['rebase', 'rebase-apply'],
      ['cherry-pick', 'CHERRY_PICK_HEAD'],
      ['bisect', 'BISECT_LOG'],
    ] as const;
    for (const [operation, marker] of markers) {
      const markerPath = await this.runGit(
        ['rev-parse', '--git-path', marker],
        root,
      ).then((result) => result.stdout.trim());
      const absoluteMarker = isAbsolute(markerPath)
        ? markerPath
        : resolve(root, markerPath);
      if (existsSync(absoluteMarker)) return operation;
    }
    return null;
  }

  private ensureManagedProjectRoot(projectId: string): string {
    mkdirSync(this.worktreeRoot, { recursive: true });
    if (lstatSync(this.worktreeRoot).isSymbolicLink()) {
      throw new Error('受管 worktree 根目录不能是符号链接');
    }
    const canonicalRoot = realpathSync(this.worktreeRoot);
    if (!isPathWithin(canonicalRoot, this.dataDir)) {
      throw new Error('受管 worktree 根目录越界');
    }

    const projectRoot = join(canonicalRoot, projectId);
    if (pathExists(projectRoot) && lstatSync(projectRoot).isSymbolicLink()) {
      throw new Error('受管 worktree 项目目录不能是符号链接');
    }
    if (!pathExists(projectRoot)) mkdirSync(projectRoot);
    const canonicalProjectRoot = realpathSync(projectRoot);
    if (!isPathWithin(canonicalProjectRoot, canonicalRoot)) {
      throw new Error('受管 worktree 项目目录越界');
    }
    return canonicalProjectRoot;
  }

  private async branchExists(root: string, branch: string): Promise<boolean> {
    try {
      await this.runGit(
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        root,
      );
      return true;
    } catch (cause) {
      if (gitErrorCode(cause) === 1) return false;
      throw cause;
    }
  }

  private async branchHead(root: string, branch: string): Promise<string | null> {
    if (!await this.branchExists(root, branch)) return null;
    return this.runGit(
      ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
      root,
    ).then((result) => result.stdout.trim());
  }

  private async registeredWorktrees(root: string): Promise<RegisteredWorktree[]> {
    const result = await this.runGit(
      ['worktree', 'list', '--porcelain', '-z'],
      root,
    );
    const worktrees: RegisteredWorktree[] = [];
    let current: RegisteredWorktree | null = null;
    for (const field of result.stdout.split('\0')) {
      if (field.startsWith('worktree ')) {
        if (current) worktrees.push(current);
        current = {
          path: resolve(field.slice('worktree '.length)),
          head: null,
          branch: null,
        };
      } else if (current && field.startsWith('HEAD ')) {
        current.head = field.slice('HEAD '.length);
      } else if (current && field.startsWith('branch ')) {
        current.branch = field.slice('branch '.length);
      } else if (!field && current) {
        worktrees.push(current);
        current = null;
      }
    }
    if (current) worktrees.push(current);
    return worktrees;
  }

  private renewCleanupLease(runId: string): void {
    const now = Date.now();
    const leaseUntil = now + this.cleanupLeaseMs;
    if (
      !Number.isSafeInteger(leaseUntil)
      || !this.runs.renewCleanupLease(
        runId,
        this.cleanupOwner,
        now,
        leaseUntil,
      )
    ) {
      throw new Error('清理租约续期失败');
    }
  }

  private runGit(
    args: string[],
    cwd: string,
  ): Promise<{ stdout: string; stderr: string }> {
    return runGit(args, {
      cwd,
      timeoutMs: this.gitTimeoutMs,
    });
  }

  private markCleanupFailed(run: ExecutionRun): void {
    const latest = this.runs.get(run.id) ?? run;
    if (latest.cleanupOwner === this.cleanupOwner) {
      if (!this.runs.failCleanup(run.id, this.cleanupOwner)) {
        throw new Error('清理失败状态写入失败');
      }
      return;
    }
    if (
      latest.cleanupStatus === 'pending'
      || latest.cleanupStatus === 'failed'
      || (
        latest.cleanupStatus === 'running'
        && (latest.cleanupLeaseUntil ?? 0) <= Date.now()
      )
    ) {
      const claimed = this.runs.claimCleanup(
        run.id,
        this.cleanupOwner,
        Date.now(),
        this.cleanupLeaseMs,
      );
      if (
        claimed
        && !this.runs.failCleanup(run.id, this.cleanupOwner)
      ) {
        throw new Error('清理失败状态写入失败');
      }
    }
  }

  private rethrowAfterCleanupFailure(
    run: ExecutionRun,
    cause: unknown,
  ): never {
    try {
      this.markCleanupFailed(run);
    } catch (persistenceCause) {
      throw new AggregateError(
        [cause, persistenceCause],
        '清理失败且状态持久化失败',
      );
    }
    if (cause instanceof Error) throw cause;
    throw new Error(`清理受管 worktree 失败: ${String(cause)}`, {
      cause,
    });
  }

  private async compensateFailedWorktree(
    repositoryRoot: string,
    projectRoot: string,
    worktreePath: string,
    managedBranch: string,
    baseCommit: string,
  ): Promise<void> {
    if (
      resolve(worktreePath) !== worktreePath
      || !isPathWithin(worktreePath, projectRoot)
    ) {
      throw new Error('拒绝补偿非受管 worktree 路径');
    }

    const branchRef = `refs/heads/${managedBranch}`;
    const registered = await this.registeredWorktrees(repositoryRoot);
    const exact = registered.find((worktree) => (
      worktree.path === worktreePath
      && worktree.branch === branchRef
      && worktree.head === baseCommit
    ));
    if (!exact) {
      const hasRelatedRegistration = registered.some((worktree) => (
        worktree.path === worktreePath || worktree.branch === branchRef
      ));
      if (
        pathExists(worktreePath)
        || hasRelatedRegistration
        || await this.branchExists(repositoryRoot, managedBranch)
      ) {
        throw new Error('无法证明失败残留属于本次创建，补偿未完成');
      }
      return;
    }

    await this.runGit(
      ['worktree', 'remove', '--force', worktreePath],
      repositoryRoot,
    );
    const branchCommit = await this.runGit(
      ['rev-parse', '--verify', `${branchRef}^{commit}`],
      repositoryRoot,
    ).then((result) => result.stdout.trim());
    if (branchCommit !== baseCommit) {
      throw new Error('受管分支已变化，补偿未完成');
    }
    await this.runGit(
      ['update-ref', '-d', branchRef, baseCommit],
      repositoryRoot,
    );
  }

  private async withRepositoryLock<T>(
    commonDir: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withLock(repositoryLocks, commonDir, operation);
  }

  private async withProjectBindingLock<T>(
    projectId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withLock(projectBindingLocks, projectId, operation);
  }

  private async withLock<T>(
    locks: Map<string, Promise<void>>,
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const queued = previous.catch(() => undefined).then(() => gate);
    locks.set(key, queued);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === queued) {
        locks.delete(key);
      }
    }
  }
}
