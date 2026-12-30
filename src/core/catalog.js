/**
 * Unified model catalog across supported API providers (+ optional local Ollama).
 * Tiers:
 *   - fast: low latency, triage, summaries, simple Q&A
 *   - balanced: everyday coding, tool use, reasoning
 *   - frontier: deep architecture, hard debugging, multi-step synthesis
 */

export const PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    envKey: 'GEMINI_API_KEY',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresKey: true,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    envKey: 'OPENAI_API_KEY',
    baseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    envKey: 'ANTHROPIC_API_KEY',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresKey: true,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter (Free :free Models)',
    envKey: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresKey: true,
  },
  groq: {
    id: 'groq',
    name: 'Groq (Free Open-Source · No Card)',
    envKey: 'GROQ_API_KEY',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresKey: true,
  },
  nvidia: {
    id: 'nvidia',
    name: 'NVIDIA NIM (Free Open-Source · No Card)',
    envKey: 'NVIDIA_API_KEY',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    requiresKey: true,
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral AI (Free Experiment · No Card)',
    envKey: 'MISTRAL_API_KEY',
    baseUrl: 'https://api.mistral.ai/v1',
    requiresKey: true,
  },
  cerebras: {
    id: 'cerebras',
    name: 'Cerebras (Requires Card)',
    envKey: 'CEREBRAS_API_KEY',
    baseUrl: 'https://api.cerebras.ai/v1',
    requiresKey: true,
  },
  zai: {
    id: 'zai',
    name: 'Z.AI (GLM Flash · Free Tier)',
    envKey: 'ZAI_API_KEY',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    requiresKey: true,
  },
  sambanova: {
    id: 'sambanova',
    name: 'SambaNova Cloud (Free Tier · No Card)',
    envKey: 'SAMBANOVA_API_KEY',
    baseUrl: 'https://api.sambanova.ai/v1',
    requiresKey: true,
  },
  huggingface: {
    id: 'huggingface',
    name: 'Hugging Face (Free Credits · No Card)',
    envKey: 'HF_TOKEN',
    baseUrl: 'https://router.huggingface.co/v1',
    requiresKey: true,
  },
  cohere: {
    id: 'cohere',
    name: 'Cohere (Free Trial · No Card)',
    envKey: 'COHERE_API_KEY',
    baseUrl: 'https://api.cohere.com/compatibility/v1',
    requiresKey: true,
  },
  chutes: {
    id: 'chutes',
    name: 'Chutes AI (Lowkey · Free Tier)',
    envKey: 'CHUTES_API_KEY',
    baseUrl: 'https://llm.chutes.ai/v1',
    requiresKey: true,
  },
  hyperbolic: {
    id: 'hyperbolic',
    name: 'Hyperbolic (Free Trial Credits)',
    envKey: 'HYPERBOLIC_API_KEY',
    baseUrl: 'https://api.hyperbolic.xyz/v1',
    requiresKey: true,
  },
  featherless: {
    id: 'featherless',
    name: 'Featherless AI (Open Weights)',
    envKey: 'FEATHERLESS_API_KEY',
    baseUrl: 'https://api.featherless.ai/v1',
    requiresKey: true,
  },
  deepinfra: {
    id: 'deepinfra',
    name: 'DeepInfra (Open-Source)',
    envKey: 'DEEPINFRA_API_KEY',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    requiresKey: true,
  },
  siliconflow: {
    id: 'siliconflow',
    name: 'SiliconFlow (Free Tier · Qwen/DeepSeek)',
    envKey: 'SILICONFLOW_API_KEY',
    baseUrl: 'https://api.siliconflow.com/v1',
    requiresKey: true,
  },
  novita: {
    id: 'novita',
    name: 'Novita AI (Lowkey Open-Source)',
    envKey: 'NOVITA_API_KEY',
    baseUrl: 'https://api.novita.ai/v3/openai',
    requiresKey: true,
  },
  together: {
    id: 'together',
    name: 'Together AI',
    envKey: 'TOGETHER_API_KEY',
    baseUrl: 'https://api.together.xyz/v1',
    requiresKey: true,
  },
  fireworks: {
    id: 'fireworks',
    name: 'Fireworks AI',
    envKey: 'FIREWORKS_API_KEY',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    requiresKey: true,
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    envKey: 'DEEPSEEK_API_KEY',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresKey: true,
  },
  xai: {
    id: 'xai',
    name: 'xAI (Grok)',
    envKey: 'XAI_API_KEY',
    baseUrl: 'https://api.x.ai/v1',
    requiresKey: true,
  },
  moonshot: {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    envKey: 'MOONSHOT_API_KEY',
    baseUrl: 'https://api.moonshot.ai/v1',
    requiresKey: true,
  },
  baseten: {
    id: 'baseten',
    name: 'Baseten (Serverless Inference)',
    envKey: 'BASETEN_API_KEY',
    baseUrl: 'https://inference.baseten.co/v1',
    requiresKey: true,
  },
  custom: {
    id: 'custom',
    name: 'Custom / Any OpenAI-Compatible API',
    envKey: 'CUSTOM_API_KEY',
    baseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
  },
  unsloth: {
    id: 'unsloth',
    name: 'Unsloth (Local / Hosted OpenAI API)',
    envKey: 'UNSLOTH_API_KEY',
    baseUrl: 'http://127.0.0.1:8000/v1',
    requiresKey: true,
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (Local / Cloud)',
    envKey: 'OLLAMA_API_KEY or OLLAMA_HOST',
    baseUrl: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
    cloudUrl: 'https://ollama.com',
    requiresKey: false,
  },
};

export const MODEL_CATALOG = [
  // Google Gemini
  { id: 'gemini-3.5-flash-lite', provider: 'gemini', tier: 'fast', label: 'Gemini 3.5 Flash-Lite', inputPer1M: 0.1, outputPer1M: 0.4, contextWindow: 1048576 },
  { id: 'gemini-2.5-flash', provider: 'gemini', tier: 'fast', label: 'Gemini 2.5 Flash', inputPer1M: 0.15, outputPer1M: 0.6, contextWindow: 1048576 },
  { id: 'gemini-3.6-flash', provider: 'gemini', tier: 'balanced', label: 'Gemini 3.6 Flash', inputPer1M: 0.25, outputPer1M: 1.0, contextWindow: 1048576 },
  { id: 'gemini-3.8-flash', provider: 'gemini', tier: 'balanced', label: 'Gemini 3.8 Flash', inputPer1M: 0.3, outputPer1M: 1.2, contextWindow: 1048576 },
  { id: 'gemini-4-hydrogen', provider: 'gemini', tier: 'balanced', label: 'Gemini 4 Hydrogen', inputPer1M: 0.5, outputPer1M: 2.0, contextWindow: 1048576 },
  { id: 'gemini-4-neon', provider: 'gemini', tier: 'frontier', label: 'Gemini 4 Neon', inputPer1M: 2.0, outputPer1M: 8.0, contextWindow: 1048576 },
  { id: 'gemini-4-argon', provider: 'gemini', tier: 'frontier', label: 'Gemini 4 Argon', inputPer1M: 1.5, outputPer1M: 6.0, contextWindow: 1048576 },
  { id: 'gemini-4-carbon', provider: 'gemini', tier: 'frontier', label: 'Gemini 4 Carbon', inputPer1M: 3.0, outputPer1M: 12.0, contextWindow: 1048576 },
  { id: 'gemini-2.5-pro', provider: 'gemini', tier: 'frontier', label: 'Gemini 2.5 Pro', inputPer1M: 1.25, outputPer1M: 5.0, contextWindow: 1048576 },

  // OpenAI
  { id: 'gpt-4.1-mini', provider: 'openai', tier: 'fast', label: 'GPT-4.1 Mini', inputPer1M: 0.4, outputPer1M: 1.6, contextWindow: 1047576 },
  { id: 'gpt-4.1', provider: 'openai', tier: 'balanced', label: 'GPT-4.1', inputPer1M: 2.0, outputPer1M: 8.0, contextWindow: 1047576 },
  { id: 'o4-mini', provider: 'openai', tier: 'balanced', label: 'o4-mini', inputPer1M: 1.1, outputPer1M: 4.4, contextWindow: 200000 },
  { id: 'o3', provider: 'openai', tier: 'frontier', label: 'o3', inputPer1M: 2.0, outputPer1M: 8.0, contextWindow: 200000 },

  // Anthropic
  { id: 'claude-haiku-4-5', provider: 'anthropic', tier: 'fast', label: 'Claude Haiku 4.5', inputPer1M: 0.8, outputPer1M: 4.0, contextWindow: 200000 },
  { id: 'claude-sonnet-4-5', provider: 'anthropic', tier: 'balanced', label: 'Claude Sonnet 4.5', inputPer1M: 3.0, outputPer1M: 15.0, contextWindow: 200000 },
  { id: 'claude-opus-4-5', provider: 'anthropic', tier: 'frontier', label: 'Claude Opus 4.5', inputPer1M: 15.0, outputPer1M: 75.0, contextWindow: 200000 },

  // OpenRouter (including zero-cost :free open-source endpoints & auto-router)
  { id: 'openrouter/free', rawId: 'openrouter/free', provider: 'openrouter', tier: 'balanced', label: 'OR · Auto Free Router', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },
  { id: 'qwen/qwen3-coder:free', rawId: 'qwen/qwen3-coder:free', provider: 'openrouter', tier: 'balanced', label: 'OR · Qwen3 Coder (Free)', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },
  { id: 'deepseek/deepseek-r1:free', rawId: 'deepseek/deepseek-r1:free', provider: 'openrouter', tier: 'frontier', label: 'OR · DeepSeek R1 (Free)', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },
  { id: 'meta-llama/llama-3.3-70b-instruct:free', rawId: 'meta-llama/llama-3.3-70b-instruct:free', provider: 'openrouter', tier: 'fast', label: 'OR · Llama 3.3 70B (Free)', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },
  { id: 'google/gemini-3.8-flash', provider: 'openrouter', tier: 'balanced', label: 'OR · Gemini 3.8 Flash', inputPer1M: 0.3, outputPer1M: 1.2, contextWindow: 1048576 },
  { id: 'anthropic/claude-sonnet-4-5', provider: 'openrouter', tier: 'balanced', label: 'OR · Claude Sonnet 4.5', inputPer1M: 3.0, outputPer1M: 15.0, contextWindow: 200000 },
  { id: 'deepseek/deepseek-r1', provider: 'openrouter', tier: 'frontier', label: 'OR · DeepSeek R1', inputPer1M: 0.55, outputPer1M: 2.19, contextWindow: 128000 },

  // Groq (Free Open-Source OpenAI-compatible inference)
  { id: 'groq:openai/gpt-oss-120b', rawId: 'openai/gpt-oss-120b', provider: 'groq', tier: 'balanced', label: 'Groq · GPT-OSS 120B', inputPer1M: 0, outputPer1M: 0, contextWindow: 131072 },
  { id: 'groq:openai/gpt-oss-20b', rawId: 'openai/gpt-oss-20b', provider: 'groq', tier: 'fast', label: 'Groq · GPT-OSS 20B', inputPer1M: 0, outputPer1M: 0, contextWindow: 131072 },

  // Cerebras (fast open-weight inference)
  { id: 'cerebras:gpt-oss-120b', rawId: 'gpt-oss-120b', provider: 'cerebras', tier: 'frontier', label: 'Cerebras · GPT-OSS 120B', inputPer1M: 0, outputPer1M: 0, contextWindow: 131072 },

  // NVIDIA NIM (free prototyping on build.nvidia.com — no credit card)
  { id: 'nvidia:meta/llama-3.3-70b-instruct', rawId: 'meta/llama-3.3-70b-instruct', provider: 'nvidia', tier: 'frontier', label: 'NVIDIA · Llama 3.3 70B', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },

  // Mistral AI (free Experiment plan at console.mistral.ai — no credit card)
  { id: 'mistral:mistral-small-latest', rawId: 'mistral-small-latest', provider: 'mistral', tier: 'balanced', label: 'Mistral · Small Latest', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },

  // Z.AI (GLM Flash)
  { id: 'zai:glm-4.7-flash', rawId: 'glm-4.7-flash', provider: 'zai', tier: 'fast', label: 'Z.AI · GLM-4.7 Flash', inputPer1M: 0, outputPer1M: 0, contextWindow: 128000 },
];

export const DEFAULT_TIER_PREFERENCE = {
  fast: ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'zai:glm-4.7-flash', 'groq:openai/gpt-oss-20b', 'gpt-4.1-mini', 'claude-haiku-4-5', 'meta-llama/llama-3.3-70b-instruct:free'],
  balanced: [
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'groq:openai/gpt-oss-120b',
    'mistral:mistral-small-latest',
    'openrouter/free',
    'qwen/qwen3-coder:free',
    'claude-sonnet-4-5',
    'gpt-4.1',
    'google/gemini-3.8-flash',
  ],
  frontier: [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-2.5-pro',
    'groq:openai/gpt-oss-120b',
    'nvidia:meta/llama-3.3-70b-instruct',
    'cerebras:gpt-oss-120b',
    'deepseek/deepseek-r1:free',
    'claude-opus-4-5',
    'o3',
    'deepseek/deepseek-r1',
  ],
};

export function findModel(modelId, extraModels = []) {
  if (!modelId) return null;
  const known = MODEL_CATALOG.find((m) => m.id === modelId) || extraModels.find((m) => m.id === modelId);
  if (known) return known;

  if (modelId.startsWith('ollama:')) {
    const raw = modelId.slice(7);
    return {
      id: modelId,
      rawId: raw,
      provider: 'ollama',
      tier: 'balanced',
      label: `Ollama · ${raw}`,
      inputPer1M: 0,
      outputPer1M: 0,
      contextWindow: 65536,
    };
  }

  for (const [prefix, provider, title] of [
    ['groq:', 'groq', 'Groq'],
    ['nvidia:', 'nvidia', 'NVIDIA'],
    ['mistral:', 'mistral', 'Mistral'],
    ['cerebras:', 'cerebras', 'Cerebras'],
  ]) {
    if (modelId.startsWith(prefix)) {
      const raw = modelId.slice(prefix.length);
      return {
        id: modelId,
        rawId: raw,
        provider,
        tier: 'balanced',
        label: `${title} · ${raw}`,
        inputPer1M: 0,
        outputPer1M: 0,
        contextWindow: 131072,
      };
    }
  }

  if (modelId.includes('/')) {
    return {
      id: modelId,
      provider: 'openrouter',
      tier: 'balanced',
      label: `OR · ${modelId}`,
      inputPer1M: 0,
      outputPer1M: 0,
      contextWindow: 128000,
    };
  }
  return null;
}

export function estimateCostUsd(modelId, inputTokens = 0, outputTokens = 0) {
  const model = findModel(modelId);
  if (!model) return 0;
  return (inputTokens / 1_000_000) * model.inputPer1M + (outputTokens / 1_000_000) * model.outputPer1M;
}
