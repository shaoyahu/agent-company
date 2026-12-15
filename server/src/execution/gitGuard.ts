import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  readFile,
  readdir,
  realpath,
} from 'node:fs/promises';
import {
  basename,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { promisify } from 'node:util';
import type {
  ExecutionPermission,
  PermissionDecision,
} from './model.js';
import { ArtifactStore } from './artifactStore.js';
import { ExecutionRecorder } from './executionRecorder.js';
import {
  buildGitEnvironment,
  GitCommandError,
  MAX_GIT_TIMEOUT_MS,
  runGit,
  type GitCommandResult,
} from './gitCommand.js';

const execFileAsync = promisify(execFile);
const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_FILE_NAMES = new Set([
  '.git-credentials',
  '.netrc',
  '.npmrc',
  'credentials',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
]);
const SAFE_ENV_FILE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);
const SENSITIVE_EXTENSIONS = new Set([
  '.jks',
  '.key',
  '.p12',
  '.pem',
  '.pfx',
]);
const CREDENTIAL_CONTENT_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\b(?:api[_-]?key|password|secret|token)\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{8,}/i,
] as const;
const SAFE_DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv'] as const;

export const DEFAULT_MAX_CHANGED_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 32 * 1024 * 1024;

export interface VerificationCommand {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface GitBaseline {
  baseCommit: string;
  sourceHead: string;
  sourceBranch: string | null;
  managedBranch: string;
  remoteDigest: string;
  configDigest: string;
  hooksDigest: string;
}

export interface GitStatusEntry {
  path: string;
  status: string;
  originalPath?: string;
}

export interface GitChangeInspection {
  status: GitStatusEntry[];
  unstagedDiff: string;
  stagedDiff: string;
}

export interface ChangedFile {
  path: string;
  status: string;
}

export interface CommitResult {
  kind: 'committed' | 'no_changes';
  commit?: string;
  changedFiles: ChangedFile[];
}

export interface GitGuardContext {
  projectId: string;
  runId: string;
  sourceRoot: string;
  worktreePath: string;
  baseCommit: string;
}

export interface GitGuardCommitInput extends GitGuardContext {
  baseline: GitBaseline;
  permissionSnapshot: Partial<
    Record<ExecutionPermission, PermissionDecision>
  >;
  verificationCommands: VerificationCommand[];
  commitMessage: string;
  signal: AbortSignal;
  onVerified(): void | Promise<void>;
}

export interface GitGuardOptions {
  artifacts: ArtifactStore;
  recorder: ExecutionRecorder;
  maxChangedFileBytes?: number;
  maxDiffBytes?: number;
}

interface NormalizedContext extends GitGuardContext {
  managedBranch: string;
}

interface CommitDetails {
  commit: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  message: string;
}

interface GitDiffStats {
  changedFileCount: number;
  additions: number;
  deletions: number;
}

interface CommitTreeEntry {
  mode: string;
  type: string;
  object: string;
  size: number | null;
  path: string;
}

interface ProcessFailure {
  code?: string | number;
  signal?: NodeJS.Signals;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

export class GitSecurityError extends Error {
  readonly code = 'security_blocked';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GitSecurityError';
  }
}

export class VerificationCommandError extends Error {
  readonly code: string | number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(cause: unknown) {
    const output = processFailureOutput(cause);
    const detail = output.stderr.trim()
      || output.stdout.trim()
      || errorMessage(cause);
    super(`验证命令失败: ${detail}`, { cause });
    this.name = 'VerificationCommandError';
    this.code = output.code;
    this.signal = output.signal;
    this.stdout = output.stdout;
    this.stderr = output.stderr;
  }
}

export class GitCommitError extends Error {
  readonly code: string | number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(cause: unknown) {
    const output = processFailureOutput(cause);
    const detail = output.stderr.trim()
      || output.stdout.trim()
      || errorMessage(cause);
    super(`Git commit 失败: ${detail}`, { cause });
    this.name = 'GitCommitError';
    this.code = output.code;
    this.signal = output.signal;
    this.stdout = output.stdout;
    this.stderr = output.stderr;
  }
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function processFailureOutput(cause: unknown): {
  code: string | number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
} {
  const failure = typeof cause === 'object' && cause !== null
    ? cause as ProcessFailure
    : {};
  return {
    code:
      typeof failure.code === 'string' || typeof failure.code === 'number'
        ? failure.code
        : null,
    signal:
      typeof failure.signal === 'string'
        ? failure.signal as NodeJS.Signals
        : null,
    stdout: outputText(failure.stdout),
    stderr: outputText(failure.stderr),
  };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function gitErrorCode(cause: unknown): unknown {
  if (cause instanceof GitCommandError) return cause.code;
  if (typeof cause !== 'object' || cause === null) return undefined;
  return Reflect.get(cause, 'code');
}

function assertManagedId(name: 'projectId' | 'runId', value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new Error(`${name} 不合法`);
  }
  return value;
}

function assertCommitSha(label: string, value: unknown): string {
  if (typeof value !== 'string' || !COMMIT_SHA_RE.test(value)) {
    throw new Error(`${label} 不合法`);
  }
  return value;
}

function assertDigest(label: string, value: unknown): string {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    throw new Error(`${label} 不合法`);
  }
  return value;
}

function hashRecords(records: readonly string[]): string {
  const hash = createHash('sha256');
  for (const record of [...records].sort()) {
    hash.update(record);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function hashOrderedOutput(output: string): string {
  return createHash('sha256').update(output).digest('hex');
}

function splitNullRecords(value: string): string[] {
  return value.split('\0').filter((record) => record.length > 0);
}

function isPathWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === ''
    || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function assertVerificationCommands(
  value: unknown,
): VerificationCommand[] {
  if (!Array.isArray(value)) throw new Error('验证命令参数不合法');
  return value.map((item) => {
    if (
      typeof item !== 'object'
      || item === null
      || typeof Reflect.get(item, 'command') !== 'string'
      || (Reflect.get(item, 'command') as string).trim() === ''
      || !Array.isArray(Reflect.get(item, 'args'))
      || (Reflect.get(item, 'args') as unknown[]).some(
        (arg) => typeof arg !== 'string',
      )
      || !Number.isInteger(Reflect.get(item, 'timeoutMs'))
      || (Reflect.get(item, 'timeoutMs') as number) <= 0
      || (Reflect.get(item, 'timeoutMs') as number) > MAX_GIT_TIMEOUT_MS
    ) {
      throw new Error('验证命令参数不合法');
    }
    return {
      command: Reflect.get(item, 'command') as string,
      args: [...Reflect.get(item, 'args') as string[]],
      timeoutMs: Reflect.get(item, 'timeoutMs') as number,
    };
  });
}

function assertPermissionSnapshot(
  value: unknown,
): Partial<Record<ExecutionPermission, PermissionDecision>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('权限快照不合法');
  }
  return value as Partial<Record<ExecutionPermission, PermissionDecision>>;
}

function assertBaseline(
  value: unknown,
  context: NormalizedContext,
): GitBaseline {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Git 基线不合法');
  }
  const baseline = value as GitBaseline;
  const baseCommit = assertCommitSha('Git 基线 baseCommit', baseline.baseCommit);
  const sourceHead = assertCommitSha('Git 基线 sourceHead', baseline.sourceHead);
  if (
    baseline.sourceBranch !== null
    && (
      typeof baseline.sourceBranch !== 'string'
      || baseline.sourceBranch.trim() === ''
    )
  ) {
    throw new Error('Git 基线 sourceBranch 不合法');
  }
  if (baseline.managedBranch !== context.managedBranch) {
    throw new Error('Git 基线受管分支不匹配');
  }
  if (baseCommit !== context.baseCommit) {
    throw new Error('Git 基线 commit 不匹配');
  }
  return {
    baseCommit,
    sourceHead,
    sourceBranch: baseline.sourceBranch,
    managedBranch: baseline.managedBranch,
    remoteDigest: assertDigest('Git remote 摘要', baseline.remoteDigest),
    configDigest: assertDigest('Git config 摘要', baseline.configDigest),
    hooksDigest: assertDigest('Git hooks 摘要', baseline.hooksDigest),
  };
}

function parsePorcelainStatus(output: string): GitStatusEntry[] {
  const fields = output.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    if (field.length < 4 || field[2] !== ' ') {
      throw new Error('Git status 输出格式无效');
    }
    const status = field.slice(0, 2);
    const path = field.slice(3);
    const renamed = status.includes('R') || status.includes('C');
    const originalPath = renamed ? fields[index + 1] : undefined;
    if (renamed) {
      if (!originalPath) throw new Error('Git status 重命名输出不完整');
      index += 1;
    }
    entries.push({
      path,
      status,
      ...(originalPath === undefined ? {} : { originalPath }),
    });
  }
  return entries;
}

function parseNameStatus(output: string): ChangedFile[] {
  const fields = output.split('\0');
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index];
    if (!status) {
      index += 1;
      continue;
    }
    const firstPath = fields[index + 1];
    if (!firstPath) throw new Error('Git changed_files 输出不完整');
    if (status.startsWith('R') || status.startsWith('C')) {
      const secondPath = fields[index + 2];
      if (!secondPath) throw new Error('Git changed_files 重命名输出不完整');
      files.push({ path: secondPath, status });
      index += 3;
    } else {
      files.push({ path: firstPath, status });
      index += 2;
    }
  }
  return files;
}

function parseNumstat(output: string): GitDiffStats {
  const fields = output.split('\0');
  let changedFileCount = 0;
  let additions = 0;
  let deletions = 0;
  for (let index = 0; index < fields.length;) {
    const record = fields[index];
    if (!record) {
      index += 1;
      continue;
    }
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab <= 0 || secondTab <= firstTab + 1) {
      throw new Error('Git numstat 输出格式无效');
    }
    const additionText = record.slice(0, firstTab);
    const deletionText = record.slice(firstTab + 1, secondTab);
    const path = record.slice(secondTab + 1);
    const binary = additionText === '-' && deletionText === '-';
    if (!binary) {
      const additionCount = Number(additionText);
      const deletionCount = Number(deletionText);
      if (
        !Number.isSafeInteger(additionCount)
        || additionCount < 0
        || !Number.isSafeInteger(deletionCount)
        || deletionCount < 0
      ) {
        throw new Error('Git numstat 行数无效');
      }
      additions += additionCount;
      deletions += deletionCount;
      if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) {
        throw new Error('Git numstat 行数超出安全整数范围');
      }
    }
    changedFileCount += 1;
    if (!Number.isSafeInteger(changedFileCount)) {
      throw new Error('Git numstat 文件数超出安全整数范围');
    }
    if (path) {
      index += 1;
      continue;
    }
    if (!fields[index + 1] || !fields[index + 2]) {
      throw new Error('Git numstat 重命名输出不完整');
    }
    index += 3;
  }
  return { changedFileCount, additions, deletions };
}

function parseCommitTree(output: string): CommitTreeEntry[] {
  return splitNullRecords(output).map((record) => {
    const separator = record.indexOf('\t');
    if (separator < 0) throw new Error('Git commit tree 输出格式无效');
    const metadata = record.slice(0, separator);
    const path = record.slice(separator + 1);
    const match = /^([0-7]{6}) ([^ ]+) ([a-f0-9]{40,64}) +(-|\d+)$/.exec(
      metadata,
    );
    const mode = match?.[1];
    const type = match?.[2];
    const object = match?.[3];
    const sizeText = match?.[4];
    if (!mode || !type || !object || !sizeText || !path) {
      throw new Error('Git commit tree 输出格式无效');
    }
    return {
      mode,
      type,
      object,
      size: sizeText === '-' ? null : Number(sizeText),
      path,
    };
  });
}

function sensitivePathReason(path: string): string | null {
  const normalized = path.replaceAll('\\', '/');
  const lower = normalized.toLowerCase();
  const name = basename(lower);
  if (
    (name === '.env' || name.startsWith('.env.'))
    && !SAFE_ENV_FILE_NAMES.has(name)
  ) {
    return '.env 配置';
  }
  if (SENSITIVE_FILE_NAMES.has(name)) return '凭据文件名';
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && SENSITIVE_EXTENSIONS.has(name.slice(dot))) {
    return '密钥文件扩展名';
  }
  if (
    lower === '.aws/credentials'
    || lower.endsWith('/.aws/credentials')
    || lower === '.ssh/config'
    || lower.endsWith('/.ssh/config')
  ) {
    return '认证目录文件';
  }
  return null;
}

function parseCommitDetails(output: string): CommitDetails {
  const [commit, parentsText, authorName, authorEmail, authoredAt, ...message] =
    output.split('\0');
  if (
    !commit
    || !COMMIT_SHA_RE.test(commit)
    || parentsText === undefined
    || authorName === undefined
    || authorEmail === undefined
    || authoredAt === undefined
  ) {
    throw new Error('Git commit 详情输出不完整');
  }
  return {
    commit,
    parents: parentsText ? parentsText.split(' ') : [],
    authorName,
    authorEmail,
    authoredAt,
    message: message.join('\0').trimEnd(),
  };
}

export class GitGuard {
  private readonly artifacts: ArtifactStore;
  private readonly gitEnvironment: Readonly<NodeJS.ProcessEnv>;
  private readonly recorder: ExecutionRecorder;
  private readonly maxChangedFileBytes: number;
  private readonly maxDiffBytes: number;

  constructor(options: GitGuardOptions) {
    if (!(options?.artifacts instanceof ArtifactStore)) {
      throw new Error('ArtifactStore 不合法');
    }
    if (!(options.recorder instanceof ExecutionRecorder)) {
      throw new Error('ExecutionRecorder 不合法');
    }
    const maxChangedFileBytes = options.maxChangedFileBytes
      ?? DEFAULT_MAX_CHANGED_FILE_BYTES;
    if (
      !Number.isSafeInteger(maxChangedFileBytes)
      || maxChangedFileBytes <= 0
    ) {
      throw new Error('变更文件大小上限不合法');
    }
    const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
    if (
      !Number.isSafeInteger(maxDiffBytes)
      || maxDiffBytes <= 0
      || maxDiffBytes > DEFAULT_MAX_DIFF_BYTES
    ) {
      throw new Error('Git diff 大小上限不合法');
    }
    this.artifacts = options.artifacts;
    this.gitEnvironment = Object.freeze({ ...buildGitEnvironment() });
    this.recorder = options.recorder;
    this.maxChangedFileBytes = maxChangedFileBytes;
    this.maxDiffBytes = maxDiffBytes;
  }

  async captureBaseline(input: GitGuardContext): Promise<GitBaseline> {
    const context = await this.normalizeContext(input);
    const [sourceHead, sourceBranch, managedBranch, worktreeHead, summaries] =
      await Promise.all([
        this.git(['rev-parse', '--verify', 'HEAD^{commit}'], context.sourceRoot)
          .then((result) => result.stdout.trim()),
        this.currentBranch(context.sourceRoot),
        this.currentBranch(context.worktreePath),
        this.git(
          ['rev-parse', '--verify', 'HEAD^{commit}'],
          context.worktreePath,
        ).then((result) => result.stdout.trim()),
          this.integritySummaries(context),
      ]);
    if (managedBranch !== context.managedBranch) {
      this.securityBlocked(context.runId, '当前分支不是受管分支');
    }
    if (worktreeHead !== context.baseCommit) {
      this.securityBlocked(context.runId, '受管分支 HEAD 已偏离基准');
    }
    return {
      baseCommit: context.baseCommit,
      sourceHead: assertCommitSha('源仓库 HEAD', sourceHead),
      sourceBranch,
      managedBranch,
      ...summaries,
    };
  }

  async inspectChanges(input: GitGuardContext): Promise<GitChangeInspection> {
    const context = await this.normalizeContext(input);
    const inspectOutputs = await this.gitOutputGroupWithinLimit(
      context,
      'Git inspect 组合输出',
      [
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        ['diff', '--binary', ...SAFE_DIFF_OPTIONS],
        ['diff', '--cached', '--binary', ...SAFE_DIFF_OPTIONS],
      ],
    );
    const status = inspectOutputs[0]!;
    const unstagedDiff = inspectOutputs[1]!;
    const stagedDiff = inspectOutputs[2]!;
    return {
      status: parsePorcelainStatus(status.stdout),
      unstagedDiff: unstagedDiff.stdout,
      stagedDiff: stagedDiff.stdout,
    };
  }

  async verifyIntegrity(input: GitGuardCommitInput): Promise<void> {
    const context = await this.normalizeContext(input);
    const baseline = assertBaseline(input?.baseline, context);
    await this.verifyIntegrityState(context, baseline, baseline.baseCommit);
  }

  private async verifyIntegrityState(
    context: NormalizedContext,
    baseline: GitBaseline,
    expectedWorktreeHead: string,
  ): Promise<void> {
    const [branch, head, sourceBranch, sourceHead, summaries] = await Promise.all([
      this.currentBranch(context.worktreePath),
      this.git(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        context.worktreePath,
      ).then((result) => result.stdout.trim()),
      this.currentBranch(context.sourceRoot),
      this.git(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        context.sourceRoot,
      ).then((result) => result.stdout.trim()),
      this.integritySummaries(context),
    ]);
    if (branch !== context.managedBranch) {
      this.securityBlocked(context.runId, '当前分支不是受管分支');
    }
    if (head !== expectedWorktreeHead) {
      this.securityBlocked(context.runId, '受管分支 HEAD 已偏离基准');
    }
    if (sourceBranch !== baseline.sourceBranch || sourceHead !== baseline.sourceHead) {
      this.securityBlocked(context.runId, '源仓库分支或 HEAD 已变化');
    }
    if (summaries.remoteDigest !== baseline.remoteDigest) {
      this.securityBlocked(context.runId, 'Git remote 已变化');
    }
    if (summaries.configDigest !== baseline.configDigest) {
      this.securityBlocked(context.runId, 'Git config 已变化');
    }
    if (summaries.hooksDigest !== baseline.hooksDigest) {
      this.securityBlocked(context.runId, 'Git hooks 已变化');
    }
  }

  async commitVerifiedChanges(
    input: GitGuardCommitInput,
  ): Promise<CommitResult> {
    const context = await this.normalizeContext(input);
    const baseline = assertBaseline(input?.baseline, context);
    const permissionSnapshot = assertPermissionSnapshot(
      input?.permissionSnapshot,
    );
    const verificationCommands = assertVerificationCommands(
      input?.verificationCommands,
    );
    if (
      typeof input?.commitMessage !== 'string'
      || input.commitMessage.trim() === ''
      || input.commitMessage.includes('\0')
    ) {
      throw new Error('Git commit message 不合法');
    }
    if (permissionSnapshot['git.commitManagedBranch'] !== 'allow') {
      throw new Error('权限 git.commitManagedBranch 未允许');
    }
    if (
      verificationCommands.length > 0
      && permissionSnapshot['command.verify'] !== 'allow'
    ) {
      throw new Error('权限 command.verify 未允许');
    }
    if (
      typeof input?.signal !== 'object'
      || input.signal === null
      || typeof input.signal.throwIfAborted !== 'function'
      || typeof input?.onVerified !== 'function'
    ) {
      throw new Error('Git 验证控制参数不合法');
    }

    input.signal.throwIfAborted();
    await this.verifyIntegrity({ ...input, baseline });
    input.signal.throwIfAborted();
    await this.runVerificationCommands(
      context,
      verificationCommands,
      input.signal,
    );
    input.signal.throwIfAborted();
    await this.verifyIntegrity({ ...input, baseline });
    input.signal.throwIfAborted();

    const inspection = await this.inspectChanges(context);
    if (inspection.status.length === 0) {
      await input.onVerified();
      input.signal.throwIfAborted();
      return { kind: 'no_changes', changedFiles: [] };
    }
    await this.assertSafeChangedFiles(
      context,
      inspection.status.flatMap((entry) => [
        entry.path,
        ...(entry.originalPath === undefined ? [] : [entry.originalPath]),
      ]),
    );

    await this.verifyIntegrity({ ...input, baseline });
    input.signal.throwIfAborted();
    await input.onVerified();
    input.signal.throwIfAborted();
    await this.git(['add', '--all'], context.worktreePath);
    const stagedOutputs = await this.gitOutputGroupWithinLimit(
      context,
      '待提交 diff 与 name-status 组合输出',
      [
        [
          'diff',
          '--cached',
          '--binary',
          ...SAFE_DIFF_OPTIONS,
          baseline.baseCommit,
        ],
        [
          'diff',
          '--cached',
          '--name-status',
          '-z',
          ...SAFE_DIFF_OPTIONS,
          baseline.baseCommit,
        ],
      ],
    );
    const stagedDiff = stagedOutputs[0]!;
    const staged = stagedOutputs[1]!;
    const stagedFiles = parseNameStatus(staged.stdout);
    if (stagedFiles.length === 0) {
      return { kind: 'no_changes', changedFiles: [] };
    }
    await this.assertSafeChangedFiles(
      context,
      stagedFiles.map((entry) => entry.path),
    );
    this.recorder.append(context.runId, 'verification', {
      kind: 'staged_git_evidence',
      baseCommit: baseline.baseCommit,
      diffBytes: stagedDiff.stdoutBytes,
      diffSha256: createHash('sha256').update(stagedDiff.stdout).digest('hex'),
      nameStatusBytes: staged.stdoutBytes,
      nameStatusSha256: createHash('sha256').update(staged.stdout).digest('hex'),
      changedFileCount: stagedFiles.length,
    });

    await this.commit(
      context.worktreePath,
      input.commitMessage,
    );
    const commit = await this.git(
      ['rev-parse', '--verify', 'HEAD^{commit}'],
      context.worktreePath,
    ).then((result) => result.stdout.trim());
    assertCommitSha('Git commit', commit);
    const parent = await this.git(
      ['rev-parse', '--verify', `${commit}^`],
      context.worktreePath,
    ).then((result) => result.stdout.trim());
    if (parent !== baseline.baseCommit) {
      this.securityBlocked(
        context.runId,
        '最终 commit 不是基准 commit 的直接子提交',
      );
    }
    await this.assertSafeCommitTree(context, commit);
    await this.verifyIntegrityState(context, baseline, commit);

    const range = `${baseline.baseCommit}..${commit}`;
    const [finalOutputs, detailsOutput] = await Promise.all([
      this.gitOutputGroupWithinLimit(
        context,
        '最终 diff 与 name-status 组合输出',
        [
          ['diff', '--binary', ...SAFE_DIFF_OPTIONS, range],
          ['diff', '--name-status', '-z', ...SAFE_DIFF_OPTIONS, range],
          ['diff', '--numstat', '-z', ...SAFE_DIFF_OPTIONS, range],
        ],
      ),
      this.git(
        [
          'show',
          '--no-patch',
          '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%B',
          commit,
        ],
        context.worktreePath,
      ),
    ]);
    const diff = finalOutputs[0]!;
    const changed = finalOutputs[1]!;
    const numstat = finalOutputs[2]!;
    const changedFiles = parseNameStatus(changed.stdout);
    const diffStats = parseNumstat(numstat.stdout);
    const details = parseCommitDetails(detailsOutput.stdout);
    if (details.commit !== commit || details.parents.length !== 1) {
      this.securityBlocked(context.runId, '最终 commit 详情与受管提交不一致');
    }
    await this.writeCommitArtifacts(
      context,
      diff.stdout,
      changedFiles,
      details,
      diffStats,
    );
    return {
      kind: 'committed',
      commit,
      changedFiles,
    };
  }

  private async normalizeContext(
    input: GitGuardContext,
  ): Promise<NormalizedContext> {
    const projectId = assertManagedId('projectId', input?.projectId);
    const runId = assertManagedId('runId', input?.runId);
    const baseCommit = assertCommitSha('baseCommit', input?.baseCommit);
    if (
      typeof input?.sourceRoot !== 'string'
      || input.sourceRoot.trim() === ''
      || typeof input?.worktreePath !== 'string'
      || input.worktreePath.trim() === ''
    ) {
      throw new Error('Git 仓库路径不合法');
    }
    const [sourceRoot, worktreePath] = await Promise.all([
      realpath(input.sourceRoot),
      realpath(input.worktreePath),
    ]);
    if (sourceRoot === worktreePath) {
      throw new Error('源仓库与受管 worktree 不能相同');
    }
    const [sourceTop, worktreeTop] = await Promise.all([
      this.git(['rev-parse', '--show-toplevel'], sourceRoot)
        .then((result) => realpath(result.stdout.trim())),
      this.git(['rev-parse', '--show-toplevel'], worktreePath)
        .then((result) => realpath(result.stdout.trim())),
    ]);
    if (sourceTop !== sourceRoot || worktreeTop !== worktreePath) {
      throw new Error('Git 仓库路径必须是工作树根目录');
    }
    return {
      projectId,
      runId,
      sourceRoot,
      worktreePath,
      baseCommit,
      managedBranch: `agent/${projectId}/${runId}`,
    };
  }

  private async integritySummaries(context: NormalizedContext): Promise<{
    remoteDigest: string;
    configDigest: string;
    hooksDigest: string;
  }> {
    const [remoteRecords, effectiveConfig, hooksPath] = await Promise.all([
      this.optionalConfigRecords(
        context.worktreePath,
        '^remote\\..*\\.(url|pushurl|fetch|push)$',
      ),
      this.git(
        ['config', '--null', '--list', '--show-origin', '--show-scope'],
        context.worktreePath,
        { managedConfig: false },
      ),
      this.repositoryHooksPath(context.worktreePath),
    ]);
    return {
      remoteDigest: hashRecords(remoteRecords),
      configDigest: hashOrderedOutput(effectiveConfig.stdout),
      hooksDigest: await this.hashHooksTree(context, hooksPath),
    };
  }

  private async optionalConfigRecords(
    cwd: string,
    pattern: string,
  ): Promise<string[]> {
    try {
      const result = await this.git(
        ['config', '--local', '--null', '--get-regexp', pattern],
        cwd,
      );
      return splitNullRecords(result.stdout);
    } catch (cause) {
      if (gitErrorCode(cause) === 1) return [];
      throw cause;
    }
  }

  private async repositoryHooksPath(worktreePath: string): Promise<string> {
    let configured: string | null = null;
    try {
      configured = await this.git(
          ['config', '--path', '--get', 'core.hooksPath'],
        worktreePath,
          { managedConfig: false },
      ).then((result) => result.stdout.replace(/\r?\n$/, '') || null);
    } catch (cause) {
      if (gitErrorCode(cause) !== 1) throw cause;
    }
    if (configured) {
      return isAbsolute(configured)
        ? resolve(configured)
        : resolve(worktreePath, configured);
    }
    return this.git(
      ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
      worktreePath,
      { managedConfig: false },
    ).then((result) => result.stdout.replace(/\r?\n$/, ''));
  }

  private async hashHooksTree(
    context: NormalizedContext,
    root: string,
  ): Promise<string> {
    root = await this.assertTrustedHooksPath(context, root);
    const hash = createHash('sha256');
    const visit = async (path: string): Promise<void> => {
      let stats;
      try {
        stats = await lstat(path);
      } catch (cause) {
        if (
          typeof cause === 'object'
          && cause !== null
          && Reflect.get(cause, 'code') === 'ENOENT'
        ) {
          hash.update('missing\0');
          return;
        }
        throw cause;
      }
      const rel = relative(root, path).split(sep).join('/');
      hash.update(rel);
      hash.update('\0');
      hash.update(String(stats.mode & 0o7777));
      hash.update('\0');
      if (stats.isSymbolicLink()) {
        this.securityBlocked(
          context.runId,
          `Git hooks 路径包含符号链接: ${path}`,
        );
      }
      if (stats.isDirectory()) {
        hash.update('directory\0');
        const children = (await readdir(path)).sort();
        for (const child of children) {
          await visit(resolve(path, child));
        }
        return;
      }
      if (stats.isFile()) {
        hash.update('file\0');
        hash.update(await readFile(path));
        hash.update('\0');
        return;
      }
      hash.update('other\0');
      hash.update(String(stats.size));
      hash.update('\0');
    };
    await visit(root);
    return hash.digest('hex');
  }

  private async assertTrustedHooksPath(
    context: NormalizedContext,
    hooksPath: string,
  ): Promise<string> {
    const home = this.gitEnvironment.HOME;
    if (typeof home !== 'string' || home.trim() === '') {
      this.securityBlocked(context.runId, 'Git hooksPath 缺少可信 HOME 根目录');
    }
    let trustedRoots: Array<{ canonical: string; original: string }>;
    try {
      const commonDir = await this.git(
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        context.worktreePath,
        { managedConfig: false },
      ).then((result) => result.stdout.replace(/\r?\n$/, ''));
      const originalRoots = [
        context.worktreePath,
        resolve(commonDir),
        resolve(home),
      ];
      const canonicalRoots = await Promise.all(originalRoots.map(
        (root) => realpath(root),
      ));
      trustedRoots = originalRoots.map((original, index) => ({
        canonical: canonicalRoots[index]!,
        original,
      }));
    } catch (cause) {
      this.securityBlocked(
        context.runId,
        `Git hooksPath 可信根规范化失败: ${errorMessage(cause)}`,
      );
    }
    const match = trustedRoots
      .flatMap((candidate) => {
        if (isPathWithin(hooksPath, candidate.canonical)) {
          return [{
            hooksPath,
            root: candidate.canonical,
          }];
        }
        if (isPathWithin(hooksPath, candidate.original)) {
          return [{
            hooksPath: resolve(
              candidate.canonical,
              relative(candidate.original, hooksPath),
            ),
            root: candidate.canonical,
          }];
        }
        return [];
      })
      .sort((left, right) => right.root.length - left.root.length)[0];
    if (!match) {
      this.securityBlocked(
        context.runId,
        `Git hooksPath 不位于可信根: ${hooksPath}`,
      );
    }
    const relativeHooksPath = relative(match.root, match.hooksPath);
    let current = match.root;
    for (const component of relativeHooksPath.split(sep).filter(Boolean)) {
      current = resolve(current, component);
      try {
        const stats = await lstat(current);
        if (stats.isSymbolicLink()) {
          this.securityBlocked(
            context.runId,
            `Git hooksPath 中间组件或根目录包含符号链接: ${current}`,
          );
        }
      } catch (cause) {
        if (
          typeof cause === 'object'
          && cause !== null
          && Reflect.get(cause, 'code') === 'ENOENT'
        ) {
          return match.hooksPath;
        }
        throw cause;
      }
    }
    return match.hooksPath;
  }

  private async currentBranch(cwd: string): Promise<string | null> {
    try {
      const result = await this.git(
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        cwd,
      );
      return result.stdout.trim() || null;
    } catch (cause) {
      if (gitErrorCode(cause) === 1) return null;
      throw cause;
    }
  }

  private securityBlocked(runId: string, message: string): never {
    this.recorder.append(runId, 'security', {
      code: 'security_blocked',
      message,
    });
    throw new GitSecurityError(message);
  }

  private async assertSafeChangedFiles(
    context: NormalizedContext,
    paths: readonly string[],
  ): Promise<void> {
    for (const path of [...new Set(paths)].sort()) {
      try {
        await this.assertSafeChangedPath(context, path);
        await this.assertGitPathIsNotSymlink(context, path);
      } catch (cause) {
        if (cause instanceof GitSecurityError) throw cause;
        this.securityBlocked(
          context.runId,
          `Git 变更扫描失败 ${path}: ${errorMessage(cause)}`,
        );
      }
    }
  }

  private async assertSafeChangedPath(
    context: NormalizedContext,
    path: string,
  ): Promise<void> {
    if (
      typeof path !== 'string'
      || path.length === 0
      || path.includes('\0')
    ) {
      this.securityBlocked(context.runId, 'Git 变更路径不合法');
    }
    const absolute = resolve(context.worktreePath, path);
    if (!isPathWithin(absolute, context.worktreePath)) {
      this.securityBlocked(context.runId, `Git 变更路径越界: ${path}`);
    }
    let stats = null;
    try {
      stats = await lstat(absolute);
    } catch (cause) {
        if (!(
        typeof cause === 'object'
        && cause !== null
        && Reflect.get(cause, 'code') === 'ENOENT'
        )) {
          this.securityBlocked(
            context.runId,
            `Git 变更扫描失败 ${path}: ${errorMessage(cause)}`,
          );
        }
    }
    const sensitiveReason = sensitivePathReason(path);
    if (sensitiveReason) {
      this.securityBlocked(
        context.runId,
        `拒绝敏感文件 ${path}: ${sensitiveReason}`,
      );
    }
    if (stats === null) return;
    if (stats.isSymbolicLink()) {
      this.securityBlocked(context.runId, `拒绝符号链接变更: ${path}`);
    }
    if (stats.isDirectory()) {
      let children: string[];
      try {
        children = (await readdir(absolute)).sort();
      } catch (cause) {
        this.securityBlocked(
          context.runId,
          `Git 变更扫描失败 ${path}: ${errorMessage(cause)}`,
        );
      }
      for (const child of children) {
        await this.assertSafeChangedPath(
          context,
          `${path.replace(/\/+$/, '')}/${child}`,
        );
      }
      return;
    }
    if (!stats.isFile()) {
      this.securityBlocked(context.runId, `拒绝不支持的变更文件类型: ${path}`);
    }
    if (stats.size > this.maxChangedFileBytes) {
      this.securityBlocked(
        context.runId,
        `拒绝大文件 ${path}: ${stats.size} 字节超过 ${this.maxChangedFileBytes} 字节`,
      );
    }
    let content: Buffer;
    try {
      content = await readFile(absolute);
    } catch (cause) {
      this.securityBlocked(
        context.runId,
        `Git 变更扫描失败 ${path}: ${errorMessage(cause)}`,
      );
    }
    if (content.includes(0)) return;
    const text = content.toString('utf8');
    if (CREDENTIAL_CONTENT_PATTERNS.some((pattern) => pattern.test(text))) {
      this.securityBlocked(context.runId, `拒绝疑似凭据文件: ${path}`);
    }
  }

  private async assertGitPathIsNotSymlink(
    context: NormalizedContext,
    path: string,
  ): Promise<void> {
    const [indexEntry, baseEntry] = await Promise.all([
      this.git(
        ['ls-files', '--stage', '-z', '--', path],
        context.worktreePath,
      ),
      this.git(
        ['ls-tree', '-z', context.baseCommit, '--', path],
        context.worktreePath,
      ),
    ]);
    if (
      splitNullRecords(indexEntry.stdout).some((entry) => entry.startsWith('120000 '))
      || splitNullRecords(baseEntry.stdout).some((entry) => entry.startsWith('120000 '))
    ) {
      this.securityBlocked(context.runId, `拒绝符号链接变更: ${path}`);
    }
  }

  private async assertSafeCommitTree(
    context: NormalizedContext,
    commit: string,
  ): Promise<void> {
    let changedFiles: ChangedFile[];
    try {
      const changed = await this.git(
        [
          'diff',
          '--name-status',
          '-z',
          ...SAFE_DIFF_OPTIONS,
          `${context.baseCommit}..${commit}`,
        ],
        context.worktreePath,
        { maxBufferBytes: this.maxDiffBytes + 1 },
      );
      this.assertOutputGroupWithinLimit(
        context,
        'Git commit 变更清单',
        [changed],
      );
      changedFiles = parseNameStatus(changed.stdout);
    } catch (cause) {
      if (
        cause instanceof GitCommandError
        && (
          cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          || cause.message.includes('maxBuffer')
        )
      ) {
        this.securityBlocked(
          context.runId,
          `Git commit 变更清单超过 ${this.maxDiffBytes} 字节上限`,
        );
      }
      this.securityBlocked(
        context.runId,
        `Git commit 变更清单扫描失败: ${errorMessage(cause)}`,
      );
    }
    for (const changedFile of changedFiles) {
      if (changedFile.status === 'D') continue;
      const entries = await this.commitTreeEntriesForPath(
        context,
        commit,
        changedFile.path,
      );
      if (entries.length !== 1 || entries[0]?.path !== changedFile.path) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 目标路径无效: ${changedFile.path}`,
        );
      }
      const entry = entries[0];
      const absolute = resolve(context.worktreePath, entry.path);
      if (!isPathWithin(absolute, context.worktreePath)) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 路径越界: ${entry.path}`,
        );
      }
      if (entry.mode === '120000') {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝符号链接: ${entry.path}`,
        );
      }
      if (entry.mode === '160000' || entry.type === 'commit') {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝 mode 160000 gitlink: ${entry.path}`,
        );
      }
      if (
        entry.type !== 'blob'
        || (entry.mode !== '100644' && entry.mode !== '100755')
      ) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝非普通 blob ${entry.path}: mode ${entry.mode}, type ${entry.type}`,
        );
      }
      const sensitiveReason = sensitivePathReason(entry.path);
      if (sensitiveReason) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝敏感文件 ${entry.path}: ${sensitiveReason}`,
        );
      }
      if (entry.size === null || !Number.isSafeInteger(entry.size)) {
        this.securityBlocked(
          context.runId,
          `Git commit tree blob 大小无效: ${entry.path}`,
        );
      }
      if (entry.size > this.maxChangedFileBytes) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝大文件 ${entry.path}: ${entry.size} 字节超过 ${this.maxChangedFileBytes} 字节`,
        );
      }
      let blob: { stdout: string; stderr: string };
      try {
        blob = await this.git(
          ['cat-file', 'blob', entry.object],
          context.worktreePath,
          { maxBufferBytes: this.maxChangedFileBytes },
        );
      } catch (cause) {
        this.securityBlocked(
          context.runId,
          `Git commit tree blob 扫描失败 ${entry.path}: ${errorMessage(cause)}`,
        );
      }
      if (
        !blob.stdout.includes('\0')
        && CREDENTIAL_CONTENT_PATTERNS.some(
          (pattern) => pattern.test(blob.stdout),
        )
      ) {
        this.securityBlocked(
          context.runId,
          `Git commit tree 拒绝疑似凭据文件: ${entry.path}`,
        );
      }
    }
  }

  private async commitTreeEntriesForPath(
    context: NormalizedContext,
    commit: string,
    path: string,
  ): Promise<CommitTreeEntry[]> {
    try {
      const treeOutput = await this.git(
        ['ls-tree', '-z', '-l', commit, '--', path],
        context.worktreePath,
        { maxBufferBytes: this.maxDiffBytes },
      );
      return parseCommitTree(treeOutput.stdout);
    } catch (cause) {
      this.securityBlocked(
        context.runId,
        `Git commit tree 扫描失败 ${path}: ${errorMessage(cause)}`,
      );
    }
  }

  private async runVerificationCommands(
    context: NormalizedContext,
    commands: readonly VerificationCommand[],
    signal: AbortSignal,
  ): Promise<void> {
    for (const item of commands) {
      const startedAt = Date.now();
      this.recorder.append(context.runId, 'command', {
        command: item.command,
        args: item.args,
        timeoutMs: item.timeoutMs,
        purpose: 'verification',
      });
      try {
        const result = await execFileAsync(item.command, item.args, {
          cwd: context.worktreePath,
          timeout: item.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
            signal,
            env: {
              ...this.gitEnvironment,
              FORCE_COLOR: '0',
            },
        });
        this.recorder.append(context.runId, 'verification', {
          command: item.command,
          args: item.args,
          exitCode: 0,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: Date.now() - startedAt,
        });
      } catch (cause) {
        const error = new VerificationCommandError(cause);
        this.recorder.append(context.runId, 'verification', {
          command: item.command,
          args: item.args,
          exitCode: error.code,
          signal: error.signal,
          stdout: error.stdout,
          stderr: error.stderr,
          durationMs: Date.now() - startedAt,
          error: error.message,
        });
        throw error;
      }
    }
  }

  private async gitOutputGroupWithinLimit(
    context: NormalizedContext,
    label: string,
    commands: readonly string[][],
  ): Promise<GitCommandResult[]> {
    let results: GitCommandResult[];
    try {
      results = await Promise.all(commands.map((args) => this.git(
        args,
        context.worktreePath,
        { maxBufferBytes: this.maxDiffBytes + 1 },
      )));
    } catch (cause) {
      if (
        cause instanceof GitCommandError
        && (
          cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          || cause.message.includes('maxBuffer')
        )
      ) {
        this.securityBlocked(
          context.runId,
          `${label}超过 ${this.maxDiffBytes} 字节上限`,
        );
      }
      throw cause;
    }
    this.assertOutputGroupWithinLimit(context, label, results);
    return results;
  }

  private assertOutputGroupWithinLimit(
    context: NormalizedContext,
    label: string,
    results: readonly GitCommandResult[],
  ): void {
    const outputBytes = results.reduce(
      (total, result) => total + result.stdoutBytes + result.stderrBytes,
      0,
    );
    if (outputBytes > this.maxDiffBytes) {
      this.securityBlocked(
        context.runId,
        `${label} ${outputBytes} 字节超过 ${this.maxDiffBytes} 字节上限`,
      );
    }
  }

  private async commit(worktreePath: string, message: string): Promise<void> {
    try {
      await execFileAsync('git', ['commit', '-m', message], {
        cwd: worktreePath,
        timeout: MAX_GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
          env: this.gitEnvironment,
      });
    } catch (cause) {
      throw new GitCommitError(cause);
    }
  }

  private async writeCommitArtifacts(
    context: NormalizedContext,
    diff: string,
    changedFiles: ChangedFile[],
    details: CommitDetails,
    diffStats: GitDiffStats,
  ): Promise<void> {
    const commonMetadata = {
      baseCommit: context.baseCommit,
      commit: details.commit,
      managedBranch: context.managedBranch,
    };
    const written = [
      await this.artifacts.writeText({
        projectId: context.projectId,
        executionRunId: context.runId,
        type: 'git_diff',
        fileName: 'git.diff',
        content: diff,
        metadata: {
          ...commonMetadata,
          ...diffStats,
        },
        mimeType: 'text/x-diff',
      }),
      await this.artifacts.writeJson({
        projectId: context.projectId,
        executionRunId: context.runId,
        type: 'changed_files',
        fileName: 'changed-files.json',
        value: changedFiles,
        metadata: commonMetadata,
      }),
      await this.artifacts.writeJson({
        projectId: context.projectId,
        executionRunId: context.runId,
        type: 'git_commit',
        fileName: 'git-commit.json',
        value: details,
        metadata: commonMetadata,
      }),
    ];
    for (const artifact of written) {
      this.recorder.append(context.runId, 'artifact', {
        artifactId: artifact.id,
        type: artifact.type,
        path: artifact.path,
        sha256: artifact.sha256 ?? null,
      });
    }
  }

  private git(
    args: string[],
    cwd: string,
    options: {
      managedConfig?: boolean;
      maxBufferBytes?: number;
    } = {},
  ): Promise<GitCommandResult> {
    return runGit(args, {
      cwd,
        environment: this.gitEnvironment,
      ...options,
    });
  }
}
