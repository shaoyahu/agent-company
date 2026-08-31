import type { Edge, Node } from '@xyflow/react';
import ELK from 'elkjs/lib/elk.bundled.js';
import type { WorkflowCondition, WorkflowEdge, WorkflowGraph, WorkflowNode } from '../../api/client';

export type WorkflowNodeData = {
  workflowNode: WorkflowNode;
  conditionExitCount?: number;
  parallelExitCount?: number;
};
export type WorkflowEdgeData = { workflowEdge: WorkflowEdge };
export type WorkflowFlowNode = Node<WorkflowNodeData, 'workflow'>;
export type WorkflowFlowEdge = Edge<WorkflowEdgeData, 'smoothstep'> & {
  selectable?: boolean;
  deletable?: boolean;
};

export interface WorkflowConnectionDraft {
  source: string;
  target: string;
  kind: WorkflowEdge['type'];
  condition?: WorkflowCondition;
  conditionIndex?: number;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

const LOOP_LIMITS = new Set([3, 10, 20, 40, 100]);
const NODE_WIDTH = 220;
const NODE_HEIGHT = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function cloneWorkflowGraph(graph: WorkflowGraph): WorkflowGraph {
  return clone(graph);
}

export function getReachableUpstreamNodes(graph: WorkflowGraph, nodeId: string): WorkflowNode[] {
  if (!isNonBlank(nodeId)) return [];
  const incoming = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.type === 'loop_back') continue;
    const items = incoming.get(edge.target) ?? [];
    items.push(edge.source);
    incoming.set(edge.target, items);
  }
  const ids = new Set<string>();
  const pending = [...(incoming.get(nodeId) ?? [])];
  while (pending.length > 0) {
    const id = pending.pop();
    if (!id || ids.has(id)) continue;
    ids.add(id);
    pending.push(...(incoming.get(id) ?? []));
  }
  return graph.nodes.filter(node => ids.has(node.id));
}

function isLoopFeedbackTarget(
  graph: WorkflowGraph,
  targetNodeId: string,
  source: Extract<WorkflowNode, { type: 'loop_end' }>,
): boolean {
  if (targetNodeId === source.id || targetNodeId === source.startNodeId) return false;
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
        .filter(edge => edge.source === current && edge.type !== 'loop_back')
        .map(edge => edge.target),
    );
  }
  return false;
}

export function getLoopFeedbackInputNodes(graph: WorkflowGraph, nodeId: string): WorkflowNode[] {
  if (!isNonBlank(nodeId)) return [];
  return graph.nodes.filter(
    (node): node is Extract<WorkflowNode, { type: 'loop_end' }> => (
      node.type === 'loop_end' && isLoopFeedbackTarget(graph, nodeId, node)
    ),
  );
}

function edgeSourceHandle(edge: WorkflowEdge, source: WorkflowNode | undefined, graph: WorkflowGraph): string {
  if (edge.sourceHandle) return edge.sourceHandle;
  if (edge.type === 'loop_back') return 'loop_back';
  if (edge.type === 'condition') {
    if (Number.isInteger(edge.conditionIndex) && edge.conditionIndex! >= 1) {
      return `condition-${edge.conditionIndex}`;
    }
    const index = graph.edges.filter(item => item.source === edge.source && item.type === 'condition').findIndex(item => item.id === edge.id);
    return `condition-${index + 1}`;
  }
  if (source?.type === 'parallel_split') {
    const index = graph.edges.filter(item => item.source === edge.source && item.type === 'default').findIndex(item => item.id === edge.id);
    return `parallel-${index + 1}`;
  }
  return source?.type === 'loop_end' ? 'default' : 'default';
}

function parallelExitNumber(sourceHandle: unknown): number | undefined {
  if (typeof sourceHandle !== 'string') return undefined;
  const match = /^parallel-([1-5])$/.exec(sourceHandle);
  return match ? Number(match[1]) : undefined;
}

function validateParallelExitHandles(
  nodeId: string,
  edges: WorkflowEdge[],
  errors: string[],
): void {
  const usedIndexes = new Set<number>();
  for (const edge of edges) {
    const exitNumber = parallelExitNumber(edge.sourceHandle);
    if (exitNumber === undefined) {
      errors.push(`并行分支边“${edge.id}”必须使用 parallel-1 至 parallel-${edges.length} 的出口编号`);
      continue;
    }
    if (exitNumber > edges.length) {
      errors.push(`并行分支边“${edge.id}”引用了未配置的并行出口`);
      continue;
    }
    if (usedIndexes.has(exitNumber)) {
      errors.push(`并行分支节点“${nodeId}”的出口 ${exitNumber} 被重复连接`);
      continue;
    }
    usedIndexes.add(exitNumber);
  }
  for (let index = 1; index <= edges.length; index += 1) {
    if (!usedIndexes.has(index)) errors.push(`并行分支节点“${nodeId}”缺少 parallel-${index} 出口`);
  }
}

export function toReactFlow(graph: WorkflowGraph): { nodes: WorkflowFlowNode[]; edges: WorkflowFlowEdge[] } {
  const nodesById = new Map(graph.nodes.map(node => [node.id, node]));
  const conditionExitCounts = new Map(
    graph.nodes
      .filter((node): node is Extract<WorkflowNode, { type: 'condition' }> => node.type === 'condition')
      .map(node => [node.id, Math.max(node.conditionExitCount ?? 0, node.conditions?.length ?? 0)]),
  );
  for (const edge of graph.edges) {
    if (edge.type !== 'condition') continue;
    const fallbackIndex = graph.edges
      .filter(item => item.source === edge.source && item.type === 'condition')
      .findIndex(item => item.id === edge.id) + 1;
    conditionExitCounts.set(
      edge.source,
      Math.max(conditionExitCounts.get(edge.source) ?? 0, edge.conditionIndex ?? fallbackIndex),
    );
  }
    const parallelExitCounts = new Map<string, number>();
    for (const node of graph.nodes) {
      if (node.type !== 'parallel_split') continue;
      const defaultEdges = graph.edges.filter(edge => edge.source === node.id && edge.type === 'default');
      const maxHandle = defaultEdges
        .map((edge, index) => parallelExitNumber(edge.sourceHandle) ?? index + 1)
        .reduce((max, value) => Math.max(max, value), 0);
      parallelExitCounts.set(node.id, Math.max(2, Math.min(5, maxHandle)));
    }
  return {
    nodes: graph.nodes.map((node, index) => ({
      id: node.id,
      type: 'workflow',
      position: node.position ? clone(node.position) : { x: index * 300, y: 80 },
      data: {
        workflowNode: clone(node),
        ...(node.type === 'condition'
          ? { conditionExitCount: conditionExitCounts.get(node.id) ?? 0 }
          : {}),
          ...(node.type === 'parallel_split'
            ? { parallelExitCount: parallelExitCounts.get(node.id) ?? 2 }
            : {}),
      },
      draggable: node.type !== 'start',
      deletable: node.type !== 'start',
    })),
    edges: graph.edges.map((edge) => {
      const loopBack = edge.type === 'loop_back';
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edgeSourceHandle(edge, nodesById.get(edge.source), graph),
        targetHandle: edge.targetHandle ?? (loopBack && nodesById.get(edge.target)?.type === 'loop_start' ? 'loop-top' : 'target'),
        type: 'smoothstep',
        label: edge.label,
        data: { workflowEdge: clone(edge) },
        selectable: !loopBack,
        deletable: !loopBack,
        className: loopBack ? 'workflow-edge--loop-back' : undefined,
      };
    }),
  };
}

export function fromReactFlow(nodes: WorkflowFlowNode[], edges: WorkflowFlowEdge[]): WorkflowGraph {
  return {
    version: 1,
    nodes: nodes.map(node => {
      if (!isRecord(node.data) || !isRecord(node.data.workflowNode)) throw new Error(`React Flow 节点“${node.id}”缺少领域数据`);
      return { ...clone(node.data.workflowNode as WorkflowNode), id: node.id, position: { x: node.position.x, y: node.position.y } };
    }),
    edges: edges.map(edge => {
      if (!isRecord(edge.data) || !isRecord(edge.data.workflowEdge)) throw new Error(`React Flow 边“${edge.id}”缺少领域数据`);
      const workflowEdge = clone(edge.data.workflowEdge as WorkflowEdge);
      const sourceHandle = workflowEdge.sourceHandle
        ?? (edge.sourceHandle && /^parallel-[1-9]\d*$/.test(edge.sourceHandle)
          ? edge.sourceHandle
          : undefined);
      const targetHandle = workflowEdge.targetHandle;
      return {
        ...workflowEdge,
        id: edge.id,
        source: edge.source,
        target: edge.target,
        ...(sourceHandle ? { sourceHandle } : {}),
        ...(targetHandle ? { targetHandle } : {}),
      };
    }),
  };
}

export function createWorkflowGraph(): WorkflowGraph {
  return {
    version: 1,
    nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 } }, { id: 'end', type: 'end', position: { x: 360, y: 0 } }],
    edges: [{ id: 'start-end', source: 'start', target: 'end', type: 'default' }],
  };
}

function validateCondition(condition: unknown, label: string, errors: string[]): condition is WorkflowCondition {
  if (!isRecord(condition) || condition.type !== 'llm_judgment') {
    errors.push(`${label}必须使用 LLM 判断`);
    return false;
  }
  if (!isNonBlank(condition.prompt)) errors.push(`${label}的提示词不能为空`);
  if (!Array.isArray(condition.inputNodeIds) || condition.inputNodeIds.some(id => !isNonBlank(id))) errors.push(`${label}的接收信息无效`);
  return true;
}

export function validateWorkflowDraft(graph: WorkflowGraph): string[] {
  if (!isRecord(graph) || graph.version !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return ['流程图必须包含 version=1、nodes 数组和 edges 数组'];
  const errors: string[] = [];
  const ids = new Map<string, WorkflowNode>();
  for (const node of graph.nodes) {
    if (!isNonBlank(node.id)) { errors.push('节点 ID 不能为空'); continue; }
    if (ids.has(node.id)) errors.push(`存在重复的节点 ID“${node.id}”`);
    ids.set(node.id, node);
    if (node.type === 'stage' && (!isNonBlank(node.name) || !isNonBlank(node.stage))) errors.push(`阶段节点“${node.id}”必须填写名称和标识`);
    if (node.type === 'condition' && !isNonBlank(node.name)) errors.push(`条件节点“${node.id}”的名称不能为空`);
    if ((node.type === 'parallel_split' || node.type === 'parallel_join') && !isNonBlank(node.name)) errors.push(`并行节点“${node.id}”的名称不能为空`);
    if (node.type === 'loop_start' && (!isNonBlank(node.loopId) || (node.maxIterations !== null && !LOOP_LIMITS.has(node.maxIterations)))) errors.push(`循环开始节点“${node.id}”的循环次数无效`);
    if (node.type === 'loop_end') validateCondition(node.exitCondition, `循环判断节点“${node.id}”`, errors);
  }
  if (graph.nodes.filter(node => node.type === 'start').length !== 1) errors.push('流程图必须恰好有一个 start 节点');
  if (graph.nodes.filter(node => node.type === 'end').length < 1) errors.push('流程图至少需要一个 end 节点');
  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, number>();
  const normalIncoming = new Map<string, number>();
  for (const edge of graph.edges) {
    if (!isNonBlank(edge.id) || !ids.has(edge.source) || !ids.has(edge.target)) errors.push(`边“${edge.id}”引用了不存在的节点`);
    if (edge.type === 'condition') validateCondition(edge.condition, `条件边“${edge.id}”`, errors);
    if (edge.type === 'loop_back' && ids.get(edge.source)?.type !== 'loop_end') errors.push(`loop_back 边“${edge.id}”必须从循环判断节点发出`);
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge);
    outgoing.set(edge.source, list);
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
    if (edge.type !== 'loop_back') {
      normalIncoming.set(edge.target, (normalIncoming.get(edge.target) ?? 0) + 1);
    }
  }
  for (const node of graph.nodes) {
    const edges = outgoing.get(node.id) ?? [];
    if ((node.type === 'start' || node.type === 'stage' || node.type === 'loop_start' || node.type === 'parallel_join') && (edges.length !== 1 || edges[0]?.type !== 'default')) errors.push(`节点“${node.id}”必须有且仅有一个默认出口`);
      if (node.type === 'parallel_split' && (edges.length < 2 || edges.length > 5 || edges.some(edge => edge.type !== 'default'))) errors.push(`并行分支节点“${node.id}”必须有二至五个默认出口`);
      if (node.type === 'parallel_split') validateParallelExitHandles(node.id, edges, errors);
    if (node.type === 'condition') {
      const count = edges.filter(edge => edge.type === 'condition').length;
      const configured = node.conditionExitCount ?? count;
      if (
        !Number.isSafeInteger(configured)
        || configured < 1
        || configured > 5
        || count > configured
        || edges.filter(edge => edge.type === 'default').length !== 1
        || edges.length !== count + 1
      ) errors.push(`条件节点“${node.id}”必须配置一至五个条件出口和一个默认出口`);
    }
    if (node.type === 'loop_end' && (edges.filter(edge => edge.type === 'default').length !== 1 || edges.filter(edge => edge.type === 'loop_back').length !== 1 || edges.length !== 2)) errors.push(`循环判断节点“${node.id}”必须各有一个默认和循环回边出口`);
  }
  for (const node of graph.nodes) {
    if (node.type === 'parallel_join') {
      const count = incoming.get(node.id) ?? 0;
      if (count < 2 || count > 5) errors.push(`并行汇合节点“${node.id}”必须有二至五条入线`);
    } else if (node.type !== 'start' && (normalIncoming.get(node.id) ?? 0) > 1) {
      errors.push(`节点“${node.id}”有多条入线，请使用并行汇合节点`);
    }
  }
  for (const node of graph.nodes.filter((item): item is Extract<WorkflowNode, { type: 'loop_end' }> => item.type === 'loop_end')) {
    const start = ids.get(node.startNodeId);
    if (!start || start.type !== 'loop_start' || start.loopId !== node.loopId) errors.push(`循环判断节点“${node.id}”未匹配循环开始节点`);
    if (!graph.edges.some(edge => edge.type === 'loop_back' && edge.source === node.id && edge.target === node.startNodeId)) errors.push(`循环判断节点“${node.id}”缺少回边`);
  }
  for (const edge of graph.edges) {
    if (edge.type !== 'condition') continue;
    const source = ids.get(edge.source);
    if (source?.type !== 'condition') { errors.push(`条件边“${edge.id}”必须从条件节点发出`); continue; }
    const accepted = new Set(source.inputNodeIds);
    if ((Array.isArray(edge.condition.inputNodeIds) ? edge.condition.inputNodeIds : []).some(id => !accepted.has(id))) errors.push(`条件边“${edge.id}”引用了未接收的信息`);
  }
  return [...new Set(errors)];
}

function ordinaryReachable(graph: WorkflowGraph, source: string, target: string): boolean {
  const pending = [source];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    if (current === target) return true;
    visited.add(current);
    pending.push(...graph.edges.filter(edge => edge.source === current && edge.type !== 'loop_back').map(edge => edge.target));
  }
  return false;
}

export function validateWorkflowConnection(graph: WorkflowGraph, connection: WorkflowConnectionDraft): string | null {
  const source = graph.nodes.find(node => node.id === connection.source);
  const target = graph.nodes.find(node => node.id === connection.target);
  if (!source || !target) return '连接引用的节点不存在';
  if (source.id === target.id) return '节点不允许自连';
  if (graph.edges.some(edge => edge.source === source.id && edge.target === target.id)) return '两个节点之间不允许重复边';
  if (connection.kind === 'loop_back') {
    return source.type === 'loop_end' && target.type === 'loop_start' && target.id === source.startNodeId ? null : '循环回边必须连接对应的循环开始节点';
  }
  if (connection.kind === 'condition') {
    if (source.type !== 'condition') return '条件出口只能从条件节点发出';
    const conditionIndex = connection.conditionIndex;
    const configured = source.conditionExitCount
      ?? graph.edges.filter(edge => edge.source === source.id && edge.type === 'condition').length;
    if (!Number.isSafeInteger(conditionIndex) || conditionIndex! < 1 || conditionIndex! > configured) {
      return '请从已添加的条件出口创建连线';
    }
    if (graph.edges.some(edge => edge.source === source.id && edge.type === 'condition' && edge.conditionIndex === conditionIndex)) {
      return `条件 ${conditionIndex} 已连接`;
    }
  }
  if (source.type === 'parallel_split') {
    if (connection.kind !== 'default') return '并行分支只能创建默认分支连线';
    const match = /^parallel-([1-5])$/.exec(connection.sourceHandle ?? '');
    if (!match) return '请选择并行出口';
    const exitNumber = Number(match[1]);
    if (graph.edges.some(edge => edge.source === source.id && edge.sourceHandle === connection.sourceHandle)) {
      return `并行出口 ${exitNumber} 已连接`;
    }
  }
  if (connection.kind === 'default' && source.type === 'end') return '结束节点不能创建出口';
  if (ordinaryReachable(graph, target.id, source.id)) return '普通边不允许形成环';
  if (target.type !== 'parallel_join' && graph.edges.filter(edge => edge.target === target.id).length >= 1) {
    return `节点“${target.id}”只允许一条入线，请使用并行汇合节点`;
  }
  return null;
}

function kinds(source: WorkflowNode): WorkflowEdge['type'][] {
    if (source.type === 'condition') return ['condition', 'default'];
  if (source.type === 'loop_end') return ['loop_back', 'default'];
  if (source.type === 'end') return [];
  return ['default'];
}

export function availableWorkflowEdgeKinds(graph: WorkflowGraph, sourceId: string, targetId: string, ignoredEdgeId?: string): WorkflowEdge['type'][] {
  const source = graph.nodes.find(node => node.id === sourceId);
  if (!source) return [];
  const without = ignoredEdgeId ? { ...graph, edges: graph.edges.filter(edge => edge.id !== ignoredEdgeId) } : graph;
  return kinds(source).filter(kind => validateWorkflowConnection(without, { source: sourceId, target: targetId, kind }) === null);
}

export function defaultCondition(): WorkflowCondition {
  return { type: 'llm_judgment', agentId: '', prompt: '', inputNodeIds: [] };
}

export function addWorkflowConnection(graph: WorkflowGraph, connection: WorkflowConnectionDraft): { graph: WorkflowGraph; error: string | null } {
  const error = validateWorkflowConnection(graph, connection);
  if (error) return { graph, error };
  const id = `edge-${graph.edges.length + 1}`;
  const source = graph.nodes.find(node => node.id === connection.source);
  const handleFields = {
    ...(connection.sourceHandle ? { sourceHandle: connection.sourceHandle } : {}),
    ...(connection.targetHandle ? { targetHandle: connection.targetHandle } : {}),
  };
  const edge: WorkflowEdge = connection.kind === 'condition'
    ? {
        id, source: connection.source, target: connection.target, type: 'condition',
        condition: clone(
          connection.condition
          ?? (source?.type === 'condition' && connection.conditionIndex
            ? source.conditions?.[connection.conditionIndex - 1]
            : undefined)
          ?? defaultCondition(),
        ),
        ...(connection.conditionIndex === undefined ? {} : { conditionIndex: connection.conditionIndex }),
        ...handleFields,
      }
    : { id, source: connection.source, target: connection.target, type: connection.kind, ...handleFields };
  return { graph: { ...clone(graph), edges: [...clone(graph.edges), edge] }, error: null };
}

export function removeWorkflowNode(graph: WorkflowGraph, nodeId: string): { graph: WorkflowGraph; error: string | null } {
  const node = graph.nodes.find(item => item.id === nodeId);
  if (!node) return { graph, error: `节点“${nodeId}”不存在` };
  if (node.type === 'start') return { graph, error: '开始节点不能删除' };
  const removed = new Set([nodeId]);
  if (node.type === 'loop_start' || node.type === 'loop_end') {
    graph.nodes.filter(item => (item.type === 'loop_start' || item.type === 'loop_end') && item.loopId === node.loopId).forEach(item => removed.add(item.id));
  }
  return { graph: { ...clone(graph), nodes: graph.nodes.filter(node => !removed.has(node.id)), edges: graph.edges.filter(edge => !removed.has(edge.source) && !removed.has(edge.target)) }, error: null };
}

const elk = new ELK();
export async function autoLayoutWorkflow(graph: WorkflowGraph): Promise<WorkflowGraph> {
  const layout = await elk.layout({
    id: 'workflow',
    layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.spacing.nodeNode': '52', 'elk.layered.spacing.nodeNodeBetweenLayers': '88' },
    children: graph.nodes.map(node => ({ id: node.id, width: NODE_WIDTH, height: NODE_HEIGHT })),
    edges: graph.edges.filter(edge => edge.type !== 'loop_back').map(edge => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });
  const positions = new Map((layout.children ?? []).map(node => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }]));
  return { ...clone(graph), nodes: graph.nodes.map(node => ({ ...clone(node), position: positions.get(node.id) ?? node.position ?? { x: 0, y: 0 } })) };
}
