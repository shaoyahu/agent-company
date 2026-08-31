import type Database from 'better-sqlite3';
import { getDB } from './db.js';
import { DEFAULT_WORKFLOW } from '../orchestrator/templates.js';
import type { WorkflowDefinition, WorkflowTaskTemplate } from '../types/company.js';
import { linearWorkflowToGraph, normalizeWorkflowGraph, validateWorkflowGraph } from '../workflows/graph.js';
import type { WorkflowGraph } from '../workflows/model.js';

type WorkflowInput = Pick<WorkflowDefinition, 'id' | 'name' | 'description'> & {
  graph: WorkflowGraph;
};

type LegacyFields = {
  stages: string[];
  templates: Record<string, WorkflowTaskTemplate[]>;
};

function parseLegacyJson(value: unknown, field: 'stages' | 'templates', workflowId: string): unknown {
  if (typeof value !== 'string') {
    throw new Error(`流程“${workflowId}”的旧 ${field} 数据损坏：必须是 JSON 字符串`);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`流程“${workflowId}”的旧 ${field} JSON 解析失败`);
  }
}

function parseLegacyFields(
  stagesValue: unknown,
  templatesValue: unknown,
  workflowId: string,
): LegacyFields {
  const stages = parseLegacyJson(stagesValue, 'stages', workflowId);
  if (!Array.isArray(stages)) {
    throw new Error(`流程“${workflowId}”的旧 stages 数据损坏：必须是数组`);
  }
  const templates = parseLegacyJson(templatesValue, 'templates', workflowId);
  if (
    typeof templates !== 'object' ||
    templates === null ||
    Array.isArray(templates)
  ) {
    throw new Error(`流程“${workflowId}”的旧 templates 数据损坏：必须是对象`);
  }
  return {
    stages: stages as string[],
    templates: templates as Record<string, WorkflowTaskTemplate[]>,
  };
}

function assertWorkflow(input: WorkflowInput): void {
  if (typeof input.id !== 'string' || !input.id.trim()) throw new Error('流程 id 必填');
  if (!/^[a-zA-Z0-9_-]+$/.test(input.id)) throw new Error('流程 id 只能包含字母、数字、下划线和短横线');
  if (input.id === DEFAULT_WORKFLOW.id) throw new Error('内置流程不能覆盖');
  if (typeof input.name !== 'string' || !input.name.trim()) throw new Error('流程名称必填');
  validateWorkflowGraph(input.graph);
}

function parseGraph(value: string, workflowId: string): WorkflowGraph {
  let graph: unknown;
  try {
    graph = JSON.parse(value);
  } catch {
    throw new Error(`流程“${workflowId}”的流程图 JSON 解析失败`);
  }
  return normalizeWorkflowGraph(graph);
}

export class WorkflowRepo {
  private db: Database.Database;

  constructor() {
    this.db = getDB();
    this.initializeDefaultWorkflow();
  }

  list(): WorkflowDefinition[] {
    const rows = this.db.prepare(`SELECT * FROM workflows ORDER BY updated_at DESC`).all() as any[];
    return rows.map((r) => this.fromRow(r));
  }

  get(id: string): WorkflowDefinition | null {
    const row = this.db.prepare(`SELECT * FROM workflows WHERE id = ?`).get(id) as any;
    return row ? this.fromRow(row) : null;
  }

  upsert(input: WorkflowInput): WorkflowDefinition {
    assertWorkflow(input);
    const existing = this.db.prepare(
      `SELECT created_at FROM workflows WHERE id = ?`,
    ).get(input.id) as { created_at: number } | undefined;
    const now = Date.now();
    const workflow: WorkflowDefinition = {
      ...input,
      builtIn: false,
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    };
    this.db.prepare(
      `INSERT INTO workflows (id, name, description, stages, templates, graph, built_in, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         stages = excluded.stages,
         templates = excluded.templates,
         graph = excluded.graph,
         built_in = 0,
         updated_at = excluded.updated_at`,
    ).run(
      workflow.id,
      workflow.name,
      workflow.description ?? null,
      '[]',
      '{}',
      JSON.stringify(workflow.graph),
      workflow.createdAt,
      workflow.updatedAt,
    );
    return workflow;
  }

  delete(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM workflows WHERE id = ?`).run(id);
    return result.changes > 0;
  }

  restoreDefaultWorkflow(): WorkflowDefinition {
    const workflow = DEFAULT_WORKFLOW;
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO workflows (id, name, description, stages, templates, graph, built_in, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         stages = excluded.stages,
         templates = excluded.templates,
         graph = excluded.graph,
         built_in = 1,
         updated_at = excluded.updated_at`,
    ).run(
      workflow.id,
      workflow.name,
      workflow.description ?? null,
      '[]',
      '{}',
      JSON.stringify(workflow.graph),
      now,
      now,
    );
    this.db.prepare(
      `INSERT INTO system_state (key, value) VALUES ('default_workflow_initialized', '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run();
    return this.get(workflow.id) ?? {
      ...workflow,
      builtIn: true,
      createdAt: now,
      updatedAt: now,
    };
  }

  private initializeDefaultWorkflow(): void {
    const state = this.db.prepare(
      `SELECT value FROM system_state WHERE key = 'default_workflow_initialized'`,
    ).get() as { value: string } | undefined;
    if (state?.value === '1') return;
    this.restoreDefaultWorkflow();
  }

  private fromRow(row: any): WorkflowDefinition {
    const workflowId = String(row.id);
    const usesLegacyFields = (
      row.graph === null ||
      (typeof row.graph === 'string' && row.graph.trim().length === 0)
    );
    if (!usesLegacyFields && typeof row.graph !== 'string') {
      throw new Error(`流程“${workflowId}”的 graph 字段损坏：必须是 JSON 字符串`);
    }

    let graph: WorkflowGraph;
    if (usesLegacyFields) {
      const fields = parseLegacyFields(row.stages, row.templates, workflowId);
      graph = linearWorkflowToGraph(fields.stages, fields.templates);
    } else {
      graph = parseGraph(row.graph, workflowId);
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? undefined,
      graph,
      builtIn: row.built_in === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
