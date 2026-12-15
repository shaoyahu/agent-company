import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatServerOrigin,
  startAgentCompanyServer,
  type RunningServer,
} from '../../src/bootstrap.js';
import { closeDB, getDB } from '../../src/store/db.js';
import { AgentRepo, DepartmentRepo } from '../../src/store/org.js';
import { ProviderRepo } from '../../src/store/providers.js';
import { CustomToolRepo } from '../../src/store/customTools.js';
import { execFileSync } from 'node:child_process';
import { ProjectRepo } from '../../src/store/repository.js';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'agent-company-host-'));
}

function removeDataDir(dataDir: string): void {
  rmSync(dataDir, { recursive: true, force: true });
}

function createMalformedSchema(dataDir: string): void {
  const db = new Database(join(dataDir, 'company.db'));
  try {
    db.exec('CREATE VIEW departments AS SELECT 1 AS id');
  } finally {
    db.close();
  }
}

async function assertPortCanBind(host: string, port: number): Promise<void> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen({ host, port }, resolve);
  });
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => error ? reject(error) : resolve());
  });
}

test('port 0 启动后返回实际 localhost 端口', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    assert.equal(server.host, '127.0.0.1');
    assert.ok(server.port > 0, '应返回操作系统分配的实际端口');
    assert.equal(server.origin, `http://${server.host}:${server.port}`);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('origin 格式化正确支持 IPv4 和 IPv6 host', () => {
  assert.equal(formatServerOrigin('127.0.0.1', 4000), 'http://127.0.0.1:4000');
  assert.equal(formatServerOrigin('::1', 4000), 'http://[::1]:4000');
  assert.equal(formatServerOrigin('[::1]', 4000), 'http://[::1]:4000');
});

test('自定义 dataDir 创建 company.db', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    assert.equal(existsSync(join(dataDir, 'company.db')), true);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('CORS 预检允许 PATCH,避免桌面端保存会话资料 Failed to fetch', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/conversations/test-id`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Content-Type',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.match(response.headers.get('access-control-allow-methods') ?? '', /\bPATCH\b/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('显式 companyRoot 不受进程 cwd 影响并承载默认项目目录', async () => {
  const dataDir = makeDataDir();
  const companyRoot = makeDataDir();
  getDB(join(dataDir, 'company.db'));
  new ProviderRepo().upsert({
    id: 'test-llm',
    type: 'openai',
    apiKey: 'test-key',
    endpoint: 'https://api.example.com/v1',
    model: 'gpt-4o-mini',
    enabled: true,
  });
  new AgentRepo().upsert({
    id: 'default-agent',
    name: '默认 Agent',
    department: '研发',
    role: 'worker',
    llm: 'test-llm',
    systemPrompt: '',
    tools: [],
    enabled: true,
  });
  closeDB();
  const server = await startAgentCompanyServer({
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    const response = await fetch(`${server.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '显式 companyRoot 测试' }),
    });
    assert.equal(response.status, 200);
    const project = await response.json() as { id: string };
    assert.equal(
      existsSync(join(companyRoot, 'projects', project.id)),
      true,
      '默认项目目录必须位于显式 companyRoot',
    );
  } finally {
    await server.close();
    removeDataDir(dataDir);
    removeDataDir(companyRoot);
  }
});

test('活动 Server 拒绝第二次启动且关闭后允许顺序重启', async () => {
  const firstDataDir = makeDataDir();
  const secondDataDir = makeDataDir();
  const first = await startAgentCompanyServer({ port: 0, dataDir: firstDataDir });
  let unexpectedSecond: RunningServer | undefined;
  try {
    await assert.rejects(
      async () => {
        unexpectedSecond = await startAgentCompanyServer({
          port: 0,
          dataDir: secondDataDir,
        });
      },
      /已有活动的 Agent Company Server/,
    );

    const response = await fetch(`${first.origin}/api/projects`);
    assert.equal(response.status, 200, '第二次启动被拒后首个实例仍应可请求');
  } finally {
    await unexpectedSecond?.close();
    await first.close();
  }

  const restarted = await startAgentCompanyServer({
    port: 0,
    dataDir: secondDataDir,
  });
  try {
    const response = await fetch(`${restarted.origin}/api/projects`);
    assert.equal(response.status, 200, '首个实例关闭后应允许顺序重启');
  } finally {
    await restarted.close();
    removeDataDir(firstDataDir);
    removeDataDir(secondDataDir);
  }
});

test('DB 初始化失败后允许正常启动', async () => {
  const malformedDataDir = makeDataDir();
  const normalDataDir = makeDataDir();
  createMalformedSchema(malformedDataDir);

  try {
    await assert.rejects(
      startAgentCompanyServer({ port: 0, dataDir: malformedDataDir }),
      /Cannot add a column to a view/,
    );

    const server = await startAgentCompanyServer({ port: 0, dataDir: normalDataDir });
    try {
      const response = await fetch(`${server.origin}/api/projects`);
      assert.equal(response.status, 200);
    } finally {
      await server.close();
    }
  } finally {
    removeDataDir(malformedDataDir);
    removeDataDir(normalDataDir);
  }
});

test('close 释放端口且并发调用安全', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  const { host, port } = server;
  try {
    await Promise.all([server.close(), server.close(), server.close()]);
    await assertPortCanBind(host, port);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('DB 初始化前同步失败后允许正常启动', async () => {
  const dataDir = makeDataDir();
  const cwdDescriptor = Object.getOwnPropertyDescriptor(process, 'cwd');
  assert.ok(cwdDescriptor);

  try {
    Object.defineProperty(process, 'cwd', {
      ...cwdDescriptor,
      value: () => {
        throw new Error('测试 cwd 初始化失败');
      },
    });
    await assert.rejects(
      startAgentCompanyServer({ port: 0, dataDir }),
      /测试 cwd 初始化失败/,
    );
  } finally {
    Object.defineProperty(process, 'cwd', cwdDescriptor);
  }

  let server: RunningServer | undefined;
  try {
    server = await startAgentCompanyServer({ port: 0, dataDir });
    const response = await fetch(`${server.origin}/api/projects`);
    assert.equal(response.status, 200, '同步失败后下一次启动应成功');
  } finally {
    await server?.close();
    removeDataDir(dataDir);
  }
});

test('数据导出接口返回 zip 附件', async () => {
  const dataDir = makeDataDir();
  const originalHome = process.env.HOME;
  process.env.HOME = dataDir;
  const server = await startAgentCompanyServer({ port: 0, dataDir, companyRoot: dataDir });
  try {
    const response = await fetch(`${server.origin}/api/data/export`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/zip/);
    assert.match(response.headers.get('content-disposition') ?? '', /agent-company-backup-.*\.zip/);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.length > 0);
  } finally {
    await server.close();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    removeDataDir(dataDir);
  }
});

test('数据导入接口缺 fileBase64 返回中文错误', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/data/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /fileBase64/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('数据导入接口接受大于 Fastify 默认限制的备份请求体', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/data/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileBase64: 'A'.repeat(2 * 1024 * 1024) }),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.doesNotMatch(data.error, /too large|过大/i);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('更新 Provider 拒绝 null 请求体，不进行空更新', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    new ProviderRepo().upsert({
      id: 'null-body-provider',
      type: 'openai',
      apiKey: 'test-key',
      endpoint: 'https://api.example.com/v1',
      model: 'test-model',
      enabled: true,
    });

    const response = await fetch(`${server.origin}/api/providers/null-body-provider`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 拒绝已废弃且不会生效的 path 配置', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'legacy-path-provider',
        type: 'openai',
        apiKey: 'test-key',
        endpoint: 'https://api.example.com/v1/chat/completions',
        path: '/ignored-path',
        model: 'test-model',
      }),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /path.*不再支持/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('创建部门拒绝 null 请求体，不抛出服务端错误', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('创建 Agent 拒绝 null 请求体，不抛出服务端错误', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('POST /api/agents 对已有英文名称保持 upsert 行为', async () => {
  const dataDir = makeDataDir();
  getDB(join(dataDir, 'company.db'));
  new DepartmentRepo().upsert({ id: 'dev', name: '研发部', head: '' });
  new ProviderRepo().upsert({
    id: 'test-llm',
    type: 'openai',
    apiKey: 'test-key',
    endpoint: 'https://api.example.com/v1',
    model: 'test-model',
    enabled: true,
  });
  new AgentRepo().upsert({
    id: 'frontend-dev',
    name: '前端工程师',
    department: 'dev',
    role: 'worker',
    llm: 'test-llm',
    systemPrompt: '原始提示词',
    tools: [],
    enabled: true,
  });
  closeDB();

  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        englishName: 'frontend-dev',
        name: '覆盖后的名字',
        department: 'dev',
        role: 'worker',
        llm: 'test-llm',
        systemPrompt: '不应写入',
        tools: [],
      }),
    });
    const data = await response.json() as { id: string; name: string };
    assert.equal(response.status, 200);
    assert.equal(data.id, 'frontend-dev');
    assert.equal(data.name, '覆盖后的名字');

    const existing = await fetch(`${server.origin}/api/agents/frontend-dev`);
    const agent = await existing.json() as { name: string; systemPrompt: string };
    assert.equal(agent.name, '覆盖后的名字');
    assert.equal(agent.systemPrompt, '不应写入');
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('创建工具拒绝 null 请求体，不抛出服务端错误', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('测试工具拒绝 null 请求体，不进入工具执行', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/tools/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('安装技能拒绝 null 请求体，不进入安装分支', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/skills/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('设置助手拒绝 null 请求体，不进入 LLM 调用', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/settings/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 拒绝非法模型参数', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const [key, value] of [
      ['maxTokens', 0],
      ['maxTokens', 1.5],
      ['maxTokens', 1_000_001],
      ['temperature', -0.1],
      ['temperature', 2.1],
      ['temperature', '0.7'],
    ]) {
      const response = await fetch(`${server.origin}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: `bad-${key}-${String(value).replace('.', '-')}`,
          type: 'openai',
          apiKey: 'test-key',
          model: 'test-model',
          [key]: value,
        }),
      });
      const data = await response.json() as { error: string };
      assert.equal(response.status, 400);
      assert.match(data.error, new RegExp(key));
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 拒绝非字符串凭据和模型', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const body of [
      { id: 'bad-key', type: 'openai', apiKey: { value: 'key' }, model: 'test-model' },
      { id: 'bad-model', type: 'openai', apiKey: 'test-key', model: { name: 'test-model' } },
    ]) {
      const response = await fetch(`${server.origin}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 允许本地 OpenAI 兼容端点省略 API 密钥', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'local-ollama',
        type: 'openai',
        endpoint: 'http://localhost:11434/v1/chat/completions',
        model: 'qwen3.8:27b',
      }),
    });
    const data = await response.json() as { id: string; apiKey: string };

    assert.equal(response.status, 200);
    assert.equal(data.id, 'local-ollama');
    assert.equal(data.apiKey, '');
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 允许本地 Anthropic 兼容端点省略 API 密钥', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: 'ollama',
        type: 'anthropic',
        endpoint: 'http://localhost:11434/v1/messages',
        model: 'qwen3-vl:30b-a3b-instruct-q4_K_M',
      }),
    });
    const data = await response.json() as { id: string; displayName: string; apiKey: string };

    assert.equal(response.status, 200, JSON.stringify(data));
    assert.match(data.id, /^llm_[a-z0-9_]+$/);
    assert.equal(data.displayName, 'ollama');
    assert.equal(data.apiKey, '');
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 新增时自动生成 id 且允许同一中文展示名创建多个模型', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const create = async (model: string) => {
      const response = await fetch(`${server.origin}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: '阿里通义',
          type: 'openai',
          apiKey: 'sk-test',
          endpoint: 'https://api.example.com/v1/chat/completions',
          model,
        }),
      });
      const data = await response.json() as { id: string; displayName: string; model: string };
      assert.equal(response.status, 200, JSON.stringify(data));
      return data;
    };

    const first = await create('qwen-max');
    const second = await create('qwen-plus');

    assert.notEqual(first.id, second.id);
    assert.match(first.id, /^llm_[a-z0-9_]+$/);
    assert.equal(first.displayName, '阿里通义');
    assert.equal(second.displayName, '阿里通义');

    const listResponse = await fetch(`${server.origin}/api/providers`);
    const listData = await listResponse.json() as {
      providers: Array<{ id: string; displayName?: string; model: string }>;
    };
    const aliProviders = listData.providers.filter((provider) => provider.displayName === '阿里通义');
    assert.equal(aliProviders.length, 2);
    assert.deepEqual(new Set(aliProviders.map((provider) => provider.model)), new Set(['qwen-max', 'qwen-plus']));
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider API 新增时遇到已存在 id 返回 409 且不覆盖原记录', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    new ProviderRepo().upsert({
      id: 'existing-provider',
      displayName: '原 Provider',
      type: 'openai',
      apiKey: 'original-key',
      endpoint: 'https://api.example.com/v1/chat/completions',
      model: 'original-model',
      enabled: true,
    });

    const response = await fetch(`${server.origin}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'existing-provider',
        displayName: '新 Provider',
        type: 'openai',
        apiKey: 'new-key',
        endpoint: 'https://api.example.com/v1/chat/completions',
        model: 'new-model',
      }),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 409);
    assert.match(data.error, /已存在/);

    const stored = new ProviderRepo().get('existing-provider');
    assert.equal(stored?.displayName, '原 Provider');
    assert.equal(stored?.model, 'original-model');
    assert.equal(stored?.apiKey, 'original-key');
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Provider 列表返回编辑表单所需配置且不泄露原始密钥', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const createResponse = await fetch(`${server.origin}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'editable-provider',
        displayName: '可编辑 Provider',
        type: 'openai',
        apiKey: 'sk-secret-value',
        endpoint: 'https://api.example.com/v1/chat/completions',
        model: 'test-model',
        maxTokens: 8192,
        temperature: 0.7,
      }),
    });
    assert.equal(createResponse.status, 200, await createResponse.text());

    const listResponse = await fetch(`${server.origin}/api/providers`);
    const data = await listResponse.json() as {
      providers: Array<{
        id: string;
        displayName?: string;
        endpoint?: string;
        apiKey?: string;
        maxTokens?: number;
        temperature?: number;
      }>;
    };
    assert.equal(listResponse.status, 200);
    const provider = data.providers.find((item) => item.id === 'editable-provider');
    assert.ok(provider);
    assert.equal(provider.displayName, '可编辑 Provider');
    assert.equal(provider.endpoint, 'https://api.example.com/v1/chat/completions');
    assert.equal(provider.apiKey, '');
    assert.equal(provider.maxTokens, 8192);
    assert.equal(provider.temperature, 0.7);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('工具测试拒绝非对象 config 和 input', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const body of [
      { type: 'prompt', config: [], input: {} },
      { type: 'prompt', config: { template: '你好 {{name}}' }, input: null },
      { type: 'prompt', config: { template: '你好 {{name}}' }, input: [] },
    ]) {
      const response = await fetch(`${server.origin}/api/tools/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json() as { error: string };
      assert.equal(response.status, 400);
      assert.match(data.error, /config|input/);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('工具保存拒绝非对象 config', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad-config', type: 'prompt', config: [] }),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /config 必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('工具保存拒绝非字符串标量和非布尔 enabled', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const body of [
      { id: { value: 'bad' }, name: 'tool-id', type: 'prompt', config: {} },
      { name: 'tool-description', type: 'prompt', description: { text: 'bad' }, config: {} },
      { name: 'tool-enabled', type: 'prompt', enabled: 'yes', config: {} },
    ]) {
      const response = await fetch(`${server.origin}/api/tools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('工具保存拒绝已禁用的 shell 类型', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const createResponse = await fetch(`${server.origin}/api/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'blocked-shell',
        name: 'blocked-shell',
        type: 'shell',
        config: { command: 'echo unsafe', params: [] },
      }),
    });
    const createData = await createResponse.json() as { error: string };
    assert.equal(createResponse.status, 400);
    assert.match(createData.error, /Shell 工具已禁用/);

    new CustomToolRepo().upsert({
      id: 'legacy-shell',
      name: 'legacy-shell',
      type: 'shell',
      description: '',
      config: { command: 'echo unsafe', params: [] },
      enabled: true,
    });
    const updateResponse = await fetch(`${server.origin}/api/tools/legacy-shell`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: '不能更新 shell 工具' }),
    });
    const updateData = await updateResponse.json() as { error: string };
    assert.equal(updateResponse.status, 400);
    assert.match(updateData.error, /Shell 工具已禁用/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('工具更新拒绝未知 type', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    new CustomToolRepo().upsert({
      id: 'known-tool', name: 'known-tool', type: 'prompt', description: '',
      config: { template: 'ok' }, enabled: true,
    });
    const response = await fetch(`${server.origin}/api/tools/known-tool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'unknown' }),
    });
    assert.equal(response.status, 400);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('设置助手拒绝非法消息项，不进入 LLM 调用', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const messages of [
      [null],
      [{ role: 'system', content: '越权指令' }],
      [{ role: 'user', content: { text: '非文本' } }],
    ]) {
      const response = await fetch(`${server.origin}/api/settings/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tab: 'tools', messages }),
      });
      const data = await response.json() as { error: string };
      assert.equal(response.status, 400);
      assert.match(data.error, /messages/);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('技能安装拒绝非字符串 URL 而不返回 500', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/skills/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'url', url: 123 }),
    });
    assert.equal(response.status, 400);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('数据导入拒绝非字符串 fileBase64 而不返回 500', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/data/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileBase64: 1024 }),
    });
    assert.equal(response.status, 400);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('其余字段型 API 拒绝 null 请求体', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const path of [
      '/api/agents/missing/test',
      '/api/templates/apply',
      '/api/providers',
      '/api/workflows',
      '/api/projects',
      '/api/projects/missing/say',
    ]) {
      const response = await fetch(`${server.origin}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null',
      });
      const data = await response.json() as { error: string };
      assert.equal(response.status, 400, `${path} 必须拒绝 null 请求体`);
      assert.match(data.error, /请求体必须是对象/, `${path} 应返回结构错误`);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('Agent 对话拒绝 null 请求体，不触发执行', async () => {
  const dataDir = makeDataDir();
  getDB(join(dataDir, 'company.db'));
  new ProviderRepo().upsert({
    id: 'chat-llm',
    type: 'openai',
    apiKey: 'test-key',
    endpoint: 'https://api.example.com/v1',
    model: 'test-model',
    enabled: true,
  });
  new AgentRepo().upsert({
    id: 'chat-agent',
    name: '聊天 Agent',
    department: '研发',
    role: 'worker',
    llm: 'chat-llm',
    systemPrompt: '',
    tools: [],
    enabled: true,
  });
  closeDB();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/agents/chat-agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /请求体必须是对象/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

test('一键还原接口确认 token 错误时拒绝执行', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    const response = await fetch(`${server.origin}/api/data/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'wrong' }),
    });
    const data = await response.json() as { error: string };
    assert.equal(response.status, 400);
    assert.match(data.error, /确认/);
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
});

// ==== 由 feat/local-repo-execution 合并引入的用例 ====
test('生产 Server 注册仓库执行路由并通过 RepositoryManager 真实绑定仓库', async () => {
  const dataDir = makeDataDir();
  const companyRoot = makeDataDir();
  const repositoryRoot = makeDataDir();
  const plainDirectory = makeDataDir();
  getDB(join(dataDir, 'company.db'));
  new ProjectRepo().create({
    id: 'repository-api-project',
    title: '仓库 API 项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  closeDB();
  execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryRoot });
  execFileSync('git', ['config', 'user.name', '测试用户'], { cwd: repositoryRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repositoryRoot });
  writeFileSync(join(repositoryRoot, 'README.md'), '# 测试\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repositoryRoot });
  execFileSync('git', ['commit', '-m', '初始化'], { cwd: repositoryRoot });

  const server = await startAgentCompanyServer({
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    const invalidBind = await fetch(
      `${server.origin}/api/projects/repository-api-project/repository`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: plainDirectory }),
      },
    );
    assert.equal(invalidBind.status, 400);
    assert.match(
      (await invalidBind.json() as { error: string }).error,
      /不是 Git 仓库/,
    );

    const bind = await fetch(
      `${server.origin}/api/projects/repository-api-project/repository`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repositoryRoot }),
      },
    );
    assert.equal(bind.status, 200, await bind.text());

    const detail = await fetch(
      `${server.origin}/api/projects/repository-api-project/repository`,
    );
    assert.equal(detail.status, 200);
    const body = await detail.json() as {
      repository: { projectId: string; repositoryRoot: string };
    };
    assert.equal(body.repository.projectId, 'repository-api-project');
    assert.equal(body.repository.repositoryRoot, realpathSync(repositoryRoot));
  } finally {
    await server.close();
    removeDataDir(dataDir);
    removeDataDir(companyRoot);
    removeDataDir(repositoryRoot);
    removeDataDir(plainDirectory);
  }
})

test('生产 Server 在接受请求前依序恢复遗留授权和其他中断运行', async () => {
  const dataDir = makeDataDir();
  const companyRoot = makeDataDir();
  getDB(join(dataDir, 'company.db'));
  new ProjectRepo().create({
    id: 'recovery-project',
    title: '启动恢复项目',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  new RepositoryBindingRepo().create({
    id: 'recovery-binding',
    projectId: 'recovery-project',
    repositoryRoot: '/tmp/recovery-repository',
    repositoryIdentity: 'recovery-identity',
  });
  const runs = new ExecutionRunRepo();
  const makeRun = (id: string, status: 'running' | 'awaiting_approval') => ({
    id,
    projectId: 'recovery-project',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'recovery-binding',
    idempotencyKey: `recovery:${id}`,
    baseCommit: 'a'.repeat(40),
    managedBranch: `agent/recovery-project/${id}`,
    worktreePath: `/tmp/worktrees/recovery-project/${id}`,
    status,
    permissionSnapshot: {
      'workspace.read': 'allow' as const,
    },
    reviewStatus: 'pending' as const,
  });
  runs.create(makeRun('run-with-approval', 'awaiting_approval'));
  runs.create(makeRun('run-without-approval', 'running'));
  new ApprovalRequestRepo().create({
    id: 'approval-before-restart',
    executionRunId: 'run-with-approval',
    permission: 'workspace.delete',
    operation: { path: 'src/old.ts' },
    expiresAt: Date.now() + 60_000,
  });
  closeDB();

  const server = await startAgentCompanyServer({
    port: 0,
    dataDir,
    companyRoot,
  });
  try {
    for (const runId of ['run-with-approval', 'run-without-approval']) {
      const response = await fetch(`${server.origin}/api/executions/${runId}`);
      assert.equal(response.status, 200);
      const body = await response.json() as {
        execution: { status: string; error?: string };
      };
      assert.equal(body.execution.status, 'failed');
      assert.equal(body.execution.error, undefined);
      assert.match(new ExecutionRunRepo().get(runId)?.error ?? '', /服务重启/);
    }

    const approvals = new ApprovalRequestRepo();
    assert.equal(
      approvals.get('approval-before-restart')?.status,
      'expired',
    );
    const events = new ExecutionEventRepo();
    for (const runId of ['run-with-approval', 'run-without-approval']) {
      const failedEvents = events.list(runId, 0, 100).filter((event) => (
        event.type === 'status' && event.payload.status === 'failed'
      ));
      assert.equal(failedEvents.length, 1, `${runId} 只能写入一次失败状态事件`);
    }
  } finally {
    await server.close();
    removeDataDir(dataDir);
    removeDataDir(companyRoot);
  }
})

test('工具新建和更新统一执行 Connector 安全 ID 约束', async () => {
  const dataDir = makeDataDir();
  const server = await startAgentCompanyServer({ port: 0, dataDir });
  try {
    for (const id of [
      '',
      '   ',
      '__proto__',
      '__PROTO__',
      'constructor',
      'Constructor',
      'prototype',
      'PROTOTYPE',
      '_tool',
      '-tool',
      'tool.name',
      'tool/name',
      '中文',
      'a'.repeat(65),
    ]) {
      const response = await fetch(`${server.origin}/api/tools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          name: 'safe-name',
          type: 'prompt',
          config: { template: 'ok' },
        }),
      });
      assert.equal(response.status, 400, `${JSON.stringify(id)}: ${await response.text()}`);
    }

    const create = await fetch(`${server.origin}/api/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'Tool_ID-1',
        name: 'Tool_ID-1',
        type: 'prompt',
        config: { template: 'ok' },
      }),
    });
    assert.equal(create.status, 200, await create.text());

    const bodyId = await fetch(`${server.origin}/api/tools/Tool_ID-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'Constructor' }),
    });
    assert.equal(bodyId.status, 400, await bodyId.text());

    new CustomToolRepo().upsert({
      id: 'legacy.tool',
      name: 'legacy-tool',
      type: 'prompt',
      description: '',
      config: { template: 'ok' },
      enabled: true,
    });
    const pathId = await fetch(`${server.origin}/api/tools/legacy.tool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: '不应更新' }),
    });
    assert.equal(pathId.status, 400, await pathId.text());
  } finally {
    await server.close();
    removeDataDir(dataDir);
  }
})
