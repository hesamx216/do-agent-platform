// Script (non-module) declaration file so these merge into the global `Cloudflare` namespace.
type AppEnv = import("../../src/env").Env;

declare namespace Cloudflare {
  interface Env extends AppEnv {}
  interface GlobalProps {
    mainModule: typeof import("../../src/index");
    durableNamespaces: "AgentSession";
  }
}
