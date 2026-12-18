import { useState, useRef, useEffect } from "react";
import MessageItem from "./components/MessageItem";
import InputArea from "./components/InputArea";
import ConfirmDialog, { type ConfirmRequest } from "./components/ConfirmDialog";
import Sidebar, { type SessionSummary } from "./components/Sidebar";
import KbPanel from "./components/KbPanel";
import { FREE_MODELS, type Model } from "./models";
import { kbApi, type Citation, type KbMeta } from "./kb";
import "./App.css";

export interface Attachment {
  id: string;
  name: string;
  kind: "image" | "text";
  mime: string;
  size: number;
}

export interface Message {
  role: "user" | "bot";
  content: string;
  reasoning?: string;
  error?: string;
  attachments?: Attachment[];
  steps?: string[];
  notices?: string[];
  citations?: Citation[];
}

type ChatEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "clear" }
  | { type: "tool"; name: string; summary: string }
  | { type: "notice"; message: string }
  | { type: "citations"; citations: Citation[] }
  | { type: "confirm"; request: ConfirmRequest }
  | { type: "error"; message: string }
  | { type: "done" };

const SESSION_KEY = "chat.currentSessionId";
const MODEL_KEY = "chat.model";
const WEB_KEY = "chat.webSearch";

function newSessionId() {
  return "s_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

function getGeolocation(): Promise<{ lat: number; lon: number } | null> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => resolve(null),
      { timeout: 5000 }
    );
  });
}

export default function App() {
  const [sessionId, setSessionId] = useState(() => localStorage.getItem(SESSION_KEY) || newSessionId());
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [model, setModel] = useState(() => localStorage.getItem(MODEL_KEY) || FREE_MODELS[0].id);
  const [location, setLocation] = useState<{ lat: number; lon: number } | null>(null);
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);
  const [ollamaModels, setOllamaModels] = useState<Model[]>([]);
  const [webSearch, setWebSearch] = useState(() => localStorage.getItem(WEB_KEY) === "1");
  const [kbs, setKbs] = useState<KbMeta[]>([]);
  const [kbId, setKbId] = useState<string | null>(null);
  const [kbPanelOpen, setKbPanelOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  function refreshKbs() {
    kbApi.list().then((d) => setKbs(d.kbs)).catch(() => {});
  }

  useEffect(() => {
    getGeolocation().then(setLocation);
    fetch("/api/ollama/models")
      .then((r) => r.json())
      // 向量模型不能用来对话，不放进模型下拉框
      .then((d: { models: Model[] }) => setOllamaModels((d.models ?? []).filter((m) => !/embed|bge-|nomic-embed|mxbai/i.test(m.id))))
      .catch(() => {});
    refreshSessions();
    refreshKbs();
  }, []);

  useEffect(() => {
    localStorage.setItem(MODEL_KEY, model);
  }, [model]);

  useEffect(() => {
    localStorage.setItem(WEB_KEY, webSearch ? "1" : "0");
  }, [webSearch]);

  // 切换会话时加载该会话的历史；请求返回前又切走了就丢弃结果
  useEffect(() => {
    localStorage.setItem(SESSION_KEY, sessionId);
    let cancelled = false;
    setKbId(null);
    fetch(`/api/sessions/${sessionId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { messages: Message[]; model?: string; kbId?: string } | null) => {
        if (cancelled || !d) return;
        setMessages(d.messages ?? []);
        if (d.model) setModel(d.model);
        setKbId(d.kbId ?? null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  function refreshSessions() {
    fetch("/api/sessions")
      .then((r) => r.json())
      .then((d: { sessions: SessionSummary[] }) => setSessions(d.sessions ?? []))
      .catch(() => {});
  }

  // 切换会话时同时清空消息，避免新会话 id 搭配旧消息渲染一帧（会让附件地址指向错误的会话）
  function switchSession(id: string) {
    setMessages([]);
    setSessionId(id);
  }

  function newChat() {
    if (loading) return;
    switchSession(newSessionId());
  }

  async function removeSession(id: string) {
    const res = await fetch(`/api/sessions/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      alert("删除失败，请稍后再试");
      return;
    }
    if (id === sessionId) switchSession(newSessionId());
    refreshSessions();
  }

  function updateLastBot(patch: (m: Message) => Message) {
    setMessages((prev) => {
      const updated = [...prev];
      updated[updated.length - 1] = patch(updated[updated.length - 1]);
      return updated;
    });
  }

  async function sendMessage(text: string, attachments: Attachment[]) {
    if ((!text.trim() && attachments.length === 0) || loading) return;

    setMessages((prev) => [
      ...prev,
      { role: "user", content: text, ...(attachments.length ? { attachments } : {}) },
      { role: "bot", content: "" },
    ]);
    await streamChat({ message: text, attachments });
  }

  // 用当前选中的模型重新回答最后一个问题
  async function regenerate() {
    if (loading) return;
    setMessages((prev) => {
      const lastUser = prev.map((m) => m.role).lastIndexOf("user");
      if (lastUser < 0) return prev;
      return [...prev.slice(0, lastUser + 1), { role: "bot", content: "" }];
    });
    await streamChat({ regenerate: true });
  }

  async function streamChat(payload: { message?: string; attachments?: Attachment[]; regenerate?: boolean }) {
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    let content = "";
    let reasoning = "";
    const steps: string[] = [];
    const notices: string[] = [];

    function handleEvent(event: ChatEvent) {
      switch (event.type) {
        case "text":
          content += event.text;
          updateLastBot((m) => ({ ...m, content }));
          break;
        case "reasoning":
          reasoning += event.text;
          updateLastBot((m) => ({ ...m, reasoning }));
          break;
        case "clear":
          // 工具调用开始，清掉过渡文字，思考过程保留
          content = "";
          updateLastBot((m) => ({ ...m, content }));
          break;
        case "tool":
          steps.push(event.summary);
          updateLastBot((m) => ({ ...m, steps: [...steps] }));
          break;
        case "notice":
          notices.push(event.message);
          updateLastBot((m) => ({ ...m, notices: [...notices] }));
          break;
        case "citations":
          updateLastBot((m) => ({ ...m, citations: event.citations }));
          break;
        case "confirm":
          setConfirmReq(event.request);
          break;
        case "error":
          updateLastBot((m) => ({ ...m, error: event.message }));
          break;
      }
    }

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, sessionId, model, location, webSearch }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(err?.error ?? `请求失败：${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      outer: while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          let event: ChatEvent;
          try {
            event = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          if (event.type === "done") break outer;
          handleEvent(event);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        updateLastBot((m) => ({ ...m, error: err instanceof Error ? err.message : String(err) }));
      }
    } finally {
      abortRef.current = null;
      setConfirmReq(null);
      setLoading(false);
      // 后端在流结束时才落盘，稍等再刷新列表
      setTimeout(refreshSessions, 300);
    }
  }

  function stopGenerating() {
    abortRef.current?.abort();
  }

  async function changeKb(value: string) {
    if (value === "__manage__") {
      setKbPanelOpen(true);
      return;
    }
    const next = value || null;
    const prev = kbId;
    setKbId(next);
    try {
      await kbApi.attach(sessionId, next);
      refreshSessions();
    } catch (e) {
      setKbId(prev);
      alert(e instanceof Error ? e.message : String(e));
    }
  }

  const currentKb = kbs.find((k) => k.id === kbId);

  const modelKnown = FREE_MODELS.some((m) => m.id === model) || ollamaModels.some((m) => m.id === model);

  return (
    <div className="layout">
      <Sidebar
        sessions={sessions}
        currentId={sessionId}
        disabled={loading}
        onNew={newChat}
        onSelect={switchSession}
        onDelete={removeSession}
      />

      <div className="app">
        <header className="header">
          <span>📖 知语</span>
          <div className="header-controls">
            <select
              className="model-select"
              value={kbId ?? ""}
              onChange={(e) => void changeKb(e.target.value)}
              disabled={loading}
              title="给当前会话挂上知识库后，每次提问都会先检索知识库"
            >
              <option value="">📚 不使用知识库</option>
              {kbId && !currentKb && <option value={kbId}>📚 （知识库已删除）</option>}
              {kbs.map((k) => (
                <option key={k.id} value={k.id}>📚 {k.name}</option>
              ))}
              <option value="__manage__">⚙️ 管理知识库…</option>
            </select>
            <select
              className="model-select"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              disabled={loading}
            >
              {!modelKnown && <option value={model}>{model}</option>}
              <optgroup label="OpenRouter 免费模型">
                {FREE_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </optgroup>
              {ollamaModels.length > 0 && (
                <optgroup label="本地 Ollama">
                  {ollamaModels.map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>
        </header>

        <div className="messages">
          {messages.length === 0 && (
            <div className="empty">
              {currentKb
                ? `已挂载知识库「${currentKb.name}」，提问时会先在 ${currentKb.docs.length} 个文档里检索`
                : "有什么我可以帮你的吗？"}
            </div>
          )}
          {messages.map((msg, i) => (
            <MessageItem
              key={i}
              message={msg}
              sessionId={sessionId}
              streaming={loading && i === messages.length - 1}
              canRegenerate={!loading && msg.role === "bot" && i === messages.length - 1}
              onRegenerate={regenerate}
            />
          ))}
          <div ref={bottomRef} />
        </div>

        <InputArea
          key={sessionId}
          sessionId={sessionId}
          loading={loading}
          webSearch={webSearch}
          onToggleWeb={() => setWebSearch((v) => !v)}
          onSend={sendMessage}
          onStop={stopGenerating}
        />
      </div>

      {confirmReq && (
        <ConfirmDialog
          request={confirmReq}
          onResult={() => setConfirmReq(null)}
        />
      )}

      {kbPanelOpen && (
        <KbPanel
          initialKbId={kbId ?? undefined}
          onClose={() => { setKbPanelOpen(false); refreshKbs(); }}
          onChanged={refreshKbs}
        />
      )}
    </div>
  );
}
