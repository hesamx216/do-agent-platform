import { AnthropicProvider } from "./anthropic";
import { MockProvider } from "./mock";
import { OpenAICompatibleProvider } from "./openai";
import type { LLMProvider } from "./types";

export interface ProviderEnv {
  LLM_PROVIDER?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_BASE_URL?: string;
}

/** Picks the provider from configuration. Everything else in the framework only sees `LLMProvider`. */
export function createProvider(env: ProviderEnv): LLMProvider {
  switch (env.LLM_PROVIDER ?? "mock") {
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
      return new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL ?? "claude-sonnet-4-5" });
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
      return new OpenAICompatibleProvider({
        apiKey: env.OPENAI_API_KEY,
        model: env.OPENAI_MODEL ?? "gpt-4o-mini",
        ...(env.OPENAI_BASE_URL && { baseUrl: env.OPENAI_BASE_URL }),
      });
    case "mock":
      return new MockProvider();
    default:
      throw new Error(`Unknown LLM_PROVIDER "${env.LLM_PROVIDER}"`);
  }
}

export type { LLMProvider } from "./types";
