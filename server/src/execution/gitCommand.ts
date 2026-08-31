import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const MAX_GIT_TIMEOUT_MS = 300_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_GIT_BUFFER_BYTES = 64 * 1024 * 1024;
const OPTIONAL_GIT_ENV_KEYS = [
  'LANG',
  'LC_ALL',
  'TERM',
  'SSH_AUTH_SOCK',
  'GPG_TTY',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
] as const;
const MANAGED_GIT_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
] as const;

export interface GitCommandOptions {
  cwd: string;
  environment?: Readonly<NodeJS.ProcessEnv>;
  managedConfig?: boolean;
  maxBufferBytes?: number;
  timeoutMs?: number;
}

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
}

export function buildGitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME ?? process.cwd(),
    TMPDIR: process.env.TMPDIR ?? '/tmp',
  };
  for (const key of OPTIONAL_GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function buildManagedGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...buildGitEnvironment(),
    ...(process.env.GIT_CONFIG_GLOBAL === undefined
      ? {}
      : { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL }),
    ...(process.env.GIT_CONFIG_SYSTEM === undefined
      ? {}
      : { GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }),
  };
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

export class GitCommandError extends Error {
  readonly code: string | number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(cause: unknown) {
    const raw = typeof cause === 'object' && cause !== null ? cause : {};
    const code = Reflect.get(raw, 'code');
    const signal = Reflect.get(raw, 'signal');
    const stdout = outputText(Reflect.get(raw, 'stdout'));
    const stderr = outputText(Reflect.get(raw, 'stderr'));
    const detail = stderr.trim()
      || stdout.trim()
      || (cause instanceof Error ? cause.message : String(cause));
    super(`Git 命令执行失败: ${detail}`, { cause });
    this.name = 'GitCommandError';
    this.code = typeof code === 'string' || typeof code === 'number'
      ? code
      : null;
    this.signal = typeof signal === 'string'
      ? signal as NodeJS.Signals
      : null;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export async function runGit(
  args: string[],
  options: GitCommandOptions,
): Promise<GitCommandResult> {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new Error('Git 参数必须是字符串数组');
  }
  if (
    typeof options?.cwd !== 'string'
    || !options.cwd
    || (
      options.timeoutMs !== undefined
      && (
        !Number.isInteger(options.timeoutMs)
        || options.timeoutMs <= 0
          || options.timeoutMs > MAX_GIT_TIMEOUT_MS
      )
      )
      || (
        options.maxBufferBytes !== undefined
        && (
          !Number.isSafeInteger(options.maxBufferBytes)
          || options.maxBufferBytes <= 0
          || options.maxBufferBytes > MAX_GIT_BUFFER_BYTES
        )
      )
      || (
        options.managedConfig !== undefined
        && typeof options.managedConfig !== 'boolean'
      )
      || (
        options.environment !== undefined
        && (
          typeof options.environment !== 'object'
          || options.environment === null
          || Array.isArray(options.environment)
        )
    )
  ) {
    throw new Error('Git 执行参数不合法');
  }

  try {
    const { stdout, stderr } = await execFileAsync('git', [
        ...(options.managedConfig === false ? [] : MANAGED_GIT_CONFIG),
      ...args,
    ], {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES,
      encoding: 'buffer',
      env: options.environment ?? buildManagedGitEnvironment(),
    });
    return {
      stdout: outputText(stdout),
      stderr: outputText(stderr),
      stdoutBytes: Buffer.isBuffer(stdout)
        ? stdout.byteLength
        : Buffer.byteLength(String(stdout)),
      stderrBytes: Buffer.isBuffer(stderr)
        ? stderr.byteLength
        : Buffer.byteLength(String(stderr)),
    };
  } catch (cause) {
    throw new GitCommandError(cause);
  }
}
