import ReactMarkdown, { type Components } from "react-markdown";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import { useState } from "react";
import type { Message } from "../App";
import "./MessageItem.css";

interface Props {
  message: Message;
  sessionId: string;
  streaming?: boolean;
  canRegenerate?: boolean;
  onRegenerate?: () => void;
}

// 非 https 的局域网地址下 navigator.clipboard 不可用，退回 execCommand
async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={className}
      onClick={() => {
        copyText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => {});
      }}
    >
      {copied ? "已复制 ✓" : "复制"}
    </button>
  );
}

const CITE_HREF = /^#cite-(\d+)$/;

// 把正文里的 [n] 换成 Markdown 链接 [n](#cite-n)，由 a 组件渲染成角标。
// 只替换确实存在的编号，跳过代码块和行内代码，也不动已经是链接的 [n](...)
function linkCitations(text: string, nums: Set<number>) {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/\[(\d{1,2})\](?!\()/g, (m, n: string) => (nums.has(Number(n)) ? `[${n}](#cite-${n})` : m));
    })
    .join("");
}

// 放在组件外部保证引用稳定，否则每次渲染都会被当成新组件，代码块整块重新挂载
const MARKDOWN_COMPONENTS: Components = {
  a({ children, href, node: _node, ...props }) {
    const cite = href?.match(CITE_HREF);
    if (cite) {
      return <a href={href} className="cite-ref" data-n={cite[1]} title={`查看参考资料 ${cite[1]}`}>{cite[1]}</a>;
    }
    return <a {...props} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
  },
  code({ className, children, ...props }) {
    const match = /language-(\w+)/.exec(className || "");
    if (!match) {
      return <code className={className} {...props}>{children}</code>;
    }
    const code = String(children).replace(/\n$/, "");
    return (
      <div className="code-block">
        <div className="code-header">
          <span>{match[1]}</span>
          <CopyButton text={code} className="code-copy" />
        </div>
        <SyntaxHighlighter style={oneLight} language={match[1]} PreTag="div">
          {code}
        </SyntaxHighlighter>
      </div>
    );
  },
};

export default function MessageItem({ message, sessionId, streaming, canRegenerate, onRegenerate }: Props) {
  const isBot = message.role === "bot";
  const reasoningActive = streaming && !!message.reasoning && !message.content;
  const fileUrl = (id: string) => `/api/sessions/${sessionId}/files/${id}`;
  const [openCite, setOpenCite] = useState<number | null>(null);
  const citeNums = new Set(message.citations?.map((c) => c.n) ?? []);

  // 点击正文里的 [n] 角标，展开对应的参考资料
  function handleContentClick(e: React.MouseEvent) {
    const a = (e.target as HTMLElement).closest("a.cite-ref") as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    const n = Number(a.dataset.n);
    setOpenCite(n);
    a.closest(".message")?.querySelector(`.citation[data-n="${n}"]`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  return (
    <div className={`message ${message.role}`}>
      {isBot ? (
        <>
          {message.steps && message.steps.length > 0 && (
            <div className="tool-steps">
              {message.steps.map((s, i) => <div key={i} className="tool-step">{s}</div>)}
            </div>
          )}
          {message.notices?.map((n, i) => <div key={i} className="message-notice">ℹ️ {n}</div>)}
          {message.reasoning && (
            <details className="reasoning" open={reasoningActive || undefined}>
              <summary>{reasoningActive ? "思考中…" : "思考过程"}</summary>
              <div className="reasoning-body">{message.reasoning}</div>
            </details>
          )}
          {streaming && !message.content && !message.reasoning ? (
            <span className="thinking">
              <div>{"思考中"}</div>
              <span />
              <span />
              <span />
            </span>
          ) : message.content ? (
            <div onClick={handleContentClick}>
              <ReactMarkdown components={MARKDOWN_COMPONENTS}>
                {citeNums.size ? linkCitations(message.content, citeNums) : message.content}
              </ReactMarkdown>
            </div>
          ) : null}
          {message.citations && message.citations.length > 0 && !streaming && (
            <div className="citations">
              <div className="citations-title">📚 参考资料</div>
              {message.citations.map((c) => (
                <details
                  key={c.n}
                  data-n={c.n}
                  className="citation"
                  open={openCite === c.n}
                  onToggle={(e) => {
                    const open = (e.currentTarget as HTMLDetailsElement).open;
                    setOpenCite((cur) => (open ? c.n : cur === c.n ? null : cur));
                  }}
                >
                  <summary>
                    <span className="citation-n">{c.n}</span>
                    {c.docName}{c.page ? ` · 第 ${c.page} 页` : ""}
                    <span className="citation-score">相关度 {c.score.toFixed(2)}</span>
                  </summary>
                  <div className="citation-text">{c.text}</div>
                </details>
              ))}
            </div>
          )}
          {streaming && message.content && <span className="cursor" />}
          {message.error && <div className="message-error">⚠️ {message.error}</div>}
          {!streaming && (message.content || canRegenerate) && (
            <div className="msg-actions">
              {message.content && <CopyButton text={message.content} className="msg-action" />}
              {canRegenerate && (
                <button className="msg-action" onClick={onRegenerate}>重新生成</button>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          {message.attachments && message.attachments.length > 0 && (
            <div className="msg-attachments">
              {message.attachments.map((a) =>
                a.kind === "image" ? (
                  <a key={a.id} href={fileUrl(a.id)} target="_blank" rel="noopener noreferrer" title={a.name}>
                    <img className="msg-image" src={fileUrl(a.id)} alt={a.name} />
                  </a>
                ) : (
                  <a key={a.id} className="msg-file" href={fileUrl(a.id)} target="_blank" rel="noopener noreferrer" title={a.name}>
                    📄 {a.name}
                  </a>
                )
              )}
            </div>
          )}
          {message.content && <span>{message.content}</span>}
        </>
      )}
    </div>
  );
}
