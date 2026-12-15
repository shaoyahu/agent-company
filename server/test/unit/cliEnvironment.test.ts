import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  SAFE_BASE_ENV,
  buildCliEnvironment,
} from '../../src/agent/cliEnvironment.js';

const originalEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(originalEnv, key)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test('CLI 环境只继承固定基础变量，不泄漏 AWS、Git 和 Node 控制变量', () => {
  Object.assign(process.env, {
    PATH: '/safe/bin',
    HOME: '/safe/home',
    TMPDIR: '/safe/tmp',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'C',
    TERM: 'xterm-256color',
    AWS_SECRET_ACCESS_KEY: 'host-aws-secret',
    GIT_DIR: '/tmp/attacker-git-dir',
    GIT_CONFIG_COUNT: '1',
    NODE_OPTIONS: '--require=/tmp/attacker.cjs',
  });

  const env = buildCliEnvironment(undefined);

  assert.deepEqual(Object.keys(env).sort(), [...SAFE_BASE_ENV].sort());
  assert.equal(env.PATH, '/safe/bin');
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});

test('CLI 环境只附加当前工具显式配置的合法字符串变量', () => {
  process.env.UNRELATED_HOST_SECRET = 'host-secret';

  const env = buildCliEnvironment({
    EXPLICIT_CLI_VALUE: 'configured-value',
    API_TOKEN: 'configured-secret',
  });

  assert.equal(env.EXPLICIT_CLI_VALUE, 'configured-value');
  assert.equal(env.API_TOKEN, 'configured-secret');
  assert.equal(env.UNRELATED_HOST_SECRET, undefined);
});

test('CLI 环境拒绝非对象、hostile key、非法变量名和 NUL 值', () => {
  for (const value of [null, '', '   ', [], 1]) {
    assert.throws(
      () => buildCliEnvironment(value as never),
      /CLI 环境变量配置必须是对象/,
    );
  }

  for (const configured of [
    JSON.parse('{"__proto__":"x"}'),
    { constructor: 'x' },
    { 'BAD-NAME': 'x' },
    { BAD_VALUE: 1 },
    { BAD_NUL: 'before\0after' },
  ]) {
    assert.throws(
      () => buildCliEnvironment(configured as never),
      /CLI 环境变量/,
    );
  }
});

test('CLI 环境拒绝 Proxy 且不执行 ownKeys trap', () => {
  let trapCalls = 0;
  const configured = new Proxy({ SAFE: 'value' }, {
    ownKeys(target) {
      trapCalls += 1;
      return Reflect.ownKeys(target);
    },
  });

  assert.throws(
    () => buildCliEnvironment(configured),
    /CLI 环境变量配置不能是 Proxy/,
  );
  assert.equal(trapCalls, 0);
});
