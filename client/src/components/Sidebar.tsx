import "./Sidebar.css";

export interface SessionSummary {
  id: string;
  title: string;
  model?: string;
  kbId?: string;
  updatedAt: number;
}

interface Props {
  sessions: SessionSummary[];
  currentId: string;
  disabled: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}

function formatTime(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const pad = (n: number) => String(n).padStart(2, "0");
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()}`;
}

export default function Sidebar({ sessions, currentId, disabled, onNew, onSelect, onDelete }: Props) {
  return (
    <aside className="sidebar">
      <button className="new-chat-btn" onClick={onNew} disabled={disabled}>＋ 新建对话</button>
      <div className="session-list">
        {sessions.length === 0 && <div className="session-empty">还没有历史会话</div>}
        {sessions.map((s) => (
          <div
            key={s.id}
            className={`session-item ${s.id === currentId ? "active" : ""} ${disabled ? "disabled" : ""}`}
            onClick={() => !disabled && s.id !== currentId && onSelect(s.id)}
            title={s.title}
          >
            <div className="session-title">{s.kbId ? "📚 " : ""}{s.title || "新对话"}</div>
            <div className="session-meta">{formatTime(s.updatedAt)}</div>
            <button
              className="session-delete"
              title="删除会话"
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                if (confirm(`确定删除会话「${s.title || "新对话"}」吗？删除后无法恢复。`)) onDelete(s.id);
              }}
            >
              ✕
            </button>
          </div>
        ))}
      </div>
      {disabled && <div className="sidebar-tip">生成中，停止后可切换会话</div>}
    </aside>
  );
}
