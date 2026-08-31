import { spawn, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { buildCliEnvironment } from '../agent/cliEnvironment.js';
import {
  CustomToolRepo,
  type CliToolConfig,
  type StoredCustomTool,
} from '../store/customTools.js';
import type { AgentConfig } from '../types/company.js';
import type {
  ApprovalBroker,
  ApprovalRequestInput,
} from './approvalBroker.js';
import type { ExecutionRecorder } from './executionRecorder.js';
import {
  parseExecutionPermission,
  parsePermissionDecision,
  type EnforcementLevel,
  type ExecutionPermission,
  type PermissionDecision,
} from './model.js';
import type { VerificationCommand } from './gitGuard.js';

export const MAX_HARNESS_OUTPUT_CHARS = 50_000;
export const DEFAULT_TERMINATION_GRACE_MS = 2_000;

const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TERMINATION_CLEANUP_MS = 2_000;
const APPROVAL_REQUEST_TTL_MS = 5 * 60_000;
const PROCESS_GROUP_POLL_MS = 10;
const URL_RE = /https?:\/\/[^\s\x1b]+/;
const DANGEROUS_FLAGS = new Set([
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--dangerously-skip-permissions',
  '--yolo',
  '-y',
]);
const SANDBOX_VALUE_FLAGS = new Set([
  '--sandbox',
  '-s',
  '--permission-mode',
]);
const DIRECTORY_OVERRIDE_FLAGS = new Set([
  '--add-dir',
  '--cd',
  '--cwd',
  '-C',
  '--directory',
]);
const REQUIRED_LAUNCH_PERMISSIONS = [
  'workspace.read',
  'workspace.write',
  'command.general',
  'network.harness',
] as const satisfies readonly ExecutionPermission[];
const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);

type Recorder = Pick<ExecutionRecorder, 'append'>;
type ToolLookup = (name: string) => StoredCustomTool | null;

export interface HarnessExecutionRequest {
  runId: string;
  projectId: string;
  taskId: string;
  worktreePath: string;
  prompt: string;
  agent: AgentConfig;
  permissionSnapshot: Record<ExecutionPermission, PermissionDecision>;
  verificationCommands: VerificationCommand[];
  signal: AbortSignal;
  /** 仅供旧 runCliAgent 的 {task} 占位符兼容。 */
  taskTitle?: string;
}

export interface HarnessExecutionResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  enforcement: Partial<Record<ExecutionPermission, EnforcementLevel>>;
  oauthUrl?: string;
  /** 兼容旧调用方的诊断字段。 */
  command: string;
  args: string[];
}

export interface HarnessExecutor {
  readonly id: string;
  execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult>;
}

export interface CliHarnessExecutorOptions {
  executorId?: string;
  managedWorktreePath: string;
  recorder: Recorder;
  toolLookup?: ToolLookup;
  terminationGraceMs?: number;
  terminationCleanupMs?: number;
  approvalBroker?: Pick<ApprovalBroker, 'request'>;
}

function validateManagedId(name: string, value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new Error(`${name} 不合法`);
  }
  return value;
}

interface ManagedWorktreeIdentity {
  path: string;
  device: number;
  inode: number;
}

function validateManagedWorktree(path: unknown): ManagedWorktreeIdentity {
  if (typeof path !== 'string' || !path.trim() || !isAbsolute(path)) {
    throw new Error('不是受管 worktree');
  }
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      throw new Error('受管 worktree 不能是符号链接');
    }
    const canonical = realpathSync(path);
    if (!statSync(canonical).isDirectory()) {
      throw new Error('不是受管 worktree');
    }
    return {
      path: canonical,
      device: stat.dev,
      inode: stat.ino,
    };
  } catch (error) {
    if (
      error instanceof Error
      && /受管 worktree/.test(error.message)
    ) {
      throw error;
    }
    throw new Error('不是受管 worktree', { cause: error });
  }
}

function validateTerminationGraceMs(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > 30_000
  ) {
    throw new Error('CLI 终止宽限期必须是 1 到 30000 之间的整数');
  }
  return value;
}

function validateTerminationCleanupMs(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > 30_000
  ) {
    throw new Error('CLI 终止清理期限必须是 1 到 30000 之间的整数');
  }
  return value;
}

function validateTimeoutMs(value: unknown): number {
  const timeoutMs = value === undefined ? MAX_TIMEOUT_MS : value;
  if (
    typeof timeoutMs !== 'number'
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1
    || timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error('timeoutMs 必须是 1 到 600000 之间的整数');
  }
  return timeoutMs;
}

function renderTemplateValue(value: string, quote: boolean): string {
  if (!quote) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function renderTemplate(
  template: string,
  variables: Record<string, string>,
): string {
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_]+)(?::(q|quote))?\s*\}\}|\{([a-zA-Z0-9_]+)(?::(q|quote))?\}/g,
    (
      match,
      doubleKey: string | undefined,
      doubleQuote: string | undefined,
      singleKey: string | undefined,
      singleQuote: string | undefined,
    ) => {
      const key = doubleKey ?? singleKey!;
      const fallback = doubleKey === undefined ? match : '';
      return renderTemplateValue(
        variables[key] ?? fallback,
        Boolean(doubleQuote ?? singleQuote),
      );
    },
  );
}

export function tokenizeArgs(value: string): string[] {
  const output: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote) {
      if (character === quote) {
        quote = null;
      } else if (character === '\\' && index + 1 < value.length) {
        current += value[++index];
      } else {
        current += character;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ' ' || character === '\t') {
      if (current) {
        output.push(current);
        current = '';
      }
    } else if (character === '\\' && index + 1 < value.length) {
      current += value[++index];
    } else {
      current += character;
    }
  }
  if (current) output.push(current);
  return output;
}

interface RenderedTemplateArg {
  value: string;
  templateToken: string;
  placeholders: readonly string[];
  purePlaceholder?: string;
}

const PURE_DOUBLE_PLACEHOLDER_RE =
  /^\{\{([a-zA-Z0-9_]+)(?::(?:q|quote))?\}\}$/;
const PURE_SINGLE_PLACEHOLDER_RE =
  /^\{([a-zA-Z0-9_]+)(?::(?:q|quote))?\}$/;
const TEMPLATE_PLACEHOLDER_RE =
  /\{\{\s*([a-zA-Z0-9_]+)(?::(?:q|quote))?\s*\}\}|\{([a-zA-Z0-9_]+)(?::(?:q|quote))?\}/g;

function renderArgsTemplate(
  template: string,
  variables: Record<string, string>,
): RenderedTemplateArg[] {
  return tokenizeArgs(template).map((templateToken) => {
    const pureMatch = PURE_DOUBLE_PLACEHOLDER_RE.exec(templateToken)
      ?? PURE_SINGLE_PLACEHOLDER_RE.exec(templateToken);
    const placeholders: string[] = [];
    const value = templateToken.replace(
      TEMPLATE_PLACEHOLDER_RE,
      (
        match,
        doubleKey: string | undefined,
        singleKey: string | undefined,
      ) => {
        const key = doubleKey ?? singleKey!;
        placeholders.push(key);
        return variables[key] ?? (doubleKey === undefined ? match : '');
      },
    );
    return {
      value,
      templateToken,
      placeholders,
      purePlaceholder: pureMatch?.[1],
    };
  });
}

function hasSafeWorkspaceSandbox(
  args: readonly RenderedTemplateArg[],
): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument.purePlaceholder === 'prompt') continue;
    if (
      (
        argument.templateToken === '--sandbox'
        || argument.templateToken === '-s'
      )
      && ['workspace-write', 'read-only'].includes(
        args[index + 1]?.value ?? '',
      )
      && args[index + 1]?.placeholders.length === 0
    ) {
      return true;
    }
    if (
      argument.placeholders.length === 0
      && (
        argument.templateToken === '--sandbox=workspace-write'
        || argument.templateToken === '--sandbox=read-only'
      )
    ) {
      return true;
    }
  }
  return false;
}

function rejectDirectoryOverride(argument: string): never {
  throw new Error(`拒绝 CLI 工作目录或额外目录覆盖参数: ${argument}`);
}

function validateDirectoryArgument(
  args: readonly RenderedTemplateArg[],
  index: number,
  cwd: string,
): void {
  const argument = args[index]!;
  if (argument.purePlaceholder === 'prompt') return;
  const separator = argument.value.indexOf('=');
  const flag = separator > 0
    ? argument.value.slice(0, separator)
    : argument.value;
  if (argument.value.startsWith('-C') && argument.value !== '-C') {
    rejectDirectoryOverride(argument.value);
  }
  if (!DIRECTORY_OVERRIDE_FLAGS.has(flag)) return;

  if (
    argument.templateToken === '--cwd={{cwd}}'
    && argument.value === `--cwd=${cwd}`
  ) {
    return;
  }
  const next = args[index + 1];
  if (
    separator < 0
    && (
      argument.templateToken === '--cwd'
      || argument.templateToken === '--cd'
      || argument.templateToken === '-C'
    )
    && next?.templateToken === '{{cwd}}'
    && next.value === cwd
  ) {
    return;
  }
  rejectDirectoryOverride(argument.value);
}

function assertSafeArgs(
  args: readonly RenderedTemplateArg[],
  cwd: string,
): void {
  for (let index = 0; index < args.length; index += 1) {
    const source = args[index]!;
    const argument = source.value;
    if (source.purePlaceholder === 'prompt') continue;
    validateDirectoryArgument(args, index, cwd);
    if (argument.startsWith('-s') && !argument.startsWith('--')) {
      if (argument !== '-s') {
        throw new Error(`拒绝 CLI sandbox 权限绕过参数: ${argument}`);
      }
    }
    const normalizedArgument = argument.startsWith('--')
      ? argument.toLowerCase()
      : argument;
    if (DANGEROUS_FLAGS.has(normalizedArgument)) {
      throw new Error(`拒绝 CLI sandbox 权限绕过参数: ${argument}`);
    }
    const separator = argument.indexOf('=');
    const rawFlag = separator > 0 ? argument.slice(0, separator) : argument;
    const flag = rawFlag.startsWith('--') ? rawFlag.toLowerCase() : rawFlag;
    const value = separator > 0
      ? argument.slice(separator + 1)
      : args[index + 1]?.value ?? '';
    const valueSource = separator > 0 ? source : args[index + 1];
    const templateFlag = separator > 0
      ? source.templateToken.slice(0, source.templateToken.indexOf('='))
      : source.templateToken;
    if (DANGEROUS_FLAGS.has(flag)) {
      if (source.placeholders.length > 0) {
        throw new Error(
          `拒绝把占位符嵌入危险 CLI option/value: ${source.templateToken}`,
        );
      }
      throw new Error(`拒绝 CLI sandbox 权限绕过参数: ${argument}`);
    }
    if (
      templateFlag.includes('{')
      && templateFlag.startsWith('-')
    ) {
      throw new Error(`拒绝把占位符嵌入危险 CLI option: ${source.templateToken}`);
    }
    if (
      SANDBOX_VALUE_FLAGS.has(flag)
      && valueSource?.placeholders.length
    ) {
      throw new Error(
        `拒绝把占位符嵌入危险 CLI option/value: ${source.templateToken}`,
      );
    }
    if (
      SANDBOX_VALUE_FLAGS.has(flag)
      && (
          value.toLowerCase() === 'danger-full-access'
          || value.replace(/[-_]/g, '').toLowerCase() === 'bypasspermissions'
        )
    ) {
      throw new Error(`拒绝 CLI sandbox 权限绕过参数: ${argument}`);
    }
  }
}

function normalizeArgs(
  toolName: string,
  renderedArgs: RenderedTemplateArg[],
  cwd: string,
): string[] {
  assertSafeArgs(renderedArgs, cwd);
  const args = renderedArgs.map((argument) => argument.value);
  if (
    toolName !== 'trae-cli'
    || hasSafeWorkspaceSandbox(renderedArgs)
  ) {
    return args;
  }
  return [...args, '--sandbox', 'workspace-write'];
}

function validatePermissionSnapshot(
  value: unknown,
): Record<ExecutionPermission, PermissionDecision> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('执行权限快照不合法');
  }
  const snapshot = Object.create(null) as Record<
    ExecutionPermission,
    PermissionDecision
  >;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new Error('执行权限快照不合法');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw new Error('执行权限快照不合法');
    }
    const permission = parseExecutionPermission(key);
    snapshot[permission] = parsePermissionDecision(descriptor.value);
  }
  for (const permission of REQUIRED_LAUNCH_PERMISSIONS) {
    if (snapshot[permission] === undefined) {
      throw new Error(`执行权限快照缺少 ${permission}`);
    }
  }
  return snapshot;
}

function enforcementFor(
  snapshot: Record<ExecutionPermission, PermissionDecision>,
): Partial<Record<ExecutionPermission, EnforcementLevel>> {
  const result = {} as Partial<
    Record<ExecutionPermission, EnforcementLevel>
  >;
  for (const permission of Object.keys(snapshot)) {
    const parsed = parseExecutionPermission(permission);
    result[parsed] = 'audited';
  }
  return result;
}

function validateTool(tool: StoredCustomTool | null, agent: AgentConfig): {
  tool: StoredCustomTool;
  config: CliToolConfig;
} {
  if (!tool) {
    throw new Error(
      `agent.cliTool="${agent.cliTool ?? ''}" 找不到对应的 CLI tool`
      + '(去「设置 → Tools」加一个 type=cli 的)',
    );
  }
  if (tool.type !== 'cli') {
    throw new Error(`tool "${tool.name}" 是 type=${tool.type},不是 cli`);
  }
  if (!tool.enabled) throw new Error(`tool "${tool.name}" 已被禁用`);
  const config = tool.config as CliToolConfig;
  if (
    typeof config.command !== 'string'
    || !config.command
    || typeof config.argsTemplate !== 'string'
  ) {
    throw new Error('CLI 配置不完整');
  }
  try {
    accessSync(config.command, constants.X_OK);
  } catch {
    throw new Error(`CLI 不存在或不可执行: ${config.command}`);
  }
  return { tool, config };
}

function inspectPath(path: string): {
  exists: boolean;
  isSymlink: boolean;
  mode: string;
  realpath: string;
  statError: string;
} {
  try {
    const stat = lstatSync(path);
    return {
      exists: true,
      isSymlink: stat.isSymbolicLink(),
      mode: `0${(stat.mode & 0o777).toString(8)}`,
      realpath: realpathSync(path),
      statError: '',
    };
  } catch (error) {
    return {
      exists: false,
      isSymlink: false,
      mode: '',
      realpath: '',
      statError: error instanceof Error ? error.message : String(error),
    };
  }
}

function formatSpawnDiagnostics(input: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  error: NodeJS.ErrnoException;
}): string {
  const commandInfo = inspectPath(input.command);
  const cwdInfo = inspectPath(input.cwd);
  const error = input.error as NodeJS.ErrnoException & { spawnargs?: string[] };
  return [
    'CLI 诊断:',
    `command: ${input.command}`,
    `commandExists: ${commandInfo.exists}`,
    `commandExecutable: ${commandInfo.exists ? (() => {
      try {
        accessSync(input.command, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    })() : false}`,
    `commandIsSymlink: ${commandInfo.isSymlink}`,
    `commandMode: ${commandInfo.mode || '<unknown>'}`,
    `commandRealpath: ${commandInfo.realpath || '<unresolved>'}`,
    `commandStatError: ${commandInfo.statError || '<none>'}`,
    `argsCount: ${input.args.length}`,
    `cwd: ${input.cwd}`,
    `cwdExists: ${cwdInfo.exists}`,
    `effectiveCwd: ${input.cwd}`,
    `PATH: ${input.env.PATH ?? ''}`,
    `HOME: ${input.env.HOME ?? ''}`,
    `SHELL: ${input.env.SHELL ?? ''}`,
    `platform: ${process.platform}`,
    `arch: ${process.arch}`,
    `execPath: ${process.execPath}`,
    `errorName: ${error.name}`,
    `errorCode: ${error.code ?? '<none>'}`,
    `errorErrno: ${error.errno ?? '<none>'}`,
    `errorSyscall: ${error.syscall ?? '<none>'}`,
    `errorPath: ${error.path ?? '<none>'}`,
    `errorSpawnargs: ${JSON.stringify(error.spawnargs ?? [])}`,
  ].join('\n');
}

function terminateProcessGroup(
  child: ChildProcess,
  processGroupId: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (!processGroupId) return;
  try {
    if (process.platform === 'win32') {
      child.kill(signal);
    } else {
      process.kill(-processGroupId, signal);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForProcessGroupTermination(
  processGroupId: number | undefined,
  cleanupDeadlineMs: number,
): Promise<void> {
  if (!processGroupId || process.platform === 'win32') return;
  const deadline = Date.now() + cleanupDeadlineMs;
  while (true) {
    try {
      process.kill(-processGroupId, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
      if (code !== 'EPERM') throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `CLI 进程组 ${processGroupId} 在清理期限内未终止`,
      );
    }
    await delay(PROCESS_GROUP_POLL_MS);
  }
}

function redactedConfiguredEnvironment(
  configured: Record<string, string> | undefined,
): Record<string, string> {
  const redacted: Record<string, string> = {};
  if (!configured) return redacted;
  for (const key of Object.keys(configured)) redacted[key] = '***';
  return redacted;
}

function redactKnownSecrets(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    redacted = redacted.split(secret).join('***');
  }
  return redacted;
}

function createStreamingRedactor(secrets: readonly string[]): {
  push(value: string): string;
  flush(): string;
} {
  let pending = '';
  const suffixLength = (value: string): number => {
    let keep = 0;
    for (const secret of secrets) {
      const maximum = Math.min(secret.length - 1, value.length);
      for (let length = maximum; length > keep; length -= 1) {
        if (value.endsWith(secret.slice(0, length))) {
          keep = length;
          break;
        }
      }
    }
    return keep;
  };
  return {
    push(value) {
      if (secrets.length === 0) return value;
      const combined = `${pending}${value}`;
      const keep = suffixLength(combined);
      const safe = keep === 0 ? combined : combined.slice(0, -keep);
      pending = keep === 0 ? '' : combined.slice(-keep);
      return redactKnownSecrets(safe, secrets);
    },
    flush() {
      const value = secrets.some((secret) => secret.startsWith(pending))
        ? (pending ? '***' : '')
        : redactKnownSecrets(pending, secrets);
      pending = '';
      return value;
    },
  };
}

export class CliHarnessExecutor implements HarnessExecutor {
  readonly id: string;

  private readonly managedWorktreePath: string;
  private readonly managedWorktreeDevice: number;
  private readonly managedWorktreeInode: number;
  private readonly recorder: Recorder;
  private readonly toolLookup: ToolLookup;
  private readonly terminationGraceMs: number;
  private readonly terminationCleanupMs: number;
  private readonly approvalBroker?: Pick<ApprovalBroker, 'request'>;

  constructor(options: CliHarnessExecutorOptions) {
    if (!options || typeof options !== 'object') {
      throw new Error('CLI Harness 配置不合法');
    }
    const managedWorktree = validateManagedWorktree(
      options.managedWorktreePath,
    );
    this.id = validateManagedId(
      'executorId',
      options.executorId ?? 'cli',
    );
    this.managedWorktreePath = managedWorktree.path;
    this.managedWorktreeDevice = managedWorktree.device;
    this.managedWorktreeInode = managedWorktree.inode;
    if (!options.recorder || typeof options.recorder.append !== 'function') {
      throw new Error('ExecutionRecorder 不合法');
    }
    this.recorder = options.recorder;
    this.toolLookup = options.toolLookup
      ?? ((name) => new CustomToolRepo().getByName(name));
    this.terminationGraceMs = validateTerminationGraceMs(
      options.terminationGraceMs === undefined
        ? DEFAULT_TERMINATION_GRACE_MS
        : options.terminationGraceMs,
    );
    this.terminationCleanupMs = validateTerminationCleanupMs(
      options.terminationCleanupMs === undefined
        ? DEFAULT_TERMINATION_CLEANUP_MS
        : options.terminationCleanupMs,
    );
    if (
      options.approvalBroker !== undefined
      && typeof options.approvalBroker?.request !== 'function'
    ) {
      throw new Error('ApprovalBroker 不合法');
    }
    this.approvalBroker = options.approvalBroker;
  }

  async execute(
    request: HarnessExecutionRequest,
  ): Promise<HarnessExecutionResult> {
    const start = Date.now();
    if (
      typeof request !== 'object'
      || request === null
      || Array.isArray(request)
    ) {
      throw new Error('CLI Harness 请求不合法');
    }
    validateManagedId('runId', request.runId);
    validateManagedId('projectId', request.projectId);
    validateManagedId('taskId', request.taskId);
    if (request.signal?.aborted) throw new Error('运行已取消');
    const worktree = validateManagedWorktree(request.worktreePath);
    if (
      request.worktreePath !== this.managedWorktreePath
      || worktree.path !== this.managedWorktreePath
    ) {
      throw new Error('不是受管 worktree');
    }
    if (
      worktree.device !== this.managedWorktreeDevice
      || worktree.inode !== this.managedWorktreeInode
    ) {
      throw new Error('受管 worktree 已变化');
    }
    const cwd = worktree.path;
    if (typeof request.prompt !== 'string') throw new Error('CLI prompt 必须是字符串');
    if (!Array.isArray(request.verificationCommands)) {
      throw new Error('验证命令必须是数组');
    }
    const snapshot = validatePermissionSnapshot(request.permissionSnapshot);
    for (const permission of REQUIRED_LAUNCH_PERMISSIONS) {
      const decision = snapshot[permission];
      if (decision === 'deny') {
        throw new Error(`权限 ${permission} 未授权，拒绝启动 CLI Harness`);
      }
      if (decision !== 'ask') continue;
      if (!this.approvalBroker) {
        throw new Error(
          `权限 ${permission} 需要授权，但未配置 ApprovalBroker`,
        );
      }
      const approvalInput: ApprovalRequestInput = {
        runId: request.runId,
        permission,
        operation: {
          runId: request.runId,
          executorId: this.id,
          permission,
        },
        expiresAt: Date.now() + APPROVAL_REQUEST_TTL_MS,
      };
      const approval = await this.approvalBroker.request(
        approvalInput,
        request.signal,
      );
      if (approval !== 'allow') {
        throw new Error(`权限 ${permission} 的授权被拒绝`);
      }
      if (request.signal.aborted) throw new Error('运行已取消');
    }
    const agent = request.agent;
    if (!agent || typeof agent !== 'object') throw new Error('Agent 配置不合法');
    const { tool, config } = validateTool(
      typeof agent.cliTool === 'string'
        ? this.toolLookup(agent.cliTool)
        : null,
      agent,
    );
    const timeoutMs = validateTimeoutMs(config.timeoutMs);
    const model = agent.cliModel;
    if (typeof model !== 'string' || !model.trim()) {
      throw new Error(`Agent '${agent.id}' 未选择 CLI 模型`);
    }
    const variables: Record<string, string> = {
      prompt: request.prompt,
      model,
      cwd,
      name: agent.name ?? agent.id,
      id: agent.id,
      task: request.taskTitle ?? request.taskId,
    };
    const args = normalizeArgs(
      tool.name,
      renderArgsTemplate(config.argsTemplate, variables),
      cwd,
    );
    const environment = buildCliEnvironment(config.env);
    const configuredSecrets = Array.from(new Set(
      Object.values(config.env ?? {}).filter((value) => value.length > 0),
    ));
      const enforcement = enforcementFor(snapshot);
    this.recorder.append(request.runId, 'command', {
      phase: 'started',
      executorId: this.id,
      taskId: request.taskId,
      command: config.command,
      args: args.map((argument) => (
        redactKnownSecrets(argument, configuredSecrets)
      )),
      cwd,
      configuredEnv: redactedConfiguredEnvironment(config.env),
      enforcement,
    });

    return new Promise<HarnessExecutionResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(config.command, args, {
          cwd,
          env: environment,
          detached: process.platform !== 'win32',
          stdio: config.stdinTemplate
            ? ['pipe', 'pipe', 'pipe']
            : ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        const cause = error as NodeJS.ErrnoException;
        const diagnostics = formatSpawnDiagnostics({
          command: config.command,
          args,
          cwd,
          env: environment,
          error: cause,
        });
        resolve({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: `spawn failed: ${cause.message}\n\n${diagnostics}`,
          durationMs: Date.now() - start,
          truncated: false,
          enforcement,
          command: config.command,
          args,
        });
        return;
      }
      const processGroupId = child.pid;

      let stdout = '';
      let stderr = '';
      let outputChars = 0;
      let truncated = false;
      let truncationRecorded = false;
      let oauthUrl: string | undefined;
      let stdoutUrlBuffer = '';
      let stderrUrlBuffer = '';
      let settled = false;
      let finishing = false;
      let recordingError: Error | undefined;
      let terminationPromise: Promise<void> | undefined;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      const outputRedactors = {
        stdout: createStreamingRedactor(configuredSecrets),
        stderr: createStreamingRedactor(configuredSecrets),
      };

      const record = (
        type: 'log' | 'command',
        payload: Record<string, unknown>,
      ): void => {
        if (recordingError) return;
        try {
          this.recorder.append(request.runId, type, payload);
        } catch (error) {
          recordingError = error instanceof Error
            ? error
            : new Error(String(error));
          terminate('recorder');
        }
      };

      const captureUrl = (
        stream: 'stdout' | 'stderr',
        text: string,
        final = false,
      ): void => {
        if (oauthUrl) return;
        const previous = stream === 'stdout'
          ? stdoutUrlBuffer
          : stderrUrlBuffer;
        const candidate = `${previous}${text}`;
        const match = URL_RE.exec(candidate);
        if (
          match
          && (final || match.index + match[0].length < candidate.length)
        ) {
          oauthUrl = match[0];
        }
        const tail = candidate.slice(-4_096);
        if (stream === 'stdout') stdoutUrlBuffer = tail;
        else stderrUrlBuffer = tail;
      };

      const append = (
        stream: 'stdout' | 'stderr',
        text: string,
      ): void => {
        if (!text) return;
        captureUrl(stream, text);
        const remaining = Math.max(0, MAX_HARNESS_OUTPUT_CHARS - outputChars);
        const accepted = text.slice(0, remaining);
        outputChars += accepted.length;
        if (stream === 'stdout') stdout += accepted;
        else stderr += accepted;
        const chunkTruncated = accepted.length < text.length;
        if (chunkTruncated) truncated = true;
        if (accepted) {
          const redacted = outputRedactors[stream].push(accepted);
          if (redacted) {
            record('log', {
              stream,
              text: redacted,
              truncated: chunkTruncated,
            });
          }
        } else if (chunkTruncated && !truncationRecorded) {
          truncationRecorded = true;
          record('log', {
            stream,
            text: '',
            truncated: true,
          });
        }
      };

      const terminate = (reason: 'abort' | 'timeout' | 'recorder'): void => {
        if (settled || terminationPromise) return;
        record('log', {
          stream: 'stderr',
          text: reason === 'timeout'
            ? 'CLI 执行超时，正在终止进程组'
            : reason === 'abort'
              ? 'CLI 执行已取消，正在终止进程组'
              : '执行事件记录失败，正在终止进程组',
          truncated: false,
        });
        terminateProcessGroup(child, processGroupId, 'SIGTERM');
        terminationPromise = (async () => {
          await delay(this.terminationGraceMs);
          terminateProcessGroup(child, processGroupId, 'SIGKILL');
          await waitForProcessGroupTermination(
            processGroupId,
            this.terminationCleanupMs,
          );
        })();
        void terminationPromise.catch(() => {
          // finish() 会将真实清理错误返回给 execute() 调用方。
        });
      };

      const abortHandler = () => terminate('abort');
      request.signal.addEventListener('abort', abortHandler, { once: true });
      if (request.signal.aborted) terminate('abort');
      const timeoutTimer = setTimeout(() => terminate('timeout'), timeoutMs);
      timeoutTimer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        append('stdout', stdoutDecoder.write(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        append('stderr', stderrDecoder.write(chunk));
      });
      child.stdin?.on('error', () => {
        // 进程提前退出时 stdin 可能 EPIPE，最终退出信息由 close 保留。
      });
      if (config.stdinTemplate) {
        child.stdin?.end(renderTemplate(config.stdinTemplate, variables));
      }

      const finish = async (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
        spawnError?: NodeJS.ErrnoException,
      ): Promise<void> => {
        if (settled || finishing) return;
        finishing = true;
        clearTimeout(timeoutTimer);
        request.signal.removeEventListener('abort', abortHandler);
        try {
          if (terminationPromise) await terminationPromise;
        } catch (error) {
          settled = true;
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        settled = true;
        append('stdout', stdoutDecoder.end());
        append('stderr', stderrDecoder.end());
        for (const stream of ['stdout', 'stderr'] as const) {
          const redactedTail = outputRedactors[stream].flush();
          if (redactedTail) {
            record('log', {
              stream,
              text: redactedTail,
              truncated: false,
            });
          }
        }
        captureUrl('stdout', '', true);
        captureUrl('stderr', '', true);
        if (spawnError) {
          const diagnostics = formatSpawnDiagnostics({
            command: config.command,
            args,
            cwd,
            env: environment,
            error: spawnError,
          });
          append(
            'stderr',
            `${stderr ? '\n' : ''}spawn failed: ${spawnError.message}`
              + `\n\n${diagnostics}`,
          );
        }
        if (recordingError) {
          const detail = `ExecutionRecorder 写入失败: ${recordingError.message}`;
          const remaining = Math.max(0, MAX_HARNESS_OUTPUT_CHARS - outputChars);
          stderr += `${stderr ? '\n' : ''}${detail}`.slice(0, remaining);
        }
        const durationMs = Date.now() - start;
        try {
          this.recorder.append(request.runId, 'command', {
            phase: 'finished',
            executorId: this.id,
            taskId: request.taskId,
            command: config.command,
            exitCode,
            signal,
            durationMs,
            truncated,
          });
        } catch {
          // 前一个 Recorder 错误已保留在 stderr，结束阶段不覆盖真实进程结果。
        }
        resolve({
          exitCode,
          signal,
          stdout,
          stderr,
          durationMs,
          truncated,
          enforcement,
          oauthUrl,
          command: config.command,
          args,
        });
      };

      child.once('error', (error) => {
        void finish(null, null, error as NodeJS.ErrnoException);
      });
      child.once('close', (exitCode, signal) => {
        void finish(exitCode, signal);
      });
    });
  }
}
