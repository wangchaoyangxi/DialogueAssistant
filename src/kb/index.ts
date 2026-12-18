import crypto from "crypto";
import config from "../config";
import { parseDocument, ParseError } from "./parse";
import { chunkDocument } from "./chunk";
import { embedTexts, embedQuery, EmbedError } from "./embed";
import {
  withKbLock, readMeta, writeMeta, loadIndex, writeIndex, saveDocFile, readDocFile, removeDocFile,
  newId, type KbDoc, type KbMeta, type StoredChunk,
} from "./store";

export { ParseError, EmbedError };

export const MAX_DOC_BYTES = 50 * 1024 * 1024;

// 后台索引队列：同一时间只跑一个文档，避免本地 Ollama 被并发请求压垮
let queue: Promise<void> = Promise.resolve();

async function updateDoc(kbId: string, docId: string, patch: Partial<KbDoc>) {
  await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    const doc = meta.docs.find((d) => d.id === docId);
    if (!doc) return;
    Object.assign(doc, patch);
    await writeMeta(meta);
  });
}

async function indexDoc(kbId: string, docId: string) {
  const meta = await readMeta(kbId);
  const doc = meta.docs.find((d) => d.id === docId);
  if (!doc) return;  // 排队期间已被删除

  try {
    await updateDoc(kbId, docId, { status: "indexing", progress: 0, error: undefined });
    const parsed = await parseDocument(doc.name, await readDocFile(kbId, docId));
    const chunks = chunkDocument(parsed);
    if (chunks.length === 0) throw new ParseError("文档里没有可索引的文字");

    // 每块前面带上文件名，检索「某某文件里说了什么」时更容易命中
    const inputs = chunks.map((c) => `${doc.name}\n${c.text}`);
    let lastReport = 0;
    const vectors = await embedTexts(meta.embedModel, inputs, (done, total) => {
      const now = Date.now();
      if (now - lastReport > 1000) {
        lastReport = now;
        void updateDoc(kbId, docId, { progress: done / total });
      }
    });

    await withKbLock(kbId, async () => {
      const m = await readMeta(kbId);
      const d = m.docs.find((x) => x.id === docId);
      if (!d) return;  // 向量化期间被删除，丢弃结果

      const dim = vectors[0].length;
      if (m.dim && m.dim !== dim) throw new EmbedError(`向量维度 ${dim} 与知识库已有的 ${m.dim} 不一致，向量模型可能被更换过，请重建索引`);

      const index = await loadIndex(kbId);
      const kept = index.chunks.filter((c) => c.docId !== docId);
      const keptVec = new Float32Array((kept.length + chunks.length) * dim);
      let k = 0;
      index.chunks.forEach((c, i) => {
        if (c.docId === docId) return;
        keptVec.set(index.vectors.subarray(i * dim, (i + 1) * dim), k++ * dim);
      });
      const added: StoredChunk[] = chunks.map((c, i) => ({ docId, index: i, text: c.text, ...(c.page ? { page: c.page } : {}) }));
      vectors.forEach((v) => keptVec.set(v, k++ * dim));

      await writeIndex(kbId, { chunks: [...kept, ...added], vectors: keptVec, dim });
      m.dim = dim;
      Object.assign(d, { status: "ready", progress: undefined, error: undefined, chunkCount: chunks.length });
      await writeMeta(m);
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[kb] 索引失败 ${doc.name}:`, msg);
    await updateDoc(kbId, docId, { status: "error", progress: undefined, error: msg });
  }
}

function enqueue(kbId: string, docId: string) {
  queue = queue.then(() => indexDoc(kbId, docId)).catch(() => {});
}

export interface RemoteDocInfo {
  sourceId: string;
  remoteId: string;
  remoteVersion: string;
  url?: string;
}

export async function addDocument(kbId: string, name: string, buf: Buffer, remote?: RemoteDocInfo): Promise<KbDoc> {
  if (buf.length === 0) throw new ParseError(`「${name}」是空文件`);
  if (buf.length > MAX_DOC_BYTES) throw new ParseError(`「${name}」超过 ${MAX_DOC_BYTES / 1024 / 1024}MB`);
  // 先同步解析一次，格式不支持时立刻告诉用户，而不是排队后才报错
  await parseDocument(name, buf);

  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    const dup = meta.docs.find((d) => d.sha256 === sha256);
    if (dup) throw new ParseError(`「${name}」与已有文档「${dup.name}」内容相同`);
    const doc: KbDoc = {
      id: newId(), name: name.slice(0, 200), size: buf.length, sha256,
      status: "pending", chunkCount: 0, addedAt: Date.now(),
      ...(remote ? { sourceId: remote.sourceId, remoteId: remote.remoteId, remoteVersion: remote.remoteVersion, ...(remote.url ? { url: remote.url } : {}) } : {}),
    };
    await saveDocFile(kbId, doc.id, buf);
    meta.docs.push(doc);
    await writeMeta(meta);
    enqueue(kbId, doc.id);
    return doc;
  });
}

// 同步网络来源时更新已有文档：内容没变只更新版本号，变了就换文件并重新索引
export async function updateRemoteDocument(
  kbId: string, docId: string, name: string, buf: Buffer, remote: RemoteDocInfo,
): Promise<"updated" | "unchanged"> {
  if (buf.length === 0) throw new ParseError(`「${name}」是空的`);
  if (buf.length > MAX_DOC_BYTES) throw new ParseError(`「${name}」超过 ${MAX_DOC_BYTES / 1024 / 1024}MB`);
  await parseDocument(name, buf);

  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    const doc = meta.docs.find((d) => d.id === docId);
    if (!doc) throw new ParseError("文档已被删除");
    if (doc.sha256 === sha256) {
      if (doc.status === "error" || doc.status === "pending") {
        // 上次索引失败但内容没变：重新排队再试一次
        Object.assign(doc, { status: "pending" as const, progress: undefined, error: undefined });
        await writeMeta(meta);
        enqueue(kbId, docId);
        return "updated";
      }
      Object.assign(doc, { remoteVersion: remote.remoteVersion });
      await writeMeta(meta);
      return "unchanged";
    }
    Object.assign(doc, {
      name: name.slice(0, 200), size: buf.length, sha256,
      remoteVersion: remote.remoteVersion,
      ...(remote.url ? { url: remote.url } : {}),
      status: "pending" as const, progress: undefined, error: undefined,
    });
    await saveDocFile(kbId, docId, buf);
    await writeMeta(meta);
    enqueue(kbId, docId);
    return "updated";
  });
}

// 移除某个来源下已经不在远端的文档
export async function removeDocsOfSource(kbId: string, sourceId: string, keepRemoteIds: Set<string>) {
  const meta = await readMeta(kbId);
  const stale = meta.docs.filter((d) => d.sourceId === sourceId && !keepRemoteIds.has(d.remoteId ?? ""));
  for (const d of stale) await removeDocument(kbId, d.id);
  return stale.length;
}

export async function removeDocument(kbId: string, docId: string) {
  await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    meta.docs = meta.docs.filter((d) => d.id !== docId);
    const index = await loadIndex(kbId);
    const dim = index.dim;
    const keep = index.chunks.map((c, i) => [c, i] as const).filter(([c]) => c.docId !== docId);
    const vectors = new Float32Array(keep.length * dim);
    keep.forEach(([, i], k) => vectors.set(index.vectors.subarray(i * dim, (i + 1) * dim), k * dim));
    await writeIndex(kbId, { chunks: keep.map(([c]) => c), vectors, dim });
    await writeMeta(meta);
    await removeDocFile(kbId, docId);
  });
}

// 重建整个知识库的索引（换了向量模型或索引损坏时用）
export async function reindexKb(kbId: string) {
  await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    meta.dim = 0;
    for (const d of meta.docs) Object.assign(d, { status: "pending", chunkCount: 0, error: undefined, progress: undefined });
    await writeIndex(kbId, { chunks: [], vectors: new Float32Array(0), dim: 0 });
    await writeMeta(meta);
    for (const d of meta.docs) enqueue(kbId, d.id);
  });
}

// 服务重启后，把上次没跑完的文档重新排队
export async function resumePending(metas: KbMeta[]) {
  for (const m of metas) {
    for (const d of m.docs) {
      if (d.status === "pending" || d.status === "indexing") enqueue(m.id, d.id);
    }
  }
}

// ==================== 检索 ====================

export interface SearchHit {
  docId: string;
  docName: string;
  page?: number;
  text: string;
  score: number;
}

export async function searchKb(kbId: string, query: string, topK = config.kb.topK): Promise<SearchHit[]> {
  const meta = await readMeta(kbId);
  const index = await loadIndex(kbId);
  if (index.chunks.length === 0 || index.dim === 0) return [];

  const q = await embedQuery(meta.embedModel, query);
  if (q.length !== index.dim) throw new EmbedError("查询向量维度与索引不一致，请重建索引");

  const { vectors, dim, chunks } = index;
  const scores = new Float32Array(chunks.length);
  for (let i = 0; i < chunks.length; i++) {
    let s = 0;
    const off = i * dim;
    for (let j = 0; j < dim; j++) s += vectors[off + j] * q[j];
    scores[i] = s;
  }

  const order = Array.from(scores.keys()).sort((a, b) => scores[b] - scores[a]);
  const names = new Map(meta.docs.map((d) => [d.id, d.name]));
  const hits: SearchHit[] = [];
  const floor = Math.max(config.kb.minScore, (order.length ? scores[order[0]] : 0) - config.kb.relativeMargin);
  for (const i of order) {
    if (hits.length >= topK || scores[i] < floor) break;
    const c = chunks[i];
    const docName = names.get(c.docId);
    if (!docName) continue;
    hits.push({ docId: c.docId, docName, page: c.page, text: c.text, score: scores[i] });
  }
  return hits;
}
