import { isProxy } from 'node:util/types';
import {
  copySafeJsonValue,
  ExecutionEventRepo,
  type ExecutionEvent,
} from '../store/execution.js';

export const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
export const MAX_RUN_PAYLOAD_BYTES = 16 * 1024 * 1024;

const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const RUN_LIMIT_KIND = 'run_payload_limit_exceeded';
const EXECUTION_EVENT_TYPES = new Set<ExecutionEventType>([
  'status',
  'log',
  'command',
  'permission_requested',
  'permission_resolved',
  'verification',
  'artifact',
  'security',
]);

export type ExecutionEventType =
  | 'status'
  | 'log'
  | 'command'
  | 'permission_requested'
  | 'permission_resolved'
  | 'verification'
  | 'artifact'
  | 'security';

export interface ExecutionRecorderOptions {
  events?: ExecutionEventRepo;
  secrets?: readonly unknown[];
  onEvent?: (event: ExecutionEvent) => void;
}

function assertRunId(value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new Error('runId 不合法');
  }
  return value;
}

function parseEventType(value: unknown): ExecutionEventType {
  if (
    typeof value === 'string'
    && EXECUTION_EVENT_TYPES.has(value as ExecutionEventType)
  ) {
    return value as ExecutionEventType;
  }
  throw new Error('未知执行事件类型');
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function makeObject(
  entries: ReadonlyArray<readonly [string, unknown]>,
): Record<string, unknown> {
  const value = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of entries) {
    Object.defineProperty(value, key, {
      configurable: true,
      enumerable: true,
      value: item,
      writable: true,
    });
  }
  return value;
}

function redactString(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    redacted = redacted.split(secret).join('***');
  }
  return redacted;
}

function redactSafeValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactString(value, secrets);
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    Object.setPrototypeOf(copy, null);
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        throw new Error('安全 JSON 数组结构无效');
      }
      Object.defineProperty(copy, String(index), {
        configurable: true,
        enumerable: true,
        value: redactSafeValue(descriptor.value, secrets),
        writable: true,
      });
    }
    return copy;
  }

  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      throw new Error('安全 JSON 对象包含 Symbol key');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw new Error('安全 JSON 对象包含访问器属性');
    }
    const redactedKey = redactString(key, secrets);
    if (Object.hasOwn(copy, redactedKey)) {
      throw new Error('执行事件 payload 脱敏后属性名冲突');
    }
    Object.defineProperty(copy, redactedKey, {
      configurable: true,
      enumerable: true,
      value: redactSafeValue(descriptor.value, secrets),
      writable: true,
    });
  }
  return copy;
}

function normalizePayload(
  payload: unknown,
  secrets: readonly string[],
): Record<string, unknown> {
  try {
    if (
      ((typeof payload === 'object' && payload !== null)
        || typeof payload === 'function')
      && isProxy(payload)
    ) {
      throw new Error('JSON 不能包含 Proxy');
    }
    if (
      typeof payload !== 'object'
      || payload === null
      || Array.isArray(payload)
    ) {
      throw new Error('必须是普通 JSON 对象');
    }
    const safeCopy = copySafeJsonValue(payload);
    return redactSafeValue(
      safeCopy,
      secrets,
    ) as Record<string, unknown>;
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw new Error(`执行事件 payload 无法序列化：${error.message}`, {
      cause: error,
    });
  }
}

function truncateEventPayload(
  serialized: string,
  originalSizeBytes: number,
): Record<string, unknown> {
  const makeCandidate = (preview: string) => makeObject([
    ['kind', 'event_payload_truncated'],
    ['message', '执行事件正文超过 64 KiB，已截断'],
    ['limitBytes', MAX_EVENT_PAYLOAD_BYTES],
    ['originalSizeBytes', originalSizeBytes],
    ['preview', preview],
  ]);
  let low = 0;
  let high = serialized.length;
  let result = makeCandidate('');

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = makeCandidate(serialized.slice(0, middle));
    if (jsonBytes(candidate) <= MAX_EVENT_PAYLOAD_BYTES) {
      result = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return result;
}

const RUN_LIMIT_MARKER_PAYLOAD = Object.freeze({
  kind: RUN_LIMIT_KIND,
  message: '单运行事件正文累计超过 16 MiB，后续正文已截断',
  limitBytes: MAX_RUN_PAYLOAD_BYTES,
});

export const RUN_LIMIT_MARKER_PAYLOAD_BYTES = jsonBytes(
  copySafeJsonValue(RUN_LIMIT_MARKER_PAYLOAD),
);
export const MAX_RUN_CONTENT_PAYLOAD_BYTES =
  MAX_RUN_PAYLOAD_BYTES - RUN_LIMIT_MARKER_PAYLOAD_BYTES;

function runLimitPayload(): Record<string, unknown> {
  return copySafeJsonValue(
    RUN_LIMIT_MARKER_PAYLOAD,
  ) as Record<string, unknown>;
}

function isRunLimitEvent(event: ExecutionEvent): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(event.payload, 'kind');
  return event.truncated
    && descriptor !== undefined
    && Object.hasOwn(descriptor, 'value')
    && descriptor.value === RUN_LIMIT_KIND;
}

export class ExecutionRecorder {
  private readonly events: ExecutionEventRepo;
  private readonly secrets: readonly string[];
  private readonly onEvent?: (event: ExecutionEvent) => void;

  constructor(options: ExecutionRecorderOptions = {}) {
    this.events = options.events ?? new ExecutionEventRepo();
    this.secrets = Array.from(new Set(
      (options.secrets ?? []).filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      ),
    ));
    this.onEvent = options.onEvent;
  }

  append(
    runId: string,
    type: ExecutionEventType,
    payload: Record<string, unknown>,
  ): ExecutionEvent {
    const safeRunId = assertRunId(runId);
    const safeType = parseEventType(type);
    let safePayload = normalizePayload(payload, this.secrets);
    let payloadBytes = jsonBytes(safePayload);
    let truncated = false;

    if (payloadBytes > MAX_EVENT_PAYLOAD_BYTES) {
      safePayload = truncateEventPayload(
        JSON.stringify(safePayload),
        payloadBytes,
      );
      payloadBytes = jsonBytes(safePayload);
      truncated = true;
    }

    const existing = this.listAll(safeRunId);
    if (existing.some(isRunLimitEvent)) {
      throw new Error('单运行事件正文累计已达到 16 MiB');
    }
    const existingBytes = existing.reduce(
      (total, event) => total + jsonBytes(copySafeJsonValue(event.payload)),
      0,
    );
    const limitPayload = runLimitPayload();
    if (
      existingBytes + payloadBytes
      > MAX_RUN_CONTENT_PAYLOAD_BYTES
    ) {
      if (
        existingBytes + RUN_LIMIT_MARKER_PAYLOAD_BYTES
        > MAX_RUN_PAYLOAD_BYTES
      ) {
        throw new Error('单运行事件正文累计已达到 16 MiB，无法保存截断事件');
      }
      return this.notify(
        this.events.append(safeRunId, safeType, limitPayload, true),
      );
    }

    return this.notify(
      this.events.append(
        safeRunId,
        safeType,
        safePayload,
        truncated,
      ),
    );
  }

  list(
    runId: string,
    afterSequence = 0,
    limit = 100,
  ): ExecutionEvent[] {
    return this.events.list(assertRunId(runId), afterSequence, limit);
  }

  private listAll(runId: string): ExecutionEvent[] {
    const events: ExecutionEvent[] = [];
    let afterSequence = 0;
    while (true) {
      const page = this.events.list(runId, afterSequence, 200);
      events.push(...page);
      if (page.length < 200) return events;
      const last = page.at(-1);
      if (!last) return events;
      afterSequence = last.sequence;
    }
  }

  private notify(event: ExecutionEvent): ExecutionEvent {
    try {
      this.onEvent?.(event);
    } catch {
      // 实时通知失败不能回滚已经写入的审计事件。
    }
    return event;
  }
}
