export type DocStatus = "pending" | "indexing" | "ready" | "error";

export interface KbDoc {
  id: string;
  name: string;
  size: number;
  status: DocStatus;
  error?: string;
  progress?: number;
  chunkCount: number;
  addedAt: number;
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
  skipped: number;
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
  dim: number;
  createdAt: number;
  updatedAt: number;
  docs: KbDoc[];
  sources?: KbSource[];
}

export interface Citation {
  n: number;
  docId: string;
  docName: string;
  page?: number;
  text: string;
  score: number;
}

async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok || !data) throw new Error(data?.error ?? `请求失败：${res.status}`);
  return data;
}

export const kbApi = {
  list: () => fetch("/api/kb").then((r) => json<{ kbs: KbMeta[]; embedModel: string }>(r)),
  get: (id: string) => fetch(`/api/kb/${id}`).then((r) => json<{ kb: KbMeta }>(r)),
  create: (name: string) =>
    fetch("/api/kb", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) })
      .then((r) => json<{ kb: KbMeta }>(r)),
  rename: (id: string, name: string) =>
    fetch(`/api/kb/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) })
      .then((r) => json<{ kb: KbMeta }>(r)),
  remove: (id: string) => fetch(`/api/kb/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  upload: (id: string, files: File[]) => {
    const form = new FormData();
    for (const f of files) form.append("files", f, f.name);
    return fetch(`/api/kb/${id}/docs`, { method: "POST", body: form })
      .then((r) => json<{ results: { name: string; doc?: KbDoc; error?: string }[] }>(r));
  },
  removeDoc: (id: string, docId: string) =>
    fetch(`/api/kb/${id}/docs/${docId}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  reindex: (id: string) => fetch(`/api/kb/${id}/reindex`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  addSource: (id: string, link: string, name?: string) =>
    fetch(`/api/kb/${id}/sources`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ link, name }) })
      .then((r) => json<{ source: KbSource }>(r)),
  syncSource: (id: string, sourceId: string) =>
    fetch(`/api/kb/${id}/sources/${sourceId}/sync`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  removeSource: (id: string, sourceId: string) =>
    fetch(`/api/kb/${id}/sources/${sourceId}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  search: (id: string, query: string) =>
    fetch(`/api/kb/${id}/search`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query }) })
      .then((r) => json<{ hits: Omit<Citation, "n">[] }>(r)),
  attach: (sessionId: string, kbId: string | null) =>
    fetch(`/api/sessions/${sessionId}/kb`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kbId }) })
      .then((r) => json<{ ok: boolean; kbId: string | null }>(r)),
};

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
