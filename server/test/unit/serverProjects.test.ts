import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../src/api/server.js';
import {
  migrateLegacyExecutionSettings,
  startAgentCompanyServer,
} from '../../src/bootstrap.js';
import { LLMRegistry } from '../../src/llm/registry.js';
import { Orchestrator } from '../../src/orchestrator/index.js';
import { CustomToolRepo } from '../../src/store/customTools.js';
import { closeDB, getDB } from '../../src/store/db.js';
import {
  ExecutionEventRepo,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import { WorkflowRepo } from '../../src/store/workflows.js';
import type { AgentConfig, CompanyConfig } from '../../src/types/company.js';
import type { WorkflowGraph } from '../../src/workflows/model.js';
import { cleanupDB, freshDB } from '../helpers/db.js';
import { createExecutionRuntime } from '../../src/execution/runtime.js';

let dbDir = '';
let dbPath = '';
const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function initGitRepository(): { root: string; head: string } {
  const root = makeRoot('agent-company-legacy-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, 'README.md'), '# 旧项目\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=测试用户',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      '初始化',
    ],
    { cwd: root },
  );
  return {
    root,
    head: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
  };
}

function createLegacyProject(
  id: string,
  metadata: Record<string, unknown>,
): void {
  new ProjectRepo().create({
    id,
    title: `旧项目 ${id}`,
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata,
  });
}

function agent(id = 'default-agent'): AgentConfig {
  return {
    id,
    name: '默认 Agent',
    department: '研发',
    role: 'worker',
    llm: 'test-llm',
    systemPrompt: '',
    tools: [],
    enabled: true,
  };
}

function fakeRegistry(enabled = true): LLMRegistry {
  const registry = new LLMRegistry();
  (registry as any).providers.set('test-llm', {
    id: 'test-llm',
    type: 'openai',
    async chat() {
      return {
        text: '任务完成',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
    async *stream() {},
  });
  (registry as any).metadata.set('test-llm', {
    source: 'test',
    enabled,
    model: 'test-model',
    type: 'openai',
  });
  return registry;
}

function graph(): WorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'stage',
        type: 'stage',
        stage: 'implementation',
        name: '实现',
        description: '',
        agentId: '',
        inputNodeIds: ['start'],
        prompt: '完成实现',
      },
      { id: 'end', type: 'end' },
    ],
    edges: [
      { id: 'start-stage', source: 'start', target: 'stage', type: 'default' },
      { id: 'stage-end', source: 'stage', target: 'end', type: 'default' },
    ],
  };
}

async function makeServer(agents: AgentConfig[] = [agent()]) {
  const companyRoot = mkdtempSync(join(tmpdir(), 'agent-company-project-api-'));
  roots.push(companyRoot);
  const registry = fakeRegistry();
  const config: CompanyConfig = {
    name: '测试公司',
    boss: '球球',
    departments: [{ id: '研发', name: '研发', head: '' }],
    agents,
    llm_providers: [],
  };
  const executionRuntime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot,
  });
  const orchestrator = new Orchestrator(
    registry,
    config,
    companyRoot,
    {},
    undefined,
    executionRuntime.authorizerFactory,
    executionRuntime.agentRuntimeDependencies,
  );
  const server = await createServer({
    orchestrator,
    llmRegistry: registry,
    companyRoot,
    bossName: '球球',
    providerRepo: {} as any,
    configService: {
      agents: () => agents,
      departments: () => config.departments,
      merged: () => config,
    } as any,
    repositoryExecution:
      executionRuntime.repositoryExecutionDependencies,
  }, { host: '127.0.0.1', port: 0 });
  return { companyRoot, server };
}

beforeEach(() => {
  closeDB();
  ({ dir: dbDir, path: dbPath } = freshDB());
});

after(() => {
  closeDB();
  cleanupDB(dbDir, dbPath);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('GET /api/workflows 返回可删除的标准软件开发流程', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({ method: 'GET', url: '/api/workflows' });
    assert.equal(response.statusCode, 200);
    const workflow = response.json().workflows.find((item: { id: string }) => item.id === 'standard');
    assert.equal(workflow.name, '标准软件开发流程');
    assert.equal(workflow.builtIn, true);
    assert.equal('stages' in workflow, false);
    assert.equal('templates' in workflow, false);
    assert.equal('legacyCompatible' in workflow, false);
  } finally {
    await server.app.close();
  }
});

test('流程 CRUD 使用 Agent 驱动 graph 合约', async () => {
  const { server } = await makeServer();
  try {
    const create = await server.app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { id: 'implementation', name: '实现流程', graph: graph() },
    });
    assert.equal(create.statusCode, 200);
    assert.deepEqual(create.json().workflow.graph, graph());

    const list = await server.app.inject({ method: 'GET', url: '/api/workflows' });
    assert.deepEqual(
      list.json().workflows.find((item: { id: string }) => item.id === 'implementation').graph,
      graph(),
    );

    const remove = await server.app.inject({ method: 'DELETE', url: '/api/workflows/implementation' });
    assert.equal(remove.statusCode, 200);
  } finally {
    await server.app.close();
  }
});

test('更新工具拒绝 null 请求体，不抛出服务端错误', async () => {
  const { server } = await makeServer();
  try {
    new CustomToolRepo().upsert({
      id: 'tool-null-body',
      name: '空请求体回归',
      type: 'prompt',
      description: '',
      config: { template: '你好' },
      enabled: true,
    });

    const response = await server.app.inject({
      method: 'PUT',
      url: '/api/tools/tool-null-body',
      payload: null,
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /请求体必须是对象/);
  } finally {
    await server.app.close();
  }
});

test('更新 Agent 拒绝 null 请求体，不进行空更新', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'PUT',
      url: '/api/agents/default-agent',
      payload: null,
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /请求体必须是对象/);
  } finally {
    await server.app.close();
  }
});

test('创造模式项目将空 Agent 解析为首个可用 Agent 并保存独立快照', async () => {
  const { server } = await makeServer();
  const workflow = new WorkflowRepo().upsert({
    id: 'implementation',
    name: '实现流程',
    graph: graph(),
  });
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '流程项目', workflowId: workflow.id, initialMessage: '实现一个页面' },
    });
    assert.equal(response.statusCode, 200);
    const project = response.json();
    assert.equal(project.metadata.workflowSnapshot.nodes.find((node: { id: string }) => node.id === 'stage').agentId, 'default-agent');
    assert.equal(project.metadata.workflowId, workflow.id);
  } finally {
    await server.app.close();
  }
});

test('创造模式在没有可用 Agent 时返回中文预检错误', async () => {
  const { server } = await makeServer([]);
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '不可执行项目' },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /没有启用且 LLM 可用的默认 Agent/);
  } finally {
    await server.app.close();
  }
});

test('SOLO 项目要求并保存显式 Agent', async () => {
  const { server } = await makeServer();
  try {
    const missing = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '缺 Agent', mode: 'solo' },
    });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error, /必须选择 Agent/);

    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: 'SOLO 项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json().metadata.soloAgentId, 'default-agent');
  } finally {
    await server.app.close();
  }
});

test('创建项目拒绝非字符串标题而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: { text: 'bad' }, mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /title/);
  } finally {
    await server.app.close();
  }
});

test('Agent 对话拒绝非法消息角色和内容', async () => {
  const { server } = await makeServer();
  try {
    for (const messages of [
      [null],
      [{ role: 'system', content: '越权指令' }],
      [{ role: 'user', content: { text: '非文本' } }],
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/agents/default-agent/chat',
        payload: { messages },
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /messages/);
    }
  } finally {
    await server.app.close();
  }
});

test('Agent 测试拒绝非字符串 prompt 和 systemPrompt', async () => {
  const { server } = await makeServer();
  try {
    for (const [payload, field] of [
      [{ prompt: { text: 'bad' } }, 'prompt'],
      [{ prompt: 'hello', systemPrompt: { text: 'bad' } }, 'systemPrompt'],
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/agents/default-agent/test',
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, new RegExp(field));
    }
  } finally {
    await server.app.close();
  }
});

test('部门保存拒绝包含非字符串成员的 teams', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/departments',
      payload: {
        id: 'invalid-team-members',
        name: '无效团队',
        teams: ['valid', { id: 'invalid' }],
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /teams/);
  } finally {
    await server.app.close();
  }
});

test('部门保存拒绝非字符串负责人', async () => {
  const { server } = await makeServer();
  try {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/departments',
      payload: {
        id: 'invalid-head',
        name: '无效负责人',
        head: { id: 'bad' },
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /head/);
  } finally {
    await server.app.close();
  }
});

test('Agent 保存拒绝包含非字符串成员的 tools 和 skills', async () => {
  const { server } = await makeServer();
  try {
    for (const payload of [
      { tools: ['read', { name: 'bad' }] },
      { skills: ['planning', { name: 'bad' }] },
    ]) {
      const response = await server.app.inject({
        method: 'PUT',
        url: '/api/agents/default-agent',
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /(tools|skills)/);
    }
  } finally {
    await server.app.close();
  }
});

test('Agent 保存拒绝非字符串文本字段', async () => {
  const { server } = await makeServer();
  try {
    for (const payload of [
      { name: { text: 'bad' } },
      { systemPrompt: { text: 'bad' } },
    ]) {
      const response = await server.app.inject({
        method: 'PUT',
        url: '/api/agents/default-agent',
        payload,
      });
      assert.equal(response.statusCode, 400);
    }
  } finally {
    await server.app.close();
  }
});

test('项目发言拒绝非数组附件而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '附件校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);

    const response = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${created.json().id}/say`,
      payload: { content: '请查看附件', attachments: { name: 'not-an-array' } },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /attachments 必须是数组/);
  } finally {
    await server.app.close();
  }
});

test('项目发言拒绝非字符串内容和频道而不返回 500', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '消息字段校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);
    const projectId = created.json().id;

    for (const payload of [
      { content: { text: 'bad' } },
      { content: '正常文本', channel: { name: 'bad' } },
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/say`,
        payload,
      });
      assert.equal(response.statusCode, 400);
    }
  } finally {
    await server.app.close();
  }
});

test('完整推进项目拒绝非对象和超范围 maxTicks', async () => {
  const { server } = await makeServer();
  try {
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: '推进校验项目', mode: 'solo', agentId: 'default-agent' },
    });
    assert.equal(created.statusCode, 200);

    for (const payload of [null, { maxTicks: 0 }, { maxTicks: 101 }, { maxTicks: Number.NaN }]) {
      const response = await server.app.inject({
        method: 'POST',
        url: `/api/projects/${created.json().id}/run-to-completion`,
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /maxTicks|请求体/);
    }
  } finally {
    await server.app.close();
  }
});

test('项目消息列表拒绝非法或超范围 limit', async () => {
  const { server } = await makeServer();
  try {
    for (const limit of ['abc', '0', '-1', '1.5', '501']) {
      const response = await server.app.inject({
        method: 'GET',
        url: `/api/projects/missing-project/messages?limit=${limit}`,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error, /limit/);
    }
  } finally {
    await server.app.close();
  }
});

test('旧 projectDir 仅在真实 Git 校验后迁移绑定，非 Git 目录保持旧值', async () => {
  const gitRepository = initGitRepository();
  const plainDirectory = makeRoot('agent-company-legacy-plain-');
  createLegacyProject('legacy-git', { projectDir: gitRepository.root });
  createLegacyProject('legacy-plain', { projectDir: plainDirectory });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-company-'),
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(
    runtime.bindings.getByProject('legacy-git')?.repositoryRoot,
    realpathSync(gitRepository.root),
  );
  assert.equal(
    Object.hasOwn(new ProjectRepo().get('legacy-git')!.metadata, 'projectDir'),
    false,
  );
  assert.equal(runtime.bindings.getByProject('legacy-plain'), null);
  assert.equal(
    new ProjectRepo().get('legacy-plain')?.metadata.projectDir,
    plainDirectory,
  );
  assert.equal(
    Object.hasOwn(
      new ProjectRepo().get('legacy-plain')!.metadata,
      'executionMigrationBlockedReason',
    ),
    false,
  );
});

test('真实含外部 filter 的 Git 仓库迁移失败后阻断直连，修复后重新迁移清除阻断', async () => {
  const gitRepository = initGitRepository();
  execFileSync(
    'git',
    ['config', 'filter.unsafe.clean', '/bin/sh -c "cat"'],
    { cwd: gitRepository.root },
  );
  createLegacyProject('legacy-unsafe-git', {
    projectDir: gitRepository.root,
    autoApprove: 'always',
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-unsafe-'),
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(runtime.bindings.getByProject('legacy-unsafe-git'), null);
  const blocked = new ProjectRepo().get('legacy-unsafe-git')!.metadata;
  assert.equal(blocked.projectDir, gitRepository.root);
  assert.match(
    String(blocked.executionMigrationBlockedReason),
    /外部 Git filter/,
  );

  execFileSync(
    'git',
    ['config', '--unset-all', 'filter.unsafe.clean'],
    { cwd: gitRepository.root },
  );
  await migrateLegacyExecutionSettings(runtime);

  assert.ok(runtime.bindings.getByProject('legacy-unsafe-git'));
  const migrated = new ProjectRepo().get('legacy-unsafe-git')!.metadata;
  assert.equal(Object.hasOwn(migrated, 'projectDir'), false);
  assert.equal(Object.hasOwn(migrated, 'autoApprove'), false);
  assert.equal(
    Object.hasOwn(migrated, 'executionMigrationBlockedReason'),
    false,
  );
});

test('旧 autoApprove 显式迁移为独立策略且未知值默认拒绝', async () => {
  const gitRepository = initGitRepository();
  for (const [id, autoApprove] of [
    ['legacy-always', 'always'],
    ['legacy-prompt', 'prompt'],
    ['legacy-never', 'never'],
    ['legacy-invalid', 'unexpected'],
  ] as const) {
    createLegacyProject(id, {
      projectDir: gitRepository.root,
      autoApprove,
    });
  }
  new CustomToolRepo().upsert({
    id: 'publisher',
    name: '发布工具',
    type: 'http',
    description: '',
    config: { url: 'https://example.com/publish' },
    enabled: true,
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-policy-'),
  });
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-always',
    permission: 'git.remoteWrite',
    decision: 'allow',
  });
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-always',
    permission: 'connector.publish:publisher',
    decision: 'allow',
  });

  await migrateLegacyExecutionSettings(runtime);

  assert.equal(
    Object.hasOwn(
      new ProjectRepo().get('legacy-always')!.metadata,
      'autoApprove',
    ),
    false,
  );
  const expected = new Map([
    ['legacy-always', ['allow', 'allow', 'deny']],
    ['legacy-prompt', ['ask', 'ask', 'ask']],
    ['legacy-never', ['deny', 'deny', 'deny']],
    ['legacy-invalid', ['deny', 'deny', 'deny']],
  ]);
  for (const [projectId, decisions] of expected) {
    assert.deepEqual(
      [
        runtime.permissionPolicies.getProject(projectId, 'workspace.write')?.decision,
        runtime.permissionPolicies.getProject(projectId, 'command.general')?.decision,
        runtime.permissionPolicies.getProject(projectId, 'network.general')?.decision,
      ],
      decisions,
    );
    for (const permission of [
      'git.remoteWrite',
      'git.merge',
      'git.destructive',
      'connector.publish:publisher',
    ] as const) {
      assert.equal(
        runtime.permissionPolicies.getProject(projectId, permission)?.decision,
        projectId === 'legacy-always'
          && (
            permission === 'git.remoteWrite'
            || permission === 'connector.publish:publisher'
          )
          ? 'allow'
          : 'deny',
        `${projectId} 的 ${permission} 应保留已有策略或补默认拒绝`,
      );
    }
  }
});

test('重复旧配置迁移不重复绑定或策略，也不覆盖用户已修改策略', async () => {
  const gitRepository = initGitRepository();
  createLegacyProject('legacy-idempotent', {
    projectDir: gitRepository.root,
    autoApprove: 'prompt',
  });
  const runtime = createExecutionRuntime({
    dataDir: dbDir,
    companyRoot: makeRoot('agent-company-legacy-idempotent-'),
  });

  await migrateLegacyExecutionSettings(runtime);
  runtime.permissionPolicies.upsert({
    scopeType: 'project',
    scopeId: 'legacy-idempotent',
    permission: 'workspace.write',
    decision: 'deny',
  });
  await migrateLegacyExecutionSettings(runtime);

  assert.equal(runtime.bindings.list().length, 1);
  assert.equal(
    runtime.permissionPolicies.listByProject('legacy-idempotent')
      .filter((item) => item.permission === 'workspace.write').length,
    1,
  );
  assert.equal(
    runtime.permissionPolicies
      .getProject('legacy-idempotent', 'workspace.write')?.decision,
    'deny',
  );
});

test('真实 bootstrap 将遗留 awaiting_approval 运行标记失败并保留 worktree', async () => {
  const dataDir = makeRoot('agent-company-bootstrap-data-');
  const companyRoot = makeRoot('agent-company-bootstrap-company-');
  const gitRepository = initGitRepository();
  closeDB();
  const bootstrapDbPath = join(dataDir, 'company.db');
  getDB(bootstrapDbPath);
  const bootstrapRuntime = createExecutionRuntime({ dataDir, companyRoot });
  createLegacyProject('bootstrap-project', {});
  bootstrapRuntime.bindings.create({
    id: 'bootstrap-binding',
    projectId: 'bootstrap-project',
    repositoryRoot: realpathSync(gitRepository.root),
    repositoryIdentity: 'bootstrap-identity',
  });
  const worktreePath = join(dataDir, 'worktrees', 'bootstrap-project', 'run-1');
  mkdirSync(worktreePath, { recursive: true });
  bootstrapRuntime.runs.create({
    id: 'run-1',
    projectId: 'bootstrap-project',
    agentId: 'agent-1',
    executorId: 'executor-1',
    repositoryBindingId: 'bootstrap-binding',
    idempotencyKey: 'bootstrap:run-1',
    baseCommit: gitRepository.head,
    managedBranch: 'agent/bootstrap-project/run-1',
    worktreePath,
    status: 'awaiting_approval',
    permissionSnapshot: {},
    reviewStatus: 'pending',
  });
  closeDB();

  const server = await startAgentCompanyServer({
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    const run = new ExecutionRunRepo().get('run-1');
    assert.equal(run?.status, 'failed');
    assert.match(run?.error ?? '', /服务重启/);
    assert.equal(realpathSync(run!.worktreePath), realpathSync(worktreePath));
    const statusEvents = new ExecutionEventRepo().list('run-1', 0, 20)
      .filter((event) => event.type === 'status');
    assert.equal(statusEvents.at(-1)?.payload.status, 'failed');
    assert.match(String(statusEvents.at(-1)?.payload.error ?? ''), /服务重启/);
  } finally {
    await server.close();
    closeDB();
    getDB(dbPath);
  }
});
