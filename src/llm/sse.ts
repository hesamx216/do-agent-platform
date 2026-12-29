/** Minimal Server-Sent Events parser over a fetch body; yields each event's `data`. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let data: string[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (done) {
      if (data.length) yield data.join("\n");
      return;
    }
  }
}

export async function assertOk(res: Response, provider: string): Promise<ReadableStream<Uint8Array>> {
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`${provider} API error ${res.status}: ${text.slice(0, 500)}`);
  }
  return res.body;
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const v: unknown = JSON.parse(raw);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
