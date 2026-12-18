import config from "../config";

const BATCH = 16;

export class EmbedError extends Error {}

async function embedBatch(model: string, input: string[], signal?: AbortSignal): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${config.ollama.baseURL}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input, truncate: true, options: { num_ctx: config.kb.embedNumCtx } }),
      signal: signal ?? AbortSignal.timeout(120_000),
    });
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new EmbedError(`向量模型「${model}」在 2 分钟内没有响应，Ollama 的模型加载可能卡住了。请重启 Ollama 后重试`);
    }
    throw new EmbedError(`连不上 Ollama（${config.ollama.baseURL}），请确认 Ollama 已启动：${e instanceof Error ? e.message : e}`);
  }
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 404 || /not found/i.test(body)) {
      throw new EmbedError(`没有找到向量模型「${model}」，请先运行：ollama pull ${model}`);
    }
    throw new EmbedError(`向量化失败：${res.status} ${body}`);
  }
  const data = await res.json() as { embeddings?: number[][] };
  if (!data.embeddings || data.embeddings.length !== input.length) throw new EmbedError("向量化返回结果数量不对");
  return data.embeddings;
}

// 归一化后存储，检索时余弦相似度就等于点积
function normalize(v: number[]): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export async function embedTexts(
  model: string,
  texts: string[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<Float32Array[]> {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const vecs = await embedBatch(model, texts.slice(i, i + BATCH), signal);
    out.push(...vecs.map(normalize));
    onProgress?.(Math.min(i + BATCH, texts.length), texts.length);
  }
  return out;
}

export async function embedQuery(model: string, text: string): Promise<Float32Array> {
  const [v] = await embedTexts(model, [text]);
  return v;
}
