import { basename, isAbsolute, win32 } from 'node:path';
import { isProxy } from 'node:util/types';
import type {
  ApprovalRequest,
  ExecutionEvent,
  ExecutionRun,
} from '../store/execution.js';
import type { Deliverable } from '../types/company.js';
import type { ArtifactTextPreview } from './artifactStore.js';
import {
  executionPermissionEnforcement,
  type EnforcementLevel,
} from './model.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_PARTS = [
  'accesskey',
  'apikey',
  'authorization',
  'cookie',
  'error',
  'password',
  'secret',
  'token',
] as const;
const MAX_SUMMARY_DEPTH = 6;
const MAX_SUMMARY_OBJECT_KEYS = 64;
const MAX_SUMMARY_TOTAL_KEYS = 256;
const MAX_SUMMARY_ARRAY_LENGTH = 32;
const MAX_SUMMARY_STRING_LENGTH = 4_096;
const SUMMARY_TRUNCATED = '[已截断]';
const SUMMARY_DEPTH_LIMIT = '[已达摘要深度上限]';
const SUMMARY_CIRCULAR = '[循环引用已隐藏]';
const REJECTED_VALUE = Symbol('rejected-value');
const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s"'`<>,;)]+/gi;
const FILE_URL_IN_TEXT_RE =
  /file:\/\/\/(?:[A-Za-z]:[\\/])?[^\s"'`<>|,;)，。；：！？、]+/gi;
const POSIX_PATH_IN_TEXT_RE =
  /(^|[\s"'`=(:,\[])(\/(?!\/)[^\s"'`<>:,;)，。；：！？、]+)/g;
const WINDOWS_PATH_IN_TEXT_RE =
  /(^|[\s"'`=(:,\[])([A-Za-z]:[\\/][^\s"'`<>|,;)，。；：！？、]+)/g;

const EVENT_PAYLOAD_KEYS: Record<ExecutionEvent['type'], ReadonlySet<string>> = {
  started: new Set(['status', 'executorId', 'taskId', 'message']),
  status: new Set(['status', 'previousStatus', 'message']),
  log: new Set(['stream', 'text', 'chunk', 'truncated']),
  command: new Set([
    'phase',
    'executorId',
    'taskId',
    'command',
    'args',
    'configuredEnv',
    'enforcement',
    'exitCode',
    'signal',
    'durationMs',
    'truncated',
    'timeoutMs',
    'purpose',
  ]),
  permission_requested: new Set(['permission', 'executorId']),
  permission_resolved: new Set(['permission', 'decision']),
  verification: new Set([
    'kind',
    'baseCommit',
    'diffBytes',
    'diffSha256',
    'nameStatusBytes',
    'nameStatusSha256',
    'changedFileCount',
    'command',
    'args',
    'exitCode',
    'signal',
    'stdout',
    'stderr',
    'durationMs',
  ]),
  artifact: new Set(['artifactId', 'type', 'fileName', 'sha256']),
  security: new Set(['code', 'message']),
};

export interface PublicExecutionRun {
  id: string;
  projectId: string;
  workflowNodeId?: string;
  agentId: string;
  executorId: string;
  baseCommit: string;
  managedBranch: string;
  status: ExecutionRun['status'];
  reviewStatus: ExecutionRun['reviewStatus'];
  cleanupStatus: ExecutionRun['cleanupStatus'];
  startedAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicExecutionEvent {
  id: string;
  executionRunId: string;
  sequence: number;
  type: ExecutionEvent['type'];
  payload: Record<string, unknown>;
  truncated: boolean;
  createdAt: number;
}

export interface PublicApproval {
  id: string;
  executionRunId: string;
  workflowNodeId?: string;
  agentId: string;
  executorId: string;
  scope: { type: 'run'; id: string };
  permission: ApprovalRequest['permission'];
  operation: Record<string, unknown>;
  enforcement: EnforcementLevel;
  status: ApprovalRequest['status'];
  decision?: ApprovalRequest['decision'];
  expiresAt: number;
  resolvedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicArtifact {
  id: string;
  type: Deliverable['type'];
  fileName: string;
  size?: number;
  sha?: string;
  metadata: Record<string, unknown>;
}

function sanitizeString(value: string): string {
  if (isAbsolute(value) || win32.isAbsolute(value)) {
    return '[本机路径已隐藏]';
  }
  const protectedUrls: string[] = [];
  const protectedValue = value.replace(HTTP_URL_IN_TEXT_RE, (url) => {
    const marker = `\u0000http-url-${protectedUrls.length}\u0000`;
    protectedUrls.push(url);
    return marker;
  });
  const sanitized = protectedValue
    .replace(FILE_URL_IN_TEXT_RE, '[本机路径已隐藏]')
    .replace(
      WINDOWS_PATH_IN_TEXT_RE,
      (_match, prefix: string) => `${prefix}[本机路径已隐藏]`,
    )
    .replace(
      POSIX_PATH_IN_TEXT_RE,
      (_match, prefix: string) => `${prefix}[本机路径已隐藏]`,
    );
  return sanitized.replace(
    /\u0000http-url-(\d+)\u0000/g,
    (_match, index: string) => protectedUrls[Number(index)] ?? '',
  );
}

function isSensitiveKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return true;
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return SENSITIVE_KEY_PARTS.some(part => normalized.includes(part));
}

interface SummaryState {
  remainingKeys: number;
  seen: WeakSet<object>;
}

function objectDescriptors(
  value: object,
): Record<string, PropertyDescriptor> | typeof REJECTED_VALUE {
  if (isProxy(value)) return REJECTED_VALUE;
  let prototype: object | null;
  let descriptors: Record<string, PropertyDescriptor>;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return REJECTED_VALUE;
  }
  if (
    prototype !== Object.prototype
    && prototype !== Array.prototype
    && prototype !== null
  ) {
    return REJECTED_VALUE;
  }
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      key === 'toJSON'
      || descriptor.get !== undefined
      || descriptor.set !== undefined
    ) {
      return REJECTED_VALUE;
    }
  }
  return descriptors;
}

function sanitizeBoundedValue(
  value: unknown,
  state: SummaryState,
  depth: number,
): unknown | typeof REJECTED_VALUE {
  if (typeof value === 'string') {
    const sanitized = sanitizeString(value);
    return sanitized.length <= MAX_SUMMARY_STRING_LENGTH
      ? sanitized
      : `${sanitized.slice(0, MAX_SUMMARY_STRING_LENGTH)}${SUMMARY_TRUNCATED}`;
  }
  if (
    value === null
    || (typeof value === 'number' && Number.isFinite(value))
    || typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object') return REJECTED_VALUE;
  if (depth >= MAX_SUMMARY_DEPTH) return SUMMARY_DEPTH_LIMIT;
  const descriptors = objectDescriptors(value);
  if (descriptors === REJECTED_VALUE) return REJECTED_VALUE;
  if (state.seen.has(value)) return SUMMARY_CIRCULAR;
  state.seen.add(value);

  if (Array.isArray(value)) {
    const result: unknown[] = [];
    const length = Math.min(value.length, MAX_SUMMARY_ARRAY_LENGTH);
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        result.push(null);
        continue;
      }
      const sanitized = sanitizeBoundedValue(
        descriptor.value,
        state,
        depth + 1,
      );
      if (sanitized === REJECTED_VALUE) return REJECTED_VALUE;
      result.push(sanitized);
    }
    return result;
  }

  const result: Record<string, unknown> = {};
  let objectKeyCount = 0;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor.enumerable || isSensitiveKey(key)) continue;
    if (
      objectKeyCount >= MAX_SUMMARY_OBJECT_KEYS
      || state.remainingKeys <= 0
    ) {
      break;
    }
    objectKeyCount += 1;
    state.remainingKeys -= 1;
    const sanitized = sanitizeBoundedValue(
      descriptor.value,
      state,
      depth + 1,
    );
    if (sanitized === REJECTED_VALUE) return REJECTED_VALUE;
    result[key] = sanitized;
  }
  return result;
}

function sanitizeValue(value: unknown): unknown {
  const sanitized = sanitizeBoundedValue(value, {
    remainingKeys: MAX_SUMMARY_TOTAL_KEYS,
    seen: new WeakSet(),
  }, 0);
  return sanitized === REJECTED_VALUE ? undefined : sanitized;
}

function sanitizeOperation(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeValue(value);
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? sanitized as Record<string, unknown>
    : {};
}

function projectRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (
    typeof value !== 'object'
    || value === null
    || Array.isArray(value)
  ) {
    return {};
  }
  const descriptors = objectDescriptors(value);
  if (descriptors === REJECTED_VALUE) return {};
  const result: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (isSensitiveKey(key)) continue;
    const descriptor = descriptors[key];
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) continue;
    const sanitized = sanitizeValue(descriptor.value);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

export function toPublicExecutionRun(
  run: ExecutionRun,
): PublicExecutionRun {
  return {
    id: run.id,
    projectId: run.projectId,
    workflowNodeId: run.workflowNodeId,
    agentId: run.agentId,
    executorId: run.executorId,
    baseCommit: run.baseCommit,
    managedBranch: run.managedBranch,
    status: run.status,
    reviewStatus: run.reviewStatus,
    cleanupStatus: run.cleanupStatus,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function toPublicExecutionEvent(
  event: ExecutionEvent,
): PublicExecutionEvent {
  return {
    id: event.id,
    executionRunId: event.executionRunId,
    sequence: event.sequence,
    type: event.type,
    payload: projectRecord(
      event.payload,
      EVENT_PAYLOAD_KEYS[event.type] ?? new Set(),
    ),
    truncated: event.truncated,
    createdAt: event.createdAt,
  };
}

export function toPublicApproval(
  approval: ApprovalRequest,
  run: ExecutionRun,
): PublicApproval {
  return {
    id: approval.id,
    executionRunId: approval.executionRunId,
    workflowNodeId: run.workflowNodeId,
    agentId: run.agentId,
    executorId: run.executorId,
    scope: { type: 'run', id: run.id },
    permission: approval.permission,
    operation: sanitizeOperation(approval.operation),
    enforcement: executionPermissionEnforcement(approval.permission),
    status: approval.status,
    ...(approval.decision === undefined
      ? {}
      : { decision: approval.decision }),
    expiresAt: approval.expiresAt,
    ...(approval.resolvedAt === undefined
      ? {}
      : { resolvedAt: approval.resolvedAt }),
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt,
  };
}

export function toPublicArtifact(
  artifact: Deliverable,
  preview?: ArtifactTextPreview,
): PublicArtifact {
  const metadata = sanitizeValue(artifact.metadata);
  return {
    id: artifact.id,
    type: artifact.type,
    fileName: basename(artifact.path),
    size: artifact.sizeBytes,
    sha: artifact.sha256,
    metadata: {
      ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? metadata as Record<string, unknown>
        : {}),
      ...(preview === undefined
        ? {}
        : {
            contentPreview: sanitizeString(preview.content),
            contentTruncated: preview.truncated,
            contentBytes: preview.totalBytes,
          }),
    },
  };
}
