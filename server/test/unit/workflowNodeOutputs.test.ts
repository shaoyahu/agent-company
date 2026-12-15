import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ProjectRepo } from '../../src/store/repository.js';
import { WorkflowNodeOutputRepo } from '../../src/store/workflowNodeOutputs.js';
import { cleanupDB, freshDB } from '../helpers/db.js';
import Database from 'better-sqlite3';

let fixture: ReturnType<typeof freshDB>;

before(() => {
  fixture = freshDB();
  new ProjectRepo().create({
    id: 'project-1', title: '项目', boss: 'boss', status: 'idea', phase: 'idea', metadata: {},
  });
});
after(() => cleanupDB(fixture.dir, fixture.path));

test('节点输出可创建、完成并按轮次读取', () => {
  const repo = new WorkflowNodeOutputRepo();
  const running = repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-a', workflowNodeType: 'stage',
    runId: 'run-a', iteration: 0, inputSnapshot: [], createdAt: 1,
  });
  assert.equal(running.status, 'running');
  const completed = repo.complete('project-1', 'run-a', {
    outputText: '设计完成',
    outputTaskIds: ['task-1'],
    outputFileRefs: ['design.md'],
    controlResult: { type: 'condition', matched: true },
  });
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.controlResult, { type: 'condition', matched: true });
  assert.equal(repo.findLatestCompleted('project-1', 'stage-a', 0)?.outputText, '设计完成');
  assert.equal(repo.findLatestCompleted('project-1', 'stage-a', 1), null);
  assert.equal(repo.findLatestCompletedAnyIteration('project-1', 'stage-a')?.outputText, '设计完成');
});

test('重复创建同一运行记录不覆盖输入，失败记录不可作为成功输出读取', () => {
  const repo = new WorkflowNodeOutputRepo();
  const first = repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-b', workflowNodeType: 'stage',
    runId: 'run-b', iteration: 1,
    inputSnapshot: [{
      sourceNodeId: 'start', sourceRunId: 'run-start', sourceName: '开始',
      outputText: '原始需求', outputFileRefs: [],
    }],
    createdAt: 2,
  });
  const duplicate = repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-b', workflowNodeType: 'stage',
    runId: 'run-b', iteration: 1, inputSnapshot: [], createdAt: 3,
  });
  assert.deepEqual(duplicate.inputSnapshot, first.inputSnapshot);

  repo.fail('project-1', 'run-b', '执行失败');
  assert.equal(repo.findLatestCompleted('project-1', 'stage-b', 1), null);
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('重复创建同一运行记录不覆盖输入，failed 终态可读取且 running 不可读取', () => {
  const repo = new WorkflowNodeOutputRepo();
  const first = repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-b', workflowNodeType: 'stage',
    runId: 'run-b', iteration: 1,
    inputSnapshot: [{
      sourceNodeId: 'start', sourceRunId: 'run-start', sourceName: '开始',
      outputText: '原始需求', outputFileRefs: [],
    }],
    createdAt: 2,
  });
  const duplicate = repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-b', workflowNodeType: 'stage',
    runId: 'run-b', iteration: 1, inputSnapshot: [], createdAt: 3,
  });
  assert.deepEqual(duplicate.inputSnapshot, first.inputSnapshot);

  repo.fail('project-1', 'run-b', {
    error: '执行失败',
    outputText: '验证失败摘要',
    outputTaskIds: ['task-failed'],
    outputFileRefs: [],
    outputArtifactIds: ['test-failed'],
  });
  assert.equal(repo.findLatestCompleted('project-1', 'stage-b', 1), null);
  assert.deepEqual(
    repo.findLatestTerminal('project-1', 'stage-b', 1)?.outputArtifactIds,
    ['test-failed'],
  );
  assert.equal(
    repo.findLatestTerminalAnyIteration('project-1', 'stage-b')?.outputText,
    '验证失败摘要',
  );

  repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-b', workflowNodeType: 'stage',
    runId: 'run-b-running', iteration: 2, inputSnapshot: [], createdAt: 4,
  });
  assert.equal(repo.findLatestTerminal('project-1', 'stage-b', 2), null);
})

test('节点 Artifact ID 只接受严格 JSON 字符串数组', () => {
  const repo = new WorkflowNodeOutputRepo();
  repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-c', workflowNodeType: 'stage',
    runId: 'run-c', iteration: 0, inputSnapshot: [], createdAt: 4,
  });
  const db = new Database(fixture.path);
  try {
    for (const invalid of [
      '{',
      '{}',
      '["ok",1]',
      'null',
      '[""]',
      '["   "]',
      '["__proto__"]',
      '["constructor"]',
    ]) {
      db.prepare(
        'UPDATE workflow_node_outputs SET output_artifact_ids = ? WHERE run_id = ?',
      ).run(invalid, 'run-c');
      assert.throws(
        () => repo.getByRun('project-1', 'run-c'),
        /节点输出 Artifact 引用/,
      );
    }
  } finally {
    db.close();
  }
})

test('旧输入快照缺少 Artifact 字段兼容空数组，字段存在 hostile 值时拒绝', () => {
  const repo = new WorkflowNodeOutputRepo();
  repo.createRunning({
    projectId: 'project-1', workflowNodeId: 'stage-d', workflowNodeType: 'stage',
    runId: 'run-d', iteration: 0, inputSnapshot: [], createdAt: 5,
  });
  const db = new Database(fixture.path);
  const base = {
    sourceNodeId: 'source',
    sourceRunId: 'source-run',
    sourceName: '来源',
    outputText: '输出',
    outputFileRefs: [],
  };
  try {
    db.prepare(
      'UPDATE workflow_node_outputs SET input_snapshot = ? WHERE run_id = ?',
    ).run(JSON.stringify([base]), 'run-d');
    assert.deepEqual(
      repo.getByRun('project-1', 'run-d')?.inputSnapshot[0]?.outputArtifactIds,
      [],
    );

    for (const invalid of ['', '   ', '__proto__', 'constructor']) {
      db.prepare(
        'UPDATE workflow_node_outputs SET input_snapshot = ? WHERE run_id = ?',
      ).run(JSON.stringify([{ ...base, outputArtifactIds: [invalid] }]), 'run-d');
      assert.throws(
        () => repo.getByRun('project-1', 'run-d'),
        /Artifact 引用/,
      );
    }
  } finally {
    db.close();
  }
})
