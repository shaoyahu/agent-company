/**
 * Skills 系统
 *
 * 约定:
 *  - 扫描路径(后到前,前面的优先):
 *      1. <companyRoot>/.minimax/skills/         (项目级,不放进 git 也行)
 *      2. ~/.minimax/skills/                     (用户全局)
 *  - 每个 skill 一个目录,里必有 SKILL.md(frontmatter + body)
 *  - 装(安装)= 从 URL/上传/hub 抓 → 解到 ~/.minimax/skills/<name>/
 *  - 卸(卸载)= 仅删除本机的 skill 目录(不动 source)
 *
 * Hub: 复用 ~/.minimax/skill-hub.json 里已有的清单(无需自己维护)
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  cpSync,
  writeFileSync,
  statSync,
  lstatSync,
  type Dirent,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertValidSkillName, assertPathWithin, InvalidSkillNameError } from '../utils/validateSkillName.js';
import { readResponseBytes, safeFetch } from '../utils/safeFetch.js';

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_ENTRIES = 1_000;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

export interface SkillMeta {
  name: string;
  description: string;
  source: 'project' | 'user' | 'hub';
  path: string; // SKILL.md 绝对路径
  /** 该 skill 目录下附属文件数(SKILL.md 本身不计) */
  extraFiles: number;
}

export interface SkillDetail extends SkillMeta {
  body: string; // SKILL.md 全文
}

export interface HubEntry {
  name: string;
  displayName?: string;
  description: string;
  sourceUrl?: string;
  installed: boolean;
  content?: string;
}

/** 解析 SKILL.md 的 frontmatter(只解析 name / description) */
function parseFrontmatter(md: string): { name: string; description: string; body: string } {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m || !m[1]) {
    return { name: '', description: '', body: md };
  }
  const fm = m[1];
  const body = m[2] ?? '';
  const nameMatch = fm.match(/^\s*name:\s*(.+?)\s*$/m);
  const descMatch = fm.match(/^\s*description:\s*(.+?)\s*$/m);
  return {
    name: nameMatch?.[1] ?? '',
    description: descMatch?.[1] ?? '',
    body,
  };
}

/** 单个目录扫一次,返回 meta 列表 */
function scanDir(dir: string, source: 'project' | 'user'): SkillMeta[] {
  if (!existsSync(dir)) return [];
  try {
    const rootStats = lstatSync(dir);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const out: SkillMeta[] = [];
  for (const entry of readdirSync(dir)) {
    const skillDir = join(dir, entry);
    let stats;
    try {
      stats = lstatSync(skillDir);
    } catch {
      continue;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
    const skillMd = join(dir, entry, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      const raw = readFileSync(skillMd, 'utf-8');
      const { name, description } = parseFrontmatter(raw);
      // 统计附属文件
      let extraFiles = 0;
      try {
        const inner = readdirSync(join(dir, entry));
        extraFiles = inner.filter((f) => f !== 'SKILL.md').length;
      } catch {}
      out.push({
        name: name || entry,
        description,
        source,
        path: skillMd,
        extraFiles,
      });
    } catch {}
  }
  return out;
}

export function getSkillsRoot(companyRoot: string): string {
  return join(homedir(), '.minimax', 'skills');
}

export function getProjectSkillsRoot(companyRoot: string): string {
  return join(companyRoot, '.minimax', 'skills');
}

export function listSkills(companyRoot: string): SkillMeta[] {
  const user = scanDir(getSkillsRoot(companyRoot), 'user');
  const project = scanDir(getProjectSkillsRoot(companyRoot), 'project');
  // 项目级优先;同 name 的,project 覆盖 user
  const map = new Map<string, SkillMeta>();
  for (const s of user) map.set(s.name, s);
  for (const s of project) map.set(s.name, s);
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function getSkill(companyRoot: string, name: string): SkillDetail | null {
  // 球球 review C1: 即使是读,name 也不应包含路径分隔符(防止直接传 ".." 等异常)
  assertValidSkillName(name);
  const list = listSkills(companyRoot);
  const meta = list.find((s) => s.name === name);
  if (!meta) return null;
  const raw = readFileSync(meta.path, 'utf-8');
  return { ...meta, body: raw };
}

/** 把一个目录"装"到 ~/.minimax/skills/<name>/ */
async function installDir(srcDir: string, name: string): Promise<{ installed: string }> {
  // 球球 review C2: name 完全不可信(frontmatter / hint),先校验再 resolve
  assertValidSkillName(name);
  const skillsRoot = getSkillsRoot(process.cwd());
  const dest = assertPathWithin(name, skillsRoot);
  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(dest, { recursive: true });
  try {
    for (const entry of readdirSync(srcDir)) {
      cpSync(join(srcDir, entry), join(dest, entry), { recursive: true });
    }
  } catch (error) {
    throw new Error(`复制技能文件失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { installed: dest };
}

function assertSafeArchiveEntries(output: string): void {
  const entries = output.split(/\r?\n/).filter(Boolean);
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`压缩包文件数不能超过 ${MAX_ARCHIVE_ENTRIES}`);
  }
  for (const entry of entries) {
    if (
      entry.startsWith('/')
      || entry.includes('\\')
      || entry.split('/').some((part) => part === '..')
    ) {
      throw new Error(`压缩包包含非法路径: ${entry}`);
    }
  }
}

function assertNoSymbolicLinks(root: string): void {
  const entries = readdirSync(root, { withFileTypes: true }) as Dirent[];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`压缩包不能包含符号链接: ${entry.name}`);
    }
    if (entry.isDirectory()) assertNoSymbolicLinks(path);
  }
}

async function extractSkillArchive(archivePath: string, extractDir: string): Promise<string> {
  let entries: string;
  try {
    ({ stdout: entries } = await execFileAsync('unzip', ['-Z1', archivePath]));
    assertSafeArchiveEntries(entries);
    await execFileAsync('unzip', ['-q', archivePath, '-d', extractDir]);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('压缩包')) throw error;
    throw new Error(`解压技能压缩包失败: ${error instanceof Error ? error.message : String(error)}`);
  }

  assertNoSymbolicLinks(extractDir);
  const root = readdirSync(extractDir);
  let skillDir = extractDir;
  if (root.length === 1 && root[0]) {
    const candidate = join(extractDir, root[0]);
    if (statSync(candidate).isDirectory() && existsSync(join(candidate, 'SKILL.md'))) {
      skillDir = candidate;
    }
  }
  if (!existsSync(join(skillDir, 'SKILL.md'))) {
    throw new Error('压缩包根目录或唯一一级子目录必须包含 SKILL.md');
  }
  return skillDir;
}

/** 从 URL 装(支持 .zip / .tar.gz / 直传目录) */
export async function installFromUrl(url: string, nameHint?: string): Promise<{ name: string; source: string }> {
  // 球球 review C4: 下载 URL 走 SSRF deny-list(但允许任意 https 公网 — 用户从 hub 装 skill 要能下)
  const res = await safeFetch(url, undefined, { timeoutMs: 60000 });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-company-skill-'));
  try {
    const tmpZip = join(tempDir, 'download.zip');
    writeFileSync(tmpZip, await readResponseBytes(res, MAX_ARCHIVE_BYTES));
    const skillDir = await extractSkillArchive(tmpZip, join(tempDir, 'extract'));
    const raw = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    const { name: parsedName } = parseFrontmatter(raw);
    const finalName = nameHint || parsedName || skillDir.split('/').pop() || 'unnamed-skill';
    await installDir(skillDir, finalName);
    return { name: finalName, source: url };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** 从 base64 zip 装 */
export async function installFromUpload(
  base64: string,
  filename: string,
  nameHint?: string,
): Promise<{ name: string; source: string }> {
  const archive = Buffer.from(base64, 'base64');
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new Error(`压缩包大小不能超过 ${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-company-skill-upload-'));
  try {
    const archivePath = join(tempDir, 'upload.zip');
    writeFileSync(archivePath, archive);
    const skillDir = await extractSkillArchive(archivePath, join(tempDir, 'extract'));
    const raw = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    const { name: parsedName } = parseFrontmatter(raw);
    const finalName = nameHint || parsedName || 'unnamed-skill';
    await installDir(skillDir, finalName);
    return { name: finalName, source: `upload:${filename}` };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 直接写入 SKILL.md 内容(用户在前端 textarea 里手写的)
 * 必须带 frontmatter(--- ... ---),从 frontmatter.name 拿名字;失败回退到 nameHint
 */
export async function installFromContent(
  content: string,
  nameHint?: string,
): Promise<{ name: string; source: string }> {
  if (!content || !content.trim()) {
    throw new Error('content is empty');
  }
  // 解析 frontmatter
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) {
    throw new Error('SKILL.md 格式不对:必须有 frontmatter,以 --- 开头和结尾');
  }
  const fm = m[1] ?? '';
  const nameMatch = fm.match(/^\s*name:\s*(.+?)\s*$/m);
  const finalName = nameHint || nameMatch?.[1]?.trim() || 'unnamed-skill';

  // 球球 review C2: name 完全不可信(frontmatter 由用户填),先校验
  assertValidSkillName(finalName);
  const skillsRoot = getSkillsRoot(process.cwd());
  const dest = assertPathWithin(finalName, skillsRoot);

  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'SKILL.md'), content, 'utf-8');
  return { name: finalName, source: 'content' };
}

/**
 * 读 ~/.minimax/skill-hub.json 里的 hub 列表,
 * 合并已安装状态(以 listSkills 为准)
 */
export function listHub(companyRoot: string): HubEntry[] {
  const hubPath = join(homedir(), '.minimax', 'skill-hub.json');
  if (!existsSync(hubPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(hubPath, 'utf-8'));
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const skills = Array.isArray((parsed as Record<string, unknown>).skills)
    ? (parsed as Record<string, unknown>).skills as unknown[]
    : [];
  const installed = new Set(listSkills(companyRoot).map((s) => s.name));
  return skills.flatMap((raw): HubEntry[] => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    const entry = raw as Record<string, unknown>;
    if (typeof entry.name !== 'string') return [];
    try {
      assertValidSkillName(entry.name);
    } catch {
      return [];
    }
    return [{
      name: entry.name,
      ...(typeof entry.display_name === 'string' ? { displayName: entry.display_name } : {}),
      description: typeof entry.description === 'string' ? entry.description : '',
      ...(typeof entry.source_url === 'string' ? { sourceUrl: entry.source_url } : {}),
      installed: installed.has(entry.name),
    }];
  });
}

/** 卸载 = 删除 ~/.minimax/skills/<name>/ */
export function uninstallSkill(companyRoot: string, name: string): { removed: string } {
  // 球球 review C1: name 完全不可信(从 URL `:name` 来),先校验
  assertValidSkillName(name);

  const userDir = assertPathWithin(name, getSkillsRoot(companyRoot));
  const projectDir = assertPathWithin(name, getProjectSkillsRoot(companyRoot));

  let removed = '';
  if (existsSync(projectDir)) {
    rmSync(projectDir, { recursive: true, force: true });
    removed = projectDir;
  } else if (existsSync(userDir)) {
    rmSync(userDir, { recursive: true, force: true });
    removed = userDir;
  } else {
    throw new Error(`skill "${name}" not found in local skills directories`);
  }
  return { removed };
}

/**
 * 给 runtime 用的:取 agent 启用的 skills 的 body 摘要
 * (限制总长度,避免 prompt 爆炸)
 */
export function getSkillsForAgent(
  companyRoot: string,
  skillNames: string[],
  maxCharsPerSkill = 1500,
): Array<{ name: string; description: string; body: string }> {
  const all = listSkills(companyRoot);
  const byName = new Map(all.map((s) => [s.name, s]));
  const out: Array<{ name: string; description: string; body: string }> = [];
  for (const n of skillNames) {
    const meta = byName.get(n);
    if (!meta) continue;
    try {
      const raw = readFileSync(meta.path, 'utf-8');
      const { description, body } = parseFrontmatter(raw);
      out.push({
        name: meta.name,
        description: description || meta.description,
        body: body.length > maxCharsPerSkill
          ? body.slice(0, maxCharsPerSkill) + '\n\n…(已截断,查看完整请打开 SKILL.md)'
          : body,
      });
    } catch {}
  }
  return out;
}
