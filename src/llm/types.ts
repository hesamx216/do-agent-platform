/** Provider-neutral chat types. Adapters translate these to/from each vendor's wire format. */

export type JsonSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string; isError?: boolean };

export const MAX_OUTPUT_TOKENS = 1024;

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "other";

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
}

export interface LLMProvider {
  readonly name: string;
  /** Runs one model call. Text is streamed through `onText` as it arrives; the full response is returned at the end. */
  chat(request: ChatRequest, onText?: (delta: string) => void): Promise<ChatResponse>;
}
