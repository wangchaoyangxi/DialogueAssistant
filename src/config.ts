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
  server: {
    port: parseInt(process.env.PORT ?? "3000"),
  },
};

export default config;
