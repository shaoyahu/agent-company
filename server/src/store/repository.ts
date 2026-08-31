import type Database from 'better-sqlite3';
import {
  DomainNotFoundError,
  DomainSecurityError,
} from '../domainErrors.js';
import { getDB } from './db.js';
import type {
  Project,
  Task,
  Deliverable,
  ChatMessage,
  ProjectStatus,
  TaskStatus,
} from '../types/company.js';
import { parseArtifactType } from '../execution/model.js';

function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== 'string') throw new Error(`${label} 数据损坏：必须是 JSON 字符串`);
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} JSON 解析失败`);
  }
}

function parseObject(value: unknown, label: string): Record<string, unknown> {
  const parsed = parseJson(value, label);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是对象`);
  }
  return parsed as Record<string, unknown>;
}

function parseStringArray(value: unknown, label: string): string[] {
  const parsed = parseJson(value, label);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} 必须是字符串数组`);
  }
  return parsed;
}

/**
 * Project repository
 */
export class ProjectRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(p: Omit<Project, 'createdAt' | 'updatedAt'>): Project {
    const now = Date.now();
    const project: Project = { ...p, createdAt: now, updatedAt: now };
    this.db
      .prepare(
        `INSERT INTO projects (id, title, description, boss, status, phase, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.title,
        project.description ?? null,
        project.boss,
        project.status,
        project.phase,
        JSON.stringify(project.metadata),
        project.createdAt,
        project.updatedAt,
      );
    return project;
  }

  get(id: string): Project | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as any;
    return row ? this.fromRow(row) : null;
  }

  list(): Project[] {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY created_at DESC`).all() as any[];
    return rows.map((r) => this.fromRow(r));
  }

  updateStatus(id: string, status: ProjectStatus, phase: string): void {
    this.db
      .prepare(
        `UPDATE projects SET status = ?, phase = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, phase, Date.now(), id);
  }

  updateMetadata(id: string, metadata: Record<string, unknown>): Project {
    const updatedAt = Date.now();
    const result = getDB()
      .prepare('UPDATE projects SET metadata = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(metadata), updatedAt, id);
    if (result.changes === 0) throw new Error(`项目“${id}”不存在`);
    return this.get(id)!;
  }

  delete(id: string): boolean {
    const remove = this.db.transaction((projectId: string) => {
      this.db.prepare(`DELETE FROM messages WHERE project_id = ?`).run(projectId);
      return this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
    });
    const result = remove(id);
    return result.changes > 0;
  }

  private fromRow(row: any): Project {
    return {
      id: row.id,
      title: row.title,
      description: row.description ?? undefined,
      boss: row.boss,
      status: row.status,
      phase: row.phase,
      metadata: parseObject(row.metadata || '{}', '项目 metadata'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

/**
 * Task repository
 */
const MAX_WORKFLOW_NODE_ID_LENGTH = 200;

export class TaskRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(t: Omit<Task, 'createdAt'>): Task {
    if (
      t.workflowNodeId !== undefined
      && (
        typeof t.workflowNodeId !== 'string'
        || t.workflowNodeId.trim().length === 0
        || [...t.workflowNodeId].length > MAX_WORKFLOW_NODE_ID_LENGTH
      )
    ) {
      throw new Error(
        `工作流节点 ID 必须是 1-${MAX_WORKFLOW_NODE_ID_LENGTH} 个字符的非空字符串`,
      );
    }
    if (
      !Number.isSafeInteger(t.workflowIteration)
      || t.workflowIteration < 0
    ) {
      throw new Error('工作流轮次必须是非负安全整数');
    }
    const now = Date.now();
    const task: Task = { ...t, createdAt: now };
    this.db
      .prepare(
        `INSERT INTO tasks (
         id, project_id, phase, workflow_node_id, workflow_iteration,
         department, assignee, title, prompt, status,
         input_files, output_files, output_summary, depends_on, attempts, max_attempts,
         input_tokens, output_tokens, duration_ms, error, created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.projectId,
        task.phase,
        task.workflowNodeId ?? null,
        task.workflowIteration,
        task.department,
        task.assignee,
        task.title,
        task.prompt,
        task.status,
        JSON.stringify(task.inputFiles),
        JSON.stringify(task.outputFiles),
        task.outputSummary ?? null,
        JSON.stringify(task.dependsOn),
        task.attempts,
        task.maxAttempts,
        task.cost.inputTokens,
        task.cost.outputTokens,
        task.cost.durationMs,
        task.error ?? null,
        task.createdAt,
        task.startedAt ?? null,
        task.finishedAt ?? null,
      );
    return task;
  }

  get(id: string): Task | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as any;
    return row ? this.fromRow(row) : null;
  }

  listByProject(projectId: string): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as any[];
    return rows.map((r) => this.fromRow(r));
  }

  listByStatus(status: TaskStatus): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC`)
      .all(status) as any[];
    return rows.map((r) => this.fromRow(r));
  }

  updateStatus(id: string, status: TaskStatus): void {
    const now = Date.now();
    const setStartedAt = status === 'running';
    const setFinishedAt = status === 'done' || status === 'failed';
    if (setStartedAt && setFinishedAt) {
      this.db
        .prepare(`UPDATE tasks SET status = ?, started_at = COALESCE(started_at, ?), finished_at = ? WHERE id = ?`)
        .run(status, now, now, id);
    } else if (setStartedAt) {
      this.db
        .prepare(`UPDATE tasks SET status = ?, started_at = COALESCE(started_at, ?) WHERE id = ?`)
        .run(status, now, id);
    } else if (setFinishedAt) {
      this.db
        .prepare(`UPDATE tasks SET status = ?, finished_at = ? WHERE id = ?`)
        .run(status, now, id);
    } else {
      this.db.prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(status, id);
    }
  }

  claim(
    id: string,
    expectedStatus: 'pending',
    expectedAttempts: number,
  ): boolean {
    if (expectedStatus !== 'pending') {
      throw new Error('任务只有 pending 状态可被领取');
    }
    if (!Number.isSafeInteger(expectedAttempts) || expectedAttempts < 0) {
      throw new Error('任务 expected attempts 必须是非负安全整数');
    }
    return this.db.prepare(
      `UPDATE tasks
       SET status = 'running',
           started_at = COALESCE(started_at, ?)
       WHERE id = ?
         AND status = ?
         AND attempts = ?`,
    ).run(Date.now(), id, expectedStatus, expectedAttempts).changes === 1;
  }

  recordResult(
    id: string,
    result: {
      outputFiles?: string[];
      outputSummary?: string;
      inputTokens: number;
      outputTokens: number;
      durationMs: number;
      error?: string;
    },
    expectedAttempts?: number,
  ): boolean {
    const failed = result.error ? 1 : 0;
    return this.db
      .prepare(
        `UPDATE tasks SET
          output_files = ?,
          output_summary = ?,
          input_tokens = ?,
          output_tokens = ?,
          duration_ms = ?,
          error = ?,
          attempts = attempts + CASE
            WHEN ? = 1 AND status = 'running' THEN 1
            ELSE 0
          END,
          status = ?
         WHERE id = ?
           AND (? IS NULL OR (status = 'running' AND attempts = ?))`,
      )
      .run(
        JSON.stringify(result.outputFiles ?? []),
        result.outputSummary ?? null,
        result.inputTokens,
        result.outputTokens,
        result.durationMs,
        result.error ?? null,
        failed,
        result.error ? 'failed' : 'done',
        id,
        expectedAttempts ?? null,
        expectedAttempts ?? null,
      ).changes === 1;
  }

  incrementAttempts(id: string, expectedAttempts: number): boolean {
    if (!Number.isSafeInteger(expectedAttempts) || expectedAttempts < 0) {
      throw new Error('任务 expected attempts 必须是非负安全整数');
    }
    return this.db.prepare(
      `UPDATE tasks
       SET attempts = attempts + 1
       WHERE id = ? AND attempts = ?`,
    ).run(id, expectedAttempts).changes === 1;
  }

  private fromRow(row: any): Task {
    return {
      id: row.id,
      projectId: row.project_id,
      phase: row.phase,
      workflowNodeId: row.workflow_node_id ?? undefined,
      workflowIteration:
        Number.isSafeInteger(row.workflow_iteration) && row.workflow_iteration >= 0
          ? row.workflow_iteration
          : 0,
      department: row.department,
      assignee: row.assignee,
      title: row.title,
      prompt: row.prompt,
      status: row.status,
      inputFiles: parseStringArray(row.input_files || '[]', '任务 inputFiles'),
      outputFiles: parseStringArray(row.output_files || '[]', '任务 outputFiles'),
      outputSummary: row.output_summary ?? undefined,
      dependsOn: parseStringArray(row.depends_on || '[]', '任务 dependsOn'),
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      cost: {
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        durationMs: row.duration_ms,
      },
      error: row.error ?? undefined,
      createdAt: row.created_at,
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
    };
  }
}

/**
 * Deliverable repository
 */
export class DeliverableRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(d: Omit<Deliverable, 'createdAt'>): Deliverable {
    const now = Date.now();
    const del: Deliverable = {
      ...d,
      type: parseArtifactType(d.type),
      createdAt: now,
    };
    if (del.executionRunId !== undefined) {
      const run = this.db.prepare(
        `SELECT project_id FROM execution_runs WHERE id = ?`,
      ).get(del.executionRunId) as { project_id: string } | undefined;
      if (!run) {
        throw new DomainNotFoundError('执行运行不存在');
      }
      if (run.project_id !== del.projectId) {
        throw new DomainSecurityError('执行运行与交付物必须属于同一项目');
      }
    }
    this.db
      .prepare(
        `INSERT INTO deliverables (
          id, project_id, task_id, execution_run_id, workflow_node_output_id,
          type, path, mime_type, size_bytes, sha256, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        del.id,
        del.projectId,
        del.taskId ?? null,
        del.executionRunId ?? null,
        del.workflowNodeOutputId ?? null,
        del.type,
        del.path,
        del.mimeType ?? null,
        del.sizeBytes ?? null,
        del.sha256 ?? null,
        JSON.stringify(del.metadata),
        del.createdAt,
      );
    return del;
  }

  listByProject(projectId: string): Deliverable[] {
    const rows = this.db
      .prepare(`SELECT * FROM deliverables WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as any[];
    return rows.map((row) => this.fromRow(row));
  }

  listByExecutionRun(executionRunId: string): Deliverable[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM deliverables
         WHERE execution_run_id = ?
         ORDER BY created_at ASC`,
      )
      .all(executionRunId) as any[];
    return rows.map((row) => this.fromRow(row));
  }

  listByExecutionRunAndProject(
    projectId: string,
    executionRunId: string,
  ): Deliverable[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM deliverables
         WHERE project_id = ? AND execution_run_id = ?
         ORDER BY created_at ASC`,
      )
      .all(projectId, executionRunId) as any[];
    return rows.map((row) => this.fromRow(row));
  }

  private fromRow(row: any): Deliverable {
    return {
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id ?? undefined,
      executionRunId: row.execution_run_id ?? undefined,
      workflowNodeOutputId: row.workflow_node_output_id ?? undefined,
      type: parseArtifactType(row.type),
      path: row.path,
      mimeType: row.mime_type ?? undefined,
      sizeBytes: row.size_bytes ?? undefined,
      sha256: row.sha256 ?? undefined,
      metadata: parseObject(row.metadata || '{}', '交付物 metadata'),
      createdAt: row.created_at,
    };
  }
}

/**
 * Chat message repository
 */
export class MessageRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  create(m: Omit<ChatMessage, 'createdAt'>): ChatMessage {
    const now = Date.now();
    const msg: ChatMessage = { ...m, createdAt: now };
    this.db
      .prepare(
        `INSERT INTO messages (id, project_id, task_id, channel, from_id, from_name, from_role, content, type, tool_name, tool_input, mentions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.projectId ?? null,
        msg.taskId ?? null,
        msg.channel,
        msg.fromId,
        msg.fromName,
        msg.fromRole ?? null,
        msg.content,
        msg.type,
        msg.toolName ?? null,
        msg.toolInput ? JSON.stringify(msg.toolInput) : null,
        JSON.stringify(msg.mentions),
        msg.createdAt,
      );
    return msg;
  }

  listByProject(projectId: string, limit: number = 200): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE project_id = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(projectId, limit) as any[];
    return rows.map((row) => this.fromRow(row));
  }

  listByChannel(projectId: string, channel: string, limit: number = 200): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE project_id = ? AND channel = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(projectId, channel, limit) as any[];
    return rows.map((row) => this.fromRow(row));
  }

  latestByProjectAndSender(
    projectId: string,
    fromId: string,
  ): ChatMessage | undefined {
    const row = this.db.prepare(
      `SELECT * FROM messages
       WHERE project_id = ? AND from_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(projectId, fromId) as any;
    return row ? this.fromRow(row) : undefined;
  }

  private fromRow(row: any): ChatMessage {
    return {
      id: row.id,
      projectId: row.project_id ?? undefined,
      taskId: row.task_id ?? undefined,
      channel: row.channel,
      fromId: row.from_id,
      fromName: row.from_name,
      fromRole: row.from_role ?? undefined,
      content: row.content,
      type: row.type,
      toolName: row.tool_name ?? undefined,
      toolInput: row.tool_input
        ? parseObject(row.tool_input, '消息 toolInput')
        : undefined,
      mentions: parseStringArray(row.mentions || '[]', '消息 mentions'),
      createdAt: row.created_at,
    };
  }
}

/**
 * Agent status (in-memory backed by db for crash recovery)
 */
export class AgentStatusRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
  }

  setStatus(agentId: string, status: 'idle' | 'busy' | 'offline', currentTaskId?: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_status (agent_id, status, current_task_id, last_active_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           status = excluded.status,
           current_task_id = excluded.current_task_id,
           last_active_at = excluded.last_active_at`,
      )
      .run(agentId, status, currentTaskId ?? null, Date.now());
  }

  getAll(): Array<{
    agentId: string;
    status: 'idle' | 'busy' | 'offline';
    currentTaskId?: string;
    lastActiveAt: number;
  }> {
    const rows = this.db.prepare(`SELECT * FROM agent_status`).all() as any[];
    return rows.map((r) => ({
      agentId: r.agent_id,
      status: r.status,
      currentTaskId: r.current_task_id ?? undefined,
      lastActiveAt: r.last_active_at,
    }));
  }
}
