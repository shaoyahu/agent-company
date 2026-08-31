import { isAbsolute } from 'node:path';
import type { WorkflowTaskTemplate } from '../types/company.js';
import type { VerificationCommand } from '../execution/gitGuard.js';
import type {
  LlmCondition,
  WorkflowCondition,
  WorkflowConditionContext,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
} from './model.js';

const LOOP_ITERATION_LIMITS = new Set([3, 10, 20, 40, 100]);
const MAX_VERIFICATION_TIMEOUT_MS = 300_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parallelExitNumber(sourceHandle: unknown): number | null {
  if (typeof sourceHandle !== 'string') return null;
  const matched = /^parallel-([1-5])$/.exec(sourceHandle);
  return matched ? Number(matched[1]) : null;
}

function inputIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isNonBlankString) : [];
}

function position(value: unknown): { x: number; y: number } | undefined {
  if (!isRecord(value) || typeof value.x !== 'number' || typeof value.y !== 'number') return undefined;
  return { x: value.x, y: value.y };
}

function maxIterations(value: unknown): 3 | 10 | 20 | 40 | 100 | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 3;
  if (LOOP_ITERATION_LIMITS.has(value)) return value as 3 | 10 | 20 | 40 | 100;
  if (value <= 3) return 3;
  if (value <= 10) return 10;
  if (value <= 20) return 20;
  if (value <= 40) return 40;
  return 100;
}

export function normalizeVerificationCommands(
  value: unknown,
): VerificationCommand[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('阶段验证命令必须是数组');
  return value.map((item) => {
    if (
      !isRecord(item)
      || !isNonBlankString(item.command)
      || !isAbsolute(item.command)
      || item.command.includes('\0')
      || !Array.isArray(item.args)
      || item.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !Number.isSafeInteger(item.timeoutMs)
      || (item.timeoutMs as number) < 1
      || (item.timeoutMs as number) > MAX_VERIFICATION_TIMEOUT_MS
    ) {
      throw new Error('阶段验证命令配置无效');
    }
    return {
      command: item.command,
      args: [...item.args] as string[],
      timeoutMs: item.timeoutMs as number,
    };
  });
}

function normalizeLlmCondition(value: unknown): LlmCondition {
  const raw = isRecord(value) ? value : {};
  return {
    type: 'llm_judgment',
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    inputNodeIds: inputIds(raw.inputNodeIds),
  };
}

type LegacyLoop = {
  id: string;
  startId: string;
  targetNodeId: string;
};

/**
 * 唯一的旧图读取边界。返回值只含当前 Agent 驱动 schema；迁移后缺失 Agent
 * 会由严格校验拒绝保存或启动，绝不伪造可执行配置。
 */
export function normalizeWorkflowGraph(value: unknown): WorkflowGraph {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    throw new Error('流程图必须包含 version=1、nodes 数组和 edges 数组');
  }

  const legacyLoops = new Map<string, LegacyLoop>();
  const nodes: WorkflowNode[] = [];
  for (const [index, rawValue] of value.nodes.entries()) {
    if (!isRecord(rawValue) || !isNonBlankString(rawValue.id) || !isNonBlankString(rawValue.type)) {
      throw new Error(`第 ${index + 1} 个流程图节点格式无效`);
    }
    const base = { id: rawValue.id, ...(position(rawValue.position) ? { position: position(rawValue.position) } : {}) };
    switch (rawValue.type) {
      case 'start':
      case 'end':
        nodes.push({ ...base, type: rawValue.type });
        break;
      case 'stage': {
        const templates = Array.isArray(rawValue.templates) ? rawValue.templates : [];
        const legacyPrompt = templates
          .filter(isRecord)
          .map(item => typeof item.promptTemplate === 'string' ? item.promptTemplate : '')
          .filter(Boolean)
          .join('\n\n');
        nodes.push({
          ...base,
          type: 'stage',
          stage: isNonBlankString(rawValue.stage) ? rawValue.stage : rawValue.id,
          name: isNonBlankString(rawValue.name) ? rawValue.name : (isNonBlankString(rawValue.stage) ? rawValue.stage : rawValue.id),
          description: typeof rawValue.description === 'string' ? rawValue.description : '',
          agentId: typeof rawValue.agentId === 'string' ? rawValue.agentId : '',
          inputNodeIds: inputIds(rawValue.inputNodeIds),
          prompt: typeof rawValue.prompt === 'string' ? rawValue.prompt : legacyPrompt,
          ...(rawValue.verificationCommands === undefined
            ? {}
            : {
                verificationCommands: normalizeVerificationCommands(
                  rawValue.verificationCommands,
                ),
              }),
        });
        break;
      }
      case 'condition':
      case 'scheduler_approval':
        nodes.push({
          ...base,
          type: 'condition',
          name: isNonBlankString(rawValue.name) ? rawValue.name : rawValue.type === 'scheduler_approval' ? '审批判断' : rawValue.id,
          description: typeof rawValue.description === 'string' ? rawValue.description : '',
          inputNodeIds: inputIds(rawValue.inputNodeIds),
          ...(Number.isSafeInteger(rawValue.conditionExitCount)
            ? { conditionExitCount: rawValue.conditionExitCount as number }
            : {}),
          ...(Array.isArray(rawValue.conditions)
            ? { conditions: rawValue.conditions.map(normalizeLlmCondition) }
            : {}),
        });
        break;
        case 'parallel_split':
        case 'parallel_join':
          nodes.push({
            ...base,
            type: rawValue.type,
            name: isNonBlankString(rawValue.name)
              ? rawValue.name
              : rawValue.type === 'parallel_split' ? '并行分支' : '并行汇合',
            description: typeof rawValue.description === 'string' ? rawValue.description : '',
          });
          break;
      case 'loop_start':
        nodes.push({
          ...base,
          type: 'loop_start',
          loopId: isNonBlankString(rawValue.loopId) ? rawValue.loopId : rawValue.id,
          maxIterations: maxIterations(rawValue.maxIterations),
        });
        break;
      case 'loop_end':
        nodes.push({
          ...base,
          type: 'loop_end',
          loopId: isNonBlankString(rawValue.loopId) ? rawValue.loopId : rawValue.id,
          startNodeId: isNonBlankString(rawValue.startNodeId) ? rawValue.startNodeId : '',
          name: isNonBlankString(rawValue.name) ? rawValue.name : '循环判断',
          description: typeof rawValue.description === 'string' ? rawValue.description : '',
          inputNodeIds: inputIds(rawValue.inputNodeIds),
          exitCondition: normalizeLlmCondition(rawValue.exitCondition),
        });
        break;
      case 'loop': {
        const startId = `${rawValue.id}-start`;
        const loopId = rawValue.id;
        legacyLoops.set(rawValue.id, {
          id: rawValue.id,
          startId,
          targetNodeId: isNonBlankString(rawValue.targetNodeId) ? rawValue.targetNodeId : '',
        });
        nodes.push({
          id: startId,
          type: 'loop_start',
          loopId,
          maxIterations: maxIterations(rawValue.maxIterations),
          ...(position(rawValue.position) ? { position: position(rawValue.position) } : {}),
        });
        nodes.push({
          ...base,
          type: 'loop_end',
          loopId,
          startNodeId: startId,
          name: isNonBlankString(rawValue.name) ? rawValue.name : '循环判断',
          description: typeof rawValue.description === 'string' ? rawValue.description : '',
          inputNodeIds: inputIds(rawValue.inputNodeIds),
          exitCondition: normalizeLlmCondition(rawValue.exitCondition),
        });
        break;
      }
      default:
        throw new Error(`不支持的流程图节点类型：${rawValue.type}`);
    }
  }

  const edges: WorkflowEdge[] = [];
  for (const [index, rawValue] of value.edges.entries()) {
    if (!isRecord(rawValue) || !isNonBlankString(rawValue.id) || !isNonBlankString(rawValue.source) || !isNonBlankString(rawValue.target)) {
      throw new Error(`第 ${index + 1} 条流程图边格式无效`);
    }
    const targetLoop = [...legacyLoops.values()].find(loop => (
      rawValue.type !== 'loop_back' && rawValue.target === loop.targetNodeId
    ));
    const source = rawValue.source;
    const target = targetLoop?.startId ?? rawValue.target;
    const base = {
      id: rawValue.id,
      source,
      target,
      ...(typeof rawValue.label === 'string' ? { label: rawValue.label } : {}),
      ...(typeof rawValue.sourceHandle === 'string' ? { sourceHandle: rawValue.sourceHandle } : {}),
      ...(typeof rawValue.targetHandle === 'string' ? { targetHandle: rawValue.targetHandle } : {}),
      ...(Number.isSafeInteger(rawValue.conditionIndex)
        ? { conditionIndex: rawValue.conditionIndex as number }
        : {}),
    };
    if (rawValue.type === 'condition' || rawValue.type === 'approved') {
      edges.push({ ...base, type: 'condition', condition: normalizeLlmCondition(rawValue.condition) });
    } else if (rawValue.type === 'loop_back') {
      const legacy = legacyLoops.get(source);
      edges.push({
        ...base,
        source,
        target: legacy?.startId ?? rawValue.target,
        type: 'loop_back',
      });
    } else {
      edges.push({ ...base, type: 'default' });
    }
  }

  for (const loop of legacyLoops.values()) {
    if (!isNonBlankString(loop.targetNodeId)) continue;
    edges.push({
      id: `${loop.id}-enter`,
      source: loop.startId,
      target: loop.targetNodeId,
      type: 'default',
    });
  }
  return { version: 1, nodes, edges };
}

function errorsForGraph(graph: WorkflowGraph): string[] {
  const errors: string[] = [];
  if (!isRecord(graph) || graph.version !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    return ['流程图必须包含 version=1、nodes 数组和 edges 数组'];
  }
  const rawNodes = graph.nodes as unknown[];
  const rawEdges = graph.edges as unknown[];
  const nodes = rawNodes.filter(isRecord) as unknown as WorkflowNode[];
  const edges = rawEdges.filter(isRecord) as unknown as WorkflowEdge[];
  const nodeTypes = new Set(['start', 'stage', 'condition', 'parallel_split', 'parallel_join', 'loop_start', 'loop_end', 'end']);
  const edgeTypes = new Set(['default', 'condition', 'loop_back']);
  const nodesById = new Map<string, WorkflowNode>();
  for (const rawNode of rawNodes) {
    if (!isRecord(rawNode)) {
      errors.push('流程图节点格式无效');
      continue;
    }
    const node = rawNode as unknown as WorkflowNode;
    if (!isNonBlankString(node.id)) {
      errors.push('节点 ID 不能为空');
      continue;
    }
    if (nodesById.has(node.id)) errors.push(`存在重复的节点 ID“${node.id}”`);
    nodesById.set(node.id, node);
    if (!nodeTypes.has(node.type)) {
      errors.push(`不支持的流程图节点类型：${String(node.type)}`);
      continue;
    }
    if (node.type === 'stage') {
      if (!isNonBlankString(node.stage) || !isNonBlankString(node.name)) errors.push(`阶段节点“${node.id}”的标识和名称不能为空`);
      if (!Array.isArray(node.inputNodeIds) || node.inputNodeIds.some(id => !isNonBlankString(id))) errors.push(`阶段节点“${node.id}”的接收信息必须是节点 ID 数组`);
      try {
        normalizeVerificationCommands(node.verificationCommands);
      } catch (error) {
        errors.push(
          `阶段节点“${node.id}”验证命令无效：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (node.type === 'condition') {
      if (!isNonBlankString(node.name)) errors.push(`条件节点“${node.id}”的名称不能为空`);
      if (!Array.isArray(node.inputNodeIds) || node.inputNodeIds.some(id => !isNonBlankString(id))) errors.push(`条件节点“${node.id}”的接收信息必须是节点 ID 数组`);
    }
    if ((node.type === 'parallel_split' || node.type === 'parallel_join') && !isNonBlankString(node.name)) {
      errors.push(`并行节点“${node.id}”的名称不能为空`);
    }
    if (node.type === 'loop_start') {
      if (!isNonBlankString(node.loopId) || !LOOP_ITERATION_LIMITS.has(node.maxIterations ?? -1) && node.maxIterations !== null) {
        errors.push(`循环开始节点“${node.id}”的循环次数无效`);
      }
    }
    if (node.type === 'loop_end') {
      if (!isNonBlankString(node.loopId) || !isNonBlankString(node.startNodeId) || !isNonBlankString(node.name)) errors.push(`循环判断节点“${node.id}”的配置无效`);
      if (!Array.isArray(node.inputNodeIds) || node.inputNodeIds.some(id => !isNonBlankString(id))) errors.push(`循环判断节点“${node.id}”的接收信息必须是节点 ID 数组`);
      validateCondition(node.exitCondition, `循环判断节点“${node.id}”`, errors);
    }
  }
  if (nodes.filter(node => node.type === 'start').length !== 1) errors.push('流程图必须恰好有一个 start 节点');
  if (nodes.filter(node => node.type === 'end').length < 1) errors.push('流程图至少需要一个 end 节点');

  const edgesBySource = new Map<string, WorkflowEdge[]>();
  const incomingCount = new Map<string, number>();
  const normalIncomingCount = new Map<string, number>();
  for (const rawEdge of rawEdges) {
    if (!isRecord(rawEdge)) {
      errors.push('流程图边格式无效');
      continue;
    }
    const edge = rawEdge as unknown as WorkflowEdge;
    if (!isNonBlankString(edge.id) || !isNonBlankString(edge.source) || !isNonBlankString(edge.target)) {
      errors.push('边 ID、起点和终点不能为空');
      continue;
    }
    if (!edgeTypes.has(edge.type)) {
      errors.push(`不支持的流程图边类型：${String(edge.type)}`);
      continue;
    }
    if (!nodesById.has(edge.source) || !nodesById.has(edge.target)) errors.push(`边“${edge.id}”引用了不存在的节点`);
    if (edge.type === 'condition') validateCondition(edge.condition, `条件边“${edge.id}”`, errors);
    if (edge.type === 'loop_back') {
      const source = nodesById.get(edge.source);
      if (!source || source.type !== 'loop_end') errors.push(`loop_back 边“${edge.id}”必须从循环判断节点发出`);
    }
    const sourceEdges = edgesBySource.get(edge.source) ?? [];
    sourceEdges.push(edge);
    edgesBySource.set(edge.source, sourceEdges);
    incomingCount.set(edge.target, (incomingCount.get(edge.target) ?? 0) + 1);
    if (edge.type !== 'loop_back') {
      normalIncomingCount.set(edge.target, (normalIncomingCount.get(edge.target) ?? 0) + 1);
    }
  }

  const parallelJoinGroups = new Map<string, {
    splitNodeId: string;
    branchNodeIds: Set<string>;
  }>();

  for (const node of nodes) {
    const outgoing = edgesBySource.get(node.id) ?? [];
    if ((node.type === 'start' || node.type === 'stage' || node.type === 'loop_start' || node.type === 'parallel_join') && (outgoing.length !== 1 || outgoing[0]?.type !== 'default')) {
      errors.push(`节点“${node.id}”必须有且仅有一个默认出口`);
    }
    if (node.type === 'parallel_split' && (outgoing.length < 2 || outgoing.length > 5 || outgoing.some(edge => edge.type !== 'default'))) {
      errors.push(`并行分支节点“${node.id}”必须有二至五个默认出口`);
    }
      if (node.type === 'parallel_split') {
        const usedIndexes = new Set<number>();
        let joinNodeId: string | undefined;
        for (const edge of outgoing) {
          const exitNumber = parallelExitNumber(edge.sourceHandle);
          if (exitNumber === null) {
            errors.push(`并行分支边“${edge.id}”必须使用 parallel-1 至 parallel-${outgoing.length} 的出口编号`);
            continue;
          }
          if (exitNumber > outgoing.length) {
            errors.push(`并行分支边“${edge.id}”引用了未配置的并行出口`);
            continue;
          }
          if (usedIndexes.has(exitNumber)) {
            errors.push(`并行分支节点“${node.id}”的出口 ${exitNumber} 被重复连接`);
            continue;
          }
          usedIndexes.add(exitNumber);
          const branchNode = nodesById.get(edge.target);
          if (branchNode?.type !== 'stage') {
            errors.push(`并行出口“${edge.sourceHandle}”必须直接连接阶段节点`);
            continue;
          }
          const branchOutgoing = edgesBySource.get(branchNode.id) ?? [];
          const branchTarget = branchOutgoing[0]
            ? nodesById.get(branchOutgoing[0].target)
            : undefined;
          if (
            branchOutgoing.length !== 1
            || branchOutgoing[0]?.type !== 'default'
            || branchTarget?.type !== 'parallel_join'
          ) {
            errors.push(`并行分支阶段“${branchNode.id}”必须直接连接到并行汇合节点`);
            continue;
          }
          if (joinNodeId && joinNodeId !== branchTarget.id) {
            errors.push(`并行分支节点“${node.id}”的分支必须汇合到同一个并行汇合节点`);
            continue;
          }
          joinNodeId = branchTarget.id;
          const existingGroup = parallelJoinGroups.get(branchTarget.id);
          if (existingGroup && existingGroup.splitNodeId !== node.id) {
            errors.push(`并行汇合节点“${branchTarget.id}”只能接收同一个并行分支节点的分支入线`);
          } else {
            const group = existingGroup ?? {
              splitNodeId: node.id,
              branchNodeIds: new Set<string>(),
            };
            group.branchNodeIds.add(branchNode.id);
            parallelJoinGroups.set(branchTarget.id, group);
          }
        }
        for (let index = 1; index <= outgoing.length; index += 1) {
          if (!usedIndexes.has(index)) {
            errors.push(`并行分支节点“${node.id}”缺少 parallel-${index} 出口`);
          }
        }
      }
    if (node.type === 'parallel_join' && ((incomingCount.get(node.id) ?? 0) < 2 || (incomingCount.get(node.id) ?? 0) > 5)) {
      errors.push(`并行汇合节点“${node.id}”必须有二至五条入线`);
    }
    if (node.type === 'condition') {
      const conditionEdges = outgoing.filter(edge => edge.type === 'condition');
      const conditions = conditionEdges.length;
      const defaults = outgoing.filter(edge => edge.type === 'default').length;
      const configured = node.conditionExitCount ?? conditions;
      if (
        !Number.isSafeInteger(configured)
        || configured < 1
        || configured > 5
        || conditions > configured
        || defaults !== 1
        || outgoing.length !== conditions + defaults
      ) errors.push(`条件节点“${node.id}”必须配置一至五个条件出口和一个默认出口`);
      const usedIndexes = new Set<number>();
      conditionEdges.forEach((edge, index) => {
        const conditionIndex = edge.conditionIndex ?? index + 1;
        if (
          !Number.isSafeInteger(conditionIndex)
          || conditionIndex < 1
          || conditionIndex > configured
        ) {
          errors.push(`条件边“${edge.id}”引用了未配置的条件出口`);
          return;
        }
        if (usedIndexes.has(conditionIndex)) {
          errors.push(`条件节点“${node.id}”的条件 ${conditionIndex} 被重复连接`);
          return;
        }
        usedIndexes.add(conditionIndex);
      });
    }
    if (node.type === 'loop_end') {
      if (outgoing.filter(edge => edge.type === 'default').length !== 1 || outgoing.filter(edge => edge.type === 'loop_back').length !== 1 || outgoing.length !== 2) errors.push(`循环判断节点“${node.id}”必须各有一个默认和循环回边出口`);
    }
    if (node.type === 'end' && outgoing.length > 0) errors.push(`结束节点“${node.id}”不能有出口`);
  }
  for (const node of nodes) {
    if (node.type !== 'parallel_join') continue;
    const group = parallelJoinGroups.get(node.id);
    const incoming = edges
      .filter(edge => edge.target === node.id && edge.type !== 'loop_back')
      .map(edge => edge.source);
    if (!group || incoming.some(source => !group.branchNodeIds.has(source))) {
      errors.push(`并行汇合节点“${node.id}”只能接收同一个并行分支节点的分支入线`);
    }
  }
  for (const node of nodes) {
    if (node.type === 'start' || node.type === 'parallel_join') continue;
    if ((normalIncomingCount.get(node.id) ?? 0) > 1) errors.push(`节点“${node.id}”有多条入线，请使用并行汇合节点`);
  }

  const normalEdges = edges.filter(edge => edge.type !== 'loop_back');
  const startNode = nodes.find(node => node.type === 'start');
  if (startNode) {
    const reachable = new Set<string>([startNode.id]);
    const pending = [startNode.id];
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) continue;
      for (const edge of normalEdges) {
        if (edge.source !== current || !nodesById.has(edge.target) || reachable.has(edge.target)) continue;
        reachable.add(edge.target);
        pending.push(edge.target);
      }
    }
    for (const node of nodes) {
      if (!reachable.has(node.id)) {
        errors.push(`start 无法到达节点“${node.id}”`);
      }
    }
  }

  const incoming = new Map<string, string[]>();
  for (const edge of normalEdges) {
    const values = incoming.get(edge.target) ?? [];
    values.push(edge.source);
    incoming.set(edge.target, values);
  }
  for (const node of nodes) {
    if (node.type !== 'stage' && node.type !== 'condition' && node.type !== 'loop_end') continue;
    const upstream = new Set<string>();
    const pending = [...(incoming.get(node.id) ?? [])];
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current || upstream.has(current)) continue;
      upstream.add(current);
      pending.push(...(incoming.get(current) ?? []));
    }
    for (const inputNodeId of Array.isArray(node.inputNodeIds) ? node.inputNodeIds : []) {
      if (!upstream.has(inputNodeId) && !isLoopFeedbackInput(graph, node.id, inputNodeId)) {
        errors.push(`节点“${node.id}”的接收信息“${inputNodeId}”不是图上游节点`);
      }
    }
  }
  for (const edge of edges) {
    if (edge.type !== 'condition') continue;
    const source = nodesById.get(edge.source);
    if (!source || source.type !== 'condition') continue;
    const accepted = new Set(source.inputNodeIds);
    for (const inputNodeId of edge.condition.inputNodeIds) {
      if (!accepted.has(inputNodeId)) errors.push(`条件边“${edge.id}”引用了未接收的信息`);
    }
  }

  const starts = nodes.filter((node): node is Extract<WorkflowNode, { type: 'loop_start' }> => node.type === 'loop_start');
  const ends = nodes.filter((node): node is Extract<WorkflowNode, { type: 'loop_end' }> => node.type === 'loop_end');
  for (const start of starts) {
    const end = ends.filter(item => item.loopId === start.loopId);
    if (end.length !== 1 || end[0]?.startNodeId !== start.id) errors.push(`循环开始节点“${start.id}”必须匹配唯一循环判断节点`);
  }
  for (const end of ends) {
    const start = nodesById.get(end.startNodeId);
    if (!start || start.type !== 'loop_start' || start.loopId !== end.loopId) errors.push(`循环判断节点“${end.id}”引用的循环开始节点无效`);
    if (!edges.some(edge => edge.type === 'loop_back' && edge.source === end.id && edge.target === end.startNodeId)) errors.push(`循环判断节点“${end.id}”缺少回到循环开始节点的回边`);
  }
  return [...new Set(errors)];
}

function isLoopFeedbackInput(
  graph: WorkflowGraph,
  targetNodeId: string,
  sourceNodeId: string,
): boolean {
  const source = graph.nodes.find(
    (node): node is Extract<WorkflowNode, { type: 'loop_end' }> => (
      node.id === sourceNodeId && node.type === 'loop_end'
    ),
  );
  if (!source || targetNodeId === source.id || targetNodeId === source.startNodeId) return false;

  const start = graph.nodes.find(
    (node): node is Extract<WorkflowNode, { type: 'loop_start' }> => (
      node.id === source.startNodeId
      && node.type === 'loop_start'
      && node.loopId === source.loopId
    ),
  );
  if (!start) return false;

  const visited = new Set<string>();
  const pending = [start.id];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current) || current === source.id) continue;
    if (current === targetNodeId) return true;
    visited.add(current);
    pending.push(
      ...graph.edges
        .filter((edge) => edge.source === current && edge.type !== 'loop_back')
        .map((edge) => edge.target),
    );
  }
  return false;
}

export function getLoopFeedbackInputNodeIds(
  graph: WorkflowGraph,
  targetNodeId: string,
): string[] {
  if (!isNonBlankString(targetNodeId)) return [];
  return graph.nodes
    .filter((node) => node.type === 'loop_end' && isLoopFeedbackInput(graph, targetNodeId, node.id))
    .map((node) => node.id);
}

function validateCondition(condition: LlmCondition, label: string, errors: string[]): void {
  if (!isRecord(condition) || condition.type !== 'llm_judgment') {
    errors.push(`${label}必须使用 LLM 判断`);
    return;
  }
  if (!isNonBlankString(condition.prompt)) errors.push(`${label}的 prompt 不能为空`);
  if (!Array.isArray(condition.inputNodeIds) || condition.inputNodeIds.some(id => !isNonBlankString(id))) errors.push(`${label}的 inputNodeIds 必须是节点 ID 数组`);
}

export function validateWorkflowGraph(graph: WorkflowGraph): void {
  const errors = errorsForGraph(graph);
  if (errors.length > 0) throw new Error(errors.join('；'));
}

export function getReachableUpstreamNodeIds(graph: WorkflowGraph, nodeId: string): string[] {
  if (!isNonBlankString(nodeId)) return [];
  const incoming = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.type === 'loop_back') continue;
    const sources = incoming.get(edge.target) ?? [];
    sources.push(edge.source);
    incoming.set(edge.target, sources);
  }
  const result = new Set<string>();
  const pending = [...(incoming.get(nodeId) ?? [])];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || result.has(current)) continue;
    result.add(current);
    pending.push(...(incoming.get(current) ?? []));
  }
  return graph.nodes.filter(node => result.has(node.id)).map(node => node.id);
}

export function linearWorkflowToGraph(
  stages: string[],
  templates: Record<string, WorkflowTaskTemplate[]>,
): WorkflowGraph {
  if (!Array.isArray(stages) || !isRecord(templates)) throw new Error('旧流程配置格式无效');
  const nodes: WorkflowNode[] = [
    { id: 'start', type: 'start' },
    ...stages.map((stage, index) => ({
      id: `stage-${index}`,
      type: 'stage' as const,
      stage,
      name: stage,
      description: '',
      agentId: '',
      inputNodeIds: [],
      prompt: '',
    })),
    { id: 'end', type: 'end' },
  ];
  return {
    version: 1,
    nodes,
    edges: nodes.slice(0, -1).map((node, index) => ({
      id: `edge-${index}`,
      source: node.id,
      target: nodes[index + 1]!.id,
      type: 'default' as const,
    })),
  };
}

export function evaluateWorkflowCondition(
  _condition: WorkflowCondition,
  _context: WorkflowConditionContext,
): boolean {
  throw new Error('LLM 判断条件必须异步执行');
}
