import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  lstatSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import {
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import { parseArtifactType, type ArtifactType } from './model.js';
import { copySafeJsonValue } from '../store/execution.js';
import { DeliverableRepo } from '../store/repository.js';
import type { Deliverable } from '../types/company.js';

const MANAGED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UNSAFE_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_ARTIFACT_PREVIEW_BYTES = 64 * 1024;

export interface ArtifactStoreOptions {
  companyRoot: string;
  deliverables?: DeliverableRepo;
}

export interface WriteTextArtifactInput {
  projectId: string;
  executionRunId: string;
  type: ArtifactType;
  fileName: string;
  content: string;
  metadata: Record<string, unknown>;
  mimeType?: string;
}

export interface WriteJsonArtifactInput extends Omit<
  WriteTextArtifactInput,
  'content'
> {
  value: unknown;
}

export interface ArtifactTextPreview {
  content: string;
  truncated: boolean;
  totalBytes: number;
}

function errorCode(cause: unknown): string | undefined {
  return cause instanceof Error
    ? (cause as NodeJS.ErrnoException).code
    : undefined;
}

function assertManagedId(name: 'projectId' | 'runId', value: unknown): string {
  if (
    typeof value !== 'string'
    || !MANAGED_ID_RE.test(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new Error(`${name} 不合法`);
  }
  return value;
}

function assertFileName(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value === '.'
    || value.includes('..')
    || value.includes('/')
    || value.includes('\\')
    || value.includes('\0')
    || isAbsolute(value)
    || win32.isAbsolute(value)
    || UNSAFE_IDENTIFIERS.has(value)
  ) {
    throw new Error('Artifact 文件名不合法');
  }
  return value;
}

function isPathWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function snapshotArtifactInput<T>(
  value: unknown,
  label: string,
): T {
  try {
    const safeCopy = copySafeJsonValue(value);
    if (
      typeof safeCopy !== 'object'
      || safeCopy === null
      || Array.isArray(safeCopy)
    ) {
      throw new Error('必须是普通 JSON 对象');
    }
    return safeCopy as T;
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw new Error(`${label}无法序列化：${error.message}`, { cause: error });
  }
}

function serializeSafeJsonArtifact(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (typeof serialized !== 'string') {
      throw new Error('JSON.stringify 未返回字符串');
    }
    return serialized;
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    throw new Error(`Artifact JSON 无法序列化：${error.message}`, {
      cause: error,
    });
  }
}

function invalidJsonValue(cause: unknown): Error {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  return new Error('Artifact JSON value 必须是可序列化的 JSON 值', {
    cause: error,
  });
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function writeAll(handle: FileHandle, content: Buffer): Promise<void> {
  let offset = 0;
  while (offset < content.byteLength) {
    const result = await handle.write(
      content,
      offset,
      content.byteLength - offset,
      offset,
    );
    if (result.bytesWritten < 1) {
      throw new Error('Artifact 文件写入未取得进展');
    }
    offset += result.bytesWritten;
  }
}

async function readAll(handle: FileHandle, size: number): Promise<Buffer> {
  const content = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const result = await handle.read(content, offset, size - offset, offset);
    if (result.bytesRead < 1) {
      throw new Error('Artifact 文件写后读取不完整');
    }
    offset += result.bytesRead;
  }
  return content;
}

export class ArtifactStore {
  private readonly companyRoot: string;
  private readonly deliverables: DeliverableRepo;

  constructor(options: ArtifactStoreOptions) {
    if (typeof options?.companyRoot !== 'string' || options.companyRoot.trim() === '') {
      throw new Error('companyRoot 不合法');
    }
    const rootStat = lstatSync(options.companyRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error('companyRoot 必须是非符号链接目录');
    }
    this.companyRoot = realpathSync(options.companyRoot);
    this.deliverables = options.deliverables ?? new DeliverableRepo();
  }

  async writeText(input: WriteTextArtifactInput): Promise<Deliverable> {
    const safeInput = snapshotArtifactInput<WriteTextArtifactInput>(
      input,
      'Artifact 文本输入',
    );
    if (typeof safeInput.content !== 'string') {
      throw new Error('Artifact 文本内容必须是字符串');
    }
    return this.write(safeInput, Buffer.from(safeInput.content, 'utf8'));
  }

  async writeJson(input: WriteJsonArtifactInput): Promise<Deliverable> {
    let safeInput: WriteJsonArtifactInput;
    try {
      safeInput = snapshotArtifactInput<WriteJsonArtifactInput>(
        input,
        'Artifact JSON 输入',
      );
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (error.cause instanceof Error && error.cause.message === 'JSON 不支持 undefined') {
        throw invalidJsonValue(error.cause);
      }
      throw error;
    }
    if (!Object.hasOwn(safeInput, 'value')) {
      throw invalidJsonValue(new Error('安全快照中 value 缺失'));
    }
    const content = serializeSafeJsonArtifact(safeInput.value);
    return this.write(
      {
        ...safeInput,
        content,
        mimeType: safeInput.mimeType ?? 'application/json',
      },
      Buffer.from(content, 'utf8'),
    );
  }

  listByExecutionRun(runId: string): Deliverable[] {
    return this.deliverables.listByExecutionRun(assertManagedId('runId', runId));
  }

  listByExecutionRunAndProject(
    projectId: string,
    runId: string,
  ): Deliverable[] {
    return this.deliverables.listByExecutionRunAndProject(
      assertManagedId('projectId', projectId),
      assertManagedId('runId', runId),
    );
  }

  async readTextPreview(
    artifact: Deliverable,
    maxBytes: number,
  ): Promise<ArtifactTextPreview> {
    if (
      !Number.isSafeInteger(maxBytes)
      || maxBytes < 1
      || maxBytes > MAX_ARTIFACT_PREVIEW_BYTES
    ) {
      throw new Error('Artifact 预览上限不合法');
    }
    const projectId = assertManagedId('projectId', artifact?.projectId);
    const runId = assertManagedId('runId', artifact?.executionRunId);
    if (typeof artifact.path !== 'string' || artifact.path.trim() === '') {
      throw new Error('Artifact 路径不合法');
    }
    const runRootPath = resolve(
      this.companyRoot,
      'projects',
      projectId,
      'artifacts',
      runId,
    );
    const filePath = resolve(this.companyRoot, artifact.path);
    if (!isPathWithin(filePath, runRootPath) || filePath === runRootPath) {
      throw new Error('Artifact 路径越界');
    }
    const runRootStat = await lstat(runRootPath);
    if (runRootStat.isSymbolicLink() || !runRootStat.isDirectory()) {
      throw new Error('Artifact 受管目录不能是符号链接');
    }
    const runRoot = await realpath(runRootPath);
    if (!isPathWithin(runRoot, this.companyRoot)) {
      throw new Error('Artifact 受管目录越界');
    }
    const pathStat = await lstat(filePath);
    if (pathStat.isSymbolicLink()) {
      throw new Error('Artifact 文件不能是符号链接');
    }

    const handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const openedStat = await handle.stat();
      await this.assertOpenedFile(filePath, runRoot, openedStat);
      const bytesToRead = Math.min(openedStat.size, maxBytes);
      const content = await readAll(handle, bytesToRead);
      await this.assertOpenedFile(filePath, runRoot, openedStat);
      return {
        content: content.toString('utf8'),
        truncated: openedStat.size > maxBytes,
        totalBytes: openedStat.size,
      };
    } finally {
      await handle.close();
    }
  }

  private async write(
    input: WriteTextArtifactInput,
    content: Buffer,
  ): Promise<Deliverable> {
    const projectId = assertManagedId('projectId', input?.projectId);
    const executionRunId = assertManagedId('runId', input?.executionRunId);
    const type = parseArtifactType(input?.type);
    const fileName = assertFileName(input?.fileName);
    const metadata = input.metadata;
    if (
      typeof metadata !== 'object'
      || metadata === null
      || Array.isArray(metadata)
    ) {
      throw new Error('Artifact metadata 必须是普通 JSON 对象');
    }
    if (
      input.mimeType !== undefined
      && (typeof input.mimeType !== 'string' || input.mimeType.trim() === '')
    ) {
      throw new Error('Artifact MIME 类型不合法');
    }

    const runRoot = await this.ensureRunRoot(projectId, executionRunId);
    const filePath = resolve(runRoot, fileName);
    if (!isPathWithin(filePath, runRoot) || filePath === runRoot) {
      throw new Error('Artifact 路径越界');
    }
    const stagingPath = resolve(
      runRoot,
      `.artifact-${randomUUID()}.staging`,
    );

    let handle: FileHandle | undefined;
    let stagingCreated = false;
    try {
      handle = await open(
        stagingPath,
        constants.O_CREAT
          | constants.O_EXCL
          | constants.O_RDWR
          | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      stagingCreated = true;
      const ownedStat = await handle.stat();
      await this.assertOpenedFile(stagingPath, runRoot, ownedStat);
      await writeAll(handle, content);
      await handle.sync();

      const writtenStat = await handle.stat();
      if (
        !writtenStat.isFile()
        || writtenStat.nlink !== 1
        || !sameFile(ownedStat, writtenStat)
      ) {
        throw new Error('Artifact 文件写入期间发生变化');
      }
      const persisted = await readAll(handle, writtenStat.size);
      await this.assertOpenedFile(stagingPath, runRoot, writtenStat);

      await handle.close();
      handle = undefined;
      try {
        await link(stagingPath, filePath);
      } catch (cause) {
        if (errorCode(cause) === 'EEXIST') {
          throw new Error('Artifact 发布失败（EEXIST）：目标文件已存在', {
            cause,
          });
        }
        throw cause;
      }
      unlinkSync(stagingPath);
      stagingCreated = false;
      const publicMetadata = structuredClone(metadata);
      let artifact: Deliverable;
      try {
        artifact = this.deliverables.create({
          id: randomUUID(),
          projectId,
          taskId: undefined,
          executionRunId,
          workflowNodeOutputId: undefined,
          type,
          path: relative(this.companyRoot, filePath).split(sep).join('/'),
          mimeType: input.mimeType,
          sizeBytes: persisted.byteLength,
          sha256: createHash('sha256').update(persisted).digest('hex'),
          metadata,
        });
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        throw new Error(`Artifact 数据库记录创建失败：${error.message}`, {
          cause: error,
        });
      }
      return {
        ...artifact,
        metadata: publicMetadata,
      };
    } catch (cause) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      if (stagingCreated) {
        await unlink(stagingPath).catch(() => undefined);
      }
      throw cause;
    }
  }

  private async ensureRunRoot(projectId: string, runId: string): Promise<string> {
    let current = this.companyRoot;
    for (const segment of ['projects', projectId, 'artifacts', runId]) {
      current = join(current, segment);
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (cause) {
        if (errorCode(cause) !== 'EEXIST') throw cause;
      }
      const currentStat = await lstat(current);
      if (currentStat.isSymbolicLink()) {
        throw new Error('Artifact 受管目录不能是符号链接');
      }
      if (!currentStat.isDirectory()) {
        throw new Error('Artifact 受管路径必须是目录');
      }
      const canonical = await realpath(current);
      if (!isPathWithin(canonical, this.companyRoot)) {
        throw new Error('Artifact 受管目录越界');
      }
      current = canonical;
    }
    return current;
  }

  private async assertOpenedFile(
    filePath: string,
    runRoot: string,
    openedStat: Stats,
  ): Promise<void> {
    const pathStat = await lstat(filePath);
    if (
      pathStat.isSymbolicLink()
      || !pathStat.isFile()
      || pathStat.nlink !== 1
      || !sameFile(pathStat, openedStat)
    ) {
      throw new Error('Artifact 文件路径在写入期间发生变化');
    }
    const canonical = await realpath(filePath);
    if (!isPathWithin(canonical, runRoot)) {
      throw new Error('Artifact 文件路径越界');
    }
    const canonicalStat = await stat(canonical);
    if (!sameFile(canonicalStat, openedStat)) {
      throw new Error('Artifact 文件身份在写入期间发生变化');
    }
  }

}
