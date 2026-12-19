import { describe, expect, it } from "vitest";
import { hasScope, issueToken, MAX_TTL_SECONDS, TokenError, verifyToken } from "../../src/auth/token";

const SECRET = "unit-test-secret-unit-test-secret-0123";
const opts = { userId: "user-42", actor: "agent:session-1", scopes: ["invoices:read", "customers:read"] };

describe("delegation tokens", () => {
  it("round-trips user, actor and scopes", async () => {
    const p = await verifyToken(SECRET, await issueToken(SECRET, opts));
    expect(p.userId).toBe("user-42");
    expect(p.actor).toBe("agent:session-1");
    expect(p.scopes).toEqual(["invoices:read", "customers:read"]);
    expect(hasScope(p, "invoices:read")).toBe(true);
    expect(hasScope(p, "invoices:write")).toBe(false);
    expect(hasScope(p, undefined)).toBe(true);
  });

  it("caps the lifetime and rejects expired tokens", async () => {
    const now = Date.now();
    const token = await issueToken(SECRET, { ...opts, ttlSeconds: 86_400, now });
    const p = await verifyToken(SECRET, token, now);
    expect(p.expiresAt - now).toBeLessThanOrEqual(MAX_TTL_SECONDS * 1000);
    await expect(verifyToken(SECRET, token, now + (MAX_TTL_SECONDS + 1) * 1000)).rejects.toThrow("expired");
  });

  it("rejects tampered payloads, wrong secrets and alg=none", async () => {
    const token = await issueToken(SECRET, opts);
    const [h, b, s] = token.split(".") as [string, string, string];
    const forged = JSON.parse(atob(b.replace(/-/g, "+").replace(/_/g, "/"))) as { scope: string };
    forged.scope = "invoices:read invoices:write";
    const forgedBody = btoa(JSON.stringify(forged)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await expect(verifyToken(SECRET, `${h}.${forgedBody}.${s}`)).rejects.toThrow("bad signature");
    await expect(verifyToken("another-secret-another-secret-0123456", token)).rejects.toThrow("bad signature");

    const none = btoa(JSON.stringify({ alg: "none" })).replace(/=+$/, "");
    await expect(verifyToken(SECRET, `${none}.${b}.`)).rejects.toThrow("unsupported alg");
    await expect(verifyToken(SECRET, "garbage")).rejects.toBeInstanceOf(TokenError);
  });

  it("rejects future-dated, malformed and actor-less tokens", async () => {
    const yearAhead = Date.now() + 365 * 86_400_000;
    const future = await issueToken(SECRET, { ...opts, now: yearAhead });
    await expect(verifyToken(SECRET, future)).rejects.toThrow("future");

    const [h, b] = (await issueToken(SECRET, opts)).split(".") as [string, string];
    await expect(verifyToken(SECRET, `${h}.${b}.!!!`)).rejects.toBeInstanceOf(TokenError);
    await expect(verifyToken(SECRET, `${h}.${btoa("null")}.sig`)).rejects.toThrow("malformed");
    await expect(verifyToken(SECRET, await issueToken(SECRET, { ...opts, actor: "" }))).rejects.toThrow("actor");
    await expect(issueToken(SECRET, { ...opts, ttlSeconds: 0 })).rejects.toThrow("positive");
  });

  it("refuses short secrets", async () => {
    await expect(issueToken("short", opts)).rejects.toThrow("at least 32");
  });
});
