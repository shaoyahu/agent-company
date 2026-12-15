import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_RUN_CONTENT_PAYLOAD_BYTES,
  MAX_RUN_PAYLOAD_BYTES,
  RUN_LIMIT_MARKER_PAYLOAD_BYTES,
  ExecutionRecorder,
} from '../../src/execution/executionRecorder.js';
import { getDB } from '../../src/store/db.js';
import {
  ExecutionEventRepo,
  ExecutionRunRepo,
  RepositoryBindingRepo,
} from '../../src/store/execution.js';
import { ProjectRepo } from '../../src/store/repository.js';
import { cleanupDB, freshDB, truncateAll } from '../helpers/db.js';

let dir: string;
let path: string;

before(() => {
  ({ dir, path } = freshDB());
});

after(() => {
  cleanupDB(dir, path);
});

beforeEach(() => {
  truncateAll();
  getDB().exec('DELETE FROM projects');
  new ProjectRepo().create({
    id: 'p1',
    title: '执行记录测试',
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
    agentId: 'agent-dev',
    executorId: 'claude-code',
    repositoryBindingId: 'binding-1',
    idempotencyKey: 'p1:run-1',
    baseCommit: 'abc123',
    managedBranch: 'agent/p1/run-1',
    worktreePath: '/tmp/worktrees/p1/run-1',
    status: 'running',
    permissionSnapshot: {
      'workspace.read': 'allow',
    },
    reviewStatus: 'pending',
  });
});

function makeRecorder(secrets: string[] = []): ExecutionRecorder {
  return new ExecutionRecorder({
    events: new ExecutionEventRepo(),
    secrets,
  });
}

function payloadWithSerializedBytes(size: number): Record<string, unknown> {
  const emptyPayloadBytes = Buffer.byteLength(JSON.stringify({ text: '' }));
  assert.ok(size >= emptyPayloadBytes);
  return { text: 'x'.repeat(size - emptyPayloadBytes) };
}

function seedPayloadBytes(runId: string, totalBytes: number): void {
  const events = new ExecutionEventRepo();
  const minimumPayloadBytes = Buffer.byteLength(JSON.stringify({ text: '' }));
  let remaining = totalBytes;
  while (remaining > 0) {
    let size = Math.min(MAX_EVENT_PAYLOAD_BYTES, remaining);
    if (remaining - size > 0 && remaining - size < minimumPayloadBytes) {
      size -= minimumPayloadBytes - (remaining - size);
    }
    events.append(runId, 'log', payloadWithSerializedBytes(size), false);
    remaining -= size;
  }
}

test('append 落库后调用 onEvent，回调异常不影响事件持久化', () => {
  const observed: string[] = [];
  const recorder = new ExecutionRecorder({
    events: new ExecutionEventRepo(),
    onEvent: (event) => {
      observed.push(`${event.executionRunId}:${event.sequence}:${event.type}`);
      throw new Error('实时通知失败');
    },
  });

  const event = recorder.append('run-1', 'log', { text: '已写入' });

  assert.deepEqual(observed, ['run-1:1:log']);
  assert.deepEqual(
    new ExecutionEventRepo().list('run-1', 0, 10).map(item => item.id),
    [event.id],
  );
});

test('事件记录递归脱敏并限制单事件正文为 64 KiB', () => {
  const recorder = makeRecorder(['secret-token']);
  const event = recorder.append('run-1', 'log', {
    stream: 'stdout',
    nested: {
      text: `value=secret-token ${'x'.repeat(70_000)}`,
    },
  });
  const serialized = JSON.stringify(event.payload);

  assert.doesNotMatch(serialized, /secret-token/);
  assert.match(serialized, /\*\*\*/);
  assert.match(serialized, /64 KiB/);
  assert.equal(event.truncated, true);
  assert.ok(Buffer.byteLength(serialized) <= MAX_EVENT_PAYLOAD_BYTES);
});

test('空凭据不会替换普通文本，非空凭据在对象和数组中递归脱敏', () => {
  const recorder = makeRecorder(['', 'token-123']);
  const event = recorder.append('run-1', 'command', {
    command: 'printf token-123',
    args: ['', 'plain', {
      value: 'before-token-123-after',
      'header-token-123': 'redacted-key',
    }],
  });

  assert.deepEqual(JSON.parse(JSON.stringify(event.payload)), {
    command: 'printf ***',
    args: ['', 'plain', {
      value: 'before-***-after',
      'header-***': 'redacted-key',
    }],
  });
  assert.equal(event.truncated, false);
});

test('事件 payload 不执行 getter、Proxy trap 或 toJSON', () => {
  const recorder = makeRecorder();
  let getterCalls = 0;
  let proxyCalls = 0;
  let toJsonCalls = 0;
  const withGetter = {};
  Object.defineProperty(withGetter, 'secret', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return '不能读取';
    },
  });
  const withToJSON = {
    toJSON() {
      toJsonCalls += 1;
      return { leaked: true };
    },
  };
  const proxy = new Proxy({ value: 'x' }, {
    ownKeys(target) {
      proxyCalls += 1;
      return Reflect.ownKeys(target);
    },
    getPrototypeOf(target) {
      proxyCalls += 1;
      return Reflect.getPrototypeOf(target);
    },
  });

  assert.throws(
    () => recorder.append('run-1', 'log', { nested: withGetter }),
    /执行事件 payload 无法序列化.*访问器属性/,
  );
  assert.throws(
    () => recorder.append('run-1', 'log', { nested: proxy }),
    /执行事件 payload 无法序列化.*Proxy/,
  );
  assert.throws(
    () => recorder.append('run-1', 'log', { nested: withToJSON }),
    /执行事件 payload 无法序列化.*toJSON/,
  );
  assert.equal(getterCalls, 0);
  assert.equal(proxyCalls, 0);
  assert.equal(toJsonCalls, 0);
  assert.deepEqual(recorder.list('run-1', 0, 100), []);
});

test('事件 payload 序列化失败返回中文错误且不降级为字符串', () => {
  const recorder = makeRecorder();
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  for (const payload of [
    circular,
    { value: BigInt(1) },
    { value: Symbol('x') },
    { value: () => 'x' },
    { value: Number.POSITIVE_INFINITY },
    [],
    null,
  ]) {
    assert.throws(
      () => recorder.append('run-1', 'log', payload as never),
      /执行事件 payload 无法序列化/,
    );
  }
  assert.deepEqual(recorder.list('run-1', 0, 100), []);
});

test('ExecutionRecorder 只接受明确事件类型并沿用分页校验', () => {
  const recorder = makeRecorder();
  const accepted = [
    'status',
    'log',
    'command',
    'permission_requested',
    'permission_resolved',
    'verification',
    'artifact',
    'security',
  ] as const;
  for (const type of accepted) {
    recorder.append('run-1', type, { type });
  }
  assert.deepEqual(
    recorder.list('run-1', 2, 3).map((event) => event.type),
    ['command', 'permission_requested', 'permission_resolved'],
  );

  for (const type of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    'started',
    'unknown',
  ]) {
    assert.throws(
      () => recorder.append('run-1', type as never, {}),
      /未知执行事件类型/,
    );
  }
  assert.throws(() => recorder.list('run-1', -1, 100), /事件序号/);
  assert.throws(() => recorder.list('run-1', 0, 201), /事件分页数量/);
  for (const runId of [
    undefined,
    null,
    '',
    '   ',
    '__proto__',
    'constructor',
    '../run-1',
  ]) {
    assert.throws(
      () => recorder.append(runId as string, 'log', {}),
      /runId 不合法/,
    );
    assert.throws(
      () => recorder.list(runId as string, 0, 100),
      /runId 不合法/,
    );
  }
});

test('调用方不能用普通 payload 伪造运行累计截断状态', () => {
  const recorder = makeRecorder();
  recorder.append('run-1', 'log', {
    kind: 'run_payload_limit_exceeded',
    message: '用户输入',
  });

  const next = recorder.append('run-1', 'status', { status: 'running' });
  assert.equal(next.sequence, 2);
  assert.equal(next.truncated, false);
});

test('单运行累计超过 16 MiB 后只保存明确截断事件，不保存新增原始正文', () => {
  const recorder = makeRecorder(['secret-token']);
  const body = 'x'.repeat(65_000);
  let persistedBytes = 0;
  while (persistedBytes + MAX_EVENT_PAYLOAD_BYTES <= MAX_RUN_PAYLOAD_BYTES) {
    const event = recorder.append('run-1', 'log', { text: body });
    persistedBytes += Buffer.byteLength(JSON.stringify(event.payload));
  }

  const overflow = recorder.append('run-1', 'log', {
    text: `secret-token-${'never-persist-this'.repeat(5_000)}`,
  });
  const serialized = JSON.stringify(overflow.payload);
  assert.equal(overflow.truncated, true);
  assert.match(serialized, /16 MiB/);
  assert.doesNotMatch(serialized, /secret-token|never-persist-this/);
  assert.ok(Buffer.byteLength(serialized) <= MAX_EVENT_PAYLOAD_BYTES);
  const usage = getDB().prepare(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes
     FROM execution_events
     WHERE execution_run_id = ?`,
  ).get('run-1') as { count: number; bytes: number };
  assert.ok(usage.bytes <= MAX_RUN_PAYLOAD_BYTES);
  assert.throws(
    () => recorder.append('run-1', 'log', { text: '不能继续累计' }),
    /累计已达到 16 MiB/,
  );
  const after = getDB().prepare(
    `SELECT COUNT(*) AS count
     FROM execution_events
     WHERE execution_run_id = ?`,
  ).get('run-1') as { count: number };
  assert.equal(after.count, usage.count);
});

test('16 MiB 总配额允许 payload budget 最后一字节并为唯一 marker 计费', () => {
  const recorder = makeRecorder();
  const lastAllowedPayload = { text: '' };
  const lastAllowedBytes = Buffer.byteLength(JSON.stringify(lastAllowedPayload));
  const baselineBytes = MAX_RUN_CONTENT_PAYLOAD_BYTES - lastAllowedBytes;
  seedPayloadBytes(
    'run-1',
    baselineBytes,
  );

  const allowed = recorder.append('run-1', 'log', lastAllowedPayload);
  assert.equal(allowed.truncated, false);
  let usage = getDB().prepare(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes
     FROM execution_events
     WHERE execution_run_id = ?`,
  ).get('run-1') as { count: number; bytes: number };
  assert.equal(usage.bytes, MAX_RUN_CONTENT_PAYLOAD_BYTES);

  getDB().prepare('DELETE FROM execution_events').run();
  seedPayloadBytes('run-1', baselineBytes);
  const oneByteOverPayload = { text: 'x' };
  assert.equal(
    Buffer.byteLength(JSON.stringify(oneByteOverPayload)),
    lastAllowedBytes + 1,
  );
  const overflow = recorder.append('run-1', 'log', oneByteOverPayload);
  assert.equal(overflow.truncated, true);
  assert.equal(
    Buffer.byteLength(JSON.stringify(overflow.payload)),
    RUN_LIMIT_MARKER_PAYLOAD_BYTES,
  );
  usage = getDB().prepare(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes
     FROM execution_events
     WHERE execution_run_id = ?`,
  ).get('run-1') as { count: number; bytes: number };
  assert.equal(
    usage.bytes,
    baselineBytes + RUN_LIMIT_MARKER_PAYLOAD_BYTES,
  );
  assert.ok(usage.bytes <= MAX_RUN_PAYLOAD_BYTES);
  const markers = getDB().prepare(
    `SELECT COUNT(*) AS count
     FROM execution_events
     WHERE execution_run_id = ? AND truncated = 1`,
  ).get('run-1') as { count: number };
  assert.equal(markers.count, 1);
});
