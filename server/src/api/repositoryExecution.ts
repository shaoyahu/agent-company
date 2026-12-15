import { isAbsolute } from 'node:path';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import {
  ExecutionConflictError,
  ExecutionInternalError,
  ExecutionNotFoundError,
  ExecutionSecurityError,
  ExecutionValidationError,
  RepositoryNotBoundError,
} from '../execution/domainErrors.js';
import {
  MAX_ARTIFACT_PREVIEW_BYTES,
  type ArtifactStore,
} from '../execution/artifactStore.js';
import type { ApprovalBroker } from '../execution/approvalBroker.js';
import type {
  ExecutionReviewDecision,
  ExecutionService,
} from '../execution/executionService.js';
import {
  toPublicApproval,
  toPublicArtifact,
  toPublicExecutionEvent,
  toPublicExecutionRun,
} from '../execution/executionDtos.js';
import type { ExecutionRealtime } from '../execution/realtime.js';
import {
  EXECUTION_PERMISSIONS,
  executionPermissionEnforcement,
  executionPermissionSupportsAsk,
  parseConnectorId,
  parseExecutionPermission,
  parsePermissionDecision,
  type EnforcementLevel,
  type ExecutionPermission,
  type PermissionDecision,
} from '../execution/model.js';
import {
  defaultPermissionDecision,
  effectivePermissionDecision,
} from '../execution/permissionPolicy.js';
import type {
  RepositoryInspection,
  RepositoryManager,
} from '../execution/repositoryManager.js';
import type {
  ApprovalRequestRepo,
  ExecutionEventRepo,
  ExecutionRun,
  ExecutionRunRepo,
  PermissionPolicyRepo,
  RepositoryBinding,
  RepositoryBindingRepo,
} from '../store/execution.js';
import type { ProjectRepo } from '../store/repository.js';

const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const REVIEW_DECISIONS = new Set<ExecutionReviewDecision>(['accept', 'rework']);
const APPROVAL_DECISIONS = new Set<PermissionDecision>(['allow', 'deny']);

export interface RepositoryExecutionRouteDeps {
  projects: Pick<ProjectRepo, 'get'>;
  bindings: Pick<
    RepositoryBindingRepo,
    'getByProject' | 'deleteIfUnused'
  >;
  repositoryManager: Pick<
    RepositoryManager,
    'bindProject' | 'inspectRepository'
  >;
  runs: Pick<
    ExecutionRunRepo,
    'get' | 'listByProject' | 'countByBinding'
  >;
  customTools: {
    list(): ReadonlyArray<{
      id: string;
      name: string;
      type: string;
      enabled: boolean;
    }>;
  };
  permissionPolicies: Pick<
    PermissionPolicyRepo,
    'listByProject' | 'upsertMany'
  >;
  approvals: Pick<ApprovalRequestRepo, 'get' | 'listPendingByRun'>;
  events: Pick<ExecutionEventRepo, 'list'>;
  artifacts: Pick<
    ArtifactStore,
    'listByExecutionRunAndProject' | 'readTextPreview'
  >;
  executionService: Pick<ExecutionService, 'cancel' | 'discard' | 'review'>;
  approvalBroker: Pick<ApprovalBroker, 'resolve'>;
  realtime?: Pick<ExecutionRealtime, 'subscribe'>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
) {
  if (error instanceof RepositoryNotBoundError) {
    return reply.code(409).send({
      error: error.message,
      code: error.code,
    });
  }
  if (error instanceof ExecutionValidationError) {
    return reply.code(400).send({ error: error.message });
  }
  if (error instanceof ExecutionNotFoundError) {
    return reply.code(404).send({ error: error.message });
  }
  if (
    error instanceof ExecutionConflictError
    || error instanceof ExecutionSecurityError
  ) {
    return reply.code(409).send({ error: error.message });
  }
  request.log.error({ err: error }, 'repository execution request error');
  if (error instanceof ExecutionInternalError || error instanceof Error) {
    return reply.code(500).send({ error: '服务内部错误' });
  }
  return reply.code(500).send({ error: '服务内部错误' });
}

function assertManagedId(label: string, value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new ExecutionValidationError(`${label} 不合法`);
  }
  return value;
}

function assertObject(
  value: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ExecutionValidationError('请求体必须是对象');
  }
  const keys = Object.keys(value);
  if (keys.some((key) => !allowedKeys.includes(key))) {
    throw new ExecutionValidationError('请求体包含未知字段');
  }
  return value as Record<string, unknown>;
}

function assertEmptyBody(value: unknown): void {
  if (value === undefined) return;
  const body = assertObject(value, []);
  if (Object.keys(body).length !== 0) {
    throw new ExecutionValidationError('请求体必须为空对象');
  }
}

function assertProject(
  deps: RepositoryExecutionRouteDeps,
  value: unknown,
): string {
  const projectId = assertManagedId('项目 ID', value);
  if (!deps.projects.get(projectId)) {
    throw new ExecutionNotFoundError('项目不存在');
  }
  return projectId;
}

function assertRun(
  deps: RepositoryExecutionRouteDeps,
  value: unknown,
): ExecutionRun {
  const runId = assertManagedId('运行 ID', value);
  const run = deps.runs.get(runId);
  if (!run) throw new ExecutionNotFoundError('运行不存在');
  return run;
}

function parsePageInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  if (
    typeof value !== 'string'
    || !/^(0|[1-9]\d*)$/.test(value)
  ) {
    throw new ExecutionValidationError(`${label} 必须是整数`);
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < minimum
    || parsed > maximum
  ) {
    throw new ExecutionValidationError(
      `${label} 必须是 ${minimum} 到 ${maximum} 之间的整数`,
    );
  }
  return parsed;
}

function repositoryDto(
  binding: RepositoryBinding,
  inspection: RepositoryInspection,
  executionCount: number,
) {
  return {
    id: binding.id,
    projectId: binding.projectId,
    repositoryRoot: inspection.root,
    repositoryIdentity: binding.repositoryIdentity,
    branch: inspection.branch,
    head: inspection.head,
    dirty: inspection.dirty,
    lockedByExecutions: executionCount > 0,
    executionCount,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

function canPreviewArtifact(
  artifact: Parameters<typeof toPublicArtifact>[0],
): boolean {
  return artifact.type !== 'video'
    && artifact.type !== 'audio'
    && artifact.type !== 'image';
}

function projectPermissionSettings(
  deps: RepositoryExecutionRouteDeps,
  projectId: string,
): {
  enabled: boolean;
  permissions: Record<ExecutionPermission, PermissionDecision>;
  availablePermissions: ExecutionPermission[];
  capabilities: Record<ExecutionPermission, {
    enforcement: EnforcementLevel;
    supportsAsk: boolean;
  }>;
  unavailableConnectors: Array<{ id: string; name: string }>;
} {
  const records = deps.permissionPolicies.listByProject(projectId);
  const permissionSet = new Set<ExecutionPermission>(EXECUTION_PERMISSIONS);
  const unavailableConnectors: Array<{ id: string; name: string }> = [];
  for (const tool of deps.customTools.list()) {
    if (tool.enabled && tool.type === 'http') {
      try {
        const connectorId = parseConnectorId(tool.id);
        permissionSet.add(parseExecutionPermission(
          `connector.invoke:${connectorId}`,
        ));
      } catch {
        unavailableConnectors.push({
          id: typeof tool.id === 'string' ? tool.id : String(tool.id),
          name: typeof tool.name === 'string' ? tool.name : String(tool.name),
        });
      }
    }
  }
  for (const record of records) {
    try {
      permissionSet.add(parseExecutionPermission(record.permission));
    } catch {
      // 旧数据库中的非法权限不进入当前有效策略。
    }
  }
  const availablePermissions = [...permissionSet].sort();
  const permissions = Object.create(null) as Record<
    ExecutionPermission,
    PermissionDecision
  >;
  const capabilities = Object.create(null) as Record<
    ExecutionPermission,
    {
      enforcement: EnforcementLevel;
      supportsAsk: boolean;
    }
  >;
  for (const permission of availablePermissions) {
    permissions[permission] = defaultPermissionDecision(permission);
    capabilities[permission] = {
        enforcement: executionPermissionEnforcement(permission),
      supportsAsk: executionPermissionSupportsAsk(permission),
    };
  }
  for (const record of records) {
    try {
      const permission = parseExecutionPermission(record.permission);
      permissions[permission] = effectivePermissionDecision(
        permission,
        parsePermissionDecision(record.decision),
      );
    } catch {
      // 旧数据库中的非法权限或策略不进入当前有效策略。
    }
  }
  unavailableConnectors.sort((left, right) => (
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  ));
  return {
    enabled: deps.bindings.getByProject(projectId) !== null,
    permissions,
    availablePermissions,
    capabilities,
    unavailableConnectors,
  };
}

export function registerRepositoryExecutionRoutes(
  app: FastifyInstance,
  deps: RepositoryExecutionRouteDeps,
): void {
  app.get('/api/projects/:id/repository', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      const binding = deps.bindings.getByProject(projectId);
      return {
        repository: binding
          ? repositoryDto(
              binding,
              await deps.repositoryManager.inspectRepository(
                binding.repositoryRoot,
              ),
              deps.runs.countByBinding(binding.id),
            )
          : null,
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.put('/api/projects/:id/repository', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      const body = assertObject(request.body, ['path']);
      if (
        typeof body.path !== 'string'
        || body.path.trim() === ''
        || !isAbsolute(body.path)
      ) {
        throw new ExecutionValidationError('仓库路径必须是非空绝对路径');
      }
      const binding = await deps.repositoryManager.bindProject(
        projectId,
        body.path,
      );
      const inspection = await deps.repositoryManager.inspectRepository(
        binding.repositoryRoot,
      );
      return {
        repository: repositoryDto(
          binding,
          inspection,
          deps.runs.countByBinding(binding.id),
        ),
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.delete('/api/projects/:id/repository', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      const binding = deps.bindings.getByProject(projectId);
      if (!binding) {
        throw new ExecutionNotFoundError('项目未绑定 Git 仓库');
      }
      if (!deps.bindings.deleteIfUnused(binding.id, projectId)) {
        throw new ExecutionConflictError('仓库绑定已有运行，不能删除');
      }
      return { ok: true };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get('/api/projects/:id/execution-permissions', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      return projectPermissionSettings(deps, projectId);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.put('/api/projects/:id/execution-permissions', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      if (!deps.bindings.getByProject(projectId)) {
        throw new RepositoryNotBoundError();
      }
      const body = assertObject(request.body, ['permissions']);
      const permissionInput = body.permissions;
      if (
        typeof permissionInput !== 'object'
        || permissionInput === null
        || Array.isArray(permissionInput)
      ) {
        throw new ExecutionValidationError('permissions 必须是对象');
      }
      let updates: Array<{
        permission: ExecutionPermission;
        decision: PermissionDecision;
      }>;
      try {
        updates = Object.entries(permissionInput).map(
          ([rawPermission, rawDecision]) => {
            const permission = parseExecutionPermission(rawPermission);
            return {
              permission,
              decision: effectivePermissionDecision(
                permission,
                parsePermissionDecision(rawDecision),
              ),
            };
          },
        );
      } catch (error) {
        throw new ExecutionValidationError(errorMessage(error), {
          cause: error,
        });
      }
      deps.permissionPolicies.upsertMany('project', projectId, updates);
      return projectPermissionSettings(deps, projectId);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get('/api/projects/:id/executions', async (request, reply) => {
    try {
      const { id } = request.params as { id?: unknown };
      const projectId = assertProject(deps, id);
      return {
        executions: deps.runs.listByProject(projectId).map(toPublicExecutionRun),
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get('/api/executions/:runId', async (request, reply) => {
    try {
      const { runId } = request.params as { runId?: unknown };
      const run = assertRun(deps, runId);
        const artifacts = await Promise.all(
          deps.artifacts
            .listByExecutionRunAndProject(run.projectId, run.id)
            .map(async artifact => toPublicArtifact(
              artifact,
              canPreviewArtifact(artifact)
                ? await deps.artifacts.readTextPreview(
                    artifact,
                    MAX_ARTIFACT_PREVIEW_BYTES,
                  )
                : undefined,
            )),
        );
        return {
        execution: toPublicExecutionRun(run),
          approvals: deps.approvals
            .listPendingByRun(run.id)
            .map(approval => toPublicApproval(approval, run)),
          artifacts,
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get('/api/executions/:runId/events', async (request, reply) => {
    try {
      const { runId } = request.params as { runId?: unknown };
      const run = assertRun(deps, runId);
      const query = request.query as Record<string, unknown>;
      if (Object.keys(query).some(
        (key) => key !== 'afterSequence' && key !== 'limit',
      )) {
        throw new ExecutionValidationError('查询参数包含未知字段');
      }
      const afterSequence = parsePageInteger(
        query.afterSequence,
        'afterSequence',
        0,
        Number.MAX_SAFE_INTEGER,
        0,
      );
      const limit = parsePageInteger(query.limit, 'limit', 1, 200, 100);
      return {
        events: deps.events
          .list(run.id, afterSequence, limit)
          .map(toPublicExecutionEvent),
        afterSequence,
        limit,
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post('/api/executions/:runId/cancel', async (request, reply) => {
    try {
      const { runId } = request.params as { runId?: unknown };
      const run = assertRun(deps, runId);
      assertEmptyBody(request.body);
      return {
        execution: toPublicExecutionRun(
          await deps.executionService.cancel(run.id),
        ),
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post('/api/executions/:runId/discard', async (request, reply) => {
    try {
      const { runId } = request.params as { runId?: unknown };
      const run = assertRun(deps, runId);
      assertEmptyBody(request.body);
      return {
        execution: toPublicExecutionRun(
          await deps.executionService.discard(run.id),
        ),
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post('/api/executions/:runId/review', async (request, reply) => {
    try {
      const { runId } = request.params as { runId?: unknown };
      const run = assertRun(deps, runId);
      const body = assertObject(request.body, ['decision']);
      if (
        typeof body.decision !== 'string'
        || !REVIEW_DECISIONS.has(body.decision as ExecutionReviewDecision)
      ) {
        throw new ExecutionValidationError(
          '审查决定只能是 accept 或 rework',
        );
      }
      const decision = body.decision as ExecutionReviewDecision;
      return {
        execution: toPublicExecutionRun(
          await deps.executionService.review(run.id, decision),
        ),
      };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post(
    '/api/executions/:runId/approvals/:approvalId/resolve',
    async (request, reply) => {
      try {
        const { runId, approvalId } = request.params as {
          runId?: unknown;
          approvalId?: unknown;
        };
        const run = assertRun(deps, runId);
        const safeApprovalId = assertManagedId('授权请求 ID', approvalId);
        const body = assertObject(request.body, ['decision']);
        if (
          typeof body.decision !== 'string'
          || !APPROVAL_DECISIONS.has(body.decision as PermissionDecision)
        ) {
          throw new ExecutionValidationError(
            '授权决定只能是 allow 或 deny',
          );
        }
        const approval = deps.approvals.get(safeApprovalId);
        if (!approval) {
          throw new ExecutionNotFoundError('授权请求不存在');
        }
        if (approval.executionRunId !== run.id) {
          throw new ExecutionConflictError('授权请求不属于当前运行');
        }
        if (approval.status !== 'pending') {
          throw new ExecutionConflictError('授权请求已解决或失效');
        }
        const decision = body.decision as PermissionDecision;
        deps.approvalBroker.resolve(approval.id, {
          runId: run.id,
          decision,
        });
        const resolved = deps.approvals.get(approval.id);
        if (!resolved) {
          throw new ExecutionConflictError('授权请求解决后不存在');
        }
          return { approval: toPublicApproval(resolved, run) };
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
