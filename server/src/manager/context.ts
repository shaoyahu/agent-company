import type {
  AgentConfig,
  ChatMessage,
  Deliverable,
  Project,
  Task,
} from '../types/company.js';

const MAX_CONTEXT_CHARS = 60_000;
const MAX_MESSAGES = 80;
const MAX_TASK_TEXT = 4_000;
const MAX_ARTIFACTS = 40;
const MAX_SHORT_TEXT = 1_000;
const EMPTY_JOB_DESCRIPTION = '未设置岗位说明。';
const HOSTILE_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export interface ManagerPersona {
  id: string;
  name: string;
  department: string;
  team?: string;
  role: AgentConfig['role'];
  description: string;
  systemPrompt: string;
  executor: NonNullable<AgentConfig['executor']>;
  tools: string[];
  skills: string[];
  maxConcurrent: number;
}

export type ManagerProfile = Omit<
  ManagerPersona,
  'tools' | 'skills' | 'maxConcurrent'
>;

export interface ManagerTaskSummary {
  id: string;
  phase: string;
  department: string;
  assignee: string;
  title: string;
  prompt: string;
  status: Task['status'];
  outputSummary?: string;
  dependsOn: string[];
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

export interface ManagerMessageSummary {
  id: string;
  taskId?: string;
  channel: string;
  fromId: string;
  fromName: string;
  fromRole?: string;
  content: string;
  type: ChatMessage['type'];
  mentions: string[];
  createdAt: number;
}

export interface ManagerArtifactInput {
  id: string;
  type: Deliverable['type'];
  path: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface ManagerArtifactSummary extends ManagerArtifactInput {}

export interface ManagerContext {
  project: {
    id: string;
    title: string;
    description: string;
    status: Project['status'];
    phase: string;
  };
  revision: number;
  manager: ManagerProfile;
  candidates: ManagerPersona[];
  tasks: ManagerTaskSummary[];
  messages: ManagerMessageSummary[];
  artifacts: ManagerArtifactSummary[];
}

export interface ManagerContextInput {
  project: Project;
  manager: AgentConfig;
  agents: AgentConfig[];
  tasks: Task[];
  messages: ChatMessage[];
  artifacts: ManagerArtifactInput[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bounded(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function boundedStrings(values: unknown, limit = MAX_SHORT_TEXT): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value): value is string => typeof value === 'string')
    .map(value => bounded(value, limit));
}

function stableChronological<T extends { createdAt: number }>(values: T[]): T[] {
  return values
    .map((value, index) => ({ value, index }))
    .sort((left, right) =>
      left.value.createdAt - right.value.createdAt || left.index - right.index)
    .map(item => item.value);
}

function persona(agent: AgentConfig): ManagerPersona {
  return {
    id: bounded(agent.id, MAX_SHORT_TEXT),
    name: bounded(agent.name, MAX_SHORT_TEXT),
    department: bounded(agent.department, MAX_SHORT_TEXT),
    ...(agent.team ? { team: bounded(agent.team, MAX_SHORT_TEXT) } : {}),
    role: agent.role,
    description: bounded(agent.description, MAX_TASK_TEXT),
    systemPrompt: bounded(agent.systemPrompt, MAX_TASK_TEXT),
    executor: agent.executor ?? 'llm',
    tools: boundedStrings(agent.tools),
    skills: boundedStrings(agent.skills),
    maxConcurrent: agent.maxConcurrent ?? 1,
  };
}

function managerProfile(agent: AgentConfig): ManagerProfile {
  const { tools: _tools, skills: _skills, maxConcurrent: _maxConcurrent, ...profile } =
    persona(agent);
  return profile;
}

function taskSummary(value: Task): ManagerTaskSummary {
  return {
    id: bounded(value.id, MAX_SHORT_TEXT),
    phase: bounded(value.phase, MAX_SHORT_TEXT),
    department: bounded(value.department, MAX_SHORT_TEXT),
    assignee: bounded(value.assignee, MAX_SHORT_TEXT),
    title: bounded(value.title, MAX_TASK_TEXT),
    prompt: bounded(value.prompt, MAX_TASK_TEXT),
    status: value.status,
    ...(value.outputSummary !== undefined
      ? { outputSummary: bounded(value.outputSummary, MAX_TASK_TEXT) }
      : {}),
    dependsOn: boundedStrings(value.dependsOn),
    attempts: value.attempts,
    maxAttempts: value.maxAttempts,
    createdAt: value.createdAt,
    ...(value.startedAt !== undefined ? { startedAt: value.startedAt } : {}),
    ...(value.finishedAt !== undefined ? { finishedAt: value.finishedAt } : {}),
    ...(value.error !== undefined
      ? { error: bounded(value.error, MAX_TASK_TEXT) }
      : {}),
  };
}

function messageSummary(value: ChatMessage): ManagerMessageSummary {
  return {
    id: bounded(value.id, MAX_SHORT_TEXT),
    ...(value.taskId ? { taskId: bounded(value.taskId, MAX_SHORT_TEXT) } : {}),
    channel: bounded(value.channel, MAX_SHORT_TEXT),
    fromId: bounded(value.fromId, MAX_SHORT_TEXT),
    fromName: bounded(value.fromName, MAX_SHORT_TEXT),
    ...(value.fromRole
      ? { fromRole: bounded(value.fromRole, MAX_SHORT_TEXT) }
      : {}),
    content: bounded(value.content, MAX_TASK_TEXT),
    type: value.type,
    mentions: boundedStrings(value.mentions),
    createdAt: value.createdAt,
  };
}

function safeMetadata(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  try {
    const json = JSON.stringify(value);
    if (json.length > MAX_TASK_TEXT) {
      return { summary: json.slice(0, MAX_TASK_TEXT) };
    }
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function artifactSummary(value: ManagerArtifactInput): ManagerArtifactSummary {
  return {
    id: bounded(value.id, MAX_SHORT_TEXT),
    type: value.type,
    path: bounded(value.path, MAX_TASK_TEXT),
    ...(value.mimeType
      ? { mimeType: bounded(value.mimeType, MAX_SHORT_TEXT) }
      : {}),
    ...(value.sizeBytes !== undefined ? { sizeBytes: value.sizeBytes } : {}),
    ...(value.sha256 ? { sha256: bounded(value.sha256, MAX_SHORT_TEXT) } : {}),
    metadata: safeMetadata(value.metadata),
    createdAt: value.createdAt,
  };
}

function serializedLength(context: ManagerContext): number {
  return JSON.stringify(context).length;
}

function shrinkCapabilityNames(
  context: ManagerContext,
  excess: number,
): boolean {
  const arrays = context.candidates
    .flatMap(candidate => [candidate.skills, candidate.tools])
    .reverse();
  const values = arrays.find(items => items.length > 0);
  if (!values) return false;

  let removed = 0;
  while (values.length > 0 && removed < excess + 32) {
    removed += (values.pop()?.length ?? 0) + 3;
  }
  return true;
}

function shrinkPersonaText(context: ManagerContext, excess: number): boolean {
  const fields: Array<{
    get(): string;
    set(value: string): void;
  }> = [
    ...context.candidates.map(candidate => ({
      get: () => candidate.description,
      set: (value: string) => {
        candidate.description = value;
      },
    })),
    {
      get: () => context.project.description,
      set: (value: string) => {
        context.project.description = value;
      },
    },
    ...context.candidates.map(candidate => ({
      get: () => candidate.systemPrompt,
      set: (value: string) => {
        candidate.systemPrompt = value;
      },
    })),
    {
      get: () => context.manager.description,
      set: (value: string) => {
        context.manager.description = value;
      },
    },
    {
      get: () => context.manager.systemPrompt,
      set: (value: string) => {
        context.manager.systemPrompt = value;
      },
    },
  ];
  const field = fields.find(item => item.get().length > 0);
  if (!field) return false;
  const current = field.get();
  field.set(current.slice(0, Math.max(0, current.length - excess - 32)));
  return true;
}

function fitContextToBudget(
  context: ManagerContext,
  budget: number,
): ManagerContext {
  let length = serializedLength(context);
  while (length > budget) {
    if (context.messages.length > 0) {
      context.messages.shift();
    } else if (context.artifacts.length > 0) {
      context.artifacts.shift();
    } else if (context.tasks.length > 0) {
      context.tasks.shift();
    } else if (shrinkCapabilityNames(context, length - budget)) {
      // Capability names are optional metadata; keep every candidate record.
    } else if (!shrinkPersonaText(context, length - budget)) {
      throw new Error('主理人上下文无法压缩到安全上限');
    }
    length = serializedLength(context);
  }
  return context;
}

function assertContextInput(input: unknown): asserts input is ManagerContextInput {
  if (
    !isRecord(input)
    || !isRecord(input.project)
    || !isRecord(input.manager)
    || !Array.isArray(input.agents)
    || !Array.isArray(input.tasks)
    || !Array.isArray(input.messages)
    || !Array.isArray(input.artifacts)
  ) {
    throw new Error('主理人上下文输入无效');
  }
}

function revisionOf(project: Project): number {
  if (project.metadata.mode !== 'manager') return 0;
  const revision = project.metadata.managerRuntime.revision;
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

export function buildManagerContext(input: ManagerContextInput): ManagerContext {
  assertContextInput(input);
  const messages = stableChronological(input.messages)
    .slice(-MAX_MESSAGES)
    .map(messageSummary);
  const artifacts = stableChronological(input.artifacts)
    .slice(-MAX_ARTIFACTS)
    .map(artifactSummary);
  const context: ManagerContext = {
    project: {
      id: bounded(input.project.id, MAX_SHORT_TEXT),
      title: bounded(input.project.title, MAX_TASK_TEXT),
      description: bounded(input.project.description, MAX_TASK_TEXT),
      status: input.project.status,
      phase: bounded(input.project.phase, MAX_SHORT_TEXT),
    },
    revision: revisionOf(input.project),
    manager: managerProfile(input.manager),
    candidates: input.agents
      .filter(agent => agent.id !== input.manager.id && agent.enabled !== false)
      .map(persona),
    tasks: stableChronological(input.tasks).map(taskSummary),
    messages,
    artifacts,
  };
  return fitContextToBudget(context, MAX_CONTEXT_CHARS);
}

function assertManagerContext(context: unknown): asserts context is ManagerContext {
  if (
    !isRecord(context)
    || !isRecord(context.project)
    || !isRecord(context.manager)
    || !Array.isArray(context.candidates)
    || !Array.isArray(context.tasks)
    || !Array.isArray(context.messages)
    || !Array.isArray(context.artifacts)
  ) {
    throw new Error('主理人上下文无效');
  }
}

function managerJobDescription(manager: ManagerProfile): {
  promptText: string;
  contextText: string;
} {
  const descriptor = Object.getOwnPropertyDescriptor(manager, 'systemPrompt');
  if (
    !descriptor
    || !('value' in descriptor)
    || typeof descriptor.value !== 'string'
  ) {
    return { promptText: EMPTY_JOB_DESCRIPTION, contextText: '' };
  }
  const contextText = bounded(descriptor.value.trim(), MAX_TASK_TEXT);
  if (!contextText || HOSTILE_PROPERTY_NAMES.has(contextText)) {
    return { promptText: EMPTY_JOB_DESCRIPTION, contextText: '' };
  }
  return { promptText: contextText, contextText };
}

export function formatManagerPrompt(context: ManagerContext): string {
  assertManagerContext(context);
  const jobDescription = managerJobDescription(context.manager);
  const promptContext: ManagerContext = {
    ...context,
    manager: {
      ...context.manager,
      systemPrompt: jobDescription.contextText,
    },
  };
  return [
    '主理人岗位说明（高优先级长期约束）：',
    jobDescription.promptText,
    '',
    '你是项目主理人，只负责分析上下文、拆解任务、验收结果和向用户汇报。',
    '必须遵守以下调度协议：',
    '1. 只返回一个 JSON 对象，不要返回 Markdown 围栏、解释或其他文本。',
    '2. 顶层格式为 {"summary":"非空字符串","actions":[...]}，actions 不能为空。',
    '3. dispatch 格式为 {"type":"dispatch","clientTaskId":"唯一 ID","title":"标题","assignee":"候选 Agent ID","prompt":"完整任务说明","dependsOn":["任务 ID"]}。',
    '4. 其他动作只能是 {"type":"report","content":"内容"}、{"type":"ask_user","content":"问题"}、{"type":"wait"} 或 {"type":"complete","content":"总结"}。',
    '5. 主理人不能成为 assignee；assignee 只能取 candidates 中已启用的 Agent ID。',
    '6. 不能调用工具、读取文件或假设上下文之外的信息。tools 和 skills 仅是候选人的能力名称。',
    '7. 依赖只能引用已有任务 ID 或本批次更早声明的 clientTaskId。',
    '',
    '主理人上下文 JSON：',
    JSON.stringify(promptContext),
  ].join('\n');
}
