import { assertOk, parseJsonObject, parseSse } from "./sse";
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider, StopReason } from "./types";
import { MAX_OUTPUT_TOKENS, MODEL_TIMEOUT_MS } from "./types";

type OpenAIMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface OpenAIOptions {
  apiKey: string;
  model: string;
  /** Any OpenAI-compatible Chat Completions endpoint (OpenAI, Azure OpenAI, Workers AI, Groq, vLLM, Ollama...). */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai";
  constructor(private readonly opts: OpenAIOptions) {}

  async chat(request: ChatRequest, onText?: (delta: string) => void): Promise<ChatResponse> {
    const doFetch = this.opts.fetch ?? fetch;
    const res = await doFetch(`${this.opts.baseUrl ?? "https://api.openai.com/v1"}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: this.opts.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: true,
        messages: toOpenAIMessages(request.system, request.messages),
        ...(request.tools.length && {
          tools: request.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }),
      }),
    });

    let content = "";
    let stopReason: StopReason = "other";
    const calls = new Map<number, { id: string; name: string; args: string }>();
    for await (const data of parseSse(await assertOk(res, "OpenAI"))) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as {
        choices?: {
          delta?: {
            content?: string | null;
            tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
          };
          finish_reason?: string | null;
        }[];
        error?: { message?: string };
      };
      if (chunk.error) throw new Error(`OpenAI stream error: ${chunk.error.message ?? data}`);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.delta?.content) {
        content += choice.delta.content;
        onText?.(choice.delta.content);
      }
      for (const tc of choice.delta?.tool_calls ?? []) {
        const c = calls.get(tc.index) ?? { id: "", name: "", args: "" };
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.args += tc.function.arguments;
        calls.set(tc.index, c);
      }
      if (choice.finish_reason) {
        stopReason =
          choice.finish_reason === "tool_calls" ? "tool_use"
          : ["stop", "eos", "eos_token"].includes(choice.finish_reason) ? "end_turn" // some compatible servers send eos
          : choice.finish_reason === "length" ? "max_tokens"
          : "other";
      }
    }
    const toolCalls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({ id: c.id, name: c.name, input: parseJsonObject(c.args) }));
    return { content, toolCalls, stopReason };
  }
}

export function toOpenAIMessages(system: string, messages: ChatMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "tool") out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    else {
      out.push({
        role: "assistant",
        content: m.content || null,
        ...(m.toolCalls?.length && {
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.name, arguments: JSON.stringify(c.input) },
          })),
        }),
      });
    }
  }
  return out;
}
