import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDB, closeDB } from '../../src/store/db.js';
import { exportBackup, importBackup, resetData } from '../../src/api/dataBackup.js';
import { WorkflowRepo } from '../../src/store/workflows.js';
import { readZip, createZip } from '../../src/utils/zipArchive.js';

let root: string;
let dataDir: string;
let fakeHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-company-backup-root-'));
  dataDir = mkdtempSync(join(tmpdir(), 'agent-company-backup-db-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'agent-company-backup-home-'));
  originalHome = process.env.HOME;
  process.env.HOME = fakeHome;
  closeDB();
  getDB(join(dataDir, 'company.db'));
});

afterEach(() => {
  closeDB();
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

function seedData(): void {
  const db = getDB();
  db.prepare(`INSERT INTO departments (id, name, head, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('d1', '研发', 'a1', 1, 1);
  db.prepare(`INSERT INTO llm_providers (id, type, api_key, endpoint, model, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('p1', 'openai', 'key', 'https://api.example.com/v1', 'm1', 1, 1, 1);

  const userSkill = join(fakeHome, '.minimax', 'skills', 'demo-user');
  mkdirSync(join(userSkill, 'references'), { recursive: true });
  writeFileSync(join(userSkill, 'SKILL.md'), '---\nname: demo-user\ndescription: 用户\n---\n\nbody');
  writeFileSync(join(userSkill, 'references', 'guide.md'), 'guide');

  const projectSkill = join(root, '.minimax', 'skills', 'demo-project');
  mkdirSync(projectSkill, { recursive: true });
  writeFileSync(join(projectSkill, 'SKILL.md'), '---\nname: demo-project\ndescription: 项目\n---\n\nbody');
}

test('exportBackup 导出 manifest/database 和 user/project skills', () => {
  seedData();
  const zip = exportBackup({ companyRoot: root });
  const entries = readZip(zip);
  const paths = entries.map((entry) => entry.path);

  assert.ok(paths.includes('manifest.json'));
  assert.ok(paths.includes('database.json'));
  assert.ok(paths.includes('skills/user/demo-user/SKILL.md'));
  assert.ok(paths.includes('skills/user/demo-user/references/guide.md'));
  assert.ok(paths.includes('skills/project/demo-project/SKILL.md'));

  const databaseEntry = entries.find((entry) => entry.path === 'database.json');
  assert.ok(databaseEntry);
  const database = JSON.parse(databaseEntry.data.toString('utf8'));
  assert.equal(database.tables.departments[0].id, 'd1');
});

test('exportBackup 拒绝指向 skills 根目录外的符号链接目录', () => {
  const outside = mkdtempSync(join(tmpdir(), 'agent-company-backup-outside-'));
  const userSkillsRoot = join(fakeHome, '.minimax', 'skills');
  mkdirSync(userSkillsRoot, { recursive: true });
  writeFileSync(join(outside, 'SKILL.md'), '---\nname: outside\ndescription: 外部\n---\n\nsecret');
  symlinkSync(outside, join(userSkillsRoot, 'linked-skill'));

  try {
    assert.throws(
      () => exportBackup({ companyRoot: root }),
      /符号链接/,
    );
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('importBackup 恢复 SQLite 行和 skills', () => {
  seedData();
  const zip = exportBackup({ companyRoot: root });
  resetData({ companyRoot: root, createSafetyBackup: false });

  const result = importBackup({ companyRoot: root, zipBuffer: zip, createSafetyBackup: false });
  const db = getDB();
  const dept = db.prepare(`SELECT name FROM departments WHERE id = ?`).get('d1') as { name: string };

  assert.equal(result.ok, true);
  assert.equal(dept.name, '研发');
  assert.equal(existsSync(join(fakeHome, '.minimax', 'skills', 'demo-user', 'SKILL.md')), true);
  assert.equal(existsSync(join(fakeHome, '.minimax', 'skills', 'demo-user', 'references', 'guide.md')), true);
  assert.equal(existsSync(join(root, '.minimax', 'skills', 'demo-project', 'SKILL.md')), true);
});

test('importBackup 拒绝未知表', () => {
  const zip = createZip([
    { path: 'manifest.json', data: JSON.stringify({ app: 'agent-company', format: 'agent-company-backup', version: 1 }) },
    { path: 'database.json', data: JSON.stringify({ tables: { evil_table: [] } }) },
  ]);

  assert.throws(
    () => importBackup({ companyRoot: root, zipBuffer: zip, createSafetyBackup: false }),
    /未知表/,
  );
});

test('importBackup 拒绝包含非法 SQL 列名的备份行', () => {
  const zip = createZip([
    { path: 'manifest.json', data: JSON.stringify({ app: 'agent-company', format: 'agent-company-backup', version: 1 }) },
    {
      path: 'database.json',
      data: JSON.stringify({
        tables: {
          departments: [{ 'id) VALUES ("injected"); DELETE FROM departments; --': 'injected' }],
        },
      }),
    },
  ]);

  assert.throws(
    () => importBackup({ companyRoot: root, zipBuffer: zip }),
    /非法列/,
  );
});

test('resetData 清空 SQLite 和 skills，默认不生成安全备份', () => {
  seedData();
  const result = resetData({ companyRoot: root });
  const db = getDB();
  const count = db.prepare(`SELECT COUNT(*) AS count FROM departments`).get() as { count: number };

  assert.equal(count.count, 0);
  assert.equal(existsSync(join(fakeHome, '.minimax', 'skills', 'demo-user')), false);
  assert.equal(existsSync(join(root, '.minimax', 'skills', 'demo-project')), false);
  assert.equal(result.backupPath, '');
});

test('resetData 恢复可删除的标准软件开发流程', () => {
  const workflows = new WorkflowRepo();
  const standard = workflows.get('standard');
  assert.equal(standard?.name, '标准软件开发流程');
  assert.equal(standard?.builtIn, true);
  assert.equal(workflows.delete('standard'), true);
  assert.equal(workflows.get('standard'), null);

  const result = resetData({ companyRoot: root, createSafetyBackup: false });
  const restored = new WorkflowRepo().get('standard');

  assert.equal(result.tableRows.workflows, 1);
  assert.equal(restored?.name, '标准软件开发流程');
  assert.equal(restored?.builtIn, true);
});

test('新流程写入只持久化 graph，不反向写入旧 stages 和 templates 投影', () => {
  const repo = new WorkflowRepo();
  repo.upsert({
    id: 'agent-driven',
    name: 'Agent 驱动流程',
    graph: {
      version: 1,
      nodes: [
        { id: 'start', type: 'start' },
        {
          id: 'stage',
          type: 'stage',
          stage: 'build',
          name: '构建',
          description: '',
          agentId: '',
          inputNodeIds: [],
          prompt: '',
        },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { id: 'start-stage', source: 'start', target: 'stage', type: 'default' },
        { id: 'stage-end', source: 'stage', target: 'end', type: 'default' },
      ],
    },
  });

  const row = getDB().prepare(
    `SELECT stages, templates FROM workflows WHERE id = ?`,
  ).get('agent-driven') as { stages: string; templates: string };
  assert.equal(row.stages, '[]');
  assert.equal(row.templates, '{}');
});
