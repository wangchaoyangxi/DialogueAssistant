import { useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { Attachment } from "../App";
import "./InputArea.css";

const MAX_FILES = 6;
const MAX_BYTES = 10 * 1024 * 1024;

interface Pending extends Attachment {
  previewUrl?: string;
}

interface Props {
  sessionId: string;
  loading: boolean;
  webSearch: boolean;
  onToggleWeb: () => void;
  onSend: (text: string, attachments: Attachment[]) => void;
  onStop: () => void;
}

export default function InputArea({ sessionId, loading, webSearch, onToggleWeb, onSend, onStop }: Props) {
  const [value, setValue] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  async function upload(files: File[]) {
    if (files.length === 0) return;
    setError("");
    if (pending.length + files.length > MAX_FILES) {
      setError(`一次最多附带 ${MAX_FILES} 个文件`);
      return;
    }
    const tooBig = files.find((f) => f.size > MAX_BYTES);
    if (tooBig) {
      setError(`「${tooBig.name}」超过 10MB`);
      return;
    }

    const form = new FormData();
    for (const f of files) form.append("files", f, f.name || "粘贴的图片.png");

    setUploading(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/files`, { method: "POST", body: form });
      const data = await res.json().catch(() => null) as { attachments?: Attachment[]; error?: string } | null;
      if (!res.ok || !data?.attachments) throw new Error(data?.error ?? `上传失败：${res.status}`);
      const added = data.attachments.map((a) => ({
        ...a,
        previewUrl: a.kind === "image" ? `/api/sessions/${sessionId}/files/${a.id}` : undefined,
      }));
      setPending((prev) => [...prev, ...added]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }

  function handleSend() {
    if (loading || uploading) return;
    if (!value.trim() && pending.length === 0) return;
    onSend(value.trim(), pending.map(({ previewUrl: _p, ...a }) => a));
    setValue("");
    setPending([]);
    setError("");
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // 输入法组字时的回车用于上屏，不发送
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  }

  // 支持直接粘贴截图
  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData.files);
    if (files.length > 0) {
      e.preventDefault();
      void upload(files);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    void upload(Array.from(e.dataTransfer.files));
  }

  const canSend = !uploading && (value.trim() !== "" || pending.length > 0);

  return (
    <div
      className={`input-wrap ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={handleDrop}
    >
      {(pending.length > 0 || uploading || error) && (
        <div className="attach-bar">
          {pending.map((a) => (
            <div key={a.id} className="attach-chip" title={a.name}>
              {a.previewUrl ? <img src={a.previewUrl} alt={a.name} /> : <span className="attach-icon">📄</span>}
              <span className="attach-name">{a.name}</span>
              <button className="attach-remove" onClick={() => setPending((p) => p.filter((x) => x.id !== a.id))}>✕</button>
            </div>
          ))}
          {uploading && <span className="attach-status">上传中…</span>}
          {error && <span className="attach-error">{error}</span>}
        </div>
      )}

      <div className="input-area">
        <div className="input-tools">
          <button
            className="tool-btn"
            title="上传图片或文本文件（也可以直接粘贴截图、拖进来）"
            onClick={() => fileInput.current?.click()}
            disabled={loading || uploading}
          >
            📎
          </button>
          <button
            className={`tool-btn web ${webSearch ? "on" : ""}`}
            title={webSearch ? "联网已开启：模型可以搜索和读取网页" : "联网已关闭"}
            onClick={onToggleWeb}
            disabled={loading}
          >
            🌐 联网
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.csv,.json,.yaml,.yml,.xml,.log,.html,.css,.js,.jsx,.ts,.tsx,.vue,.py,.java,.go,.rs,.c,.cpp,.h,.cs,.php,.rb,.sh,.sql"
            onChange={(e) => {
              void upload(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
        </div>
        <textarea
          className="input"
          rows={1}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder="输入消息，Enter 发送，Shift+Enter 换行，可粘贴截图..."
        />
        {loading ? (
          <button className="send-btn stop" onClick={onStop}>停止</button>
        ) : (
          <button className="send-btn" onClick={handleSend} disabled={!canSend}>发送</button>
        )}
      </div>
    </div>
  );
}
