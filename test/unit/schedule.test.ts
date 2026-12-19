import { describe, expect, it } from "vitest";
import { nextRun, validateSpec } from "../../src/agent/schedule";

describe("schedules", () => {
  it("validates specs", () => {
    expect(validateSpec("daily@09:00")).toBeNull();
    expect(validateSpec("every@3600")).toBeNull();
    expect(validateSpec("daily@24:00")).toMatch(/invalid/);
    expect(validateSpec("every@5")).toMatch(/invalid/);
    expect(validateSpec("cron * * * * *")).toMatch(/invalid/);
  });

  it("computes the next daily run in UTC", () => {
    const before = Date.UTC(2026, 11, 18, 8, 0);
    expect(nextRun("daily@09:00", before)).toBe(Date.UTC(2026, 11, 18, 9, 0));
    const after = Date.UTC(2026, 11, 18, 9, 0);
    expect(nextRun("daily@09:00", after)).toBe(Date.UTC(2026, 11, 19, 9, 0));
  });

  it("computes fixed intervals", () => {
    expect(nextRun("every@60", 1000)).toBe(61_000);
  });
});
