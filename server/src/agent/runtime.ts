import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import type { LLMRegistry } from '../llm/registry.js';
import type { LLMMessage, StreamChunk, ToolCall, ChatResponse } from '../llm/types.js';
import { tools, type ToolContext, type ToolResult } from './tools.js';
import { getSkillsForAgent } from '../skills/scanner.js';
import { runCliAgent } from './cliExecutor.js';
import { discoverCliModels } from './cliModels.js';
import { CustomToolRepo } from '../store/customTools.js';
import {
  MessageRepo,
  TaskRepo,
  AgentStatusRepo,
  DeliverableRepo,
  ProjectRepo,
} from '../store/repository.js';
import { getDBPath } from '../store/db.js';
import {
  ExecutionRunRepo,
  RepositoryBindingRepo,
  type ExecutionRun,
  type RepositoryBinding,
} from '../store/execution.js';
import { ApprovalBroker } from '../execution/approvalBroker.js';
import { ArtifactStore } from '../execution/artifactStore.js';
import { ExecutionRecorder } from '../execution/executionRecorder.js';
import {
  ExecutionAlreadyRunningError,
  ExecutionService,
  type StartExecutionInput,
} from '../execution/executionService.js';
import { GitGuard } from '../execution/gitGuard.js';
import { CliHarnessExecutor } from '../execution/harnessExecutor.js';
import {
  parseExecutionPermission,
  type ExecutionPermission,
} from '../execution/model.js';
import { classifyToolPermission, PermissionPolicy } from '../execution/permissionPolicy.js';
import { RepositoryManager } from '../execution/repositoryManager.js';
import { normalizeVerificationCommands } from '../workflows/graph.js';
import type { AgentConfig, Deliverable, Task } from '../types/company.js';

function artifactCount(value: unknown): string {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? String(value)
    : '未知';
}

function isTerminalExecutionRun(run: ExecutionRun): boolean {
  return run.status === 'completed'
    || run.status === 'failed'
    || run.status === 'cancelled'
    || run.status === 'security_blocked';
}

function executionMigrationBlockedReason(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value.trim().slice(0, 2_000);
}

function isLocalExecutionPermission(permission: ExecutionPermission): boolean {
  return permission === 'workspace.read'
    || permission === 'workspace.write'
    || permission === 'command.general'
    || permission.startsWith('git.');
}

/**
 * Agent 运行时事件 - 推给前端 / 日志
 */
export type AgentEvent =
  | { type: 'text'; taskId: string; text: string }
  | { type: 'tool_call'; taskId: string; toolCall: ToolCall }
  | { type: 'tool_result'; taskId: string; toolCallId: string; result: ToolResult }
  | { type: 'message'; taskId: string; role: 'user' | 'assistant' | 'tool'; content: string }
  | { type: 'done'; taskId: string; result: TaskRunResult }
  | { type: 'error'; taskId: string; error: string };

export interface TaskRunResult {
  taskId: string;
  success: boolean;
  outputFiles: string[];
  outputSummary: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  executionRunId?: string;
  artifactIds?: string[];
  error?: string;
}

export interface AgentRuntimeExecutionDependencies {
  executionService: Pick<ExecutionService, 'start' | 'getByIdempotencyKey'>;
  repositoryManager: Pick<RepositoryManager, 'inspectRepository' | 'createIntegrationWorktree'>;
  artifacts: Pick<ArtifactStore, 'listByExecutionRunAndProject' | 'writeJson'>;
  repositoryBindings?: Pick<RepositoryBindingRepo, 'getByProject'>;
}

export interface AgentRuntimeOptions {
  thinking?: boolean;
  autoApprove?: 'always' | 'never' | 'prompt';
  authorize?: ToolContext['authorize'];
  suppressProjectMessages?: boolean;
  managerTask?: boolean;
}

/**
 * Agent 运行时
 *
 * 负责:
 * 1. 加载 agent config + LLM provider + tools
 * 2. chat loop: 调 LLM → 解析 tool calls → 执行 → 反馈 → 循环
 * 3. 把所有事件 push 给事件订阅者
 * 4. 把消息记录到 message repo(供 dashboard 展示)
 */
export class AgentRuntime {
  private subscribers = new Set<(e: AgentEvent) => void>();
  private messageRepo: MessageRepo;
  private taskRepo: TaskRepo;
  private statusRepo: AgentStatusRepo;
  private deliverableRepo: DeliverableRepo;
  private repositoryBindings: Pick<RepositoryBindingRepo, 'getByProject'>;
  private managedExecution?: AgentRuntimeExecutionDependencies;

  constructor(
    private llmRegistry: LLMRegistry,
    private companyRoot?: string,
    managedExecution?: AgentRuntimeExecutionDependencies,
  ) {
    this.messageRepo = new MessageRepo();
    this.taskRepo = new TaskRepo();
    this.statusRepo = new AgentStatusRepo();
    this.deliverableRepo = new DeliverableRepo();
    this.repositoryBindings = managedExecution?.repositoryBindings
      ?? new RepositoryBindingRepo();
    this.managedExecution = managedExecution;
  }

  subscribe(handler: (e: AgentEvent) => void): () => void {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }

  private emit(e: AgentEvent): void {
    for (const sub of this.subscribers) {
      try {
        sub(e);
      } catch (err) {
        console.error('[agent] subscriber error:', err);
      }
    }
  }

  /**
   * 跑一个任务
   * - task: 已创建的任务(包含 prompt, inputFiles 等)
   * - agent: 执行任务的 agent 配置
   * - projectDir: 任务工作目录(项目目录)
   * - channel: 消息发到哪个 channel
   */
  async runTask(
    task: Task,
    agent: AgentConfig,
    projectDir: string,
    channel: string = 'general',
    /**
     * 球球 review 2026-08-16:ChatInputBox 思考 + 授权开关真接
     * - thinking: 加 system prompt 指令(让 LLM 主动做 CoT)
     * - autoApprove: 'never' 时危险工具(bash / web_fetch / edit / write)直接返"老板拒绝"错误
     */
    opts: AgentRuntimeOptions = {},
  ): Promise<TaskRunResult> {
    const start = Date.now();
    const persistedBeforeClaim = this.taskRepo.get(task.id);
    if (!persistedBeforeClaim || persistedBeforeClaim.projectId !== task.projectId) {
      throw new Error(`任务“${task.id}”不存在或项目不匹配`);
    }
    const binding = this.repositoryBindings.getByProject(task.projectId);
    const migrationBlocked = binding
      ? undefined
      : executionMigrationBlockedReason(
          new ProjectRepo().get(task.projectId)?.metadata
            .executionMigrationBlockedReason,
        );
    const expectedAttempt = persistedBeforeClaim.attempts;
    const claimed = persistedBeforeClaim.status === 'pending'
      && this.taskRepo.claim(task.id, 'pending', expectedAttempt);
    const persistedTask = this.taskRepo.get(task.id);
    if (!persistedTask) throw new Error(`任务“${task.id}”不存在`);

    if (!claimed) {
      if (agent.executor === 'cli' && binding) {
        const observationAttempt = this.managedObservationAttempt(
          task,
          persistedBeforeClaim,
          persistedTask,
        );
        if (observationAttempt !== undefined) {
          const idempotencyKey = `task:${persistedTask.id}:attempt:${observationAttempt}`;
          const execution = this.executionDependencies(projectDir);
          const existingRun = execution.executionService
            .getByIdempotencyKey(idempotencyKey);
          if (existingRun && !isTerminalExecutionRun(existingRun)) {
            throw new ExecutionAlreadyRunningError(existingRun);
          }
          if (existingRun) {
            return this.projectManagedRun(
              persistedTask,
              agent,
              channel,
              existingRun,
              execution,
              0,
              observationAttempt,
              false,
              Date.now(),
              opts,
            );
          }
        }
      }
      if (persistedTask.status === 'done' || persistedTask.status === 'failed') {
        return this.persistedTaskResult(persistedTask);
      }
      if (persistedTask.status === 'running') {
        throw new ExecutionAlreadyRunningError({
          id: `task-${persistedTask.id}`,
          status: 'running',
        });
      }
      return this.persistedTaskResult(persistedTask);
    }

    this.statusRepo.setStatus(agent.id, 'busy', task.id);

    // 1. 写一条"开始"消息
    if (!opts.suppressProjectMessages) {
      this.messageRepo.create({
        id: randomUUID(),
        taskId: task.id,
        projectId: task.projectId,
        channel,
        fromId: agent.id,
        fromName: agent.name ?? agent.id,
        fromRole: `${agent.department} · ${agent.role}`,
        content: `📋 开始任务: ${task.title}`,
        type: 'system',
        mentions: [],
      });
    }

    try {
      // 已绑定仓库的 CLI 只能进入受管 ExecutionService；旧项目保留兼容入口。
      if (agent.executor === 'cli') {
        if (migrationBlocked) {
          throw new Error(
            `项目 Git 仓库迁移已阻断，拒绝执行 CLI/文件工具：${migrationBlocked}`,
          );
        }
        if (binding) {
          return await this.runManagedCliTask(
            task,
            agent,
            projectDir,
            channel,
            binding,
            expectedAttempt,
            true,
            opts,
          );
        }
        if (opts.managerTask) {
          throw new Error('主理人 CLI 任务必须先绑定 Git 仓库');
        }
        if (!agent.cliTool || !agent.cliModel) throw new Error(`Agent '${agent.id}' 未配置 CLI 工具或模型`);
        const cliTool = new CustomToolRepo().getByName(agent.cliTool);
        if (!cliTool) throw new Error(`CLI '${agent.cliTool}' 不存在`);
        const models = await discoverCliModels(cliTool);
        if (!models.available || !models.models.includes(agent.cliModel)) {
          throw new Error(models.error ?? `Agent '${agent.id}' 选择的 CLI 模型 '${agent.cliModel}' 当前不可用`);
        }
        const cliResult = await runCliAgent({ agent, task, projectDir });
        // 流式 emit 完整 output
        this.emit({ type: 'text', taskId: task.id, text: cliResult.output });
        // 写交付物:CLI 跑出的修改在 cwd(projectDir),由用户后续在 ProjectRepo 看
        // 这里不主动列文件
        const finalResult: TaskRunResult = {
          taskId: task.id,
          success: cliResult.success,
          outputFiles: [],
          outputSummary: cliResult.output.slice(0, 500),
          inputTokens: 0,
          outputTokens: 0,
          durationMs: cliResult.durationMs,
          // 球球 review:error 必须透出真实原因(cli 找不到 / 类型错 / 退出码)
          error: cliResult.success
            ? undefined
            : cliResult.exitCode !== null
              ? `exit ${cliResult.exitCode}: ${cliResult.output.slice(0, 200)}`
              : cliResult.output,
        };
        this.taskRepo.recordResult(task.id, {
          outputFiles: finalResult.outputFiles,
          outputSummary: finalResult.outputSummary,
          inputTokens: 0,
          outputTokens: 0,
          durationMs: finalResult.durationMs,
          error: finalResult.error,
            }, expectedAttempt);
        // 写"完成"消息
        if (!opts.suppressProjectMessages) {
          this.messageRepo.create({
            id: randomUUID(),
            taskId: task.id,
            projectId: task.projectId,
            channel,
            fromId: agent.id,
            fromName: agent.name ?? agent.id,
            fromRole: `${agent.department} · ${agent.role}`,
            content: finalResult.success
              ? `✅ 完成(${cliResult.command} exit 0,${cliResult.durationMs}ms)\n\n${finalResult.outputSummary}`
              : `❌ 失败: ${finalResult.error}`,
            type: 'system',
            mentions: [],
          });
        }
        this.statusRepo.setStatus(agent.id, 'idle');
        this.emit({ type: 'done', taskId: task.id, result: finalResult });
        return finalResult;
      }

      // executor=llm(默认):走 chat loop
      // 2. 构造 system prompt(把可用工具列出来)
      const toolDefs = tools.listForNames(agent.tools);
      const companyRoot = this.resolveCompanyRoot(projectDir);
      const systemPrompt = this.buildSystemPrompt(agent, toolDefs, companyRoot, opts);

      // 3. 构造 user message(task prompt + 输入文件)
      const userPrompt = await this.buildUserPrompt(task, projectDir);

      // 4. message history
      const messages: LLMMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

      // 5. chat loop
      const result = await this.chatLoop(
        messages,
        toolDefs,
        agent,
        task,
        projectDir,
        channel,
        opts,
        binding !== null,
        migrationBlocked,
      );

      // 6. 记录结果
      this.taskRepo.recordResult(task.id, {
        outputFiles: result.outputFiles,
        outputSummary: result.outputSummary,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: Date.now() - start,
        error: result.error,
          }, expectedAttempt);

      // 7. 写交付物
      for (const f of result.outputFiles) {
        this.deliverableRepo.create({
          id: randomUUID(),
          projectId: task.projectId,
          taskId: task.id,
          type: this.inferDeliverableType(f),
          path: f,
          metadata: {},
        });
      }

      // 8. 写"完成"消息
      if (!opts.suppressProjectMessages) {
        this.messageRepo.create({
          id: randomUUID(),
          taskId: task.id,
          projectId: task.projectId,
          channel,
          fromId: agent.id,
          fromName: agent.name ?? agent.id,
          fromRole: `${agent.department} · ${agent.role}`,
          content: result.success
            ? `✅ 完成: ${result.outputSummary || task.title}\n📁 产出: ${result.outputFiles.join(', ') || '(无文件)'}`
            : `❌ 失败: ${result.error}`,
          type: 'system',
          mentions: [],
        });
      }

      this.statusRepo.setStatus(agent.id, 'idle');

      this.emit({ type: 'done', taskId: task.id, result });
      return result;
    } catch (e: any) {
      if (e instanceof ExecutionAlreadyRunningError) {
        throw e;
      }
      const error = e.message ?? String(e);
      this.taskRepo.recordResult(task.id, {
        outputFiles: [],
        outputSummary: '',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Date.now() - start,
        error,
          }, expectedAttempt);
      this.statusRepo.setStatus(agent.id, 'idle');
      this.emit({ type: 'error', taskId: task.id, error });
      return {
        taskId: task.id,
        success: false,
        outputFiles: [],
        outputSummary: '',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Date.now() - start,
        error,
      };
    }
  }

  private buildSystemPrompt(agent: AgentConfig, toolDefs: any[], companyRoot?: string, opts: { thinking?: boolean; autoApprove?: 'always' | 'never' | 'prompt' } = {}): string {
    const toolsList = toolDefs
      .map((t) => `- **${t.name}**: ${t.description}`)
      .join('\n');

    // Skills:如果 agent 配了 skills,扫描本地 + 注入正文摘要
    let skillsSection = '';
    if (companyRoot && agent.skills && agent.skills.length > 0) {
      const skillBodies = getSkillsForAgent(companyRoot, agent.skills);
      if (skillBodies.length > 0) {
        skillsSection = `

# 启用的 Skills
你应该遵循以下 skill 的约定(完整文件可读 ~/.minimax/skills/<name>/SKILL.md):

${skillBodies
  .map(
    (s) => `## ${s.name}
${s.description ? `> ${s.description}\n` : ''}
${s.body}`,
  )
  .join('\n\n---\n\n')}`;
      }
    }

    // 球球 review 2026-08-16:思考 toggle 真接 — system prompt 加指令影响 LLM 行为
    const thinkingMode = opts.thinking !== false; // 默认 true
    const thinkingHint = thinkingMode
      ? '\n# 思考模式\n你在动手前先在脑里过一遍计划:任务要做什么、用什么工具、可能的边界。\n不要直接跳到执行 — 简单分步骤思考后再调工具。\n'
      : '\n# 直答模式\n不要思考,不要解释,直接给结论或直接调工具。\n简短精炼,1-2 句话回复。\n';

    // 球球 review 2026-08-16:授权 toggle 真接 — 在 system prompt 提示"危险工具需确认"语义
    const approveMode = opts.autoApprove ?? 'never';
    const approveHint = approveMode === 'never'
      ? '\n# 授权模式: 绝不执行\n当前老板设了"从不授权" — 你可以读取(read/list_files/glob/grep),但任何"修改/执行"工具(edit/write/bash/web_fetch)都不要调,直接告知用户需要老板同意。\n'
      : approveMode === 'prompt'
        ? '\n# 授权模式: 每次询问\n当前运行环境无法接收逐次确认。你可以读取(read/list_files/glob/grep)，但不得调用修改、执行或联网工具；请说明需要用户确认的操作。\n'
        : '';  // 'always' 模式不加额外提示,跟以前一样

    return `${agent.systemPrompt}

# 你的身份
- 名字: ${agent.name ?? agent.id}
- 部门: ${agent.department}${agent.team ? ` / ${agent.team}` : ''}
- 角色: ${agent.role}

# 工作方式
1. 阅读任务,理解目标
2. 必要时用工具探索环境(read/list_files/glob/grep)
3. 写文件/执行命令完成任务
4. 完成后用一句话总结你做了什么(用 final_summary tool 或者直接说)

# 可用工具
${toolsList}
${skillsSection}
${thinkingHint}${approveHint}
# 输出要求
- 中文回复
- 简短精炼,不啰嗦
- 工具调用要果断,别问无关问题
`;
  }

  private async buildUserPrompt(task: Task, projectDir: string): Promise<string> {
    const parts: string[] = [];
    parts.push(`# 任务: ${task.title}\n${task.prompt}`);

    if (task.inputFiles.length > 0) {
      parts.push(`\n# 输入文件(你可以用 read tool 查看)\n${task.inputFiles.map((f) => `- ${f}`).join('\n')}`);
    }

    parts.push(`\n# 工作目录\n${projectDir}\n所有写操作都相对于此目录。`);

    return parts.join('\n');
  }

  private async chatLoop(
    messages: LLMMessage[],
    toolDefs: any[],
    agent: AgentConfig,
    task: Task,
    projectDir: string,
    channel: string,
    opts: AgentRuntimeOptions = {},
    managedRepositoryBound = false,
    migrationBlocked?: string,
  ): Promise<TaskRunResult> {
    const maxIterations = 30; // 防死循环
    let totalInTokens = 0;
    let totalOutTokens = 0;
    const producedFiles = new Set<string>();
    let finalSummary = '';
    const autoApprove = opts.autoApprove ?? 'never';
    const externalAuthorize = opts.authorize;
    const ctx: ToolContext = {
      cwd: projectDir,
      companyRoot: this.resolveCompanyRoot(projectDir),
      projectId: task.projectId,
      agentId: agent.id,
      taskId: task.id,
      authorize: externalAuthorize ?? (async (permission) => {
        if (managedRepositoryBound) return 'deny';
        return autoApprove === 'always' || permission === 'workspace.read'
          ? 'allow'
          : 'deny';
      }),
    };

    for (let i = 0; i < maxIterations; i++) {
      // 调 LLM
      // 球球要求"完全不要 mock,走不通就报错"——之前的 getOrMock 会在 agent.llm
      // 找不到或类型是 mock 时静默 fallback,导致任务跑出"假装成功"的内容。
      // 现在改成显式:agent 启动前必须配好真实 LLM,否则直接抛错。
      const provider = this.llmRegistry.get(agent.llm);
      if (!provider) {
        throw new Error(
          `Agent "${agent.name}" 引用了不可用的 LLM "${agent.llm}"。` +
          `请在「设置 → LLM」里加一个 provider,然后把 agent 的 LLM 字段改成真实 provider id。`,
        );
      }
      let response: ChatResponse;
      try {
        response = await provider.chat({
          messages,
          tools: toolDefs,
          metadata: { agentId: agent.id, taskId: task.id },
        });
      } catch (e: any) {
        return {
          taskId: task.id,
          success: false,
          outputFiles: [...producedFiles],
          outputSummary: finalSummary,
          inputTokens: totalInTokens,
          outputTokens: totalOutTokens,
          durationMs: 0,
          error: `LLM call failed: ${e.message}`,
        };
      }

      totalInTokens += response.usage.inputTokens;
      totalOutTokens += response.usage.outputTokens;

      // 把 assistant 消息加进 history
      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
      });

      // 推送文本
      if (response.text) {
        this.emit({ type: 'text', taskId: task.id, text: response.text });
        if (!opts.suppressProjectMessages) {
          this.messageRepo.create({
            id: randomUUID(),
            taskId: task.id,
            projectId: task.projectId,
            channel,
            fromId: agent.id,
            fromName: agent.name ?? agent.id,
            fromRole: `${agent.department} · ${agent.role}`,
            content: response.text,
            type: 'message',
            mentions: [],
          });
        }
        // 检测"总结"标识
        const sumMatch = response.text.match(/\[SUMMARY\]([\s\S]*?)\[\/SUMMARY\]/);
        if (sumMatch) finalSummary = sumMatch[1]!.trim();
      }

      // 没有 tool call → 结束
      if (response.toolCalls.length === 0 || response.stopReason === 'end_turn') {
        if (!finalSummary && response.text) {
          finalSummary = response.text.slice(0, 300);
        }
        break;
      }

      // 执行 tool calls
      const toolResults: { id: string; result: ToolResult }[] = [];
      for (const tc of response.toolCalls) {
        this.emit({ type: 'tool_call', taskId: task.id, toolCall: tc });
        if (!opts.suppressProjectMessages) {
          this.messageRepo.create({
            id: randomUUID(),
            taskId: task.id,
            projectId: task.projectId,
            channel,
            fromId: agent.id,
            fromName: agent.name ?? agent.id,
            fromRole: `${agent.department} · ${agent.role}`,
            content: `${tc.name}(${JSON.stringify(tc.input).slice(0, 200)})`,
            type: 'tool',
            toolName: tc.name,
            toolInput: tc.input,
            mentions: [],
          });
        }

        const canonicalName = tools.resolveName(tc.name);
        const handler = tools.get(canonicalName);
        if (!handler) {
          const result: ToolResult = {
            success: false,
            output: `未知工具权限映射，拒绝执行工具 ${tc.name}`,
          };
          toolResults.push({ id: tc.id, result });
          this.emit({ type: 'tool_result', taskId: task.id, toolCallId: tc.id, result });
          continue;
        }

        let permission: ExecutionPermission;
        try {
          permission = this.toolPermission(
            canonicalName,
            tc.input,
            externalAuthorize === undefined,
          );
        } catch (error) {
          const result: ToolResult = {
            success: false,
            output: error instanceof Error ? error.message : String(error),
          };
          toolResults.push({ id: tc.id, result });
          this.emit({ type: 'tool_result', taskId: task.id, toolCallId: tc.id, result });
          continue;
        }
        if (
          migrationBlocked
          && isLocalExecutionPermission(permission)
        ) {
          const result: ToolResult = {
            success: false,
            output: `项目 Git 仓库迁移已阻断，拒绝执行 CLI/文件工具：${migrationBlocked}`,
          };
          toolResults.push({ id: tc.id, result });
          this.emit({
            type: 'tool_result',
            taskId: task.id,
            toolCallId: tc.id,
            result,
          });
          continue;
        }
        const decision = await ctx.authorize!(permission, {
          toolName: canonicalName,
          input: tc.input,
        });
        if (decision !== 'allow') {
          const result: ToolResult = {
            success: false,
            output: managedRepositoryBound && externalAuthorize === undefined
              ? `项目已绑定 Git 仓库，但未注入 Broker-backed 授权器，拒绝执行工具 ${tc.name}`
              : externalAuthorize
              ? decision === 'deny'
                ? `权限 ${permission} 已禁止`
                : `权限 ${permission} 的授权尚未完成`
              : autoApprove === 'prompt'
                ? `🚫 当前运行环境无法处理逐次确认，拒绝执行危险工具 ${tc.name}。请由用户显式改为“始终授权”后重试。`
                : `🚫 老板设了"从不授权",拒绝执行危险工具 ${tc.name}。请由用户显式改为“始终授权”后重试。`,
          };
          toolResults.push({ id: tc.id, result });
          this.emit({ type: 'tool_result', taskId: task.id, toolCallId: tc.id, result });
          continue;
          }
        let result: ToolResult;
        try {
          result = await handler(tc.input, ctx);
        } catch (e: any) {
          result = { success: false, output: e.message };
        }
        if (result.producedFiles) {
          for (const f of result.producedFiles) producedFiles.add(f);
        }
        toolResults.push({ id: tc.id, result });
        this.emit({ type: 'tool_result', taskId: task.id, toolCallId: tc.id, result });
        if (!opts.suppressProjectMessages) {
          this.messageRepo.create({
            id: randomUUID(),
            taskId: task.id,
            projectId: task.projectId,
            channel,
            fromId: 'tool',
            fromName: tc.name,
            content: result.output.slice(0, 5000),
            type: 'tool',
            toolName: tc.name,
            mentions: [],
          });
        }
      }

      // 反馈给 LLM
      for (const tr of toolResults) {
        messages.push({
          role: 'tool',
          toolCallId: tr.id,
          content: tr.result.output,
        });
      }
    }

    return {
      taskId: task.id,
      success: true,
      outputFiles: [...producedFiles],
      outputSummary: finalSummary || '任务完成(无总结)',
      inputTokens: totalInTokens,
      outputTokens: totalOutTokens,
      durationMs: 0,
    };
  }

  private managedObservationAttempt(
    snapshot: Task,
    beforeClaim: Task,
    current: Task,
  ): number | undefined {
    if (current.status === 'running') {
      return beforeClaim.status === 'pending'
        ? beforeClaim.attempts
        : current.attempts;
    }
    if (current.status !== 'done' && current.status !== 'failed') {
      return undefined;
    }
    if (beforeClaim.status === 'pending') {
      const expectedAttempts = current.status === 'failed'
        ? beforeClaim.attempts + 1
        : beforeClaim.attempts;
      return current.attempts === expectedAttempts
        ? beforeClaim.attempts
        : undefined;
    }
    if (snapshot.status !== 'pending') return undefined;
    const expectedAttempts = current.status === 'failed'
      ? snapshot.attempts + 1
      : snapshot.attempts;
    return current.attempts === expectedAttempts
      ? snapshot.attempts
      : undefined;
  }

  private persistedTaskResult(task: Task): TaskRunResult {
    return {
      taskId: task.id,
      success: task.status === 'done',
      outputFiles: task.outputFiles,
      outputSummary: task.outputSummary ?? '',
      inputTokens: task.cost.inputTokens,
      outputTokens: task.cost.outputTokens,
      durationMs: task.cost.durationMs,
      artifactIds: task.outputFiles
        .filter((path) => path.startsWith('artifact:') && path.length > 'artifact:'.length)
        .map((path) => path.slice('artifact:'.length)),
      error: task.status === 'done'
        ? undefined
        : task.error ?? `任务状态为 ${task.status}`,
    };
  }

  private async runManagedCliTask(
    task: Task,
    agent: AgentConfig,
    projectDir: string,
    channel: string,
    binding: RepositoryBinding,
    executionAttempt: number,
    ownsClaim: boolean,
    opts: AgentRuntimeOptions,
  ): Promise<TaskRunResult> {
    if (!agent.cliTool || !agent.cliModel) {
      throw new Error(`Agent '${agent.id}' 未配置 CLI 工具或模型`);
    }
    const cliTool = new CustomToolRepo().getByName(agent.cliTool);
    if (!cliTool || cliTool.type !== 'cli' || !cliTool.enabled) {
      throw new Error(`CLI '${agent.cliTool}' 不存在或不可用`);
    }
    const persistedTask = this.taskRepo.get(task.id);
    if (!persistedTask || persistedTask.projectId !== task.projectId) {
      throw new Error(`任务“${task.id}”不存在或项目不匹配`);
    }
    const project = new ProjectRepo().get(task.projectId);
    if (!project) throw new Error(`项目“${task.projectId}”不存在`);
    let workflowNodeId: string | undefined;
    let verificationCommands: StartExecutionInput['verificationCommands'];
    if (opts.managerTask) {
      if (project.metadata.mode !== 'manager') {
        throw new Error('主理人任务执行上下文与项目模式不匹配');
      }
      verificationCommands = [];
    } else {
      if (!persistedTask.workflowNodeId) {
        throw new Error('受管 CLI 任务缺少工作流节点');
      }
      const snapshot = project.metadata.workflowSnapshot;
      if (
        typeof snapshot !== 'object'
        || snapshot === null
        || !Array.isArray(Reflect.get(snapshot, 'nodes'))
      ) {
        throw new Error('受管 CLI 任务缺少持久化工作流配置');
      }
      const node = (Reflect.get(snapshot, 'nodes') as unknown[]).find((item) => (
        typeof item === 'object'
        && item !== null
        && Reflect.get(item, 'id') === persistedTask.workflowNodeId
        && Reflect.get(item, 'type') === 'stage'
      ));
      if (!node) {
        throw new Error(`受管 CLI 任务找不到工作流节点“${persistedTask.workflowNodeId}”`);
      }
      const normalizedVerificationCommands = normalizeVerificationCommands(
        Reflect.get(node, 'verificationCommands'),
      );
      if (!normalizedVerificationCommands) {
        throw new Error(`工作流节点“${persistedTask.workflowNodeId}”未配置验证命令`);
      }
      verificationCommands = normalizedVerificationCommands;
      workflowNodeId = persistedTask.workflowNodeId;
    }

    const execution = this.executionDependencies(projectDir);
    const inspected = await execution.repositoryManager.inspectRepository(
      binding.repositoryRoot,
    );
    if (
      inspected.root !== binding.repositoryRoot
      || inspected.identity !== binding.repositoryIdentity
    ) {
      throw new Error('项目 Git 仓库绑定已变化');
    }
    const input: StartExecutionInput = {
      projectId: persistedTask.projectId,
      workflowNodeId,
      task: persistedTask,
      agent,
      executorId: cliTool.id,
      idempotencyKey: `task:${persistedTask.id}:attempt:${executionAttempt}`,
      baseCommit: inspected.head,
      prompt: persistedTask.prompt,
      verificationCommands,
    };
    const startedAt = Date.now();
    const run = await execution.executionService.start(input);
    return this.projectManagedRun(
      persistedTask,
      agent,
      channel,
      run,
      execution,
      verificationCommands.length,
      executionAttempt,
      ownsClaim,
      startedAt,
      opts,
    );
  }

  private async projectManagedRun(
    task: Task,
    agent: AgentConfig,
    channel: string,
    run: ExecutionRun,
    execution: AgentRuntimeExecutionDependencies,
    verificationCommandCount: number,
    executionAttempt: number,
    ownsClaim: boolean,
    observedAt: number,
    opts: AgentRuntimeOptions,
  ): Promise<TaskRunResult> {
    let artifacts = execution.artifacts
      .listByExecutionRunAndProject(task.projectId, run.id)
      .filter((artifact) => (
        artifact.type === 'git_diff' || artifact.type === 'test_report'
      ));
    const success = run.status === 'completed';
    if (
      ownsClaim
      && !success
      && !artifacts.some((artifact) => artifact.type === 'test_report')
    ) {
      const failureSummary = run.error ?? `受管执行状态为 ${run.status}`;
      const failureReport = await execution.artifacts.writeJson({
        projectId: task.projectId,
        executionRunId: run.id,
        type: 'test_report',
        fileName: 'test-report.json',
        value: {
          status: 'failed',
          failureSummary,
        },
        metadata: {
          taskId: task.id,
          status: 'failed',
          failureSummary,
          verificationCommandCount,
        },
      });
      artifacts = [...artifacts, failureReport];
    }
    const outputSummary = this.managedArtifactSummary(artifacts);
    const result: TaskRunResult = {
      taskId: task.id,
      success,
      outputFiles: artifacts.map((artifact) => `artifact:${artifact.id}`),
      outputSummary,
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Math.max(0, (run.completedAt ?? Date.now()) - (run.startedAt ?? observedAt)),
      executionRunId: run.id,
      artifactIds: artifacts.map((artifact) => artifact.id),
      error: success ? undefined : run.error ?? `受管执行状态为 ${run.status}`,
    };
    const finalized = this.taskRepo.recordResult(task.id, {
      outputFiles: result.outputFiles,
      outputSummary: result.outputSummary,
      inputTokens: 0,
      outputTokens: 0,
      durationMs: result.durationMs,
      error: result.error,
    }, executionAttempt);
    if (finalized) {
      if (!opts.suppressProjectMessages) {
        this.messageRepo.create({
          id: randomUUID(),
          taskId: task.id,
          projectId: task.projectId,
          channel,
          fromId: agent.id,
          fromName: agent.name ?? agent.id,
          fromRole: `${agent.department} · ${agent.role}`,
          content: success
            ? `✅ 受管执行完成\n\n${outputSummary}`
            : `❌ 受管执行失败: ${result.error}`,
          type: 'system',
          mentions: [],
        });
      }
      this.statusRepo.setStatus(agent.id, 'idle');
      this.emit({ type: 'done', taskId: task.id, result });
    }
    return result;
  }

  private executionDependencies(projectDir: string): AgentRuntimeExecutionDependencies {
    if (this.managedExecution) return this.managedExecution;
    const bindings = new RepositoryBindingRepo();
    const runs = new ExecutionRunRepo();
    const repositoryManager = new RepositoryManager({
      dataDir: dirname(getDBPath()),
      bindings,
      runs,
    });
    const permissionPolicy = new PermissionPolicy();
    const approvalBroker = new ApprovalBroker({ runs });
    const recorder = new ExecutionRecorder();
    const artifacts = new ArtifactStore({
      companyRoot: this.resolveCompanyRoot(projectDir),
    });
    const gitGuard = new GitGuard({ artifacts, recorder });
    const executionService = new ExecutionService({
      runs,
      bindings,
      repositoryManager,
      permissionPolicy,
      approvalBroker,
      recorder,
      artifacts,
      gitGuard,
      createExecutor: ({ executorId, worktreePath }) => new CliHarnessExecutor({
        executorId,
        managedWorktreePath: worktreePath,
        recorder,
        approvalBroker,
      }),
    });
    this.managedExecution = {
      executionService,
      repositoryManager,
      artifacts,
      repositoryBindings: bindings,
    };
    return this.managedExecution;
  }

  private toolPermission(
    toolName: string,
    input: Record<string, unknown>,
    allowLegacyRegisteredTool: boolean,
  ): ExecutionPermission {
    try {
      return classifyToolPermission(toolName, input);
    } catch (error) {
      const customTool = new CustomToolRepo().getByName(toolName);
      if (customTool?.type === 'http') {
        return parseExecutionPermission(`connector.invoke:${customTool.id}`);
      }
      if (customTool?.type === 'prompt') return 'workspace.read';
      if (customTool?.type === 'cli') {
        throw new Error(`CLI 工具“${toolName}”只能通过受管 Executor 执行`);
      }
      if (allowLegacyRegisteredTool) return 'workspace.read';
      throw error;
    }
  }

  private managedArtifactSummary(artifacts: Deliverable[]): string {
    if (artifacts.length === 0) return '受管执行完成（无代码变更 Artifact）';
    return artifacts.slice(0, 8).map((artifact) => {
      if (artifact.type === 'git_diff') {
        return `【代码变更】\nArtifact: git_diff\nID: ${artifact.id}\n文件: ${artifact.path.slice(0, 300)}\n摘要: 文件数: ${artifactCount(artifact.metadata.changedFileCount)}，新增: ${artifactCount(artifact.metadata.additions)}，删除: ${artifactCount(artifact.metadata.deletions)}`;
      }
      const failed = artifact.metadata.status === 'failed';
      const failureSummary = typeof artifact.metadata.failureSummary === 'string'
        && artifact.metadata.failureSummary.trim() !== ''
        ? artifact.metadata.failureSummary.slice(0, 300)
        : '未提供';
      return `【测试报告】\nArtifact: test_report\nID: ${artifact.id}\n文件: ${artifact.path.slice(0, 300)}\n状态: ${failed ? '失败' : '通过'}${failed ? `\n失败摘要: ${failureSummary}` : ''}`;
    }).join('\n\n').slice(0, 4_000);
  }

  private resolveCompanyRoot(projectDir: string): string {
    return this.companyRoot ?? resolve(projectDir, '..', '..');
  }

  private inferDeliverableType(path: string): 'prd' | 'design' | 'code' | 'test' | 'doc' | 'video' | 'audio' | 'image' | 'other' {
    if (path.includes('prd') || path.endsWith('prd.md')) return 'prd';
    if (path.includes('design') || path.match(/\.(png|jpg|jpeg|fig|sketch)$/i)) return 'design';
    if (path.includes('test') || path.match(/test|spec/i)) return 'test';
    if (path.match(/\.(ts|tsx|js|jsx|py|go|rs|java|cpp|c|h)$/)) return 'code';
    if (path.match(/\.(mp4|mov|avi)$/i)) return 'video';
    if (path.match(/\.(mp3|wav|flac)$/i)) return 'audio';
    if (path.match(/\.(md|txt|rst)$/i)) return 'doc';
    return 'other';
  }
}
