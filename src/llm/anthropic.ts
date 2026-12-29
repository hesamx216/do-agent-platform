import { assertOk, parseJsonObject, parseSse } from "./sse";
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider, StopReason, ToolCall } from "./types";
import { MAX_OUTPUT_TOKENS, MODEL_TIMEOUT_MS } from "./types";

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: ContentBlock[];
}

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
}

/** Anthropic Messages API adapter (streaming, tool use). */
export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  constructor(private readonly opts: AnthropicOptions) {}

  async chat(request: ChatRequest, onText?: (delta: string) => void): Promise<ChatResponse> {
    const doFetch = this.opts.fetch ?? fetch;
    const res = await doFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "x-api-key": this.opts.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.opts.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: true,
        system: request.system,
        messages: toAnthropicMessages(request.messages),
        tools: request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      }),
    });

    let content = "";
    let stopReason: StopReason = "other";
    const blocks = new Map<number, { id: string; name: string; json: string }>();
    for await (const data of parseSse(await assertOk(res, "Anthropic"))) {
      const ev = JSON.parse(data) as {
        type: string;
        index?: number;
        content_block?: { type: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
        error?: { message?: string };
      };
      if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
        blocks.set(ev.index ?? 0, { id: ev.content_block.id ?? "", name: ev.content_block.name ?? "", json: "" });
      } else if (ev.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          content += ev.delta.text;
          onText?.(ev.delta.text);
        } else if (ev.delta?.type === "input_json_delta") {
          const b = blocks.get(ev.index ?? 0);
          if (b) b.json += ev.delta.partial_json ?? "";
        }
      } else if (ev.type === "message_delta" && ev.delta?.stop_reason) {
        stopReason = mapStop(ev.delta.stop_reason);
      } else if (ev.type === "error") {
        throw new Error(`Anthropic stream error: ${ev.error?.message ?? data}`);
      }
    }
    const toolCalls: ToolCall[] = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, b]) => ({ id: b.id, name: b.name, input: parseJsonObject(b.json) }));
    return { content, toolCalls, stopReason };
  }
}

function mapStop(s: string): StopReason {
  return s === "end_turn" || s === "tool_use" || s === "max_tokens" ? s : "other";
}

/** Anthropic needs tool results as `tool_result` blocks in a user turn, and strictly alternating roles. */
export function toAnthropicMessages(messages: ChatMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: AnthropicMessage["role"], blocks: ContentBlock[]): void => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "user") push("user", [{ type: "text", text: m.content }]);
    else if (m.role === "tool") {
      push("user", [
        { type: "tool_result", tool_use_id: m.toolCallId, content: m.content, ...(m.isError && { is_error: true }) },
      ]);
    } else {
      const blocks: ContentBlock[] = m.content ? [{ type: "text", text: m.content }] : [];
      for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      if (blocks.length) push("assistant", blocks);
    }
  }
  return out;
}
