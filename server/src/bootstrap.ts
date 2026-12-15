import { resolve, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { WebSocketServer } from 'ws';
import { LLMRegistry } from './llm/index.js';
import { Orchestrator } from './orchestrator/index.js';
import { createServer } from './api/server.js';
import { closeDB, getDB } from './store/db.js';
import { ProviderRepo } from './store/providers.js';
import { ConfigService } from './store/config-merge.js';
import { reloadCustomTools } from './agent/customTools.js';
import { resolveRuntimeDataDir } from './runtimePaths.js';
import { createExecutionRuntime } from './execution/runtime.js';
import { RepositoryNotGitError } from './execution/domainErrors.js';
import {
  parseConnectorId,
  type ExecutionPermission,
  type PermissionDecision,
} from './execution/model.js';

export type ServerStartOptions = {
  host?: string;
  port?: number;
  dataDir?: string;
  companyRoot?: string;
};

export type RunningServer = {
  host: string;
  port: number;
  origin: string;
  close(): Promise<void>;
};

let hasActiveServer = false;

type ExecutionRuntime = ReturnType<typeof createExecutionRuntime>;

const LEGACY_MUTABLE_PERMISSIONS = [
  'workspace.write',
  'command.general',
  'network.general',
] as const satisfies readonly ExecutionPermission[];

const LEGACY_ALWAYS_DENIED_PERMISSIONS = [
  'git.modifyCurrentBranch',
  'git.destructive',
  'git.historyRewrite',
  'git.remoteWrite',
  'git.remoteConfig',
  'git.merge',
] as const satisfies readonly ExecutionPermission[];

function legacyDecision(
  autoApprove: unknown,
  permission: (typeof LEGACY_MUTABLE_PERMISSIONS)[number],
): PermissionDecision {
  if (autoApprove === 'prompt') return 'ask';
  if (autoApprove === 'always') {
    return permission === 'network.general' ? 'deny' : 'allow';
  }
  return 'deny';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeProjectMetadata(
  projectId: string,
  metadata: Record<string, unknown>,
): void {
  getDB().prepare(
    `UPDATE projects SET metadata = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(metadata), Date.now(), projectId);
}

export async function migrateLegacyExecutionSettings(
  runtime: ExecutionRuntime,
): Promise<void> {
  const publishPermissions = runtime.repositoryExecutionDependencies.customTools
    .list()
    .filter((tool) => tool.type === 'http')
    .flatMap((tool) => {
      try {
        return [
          `connector.publish:${parseConnectorId(tool.id)}`,
        ] as ExecutionPermission[];
      } catch {
        return [];
      }
    });

  for (const project of runtime.projects.list()) {
    const projectDir = project.metadata.projectDir;
    let binding = runtime.bindings.getByProject(project.id);
    let legacyDirectoryIsNotGit = false;
    let blockedReason: string | undefined;
    if (
      !binding
      && typeof projectDir === 'string'
      && projectDir.trim() !== ''
    ) {
      try {
        await runtime.repositoryManager.bindProject(project.id, projectDir);
        binding = runtime.bindings.getByProject(project.id);
      } catch (error) {
        if (error instanceof RepositoryNotGitError) {
          legacyDirectoryIsNotGit = true;
        } else {
          blockedReason = `Git 仓库迁移失败：${errorMessage(error).slice(0, 2_000)}`;
        }
      }
    }

    if (!binding) {
      if (
        blockedReason
        && project.metadata.executionMigrationBlockedReason !== blockedReason
      ) {
        writeProjectMetadata(project.id, {
          ...project.metadata,
          executionMigrationBlockedReason: blockedReason,
        });
      } else if (
        legacyDirectoryIsNotGit
        && Object.hasOwn(
          project.metadata,
          'executionMigrationBlockedReason',
        )
      ) {
        const metadata = { ...project.metadata };
        delete metadata.executionMigrationBlockedReason;
        writeProjectMetadata(project.id, metadata);
      }
      continue;
    }

    if (project.metadata.autoApprove !== undefined) {
      const existing = new Set(
        runtime.permissionPolicies
          .listByProject(project.id)
          .map((policy) => policy.permission),
      );
      const missingMutable = LEGACY_MUTABLE_PERMISSIONS
        .filter((permission) => !existing.has(permission))
        .map((permission) => ({
          permission,
          decision: legacyDecision(project.metadata.autoApprove, permission),
        }));
      const forcedDenials = [
        ...LEGACY_ALWAYS_DENIED_PERMISSIONS,
        ...publishPermissions,
      ]
        .filter((permission) => !existing.has(permission))
        .map((permission) => ({
          permission,
          decision: 'deny' as const,
        }));
      runtime.permissionPolicies.upsertMany(
        'project',
        project.id,
        [...missingMutable, ...forcedDenials],
      );
    }

    if (
      Object.hasOwn(project.metadata, 'projectDir')
      || Object.hasOwn(project.metadata, 'autoApprove')
      || Object.hasOwn(
        project.metadata,
        'executionMigrationBlockedReason',
      )
    ) {
      const metadata = { ...project.metadata };
      delete metadata.projectDir;
      delete metadata.autoApprove;
      delete metadata.executionMigrationBlockedReason;
      writeProjectMetadata(project.id, metadata);
    }
  }
}

export function formatServerOrigin(host: string, port: number): string {
  const originHost = host.includes(':') && !host.startsWith('[')
    ? `[${host}]`
    : host;
  return `http://${originHost}:${port}`;
}

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    client.terminate();
  }
  await new Promise<void>((resolveClose, rejectClose) => {
    wss.close((error) => error ? rejectClose(error) : resolveClose());
  });
}

export async function startAgentCompanyServer(
  options: ServerStartOptions = {},
): Promise<RunningServer> {
  if (hasActiveServer) {
    throw new Error('已有活动的 Agent Company Server，关闭后才能再次启动');
  }
  hasActiveServer = true;

  let app: FastifyInstance | undefined;
  let wss: WebSocketServer | undefined;
  try {
    const host = options.host ?? '127.0.0.1';
    const requestedPort = options.port ?? 0;
    const companyRoot = resolve(options.companyRoot ?? process.cwd());
    const dataDir = resolve(options.dataDir ?? resolveRuntimeDataDir());
    const dbPath = join(dataDir, 'company.db');

    closeDB();
    getDB(dbPath);

    const providerRepo = new ProviderRepo();
    const configService = new ConfigService();
    const dbProviders = providerRepo.list();
    const mergedConfig = configService.merged();

    const llmRegistry = new LLMRegistry();
    llmRegistry.init([], dbProviders);

    reloadCustomTools();

    const executionRuntime = createExecutionRuntime({
      dataDir,
      companyRoot,
    });
    await migrateLegacyExecutionSettings(executionRuntime);
    // ApprovalBroker 构造时先关闭遗留授权，再统一恢复其余中断运行。
    await executionRuntime.executionService.recoverInterruptedRuns();
    const orchestrator = new Orchestrator(
      llmRegistry,
      mergedConfig,
      companyRoot,
      {
        onLog: (level, message) => {
          if (level === 'error' || level === 'warn') {
            console.log(`[${level}] ${message}`);
          }
        },
      },
      undefined,
      executionRuntime.authorizerFactory,
      executionRuntime.agentRuntimeDependencies,
    );

    const created = await createServer({
      orchestrator,
      llmRegistry,
      companyRoot,
      bossName: '球球',
      providerRepo,
      configService,
      repositoryExecution:
        executionRuntime.repositoryExecutionDependencies,
    }, {
      host,
      port: requestedPort,
    });
    app = created.app;
    wss = created.wss;

    const port = created.port;
    let closePromise: Promise<void> | undefined;
    return {
      host,
      port,
      origin: formatServerOrigin(host, port),
      close(): Promise<void> {
        closePromise ??= (async () => {
          try {
            try {
              await closeWebSocketServer(wss!);
            } finally {
              try {
                await app!.close();
              } finally {
                closeDB();
              }
            }
          } finally {
            hasActiveServer = false;
          }
        })();
        return closePromise;
      },
    };
  } catch (error) {
    try {
      if (wss) {
        await closeWebSocketServer(wss).catch(() => undefined);
      }
      if (app) {
        await app.close().catch(() => undefined);
      }
      closeDB();
    } finally {
      hasActiveServer = false;
    }
    throw error;
  }
}
