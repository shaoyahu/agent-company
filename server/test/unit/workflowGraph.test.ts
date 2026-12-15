import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WorkflowGraph } from '../../src/workflows/model.js';
import {
  getReachableUpstreamNodeIds,
  normalizeWorkflowGraph,
  validateWorkflowGraph,
} from '../../src/workflows/graph.js';
import { DEFAULT_WORKFLOW } from '../../src/orchestrator/templates.js';

function graph(): WorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'stage',
        type: 'stage',
        stage: 'build',
        name: '构建',
        description: '',
        agentId: 'builder',
        inputNodeIds: ['start'],
        prompt: '',
      },
      {
        id: 'condition',
        type: 'condition',
        name: '检查',
        description: '',
        inputNodeIds: ['stage'],
      },
      { id: 'end-ok', type: 'end' },
      { id: 'end-default', type: 'end' },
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

describe('Agent 流程图校验', () => {
  test('内置标准流程提供完整节点上下文和三次 QA 返工循环', () => {
    const graph = DEFAULT_WORKFLOW.graph;
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    assert.deepEqual(
      graph.nodes.map(node => node.id),
      ['start', 'prd', 'design', 'loop-start', 'development', 'qa', 'loop-end', 'delivery', 'end'],
    );
    assert.deepEqual(
      graph.edges.map(edge => [edge.source, edge.target, edge.type]),
      [
        ['start', 'prd', 'default'],
        ['prd', 'design', 'default'],
        ['design', 'loop-start', 'default'],
        ['loop-start', 'development', 'default'],
        ['development', 'qa', 'default'],
        ['qa', 'loop-end', 'default'],
        ['loop-end', 'loop-start', 'loop_back'],
        ['loop-end', 'delivery', 'default'],
        ['delivery', 'end', 'default'],
      ],
    );
    const prd = nodes.get('prd');
    const design = nodes.get('design');
    const development = nodes.get('development');
    const qa = nodes.get('qa');
    const loopStart = nodes.get('loop-start');
    const loopEnd = nodes.get('loop-end');
    const delivery = nodes.get('delivery');
    assert.equal(prd?.type, 'stage');
    assert.equal(design?.type, 'stage');
    assert.equal(development?.type, 'stage');
    assert.equal(qa?.type, 'stage');
    assert.equal(loopStart?.type, 'loop_start');
    assert.equal(loopEnd?.type, 'loop_end');
    assert.equal(delivery?.type, 'stage');
    if (
      prd?.type !== 'stage'
      || design?.type !== 'stage'
      || development?.type !== 'stage'
      || qa?.type !== 'stage'
      || loopStart?.type !== 'loop_start'
      || loopEnd?.type !== 'loop_end'
      || delivery?.type !== 'stage'
    ) throw new Error('内置流程节点结构不完整');
    assert.deepEqual(prd.inputNodeIds, ['start']);
    assert.deepEqual(design.inputNodeIds, ['prd']);
    assert.deepEqual(development.inputNodeIds, ['prd', 'design', 'loop-end']);
    assert.deepEqual(qa.inputNodeIds, ['development']);
    assert.deepEqual(loopEnd.inputNodeIds, ['development', 'qa']);
    assert.deepEqual(loopEnd.exitCondition.inputNodeIds, ['development', 'qa']);
    assert.deepEqual(delivery.inputNodeIds, ['prd', 'design', 'development', 'qa']);
    assert.equal(loopStart.maxIterations, 3);
    assert.equal(prd.agentId, '');
    assert.equal(loopEnd.exitCondition.agentId, '');
    assert.match(loopEnd.exitCondition.prompt, /\[\[循环: 继续\]\]/);
    assert.match(loopEnd.exitCondition.prompt, /\[\[循环: 结束\]\]/);
  });

  test('合法 Agent 阶段和条件出口通过', () => {
    assert.doesNotThrow(() => validateWorkflowGraph(graph()));
  });

  test('新图写入拒绝旧审批节点和审批出口', () => {
    const legacyNode = graph() as unknown as {
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
    };
    legacyNode.nodes[2]!.type = 'scheduler_approval';
    legacyNode.edges[2]!.type = 'approved';

    assert.throws(
      () => validateWorkflowGraph(legacyNode as unknown as WorkflowGraph),
      /不支持的流程图节点类型|不支持的流程图边类型/,
    );
  });

  test('新图写入拒绝非对象节点和边，且不泄露底层 TypeError', () => {
    const invalidNode = {
      version: 1,
      nodes: [null],
      edges: [],
    } as unknown as WorkflowGraph;
    const invalidEdge = {
      version: 1,
      nodes: [{ id: 'start', type: 'start' }, { id: 'end', type: 'end' }],
      edges: [null],
    } as unknown as WorkflowGraph;

    assert.throws(() => validateWorkflowGraph(invalidNode), /节点格式无效/);
    assert.throws(() => validateWorkflowGraph(invalidEdge), /边格式无效/);
  });

  test('拒绝 start 无法到达的孤立节点', () => {
    assert.throws(
      () => validateWorkflowGraph({
        version: 1,
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'end', type: 'end' },
          { id: 'orphan', type: 'end' },
        ],
        edges: [
          { id: 'start-end', source: 'start', target: 'end', type: 'default' },
        ],
      }),
      /start 无法到达节点“orphan”/,
    );
  });

  test('阶段允许空 Agent 以便运行时采用默认 Agent，接收信息仍必须是上游节点', () => {
    const defaultAgent = graph();
    const stage = defaultAgent.nodes[1];
    assert.equal(stage?.type, 'stage');
    if (stage?.type !== 'stage') throw new Error('测试阶段缺失');
    stage.agentId = '';
    assert.doesNotThrow(() => validateWorkflowGraph(defaultAgent));

    const invalidInput = graph();
    const inputStage = invalidInput.nodes[1];
    assert.equal(inputStage?.type, 'stage');
    if (inputStage?.type !== 'stage') throw new Error('测试阶段缺失');
    inputStage.inputNodeIds = ['end-ok'];
    assert.throws(() => validateWorkflowGraph(invalidInput), /不是图上游节点/);
  });

  test('条件出口允许空 Agent，提示词且引用仍必须为接收信息子集', () => {
    const invalid = graph();
    const edge = invalid.edges[2];
    assert.equal(edge?.type, 'condition');
    if (edge?.type !== 'condition') throw new Error('测试条件出口缺失');
    edge.condition.agentId = '';
    assert.doesNotThrow(() => validateWorkflowGraph(invalid));

    edge.condition.inputNodeIds = ['start'];
    assert.throws(() => validateWorkflowGraph(invalid), /引用了未接收的信息/);
  });

  test('条件节点要求一至五个条件出口和一个默认出口', () => {
    const invalid = graph();
    const base = invalid.edges[2];
    assert.equal(base?.type, 'condition');
    if (base?.type !== 'condition') throw new Error('测试条件出口缺失');
    for (let index = 1; index <= 5; index += 1) {
      invalid.nodes.push({ id: `end-${index}`, type: 'end' });
      invalid.edges.push({
        ...structuredClone(base),
        id: `condition-${index}`,
        target: `end-${index}`,
      });
    }
      assert.throws(() => validateWorkflowGraph(invalid), /必须配置一至五个条件出口/);
  });

    test('条件出口数量可先于连线保存，条件边必须引用唯一已配置编号', () => {
      const pending = graph();
      const condition = pending.nodes[2];
      assert.equal(condition?.type, 'condition');
      if (condition?.type !== 'condition') throw new Error('测试条件节点缺失');
      condition.conditionExitCount = 2;
      assert.doesNotThrow(() => validateWorkflowGraph(pending));

      const duplicate = structuredClone(pending);
      const base = duplicate.edges[2];
      assert.equal(base?.type, 'condition');
      if (base?.type !== 'condition') throw new Error('测试条件边缺失');
      base.conditionIndex = 1;
      duplicate.edges.push({ ...structuredClone(base), id: 'condition-duplicate', conditionIndex: 1 });
      assert.throws(() => validateWorkflowGraph(duplicate), /被重复连接/);
    });

    test('并行分支出口必须显式使用唯一连续编号', () => {
      const valid = {
        version: 1,
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'split', type: 'parallel_split', name: '并行分支', description: '' },
          { id: 'a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'join', type: 'parallel_join', name: '并行汇合', description: '' },
          { id: 'end', type: 'end' },
        ],
        edges: [
          { id: 'start-split', source: 'start', target: 'split', type: 'default' },
          { id: 'split-b', source: 'split', target: 'b', type: 'default', sourceHandle: 'parallel-2' },
          { id: 'split-a', source: 'split', target: 'a', type: 'default', sourceHandle: 'parallel-1' },
          { id: 'a-join', source: 'a', target: 'join', type: 'default' },
          { id: 'b-join', source: 'b', target: 'join', type: 'default' },
          { id: 'join-end', source: 'join', target: 'end', type: 'default' },
        ],
      } as WorkflowGraph;
      assert.doesNotThrow(() => validateWorkflowGraph(valid));

      const missing = structuredClone(valid);
      delete missing.edges[1]!.sourceHandle;
      assert.throws(() => validateWorkflowGraph(missing), /必须使用 parallel-1/);

      const duplicate = structuredClone(valid);
      duplicate.edges[1]!.sourceHandle = 'parallel-1';
      assert.throws(() => validateWorkflowGraph(duplicate), /出口 1 被重复连接/);

      const skipped = structuredClone(valid);
      skipped.edges[1]!.sourceHandle = 'parallel-3';
      assert.throws(() => validateWorkflowGraph(skipped), /未配置的并行出口|缺少 parallel-2/);

      const hostile = structuredClone(valid);
      hostile.edges[1]!.sourceHandle = '__proto__';
      assert.throws(() => validateWorkflowGraph(hostile), /必须使用 parallel-1/);
    });

    test('并行分支当前仅支持阶段节点直接汇合到同一个 join', () => {
      const valid = {
        version: 1,
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'split', type: 'parallel_split', name: '并行分支', description: '' },
          { id: 'a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'join', type: 'parallel_join', name: '并行汇合', description: '' },
          { id: 'end', type: 'end' },
        ],
        edges: [
          { id: 'start-split', source: 'start', target: 'split', type: 'default' },
          { id: 'split-a', source: 'split', target: 'a', type: 'default', sourceHandle: 'parallel-1' },
          { id: 'split-b', source: 'split', target: 'b', type: 'default', sourceHandle: 'parallel-2' },
          { id: 'a-join', source: 'a', target: 'join', type: 'default' },
          { id: 'b-join', source: 'b', target: 'join', type: 'default' },
          { id: 'join-end', source: 'join', target: 'end', type: 'default' },
        ],
      } as WorkflowGraph;

      const nonStageBranch = structuredClone(valid);
      nonStageBranch.edges[1]!.target = 'join';
      assert.throws(() => validateWorkflowGraph(nonStageBranch), /parallel-1.*必须直接连接阶段节点/);

      const indirectBranch = structuredClone(valid);
      indirectBranch.nodes.push({ id: 'middle', type: 'stage', stage: 'middle', name: '中间', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' });
      indirectBranch.edges[3] = { id: 'a-middle', source: 'a', target: 'middle', type: 'default' };
      indirectBranch.edges.push({ id: 'middle-join', source: 'middle', target: 'join', type: 'default' });
      assert.throws(() => validateWorkflowGraph(indirectBranch), /分支阶段“a”必须直接连接到并行汇合节点/);

      const splitJoin = structuredClone(valid);
      splitJoin.nodes.push({ id: 'other-join', type: 'parallel_join', name: '其他汇合', description: '' });
      splitJoin.edges[4] = { id: 'b-other-join', source: 'b', target: 'other-join', type: 'default' };
      splitJoin.edges.push({ id: 'other-join-end', source: 'other-join', target: 'end', type: 'default' });
      assert.throws(() => validateWorkflowGraph(splitJoin), /必须汇合到同一个并行汇合节点/);
    });

    test('并行汇合拒绝非同组分支额外入线', () => {
      const invalid = {
        version: 1,
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'gate', type: 'condition', name: '前置判断', description: '', inputNodeIds: ['start'] },
          { id: 'split', type: 'parallel_split', name: '并行分支', description: '' },
          { id: 'a', type: 'stage', stage: 'a', name: 'A', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'b', type: 'stage', stage: 'b', name: 'B', description: '', agentId: 'builder', inputNodeIds: [], prompt: '' },
          { id: 'join', type: 'parallel_join', name: '并行汇合', description: '' },
          { id: 'end', type: 'end' },
        ],
        edges: [
          { id: 'start-gate', source: 'start', target: 'gate', type: 'default' },
          { id: 'gate-split', source: 'gate', target: 'split', type: 'default' },
          {
            id: 'gate-join',
            source: 'gate',
            target: 'join',
            type: 'condition',
            conditionIndex: 1,
            condition: { type: 'llm_judgment', agentId: '', prompt: '直接汇合', inputNodeIds: ['start'] },
          },
          { id: 'split-a', source: 'split', target: 'a', type: 'default', sourceHandle: 'parallel-1' },
          { id: 'split-b', source: 'split', target: 'b', type: 'default', sourceHandle: 'parallel-2' },
          { id: 'a-join', source: 'a', target: 'join', type: 'default' },
          { id: 'b-join', source: 'b', target: 'join', type: 'default' },
          { id: 'join-end', source: 'join', target: 'end', type: 'default' },
        ],
      } as WorkflowGraph;

      assert.throws(() => validateWorkflowGraph(invalid), /只能接收同一个并行分支节点的分支入线/);
    });

  test('配对循环只接受固定次数或不限次数', () => {
    const makeLoop = (maxIterations: unknown) => ({
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'loop-start', type: 'loop_start', loopId: 'review', maxIterations },
        { id: 'stage', type: 'stage', stage: 'review', name: '评审', description: '', agentId: 'reviewer', inputNodeIds: [], prompt: '' },
        {
          id: 'loop-end',
          type: 'loop_end',
          loopId: 'review',
          startNodeId: 'loop-start',
          name: '循环判断',
          description: '',
          inputNodeIds: ['stage'],
          exitCondition: { type: 'llm_judgment', agentId: 'reviewer', providerId: '', prompt: '是否结束', inputNodeIds: ['stage'] },
        },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-loop', source: 'start', target: 'loop-start', type: 'default' },
        { id: 'loop-stage', source: 'loop-start', target: 'stage', type: 'default' },
        { id: 'stage-end', source: 'stage', target: 'loop-end', type: 'default' },
        { id: 'back', source: 'loop-end', target: 'loop-start', type: 'loop_back' },
        { id: 'exit', source: 'loop-end', target: 'end', type: 'default' },
      ],
    }) as WorkflowGraph;
    for (const count of [3, 10, 20, 40, 100, null]) {
      assert.doesNotThrow(() => validateWorkflowGraph(makeLoop(count)), String(count));
    }
    for (const count of [undefined, -1, 0, 1, 2, 4, 101, '3', '__proto__']) {
      assert.throws(() => validateWorkflowGraph(makeLoop(count)), /循环次数/);
    }
  });

  test('循环体仅允许接收同一循环判断节点的上一轮结论', () => {
    const valid = {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        {
          id: 'pre-stage',
          type: 'stage',
          stage: 'prepare',
          name: '循环前阶段',
          description: '',
          agentId: 'reviewer',
          inputNodeIds: ['start'],
          prompt: '',
        },
        { id: 'loop-start', type: 'loop_start', loopId: 'review', maxIterations: 3 },
        {
          id: 'loop-stage',
          type: 'stage',
          stage: 'review',
          name: '评审',
          description: '',
          agentId: 'reviewer',
          inputNodeIds: ['loop-end'],
          prompt: '',
        },
        {
          id: 'loop-end',
          type: 'loop_end',
          loopId: 'review',
          startNodeId: 'loop-start',
          name: '循环判断',
          description: '',
          inputNodeIds: ['loop-stage'],
          exitCondition: { type: 'llm_judgment', agentId: 'reviewer', prompt: '是否结束', inputNodeIds: ['loop-stage'] },
        },
        {
          id: 'outside',
          type: 'stage',
          stage: 'outside',
          name: '循环外阶段',
          description: '',
          agentId: 'reviewer',
          inputNodeIds: [],
          prompt: '',
        },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-pre', source: 'start', target: 'pre-stage', type: 'default' },
        { id: 'pre-loop', source: 'pre-stage', target: 'loop-start', type: 'default' },
        { id: 'loop-stage', source: 'loop-start', target: 'loop-stage', type: 'default' },
        { id: 'stage-end', source: 'loop-stage', target: 'loop-end', type: 'default' },
        { id: 'back', source: 'loop-end', target: 'loop-start', type: 'loop_back' },
        { id: 'exit', source: 'loop-end', target: 'outside', type: 'default' },
        { id: 'outside-end', source: 'outside', target: 'end', type: 'default' },
      ],
    } as WorkflowGraph;

    assert.doesNotThrow(() => validateWorkflowGraph(valid));
    const beforeLoop = valid.nodes.find((node) => node.id === 'pre-stage');
    assert.equal(beforeLoop?.type, 'stage');
    if (beforeLoop?.type !== 'stage') throw new Error('循环前阶段缺失');
    beforeLoop.inputNodeIds = ['loop-end'];
    assert.throws(() => validateWorkflowGraph(valid), /不是图上游节点/);
  });

  test('上游查找与 hostile 节点 ID 安全', () => {
    assert.deepEqual(getReachableUpstreamNodeIds(graph(), 'condition'), ['start', 'stage']);
    for (const id of [undefined, null, '', '   ', '__proto__', 'constructor']) {
      assert.deepEqual(getReachableUpstreamNodeIds(graph(), id as never), []);
    }
  });
});

describe('旧图规范化', () => {
  test('旧模板阶段变为待选 Agent 的阶段节点', () => {
    const normalized = normalizeWorkflowGraph({
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        {
          id: 'stage',
          type: 'stage',
          stage: 'prd',
          templates: [{ title: '写 PRD', promptTemplate: '产出需求文档' }],
        },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-stage', source: 'start', target: 'stage', type: 'default' },
        { id: 'stage-end', source: 'stage', target: 'end', type: 'default' },
      ],
    });
    const stage = normalized.nodes.find(node => node.id === 'stage');
    assert.equal(stage?.type, 'stage');
    if (stage?.type !== 'stage') throw new Error('迁移阶段缺失');
    assert.equal(stage.agentId, '');
    assert.equal(stage.prompt, '产出需求文档');
    assert.deepEqual(stage.inputNodeIds, []);
    assert.doesNotThrow(() => validateWorkflowGraph(normalized));
  });

  test('旧审批迁移为条件节点、条件出口和默认出口', () => {
    const normalized = normalizeWorkflowGraph({
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'approval', type: 'scheduler_approval', providerId: 'old-provider', prompt: '审批' },
        { id: 'ok', type: 'end' },
        { id: 'fallback', type: 'end' },
      ],
      edges: [
        { id: 'enter', source: 'start', target: 'approval', type: 'default' },
        { id: 'approved', source: 'approval', target: 'ok', type: 'approved' },
        { id: 'rejected', source: 'approval', target: 'fallback', type: 'rejected' },
      ],
    });
    const node = normalized.nodes.find(item => item.id === 'approval');
    assert.equal(node?.type, 'condition');
    const output = normalized.edges.find(edge => edge.id === 'approved');
    assert.equal(output?.type, 'condition');
    const fallback = normalized.edges.find(edge => edge.id === 'rejected');
    assert.equal(fallback?.type, 'default');
    assert.throws(() => validateWorkflowGraph(normalized), /prompt 不能为空/);
  });

  test('规范化保留条件出口数量、未连线条件配置和条件边编号', () => {
    const normalized = normalizeWorkflowGraph({
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        {
          id: 'condition',
          type: 'condition',
          name: '判断',
          description: '',
          inputNodeIds: ['start'],
          conditionExitCount: 2,
          conditions: [
            { type: 'llm_judgment', agentId: '', prompt: '条件 1', inputNodeIds: ['start'] },
            { type: 'llm_judgment', agentId: '', prompt: '条件 2', inputNodeIds: ['start'] },
          ],
        },
        { id: 'end-1', type: 'end' },
        { id: 'end-default', type: 'end' },
      ],
      edges: [
        { id: 'start-condition', source: 'start', target: 'condition', type: 'default' },
        {
          id: 'condition-2',
          source: 'condition',
          target: 'end-1',
          type: 'condition',
          conditionIndex: 2,
          condition: { type: 'llm_judgment', agentId: '', prompt: '条件 2', inputNodeIds: ['start'] },
        },
        { id: 'condition-default', source: 'condition', target: 'end-default', type: 'default' },
      ],
    });

    const condition = normalized.nodes.find(node => node.id === 'condition');
    assert.equal(condition?.type, 'condition');
    if (condition?.type !== 'condition') throw new Error('条件节点缺失');
    assert.equal(condition.conditionExitCount, 2);
    assert.equal(condition.conditions?.[1]?.prompt, '条件 2');
    const edge = normalized.edges.find(item => item.id === 'condition-2');
    assert.equal(edge?.type, 'condition');
    if (edge?.type !== 'condition') throw new Error('条件边缺失');
    assert.equal(edge.conditionIndex, 2);
  });
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('阶段验证命令按参数数组归一化并拒绝畸形配置', () => {
    const source = graph() as unknown as {
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
      version: 1;
    };
    source.nodes[1]!.verificationCommands = [{
      command: '/usr/bin/npm',
      args: ['test'],
      timeoutMs: 60_000,
    }];
    const normalized = normalizeWorkflowGraph(source);
    const stage = normalized.nodes.find(node => node.id === 'stage');
    assert.equal(stage?.type, 'stage');
    if (stage?.type !== 'stage') throw new Error('阶段不存在');
    assert.deepEqual(stage.verificationCommands, [{
      command: '/usr/bin/npm',
      args: ['test'],
      timeoutMs: 60_000,
    }]);
    assert.doesNotThrow(() => validateWorkflowGraph(normalized));

    for (const verificationCommands of [
      'npm test',
      [{ command: 'npm test', args: [], timeoutMs: 60_000 }],
      [{ command: '/usr/bin/npm', args: 'test', timeoutMs: 60_000 }],
      [{ command: '/usr/bin/npm', args: ['test'], timeoutMs: 0 }],
    ]) {
      const invalid = graph() as unknown as {
        nodes: Array<Record<string, unknown>>;
      };
      invalid.nodes[1]!.verificationCommands = verificationCommands;
      assert.throws(
        () => validateWorkflowGraph(invalid as unknown as WorkflowGraph),
        /验证命令/,
      );
    }
  })
