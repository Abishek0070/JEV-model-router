import { AnthropicProvider, GeminiProvider } from "./native.js";
import { MockProvider, OpenAICompatibleProvider } from "./openaiCompatible.js";
import type { LLMProvider } from "./base.js";
import type { AppConfig } from "../types.js";

export function buildProviders(): Map<string, LLMProvider> {
  const m = new Map<string, LLMProvider>();
  m.set("openai", new OpenAICompatibleProvider("openai", "https://api.openai.com/v1", process.env.OPENAI_API_KEY || ""));
  m.set("groq", new OpenAICompatibleProvider("groq", "https://api.groq.com/openai/v1", process.env.GROQ_API_KEY || ""));
  m.set("ollama", new OpenAICompatibleProvider("ollama", process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1", ""));
  m.set("anthropic", new AnthropicProvider());
  m.set("gemini", new GeminiProvider());
  m.set("mock", new MockProvider());
  return m;
}

// Limit each route to models that can actually be called, so the free mock
// never outscores (or stands in for) a real model. A route with no usable
// real model is left as is, which keeps zero-key dev working on the mock.
export function keepUsableModels(cfg: AppConfig, providers: Map<string, LLMProvider>): void {
  for (const route of Object.values(cfg.routes)) {
    const usable = route.allow.filter((id) => providers.get(cfg.models[id]?.provider)?.configured);
    if (usable.length) route.allow = usable;
  }
}
