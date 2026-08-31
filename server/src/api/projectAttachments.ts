import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ContentBlock } from '../llm/types.js';

export interface ProjectAttachmentPayload {
  name: string;
  size: number;
  mimeType?: string;
  contentBase64: string;
}

export interface SavedProjectAttachments {
  inputFiles: string[];
  imageBlocks: ContentBlock[];
}

export interface PreparedProjectAttachment extends ProjectAttachmentPayload {
  content: Buffer;
}

const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function assertAttachmentArray(value: unknown): ProjectAttachmentPayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('attachments 必须是数组');
  if (value.length > MAX_ATTACHMENTS) throw new Error('附件最多 8 个');
  return value as ProjectAttachmentPayload[];
}

function normalizeAttachmentName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('附件文件名非法');
  const name = value.trim();
  if (
    name === ''
    || name === '.'
    || name === '..'
    || name !== basename(name)
    || name.includes('/')
    || name.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new Error('附件文件名非法');
  }
  return name;
}

function imageMimeTypeFor(name: string, mimeType: unknown): string | undefined {
  if (mimeType !== undefined && typeof mimeType !== 'string') {
    throw new Error('附件 MIME 类型必须是字符串');
  }
  const normalized = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  if (normalized.startsWith('image/')) {
    if (Object.values(IMAGE_MIME_BY_EXTENSION).includes(normalized)) return normalized;
    throw new Error('图片附件类型仅支持 png、jpeg、webp 或 gif');
  }
  const lowerName = name.toLowerCase();
  const extension = Object.keys(IMAGE_MIME_BY_EXTENSION).find((item) => lowerName.endsWith(item));
  return extension ? IMAGE_MIME_BY_EXTENSION[extension] : undefined;
}

function decodeAttachmentContent(attachment: ProjectAttachmentPayload): Buffer {
  if (typeof attachment.size !== 'number' || !Number.isFinite(attachment.size) || attachment.size < 0) {
    throw new Error('附件大小非法');
  }
  if (attachment.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('单个附件不能超过 5MB');
  }
  if (typeof attachment.contentBase64 !== 'string') {
    throw new Error('附件内容必须是 base64');
  }
  if (attachment.contentBase64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(attachment.contentBase64)) {
    throw new Error('附件内容必须是 base64');
  }
  const content = Buffer.from(attachment.contentBase64, 'base64');
  if (content.length !== attachment.size) {
    throw new Error('附件大小与内容不一致');
  }
  return content;
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) {
    throw new Error('附件目录不能是符号链接');
  }
  if (!stats.isDirectory()) {
    throw new Error('附件目录必须是目录');
  }
}

async function writeAttachment(path: string, content: Buffer): Promise<void> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error('附件文件不能是符号链接');
    }
    throw error;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

export async function saveProjectAttachmentsWithImages(
  projectDir: string,
  value: unknown,
): Promise<SavedProjectAttachments> {
  const prepared = prepareProjectAttachments(value);
  if (prepared.length === 0) return { inputFiles: [], imageBlocks: [] };

  const agentCompanyDir = join(projectDir, '.agent-company');
  await ensureDirectory(agentCompanyDir);
  const attachmentsDir = join(agentCompanyDir, 'attachments');
  await ensureDirectory(attachmentsDir);

  const inputFiles: string[] = [];
  const imageBlocks: ContentBlock[] = [];
  for (const item of prepared) {
    await writeAttachment(join(attachmentsDir, item.name), item.content);
    inputFiles.push(`.agent-company/attachments/${item.name}`);
    if (item.mimeType) {
      imageBlocks.push({
        type: 'image',
        data: item.content.toString('base64'),
        mimeType: item.mimeType,
      });
    }
  }
  return { inputFiles, imageBlocks };
}

export async function saveProjectAttachments(projectDir: string, value: unknown): Promise<string[]> {
  const saved = await saveProjectAttachmentsWithImages(projectDir, value);
  return saved.inputFiles;
}

export function prepareProjectAttachments(value: unknown): PreparedProjectAttachment[] {
  const attachments = assertAttachmentArray(value);
  if (attachments.length === 0) return [];

  const names = new Set<string>();
  return attachments.map((attachment) => {
    const name = normalizeAttachmentName(attachment?.name);
    if (names.has(name)) throw new Error(`附件文件名重复: ${name}`);
    names.add(name);
    const content = decodeAttachmentContent(attachment);
    const mimeType = imageMimeTypeFor(name, attachment?.mimeType);
    return {
      name,
      size: content.length,
      ...(mimeType ? { mimeType } : {}),
      contentBase64: content.toString('base64'),
      content,
    };
  });
}
