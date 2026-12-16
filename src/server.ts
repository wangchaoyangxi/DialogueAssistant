import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { chat, pendingConfirms } from "./chatbot";
import config from "./config";
import { listSessions, getSession, deleteSession, isValidSessionId, toDisplay } from "./sessions";
import {
  saveUpload, readAttachment, resolveAttachments, mimeOf, UploadError,
  MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE,
} from "./attachments";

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
  return c.json({ id: s.id, title: s.title, model: s.model, messages: toDisplay(s.messages) });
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

serve({ fetch: app.fetch, port: config.server.port }, () => {
  console.log(`服务启动: http://localhost:${config.server.port}`);
});
