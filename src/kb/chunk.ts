import type { ParsedDoc } from "./parse";

export interface Chunk {
  text: string;
  page?: number;
}

const TARGET = 800;   // 每块目标字符数
const OVERLAP = 120;  // 相邻块重叠字符数，避免句子在边界被切断后两边都检索不到

// 优先在段落、句子、空格处断开
function splitPoint(text: string, max: number) {
  if (text.length <= max) return text.length;
  const window = text.slice(0, max);
  for (const sep of ["\n\n", "\n", "。", "！", "？", ". ", "! ", "? ", "；", "; ", "，", ", ", " "]) {
    const i = window.lastIndexOf(sep);
    if (i > max * 0.5) return i + sep.length;
  }
  return max;
}

function normalize(text: string) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function chunkDocument(doc: ParsedDoc): Chunk[] {
  const chunks: Chunk[] = [];
  for (const { page, text: raw } of doc.pages) {
    let text = normalize(raw);
    while (text.length > 0) {
      const end = splitPoint(text, TARGET);
      const piece = text.slice(0, end).trim();
      if (piece.length >= 20 || (chunks.length === 0 && piece)) chunks.push({ text: piece, ...(page ? { page } : {}) });
      if (end >= text.length) break;
      // 下一块从重叠位置开始，尽量落在空白处
      let next = Math.max(end - OVERLAP, 1);
      const ws = text.slice(next, end).search(/\s/);
      if (ws >= 0) next += ws + 1;
      text = text.slice(next);
    }
  }
  return chunks;
}
