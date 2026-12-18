import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { chat, pendingConfirms } from "./chatbot";
import config from "./config";
import { listSessions, getSession, saveSession, deleteSession, isValidSessionId, toDisplay } from "./sessions";
import {
  saveUpload, readAttachment, resolveAttachments, mimeOf, UploadError,
  MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE,
} from "./attachments";
import {
  addDocument, removeDocument, reindexKb, resumePending, searchKb, ParseError, EmbedError, MAX_DOC_BYTES,
} from "./kb";
import {
  listKbs, createKb, deleteKb, readMeta, writeMeta, withKbLock, isValidKbId, isValidDocId,
} from "./kb/store";
import { addSource, syncSource, removeSource, resetStuckSources } from "./kb/sync";
import { RemoteError } from "./kb/remote";

const app = new Hono();

app.use("/*", serveStatic({ root: "./public" }));

// 正在生成中的会话，同一会话同时只允许一个请求，避免历史交错
const busySessions = new Set<string>();

app.post("/api/chat", async (c) => {
  const { message, sessionId, model, location, attachments: rawAttachments, webSearch, regenerate } = await c.req.json();
  if (!isValidSessionId(sessionId)) return c.json({ error: "无效的会话 ID" }, 400);
  const isRegen = regenerate === true;
  const text = typeof message === "string" ? message : "";
  const hasFiles = Array.isArray(rawAttachments) && rawAttachments.length > 0;
  if (!isRegen && !text.trim() && !hasFiles) return c.json({ error: "消息不能为空" }, 400);
  if (busySessions.has(sessionId)) return c.json({ error: "该会话正在生成中，请稍后再试" }, 409);

  let attachments;
  try {
    attachments = isRegen ? [] : await resolveAttachments(sessionId, rawAttachments);
  } catch (e) {
    if (e instanceof UploadError) return c.json({ error: e.message }, 400);
    throw e;
  }
  busySessions.add(sessionId);

  return streamSSE(c, async (stream) => {
    // 前端点「停止」或断开连接时中止模型请求
    const controller = new AbortController();
    stream.onAbort(() => controller.abort());

    // 每个事件 JSON 序列化成单行，避免文本里的换行被 SSE 拆行
    const send = (event: object) => stream.writeSSE({ data: JSON.stringify(event) });

    try {
      const events = chat(sessionId, text, {
        model, location, attachments, webSearch: webSearch === true, regenerate: isRegen, signal: controller.signal,
      });
      for await (const event of events) {
        await send(event);
      }
      await send({ type: "done" });
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[chat error]", msg);
      await send({ type: "error", message: msg });
      await send({ type: "done" });
    } finally {
      busySessions.delete(sessionId);
    }
  });
});

// ==================== 文件上传 ====================

app.post(
  "/api/sessions/:id/files",
  bodyLimit({
    maxSize: MAX_FILE_BYTES * MAX_FILES_PER_MESSAGE + 1024 * 1024,
    onError: (c) => c.json({ error: "上传内容过大" }, 413),
  }),
  async (c) => {
    const id = c.req.param("id");
    if (!isValidSessionId(id)) return c.json({ error: "无效的会话 ID" }, 400);

    const body = await c.req.parseBody({ all: true });
    const raw = body["files"];
    const files = (Array.isArray(raw) ? raw : [raw]).filter((f): f is File => f instanceof File);
    if (files.length === 0) return c.json({ error: "没有收到文件" }, 400);
    if (files.length > MAX_FILES_PER_MESSAGE) return c.json({ error: `一次最多上传 ${MAX_FILES_PER_MESSAGE} 个文件` }, 400);

    try {
      const attachments = [];
      for (const f of files) attachments.push(await saveUpload(id, f));
      return c.json({ attachments });
    } catch (e) {
      if (e instanceof UploadError) return c.json({ error: e.message }, 400);
      throw e;
    }
  }
);

app.get("/api/sessions/:id/files/:fileId", async (c) => {
  const id = c.req.param("id");
  const fileId = c.req.param("fileId");
  if (!isValidSessionId(id)) return c.json({ error: "无效的会话 ID" }, 400);
  const buf = await readAttachment(id, fileId);
  if (!buf) return c.json({ error: "文件不存在" }, 404);
  return c.body(new Uint8Array(buf), 200, {
    "content-type": mimeOf(fileId),
    "cache-control": "private, max-age=86400",
    "x-content-type-options": "nosniff",
  });
});

// ==================== 会话管理 ====================

app.get("/api/sessions", async (c) => c.json({ sessions: await listSessions() }));

app.get("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidSessionId(id)) return c.json({ error: "无效的会话 ID" }, 400);
  const s = await getSession(id);
  return c.json({ id: s.id, title: s.title, model: s.model, kbId: s.kbId, messages: toDisplay(s.messages) });
});

// 给会话挂上或取消知识库（kbId 传 null 表示取消）
app.put("/api/sessions/:id/kb", async (c) => {
  const id = c.req.param("id");
  if (!isValidSessionId(id)) return c.json({ error: "无效的会话 ID" }, 400);
  if (busySessions.has(id)) return c.json({ error: "该会话正在生成中，请稍后再切换知识库" }, 409);
  const { kbId } = await c.req.json<{ kbId: string | null }>();
  if (kbId !== null && !isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  if (kbId && !(await readMeta(kbId).catch(() => null))) return c.json({ error: "知识库不存在" }, 404);
  const s = await getSession(id);
  if (kbId) s.kbId = kbId;
  else delete s.kbId;
  s.updatedAt = Date.now();
  await saveSession(s);
  return c.json({ ok: true, kbId: s.kbId ?? null });
});

app.delete("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidSessionId(id)) return c.json({ error: "无效的会话 ID" }, 400);
  if (busySessions.has(id)) return c.json({ error: "该会话正在生成中，不能删除" }, 409);
  await deleteSession(id);
  return c.json({ ok: true });
});

// 本地 Ollama 已安装的模型列表，Ollama 未启动时返回空数组
app.get("/api/ollama/models", async (c) => {
  try {
    const res = await fetch(`${config.ollama.baseURL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return c.json({ models: [] });
    const data = await res.json() as { models?: Array<{ name: string }> };
    return c.json({
      models: (data.models ?? []).map((m) => ({ id: `ollama/${m.name}`, name: `🦙 ${m.name}（本地）` })),
    });
  } catch {
    return c.json({ models: [] });
  }
});

// 用户确认/拒绝文件操作
app.post("/api/confirm/:id", async (c) => {
  const id = c.req.param("id");
  const { approved } = await c.req.json<{ approved: boolean }>();
  const resolve = pendingConfirms.get(id);
  if (!resolve) return c.json({ ok: false, error: "not found" }, 404);
  resolve(approved);
  return c.json({ ok: true });
});

// ==================== 知识库 ====================

app.get("/api/kb", async (c) => c.json({ kbs: await listKbs(), embedModel: config.kb.embedModel }));

app.post("/api/kb", async (c) => {
  const { name } = await c.req.json<{ name?: string }>();
  const n = typeof name === "string" ? name.trim().slice(0, 60) : "";
  if (!n) return c.json({ error: "知识库名称不能为空" }, 400);
  return c.json({ kb: await createKb(n, config.kb.embedModel) });
});

app.get("/api/kb/:kbId", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  const meta = await readMeta(kbId).catch(() => null);
  if (!meta) return c.json({ error: "知识库不存在" }, 404);
  return c.json({ kb: meta });
});

app.patch("/api/kb/:kbId", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  const { name } = await c.req.json<{ name?: string }>();
  const n = typeof name === "string" ? name.trim().slice(0, 60) : "";
  if (!n) return c.json({ error: "知识库名称不能为空" }, 400);
  const kb = await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId).catch(() => null);
    if (!meta) return null;
    meta.name = n;
    await writeMeta(meta);
    return meta;
  });
  if (!kb) return c.json({ error: "知识库不存在" }, 404);
  return c.json({ kb });
});

app.delete("/api/kb/:kbId", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  await withKbLock(kbId, () => deleteKb(kbId));
  return c.json({ ok: true });
});

app.post(
  "/api/kb/:kbId/docs",
  bodyLimit({
    maxSize: MAX_DOC_BYTES * 10 + 1024 * 1024,
    onError: (c) => c.json({ error: "上传内容过大" }, 413),
  }),
  async (c) => {
    const kbId = c.req.param("kbId");
    if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
    if (!(await readMeta(kbId).catch(() => null))) return c.json({ error: "知识库不存在" }, 404);

    const body = await c.req.parseBody({ all: true });
    const raw = body["files"];
    const files = (Array.isArray(raw) ? raw : [raw]).filter((f): f is File => f instanceof File);
    if (files.length === 0) return c.json({ error: "没有收到文件" }, 400);
    if (files.length > 10) return c.json({ error: "一次最多上传 10 个文件" }, 400);

    // 逐个处理，一个失败不影响其他文件
    const results = [];
    for (const f of files) {
      try {
        results.push({ name: f.name, doc: await addDocument(kbId, f.name, Buffer.from(await f.arrayBuffer())) });
      } catch (e) {
        if (!(e instanceof ParseError)) console.error("[kb upload]", e);
        results.push({ name: f.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return c.json({ results });
  }
);

app.delete("/api/kb/:kbId/docs/:docId", async (c) => {
  const { kbId, docId } = c.req.param();
  if (!isValidKbId(kbId) || !isValidDocId(docId)) return c.json({ error: "无效的 ID" }, 400);
  await removeDocument(kbId, docId);
  return c.json({ ok: true });
});

app.post("/api/kb/:kbId/reindex", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  await reindexKb(kbId);
  return c.json({ ok: true });
});

// ==================== 网络来源 ====================

app.post("/api/kb/:kbId/sources", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  if (!(await readMeta(kbId).catch(() => null))) return c.json({ error: "知识库不存在" }, 404);
  const { link, name } = await c.req.json<{ link?: string; name?: string }>();
  if (typeof link !== "string") return c.json({ error: "链接不能为空" }, 400);
  try {
    const source = await addSource(kbId, link, typeof name === "string" ? name : undefined);
    return c.json({ source });
  } catch (e) {
    if (e instanceof RemoteError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

app.post("/api/kb/:kbId/sources/:sourceId/sync", async (c) => {
  const { kbId, sourceId } = c.req.param();
  if (!isValidKbId(kbId) || !isValidDocId(sourceId)) return c.json({ error: "无效的 ID" }, 400);
  const meta = await readMeta(kbId).catch(() => null);
  if (!meta?.sources?.some((s) => s.id === sourceId)) return c.json({ error: "来源不存在" }, 404);
  void syncSource(kbId, sourceId);
  return c.json({ ok: true });
});

app.delete("/api/kb/:kbId/sources/:sourceId", async (c) => {
  const { kbId, sourceId } = c.req.param();
  if (!isValidKbId(kbId) || !isValidDocId(sourceId)) return c.json({ error: "无效的 ID" }, 400);
  await removeSource(kbId, sourceId);
  return c.json({ ok: true });
});

// 直接检索，用于在知识库页面里试搜
app.post("/api/kb/:kbId/search", async (c) => {
  const kbId = c.req.param("kbId");
  if (!isValidKbId(kbId)) return c.json({ error: "无效的知识库 ID" }, 400);
  const { query } = await c.req.json<{ query?: string }>();
  if (typeof query !== "string" || !query.trim()) return c.json({ error: "检索内容不能为空" }, 400);
  try {
    return c.json({ hits: await searchKb(kbId, query.trim()) });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, e instanceof EmbedError ? 503 : 500);
  }
});

serve({ fetch: app.fetch, port: config.server.port, hostname: config.server.host }, () => {
  const shown = config.server.host === "0.0.0.0" ? "localhost" : config.server.host;
  console.log(`服务启动: http://${shown}:${config.server.port}`);
  if (config.server.host !== "127.0.0.1" && config.server.host !== "localhost") {
    console.warn(`[警告] 服务监听在 ${config.server.host}，局域网内其他设备也能访问，包括文件读写和知识库。`);
  }
  // 把上次服务退出时还没索引完的文档重新排队
  void listKbs().then(async (metas) => {
    await resetStuckSources(metas);
    await resumePending(metas);
  }).catch((e) => console.error("[kb resume]", e));
});
