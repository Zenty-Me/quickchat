// 服务商目录：新建服务商时的预填值，以及卡片图标的品牌色
// models 为该服务商的常用模型，仅用于提示，实际以接口返回或手填为准
export const PRESETS = [
  {
    key: "openai",
    name: "OpenAI",
    protocol: "openai",
    base_url: "https://api.openai.com/v1",
    models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1", "o4-mini"],
    home: "https://platform.openai.com",
    initial: "O",
    color: "#10a37f",
  },
  {
    key: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    base_url: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
    home: "https://platform.deepseek.com",
    initial: "D",
    color: "#4d6bfe",
  },
  {
    key: "dashscope",
    name: "通义千问",
    protocol: "openai",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-plus", "qwen-max", "qwen-turbo", "qwen2.5-72b-instruct"],
    home: "https://dashscope.console.aliyun.com",
    initial: "通",
    color: "#615ced",
  },
  {
    key: "moonshot",
    name: "Kimi",
    protocol: "openai",
    base_url: "https://api.moonshot.cn/v1",
    models: ["moonshot-v1-8k", "moonshot-v1-32k", "kimi-k2-0711-preview"],
    home: "https://platform.moonshot.cn",
    initial: "K",
    color: "#7a5cff",
  },
  {
    key: "zhipu",
    name: "智谱 GLM",
    protocol: "openai",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-4-flash", "glm-4-plus", "glm-4.5"],
    home: "https://open.bigmodel.cn",
    initial: "智",
    color: "#2f6bff",
  },
  {
    key: "siliconflow",
    name: "SiliconFlow",
    protocol: "openai",
    base_url: "https://api.siliconflow.cn/v1",
    models: ["Qwen/Qwen2.5-7B-Instruct", "deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-8B"],
    home: "https://siliconflow.cn",
    initial: "S",
    color: "#6b4bff",
  },
  {
    key: "openrouter",
    name: "OpenRouter",
    protocol: "openai",
    base_url: "https://openrouter.ai/api/v1",
    models: [
      "openai/gpt-4o-mini",
      "anthropic/claude-sonnet-4",
      "google/gemini-2.0-flash-001",
      "deepseek/deepseek-chat",
    ],
    home: "https://openrouter.ai",
    initial: "R",
    color: "#6366f1",
  },
  {
    key: "anthropic",
    name: "Anthropic",
    protocol: "anthropic",
    base_url: "https://api.anthropic.com/v1",
    models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-3-5-haiku-latest"],
    home: "https://console.anthropic.com",
    initial: "A",
    color: "#d97757",
  },
  {
    key: "gemini",
    name: "Gemini",
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"],
    home: "https://aistudio.google.com",
    initial: "G",
    color: "#4285f4",
  },
  {
    key: "ollama",
    name: "Ollama 本地",
    protocol: "openai",
    base_url: "http://127.0.0.1:11434/v1",
    models: ["llama3.2", "qwen2.5", "deepseek-r1:7b"],
    home: "https://ollama.com",
    initial: "L",
    color: "#525252",
  },
  {
    key: "groq",
    name: "Groq",
    protocol: "openai",
    base_url: "https://api.groq.com/openai/v1",
    models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
    home: "https://console.groq.com",
    initial: "Q",
    color: "#f55036",
  },
  {
    key: "xai",
    name: "xAI Grok",
    protocol: "openai",
    base_url: "https://api.x.ai/v1",
    models: ["grok-4", "grok-3-mini"],
    home: "https://console.x.ai",
    initial: "X",
    color: "#6d28d9",
  },
  {
    key: "ark",
    name: "火山方舟（豆包）",
    protocol: "openai",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-1-5-pro-32k-250115", "doubao-1-5-lite-32k-250115"],
    home: "https://console.volcengine.com/ark",
    initial: "火",
    color: "#1664ff",
  },
  {
    key: "hunyuan",
    name: "腾讯混元",
    protocol: "openai",
    base_url: "https://api.hunyuan.cloud.tencent.com/v1",
    models: ["hunyuan-turbos-latest", "hunyuan-lite"],
    home: "https://cloud.tencent.com/product/hunyuan",
    initial: "混",
    color: "#0052d9",
  },
  {
    key: "lmstudio",
    name: "LM Studio 本地",
    protocol: "openai",
    base_url: "http://127.0.0.1:1234/v1",
    models: [],
    home: "https://lmstudio.ai",
    initial: "M",
    color: "#7c3aed",
  },
  {
    key: "custom",
    name: "自定义",
    protocol: "openai",
    base_url: "",
    models: [],
    home: "",
    initial: "＋",
    color: "#4c8dff",
  },
];

// 按接口地址推断协议，编辑表单据此自动填协议，用户不必手选
export function inferProtocol(url) {
  const u = (url || "").toLowerCase();
  if (u.includes("/anthropic") || u.includes("anthropic.com")) return "anthropic";
  if (u.includes("generativelanguage.googleapis.com")) return "gemini";
  return "openai";
}

const norm = (u) => (u || "").trim().replace(/\/+$/, "").toLowerCase();

export function presetForProvider(p) {
  if (!p) return null;
  const base = norm(p.base_url);
  if (base) {
    const hit = PRESETS.find((x) => norm(x.base_url) === base);
    if (hit) return hit;
  }
  return PRESETS.find((x) => x.name === p.name) || null;
}
