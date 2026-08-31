import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import Fastify from 'fastify';
import {
  registerRepositoryExecutionRoutes,
  type RepositoryExecutionRouteDeps,
} from '../../src/api/repositoryExecution.js';
import {
  ExecutionConflictError,
  ExecutionInternalError,
  ExecutionSecurityError,
  ExecutionValidationError,
} from '../../src/execution/domainErrors.js';

const temporaryPaths: string[] = [];

function makeTemp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

afterEach(() => {
  for (const path of temporaryPaths.splice(0).reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
});

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    projectId: 'p1',
    workflowNodeId: 'build',
    agentId: 'agent-1',
    executorId: 'executor-1',
    repositoryBindingId: 'binding-1',
    idempotencyKey: 'task:task-1:attempt:0',
    baseCommit: 'a'.repeat(40),
    managedBranch: 'agent/p1/run-1',
    worktreePath: '/tmp/worktrees/p1/run-1',
    status: 'completed',
    permissionSnapshot: { 'workspace.read': 'allow' },
    reviewStatus: 'pending',
    cleanupStatus: 'pending',
    cleanupBranchHead: null,
    cleanupOwner: null,
    cleanupLeaseUntil: null,
    startedAt: 10,
    completedAt: 20,
    error: undefined,
    createdAt: 1,
    updatedAt: 20,
    internalRowField: '不能透传',
    ...overrides,
  };
}

function makeHarness() {
  const binding = {
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: '/tmp/repo',
    repositoryIdentity: 'identity-1',
    createdAt: 1,
    updatedAt: 2,
    internalRowField: '不能透传',
  };
  const run = makeRun();
  const approval = {
    id: 'approval-1',
    executionRunId: 'run-1',
    permission: 'workspace.delete',
    operation: {
      action: 'delete',
      path: 'old.ts',
      input: {
        path: 'src/old.ts',
        token: 'secret-token',
        unexpected: '保留',
      },
      error: 'raw stack',
      unexpected: '保留',
    },
    status: 'pending',
    decision: undefined,
    expiresAt: 100,
    resolvedAt: undefined,
    createdAt: 3,
    updatedAt: 3,
    internalRowField: '不能透传',
  };
  const event = {
    id: 'event-1',
    executionRunId: 'run-1',
    sequence: 1,
    type: 'log',
    payload: {
      text: '开始于 file:///Users/private/source/index.ts',
      stream: 'stdout',
      token: 'secret-token',
      unexpected: '必须丢弃',
    },
    truncated: false,
    createdAt: 4,
    internalRowField: '不能透传',
  };
  const artifact = {
    id: 'artifact-1',
    projectId: 'p1',
    taskId: 'task-1',
    executionRunId: 'run-1',
    workflowNodeOutputId: undefined,
    type: 'git_diff',
    path: '/Users/private/.agent-company/artifacts/run-1/diff.patch',
    mimeType: 'text/x-diff',
    sizeBytes: 12,
    sha256: 'b'.repeat(64),
    metadata: {
      changedFileCount: 1,
      source: 'git_guard',
      apiKey: 'sk-secret',
      sourcePath: 'C:\\Users\\private\\source\\index.ts',
    },
    createdAt: 5,
    internalRowField: '不能透传',
  };
  const permissions = new Map<string, 'allow' | 'ask' | 'deny'>([
    ['workspace.delete', 'ask'],
    ['connector.invoke:stored', 'deny'],
    ['connector.publish:future', 'deny'],
  ]);
  const customTools = [
    {
      id: 'z-http',
      name: 'Z HTTP',
      type: 'http',
      enabled: true,
    },
    {
      id: 'a-http',
      name: 'A HTTP',
      type: 'http',
      enabled: true,
    },
    {
      id: 'disabled-http',
      name: 'Disabled HTTP',
      type: 'http',
      enabled: false,
    },
    {
      id: 'prompt-tool',
      name: 'Prompt Tool',
      type: 'prompt',
      enabled: true,
    },
    {
      id: 'stored',
      name: 'Stored HTTP',
      type: 'http',
      enabled: true,
    },
  ];
  const calls = {
    bind: [] as Array<{ projectId: string; path: string }>,
    inspect: [] as string[],
    bindingDelete: [] as string[],
    permissions: [] as Array<{ permission: string; decision: string }>,
    permissionBatches: [] as Array<{
      scopeType: string;
      scopeId: string;
      entries: Array<{ permission: string; decision: string }>;
    }>,
    events: [] as Array<{ runId: string; afterSequence: number; limit: number }>,
    artifactReads: [] as Array<{ projectId: string; runId: string }>,
    cancel: [] as string[],
    discard: [] as string[],
    review: [] as Array<{ runId: string; decision: string }>,
    resolve: [] as Array<{ approvalId: string; runId: string; decision: string }>,
    git: [] as string[],
  };
  let currentBinding: typeof binding | null = binding;
  let approvalStatus = approval.status;
  let runCount = 0;

  const deps: RepositoryExecutionRouteDeps = {
    projects: {
      get: (id) => id === 'p1' ? { id: 'p1' } as any : null,
    },
    bindings: {
      getByProject: (projectId) => projectId === 'p1' ? currentBinding : null,
      deleteIfUnused: (id, projectId) => {
        calls.bindingDelete.push(`${id}:${projectId}`);
        if (runCount > 0) return false;
        currentBinding = null;
        return true;
      },
    },
    repositoryManager: {
      bindProject: async (projectId, path) => {
        calls.bind.push({ projectId, path });
        if (path.includes('plain')) {
          throw new ExecutionValidationError('不是 Git 仓库: rev-parse 失败');
        }
        return binding;
      },
      inspectRepository: async (path) => {
        calls.inspect.push(path);
        return {
          root: '/private/tmp/repo',
          commonDir: '/private/tmp/repo/.git',
          identity: 'identity-1',
          head: 'c'.repeat(40),
          branch: 'feat/local-repo-execution',
          dirty: true,
          operationInProgress: null,
        };
      },
    },
    runs: {
      get: (id) => id === 'run-1' || id === 'run-2'
        ? makeRun({ id, projectId: id === 'run-1' ? 'p1' : 'p2' })
        : null,
      listByProject: (projectId) => projectId === 'p1' ? [run] : [],
      countByBinding: () => runCount,
    },
    customTools: {
      list: () => customTools as any,
    },
    permissionPolicies: {
      listByProject: (projectId) => projectId === 'p1'
        ? [...permissions].map(([permission, decision], index) => ({
          id: `policy-${index}`,
          scopeType: 'project',
          scopeId: 'p1',
          permission,
          decision,
          createdAt: 1,
          updatedAt: 1,
        })) as any
        : [],
      upsertMany: (scopeType, scopeId, entries) => {
        calls.permissionBatches.push({
          scopeType,
          scopeId,
          entries: entries.map((entry) => ({ ...entry })),
        });
        for (const entry of entries) {
          calls.permissions.push({ ...entry });
          permissions.set(entry.permission, entry.decision);
        }
        return [];
      },
    },
    approvals: {
      get: (id) => id === 'approval-1'
        ? { ...approval, status: approvalStatus } as any
        : null,
      listPendingByRun: (runId) => runId === 'run-1' && approvalStatus === 'pending'
        ? [{ ...approval, status: approvalStatus }] as any
        : [],
    },
    events: {
      list: (runId, afterSequence, limit) => {
        calls.events.push({ runId, afterSequence, limit });
        return runId === 'run-1' ? [event] as any : [];
      },
    },
    artifacts: {
      listByExecutionRunAndProject: (projectId, runId) => {
        calls.artifactReads.push({ projectId, runId });
        return projectId === 'p1' && runId === 'run-1'
          ? [artifact] as any
          : [];
      },
      readTextPreview: async () => ({
        content: 'diff --git a/a.ts b/a.ts',
        truncated: true,
        totalBytes: 90_000,
      }),
    },
    executionService: {
      cancel: async (runId) => {
        calls.cancel.push(runId);
        return makeRun({ id: runId, status: 'cancelled', error: '运行已取消' }) as any;
      },
      discard: async (runId) => {
        calls.discard.push(runId);
        return makeRun({ id: runId, reviewStatus: 'discarded' }) as any;
      },
      review: async (runId, decision) => {
        calls.review.push({ runId, decision });
        return makeRun({
          id: runId,
          reviewStatus: decision === 'accept' ? 'accepted' : 'rework',
        }) as any;
      },
    },
    approvalBroker: {
      resolve: (approvalId, input) => {
        calls.resolve.push({
          approvalId,
          runId: input.runId,
          decision: input.decision,
        });
        approvalStatus = 'resolved';
      },
    },
  };

  const app = Fastify();
  registerRepositoryExecutionRoutes(app, deps);
  return {
    app,
    deps,
    binding,
    run,
    approval,
    event,
    artifact,
    calls,
    customTools,
    permissions,
    setRunCount(value: number) {
      runCount = value;
    },
    setBinding(value: typeof binding | null) {
      currentBinding = value;
    },
  };
}

test('所有仓库、权限和运行端点返回显式字段，不透传 Store row', async () => {
  const harness = makeHarness();
  const { app } = harness;
  try {
    const repository = await app.inject({
      method: 'GET',
      url: '/api/projects/p1/repository',
    });
    assert.equal(repository.statusCode, 200);
    assert.deepEqual(repository.json(), {
      repository: {
        id: 'binding-1',
        projectId: 'p1',
        repositoryRoot: '/private/tmp/repo',
        repositoryIdentity: 'identity-1',
        branch: 'feat/local-repo-execution',
        head: 'c'.repeat(40),
        dirty: true,
        lockedByExecutions: false,
        executionCount: 0,
        createdAt: 1,
        updatedAt: 2,
      },
    });
    assert.deepEqual(harness.calls.inspect, ['/tmp/repo']);

    const permissions = await app.inject({
      method: 'GET',
      url: '/api/projects/p1/execution-permissions',
    });
    assert.equal(permissions.statusCode, 200);
    assert.equal(permissions.json().enabled, true);
    assert.equal(permissions.json().permissions['workspace.delete'], 'ask');
    assert.equal(permissions.json().permissions['workspace.read'], 'allow');
    assert.deepEqual(
      permissions.json().availablePermissions,
      [...permissions.json().availablePermissions].sort(),
    );
    assert.equal(
      new Set(permissions.json().availablePermissions).size,
      permissions.json().availablePermissions.length,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.invoke:a-http'),
      true,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.invoke:z-http'),
      true,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.invoke:stored'),
      true,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.publish:future'),
      true,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.invoke:disabled-http'),
      false,
    );
    assert.equal(
      permissions.json().availablePermissions.includes('connector.invoke:prompt-tool'),
      false,
    );
    assert.equal(
      permissions.json().availablePermissions.some(
        (permission: string) => permission === 'connector.publish:a-http',
      ),
      false,
    );
    assert.equal(
      permissions.json().permissions['connector.invoke:a-http'],
      'deny',
    );
    assert.equal(
      permissions.json().capabilities['connector.invoke:a-http'].enforcement,
      'enforced',
    );
    assert.equal(
      permissions.json().capabilities['connector.invoke:a-http'].supportsAsk,
      false,
    );
    assert.equal(
      permissions.json().capabilities['git.commitManagedBranch'].enforcement,
      'enforced',
    );
    assert.equal(
      permissions.json().capabilities['git.commitManagedBranch'].supportsAsk,
      true,
    );
    assert.equal(
      permissions.json().capabilities['workspace.write'].enforcement,
      'audited',
    );
    assert.equal(
      permissions.json().capabilities['git.destructive'].enforcement,
      'audited',
    );
    assert.equal(
      permissions.json().capabilities['network.general'].enforcement,
      'audited',
    );
    assert.deepEqual(
      Object.keys(permissions.json().capabilities).sort(),
      permissions.json().availablePermissions,
    );
    assert.deepEqual(permissions.json().unavailableConnectors, []);

    const executions = await app.inject({
      method: 'GET',
      url: '/api/projects/p1/executions',
    });
    assert.equal(executions.statusCode, 200);
    assert.equal(executions.json().executions[0].internalRowField, undefined);
    assert.deepEqual(Object.keys(executions.json().executions[0]).sort(), [
      'agentId',
      'baseCommit',
      'cleanupStatus',
      'completedAt',
      'createdAt',
      'executorId',
      'id',
      'managedBranch',
      'projectId',
      'reviewStatus',
      'startedAt',
      'status',
      'updatedAt',
      'workflowNodeId',
    ].sort());

    const detail = await app.inject({
      method: 'GET',
      url: '/api/executions/run-1',
    });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().execution.id, 'run-1');
    assert.equal(detail.json().execution.internalRowField, undefined);
    assert.equal(detail.json().approvals[0].internalRowField, undefined);
    assert.deepEqual(detail.json().approvals[0].scope, {
      type: 'run',
      id: 'run-1',
    });
    assert.equal(detail.json().approvals[0].workflowNodeId, 'build');
    assert.equal(detail.json().approvals[0].agentId, 'agent-1');
    assert.equal(detail.json().approvals[0].executorId, 'executor-1');
    assert.equal(detail.json().approvals[0].enforcement, 'audited');
    assert.deepEqual(detail.json().approvals[0].operation, {
      action: 'delete',
      path: 'old.ts',
      input: {
        path: 'src/old.ts',
        unexpected: '保留',
      },
      unexpected: '保留',
    });
    assert.equal(detail.json().artifacts[0].internalRowField, undefined);
    assert.deepEqual(Object.keys(detail.json().artifacts[0]).sort(), [
      'fileName',
      'id',
      'metadata',
      'sha',
      'size',
      'type',
    ]);
    assert.equal(detail.json().artifacts[0].fileName, 'diff.patch');
    assert.equal(detail.json().artifacts[0].size, 12);
    assert.equal(detail.json().artifacts[0].sha, 'b'.repeat(64));
    assert.equal(detail.json().artifacts[0].metadata.apiKey, undefined);
    assert.equal(
      detail.json().artifacts[0].metadata.sourcePath,
      '[本机路径已隐藏]',
    );
    assert.equal(
      detail.json().artifacts[0].metadata.contentPreview,
      'diff --git a/a.ts b/a.ts',
    );
    assert.equal(detail.json().artifacts[0].metadata.contentTruncated, true);
    assert.equal(detail.json().artifacts[0].metadata.contentBytes, 90_000);
    assert.deepEqual(harness.calls.artifactReads, [{
      projectId: 'p1',
      runId: 'run-1',
    }]);

    const events = await app.inject({
      method: 'GET',
      url: '/api/executions/run-1/events',
    });
    assert.equal(events.statusCode, 200);
    assert.deepEqual(events.json(), {
      events: [{
        id: 'event-1',
        executionRunId: 'run-1',
        sequence: 1,
        type: 'log',
        payload: {
          text: '开始于 [本机路径已隐藏]',
          stream: 'stdout',
        },
        truncated: false,
        createdAt: 4,
      }],
      afterSequence: 0,
      limit: 100,
    });
  } finally {
    await app.close();
  }
});

test('绑定仓库拒绝 null body、相对路径和非 Git 目录，并真正调用 bindProject', async () => {
  const { app, calls } = makeHarness();
  const plainDirectory = makeTemp('agent-company-plain-');
  try {
    for (const payload of [null, { path: 'relative/repo' }, { path: plainDirectory }]) {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/projects/p1/repository',
        payload,
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(typeof response.json().error, 'string');
    }

    const response = await app.inject({
      method: 'PUT',
      url: '/api/projects/p1/repository',
      payload: { path: '/tmp/repo' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(calls.bind, [
      { projectId: 'p1', path: plainDirectory },
      { projectId: 'p1', path: '/tmp/repo' },
    ]);
  } finally {
    await app.close();
  }
});

test('权限更新拒绝未知 key、__proto__ 和非法 decision', async () => {
  const { app, calls } = makeHarness();
  try {
    const payloads: Array<string | object> = [
      { permissions: { unknown: 'allow' } },
      '{"permissions":{"__proto__":"allow"}}',
      { permissions: { 'workspace.write': 'always' } },
      {
        permissions: {
          'workspace.write': 'deny',
          unknown: 'allow',
        },
      },
    ];
    for (const payload of payloads) {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/projects/p1/execution-permissions',
        payload,
        headers: typeof payload === 'string'
          ? { 'content-type': 'application/json' }
          : undefined,
      });
      assert.equal(response.statusCode, 400, response.body);
    }
    assert.deepEqual(calls.permissions, [], '非法请求不能留下部分权限更新');
  } finally {
    await app.close();
  }
});

test('权限更新只写合法枚举并返回完整有效权限', async () => {
  const { app, calls } = makeHarness();
  try {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/projects/p1/execution-permissions',
      payload: {
        permissions: {
          'workspace.write': 'deny',
          'connector.invoke:github': 'ask',
        },
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(calls.permissions, [
      { permission: 'workspace.write', decision: 'deny' },
      { permission: 'connector.invoke:github', decision: 'deny' },
    ]);
    assert.deepEqual(calls.permissionBatches, [{
      scopeType: 'project',
      scopeId: 'p1',
      entries: [
        { permission: 'workspace.write', decision: 'deny' },
        { permission: 'connector.invoke:github', decision: 'deny' },
      ],
    }]);
    assert.equal(response.json().permissions['workspace.write'], 'deny');
    assert.equal(response.json().permissions['connector.invoke:github'], 'deny');
  } finally {
    await app.close();
  }
});

test('未绑定仓库时权限 GET 显式禁用且 PUT 返回 typed 409', async () => {
  const harness = makeHarness();
  harness.setBinding(null);
  try {
    const get = await harness.app.inject({
      method: 'GET',
      url: '/api/projects/p1/execution-permissions',
    });
    assert.equal(get.statusCode, 200, get.body);
    assert.equal(get.json().enabled, false);

    const put = await harness.app.inject({
      method: 'PUT',
      url: '/api/projects/p1/execution-permissions',
      payload: { permissions: { 'workspace.read': 'deny' } },
    });
    assert.equal(put.statusCode, 409, put.body);
    assert.deepEqual(put.json(), {
      error: '请先绑定代码仓库',
      code: 'REPOSITORY_NOT_BOUND',
    });
    assert.deepEqual(harness.calls.permissions, []);
  } finally {
    await harness.app.close();
  }
});

test('非法旧 HTTP 工具不使权限 GET 失败并显式列为 unavailable', async () => {
  const harness = makeHarness();
  harness.customTools.push(
    {
      id: 'legacy.tool',
      name: '旧版工具',
      type: 'http',
      enabled: true,
    },
    {
      id: 'Constructor',
      name: '危险工具',
      type: 'http',
      enabled: true,
    },
    {
      id: 123 as never,
      name: '数字 ID 工具',
      type: 'http',
      enabled: true,
    },
  );
  try {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/projects/p1/execution-permissions',
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().unavailableConnectors, [
      { id: '123', name: '数字 ID 工具' },
      { id: 'Constructor', name: '危险工具' },
      { id: 'legacy.tool', name: '旧版工具' },
    ]);
    assert.equal(
      response.json().availablePermissions.includes('connector.invoke:legacy.tool'),
      false,
    );
    assert.equal(
      response.json().availablePermissions.includes('connector.invoke:123'),
      false,
    );
    assert.equal(
      Object.hasOwn(
        response.json().capabilities,
        'connector.invoke:legacy.tool',
      ),
      false,
    );
  } finally {
    await harness.app.close();
  }
});

test('历史 Connector ask 在权限读取时按 deny 生效', async () => {
  const harness = makeHarness();
  harness.permissions.set('connector.invoke:stored', 'ask');
  try {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/projects/p1/execution-permissions',
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(
      response.json().permissions['connector.invoke:stored'],
      'deny',
    );
    assert.equal(
      response.json().capabilities['connector.invoke:stored'].supportsAsk,
      false,
    );
  } finally {
    await harness.app.close();
  }
});

test('事件分页仅接受 afterSequence 0..MAX_SAFE_INTEGER 和 limit 1..200', async () => {
  const { app, calls } = makeHarness();
  try {
    for (const query of [
      'afterSequence=-1',
      'afterSequence=1.5',
      `afterSequence=${Number.MAX_SAFE_INTEGER + 1}`,
      'limit=0',
      'limit=1.5',
      'limit=201',
      'limit=01',
      'unknown=1',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/executions/run-1/events?${query}`,
      });
      assert.equal(response.statusCode, 400, `${query}: ${response.body}`);
    }
    const response = await app.inject({
      method: 'GET',
      url: `/api/executions/run-1/events?afterSequence=${Number.MAX_SAFE_INTEGER}&limit=1`,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(calls.events.at(-1), {
      runId: 'run-1',
      afterSequence: Number.MAX_SAFE_INTEGER,
      limit: 1,
    });
  } finally {
    await app.close();
  }
});

test('授权不能跨 run 解决且不能重复解决', async () => {
  const { app, calls } = makeHarness();
  try {
    const wrongRun = await app.inject({
      method: 'POST',
      url: '/api/executions/run-2/approvals/approval-1/resolve',
      payload: { decision: 'allow' },
    });
    assert.equal(wrongRun.statusCode, 409, wrongRun.body);
    const first = await app.inject({
      method: 'POST',
      url: '/api/executions/run-1/approvals/approval-1/resolve',
      payload: { decision: 'allow' },
    });
    assert.equal(first.statusCode, 200, first.body);
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/executions/run-1/approvals/approval-1/resolve',
      payload: { decision: 'allow' },
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.deepEqual(calls.resolve, [{
      approvalId: 'approval-1',
      runId: 'run-1',
      decision: 'allow',
    }]);
  } finally {
    await app.close();
  }
});

test('接受结果只调用 review accept，不执行 merge 或 push', async () => {
  const { app, calls } = makeHarness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/executions/run-1/review',
      payload: { decision: 'accept' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(calls.review, [{ runId: 'run-1', decision: 'accept' }]);
    assert.equal(
      calls.git.some((call) => call.includes('merge') || call.includes('push')),
      false,
    );
  } finally {
    await app.close();
  }
});

test('DELETE 仓库绑定有既有运行时返回冲突且不清运行或绑定', async () => {
  const harness = makeHarness();
  harness.setRunCount(1);
  try {
    const response = await harness.app.inject({
      method: 'DELETE',
      url: '/api/projects/p1/repository',
    });
    assert.equal(response.statusCode, 409, response.body);
    assert.match(response.json().error, /已有运行/);
    assert.deepEqual(harness.calls.bindingDelete, ['binding-1:p1']);
    assert.deepEqual(harness.calls.discard, []);
    assert.deepEqual(harness.calls.cancel, []);
  } finally {
    await harness.app.close();
  }
});

test('GET 仓库绑定显式返回历史运行锁定状态和数量', async () => {
  const harness = makeHarness();
  harness.setRunCount(2);
  try {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/projects/p1/repository',
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().repository.lockedByExecutions, true);
    assert.equal(response.json().repository.executionCount, 2);
  } finally {
    await harness.app.close();
  }
});

test('DELETE 仓库绑定无运行时只删除绑定', async () => {
  const harness = makeHarness();
  try {
    const response = await harness.app.inject({
      method: 'DELETE',
      url: '/api/projects/p1/repository',
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { ok: true });
    assert.deepEqual(harness.calls.bindingDelete, ['binding-1:p1']);
    assert.deepEqual(harness.calls.discard, []);
    assert.deepEqual(harness.calls.cancel, []);
  } finally {
    await harness.app.close();
  }
});

test('DELETE 仓库绑定将并发 FK 冲突稳定映射为中文 409', async () => {
  const harness = makeHarness();
  harness.deps.bindings.deleteIfUnused = () => {
    throw new ExecutionConflictError('仓库绑定已有运行，不能删除');
  };
  try {
    const response = await harness.app.inject({
      method: 'DELETE',
      url: '/api/projects/p1/repository',
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, '仓库绑定已有运行，不能删除');
  } finally {
    await harness.app.close();
  }
});

test('cancel 和 discard 分别只调用 ExecutionService 对应方法', async () => {
  const harness = makeHarness();
  try {
    const cancel = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/cancel',
      payload: {},
    });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().execution.status, 'cancelled');

    const discard = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/discard',
      payload: {},
    });
    assert.equal(discard.statusCode, 200, discard.body);
    assert.equal(discard.json().execution.reviewStatus, 'discarded');
    assert.deepEqual(harness.calls.cancel, ['run-1']);
    assert.deepEqual(harness.calls.discard, ['run-1']);
  } finally {
    await harness.app.close();
  }
});

test('所有 path ID 拒绝 hostile 值且不会进入依赖调用', async () => {
  const { app, calls } = makeHarness();
  const requests = [
    ['GET', '/api/projects/__proto__/repository'],
    ['GET', '/api/projects/constructor/execution-permissions'],
    ['GET', '/api/projects/prototype/executions'],
    ['GET', '/api/executions/__proto__'],
    ['GET', '/api/executions/constructor/events'],
    ['POST', '/api/executions/prototype/cancel'],
    ['POST', '/api/executions/__proto__/discard'],
    ['POST', '/api/executions/constructor/review'],
    ['POST', '/api/executions/run-1/approvals/__proto__/resolve'],
  ] as const;
  try {
    for (const [method, url] of requests) {
      const response = await app.inject({
        method,
        url,
        payload: method === 'POST' ? {} : undefined,
      });
      assert.equal(response.statusCode, 400, `${method} ${url}: ${response.body}`);
    }
    assert.deepEqual(calls.cancel, []);
    assert.deepEqual(calls.discard, []);
    assert.deepEqual(calls.review, []);
    assert.deepEqual(calls.resolve, []);
  } finally {
    await app.close();
  }
});

test('所有枚举 body 拒绝 null、额外字段和非法 decision', async () => {
  const { app } = makeHarness();
  const requests = [
    {
      url: '/api/executions/run-1/review',
      bodies: [null, {}, { decision: 'merge' }, { decision: 'accept', extra: true }],
    },
    {
      url: '/api/executions/run-1/approvals/approval-1/resolve',
      bodies: [null, {}, { decision: 'ask' }, { decision: 'allow', extra: true }],
    },
    {
      url: '/api/projects/p1/execution-permissions',
      method: 'PUT',
      bodies: [null, {}, { permissions: null }, { permissions: {}, extra: true }],
    },
  ];
  try {
    for (const request of requests) {
      for (const payload of request.bodies) {
        const response = await app.inject({
          method: request.method ?? 'POST',
          url: request.url,
          payload,
        });
        assert.equal(response.statusCode, 400, `${request.url}: ${response.body}`);
      }
    }
  } finally {
    await app.close();
  }
});

test('运行操作透出真实中文原因并区分不存在与状态冲突', async () => {
  const harness = makeHarness();
  try {
    const missing = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/missing/cancel',
      payload: {},
    });
    assert.equal(missing.statusCode, 404);
    assert.match(missing.json().error, /运行不存在/);
  } finally {
    await harness.app.close();
  }
});

test('路由只映射类型化领域错误并对未知错误返回受控中文 500', async () => {
  const harness = makeHarness();
  try {
    harness.deps.repositoryManager.bindProject = async () => {
      throw new ExecutionValidationError('不是 Git 仓库');
    };
    const validation = await harness.app.inject({
      method: 'PUT',
      url: '/api/projects/p1/repository',
      payload: { path: '/tmp/repo' },
    });
    assert.equal(validation.statusCode, 400);
    assert.equal(validation.json().error, '不是 Git 仓库');

    harness.deps.repositoryManager.bindProject = async () => {
      throw new Error('不是 Git 仓库: rev-parse 失败');
    };
    const gitBusinessError = await harness.app.inject({
      method: 'PUT',
      url: '/api/projects/p1/repository',
      payload: { path: '/tmp/repo' },
    });
    assert.equal(gitBusinessError.statusCode, 500);
    assert.equal(gitBusinessError.json().error, '服务内部错误');
    assert.doesNotMatch(gitBusinessError.body, /不是 Git 仓库/);

    harness.deps.executionService.cancel = async () => {
      throw new ExecutionConflictError('运行当前状态不能取消');
    };
    const conflict = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/cancel',
      payload: {},
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error, '运行当前状态不能取消');

    harness.deps.executionService.cancel = async () => {
      throw new Error('运行当前状态不能取消');
    };
    const serviceBusinessError = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/cancel',
      payload: {},
    });
    assert.equal(serviceBusinessError.statusCode, 500);
    assert.equal(serviceBusinessError.json().error, '服务内部错误');
    assert.doesNotMatch(serviceBusinessError.body, /运行当前状态不能取消/);

    harness.deps.executionService.discard = async () => {
      throw new ExecutionSecurityError('运行结果触发安全策略');
    };
    const security = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/discard',
      payload: {},
    });
    assert.equal(security.statusCode, 409);
    assert.equal(security.json().error, '运行结果触发安全策略');

    harness.deps.approvalBroker.resolve = () => {
      throw new Error('授权等待器不存在，请重新执行');
    };
    const approvalBusinessError = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/approvals/approval-1/resolve',
      payload: { decision: 'allow' },
    });
    assert.equal(approvalBusinessError.statusCode, 500);
    assert.equal(approvalBusinessError.json().error, '服务内部错误');
    assert.doesNotMatch(approvalBusinessError.body, /授权等待器不存在/);

    harness.deps.approvalBroker.resolve = () => {
      throw new Error('SQLITE_ERROR: /Users/private/approvals.db');
    };
    const approvalInternalError = await harness.app.inject({
      method: 'POST',
      url: '/api/executions/run-1/approvals/approval-1/resolve',
      payload: { decision: 'allow' },
    });
    assert.equal(approvalInternalError.statusCode, 500);
    assert.equal(approvalInternalError.json().error, '服务内部错误');
    assert.doesNotMatch(approvalInternalError.body, /SQLITE|\/Users\/private/);

    harness.deps.runs.get = () => {
      throw new ExecutionInternalError('执行运行读取失败', {
        cause: new Error('SQLITE_ERROR: /Users/private/company.db'),
      });
    };
    const internal = await harness.app.inject({
      method: 'GET',
      url: '/api/executions/run-1',
    });
    assert.equal(internal.statusCode, 500);
    assert.equal(internal.json().error, '服务内部错误');
    assert.doesNotMatch(internal.body, /SQLITE|\/Users\/private/);

    harness.deps.runs.get = () => {
      throw new Error('SELECT secret FROM /Users/private/company.db');
    };
    const unknown = await harness.app.inject({
      method: 'GET',
      url: '/api/executions/run-1',
    });
    assert.equal(unknown.statusCode, 500);
    assert.equal(unknown.json().error, '服务内部错误');
    assert.doesNotMatch(unknown.body, /SELECT secret|\/Users\/private/);
  } finally {
    await harness.app.close();
  }
});
