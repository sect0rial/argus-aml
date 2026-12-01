#!/usr/bin/env node
"use strict";
// Argus for the Claude desktop app. The app starts MCP servers as local programs that talk JSON-RPC over
// stdin/stdout, and the Argus server is remote (HTTP, key in a header). This file passes each message from the app to
// the Argus server and each answer back, nothing else. `argus-aml init` copies it to ~/.config/argus/bridge.js and
// points the app at it, so the app runs it with no network install and no npx at start-up.
//
// The key is read from ~/.config/argus/key when the app starts it; it is never written into the app's config file.
// No dependencies.
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_MCP = "https://argus.unbackoffice.com/mcp";
const MCP = process.env.ARGUS_MCP_URL || DEFAULT_MCP;
const KEY_FILE = path.join(os.homedir(), ".config", "argus", "key");
const log = (s) => process.stderr.write("argus bridge: " + s + "\n");

if (MCP !== DEFAULT_MCP && !/^(https:\/\/[^\s/?#@]+|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?)(\/[^\s?#@]*)?\/mcp$/.test(MCP)) {
  log("ARGUS_MCP_URL must be an https URL ending in /mcp (http only for localhost)");
  process.exit(1);
}

let key = "";
try {
  key = fs.readFileSync(KEY_FILE, "utf8").trim();
} catch (e) {
  log("no key at " + KEY_FILE + ". Run `npx argus-aml init` first.");
  process.exit(1);
}

let session = "";      // Mcp-Session-Id, if the server gives one
let protocol = "";     // the protocol version agreed in initialize
let ready = null;      // the initialize exchange: every other message waits for it

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function errorFor(msg, text) {
  if (msg && msg.id !== undefined && msg.id !== null) {
    write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: text } });
  }
}

// Messages in an SSE body: each event's data lines joined.
function sseMessages(body) {
  const out = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (data.length) out.push(data.join("\n"));
  }
  return out;
}

async function send(msg) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "X-API-Key": key,
  };
  if (session) headers["Mcp-Session-Id"] = session;
  if (protocol) headers["MCP-Protocol-Version"] = protocol;
  let r;
  try {
    r = await fetch(MCP, { method: "POST", headers, body: JSON.stringify(msg) });
  } catch (e) {
    log("couldn't reach " + MCP);
    return errorFor(msg, "Couldn't reach Argus. Check your connection and try again.");
  }
  const sid = r.headers.get("mcp-session-id");
  if (sid) session = sid;
  const body = await r.text();
  if (!r.ok) {
    log("HTTP " + r.status + " for " + (msg.method || "a reply"));
    let detail = "";
    try { detail = JSON.parse(body).detail || ""; } catch (e) { /* not JSON */ }
    if (r.status === 401 || r.status === 403) detail = detail || "The API key was refused. Run `npx argus-aml init` again.";
    return errorFor(msg, "Argus returned HTTP " + r.status + (detail ? ": " + detail : ""));
  }
  if (!body.trim()) return;                                   // 202 for a notification
  const texts = (r.headers.get("content-type") || "").includes("text/event-stream") ? sseMessages(body) : [body];
  for (const t of texts) {
    let m;
    try { m = JSON.parse(t); } catch (e) { log("an answer that isn't JSON was dropped"); continue; }
    if (msg.method === "initialize" && m.result && m.result.protocolVersion) protocol = m.result.protocolVersion;
    write(m);
  }
}

function handle(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { log("a message that isn't JSON was dropped"); return; }
  if (msg.method === "initialize") {
    session = "";
    protocol = "";
    ready = send(msg);
    return;
  }
  (ready || Promise.resolve()).then(() => send(msg));
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    handle(buf.slice(0, i));
    buf = buf.slice(i + 1);
  }
});
process.stdin.on("end", () => { if (buf) handle(buf); });
