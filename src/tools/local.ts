import type { Tool } from "./types";

export const getCurrentTime: Tool = {
  name: "get_current_time",
  description: "Returns the current date and time in UTC (ISO 8601).",
  inputSchema: { type: "object", properties: {} },
  source: "local",
  async execute() {
    return { content: new Date().toISOString() };
  },
};

export const LOCAL_TOOLS: readonly Tool[] = [getCurrentTime];
