import config from "../config";
import { fetchPublicPage, htmlToText } from "../web";
import type { SourceType } from "./store";

export class RemoteError extends Error {}

// 在远端发现的一篇文档（还没下载正文）
export interface RemoteDocMeta {
  remoteId: string;
  title: string;
  version: string;
  url?: string;
  supported: boolean;
  // 不支持时给用户看的原因，例如「飞书表格」
  reason?: string;
  // 各适配器自用的附加信息，不落盘
  token?: string;
}

export interface Adapter {
  // 链接对应的单篇文档名；整库来源返回 null
  single: boolean;
  name: string;
  list(): Promise<RemoteDocMeta[]>;
  fetch(meta: RemoteDocMeta): Promise<{ text: string; title?: string; version?: string }>;
}

export function detectType(link: string): SourceType | null {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "yuque.com" || host.endsWith(".yuque.com")) return "yuque";
  if (host === "notion.so" || host.endsWith(".notion.so") || host.endsWith(".notion.site")) return "notion";
  if (/(^|\.)(feishu\.cn|larksuite\.com|feishu\.net)$/.test(host)) return "feishu";
  return "web";
}

export function createAdapter(type: SourceType, link: string): Adapter {
  switch (type) {
    case "feishu":
      return feishuAdapter(link);
    case "notion":
      return notionAdapter(link);
    case "yuque":
      return yuqueAdapter(link);
    case "web":
      return webAdapter(link);
  }
}

function describeFetchError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError" || e.name === "AbortError") return "请求超时";
    const cause = (e as Error & { cause?: { code?: string } }).cause;
    if (cause?.code) return `网络错误（${cause.code}）`;
    return e.message;
  }
  return String(e);
}

const cleanTitle = (s: string) => s.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200) || "未命名文档";
const asText = (s: string) => `${legalFileName(cleanTitle(s))}.md`;
const legalFileName = (s: string) => s.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "未命名文档";

// ==================== 飞书 ====================

interface FeishuRef {
  base: string;
  kind: "docx" | "wiki" | "wikiSpace" | "other";
  token: string;
}

function parseFeishuLink(link: string): FeishuRef {
  const u = new URL(link.trim());
  const host = u.hostname.toLowerCase();
  const base = config.remote.feishu.baseURL ||
    (host.endsWith(".larksuite.com") || host === "larksuite.com" ? "https://open.larksuite.com" : "https://open.feishu.cn");
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] === "wiki" && parts[1] === "space" && parts[2]) return { base, kind: "wikiSpace", token: parts[2] };
  if (parts[0] === "wiki" && parts[1]) return { base, kind: "wiki", token: parts[1] };
  if (parts[0] === "docx" && parts[1]) return { base, kind: "docx", token: parts[1] };
  if (["docs", "sheets", "base", "file", "mindnotes", "slides", "drive"].includes(parts[0] ?? "")) {
    return { base, kind: "other", token: parts[1] ?? "" };
  }
  throw new RemoteError("无法识别这个飞书链接，支持文档（/docx/）、知识库节点（/wiki/）和整个知识空间（/wiki/space/）");
}

const feishuTokens = new Map<string, { token: string; expiresAt: number }>();

function feishuError(data: { code?: number; msg?: string }, label: string): RemoteError {
  const code = data.code;
  const msg = data.msg || `错误码 ${code}`;
  let hint = "";
  if (code === 10003 || code === 10014 || code === 99991663 || code === 99991661) {
    hint = "（请检查 FEISHU_APP_ID / FEISHU_APP_SECRET 是否正确，应用是否已创建版本并发布）";
  } else if (code === 131006 || code === 1770032 || code === 99991672 || code === 99991679 || /permission|forbidden|access denied|scope|权限/i.test(msg)) {
    hint = "（请在飞书开放平台给应用开通云文档/知识库的只读权限，并在对应文档或知识库的「… → 添加协作者/添加应用」里把应用加进去）";
  } else if (code === 131005 || code === 1770002 || code === 1770003) {
    hint = "（文档不存在、已删除，或应用还没有被添加为协作者）";
  } else if (code === 131021) {
    hint = "（知识空间不存在，或应用不是该知识空间的成员）";
  }
  return new RemoteError(`${label}失败：${msg}${hint}`);
}

async function feishuToken(base: string): Promise<string> {
  const { appId, appSecret } = config.remote.feishu;
  if (!appId || !appSecret) throw new RemoteError("未配置飞书应用凭据：请在 .env 里填写 FEISHU_APP_ID 和 FEISHU_APP_SECRET，然后重启服务");
  const cached = feishuTokens.get(base);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  let res: Response;
  try {
    res = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new RemoteError(`连接飞书失败：${describeFetchError(e)}`);
  }
  const data = await res.json().catch(() => ({})) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
  if (data.code !== 0 || !data.tenant_access_token) throw feishuError(data, "飞书获取应用凭证");
  feishuTokens.set(base, { token: data.tenant_access_token, expiresAt: Date.now() + (data.expire ?? 7200) * 1000 });
  return data.tenant_access_token;
}

interface FeishuNode {
  node_token: string;
  obj_token: string;
  obj_type: string;
  title: string;
  has_child?: boolean;
  obj_edit_time?: string;
  space_id?: string;
}

const FEISHU_UNSUPPORTED: Record<string, string> = {
  doc: "旧版文档",
  sheet: "表格",
  bitable: "多维表格",
  mindnote: "思维导图",
  file: "云盘文件",
  slides: "幻灯片",
};

function feishuMetaFromNode(n: FeishuNode): RemoteDocMeta {
  const supported = n.obj_type === "docx";
  return {
    remoteId: `node:${n.node_token}`,
    title: cleanTitle(n.title),
    version: n.obj_edit_time ?? "",
    supported,
    reason: supported ? undefined : `飞书${FEISHU_UNSUPPORTED[n.obj_type] ?? n.obj_type}暂不支持`,
    token: n.obj_token,
  };
}

function feishuAdapter(link: string): Adapter {
  const ref = parseFeishuLink(link);
  const api = async <T>(pathname: string, label: string): Promise<T> => {
    const token = await feishuToken(ref.base);
    let res: Response;
    try {
      res = await fetch(`${ref.base}${pathname}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new RemoteError(`${label}失败：${describeFetchError(e)}`);
    }
    const data = await res.json().catch(() => ({ code: -1, msg: `HTTP ${res.status}` })) as { code?: number; msg?: string; data?: T };
    if (data.code !== 0) throw feishuError(data, label);
    return data.data as T;
  };

  if (ref.kind === "other") {
    throw new RemoteError("暂不支持这种飞书链接类型，目前支持新版文档（/docx/）、知识库节点（/wiki/）和整个知识空间（/wiki/space/）");
  }
  let name = ref.kind === "wikiSpace" ? "飞书知识空间" : "飞书文档";
  const single = ref.kind !== "wikiSpace";

  return {
    get single() { return single; },
    get name() { return name; },
    async list() {
      if (ref.kind === "docx") {
        const d = await api<{ document: { title: string; revision_id: number } }>(
          `/open-apis/docx/v1/documents/${encodeURIComponent(ref.token)}`, "读取飞书文档信息",
        );
        name = cleanTitle(d.document.title);
        return [{
          remoteId: `docx:${ref.token}`, title: name, version: String(d.document.revision_id),
          supported: true, token: ref.token,
        }];
      }
      if (ref.kind === "wiki") {
        const d = await api<{ node: FeishuNode }>(
          `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(ref.token)}`, "读取飞书知识库节点",
        );
        const meta = feishuMetaFromNode(d.node);
        name = meta.title;
        return [meta];
      }
      // 整个知识空间：先列顶层节点，再对 has_child 的节点递归列子节点
      const seen = new Map<string, FeishuNode>();
      const queue: (string | undefined)[] = [undefined];
      while (queue.length) {
        const parent = queue.shift();
        let pageToken: string | undefined;
        do {
          const qs = new URLSearchParams({ page_size: "50" });
          if (parent) qs.set("parent_node_token", parent);
          if (pageToken) qs.set("page_token", pageToken);
          const d = await api<{ items?: FeishuNode[]; has_more?: boolean; page_token?: string }>(
            `/open-apis/wiki/v2/spaces/${encodeURIComponent(ref.token)}/nodes?${qs}`, "读取飞书知识空间节点列表",
          );
          for (const n of d.items ?? []) {
            if (!seen.has(n.node_token)) {
              seen.set(n.node_token, n);
              if (n.has_child) queue.push(n.node_token);
            }
          }
          pageToken = d.has_more ? d.page_token : undefined;
        } while (pageToken);
      }
      if (seen.size === 0) throw new RemoteError("这个知识空间里没有可见的节点（确认应用已被加入该知识空间）");
      const list = [...seen.values()].map(feishuMetaFromNode);
      name = "飞书知识空间";
      return list;
    },
    async fetch(meta) {
      if (!meta.token) throw new RemoteError("缺少文档标识");
      const d = await api<{ content: string }>(
        `/open-apis/docx/v1/documents/${encodeURIComponent(meta.token)}/raw_content`, "读取飞书文档正文",
      );
      if (!d.content?.trim()) throw new RemoteError("文档是空的");
      return { text: d.content };
    },
  };
}

// ==================== Notion ====================

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-12-01";

function notionIdFromLink(link: string): string {
  const raw = link.trim();
  const bare = raw.replace(/-/g, "");
  if (/^[0-9a-f]{32}$/i.test(bare)) return bare.toLowerCase();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RemoteError("无效的 Notion 链接");
  }
  const host = u.hostname.toLowerCase();
  if (!(host === "notion.so" || host.endsWith(".notion.so") || host.endsWith(".notion.site"))) {
    throw new RemoteError("无法识别这个 Notion 链接");
  }
  const segs = u.pathname.split("/").filter(Boolean);
  const last = decodeURIComponent(segs[segs.length - 1] ?? "");
  const m = /([0-9a-f]{32})$/i.exec(last.replace(/-/g, ""));
  if (!m) throw new RemoteError("链接里找不到页面 ID，请直接用浏览器地址栏里的 Notion 页面链接");
  return m[1].toLowerCase();
}

interface NotionPage {
  id: string;
  url?: string;
  last_edited_time?: string;
  archived?: boolean;
  in_trash?: boolean;
  properties?: Record<string, { type?: string; title?: { plain_text?: string }[] }>;
  title?: { plain_text?: string }[];
}

function notionTitle(p: NotionPage): string {
  for (const prop of Object.values(p.properties ?? {})) {
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const t = prop.title.map((x) => x.plain_text ?? "").join("");
      if (t.trim()) return cleanTitle(t);
    }
  }
  if (Array.isArray(p.title)) {
    const t = p.title.map((x) => x.plain_text ?? "").join("");
    if (t.trim()) return cleanTitle(t);
  }
  return "未命名页面";
}

function notionAdapter(link: string): Adapter {
  const pageId = notionIdFromLink(link);
  let name = "Notion 页面";

  async function notion<T>(pathname: string, label: string): Promise<T> {
    const token = config.remote.notion.token;
    if (!token) throw new RemoteError("未配置 Notion 令牌：请在 .env 里填写 NOTION_TOKEN，然后重启服务");
    let res: Response;
    try {
      res = await fetch(`${NOTION_API}${pathname}`, {
        headers: { authorization: `Bearer ${token}`, "notion-version": NOTION_VERSION },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new RemoteError(`${label}失败：${describeFetchError(e)}`);
    }
    const data = await res.json().catch(() => ({})) as { code?: string; message?: string };
    if (!res.ok) {
      let hint = "";
      if (res.status === 401) hint = "（检查 NOTION_TOKEN 是否正确）";
      else if (res.status === 404) hint = "（页面不存在，或还没有在 Notion 页面右上角「连接 / Connections」里把这个集成加进去）";
      throw new RemoteError(`${label}失败：${data.message ?? data.code ?? `HTTP ${res.status}`}${hint}`);
    }
    return data as T;
  }

  return {
    get single() { return true; },
    get name() { return name; },
    async list() {
      const p = await notion<NotionPage>(`/pages/${pageId}`, "读取 Notion 页面信息");
      if (p.archived || p.in_trash) throw new RemoteError("这个 Notion 页面在回收站里");
      name = notionTitle(p);
      return [{
        remoteId: pageId, title: name, version: p.last_edited_time ?? "",
        url: p.url, supported: true, token: pageId,
      }];
    },
    async fetch(meta) {
      const d = await notion<{ markdown?: string; truncated?: boolean; unknown_block_ids?: string[] }>(
        `/pages/${meta.token}/markdown?markdown_version=v2`, "读取 Notion 页面正文",
      );
      let md = d.markdown ?? "";
      // 被截断或因权限没取到的子块，按文档建议把块 ID 再查一次，取不到就跳过
      for (const id of (d.unknown_block_ids ?? []).slice(0, 30)) {
        try {
          const sub = await notion<{ markdown?: string }>(`/pages/${id}/markdown?markdown_version=v2`, "读取 Notion 子块");
          if (sub.markdown?.trim()) md += `\n\n${sub.markdown}`;
        } catch { /* 权限不足的子块拿不到，忽略 */ }
      }
      if (!md.trim()) throw new RemoteError("页面是空的");
      return { text: md, title: meta.title };
    },
  };
}

// ==================== 语雀 ====================

const YUQUE_API = "https://www.yuque.com/api/v2";

interface YuqueDoc {
  id: number | string;
  slug?: string;
  title?: string;
  content_updated_at?: string;
  format?: string;
  body?: string;
  body_html?: string;
  body_lake?: string;
}

function yuqueAdapter(link: string): Adapter {
  const u = new URL(link.trim());
  const segs = u.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (segs.length < 2) throw new RemoteError("无法识别这个语雀链接，支持知识库（/用户或团队/知识库）和单篇文档（/用户或团队/知识库/文档）");
  const [login, book, docSlug] = segs;
  const single = Boolean(docSlug);
  let name = single ? "语雀文档" : `语雀知识库 ${book}`;
  const bookPath = `/repos/${encodeURIComponent(login)}/${encodeURIComponent(book)}`;

  async function yuque<T>(pathname: string, label: string): Promise<T> {
    const token = config.remote.yuque.token;
    if (!token) throw new RemoteError("未配置语雀令牌：请在 .env 里填写 YUQUE_TOKEN，然后重启服务");
    let res: Response;
    try {
      res = await fetch(`${YUQUE_API}${pathname}`, {
        headers: { "x-auth-token": token, "user-agent": "DialogueAssistant" },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new RemoteError(`${label}失败：${describeFetchError(e)}`);
    }
    const data = await res.json().catch(() => ({})) as { message?: string };
    if (!res.ok) {
      let hint = "";
      if (res.status === 401) hint = "（检查 YUQUE_TOKEN 是否正确；语雀的 API 令牌需要账号是超级会员才能使用）";
      else if (res.status === 403) hint = "（令牌有效，但没有访问这个知识库的权限）";
      else if (res.status === 404) hint = "（链接里的用户名、知识库或文档不存在）";
      throw new RemoteError(`${label}失败：${data.message ?? `HTTP ${res.status}`}${hint}`);
    }
    return data as T;
  }

  const metaOf = (d: YuqueDoc): RemoteDocMeta => ({
    remoteId: String(d.id), title: cleanTitle(d.title ?? "未命名文档"),
    version: d.content_updated_at ?? "", supported: true, token: String(d.id),
  });

  return {
    get single() { return single; },
    get name() { return name; },
    async list() {
      if (single) {
        const d = await yuque<{ data: YuqueDoc }>(`${bookPath}/docs/${encodeURIComponent(docSlug)}`, "读取语雀文档信息");
        name = cleanTitle(d.data.title ?? name);
        return [metaOf(d.data)];
      }
      const all: YuqueDoc[] = [];
      for (let offset = 0; ; offset += 100) {
        const d = await yuque<{ data: YuqueDoc[] }>(`${bookPath}/docs?offset=${offset}&limit=100`, "读取语雀知识库目录");
        const items = Array.isArray(d.data) ? d.data : [];
        all.push(...items);
        if (items.length < 100) break;
      }
      if (all.length === 0) throw new RemoteError("这个语雀知识库里没有文档");
      return all.map(metaOf);
    },
    async fetch(meta) {
      const d = await yuque<{ data: YuqueDoc }>(`/repos/docs/${encodeURIComponent(meta.token ?? meta.remoteId)}`, "读取语雀文档正文");
      const doc = d.data;
      let text: string;
      if (doc.format === "markdown" && doc.body) text = doc.body;
      else if (doc.format === "lake") text = doc.body_html ? htmlToText(doc.body_html) : (doc.body_lake ?? doc.body ?? "");
      else if (doc.format === "html") text = htmlToText(doc.body_html ?? doc.body ?? "");
      else text = doc.body || (doc.body_html ? htmlToText(doc.body_html) : "") || doc.body_lake || "";
      if (!text.trim()) throw new RemoteError("文档没有可提取的文字（可能是表格或纯图片文档）");
      return { text };
    },
  };
}

// ==================== 普通网页 ====================

function webAdapter(link: string): Adapter {
  return {
    single: true,
    name: link,
    async list() {
      return [{ remoteId: link, title: link, version: "", supported: true }];
    },
    async fetch(meta) {
      let page;
      try {
        page = await fetchPublicPage(meta.remoteId);
      } catch (e) {
        throw new RemoteError(`读取网页失败：${describeFetchError(e)}`);
      }
      if (!page.isText) throw new RemoteError(`该链接不是网页（${page.contentType || "未知类型"}）`);
      if (!page.text.trim()) throw new RemoteError("网页里没有可提取的文字（可能需要登录或者是纯脚本渲染的页面）");
      return { text: page.text, title: page.title ? cleanTitle(page.title) : undefined, version: "" };
    },
  };
}
