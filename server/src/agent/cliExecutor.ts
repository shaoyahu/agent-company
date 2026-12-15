/**
 * 旧 CLI Agent 调用兼容层。
 *
 * 新执行链路应直接使用 CliHarnessExecutor；本函数只负责把旧 Task 输入适配为
 * 标准 Harness 请求，并将结构化结果投影回旧返回格式。
 */

import { realpathSync } from 'node:fs';
import {
  CliHarnessExecutor,
  type HarnessExecutionResult,
} from '../execution/harnessExecutor.js';
import {
  DEFAULT_PERMISSION_POLICY,
} from '../execution/permissionPolicy.js';
import type {
  ExecutionPermission,
  PermissionDecision,
} from '../execution/model.js';
import type { ExecutionRecorder } from '../execution/executionRecorder.js';
import type { AgentConfig, Task } from '../types/company.js';

export { tokenizeArgs } from '../execution/harnessExecutor.js';

export interface CliRunInput {
  agent: AgentConfig;
  task: Task;
  /** 兼容旧调用；新仓库执行链路必须传 RepositoryManager 创建的 worktree。 */
  projectDir?: string;
  modelOverride?: string;
  promptOverride?: string;
  signal?: AbortSignal;
}

export interface CliRunResult {
  success: boolean;
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  command: string;
  args: string[];
  durationMs: number;
  truncated: boolean;
  oauthUrl?: string;
}

const compatibilityRecorder: Pick<ExecutionRecorder, 'append'> = {
  append() {
    return {} as never;
  },
};

function compatibilityPermissions(): Record<
  ExecutionPermission,
  PermissionDecision
> {
  return {
    ...DEFAULT_PERMISSION_POLICY,
  } as Record<ExecutionPermission, PermissionDecision>;
}

function legacyOutput(result: HarnessExecutionResult): string {
  if (result.exitCode === 0 && result.signal === null) {
    return (result.stdout || result.stderr).slice(0, 50_000);
  }
  const status = result.signal
    ? `signal ${result.signal}`
    : `exit ${result.exitCode}`;
  return `${status}\n\nstdout:\n${result.stdout}\n\nstderr:\n${result.stderr}`
    .slice(0, 50_000);
}

export async function runCliAgent(input: CliRunInput): Promise<CliRunResult> {
  const start = Date.now();
  const requestedCwd = input.projectDir ?? process.cwd();
  let managedWorktreePath: string;
  try {
    managedWorktreePath = realpathSync(requestedCwd);
  } catch (error) {
    return {
      success: false,
      output: `projectDir 路径不合法: ${requestedCwd}`,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: null,
      signal: null,
      command: '',
      args: [],
      durationMs: Date.now() - start,
      truncated: false,
    };
  }

  const agent = input.modelOverride
    ? { ...input.agent, cliModel: input.modelOverride }
    : input.agent;
  const controller = input.signal ? null : new AbortController();
  const signal = input.signal ?? controller!.signal;

  try {
    const executor = new CliHarnessExecutor({
      managedWorktreePath,
      recorder: compatibilityRecorder,
    });
    const result = await executor.execute({
      runId: input.task.id,
      projectId: input.task.projectId || 'legacy-project',
      taskId: input.task.id,
      worktreePath: managedWorktreePath,
      prompt: input.promptOverride || input.task.prompt,
      agent,
      permissionSnapshot: compatibilityPermissions(),
      verificationCommands: [],
      signal,
      taskTitle: input.task.title,
    });
    return {
      success: result.exitCode === 0 && result.signal === null,
      output: legacyOutput(result),
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      signal: result.signal,
      command: result.command,
      args: result.args,
      durationMs: result.durationMs,
      truncated: result.truncated,
      oauthUrl: result.oauthUrl,
    };
  } catch (error) {
    const output = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      output,
      stdout: '',
      stderr: output,
      exitCode: null,
      signal: null,
      command: '',
      args: [],
      durationMs: Date.now() - start,
      truncated: false,
    };
  }
}
