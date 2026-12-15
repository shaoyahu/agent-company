import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { ArtifactStore } from '../../src/execution/artifactStore.js';
import { getDB } from '../../src/store/db.js';
import { DeliverableRepo, ProjectRepo } from '../../src/store/repository.js';
import {
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dbDir: string;
let dbPath: string;
let temporaryPaths: string[] = [];

before(() => {
  ({ dir: dbDir, path: dbPath } = freshDB());
});

after(() => {
  cleanupDB(dbDir, dbPath);
});

beforeEach(() => {
  truncateAll();
  getDB().exec('DELETE FROM projects');
  new ProjectRepo().create({
    id: 'p1',
    title: 'Artifact 测试',
    boss: '球球',
    status: 'dev',
    phase: 'dev',
    metadata: {},
  });
  new RepositoryBindingRepo().create({
    id: 'binding-1',
    projectId: 'p1',
    repositoryRoot: '/tmp/repository',
    repositoryIdentity: 'repository-sha256',
  });
  new ExecutionRunRepo().create({
    id: 'run-1',
    projectId: 'p1',
    workflowNodeId: 'node-dev',
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'binding-1',
    idempotencyKey: 'artifact-store:run-1',
    baseCommit: 'a'.repeat(40),
    managedBranch: 'agent/p1/run-1',
    worktreePath: '/tmp/worktrees/p1/run-1',
    status: 'created',
    permissionSnapshot: {
      'workspace.read': 'allow',
    },
    reviewStatus: 'pending',
  });
});

afterEach(() => {
  for (const path of temporaryPaths.reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
  temporaryPaths = [];
});

function makeTemp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

function makeStore(companyRoot = makeTemp('agent-company-artifacts-')) {
  return {
    companyRoot,
    store: new ArtifactStore({
      companyRoot,
      deliverables: new DeliverableRepo(),
    }),
  };
}

test('Artifact 只写入受管目录并保存写后真实摘要', async () => {
  const { companyRoot, store } = makeStore();
  const content = 'diff --git a/a b/a\n';
  const artifact = await store.writeText({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'git_diff',
    fileName: 'changes.diff',
    content,
    metadata: {},
  });

  assert.match(artifact.path, /^projects\/p1\/artifacts\/run-1\//);
  assert.equal(artifact.path, 'projects/p1/artifacts/run-1/changes.diff');
  assert.equal(artifact.sizeBytes, Buffer.byteLength(content));
  assert.equal(
    artifact.sha256,
    createHash('sha256').update(content).digest('hex'),
  );
  assert.equal(readFileSync(join(companyRoot, artifact.path), 'utf8'), content);
  assert.deepEqual(store.listByExecutionRun('run-1'), [artifact]);
  assert.deepEqual(
    store.listByExecutionRunAndProject('p1', 'run-1'),
    [artifact],
  );
});

test('Artifact 内容预览按字节上限读取并拒绝非法上限', async () => {
  const { store } = makeStore();
  const artifact = await store.writeText({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'git_diff',
    fileName: 'bounded.diff',
    content: '0123456789ABCDEFGHIJ',
    metadata: {},
  });

  assert.deepEqual(await store.readTextPreview(artifact, 10), {
    content: '0123456789',
    truncated: true,
    totalBytes: 20,
  });
  assert.deepEqual(await store.readTextPreview(artifact, 64), {
    content: '0123456789ABCDEFGHIJ',
    truncated: false,
    totalBytes: 20,
  });
  for (const limit of [undefined, null, 0, -1, 1.5, 65_537]) {
    await assert.rejects(
      () => store.readTextPreview(artifact, limit as never),
      /预览上限不合法/,
    );
  }
});

test('Artifact 内容预览拒绝跨目录路径和读取时符号链接', async () => {
  const { companyRoot, store } = makeStore();
  const artifact = await store.writeText({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'git_diff',
    fileName: 'safe.diff',
    content: '安全内容',
    metadata: {},
  });
  await assert.rejects(
    () => store.readTextPreview({
      ...artifact,
      path: '../outside.txt',
    }, 64),
    /路径越界/,
  );

  const fullPath = join(companyRoot, artifact.path);
  const outside = join(makeTemp('agent-company-preview-outside-'), 'outside.txt');
  rmSync(fullPath);
  writeFileSync(outside, '外部内容');
  symlinkSync(outside, fullPath);
  await assert.rejects(
    () => store.readTextPreview(artifact, 64),
    /符号链接/,
  );
});

test('writeJson 使用安全 JSON 写入并默认标记 application/json', async () => {
  const { companyRoot, store } = makeStore();
  const artifact = await store.writeJson({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'test_report',
    fileName: 'report.json',
    value: {
      passed: true,
      details: ['a', { count: 2 }],
    },
    metadata: { source: 'unit' },
  });

  const persisted = readFileSync(join(companyRoot, artifact.path), 'utf8');
  assert.deepEqual(JSON.parse(persisted), {
    passed: true,
    details: ['a', { count: 2 }],
  });
  assert.equal(artifact.mimeType, 'application/json');
  assert.deepEqual(artifact.metadata, { source: 'unit' });
  assert.equal(artifact.sizeBytes, Buffer.byteLength(persisted));
  assert.equal(
    artifact.sha256,
    createHash('sha256').update(persisted).digest('hex'),
  );
});

test('writeJson 拒绝缺失或 undefined 的 value，并允许 null', async () => {
  const { companyRoot, store } = makeStore();

  for (const input of [
    {
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'test_report',
      fileName: 'missing.json',
      metadata: {},
    },
    {
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'test_report',
      fileName: 'undefined.json',
      value: undefined,
      metadata: {},
    },
  ]) {
    await assert.rejects(
      () => store.writeJson(input as never),
      (error: Error & { cause?: unknown }) => {
        assert.equal(error.message, 'Artifact JSON value 必须是可序列化的 JSON 值');
        assert.ok(error.cause instanceof Error);
        assert.match(error.cause.message, /value 缺失|JSON 不支持 undefined/);
        return true;
      },
    );
  }

  const artifact = await store.writeJson({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'test_report',
    fileName: 'null.json',
    value: null,
    metadata: {},
  });

  assert.equal(
    readFileSync(join(companyRoot, artifact.path), 'utf8'),
    'null',
  );
});

test('writeJson 和 metadata 不执行 getter、Proxy trap 或 toJSON', async () => {
  const { companyRoot, store } = makeStore();
  let getterCalls = 0;
  let proxyCalls = 0;
  let toJsonCalls = 0;
  const getterValue = {};
  Object.defineProperty(getterValue, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return '不能读取';
    },
  });
  const proxy = new Proxy({ value: 'x' }, {
    ownKeys(target) {
      proxyCalls += 1;
      return Reflect.ownKeys(target);
    },
  });
  const withToJSON = {
    toJSON() {
      toJsonCalls += 1;
      return { leaked: true };
    },
  };
  const customPrototype = Object.assign(
    Object.create({ inherited: true }),
    { value: 'x' },
  );

  await assert.rejects(
    () => store.writeJson({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'test_report',
      fileName: 'getter.json',
      value: { nested: getterValue },
      metadata: {},
    }),
    /Artifact JSON 输入无法序列化.*访问器属性/,
  );
  await assert.rejects(
    () => store.writeJson({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'test_report',
      fileName: 'proxy.json',
      value: { nested: proxy },
      metadata: {},
    }),
    /Artifact JSON 输入无法序列化.*Proxy/,
  );
  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'execution_log',
      fileName: 'metadata.txt',
      content: 'x',
      metadata: { nested: withToJSON },
    }),
    /Artifact 文本输入无法序列化.*toJSON/,
  );
  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'execution_log',
      fileName: 'prototype.txt',
      content: 'x',
      metadata: { nested: customPrototype },
    }),
    /Artifact 文本输入无法序列化.*普通原型/,
  );

  assert.equal(getterCalls, 0);
  assert.equal(proxyCalls, 0);
  assert.equal(toJsonCalls, 0);
  assert.equal(existsSync(join(companyRoot, 'projects')), false);
  assert.deepEqual(store.listByExecutionRun('run-1'), []);
});

test('Artifact public input 在任何属性访问前安全快照', async () => {
  const { companyRoot, store } = makeStore();
  let getterCalls = 0;
  let proxyCalls = 0;
  const textWithGetter = {
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'execution_log',
    fileName: 'getter.txt',
    metadata: {},
  };
  Object.defineProperty(textWithGetter, 'content', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return '不能读取';
    },
  });
  const jsonWithGetter = {
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'test_report',
    fileName: 'getter.json',
    metadata: {},
  };
  Object.defineProperty(jsonWithGetter, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return { leaked: true };
    },
  });
  const proxiedInput = new Proxy({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'execution_log',
    fileName: 'proxy.txt',
    content: '不能读取',
    metadata: {},
  }, {
    get(target, key, receiver) {
      proxyCalls += 1;
      return Reflect.get(target, key, receiver);
    },
    ownKeys(target) {
      proxyCalls += 1;
      return Reflect.ownKeys(target);
    },
  });
  const withToJSON = {
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'execution_log',
    fileName: 'to-json.txt',
    content: 'x',
    metadata: {},
    toJSON() {
      throw new Error('不能执行');
    },
  };
  const customPrototype = Object.assign(Object.create({ inherited: true }), {
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'execution_log',
    fileName: 'prototype.txt',
    content: 'x',
    metadata: {},
  });

  await assert.rejects(
    () => store.writeText(textWithGetter as never),
    /Artifact 文本输入无法序列化.*访问器属性/,
  );
  await assert.rejects(
    () => store.writeJson(jsonWithGetter as never),
    /Artifact JSON 输入无法序列化.*访问器属性/,
  );
  await assert.rejects(
    () => store.writeText(proxiedInput),
    /Artifact 文本输入无法序列化.*Proxy/,
  );
  await assert.rejects(
    () => store.writeText(withToJSON),
    /Artifact 文本输入无法序列化.*toJSON/,
  );
  await assert.rejects(
    () => store.writeText(customPrototype),
    /Artifact 文本输入无法序列化.*普通原型/,
  );

  assert.equal(getterCalls, 0);
  assert.equal(proxyCalls, 0);
  assert.equal(existsSync(join(companyRoot, 'projects')), false);
  assert.deepEqual(store.listByExecutionRun('run-1'), []);
});

test('Artifact 拒绝 hostile 标识符、路径逃逸和未知 type，且不创建文件', async () => {
  const hostileValues = [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'prototype',
  ];

  for (const value of hostileValues) {
    const { companyRoot, store } = makeStore();
    await assert.rejects(
      () => store.writeText({
        projectId: value as string,
        executionRunId: 'run-1',
        type: 'other',
        fileName: 'output.txt',
        content: 'x',
        metadata: {},
      }),
      value === undefined
        ? /Artifact 文本输入无法序列化/
        : /projectId 不合法/,
    );
    assert.equal(existsSync(join(companyRoot, 'projects')), false);
  }

  for (const value of [...hostileValues, '../run-1']) {
    const { companyRoot, store } = makeStore();
    await assert.rejects(
      () => store.writeText({
        projectId: 'p1',
        executionRunId: value as string,
        type: 'other',
        fileName: 'output.txt',
        content: 'x',
        metadata: {},
      }),
      value === undefined
        ? /Artifact 文本输入无法序列化/
        : /runId 不合法/,
    );
    assert.equal(existsSync(join(companyRoot, 'projects')), false);
  }

  for (const fileName of [
    undefined,
    null,
    '',
    '   ',
    '.',
    '..',
    'a..txt',
    '../escape.txt',
    'nested/output.txt',
    'nested\\output.txt',
    '/tmp/output.txt',
    'C:\\output.txt',
    '__proto__',
    'constructor',
    'prototype',
  ]) {
    const { companyRoot, store } = makeStore();
    await assert.rejects(
      () => store.writeText({
        projectId: 'p1',
        executionRunId: 'run-1',
        type: 'other',
        fileName: fileName as string,
        content: 'x',
        metadata: {},
      }),
      fileName === undefined
        ? /Artifact 文本输入无法序列化/
        : /Artifact 文件名不合法/,
    );
    assert.equal(existsSync(join(companyRoot, 'projects')), false);
  }

  const { companyRoot, store } = makeStore();
  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: '__proto__' as never,
      fileName: 'output.txt',
      content: 'x',
      metadata: {},
    }),
    /未知产物类型/,
  );
  assert.equal(existsSync(join(companyRoot, 'projects')), false);
});

test('Artifact 拒绝任一受管父目录符号链接且不写到外部', async () => {
  const { companyRoot, store } = makeStore();
  const outside = makeTemp('agent-company-artifacts-outside-');
  const projectRoot = join(companyRoot, 'projects', 'p1');
  mkdirSync(projectRoot, { recursive: true });
  symlinkSync(outside, join(projectRoot, 'artifacts'));

  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'other',
      fileName: 'escaped.txt',
      content: '不能写出受管目录',
      metadata: {},
    }),
    /符号链接/,
  );
  assert.equal(existsSync(join(outside, 'run-1', 'escaped.txt')), false);
  assert.deepEqual(store.listByExecutionRun('run-1'), []);
});

test('Artifact 拒绝目标文件符号链接和覆盖已有文件', async () => {
  const { companyRoot, store } = makeStore();
  const runRoot = join(companyRoot, 'projects', 'p1', 'artifacts', 'run-1');
  const outside = join(makeTemp('agent-company-artifact-target-'), 'outside.txt');
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(outside, '原始内容');
  symlinkSync(outside, join(runRoot, 'linked.txt'));

  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'other',
      fileName: 'linked.txt',
      content: '覆盖内容',
      metadata: {},
    }),
    /已存在|符号链接/,
  );
  assert.equal(readFileSync(outside, 'utf8'), '原始内容');

  await store.writeText({
    projectId: 'p1',
    executionRunId: 'run-1',
    type: 'other',
    fileName: 'existing.txt',
    content: '第一次',
    metadata: {},
  });
  await assert.rejects(
    () => store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'other',
      fileName: 'existing.txt',
      content: '第二次',
      metadata: {},
    }),
    /已存在/,
  );
  assert.equal(readFileSync(join(runRoot, 'existing.txt'), 'utf8'), '第一次');
});

test('并发写入同一 Artifact 只有一个成功且不发生 TOCTOU 覆盖', async () => {
  const { companyRoot, store } = makeStore();
  const writes = await Promise.allSettled([
    store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'other',
      fileName: 'race.txt',
      content: 'first',
      metadata: {},
    }),
    store.writeText({
      projectId: 'p1',
      executionRunId: 'run-1',
      type: 'other',
      fileName: 'race.txt',
      content: 'second',
      metadata: {},
    }),
  ]);
  const fulfilled = writes.filter((result) => result.status === 'fulfilled');
  const rejected = writes.filter((result) => result.status === 'rejected');

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(
    String((rejected[0] as PromiseRejectedResult).reason),
    /EEXIST.*已存在|已存在.*EEXIST/,
  );
  const artifact = (fulfilled[0] as PromiseFulfilledResult<
    Awaited<ReturnType<ArtifactStore['writeText']>>
  >).value;
  const persisted = readFileSync(join(companyRoot, artifact.path));
  assert.equal(artifact.sizeBytes, persisted.byteLength);
  assert.equal(
    artifact.sha256,
    createHash('sha256').update(persisted).digest('hex'),
  );
  assert.equal(store.listByExecutionRun('run-1').length, 1);
  assert.equal(artifact.path.endsWith('/race.txt'), true);
  assert.deepEqual(
    readdirSync(join(companyRoot, 'projects', 'p1', 'artifacts', 'run-1')),
    ['race.txt'],
  );
});

test('DeliverableRepo.create 失败后保留 final orphan 和数据库原因', async () => {
  const { companyRoot, store } = makeStore();
  const runRoot = join(companyRoot, 'projects', 'p1', 'artifacts', 'run-1');
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(join(runRoot, 'existing.txt'), '已有文件');
  getDB().exec(`
    CREATE TRIGGER fail_artifact_deliverable_create
    BEFORE INSERT ON deliverables
    BEGIN
      SELECT RAISE(FAIL, '审查注入数据库失败');
    END
  `);

  try {
    await assert.rejects(
      () => store.writeText({
        projectId: 'p1',
        executionRunId: 'run-1',
        type: 'execution_log',
        fileName: 'orphan.txt',
        content: '本次发布内容',
        metadata: {},
      }),
      /Artifact 数据库记录创建失败.*审查注入数据库失败/,
    );
    assert.equal(
      readFileSync(join(runRoot, 'orphan.txt'), 'utf8'),
      '本次发布内容',
    );

    await assert.rejects(
      () => store.writeText({
        projectId: 'p1',
        executionRunId: 'run-1',
        type: 'execution_log',
        fileName: 'existing.txt',
        content: '不能覆盖',
        metadata: {},
      }),
      /EEXIST/,
    );
    assert.equal(readFileSync(join(runRoot, 'existing.txt'), 'utf8'), '已有文件');
    assert.deepEqual(readdirSync(runRoot).sort(), ['existing.txt', 'orphan.txt']);
    assert.deepEqual(store.listByExecutionRun('run-1'), []);
  } finally {
    getDB().exec('DROP TRIGGER IF EXISTS fail_artifact_deliverable_create');
  }
});
