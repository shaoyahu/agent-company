import type { AgentConfig, Task } from '../types/company.js';
import type { ManagerAction, ManagerDecision } from './model.js';

type DispatchAction = Extract<ManagerAction, { type: 'dispatch' }>;

export interface ValidationInput {
  decision: ManagerDecision;
  managerAgentId: string;
  agents: AgentConfig[];
  existingTasks: Task[];
  runningTasks: Task[];
}

export interface ValidatedManagerDecision extends ManagerDecision {
  dispatches: DispatchAction[];
}

const DECISION_KEYS = new Set(['summary', 'actions']);
const ACTION_KEYS: Record<ManagerAction['type'], ReadonlySet<string>> = {
  dispatch: new Set(['type', 'clientTaskId', 'title', 'assignee', 'prompt', 'dependsOn']),
  report: new Set(['type', 'content']),
  ask_user: new Set(['type', 'content']),
  wait: new Set(['type']),
  complete: new Set(['type', 'content']),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(value).find(key => !allowed.has(key));
  if (unknown) throw new Error(`${label}包含未知字段“${unknown}”`);
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  label: string,
): string {
  if (!hasOwn(value, key) || typeof value[key] !== 'string' || !value[key].trim()) {
    throw new Error(`${label}不能为空`);
  }
  return value[key];
}

function assertAction(value: unknown, index: number): ManagerAction {
  const label = `第 ${index + 1} 个 action`;
  if (!isRecord(value)) throw new Error(`${label}必须是对象`);
  if (!hasOwn(value, 'type') || typeof value.type !== 'string') {
    throw new Error(`${label}的 type 无效`);
  }

  if (value.type === 'dispatch') {
    assertKnownKeys(value, ACTION_KEYS.dispatch, label);
    const dependsOn = value.dependsOn;
    if (!Array.isArray(dependsOn)) throw new Error(`${label}的 dependsOn 必须是字符串数组`);
    for (let dependencyIndex = 0; dependencyIndex < dependsOn.length; dependencyIndex += 1) {
      if (typeof dependsOn[dependencyIndex] !== 'string' || !dependsOn[dependencyIndex]?.trim()) {
        throw new Error(`${label}的 dependsOn 必须是字符串数组`);
      }
    }
    return {
      type: 'dispatch',
      clientTaskId: requiredString(value, 'clientTaskId', `${label}的 clientTaskId`),
      title: requiredString(value, 'title', `${label}的标题`),
      assignee: requiredString(value, 'assignee', `${label}的 assignee`),
      prompt: requiredString(value, 'prompt', `${label}的提示词`),
      dependsOn: [...dependsOn] as string[],
    };
  }

  if (value.type === 'report' || value.type === 'ask_user' || value.type === 'complete') {
    assertKnownKeys(value, ACTION_KEYS[value.type], label);
    return {
      type: value.type,
      content: requiredString(value, 'content', `${label}的 content`),
    };
  }

  if (value.type === 'wait') {
    assertKnownKeys(value, ACTION_KEYS.wait, label);
    return { type: 'wait' };
  }

  throw new Error(`${label}的 type 无效`);
}

function assertManagerDecision(value: unknown): ManagerDecision {
  if (!isRecord(value)) throw new Error('主理人调度协议必须是对象');
  assertKnownKeys(value, DECISION_KEYS, '主理人调度协议');
  const summary = requiredString(value, 'summary', '主理人调度协议 summary');
  if (!hasOwn(value, 'actions') || !Array.isArray(value.actions) || value.actions.length === 0) {
    throw new Error('主理人调度协议 actions 不能为空');
  }
  const actions: ManagerAction[] = [];
  for (let index = 0; index < value.actions.length; index += 1) {
    actions.push(assertAction(value.actions[index], index));
  }
  return { summary, actions };
}

function extractSingleJsonObject(text: string): string {
  const trimmed = text.trim();
  if (/^[{["\d\-tfn]/.test(trimmed)) return trimmed;

  const fences = [...trimmed.matchAll(/```json\s*([\s\S]*?)\s*```/gi)];
  if (fences.length !== 1) throw new Error('主理人只能返回一个 JSON 对象');
  const fence = fences[0];
  if (!fence || fence.index === undefined) throw new Error('主理人只能返回一个 JSON 对象');
  const outside = `${trimmed.slice(0, fence.index)}${trimmed.slice(fence.index + fence[0].length)}`;
  if (outside.includes('```') || /[{}]/.test(outside)) {
    throw new Error('主理人只能返回一个 JSON 对象');
  }
  return fence[1]?.trim() ?? '';
}

export function parseManagerDecision(text: unknown): ManagerDecision {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('主理人未返回调度协议');
  }
  const source = extractSingleJsonObject(text);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('主理人调度协议不是有效 JSON');
  }
  return assertManagerDecision(value);
}

function isDispatchAction(action: ManagerAction): action is DispatchAction {
  return action.type === 'dispatch';
}

function assertUniqueClientTaskIds(dispatches: DispatchAction[]): void {
  const seen = new Set<string>();
  for (const dispatch of dispatches) {
    if (seen.has(dispatch.clientTaskId)) {
      throw new Error(`clientTaskId“${dispatch.clientTaskId}”重复`);
    }
    seen.add(dispatch.clientTaskId);
  }
}

function assertAgentsAvailable(
  dispatches: DispatchAction[],
  agents: AgentConfig[],
  managerAgentId: string,
): void {
  for (const dispatch of dispatches) {
    if (dispatch.assignee === managerAgentId) {
      throw new Error('主理人不能把任务分派给自己');
    }
    const assignedAgent = agents.find(agent => agent.id === dispatch.assignee);
    if (!assignedAgent) throw new Error(`Agent“${dispatch.assignee}”不存在`);
    if (assignedAgent.enabled === false) throw new Error(`Agent“${dispatch.assignee}”已禁用`);
    const executor = assignedAgent.executor ?? 'llm';
    const available = executor === 'cli'
      ? Boolean(assignedAgent.cliTool?.trim() && assignedAgent.cliModel?.trim())
      : executor === 'llm' && Boolean(assignedAgent.llm.trim());
    if (!available) throw new Error(`Agent“${dispatch.assignee}”的执行器不可用`);
  }
}

function assertTaskTextBounds(
  dispatches: DispatchAction[],
  bounds: { title: number; prompt: number },
): void {
  for (const dispatch of dispatches) {
    if (!dispatch.title.trim()) throw new Error('任务标题不能为空');
    if (dispatch.title.length > bounds.title) {
      throw new Error(`任务标题不能超过 ${bounds.title} 个字符`);
    }
    if (!dispatch.prompt.trim()) throw new Error('任务提示词不能为空');
    if (dispatch.prompt.length > bounds.prompt) {
      throw new Error(`任务提示词不能超过 ${bounds.prompt} 个字符`);
    }
  }
}

function assertAcyclic(
  dispatches: DispatchAction[],
  existingTasks: Task[],
): void {
  const dependencies = new Map<string, string[]>();
  for (const task of existingTasks) dependencies.set(task.id, task.dependsOn);
  for (const dispatch of dispatches) dependencies.set(dispatch.clientTaskId, dispatch.dependsOn);

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('任务依赖形成环');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) {
      if (dependencies.has(dependency)) visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const dispatch of dispatches) visit(dispatch.clientTaskId);
}

function resolveDependencies(
  dispatches: DispatchAction[],
  existingTasks: Task[],
): DispatchAction[] {
  const existingIds = new Set(existingTasks.map(task => task.id));
  const batchIndexes = new Map<string, number>();
  dispatches.forEach((dispatch, index) => batchIndexes.set(dispatch.clientTaskId, index));

  for (let index = 0; index < dispatches.length; index += 1) {
    const dispatch = dispatches[index];
    if (!dispatch) continue;
    if (existingIds.has(dispatch.clientTaskId)) {
      throw new Error(`clientTaskId“${dispatch.clientTaskId}”与已有任务重复`);
    }
    for (const dependency of dispatch.dependsOn) {
      if (dependency === dispatch.clientTaskId) {
        throw new Error(`任务“${dispatch.clientTaskId}”不能依赖自身`);
      }
      const dependencyIndex = batchIndexes.get(dependency);
      if (dependencyIndex === undefined) {
        if (!existingIds.has(dependency)) {
          throw new Error(`依赖的任务“${dependency}”不存在`);
        }
      }
    }
  }

  assertAcyclic(dispatches, existingTasks);

  for (let index = 0; index < dispatches.length; index += 1) {
    const dispatch = dispatches[index];
    if (!dispatch) continue;
    for (const dependency of dispatch.dependsOn) {
      const dependencyIndex = batchIndexes.get(dependency);
      if (dependencyIndex !== undefined && dependencyIndex > index) {
        throw new Error(`任务“${dispatch.clientTaskId}”不能引用后声明的任务“${dependency}”`);
      }
    }
  }
  return dispatches.map(dispatch => ({ ...dispatch, dependsOn: [...dispatch.dependsOn] }));
}

function assertTerminalActions(actions: ManagerAction[], runningTasks: Task[]): void {
  const terminalActions = actions.filter(action =>
    action.type === 'ask_user' || action.type === 'wait' || action.type === 'complete'
  );
  if (terminalActions.length > 1) {
    throw new Error('每次决策只能包含一个终止动作');
  }
  if (terminalActions.length > 0 && actions.some(action => action.type === 'dispatch')) {
    throw new Error('分派任务时不能同时执行终止动作');
  }

  const hasRunningTasks = runningTasks.some(task => task.status === 'running');
  if (actions.some(action => action.type === 'wait') && !hasRunningTasks) {
    throw new Error('没有运行中任务时不能等待');
  }
  if (actions.some(action => action.type === 'complete') && hasRunningTasks) {
    throw new Error('仍有运行中任务时不能完成');
  }
}

export function validateManagerDecision(input: ValidationInput): ValidatedManagerDecision {
  if (!isRecord(input)) throw new Error('主理人决策校验参数必须是对象');
  if (typeof input.managerAgentId !== 'string' || !input.managerAgentId.trim()) {
    throw new Error('主理人 Agent ID 不能为空');
  }
  if (
    !Array.isArray(input.agents)
    || !Array.isArray(input.existingTasks)
    || !Array.isArray(input.runningTasks)
  ) {
    throw new Error('主理人决策校验任务和 Agent 列表必须是数组');
  }
  const decision = assertManagerDecision(input.decision);
  const dispatches = decision.actions.filter(isDispatchAction);
  assertUniqueClientTaskIds(dispatches);
  assertAgentsAvailable(dispatches, input.agents, input.managerAgentId);
  assertTaskTextBounds(dispatches, { title: 200, prompt: 20_000 });
  const resolved = resolveDependencies(dispatches, input.existingTasks);
  assertTerminalActions(decision.actions, input.runningTasks);
  return { ...decision, dispatches: resolved };
}
