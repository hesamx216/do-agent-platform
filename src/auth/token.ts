/**
 * Short-lived delegation tokens: compact HS256 JWTs carrying the user (`sub`), the acting agent (`act.sub`,
 * RFC 8693 actor claim) and the allowed scopes. Implemented on WebCrypto, so it runs in Workers and Node alike.
 */

export const ISSUER = "do-agent-platform";
export const AUDIENCE = "agent";
export const MAX_TTL_SECONDS = 15 * 60;
const CLOCK_SKEW_SECONDS = 30;

export interface DelegationClaims {
  iss: string;
  aud: string;
  sub: string;
  act: { sub: string };
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface Principal {
  userId: string;
  actor: string;
  scopes: readonly string[];
  expiresAt: number;
  tokenId: string;
}

export class TokenError extends Error {
  override readonly name = "TokenError";
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new TokenError("JWT secret must be at least 32 characters");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export interface IssueOptions {
  userId: string;
  actor: string;
  scopes: readonly string[];
  ttlSeconds?: number;
  now?: number;
}

export async function issueToken(secret: string, opts: IssueOptions): Promise<string> {
  const requested = opts.ttlSeconds ?? 5 * 60;
  if (!Number.isFinite(requested) || requested < 1) throw new TokenError("ttlSeconds must be a positive number");
  const ttl = Math.min(Math.floor(requested), MAX_TTL_SECONDS);
  const iat = Math.floor((opts.now ?? Date.now()) / 1000);
  const claims: DelegationClaims = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: opts.userId,
    act: { sub: opts.actor },
    scope: [...new Set(opts.scopes)].join(" "),
    iat,
    exp: iat + ttl,
    jti: crypto.randomUUID(),
  };
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${header}.${body}`));
  return `${header}.${body}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyToken(secret: string, token: string, now = Date.now()): Promise<Principal> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("malformed token");
  const [header, body, sig] = parts as [string, string, string];

  let parsedHeader: unknown;
  let parsedClaims: unknown;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    parsedHeader = JSON.parse(dec.decode(fromB64url(header)));
    parsedClaims = JSON.parse(dec.decode(fromB64url(body)));
    signature = fromB64url(sig);
  } catch {
    throw new TokenError("malformed token");
  }
  if (!isObject(parsedHeader) || !isObject(parsedClaims)) throw new TokenError("malformed token");
  const claims = parsedClaims as Partial<DelegationClaims>;
  // Pin the algorithm: never trust the header to choose it ("alg: none" / key confusion).
  if (parsedHeader.alg !== "HS256") throw new TokenError("unsupported alg");

  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), signature, enc.encode(`${header}.${body}`));
  if (!ok) throw new TokenError("bad signature");

  const nowSec = Math.floor(now / 1000);
  if (claims.iss !== ISSUER || claims.aud !== AUDIENCE) throw new TokenError("wrong issuer/audience");
  const { exp, iat } = claims;
  if (typeof exp !== "number" || typeof iat !== "number" || !Number.isFinite(exp) || !Number.isFinite(iat)) {
    throw new TokenError("missing iat/exp");
  }
  if (exp <= nowSec) throw new TokenError("token expired");
  if (iat > nowSec + CLOCK_SKEW_SECONDS) throw new TokenError("token issued in the future");
  // Bound the remaining lifetime against the clock too, so a future-dated iat cannot stretch it.
  if (exp - iat > MAX_TTL_SECONDS || exp - nowSec > MAX_TTL_SECONDS) throw new TokenError("token lifetime too long");
  if (typeof claims.sub !== "string" || !claims.sub || typeof claims.act?.sub !== "string" || !claims.act.sub) {
    throw new TokenError("missing subject/actor");
  }
  return {
    userId: claims.sub,
    actor: claims.act.sub,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: exp * 1000,
    tokenId: claims.jti ?? "",
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function hasScope(principal: Principal, required: string | undefined): boolean {
  return required === undefined || principal.scopes.includes(required);
}

export function bearer(request: Request): string | null {
  const h = request.headers.get("Authorization");
  return h?.startsWith("Bearer ") ? h.slice(7) : null;
}
