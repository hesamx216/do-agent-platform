/** Tiny dev console served at `/` for trying the agent under `wrangler dev`. */
export const DEMO_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>do-agent-platform</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; color: #1f2328; }
  #log { border: 1px solid #d0d7de; border-radius: 6px; padding: .75rem; height: 420px; overflow-y: auto; white-space: pre-wrap; }
  .user { color: #0969da; } .tool { color: #6e7781; font-family: ui-monospace, monospace; font-size: 12px; }
  .approval { background: #fff8c5; padding: .5rem; border-radius: 6px; margin: .25rem 0; } .err { color: #cf222e; }
  form { display: flex; gap: .5rem; margin-top: .5rem; } input[type=text] { flex: 1; padding: .4rem; }
  label { margin-right: .75rem; }
</style></head><body>
<h1>do-agent-platform</h1>
<p>Session <input id="sid" value="demo" size="10"> user <input id="uid" value="alice" size="8">
<label><input type="checkbox" class="scope" value="customers:read" checked>customers:read</label>
<label><input type="checkbox" class="scope" value="invoices:read" checked>invoices:read</label>
<label><input type="checkbox" class="scope" value="invoices:write" checked>invoices:write</label>
<button id="connect">Connect</button></p>
<div id="log"></div>
<form id="f"><input id="msg" type="text" placeholder="Try: list overdue customers / send a reminder for INV-1002" autocomplete="off"><button>Send</button></form>
<script>
const $ = (id) => document.getElementById(id);
const log = $("log"); let ws, current;
function line(text, cls) { const d = document.createElement("div"); if (cls) d.className = cls; d.textContent = text; log.append(d); log.scrollTop = log.scrollHeight; return d; }
function approval(p) {
  const d = line("Approval needed: " + p.tool + " " + JSON.stringify(p.input) + "  ", "approval");
  for (const kind of ["approve", "reject"]) {
    const b = document.createElement("button"); b.textContent = kind;
    b.onclick = () => { ws.send(JSON.stringify({ type: kind, id: p.id })); d.remove(); }; d.append(b, " ");
  }
}
$("connect").onclick = async () => {
  const sessionId = $("sid").value, scopes = [...document.querySelectorAll(".scope:checked")].map((c) => c.value);
  const res = await fetch("/dev/token", { method: "POST", body: JSON.stringify({ userId: $("uid").value, sessionId, scopes }) });
  if (!res.ok) return line(await res.text(), "err");
  const { token } = await res.json();
  ws?.close(); log.textContent = "";
  ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/agents/" + sessionId + "/ws?token=" + token);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "ready") { for (const h of m.history) if (h.role !== "tool") line((h.role === "user" ? "> " : "") + h.content, h.role === "user" ? "user" : ""); if (m.pending) approval(m.pending); }
    else if (m.type === "text_delta") { current ??= line(""); current.textContent += m.text; }
    else if (m.type === "tool_call") { current = null; line("-> " + m.name + " " + JSON.stringify(m.input), "tool"); }
    else if (m.type === "tool_result") line("<- " + m.content.slice(0, 300), "tool");
    else if (m.type === "approval_request") { current = null; approval(m); }
    else if (m.type === "done") current = null;
    else if (m.type === "error" || m.type === "warning") line(m.message, "err");
  };
  ws.onclose = () => line("disconnected", "err");
};
$("f").onsubmit = (e) => { e.preventDefault(); const text = $("msg").value.trim(); if (!text || !ws) return; current = null; line("> " + text, "user"); ws.send(JSON.stringify({ type: "message", text })); $("msg").value = ""; };
</script></body></html>`;
