import { promises as fs } from "fs";
import path from "path";

export type Role = "user" | "assistant" | "system" | "tool";
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export interface Attachment {
  id: string;           // 存储文件名，形如 a1b2c3d4e5f6.png
  name: string;         // 用户上传时的原始文件名
  kind: "image" | "text";
  mime: string;
  size: number;
}

export type Message = {
  role: Role;
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  reasoning?: string;   // 只用于回显，发给模型前会去掉
  attachments?: Attachment[];  // 只在 user 消息上，发给模型前会转换成多模态内容
  citations?: Citation[];      // 只在最终 assistant 回复上，记录本轮检索到的知识库片段
  steps?: string[];            // 工具步骤摘要，只用于展示
  notices?: string[];          // 提示信息（如知识库检索失败），只用于展示
  error?: string;              // 本轮生成失败时的原因，只用于展示
};

// 知识库检索命中的片段，回复里的 [n] 对应 citations[n-1]
export interface Citation {
  n: number;
  docId: string;
  docName: string;
  page?: number;
  text: string;
  score: number;
}

export interface Session {
  id: string;
  title: string;
  model?: string;
  kbId?: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
}

export interface SessionSummary {
  id: string;
  title: string;
  model?: string;
  kbId?: string;
  updatedAt: number;
}

export interface DisplayMessage {
  role: "user" | "bot";
  content: string;
  reasoning?: string;
  attachments?: Attachment[];
  citations?: Citation[];
  steps?: string[];
  notices?: string[];
  error?: string;
}

const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR ?? "./data/sessions");

// 会话 id 直接作为文件名，只允许安全字符，防止路径穿越
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FILE_ID_RE = /^[a-f0-9]{12,32}\.[a-z0-9]{1,8}$/;

export function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && ID_RE.test(id);
}

export function isValidFileId(id: unknown): id is string {
  return typeof id === "string" && FILE_ID_RE.test(id);
}

// 附件目录：data/sessions/files/<sessionId>/
export function sessionFilesDir(sessionId: string) {
  return path.join(SESSIONS_DIR, "files", sessionId);
}

function filePath(id: string) {
  return path.join(SESSIONS_DIR, `${id}.json`);
}

// 缓存 Promise 而不是结果，保证同一会话并发加载时拿到的是同一个对象
const cache = new Map<string, Promise<Session>>();

async function loadSession(id: string): Promise<Session> {
  try {
    return JSON.parse(await fs.readFile(filePath(id), "utf8")) as Session;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    const now = Date.now();
    return { id, title: "", createdAt: now, updatedAt: now, messages: [] };
  }
}

export function getSession(id: string): Promise<Session> {
  let p = cache.get(id);
  if (!p) {
    p = loadSession(id);
    p.catch(() => cache.delete(id));
    cache.set(id, p);
  }
  return p;
}

// 同一会话的写入串行执行，避免两次写入交错
const writeChains = new Map<string, Promise<void>>();

export function saveSession(session: Session): Promise<void> {
  // 既没消息也没挂知识库的空会话不落盘，避免点了「新建对话」就留下空文件
  if (session.messages.length === 0 && !session.kbId) return Promise.resolve();
  const prev = writeChains.get(session.id) ?? Promise.resolve();
  const next = prev.then(async () => {
    await fs.mkdir(SESSIONS_DIR, { recursive: true });
    const file = filePath(session.id);
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(session, null, 2), "utf8");
    await fs.rename(tmp, file);
  });
  const chained = next.catch(() => {});
  writeChains.set(session.id, chained);
  void chained.then(() => {
    if (writeChains.get(session.id) === chained) writeChains.delete(session.id);
  });
  return next;
}

export async function listSessions(): Promise<SessionSummary[]> {
  let files: string[];
  try {
    files = await fs.readdir(SESSIONS_DIR);
  } catch {
    return [];
  }
  const items = await Promise.all(
    files
      .filter((f) => f.endsWith(".json"))
      .map(async (f): Promise<SessionSummary | null> => {
        try {
          const s = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, f), "utf8")) as Session;
          return { id: s.id, title: s.title, model: s.model, kbId: s.kbId, updatedAt: s.updatedAt };
        } catch {
          return null;
        }
      })
  );
  return items
    .filter((s): s is SessionSummary => s !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteSession(id: string): Promise<void> {
  cache.delete(id);
  await fs.rm(filePath(id), { force: true });
  await fs.rm(sessionFilesDir(id), { recursive: true, force: true });
}

export function makeTitle(input: string): string {
  const line = input.trim().replace(/\s+/g, " ");
  return line.length > 30 ? line.slice(0, 30) + "…" : line;
}

// 把存储的模型消息转成前端展示用的消息：
// 跳过工具调用的中间轮次，把同一轮里多次的思考过程合并到最终回复上
export function toDisplay(messages: Message[]): DisplayMessage[] {
  const out: DisplayMessage[] = [];
  let reasoning = "";
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content, ...(m.attachments?.length ? { attachments: m.attachments } : {}) });
      reasoning = "";
    } else if (m.role === "assistant") {
      if (m.reasoning) reasoning += m.reasoning;
      if (!m.tool_calls?.length && (m.content || m.error || m.notices?.length)) {
        out.push({
          role: "bot",
          content: m.content,
          ...(reasoning ? { reasoning } : {}),
          ...(m.citations?.length ? { citations: m.citations } : {}),
          ...(m.steps?.length ? { steps: m.steps } : {}),
          ...(m.notices?.length ? { notices: m.notices } : {}),
          ...(m.error ? { error: m.error } : {}),
        });
        reasoning = "";
      }
    }
  }
  return out;
}
