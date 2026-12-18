import "dotenv/config";
import path from "path";

// 模型可以读写的目录（MCP filesystem 与本地文件类 Skill 共用），多个用英文逗号分隔
const fsRoots = (process.env.MCP_FILESYSTEM_PATH ?? "./workspace")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean)
  .map((p) => path.resolve(p));

const config = {
  fsRoots,
  anthropic: {
    apiKey: process.env.API_KEY ?? "",
    baseURL: process.env.BASE_URL ?? "https://openrouter.ai/api/v1",
  },
  ollama: {
    baseURL: (process.env.OLLAMA_BASE_URL ?? "http://localhost:11434").replace(/\/+$/, ""),
  },
  model: {
    name: process.env.MODEL_NAME ?? "deepseek/deepseek-chat-v3-0324:free",
    temperature: parseFloat(process.env.TEMPERATURE ?? "0.7"),
    maxTokens: parseInt(process.env.MAX_TOKENS ?? "2048"),
  },
  chat: {
    systemPrompt: process.env.SYSTEM_PROMPT ?? "你是一个友善的助手，回答简洁明了。",
    // 每次请求带上的历史字符数上限，超出时从最早的轮次开始丢弃
    historyBudget: parseInt(process.env.HISTORY_CHAR_BUDGET ?? "60000"),
  },
  kb: {
    embedModel: process.env.EMBED_MODEL ?? "bge-m3",
    topK: parseInt(process.env.KB_TOP_K ?? "6"),
    // 相似度低于这个值的片段不送给模型，避免拿不相关的内容硬凑答案
    minScore: parseFloat(process.env.KB_MIN_SCORE ?? "0.45"),
    // 只保留与最高分相差不超过这个值的片段，过滤掉「沾点边」的结果
    relativeMargin: parseFloat(process.env.KB_RELATIVE_MARGIN ?? "0.15"),
    // 向量模型的上下文长度。OLLAMA_CONTEXT_LENGTH 是给聊天模型设的（常设成 262144），
    // 套到 bge-m3（训练长度 8192）上会让 llama-server 加载异常，所以嵌入时单独指定
    embedNumCtx: parseInt(process.env.EMBED_NUM_CTX ?? "8192"),
  },
  // 网络知识库来源的凭据，只从环境变量读取
  remote: {
    feishu: {
      appId: process.env.FEISHU_APP_ID ?? "",
      appSecret: process.env.FEISHU_APP_SECRET ?? "",
      // 不填时按链接自动判断：larksuite.com 用国际版，其余用飞书
      baseURL: (process.env.FEISHU_BASE_URL ?? "").replace(/\/+$/, ""),
    },
    notion: { token: process.env.NOTION_TOKEN ?? "" },
    yuque: { token: process.env.YUQUE_TOKEN ?? "" },
  },
  server: {
    port: parseInt(process.env.PORT ?? "3000"),
    // 默认只监听本机，避免局域网内其他人访问文件读写、联网工具和会话记录
    host: process.env.HOST ?? "127.0.0.1",
  },
};

export default config;
