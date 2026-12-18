import {
  readMeta, writeMeta, withKbLock, newId, type KbMeta, type KbSource, type SyncResult,
} from "./store";
import { addDocument, updateRemoteDocument, removeDocsOfSource, removeDocument, MAX_DOC_BYTES, ParseError } from "./index";
import { createAdapter, detectType, RemoteError } from "./remote";

// 正在同步的来源，防止同一来源被重复触发
const running = new Set<string>();

async function patchSource(kbId: string, sourceId: string, patch: Partial<KbSource>): Promise<KbSource | null> {
  return withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    const s = meta.sources?.find((x) => x.id === sourceId);
    if (!s) return null;
    Object.assign(s, patch);
    await writeMeta(meta);
    return s;
  });
}

const emptyResult = (): SyncResult => ({ added: 0, updated: 0, removed: 0, unchanged: 0, failed: 0, skipped: 0 });

// 去掉 #锚点 和查询参数，避免同一个文档因为复制来源不同被当成两个链接（普通网页的查询参数有意义，保留）
function normalizeLink(type: string, link: string): string {
  if (type === "web") return link;
  const u = new URL(link);
  u.hash = "";
  u.search = "";
  return u.toString().replace(/\/$/, "");
}

// 添加一个网络来源并立刻开始第一次同步（同步在后台跑，前端轮询状态）
export async function addSource(kbId: string, link: string, userCustomName?: string): Promise<KbSource> {
  const trimmed = link.trim();
  if (!trimmed || trimmed.length > 2000) throw new RemoteError("链接不能为空");
  const type = detectType(trimmed);
  if (!type) throw new RemoteError("只支持 http:// 或 https:// 开头的链接");
  const clean = normalizeLink(type, trimmed);

  // 提前建一次适配器，链接格式不对时在这里就报错，不留下坏来源
  const adapter = createAdapter(type, clean);
  const linkPath = clean.replace(/^https?:\/\//i, "").slice(0, 120);

  const source = await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    meta.sources ??= [];
    const dup = meta.sources.find((s) => s.type === type && s.link === clean);
    if (dup) throw new RemoteError("这个链接已经添加过了");
    const s: KbSource = {
      id: newId(), type, link: clean, name: (userCustomName?.trim() || linkPath).slice(0, 100),
      status: "syncing", addedAt: Date.now(),
    };
    meta.sources.push(s);
    await writeMeta(meta);
    return s;
  });

  void runSync(kbId, source.id, userCustomName, true).catch(() => {});
  return source;
}

export function syncSource(kbId: string, sourceId: string): Promise<void> {
  return runSync(kbId, sourceId).catch(() => {});
}

async function runSync(kbId: string, sourceId: string, customName?: string, isNew = false) {
  const key = `${kbId}:${sourceId}`;
  if (running.has(key)) return;
  running.add(key);
  const result = emptyResult();
  const errors: string[] = [];
  try {
    const meta = await readMeta(kbId);
    const source = meta.sources?.find((s) => s.id === sourceId);
    if (!source) return;
    await patchSource(kbId, sourceId, { status: "syncing", error: undefined });

    const adapter = createAdapter(source.type, source.link);
    let docs;
    try {
      docs = await adapter.list();
    } catch (e) {
      throw e instanceof Error ? e : new Error(String(e));
    }

    const supported = docs.filter((d) => d.supported);
    result.skipped = docs.length - supported.length;
    const keep = new Set<string>();
    let fetchedTitle = "";

    for (const doc of supported) {
      keep.add(doc.remoteId);
      try {
        const m = await readMeta(kbId);
        const existing = m.docs.find((d) => d.sourceId === sourceId && d.remoteId === doc.remoteId);
        // 版本没变且上次索引成功的直接跳过，不下载正文（普通网页没有版本号，每次都要下载下来比对内容）
        if (existing && doc.version !== "" && existing.remoteVersion === doc.version && existing.status === "ready") {
          result.unchanged++;
          continue;
        }
        const fetched = await adapter.fetch(doc);
        const title = fetched.title || doc.title;
        if (fetched.title) fetchedTitle = fetched.title;
        const version = fetched.version ?? doc.version;
        const buf = Buffer.from(fetched.text, "utf8");
        if (buf.length > MAX_DOC_BYTES) throw new Error(`内容超过 ${MAX_DOC_BYTES / 1024 / 1024}MB`);
        const fileName = `${title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "未命名文档"}.md`;
        const remote = { sourceId, remoteId: doc.remoteId, remoteVersion: version, url: doc.url };

        if (existing) {
          const r = await updateRemoteDocument(kbId, existing.id, fileName, buf, remote);
          if (r === "updated") result.updated++;
          else result.unchanged++;
        } else {
          try {
            await addDocument(kbId, fileName, buf, remote);
            result.added++;
          } catch (e) {
            // 内容和知识库里别的文档一模一样时跳过，不算失败
            if (e instanceof ParseError && /内容相同/.test(e.message)) {
              result.unchanged++;
              keep.delete(doc.remoteId);
            } else throw e;
          }
        }
      } catch (e) {
        result.failed++;
        if (errors.length < 3) errors.push(`${doc.title}：${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 远端已删除或改名的旧文档：列表里不存在的移除
    result.removed = await removeDocsOfSource(kbId, sourceId, keep);

    const errText = errors.length ? `${result.failed} 篇同步失败：${errors.join("；")}` : undefined;
    // 单篇来源首次同步时用远端标题作为来源名（用户自己起过名字就不动）
    const autoName = isNew && adapter.single && !customName?.trim() ? (fetchedTitle || adapter.name).slice(0, 100) : undefined;
    await patchSource(kbId, sourceId, {
      ...(autoName ? { name: autoName } : {}),
      status: result.failed > 0 && result.added + result.updated + result.unchanged === 0 ? "error" : "ready",
      error: errText,
      lastSyncAt: Date.now(),
      lastResult: result,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!(e instanceof RemoteError)) console.error("[kb sync]", msg);
    await patchSource(kbId, sourceId, {
      status: "error", error: msg.slice(0, 500), lastSyncAt: Date.now(), lastResult: result,
    }).catch(() => {});
  } finally {
    running.delete(key);
  }
}

// 删除来源，连同它同步进来的文档一起移除
export async function removeSource(kbId: string, sourceId: string) {
  await withKbLock(kbId, async () => {
    const meta = await readMeta(kbId);
    if (!meta.sources?.some((s) => s.id === sourceId)) return;
    meta.sources = meta.sources.filter((s) => s.id !== sourceId);
    await writeMeta(meta);
  });
  // 文档的移除由 removeDocument 自己加锁
  const meta = await readMeta(kbId);
  for (const d of meta.docs.filter((d) => d.sourceId === sourceId)) {
    await removeDocument(kbId, d.id);
  }
}

// 服务重启后，上次停在「同步中」的来源重置为失败，提示用户重新同步
export async function resetStuckSources(metas: KbMeta[]) {
  for (const m of metas) {
    if (!m.sources?.some((s) => s.status === "syncing")) continue;
    await withKbLock(m.id, async () => {
      const meta = await readMeta(m.id);
      let changed = false;
      for (const s of meta.sources ?? []) {
        if (s.status === "syncing") {
          s.status = "error";
          s.error = "上次同步被中断，请重新点同步";
          changed = true;
        }
      }
      if (changed) await writeMeta(meta);
    });
  }
}
