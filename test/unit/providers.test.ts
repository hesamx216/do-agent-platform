import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider, toAnthropicMessages } from "../../src/llm/anthropic";
import { OpenAICompatibleProvider, toOpenAIMessages } from "../../src/llm/openai";
import type { ChatMessage, ChatRequest } from "../../src/llm/types";

function sseFetch(frames: string[], captured: { url?: string; body?: unknown; headers?: HeadersInit }) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url);
    captured.body = JSON.parse(String(init?.body));
    captured.headers = init?.headers;
    const enc = new TextEncoder();
    // Split into small, misaligned chunks to exercise the SSE parser's buffering.
    const raw = enc.encode(frames.join(""));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < raw.length; i += 7) c.enqueue(raw.slice(i, i + 7));
        c.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}

const history: ChatMessage[] = [
  { role: "user", content: "Look up INV-1001" },
  { role: "assistant", content: "Checking.", toolCalls: [{ id: "c1", name: "lookup_invoice", input: { invoice_id: "INV-1001" } }] },
  { role: "tool", toolCallId: "c1", name: "lookup_invoice", content: '{"status":"paid"}' },
];
const request: ChatRequest = {
  system: "be helpful",
  messages: history,
  tools: [{ name: "lookup_invoice", description: "d", inputSchema: { type: "object" } }],
};

describe("AnthropicProvider", () => {
  it("streams text and assembles tool calls from input_json_delta", async () => {
    const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const captured: { url?: string; body?: unknown } = {};
    const provider = new AnthropicProvider({
      apiKey: "k",
      model: "claude-test",
      fetch: sseFetch(
        [
          ev("message_start", { message: {} }),
          ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Let me " } }),
          ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "check." } }),
          ev("content_block_start", { index: 1, content_block: { type: "tool_use", id: "tu_1", name: "lookup_invoice" } }),
          ev("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"invoice_' } }),
          ev("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: 'id":"INV-1002"}' } }),
          ev("message_delta", { delta: { stop_reason: "tool_use" } }),
          ev("message_stop", {}),
        ],
        captured,
      ),
    });
    const deltas: string[] = [];
    const res = await provider.chat(request, (d) => deltas.push(d));
    expect(deltas.join("")).toBe("Let me check.");
    expect(res).toEqual({
      content: "Let me check.",
      toolCalls: [{ id: "tu_1", name: "lookup_invoice", input: { invoice_id: "INV-1002" } }],
      stopReason: "tool_use",
    });
    expect(captured.url).toBe("https://api.anthropic.com/v1/messages");
    expect(captured.body).toMatchObject({ model: "claude-test", stream: true, system: "be helpful" });
  });

  it("maps neutral history to alternating roles with tool_result blocks", () => {
    expect(toAnthropicMessages([...history, { role: "user", content: "thanks" }])).toEqual([
      { role: "user", content: [{ type: "text", text: "Look up INV-1001" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "c1", name: "lookup_invoice", input: { invoice_id: "INV-1001" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: '{"status":"paid"}' },
          { type: "text", text: "thanks" },
        ],
      },
    ]);
  });

  it("surfaces HTTP errors", async () => {
    const provider = new AnthropicProvider({
      apiKey: "k",
      model: "m",
      fetch: (async () => new Response("overloaded", { status: 529 })) as unknown as typeof fetch,
    });
    await expect(provider.chat(request)).rejects.toThrow("Anthropic API error 529");
  });
});

describe("OpenAICompatibleProvider", () => {
  it("streams text and assembles indexed tool-call fragments", async () => {
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const captured: { url?: string; body?: unknown } = {};
    const provider = new OpenAICompatibleProvider({
      apiKey: "k",
      model: "gpt-test",
      baseUrl: "https://llm.example/v1",
      fetch: sseFetch(
        [
          chunk({ role: "assistant", content: "On " }),
          chunk({ content: "it." }),
          chunk({ tool_calls: [{ index: 0, id: "call_a", function: { name: "lookup_invoice", arguments: '{"invoice' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '_id":"INV-1"}' } }] }),
          chunk({ tool_calls: [{ index: 1, id: "call_b", function: { name: "list_customers", arguments: "{}" } }] }),
          chunk({}, "tool_calls"),
          "data: [DONE]\n\n",
        ],
        captured,
      ),
    });
    const deltas: string[] = [];
    const res = await provider.chat(request, (d) => deltas.push(d));
    expect(deltas.join("")).toBe("On it.");
    expect(res.toolCalls).toEqual([
      { id: "call_a", name: "lookup_invoice", input: { invoice_id: "INV-1" } },
      { id: "call_b", name: "list_customers", input: {} },
    ]);
    expect(res.stopReason).toBe("tool_use");
    expect(captured.url).toBe("https://llm.example/v1/chat/completions");
  });

  it.each([["stop", "end_turn"], ["eos_token", "end_turn"], ["length", "max_tokens"], [null, "other"]])("maps finish_reason %s to %s", async (finish, expected) => {
    const frames = [`data: ${JSON.stringify({ choices: [{ delta: { content: "x" }, finish_reason: finish }] })}\n\n`];
    const provider = new OpenAICompatibleProvider({ apiKey: "k", model: "m", fetch: sseFetch(frames, {}) });
    expect((await provider.chat(request)).stopReason).toBe(expected);
  });

  it("surfaces an error sent in the middle of the stream", async () => {
    const frames = ['data: {"choices":[{"delta":{"content":"The total is 4"}}]}\n\n', 'data: {"error":{"message":"overloaded"}}\n\n'];
    const provider = new OpenAICompatibleProvider({ apiKey: "k", model: "m", fetch: sseFetch(frames, {}) });
    await expect(provider.chat(request)).rejects.toThrow("OpenAI stream error: overloaded");
  });

  it("maps neutral history to OpenAI messages", () => {
    expect(toOpenAIMessages("sys", history)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "Look up INV-1001" },
      {
        role: "assistant",
        content: "Checking.",
        tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_invoice", arguments: '{"invoice_id":"INV-1001"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: '{"status":"paid"}' },
    ]);
  });
});

describe("time limit", () => {
  it.each([AnthropicProvider, OpenAICompatibleProvider])("%o gives up on a model that never answers", async (Provider) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
    const hangs = ((_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    try {
      await expect(new Provider({ apiKey: "k", model: "m", fetch: hangs }).chat(request)).rejects.toThrow("timeout");
    } finally {
      spy.mockRestore();
    }
  }, 1000);
});
