import { promises as fs } from "fs";
import path from "path";
import crypto from "crypto";

// 目录结构：
//   data/kb/<kbId>/meta.json        知识库信息 + 文档列表
//   data/kb/<kbId>/chunks.json      所有文本块（顺序与向量一一对应）
//   data/kb/<kbId>/vectors.bin      Float32 向量，按块顺序紧密排列
//   data/kb/<kbId>/files/<docId>    原始文件，用于查看原文和重建索引
const KB_DIR = path.resolve(process.env.KB_DIR ?? "./data/kb");
const ID_RE = /^[a-z0-9]{8,32}$/;

export type DocStatus = "pending" | "indexing" | "ready" | "error";

export interface KbDoc {
  id: string;
  name: string;
  size: number;
  sha256: string;
  status: DocStatus;
  error?: string;
  progress?: number;   // 0-1，indexing 时有效
  chunkCount: number;
  addedAt: number;
  // 以下字段只有来自网络来源的文档才有
  sourceId?: string;
  remoteId?: string;
  remoteVersion?: string;
  url?: string;
}

export type SourceType = "feishu" | "notion" | "yuque" | "web";

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  failed: number;
  skipped: number;   // 不支持的类型，例如飞书表格、多维表格
}

export interface KbSource {
  id: string;
  type: SourceType;
  link: string;
  name: string;
  status: "syncing" | "ready" | "error";
  error?: string;
  lastSyncAt?: number;
  lastResult?: SyncResult;
  addedAt: number;
}

export interface KbMeta {
  id: string;
  name: string;
  embedModel: string;
  dim: number;          // 0 表示还没有任何向量
  createdAt: number;
  updatedAt: number;
  docs: KbDoc[];
  sources?: KbSource[];
}

export interface StoredChunk {
  docId: string;
  index: number;        // 在文档内的序号
  page?: number;
  text: string;
}

export interface LoadedIndex {
  chunks: StoredChunk[];
  vectors: Float32Array;  // chunks.length * dim
  dim: number;
}

export const isValidKbId = (id: unknown): id is string => typeof id === "string" && ID_RE.test(id);
export const isValidDocId = isValidKbId;
export const newId = () => crypto.randomBytes(8).toString("hex");

const kbPath = (id: string, ...p: string[]) => path.join(KB_DIR, id, ...p);

async function writeAtomic(file: string, data: string | Uint8Array) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  // Windows 上目标文件被杀毒软件或并发读取短暂占用时 rename 会报 EPERM/EBUSY，重试几次
  for (let i = 0; ; i++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 30 * (i + 1)));
    }
  }
}

// 同一知识库的所有读写串行执行，避免并发索引互相覆盖
const locks = new Map<string, Promise<unknown>>();
export function withKbLock<T>(kbId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(kbId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  locks.set(kbId, settled);
  void settled.then(() => { if (locks.get(kbId) === settled) locks.delete(kbId); });
  return next;
}

// ==================== 元数据 ====================

export async function listKbs(): Promise<KbMeta[]> {
  let dirs: string[];
  try {
    dirs = await fs.readdir(KB_DIR);
  } catch {
    return [];
  }
  const metas = await Promise.all(dirs.filter(isValidKbId).map((id) => readMeta(id).catch(() => null)));
  return metas.filter((m): m is KbMeta => m !== null).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function readMeta(id: string): Promise<KbMeta> {
  return JSON.parse(await fs.readFile(kbPath(id, "meta.json"), "utf8")) as KbMeta;
}

export async function writeMeta(meta: KbMeta) {
  meta.updatedAt = Date.now();
  await writeAtomic(kbPath(meta.id, "meta.json"), JSON.stringify(meta, null, 2));
}

export async function createKb(name: string, embedModel: string): Promise<KbMeta> {
  const id = newId();
  await fs.mkdir(kbPath(id, "files"), { recursive: true });
  const now = Date.now();
  const meta: KbMeta = { id, name, embedModel, dim: 0, createdAt: now, updatedAt: now, docs: [] };
  await writeMeta(meta);
  await writeIndex(id, { chunks: [], vectors: new Float32Array(0), dim: 0 });
  return meta;
}

export async function deleteKb(id: string) {
  indexCache.delete(id);
  await fs.rm(kbPath(id), { recursive: true, force: true });
}

// ==================== 原始文件 ====================

export async function saveDocFile(kbId: string, docId: string, buf: Buffer) {
  await fs.writeFile(kbPath(kbId, "files", docId), buf);
}

export async function readDocFile(kbId: string, docId: string) {
  return fs.readFile(kbPath(kbId, "files", docId));
}

export async function removeDocFile(kbId: string, docId: string) {
  await fs.rm(kbPath(kbId, "files", docId), { force: true });
}

// ==================== 向量索引 ====================

// 索引常驻内存，检索时不必每次读盘；写入时同步更新缓存
const indexCache = new Map<string, LoadedIndex>();

export async function loadIndex(id: string): Promise<LoadedIndex> {
  const cached = indexCache.get(id);
  if (cached) return cached;
  const meta = await readMeta(id);
  let chunks: StoredChunk[] = [];
  let vectors = new Float32Array(0);
  try {
    chunks = JSON.parse(await fs.readFile(kbPath(id, "chunks.json"), "utf8"));
    const buf = await fs.readFile(kbPath(id, "vectors.bin"));
    // 拷贝到新的 ArrayBuffer，保证 Float32Array 按 4 字节对齐
    vectors = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (meta.dim > 0 && vectors.length !== chunks.length * meta.dim) {
    throw new Error(`知识库「${meta.name}」的索引文件已损坏（向量数与文本块数不一致），请重建索引`);
  }
  const index = { chunks, vectors, dim: meta.dim };
  indexCache.set(id, index);
  return index;
}

export async function writeIndex(id: string, index: LoadedIndex) {
  await writeAtomic(kbPath(id, "vectors.bin"), new Uint8Array(index.vectors.buffer, index.vectors.byteOffset, index.vectors.byteLength));
  await writeAtomic(kbPath(id, "chunks.json"), JSON.stringify(index.chunks));
  indexCache.set(id, index);
}
