import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  createBoundProjectAuthorizerFactory,
  createExecutionRuntime,
} from '../../src/execution/runtime.js';
import { LLMRegistry } from '../../src/llm/registry.js';
import { Orchestrator } from '../../src/orchestrator/index.js';
import { closeDB } from '../../src/store/db.js';
import { cleanupDB, freshDB } from '../helpers/db.js';

let dbDir = '';
let dbPath = '';
let companyRoot = '';

before(() => {
  ({ dir: dbDir, path: dbPath } = freshDB());
  companyRoot = mkdtempSync(join(tmpdir(), 'agent-company-execution-runtime-'));
});

after(() => {
  closeDB();
  cleanupDB(dbDir, dbPath);
  rmSync(companyRoot, { recursive: true, force: true });
});

test('生产执行依赖为 API 与 AgentRuntime 共享同一 Service、Manager 和 Store', () => {
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot,
  });

  assert.equal(
    runtime.agentRuntimeDependencies.executionService,
    runtime.executionService,
  );
  assert.equal(
    runtime.agentRuntimeDependencies.repositoryManager,
    runtime.repositoryManager,
  );
  assert.equal(
    runtime.agentRuntimeDependencies.artifacts,
    runtime.artifacts,
  );
  assert.equal(
    runtime.agentRuntimeDependencies.repositoryBindings,
    runtime.bindings,
  );
  assert.equal(
    runtime.repositoryExecutionDependencies.executionService,
    runtime.executionService,
  );
  assert.equal(
    runtime.repositoryExecutionDependencies.repositoryManager,
    runtime.repositoryManager,
  );
  assert.equal(
    runtime.repositoryExecutionDependencies.approvalBroker,
    runtime.approvalBroker,
  );
});

test('Orchestrator 将共享执行依赖注入其 AgentRuntime', () => {
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot,
  });
  const orchestrator = new Orchestrator(
    new LLMRegistry(),
    {
      name: '测试公司',
      boss: '球球',
      departments: [],
      agents: [],
      llm_providers: [],
    },
    companyRoot,
    {},
    undefined,
    runtime.authorizerFactory,
    runtime.agentRuntimeDependencies,
  );

  assert.equal(
    (orchestrator as any).agentRuntime.managedExecution,
    runtime.agentRuntimeDependencies,
  );
});

test('bound-project authorizer 仅为已绑定项目创建', () => {
  const factory = createBoundProjectAuthorizerFactory({
    bindings: {
      getByProject: (projectId: string) => projectId === 'bound'
        ? { id: 'binding-1' }
        : null,
    } as any,
    runs: {
      listByProject: () => [],
    } as any,
    permissionPolicy: {
      resolve: () => ({
        permission: 'workspace.read',
        decision: 'allow',
        scopeType: 'project',
        scopeId: 'bound',
      }),
    } as any,
    approvalBroker: {
      request: async () => 'allow',
    } as any,
  });

  assert.equal(factory({
    project: { id: 'unbound' },
    task: { id: 'task-1' },
    agent: { id: 'agent-1' },
  } as any), undefined);
  assert.equal(typeof factory({
    project: { id: 'bound' },
    task: { id: 'task-1' },
    agent: { id: 'agent-1' },
  } as any), 'function');
});

test('bound-project authorizer 的 ask 绑定同一 task 活动 run 和单例 Broker', async () => {
  const requestCalls: Array<{
    runId: string;
    permission: string;
    operation: Record<string, unknown>;
    signal: AbortSignal;
  }> = [];
  const factory = createBoundProjectAuthorizerFactory({
    bindings: {
      getByProject: () => ({ id: 'binding-1' }),
    } as any,
    runs: {
      listByProject: () => [
        {
          id: 'other-run',
          agentId: 'agent-1',
          idempotencyKey: 'task:other-task:attempt:0',
          status: 'running',
        },
        {
          id: 'run-1',
          agentId: 'agent-1',
          idempotencyKey: 'task:task-1:attempt:0',
          status: 'running',
        },
      ],
    } as any,
    permissionPolicy: {
      resolve: ({ permission }: { permission: string }) => ({
        permission,
        decision: 'ask',
        scopeType: 'project',
        scopeId: 'p1',
      }),
    } as any,
    approvalBroker: {
      request: async (input: any, signal: AbortSignal) => {
        requestCalls.push({ ...input, signal });
        return 'allow';
      },
    } as any,
    now: () => 1_000,
  });
  const authorize = factory({
    project: { id: 'p1' },
    task: { id: 'task-1' },
    agent: { id: 'agent-1' },
  } as any);
  assert.ok(authorize);

  const decision = await authorize('workspace.delete', {
    toolName: 'edit',
    input: { path: 'src/a.ts' },
  });

  assert.equal(decision, 'allow');
  assert.equal(requestCalls.length, 1);
  assert.equal(requestCalls[0]!.runId, 'run-1');
  assert.equal(requestCalls[0]!.permission, 'workspace.delete');
  assert.deepEqual(requestCalls[0]!.operation, {
    toolName: 'edit',
    input: { path: 'src/a.ts' },
  });
  assert.equal(requestCalls[0]!.signal instanceof AbortSignal, true);
});

test('bound-project authorizer 没有活动 run 时将 ask 安全拒绝且不创建孤立请求', async () => {
  let requestCalls = 0;
  const factory = createBoundProjectAuthorizerFactory({
    bindings: {
      getByProject: () => ({ id: 'binding-1' }),
    } as any,
    runs: {
      listByProject: () => [],
    } as any,
    permissionPolicy: {
      resolve: ({ permission }: { permission: string }) => ({
        permission,
        decision: 'ask',
        scopeType: 'project',
        scopeId: 'p1',
      }),
    } as any,
    approvalBroker: {
      request: async () => {
        requestCalls += 1;
        return 'allow';
      },
    } as any,
  });
  const authorize = factory({
    project: { id: 'p1' },
    task: { id: 'task-1' },
    agent: { id: 'agent-1' },
  } as any);
  assert.ok(authorize);

  assert.equal(
    await authorize('workspace.delete', {
      toolName: 'edit',
      input: { path: 'src/a.ts' },
    }),
    'deny',
  );
  assert.equal(requestCalls, 0);
});
