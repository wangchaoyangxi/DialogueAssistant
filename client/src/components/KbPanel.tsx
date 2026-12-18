import { useEffect, useRef, useState, type DragEvent } from "react";
import { kbApi, formatSize, type KbMeta, type Citation, type KbSource } from "../kb";
import "./KbPanel.css";

interface Props {
  onClose: () => void;
  onChanged: () => void;          // 知识库列表有增删改时通知父组件刷新
  initialKbId?: string;
}

const STATUS_TEXT = { pending: "排队中", indexing: "索引中", ready: "已就绪", error: "失败" } as const;
const ACCEPT = ".pdf,.docx,.txt,.md,.markdown,.csv,.json,.yaml,.yml,.xml,.log,.html,.htm,.js,.jsx,.ts,.tsx,.vue,.py,.java,.go,.rs,.c,.cpp,.h,.cs,.php,.rb,.sh,.sql";

const SOURCE_ICON: Record<KbSource["type"], string> = { feishu: "🪶", notion: "⬛", yuque: "🐦", web: "🌐" };
const SOURCE_PLACEHOLDER: Record<KbSource["type"], string> = {
  feishu: "飞书文档 /知识库链接",
  notion: "Notion 页面链接",
  yuque: "语雀知识库或文档链接",
  web: "任意网页链接",
};

function sourceTypeOf(link: string): KbSource["type"] {
  const l = link.toLowerCase();
  if (l.includes("yuque.com")) return "yuque";
  if (l.includes("notion.so") || l.includes("notion.site")) return "notion";
  if (/feishu\.cn|larksuite\.com|feishu\.net/.test(l)) return "feishu";
  return "web";
}

function syncSummary(s: KbSource): string {
  const r = s.lastResult;
  if (!r) return "";
  const parts = [
    r.added ? `新增 ${r.added}` : "",
    r.updated ? `更新 ${r.updated}` : "",
    r.removed ? `移除 ${r.removed}` : "",
    r.unchanged ? `无变化 ${r.unchanged}` : "",
    r.failed ? `失败 ${r.failed}` : "",
    r.skipped ? `跳过 ${r.skipped} 个不支持的文档` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "没有文档";
}

export default function KbPanel({ onClose, onChanged, initialKbId }: Props) {
  const [kbs, setKbs] = useState<KbMeta[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialKbId);
  const [embedModel, setEmbedModel] = useState("");
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Omit<Citation, "n">[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [link, setLink] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [addingSource, setAddingSource] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const selected = kbs.find((k) => k.id === selectedId);
  const syncingSources = selected?.sources?.some((s) => s.status === "syncing") ?? false;
  const busy = selected?.docs.some((d) => d.status === "pending" || d.status === "indexing") || syncingSources;

  async function refresh() {
    try {
      const d = await kbApi.list();
      setKbs(d.kbs);
      setEmbedModel(d.embedModel);
      setSelectedId((cur) => (cur && d.kbs.some((k) => k.id === cur) ? cur : d.kbs[0]?.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => { void refresh(); }, []);

  // 有文档在索引时每 1.5 秒刷新一次进度
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => { void refresh(); }, 1500);
    return () => clearInterval(t);
  }, [busy]);

  useEffect(() => {
    setHits(null);
    setUploadErrors([]);
  }, [selectedId]);

  async function create() {
    const name = newName.trim();
    if (!name) return;
    try {
      const { kb } = await kbApi.create(name);
      setNewName("");
      setSelectedId(kb.id);
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function rename() {
    if (!selected) return;
    const name = prompt("知识库名称", selected.name)?.trim();
    if (!name || name === selected.name) return;
    try {
      await kbApi.rename(selected.id, name);
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function remove() {
    if (!selected) return;
    if (!confirm(`确定删除知识库「${selected.name}」吗？其中 ${selected.docs.length} 个文档和索引都会被删除，无法恢复。`)) return;
    try {
      await kbApi.remove(selected.id);
      setSelectedId(undefined);
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function upload(files: File[]) {
    if (!selected || files.length === 0) return;
    setUploading(true);
    setUploadErrors([]);
    try {
      // 每批最多 10 个
      const errors: string[] = [];
      for (let i = 0; i < files.length; i += 10) {
        const { results } = await kbApi.upload(selected.id, files.slice(i, i + 10));
        errors.push(...results.filter((r) => r.error).map((r) => r.error!));
      }
      setUploadErrors(errors);
      await refresh();
    } catch (e) {
      setUploadErrors([e instanceof Error ? e.message : String(e)]);
    } finally {
      setUploading(false);
    }
  }

  async function removeDoc(docId: string, name: string) {
    if (!selected || !confirm(`确定从知识库中删除「${name}」吗？`)) return;
    try {
      await kbApi.removeDoc(selected.id, docId);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function reindex() {
    if (!selected || !confirm("重建索引会重新解析并向量化所有文档，文档多时需要一段时间。继续吗？")) return;
    try {
      await kbApi.reindex(selected.id);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function addSource() {
    if (!selected || !link.trim()) return;
    setAddingSource(true);
    try {
      await kbApi.addSource(selected.id, link.trim(), sourceName.trim() || undefined);
      setLink("");
      setSourceName("");
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAddingSource(false);
    }
  }

  async function syncSource(sourceId: string) {
    if (!selected) return;
    try {
      await kbApi.syncSource(selected.id, sourceId);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeSource(s: KbSource) {
    if (!selected) return;
    if (!confirm(`确定删除来源「${s.name}」吗？它同步进来的文档也会一起删除。`)) return;
    try {
      await kbApi.removeSource(selected.id, s.id);
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function search() {
    if (!selected || !query.trim()) return;
    setSearching(true);
    try {
      setHits((await kbApi.search(selected.id, query.trim())).hits);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    void upload(Array.from(e.dataTransfer.files));
  }

  return (
    <div className="kb-overlay" onClick={onClose}>
      <div className="kb-panel" onClick={(e) => e.stopPropagation()}>
        <div className="kb-header">
          <span>📚 知识库</span>
          <button className="kb-close" onClick={onClose}>✕</button>
        </div>

        {error && (
          <div className="kb-error" onClick={() => setError("")}>⚠️ {error}（点击关闭）</div>
        )}

        <div className="kb-body">
          <div className="kb-list">
            <div className="kb-create">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void create(); }}
                placeholder="新知识库名称"
                maxLength={60}
              />
              <button onClick={() => void create()} disabled={!newName.trim()}>新建</button>
            </div>
            {kbs.length === 0 && <div className="kb-empty">还没有知识库，先新建一个</div>}
            {kbs.map((k) => (
              <div
                key={k.id}
                className={`kb-item ${k.id === selectedId ? "active" : ""}`}
                onClick={() => setSelectedId(k.id)}
              >
                <div className="kb-item-name">{k.name}</div>
                <div className="kb-item-meta">{k.docs.length} 个文档</div>
              </div>
            ))}
          </div>

          {selected ? (
            <div className="kb-detail">
              <div className="kb-detail-head">
                <div className="kb-detail-title">{selected.name}</div>
                <div className="kb-detail-actions">
                  <button onClick={() => void rename()}>改名</button>
                  <button onClick={() => void reindex()} disabled={busy || selected.docs.length === 0}>重建索引</button>
                  <button className="danger" onClick={() => void remove()}>删除</button>
                </div>
              </div>
              <div className="kb-hint">向量模型：{selected.embedModel}{embedModel && embedModel !== selected.embedModel ? `（当前配置为 ${embedModel}，需重建索引才会生效）` : ""}</div>

              <div
                className={`kb-drop ${dragging ? "dragging" : ""}`}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
                onDrop={handleDrop}
                onClick={() => !uploading && fileInput.current?.click()}
              >
                {uploading ? "上传中…" : "点击或拖拽文件到这里添加文档（PDF、Word、Markdown、文本、代码，单个最大 50MB）"}
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  accept={ACCEPT}
                  onChange={(e) => {
                    void upload(Array.from(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </div>
              {uploadErrors.map((m, i) => <div key={i} className="kb-upload-error">{m}</div>)}

              <div className="kb-sources">
                <div className="kb-sources-title">网络来源 <span>添加后点「同步」更新，只重新索引有变动的文档</span></div>
                <div className="kb-source-add">
                  <input
                    value={link}
                    onChange={(e) => setLink(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void addSource(); }}
                    placeholder={`粘贴${SOURCE_PLACEHOLDER[sourceTypeOf(link)]}`}
                    maxLength={2000}
                  />
                  <input
                    className="kb-source-name"
                    value={sourceName}
                    onChange={(e) => setSourceName(e.target.value)}
                    placeholder="备注名（可选）"
                    maxLength={100}
                  />
                  <button onClick={() => void addSource()} disabled={addingSource || !link.trim()}>
                    {addingSource ? "添加中…" : "添加"}
                  </button>
                </div>
                {selected.sources?.map((s) => (
                  <div key={s.id} className="kb-source">
                    <div className="kb-source-main">
                      <div className="kb-source-name-line">
                        {SOURCE_ICON[s.type]} <span className="kb-source-title" title={s.link}>{s.name}</span>
                        <span className={`kb-status ${s.status}`}>
                          {s.status === "syncing" ? "同步中…" : s.status === "error" ? "失败" : "已同步"}
                        </span>
                      </div>
                      <div className="kb-source-meta">
                        {s.lastSyncAt ? `上次同步 ${new Date(s.lastSyncAt).toLocaleString()} · ${syncSummary(s)}` : s.link}
                      </div>
                      {s.error && <div className="kb-source-err" title={s.error}>⚠️ {s.error}</div>}
                    </div>
                    <button onClick={() => void syncSource(s.id)} disabled={s.status === "syncing"}>同步</button>
                    <button className="kb-doc-del" title="删除来源" onClick={() => void removeSource(s)}>✕</button>
                  </div>
                ))}
              </div>

              <div className="kb-docs">
                {selected.docs.length === 0 && <div className="kb-empty">还没有文档</div>}
                {[...selected.docs].reverse().map((d) => (
                  <div key={d.id} className="kb-doc">
                    <div className="kb-doc-main">
                      <div className="kb-doc-name" title={d.name}>{d.sourceId ? "🌐 " : ""}{d.name}</div>
                      <div className="kb-doc-meta">
                        {formatSize(d.size)}
                        {d.status === "ready" && ` · ${d.chunkCount} 个片段`}
                        {d.status === "error" && <span className="kb-doc-err" title={d.error}> · {d.error}</span>}
                      </div>
                    </div>
                    <span className={`kb-status ${d.status}`}>
                      {STATUS_TEXT[d.status]}
                      {d.status === "indexing" && d.progress !== undefined ? ` ${Math.round(d.progress * 100)}%` : ""}
                    </span>
                    <button className="kb-doc-del" title="删除文档" onClick={() => void removeDoc(d.id, d.name)}>✕</button>
                  </div>
                ))}
              </div>

              <div className="kb-search">
                <div className="kb-search-bar">
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void search(); }}
                    placeholder="试搜一下，看看能检索到哪些片段"
                  />
                  <button onClick={() => void search()} disabled={searching || !query.trim()}>
                    {searching ? "检索中…" : "检索"}
                  </button>
                </div>
                {hits && hits.length === 0 && <div className="kb-empty">没有找到相关片段</div>}
                {hits?.map((h, i) => (
                  <div key={i} className="kb-hit">
                    <div className="kb-hit-head">
                      <span>{h.docName}{h.page ? ` · 第 ${h.page} 页` : ""}</span>
                      <span className="kb-hit-score">相关度 {h.score.toFixed(2)}</span>
                    </div>
                    <div className="kb-hit-text">{h.text}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="kb-detail kb-empty">选择或新建一个知识库</div>
          )}
        </div>
      </div>
    </div>
  );
}
