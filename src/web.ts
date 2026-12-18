import dns from "dns/promises";
import net from "net";
import type { Skill } from "./skills";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// ==================== HTML 工具函数 ====================

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", middot: "·", hellip: "…",
};

function decodeEntities(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function stripTags(s: string) {
  return decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function htmlToText(html: string) {
  const body = html
    .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(body)
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// ==================== 搜索 ====================

interface SearchResult { title: string; url: string; snippet: string }

async function searchTavily(query: string, apiKey: string): Promise<SearchResult[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, max_results: 6 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Tavily 搜索失败: ${res.status} ${await res.text()}`);
  const data = await res.json() as { results?: Array<{ title: string; url: string; content: string }> };
  return (data.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
}

// Bing 有时返回 /ck/a 跳转链接，真实地址在 u 参数里（a1 + base64url）
function unwrapBingUrl(href: string) {
  try {
    const u = new URL(decodeEntities(href));
    if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/a")) {
      const p = u.searchParams.get("u");
      if (p?.startsWith("a1")) return Buffer.from(p.slice(2), "base64url").toString("utf8");
    }
    return u.toString();
  } catch {
    return href;
  }
}

async function searchBing(query: string): Promise<SearchResult[]> {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&ensearch=0`;
  const res = await fetch(url, {
    headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Bing 搜索失败: ${res.status}`);
  const html = await res.text();

  const results: SearchResult[] = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const a = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/) ?? block.match(/class="b_lineclamp\d*"[^>]*>([\s\S]*?)<\/(?:p|div)>/);
    results.push({ url: unwrapBingUrl(a[1]), title: stripTags(a[2]), snippet: p ? stripTags(p[1]) : "" });
    if (results.length >= 8) break;
  }
  return results;
}

const webSearchSkill: Skill = {
  definition: {
    type: "function",
    function: {
      name: "web_search",
      description: "联网搜索，返回标题、链接和摘要。需要最新信息、新闻、实时数据或不确定的事实时使用。摘要不够详细时，再用 fetch_url 读取原文。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词" },
        },
        required: ["query"],
      },
    },
  },
  async execute(args) {
    const query = String(args.query ?? "").trim();
    if (!query) return "搜索关键词不能为空。";
    const key = process.env.TAVILY_API_KEY;
    const results = key ? await searchTavily(query, key) : await searchBing(query);
    if (results.length === 0) return `没有搜索到「${query}」的相关结果。`;
    return results
      .map((r, i) => `[${i + 1}] ${r.title}\n链接：${r.url}\n摘要：${r.snippet}`)
      .join("\n\n");
  },
};

// ==================== 读取网页 ====================

// 禁止访问本机和内网地址，防止模型被诱导去探测内网服务
function isPrivateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateIp(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`无效的网址：${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("只支持 http/https 网址");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (addrs.length === 0 || addrs.some(isPrivateIp)) throw new Error("不允许访问本机或内网地址");
  return u;
}

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_CHARS = 8000;

async function readLimited(res: Response) {
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, MAX_BYTES);
}

function decodeBody(buf: Buffer, contentType: string) {
  let charset = /charset=([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString("latin1");
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8").decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

export interface FetchedPage {
  url: string;
  title?: string;
  contentType: string;
  isText: boolean;
  text: string;
}

// 读取公网网页的完整正文（最多 3MB），每一跳都检查不是本机或内网地址
export async function fetchPublicPage(raw: string): Promise<FetchedPage> {
  let url = await assertPublicUrl(raw);
  let res: Response | undefined;

  for (let hop = 0; hop < 5; hop++) {
    res = await fetch(url, {
      headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      url = await assertPublicUrl(new URL(loc, url).toString());
      continue;
    }
    break;
  }
  if (!res || (res.status >= 300 && res.status < 400)) throw new Error("跳转次数过多");
  if (!res.ok) throw new Error(`读取失败：HTTP ${res.status}`);

  const contentType = res.headers.get("content-type") ?? "";
  if (!/text\/|html|json|xml/i.test(contentType)) {
    await res.body?.cancel().catch(() => {});
    return { url: url.toString(), contentType, isText: false, text: "" };
  }
  const body = decodeBody(await readLimited(res), contentType);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
  return {
    url: url.toString(),
    title: title ? stripTags(title) : undefined,
    contentType,
    isText: true,
    text: /html/i.test(contentType) ? htmlToText(body) : body,
  };
}

export { htmlToText };

const fetchUrlSkill: Skill = {
  definition: {
    type: "function",
    function: {
      name: "fetch_url",
      description: "读取网页正文（纯文本，过长会截断）。用于查看搜索结果原文或用户提供的链接。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "完整网址，以 http:// 或 https:// 开头" },
        },
        required: ["url"],
      },
    },
  },
  async execute(args) {
    const page = await fetchPublicPage(String(args.url ?? ""));
    if (!page.isText) return `该链接不是网页（${page.contentType || "未知类型"}），无法读取正文。`;
    const { url, title } = page;
    let text = page.text;
    const truncated = text.length > MAX_CHARS;
    if (truncated) text = text.slice(0, MAX_CHARS);

    return [
      title ? `标题：${title}` : null,
      `网址：${url}`,
      "",
      text,
      truncated ? "\n（内容过长，已截断）" : null,
    ].filter((l) => l !== null).join("\n");
  },
};

export const WEB_SKILLS: Skill[] = [webSearchSkill, fetchUrlSkill];
