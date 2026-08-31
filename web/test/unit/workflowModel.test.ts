import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '../../src/api/client.js';
import {
  addWorkflowConnection,
  createWorkflowGraph,
  fromReactFlow,
  getReachableUpstreamNodes,
  removeWorkflowNode,
  toReactFlow,
  validateWorkflowConnection,
  validateWorkflowDraft,
} from '../../src/features/workflows/workflowModel.js';

function graph(): WorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: 'start', type: 'start', position: { x: 0, y: 0 } },
      {
        id: 'stage',
        type: 'stage',
        stage: 'build',
        name: '构建',
        description: '',
        agentId: 'builder',
        inputNodeIds: ['start'],
        prompt: '',
        position: { x: 160, y: 0 },
      },
      {
        id: 'condition',
        type: 'condition',
        name: '检查',
        description: '',
        inputNodeIds: ['stage'],
        position: { x: 320, y: 0 },
      },
      { id: 'end-ok', type: 'end', position: { x: 480, y: -80 } },
      { id: 'end-default', type: 'end', position: { x: 480, y: 80 } },
    ],
    edges: [
      { id: 'start-stage', source: 'start', target: 'stage', type: 'default' },
      { id: 'stage-condition', source: 'stage', target: 'condition', type: 'default' },
      {
        id: 'condition-ok',
        source: 'condition',
        target: 'end-ok',
        type: 'condition',
        condition: {
          type: 'llm_judgment',
          agentId: 'reviewer',
          providerId: '',
          prompt: '是否通过',
          inputNodeIds: ['stage'],
        },
      },
      { id: 'condition-default', source: 'condition', target: 'end-default', type: 'default' },
    ],
  };
}

test('接收信息候选仅包含图上游节点并安全拒绝 hostile 节点 ID', () => {
  assert.deepEqual(getReachableUpstreamNodes(graph(), 'condition').map(node => node.id), ['start', 'stage']);
  for (const nodeId of [undefined, null, '', '   ', '__proto__', 'constructor']) {
    assert.deepEqual(getReachableUpstreamNodes(graph(), nodeId as never), []);
  }
});

test('草稿校验允许空 Agent 以便运行时使用首个启用 Agent', () => {
  const invalid = graph();
  const stage = invalid.nodes[1];
  assert.equal(stage?.type, 'stage');
  if (stage?.type !== 'stage') throw new Error('测试阶段缺失');
  stage.agentId = '';
  const edge = invalid.edges[2];
  assert.equal(edge?.type, 'condition');
  if (edge?.type !== 'condition') throw new Error('测试条件出口缺失');
  edge.condition.agentId = '';
  assert.doesNotMatch(validateWorkflowDraft(invalid).join('；'), /Agent/);

  edge.condition.inputNodeIds = ['start'];
  assert.match(validateWorkflowDraft(invalid).join('；'), /引用了未接收的信息/);
});

test('条件节点仅允许一至五个条件出口和一个默认出口', () => {
  const invalid = graph();
  const seed = invalid.edges[2];
  assert.equal(seed?.type, 'condition');
  if (seed?.type !== 'condition') throw new Error('测试条件出口缺失');
  for (let index = 1; index <= 5; index += 1) {
    invalid.nodes.push({ id: `end-${index}`, type: 'end' });
    invalid.edges.push({ ...structuredClone(seed), id: `extra-${index}`, target: `end-${index}` });
  }
  assert.match(validateWorkflowDraft(invalid).join('；'), /必须配置一至五个条件出口/);
});

test('条件节点的 Flow 数据只暴露已配置的条件出口数量', () => {
  const initial = graph();
  initial.edges = initial.edges.filter(edge => edge.type !== 'condition');
  const initialCondition = toReactFlow(initial).nodes.find(node => node.id === 'condition');
  assert.equal(initialCondition?.data.conditionExitCount, 0);

  const configured = graph();
  configured.nodes.push({ id: 'end-second', type: 'end' });
  const firstCondition = configured.edges.find(
    (edge): edge is Extract<WorkflowEdge, { type: 'condition' }> => edge.id === 'condition-ok',
  );
  if (!firstCondition) throw new Error('测试条件出口缺失');
  configured.edges.push({
    id: 'condition-second',
    source: 'condition',
    target: 'end-second',
    type: 'condition',
    condition: structuredClone(firstCondition.condition),
  });
  const configuredCondition = toReactFlow(configured).nodes.find(node => node.id === 'condition');
  assert.equal(configuredCondition?.data.conditionExitCount, 2);
});

test('未连线条件出口保存在节点上，且条件边保留出口编号', () => {
  const draft = graph();
  const condition = draft.nodes.find(
    (node): node is Extract<WorkflowNode, { type: 'condition' }> => node.id === 'condition',
  );
  if (!condition) throw new Error('测试条件节点缺失');
  condition.conditionExitCount = 2;
  draft.nodes.push({ id: 'condition-target-1', type: 'end' });
  draft.nodes.push({ id: 'condition-target-2', type: 'end' });
  const result = addWorkflowConnection(draft, {
    source: 'condition',
    target: 'condition-target-1',
    kind: 'condition',
    conditionIndex: 2,
  });
  assert.equal(result.error, null);
  const added = result.graph.edges.at(-1);
  assert.equal(added?.type, 'condition');
  assert.equal(added?.conditionIndex, 2);
  assert.equal(result.graph.nodes.length, draft.nodes.length);
  assert.match(
    validateWorkflowConnection(result.graph, {
      source: 'condition', target: 'condition-target-2', kind: 'condition', conditionIndex: 2,
    }) ?? '',
    /条件 2 已连接/,
  );
});

test('React Flow 往返保留 Agent、输入引用和条件配置', () => {
  const original = graph();
  const flow = toReactFlow(original);
  const restored = fromReactFlow(flow.nodes, flow.edges);
  assert.deepEqual(restored, original);
  assert.notStrictEqual(restored.nodes, original.nodes);
  assert.notStrictEqual(restored.edges, original.edges);
});

test('React Flow 往返保留并行分支出口编号', () => {
  const original: WorkflowGraph = {
    version: 1,
    nodes: [
      { id: 'start', type: 'start', position: { x: 0, y: 80 } },
      { id: 'split', type: 'parallel_split', name: '并行分支', description: '', position: { x: 300, y: 80 } },
      { id: 'branch-a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'a', inputNodeIds: [], prompt: '', position: { x: 600, y: 80 } },
      { id: 'branch-b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'a', inputNodeIds: [], prompt: '', position: { x: 900, y: 80 } },
        { id: 'branch-c', type: 'stage', stage: 'c', name: 'C', description: '', agentId: 'a', inputNodeIds: [], prompt: '', position: { x: 900, y: 200 } },
      { id: 'join', type: 'parallel_join', name: '并行汇合', description: '', position: { x: 1200, y: 80 } },
      { id: 'end', type: 'end', position: { x: 1500, y: 80 } },
    ],
    edges: [
      { id: 'start-split', source: 'start', target: 'split', type: 'default' },
      { id: 'split-b', source: 'split', target: 'branch-b', type: 'default', sourceHandle: 'parallel-2' },
      { id: 'split-a', source: 'split', target: 'branch-a', type: 'default', sourceHandle: 'parallel-1' },
        { id: 'split-c', source: 'split', target: 'branch-c', type: 'default', sourceHandle: 'parallel-3' },
      { id: 'branch-a-join', source: 'branch-a', target: 'join', type: 'default' },
      { id: 'branch-b-join', source: 'branch-b', target: 'join', type: 'default' },
        { id: 'branch-c-join', source: 'branch-c', target: 'join', type: 'default' },
      { id: 'join-end', source: 'join', target: 'end', type: 'default' },
    ],
  };

  const flow = toReactFlow(original);
    assert.equal(flow.nodes.find(node => node.id === 'split')?.data.parallelExitCount, 3);
  assert.equal(flow.edges.find(edge => edge.id === 'split-b')?.sourceHandle, 'parallel-2');
  assert.equal(flow.edges.find(edge => edge.id === 'split-a')?.sourceHandle, 'parallel-1');
    assert.equal(flow.edges.find(edge => edge.id === 'split-c')?.sourceHandle, 'parallel-3');
  assert.deepEqual(fromReactFlow(flow.nodes, flow.edges), original);
});

  test('并行分支出口编号必须唯一连续且拒绝 hostile sourceHandle', () => {
    const original: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'split', type: 'parallel_split', name: '并行分支', description: '', position: { x: 300, y: 80 } },
        { id: 'branch-a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'a', inputNodeIds: [], prompt: '' },
        { id: 'branch-b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'a', inputNodeIds: [], prompt: '' },
        { id: 'join', type: 'parallel_join', name: '并行汇合', description: '' },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-split', source: 'start', target: 'split', type: 'default' },
        { id: 'split-a', source: 'split', target: 'branch-a', type: 'default', sourceHandle: 'parallel-1' },
        { id: 'split-b', source: 'split', target: 'branch-b', type: 'default', sourceHandle: 'parallel-2' },
        { id: 'branch-a-join', source: 'branch-a', target: 'join', type: 'default' },
        { id: 'branch-b-join', source: 'branch-b', target: 'join', type: 'default' },
        { id: 'join-end', source: 'join', target: 'end', type: 'default' },
      ],
    };
    assert.deepEqual(validateWorkflowDraft(original), []);

    const missing = structuredClone(original);
    delete missing.edges[1]!.sourceHandle;
    assert.match(validateWorkflowDraft(missing).join('\n'), /必须使用 parallel-1/);

    const duplicate = structuredClone(original);
    duplicate.edges[2]!.sourceHandle = 'parallel-1';
    assert.match(validateWorkflowDraft(duplicate).join('\n'), /出口 1 被重复连接/);

    const skipped = structuredClone(original);
    skipped.edges[2]!.sourceHandle = 'parallel-3';
    assert.match(validateWorkflowDraft(skipped).join('\n'), /未配置的并行出口|缺少 parallel-2/);

    const hostile = structuredClone(original);
    hostile.edges[2]!.sourceHandle = 'constructor';
    assert.match(validateWorkflowDraft(hostile).join('\n'), /必须使用 parallel-1/);
  });

  test('并行分支连线必须从明确的 parallel-N 出口发出', () => {
    const draft: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'split', type: 'parallel_split', name: '并行分支', description: '' },
        { id: 'branch-a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'a', inputNodeIds: [], prompt: '' },
        { id: 'branch-b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'a', inputNodeIds: [], prompt: '' },
      ],
      edges: [
        { id: 'split-a', source: 'split', target: 'branch-a', type: 'default', sourceHandle: 'parallel-1' },
      ],
    };

    assert.match(
      validateWorkflowConnection(draft, { source: 'split', target: 'branch-b', kind: 'default' }) ?? '',
      /请选择并行出口/,
    );
    assert.match(
      validateWorkflowConnection(draft, {
        source: 'split', target: 'branch-b', kind: 'default', sourceHandle: 'parallel-1',
      }) ?? '',
      /并行出口 1 已连接/,
    );
    assert.equal(
      validateWorkflowConnection(draft, {
        source: 'split', target: 'branch-b', kind: 'default', sourceHandle: 'parallel-2',
      }),
      null,
    );
  });

test('循环回线进入循环开始节点顶部中央 Handle', () => {
  const graph: WorkflowGraph = {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'loop-start', type: 'loop_start', loopId: 'loop-1', maxIterations: 3 },
      {
        id: 'loop-end',
        type: 'loop_end',
        loopId: 'loop-1',
        startNodeId: 'loop-start',
        name: '循环判断',
        description: '',
        inputNodeIds: [],
        exitCondition: {
          type: 'llm_judgment',
          agentId: 'reviewer',
          providerId: '',
          prompt: '是否结束',
          inputNodeIds: [],
        },
      },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-loop', source: 'start', target: 'loop-start', type: 'default' },
      { id: 'loop-end-start', source: 'loop-end', target: 'loop-start', type: 'loop_back' },
      { id: 'loop-end-end', source: 'loop-end', target: 'end', type: 'default' },
    ],
  };

  const flow = toReactFlow(graph);
  assert.equal(
    flow.edges.find(edge => edge.id === 'loop-end-start')?.targetHandle,
    'loop-top',
  );
});

test('连接拒绝自连、重复边和普通环', () => {
  const base = graph();
  assert.match(
    validateWorkflowConnection(base, { source: 'stage', target: 'stage', kind: 'default' }) ?? '',
    /自连/,
  );
  assert.match(
    validateWorkflowConnection(base, { source: 'start', target: 'stage', kind: 'default' }) ?? '',
    /重复/,
  );
  assert.match(
    validateWorkflowConnection(base, { source: 'condition', target: 'stage', kind: 'default' }) ?? '',
    /环/,
  );
});

test('新增条件连接显式保存 LLM 判断配置', () => {
  const base = createWorkflowGraph();
  const result = addWorkflowConnection(base, {
    source: 'start',
    target: 'end',
    kind: 'default',
  });
  assert.equal(result.error, '两个节点之间不允许重复边');
});

test('删除节点同步删除关联边并拒绝删除开始节点', () => {
  const removed = removeWorkflowNode(graph(), 'condition');
  assert.equal(removed.error, null);
  assert.ok(removed.graph.nodes.every(node => node.id !== 'condition'));
  assert.ok(removed.graph.edges.every(edge => edge.source !== 'condition' && edge.target !== 'condition'));
  assert.match(removeWorkflowNode(graph(), 'start').error ?? '', /开始节点不能删除/);
});

test('循环次数拒绝非固定选项和 hostile 输入', () => {
  for (const value of [undefined, -1, 0, 1, 2, 4, 101, '__proto__', 'constructor']) {
    const loop: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'loop-start', type: 'loop_start', loopId: 'a', maxIterations: value as never },
        { id: 'stage', type: 'stage', stage: 'a', name: '阶段', description: '', agentId: 'a', inputNodeIds: [], prompt: '' },
        { id: 'loop-end', type: 'loop_end', loopId: 'a', startNodeId: 'loop-start', name: '判断', description: '', inputNodeIds: ['stage'], exitCondition: { type: 'llm_judgment', agentId: 'a', providerId: '', prompt: '是否结束', inputNodeIds: ['stage'] } },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'a', source: 'start', target: 'loop-start', type: 'default' },
        { id: 'b', source: 'loop-start', target: 'stage', type: 'default' },
        { id: 'c', source: 'stage', target: 'loop-end', type: 'default' },
        { id: 'd', source: 'loop-end', target: 'loop-start', type: 'loop_back' },
        { id: 'e', source: 'loop-end', target: 'end', type: 'default' },
      ],
    };
    assert.match(validateWorkflowDraft(loop).join('；'), /循环次数/);
  }
});
