import { isProxy } from 'node:util/types';

export const SAFE_BASE_ENV = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
] as const;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_ENV_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export function buildCliEnvironment(
  configured: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  if (
    configured !== undefined
    && (
      typeof configured !== 'object'
      || configured === null
      || Array.isArray(configured)
    )
  ) {
    throw new Error('CLI 环境变量配置必须是对象');
  }
  if (configured !== undefined && isProxy(configured)) {
    throw new Error('CLI 环境变量配置不能是 Proxy');
  }

  const env = Object.create(null) as NodeJS.ProcessEnv;
  for (const key of SAFE_BASE_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.PATH ??= '/usr/bin:/bin:/usr/sbin:/sbin';
  env.HOME ??= process.cwd();
  env.TMPDIR ??= '/tmp';

  if (!configured) return env;
  for (const key of Reflect.ownKeys(configured)) {
    if (
      typeof key !== 'string'
      || !ENV_NAME_RE.test(key)
      || UNSAFE_ENV_NAMES.has(key)
    ) {
      throw new Error('CLI 环境变量名称不合法');
    }
    const descriptor = Object.getOwnPropertyDescriptor(configured, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw new Error('CLI 环境变量配置不能包含访问器属性');
    }
    if (
      typeof descriptor.value !== 'string'
      || descriptor.value.includes('\0')
    ) {
      throw new Error(`CLI 环境变量 ${key} 必须是不含 NUL 的字符串`);
    }
    env[key] = descriptor.value;
  }
  return env;
}
