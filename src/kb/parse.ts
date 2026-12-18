import path from "path";

// unpdf 只发布了 ESM，而本项目编译成 CommonJS；
// tsc 会把 import() 改写成 require()，所以用 Function 包一层保留真正的动态 import
const importEsm = new Function("s", "return import(s)") as <T>(s: string) => Promise<T>;

// 项目用 moduleResolution: node，读不到 unpdf 的 .d.mts，这里只声明用到的两个函数
interface Unpdf {
  getDocumentProxy(data: Uint8Array): Promise<unknown>;
  extractText(doc: unknown, options: { mergePages: false }): Promise<{ totalPages: number; text: string[] }>;
}
let unpdfPromise: Promise<Unpdf> | null = null;
const loadUnpdf = () => (unpdfPromise ??= importEsm<Unpdf>("unpdf"));

export const TEXT_EXTS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "toml", "ini", "log",
  "html", "htm", "css", "scss", "less", "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte",
  "py", "java", "kt", "go", "rs", "c", "h", "cpp", "hpp", "cs", "php", "rb", "swift", "sh", "bat", "ps1",
  "sql", "graphql", "proto", "gradle", "properties", "conf", "cfg",
]);

export const SUPPORTED_EXTS = new Set([...TEXT_EXTS, "pdf", "docx"]);

export class ParseError extends Error {}

export interface ParsedDoc {
  // 按页（PDF）或整篇（其他格式）返回，页码用于引用定位
  pages: { page?: number; text: string }[];
}

function looksLikeText(buf: Buffer) {
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return false;
  const text = sample.toString("utf8");
  return (text.match(/�/g) ?? []).length <= text.length * 0.01;
}

function decodeText(buf: Buffer) {
  // 去掉 UTF-8 BOM
  const start = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  return buf.subarray(start).toString("utf8");
}

export async function parseDocument(fileName: string, buf: Buffer): Promise<ParsedDoc> {
  const ext = path.extname(fileName).slice(1).toLowerCase();

  if (ext === "pdf") {
    if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new ParseError("不是有效的 PDF 文件");
    const { extractText, getDocumentProxy } = await loadUnpdf();
    let doc;
    try {
      doc = await getDocumentProxy(new Uint8Array(buf));
    } catch (e) {
      throw new ParseError(`PDF 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
    const { text } = await extractText(doc, { mergePages: false });
    const pages = text.map((t, i) => ({ page: i + 1, text: t })).filter((p) => p.text.trim());
    if (pages.length === 0) throw new ParseError("PDF 里没有可提取的文字（可能是扫描件，暂不支持 OCR）");
    return { pages };
  }

  if (ext === "docx") {
    // docx 本质是 zip，以 PK 开头
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new ParseError("不是有效的 Word（.docx）文件");
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer: buf });
    if (!value.trim()) throw new ParseError("Word 文档里没有文字");
    return { pages: [{ text: value }] };
  }

  if (ext === "doc") throw new ParseError("不支持旧版 .doc，请另存为 .docx");

  if ((TEXT_EXTS.has(ext) || !ext) && looksLikeText(buf)) {
    const text = decodeText(buf);
    if (!text.trim()) throw new ParseError("文件是空的");
    return { pages: [{ text }] };
  }

  throw new ParseError(`暂不支持「.${ext || "无扩展名"}」，目前支持 PDF、Word（.docx）和文本/代码文件`);
}
