/** Mints a delegation token locally: `npm run token -- <userId> <sessionId> [scope ...]` (reads JWT_SECRET from env or .dev.vars). */
import { existsSync, readFileSync } from "node:fs";
import { issueToken } from "../src/auth/token";

const [userId, sessionId, ...scopes] = process.argv.slice(2);
if (!userId || !sessionId) {
  console.error("usage: npm run token -- <userId> <sessionId> [scope ...]");
  process.exit(1);
}
const fromDevVars = existsSync(".dev.vars") ? /^JWT_SECRET=(.*)$/m.exec(readFileSync(".dev.vars", "utf8"))?.[1]?.trim() : undefined;
const secret = process.env.JWT_SECRET ?? fromDevVars;
if (!secret) {
  console.error("JWT_SECRET not found in the environment or .dev.vars");
  process.exit(1);
}
const granted = scopes.length ? scopes : ["customers:read", "invoices:read", "invoices:write"];
console.log(await issueToken(secret, { userId, actor: `agent:${sessionId}`, scopes: granted, ttlSeconds: 900 }));
