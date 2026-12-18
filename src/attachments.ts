import { promises as fs } from "fs";
import path from "path";
import crypto from "crypto";
import { sessionFilesDir, isValidFileId, type Attachment, type Message } from "./sessions";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 6;
// 单个文本附件塞进上下文的最大字符数，避免一个大文件撑爆上下文
const MAX_TEXT_CHARS = 30_000;

const IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

// 按扩展名识别的文本文件
const TEXT_EXTS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "toml", "ini", "log", "env",
  "html", "htm", "css", "scss", "less", "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte",
  "py", "java", "kt", "go", "rs", "c", "h", "cpp", "hpp", "cs", "php", "rb", "swift", "sh", "bat", "ps1",
  "sql", "graphql", "proto", "gradle", "properties", "conf", "cfg",
]);

// 用文件头校验图片，不信任浏览器给的 MIME
function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("ascii", 0, 6))) return "image/gif";
  return null;
}

function looksLikeText(buf: Buffer) {
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return false;
  // UTF-8 解码失败的替换字符比例过高，视为二进制
  const text = sample.toString("utf8");
  const bad = (text.match(/�/g) ?? []).length;
  return bad <= text.length * 0.01;
}

export class UploadError extends Error {}

export async function saveUpload(sessionId: string, file: File): Promise<Attachment> {
  if (file.size === 0) throw new UploadError(`「${file.name}」是空文件`);
  if (file.size > MAX_FILE_BYTES) throw new UploadError(`「${file.name}」超过 ${MAX_FILE_BYTES / 1024 / 1024}MB`);

  const buf = Buffer.from(await file.arrayBuffer());
  const imageMime = sniffImage(buf);
  const ext = path.extname(file.name).slice(1).toLowerCase();

  let kind: Attachment["kind"];
  let mime: string;
  let storeExt: string;
  if (imageMime) {
    kind = "image";
    mime = imageMime;
    storeExt = IMAGE_TYPES[imageMime];
  } else if ((TEXT_EXTS.has(ext) || !ext) && looksLikeText(buf)) {
    kind = "text";
    mime = "text/plain";
    storeExt = "txt";
  } else {
    throw new UploadError(`「${file.name}」暂不支持，目前只支持图片（png/jpg/webp/gif）和文本/代码文件`);
  }

  const id = `${crypto.randomBytes(8).toString("hex")}.${storeExt}`;
  const dir = sessionFilesDir(sessionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, id), buf);

  return { id, name: file.name.slice(0, 200), kind, mime, size: file.size };
}

export async function readAttachment(sessionId: string, fileId: string): Promise<Buffer | null> {
  if (!isValidFileId(fileId)) return null;
  try {
    return await fs.readFile(path.join(sessionFilesDir(sessionId), fileId));
  } catch {
    return null;
  }
}

export function mimeOf(fileId: string) {
  const ext = fileId.split(".").pop();
  const entry = Object.entries(IMAGE_TYPES).find(([, e]) => e === ext);
  return entry ? entry[0] : "text/plain; charset=utf-8";
}

// 校验前端传来的附件列表：必须是这个会话目录下真实存在的文件
export async function resolveAttachments(sessionId: string, raw: unknown): Promise<Attachment[]> {
  if (!Array.isArray(raw)) return [];
  if (raw.length > MAX_FILES_PER_MESSAGE) throw new UploadError(`一次最多附带 ${MAX_FILES_PER_MESSAGE} 个文件`);
  const out: Attachment[] = [];
  for (const a of raw as Partial<Attachment>[]) {
    if (!isValidFileId(a?.id)) throw new UploadError("附件 ID 无效");
    const stat = await fs.stat(path.join(sessionFilesDir(sessionId), a.id)).catch(() => null);
    if (!stat?.isFile()) throw new UploadError(`附件「${a.name ?? a.id}」不存在，请重新上传`);
    out.push({
      id: a.id,
      name: String(a.name ?? a.id).slice(0, 200),
      kind: a.id.endsWith(".txt") ? "text" : "image",
      mime: mimeOf(a.id).split(";")[0],
      size: stat.size,
    });
  }
  return out;
}

// ==================== 转成发给模型的消息 ====================

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ApiMessage = Omit<Message, "content" | "attachments" | "reasoning" | "citations"> & {
  content: string | ContentPart[];
};

export class VisionUnsupportedError extends Error {}

async function buildUserContent(sessionId: string, m: Message, includeImages: boolean): Promise<string | ContentPart[]> {
  const atts = m.attachments ?? [];
  if (atts.length === 0) return m.content;

  const textParts: string[] = [];
  const images: ContentPart[] = [];
  const omitted: string[] = [];

  for (const a of atts) {
    const buf = await readAttachment(sessionId, a.id);
    if (!buf) {
      textParts.push(`[附件「${a.name}」已丢失]`);
      continue;
    }
    if (a.kind === "text") {
      let text = buf.toString("utf8");
      const truncated = text.length > MAX_TEXT_CHARS;
      if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
      textParts.push(`<file name="${a.name}">\n${text}${truncated ? "\n…（文件过长，已截断）" : ""}\n</file>`);
    } else if (includeImages) {
      images.push({ type: "image_url", image_url: { url: `data:${a.mime};base64,${buf.toString("base64")}` } });
    } else {
      omitted.push(a.name);
    }
  }

  if (omitted.length) textParts.push(`[用户附带了图片：${omitted.join("、")}，但当前模型不支持识别图片]`);
  const text = [...textParts, m.content].filter(Boolean).join("\n\n");
  return images.length ? [{ type: "text", text }, ...images] : text;
}

export async function toApiMessages(sessionId: string, messages: Message[], includeImages: boolean): Promise<ApiMessage[]> {
  return Promise.all(messages.map(async (m) => {
    const { reasoning: _r, attachments: _a, citations: _c, steps: _s, notices: _n, error: _e, ...rest } = m;
    if (m.role !== "user" || !m.attachments?.length) return rest;
    return { ...rest, content: await buildUserContent(sessionId, m, includeImages) };
  }));
}

export function hasImages(messages: Message[]) {
  return messages.some((m) => m.attachments?.some((a) => a.kind === "image"));
}

// 判断报错是不是「模型不支持图片」
export function isVisionError(status: number, body: string) {
  return status >= 400 && status < 500 &&
    /image|vision|multimodal|multi-modal|image_url|does not support (images|vision)/i.test(body);
}
