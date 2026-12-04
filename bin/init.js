#!/usr/bin/env node
"use strict";
// npx argus-aml init: get a sandbox key (or take yours) and add the Argus MCP server to the agents on this machine.
//
// Everything this script does, and nothing else:
//   1. POST https://argus.unbackoffice.com/v1/founder/sandbox-key, only when no key is given or already saved
//      With --login instead: POST /v1/founder/device, open the sign-in page in your browser, and ask
//      /v1/founder/device/poll every few seconds until you have signed in; your live key comes back to this script
//      only (it is never printed, and never shown in the browser)
//   2. write ~/.config/argus/key, readable only by you
//   3. add the Argus server to the agents it finds on this machine:
//        Claude Code   `claude mcp add` (needs the Claude Code CLI on PATH)
//        Cursor        ~/.cursor/mcp.json
//        Codex         ~/.codex/config.toml
//        Windsurf      ~/.codeium/windsurf/mcp_config.json
//        Gemini CLI    ~/.gemini/settings.json
//        Claude app    the app's claude_desktop_config.json, pointing at a copy of bin/bridge.js in ~/.config/argus
// It sends nothing else anywhere and collects no telemetry. `--print` shows these steps without doing them.
//
// Your own key: `--key-stdin` asks for it without showing it (or reads it from a pipe), and ARGUS_API_KEY in the
// environment works too. `--key ak_...` still works, but it leaves the key in your shell history.
if (typeof fetch !== "function") {
  console.error("✗ argus-aml needs Node.js 18 or newer, and this is Node " + process.versions.node + ".");
  console.error("  Install the current LTS from https://nodejs.org, then run this again.");
  process.exit(1);
}
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ok = (s) => console.log("✓ " + s);
const warn = (s) => console.error("! " + s);
const fail = (s) => { console.error("✗ " + s); process.exit(1); };
const mask = (key) => (key ? key.slice(0, 6) + "…" : "");

const DEFAULT_API = "https://argus.unbackoffice.com";
const VERSION = require("../package.json").version;

// The key is sent to this URL and the URL is written into the agent configs. Anything other than the default must
// be https (http on this machine only) and confirmed with ARGUS_ALLOW_CUSTOM_URL=1.
function apiBase() {
  const raw = (process.env.ARGUS_API_URL || "").trim();
  if (!raw) return DEFAULT_API;
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    fail("ARGUS_API_URL is not a valid URL. Unset it to use " + DEFAULT_API + ".");
  }
  const plain = !u.username && !u.password && !u.search && !u.hash;
  const url = (u.origin + u.pathname).replace(/\/+$/, "");
  if (plain && url === DEFAULT_API) return DEFAULT_API;
  if (!plain) fail("ARGUS_API_URL must be a plain base URL, with no credentials, query or fragment.");
  const local = u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !local) fail("ARGUS_API_URL must be an https URL (http is accepted for localhost only).");
  if (process.env.ARGUS_ALLOW_CUSTOM_URL !== "1") {
    fail("ARGUS_API_URL points at " + u.host + ". Your key would be sent there and that address written into your " +
      "agent configs. Set ARGUS_ALLOW_CUSTOM_URL=1 if that is intended, or unset ARGUS_API_URL.");
  }
  return url;
}

const API = apiBase();
const MCP = API + "/mcp";
const HOME = os.homedir();
const KEY_FILE = path.join(HOME, ".config", "argus", "key");
const LOGIN_FILE = path.join(HOME, ".config", "argus", "login.json");   // a sign-in still waiting, between runs
const BRIDGE_FILE = path.join(HOME, ".config", "argus", "bridge.js");

// Where the Claude desktop app keeps its config, per platform.
function claudeAppDir() {
  if (process.platform === "darwin") return path.join(HOME, "Library", "Application Support", "Claude");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "Claude");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "Claude");
}

// The node the app should start. process.execPath is the resolved binary, which for Homebrew or nvm is a versioned
// path that an upgrade deletes. The `node` on PATH (e.g. /opt/homebrew/bin/node) survives upgrades: use it when it is
// the same program as the one running now.
function stableNode() {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8" });
  const found = r.status === 0 ? String(r.stdout || "").split(/\r?\n/)[0].trim() : "";
  try {
    if (found && path.isAbsolute(found) && fs.realpathSync(found) === fs.realpathSync(process.execPath)) return found;
  } catch (e) { /* fall back */ }
  return process.execPath;
}

// Copy the bridge next to the key, so the app runs a fixed local file (no npx, no network install at start-up).
function installBridge() {
  const text = fs.readFileSync(path.join(__dirname, "bridge.js"), "utf8");
  writePrivate(BRIDGE_FILE, text);
  return BRIDGE_FILE;
}

// A key goes into an HTTP header, JSON and TOML: printable ASCII only, no spaces, quotes or backslashes.
const validKey = (key) => /^[\x21\x23-\x5b\x5d-\x7e]{8,256}$/.test(key);

// Read a key from standard input: hidden prompt in a terminal, otherwise whatever is piped in.
function readKey() {
  const stdin = process.stdin;
  return new Promise((resolve) => {
    let typed = "";
    stdin.setEncoding("utf8");
    if (!stdin.isTTY) {
      stdin.on("data", (c) => { typed += c; });
      stdin.on("end", () => resolve(typed.trim()));
      return;
    }
    process.stderr.write("API key (hidden): ");
    stdin.setRawMode(true);
    stdin.resume();
    const done = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") { done(); return resolve(typed.trim()); }
        if (ch === "\u0003") { done(); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// Write a file that only its owner can read. The permissions are set before any content is written, also when
// the file already existed with wider ones.
function writePrivate(file, text) {
  const fd = fs.openSync(file, "w", 0o600);
  try {
    try { fs.fchmodSync(fd, 0o600); } catch (e) { /* not supported on this platform */ }
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

function argValue(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return "";
  if (!args[i + 1]) fail(name + " needs a value");
  return args[i + 1];
}

async function sandboxKey() {
  let r;
  try {
    r = await fetch(API + "/v1/founder/sandbox-key", { method: "POST" });
  } catch (e) {
    fail("Couldn't reach " + API + ". Check your connection and try again.");
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.api_key) fail(d.detail || "Couldn't create a sandbox key. Try again shortly.");
  if (!validKey(String(d.api_key))) fail("The server's reply didn't contain a usable key. Try again shortly.");
  return String(d.api_key);
}

// ---- --login: sign in in the browser, the key comes back here --------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How long one run waits for the sign-in: 100 s by default, so an agent's command doesn't time out first (the next run
// carries on). ARGUS_LOGIN_WAIT_SECONDS changes it, up to 590.
function loginWaitMs() {
  const raw = (process.env.ARGUS_LOGIN_WAIT_SECONDS || "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return (Number.isFinite(n) && n >= 0 ? Math.min(n, 590) : 100) * 1000;
}

function readPending() {
  try {
    const d = JSON.parse(fs.readFileSync(LOGIN_FILE, "utf8"));
    if (d && d.device_code && d.user_code && d.api === API && d.expires_at > Date.now()) return d;
  } catch (e) { /* none */ }
  dropPending();
  return null;
}

function savePending(d) {
  fs.mkdirSync(path.dirname(LOGIN_FILE), { recursive: true, mode: 0o700 });
  writePrivate(LOGIN_FILE, JSON.stringify(d) + "\n");
}

function dropPending() {
  try { fs.unlinkSync(LOGIN_FILE); } catch (e) { /* not there */ }
}

// The page to open is built here from a checked code, never taken from the server's reply: a URL handed to `open`,
// `xdg-open` or `cmd /c start` must not be able to carry anything but this page.
function signInUrl(userCode) {
  if (!/^[A-Z]{4}-[A-Z]{4}$/.test(String(userCode))) fail("The server's reply didn't contain a usable sign-in code. Run this again.");
  return API + "/founders/device?code=" + userCode;
}

function openBrowser(url) {
  if (process.env.ARGUS_NO_BROWSER === "1") return false;
  const cmd = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const r = spawnSync(cmd[0], cmd[1], { stdio: "ignore", timeout: 5000 });
    return r.status === 0;
  } catch (e) {
    return false;
  }
}

async function postJson(url, body) {
  let r;
  try {
    r = await fetch(url, { method: "POST", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "User-Agent": "argus-aml/" + VERSION + " (" + process.platform + ")" },
      body: JSON.stringify(body || {}) });
  } catch (e) {
    fail("Couldn't reach " + API + ". Check your connection and try again.");
  }
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

// Returns {key, email, replaced}. Exits 3 (keeping the sign-in for the next run) when the wait runs out first, so an
// agent whose commands time out can simply run the same command again.
async function loginKey() {
  let pend = readPending();
  if (pend) {
    pend.url = signInUrl(pend.user_code);
    console.log("Still waiting for you to sign in, code " + pend.user_code + ":");
    console.log("  " + pend.url);
  } else {
    const { status, d } = await postJson(API + "/v1/founder/device");
    if (status !== 200 || !d.device_code || !d.user_code) fail(d.detail || "Couldn't start the sign-in. Try again shortly.");
    pend = { api: API, device_code: d.device_code, user_code: d.user_code, url: signInUrl(d.user_code),
      interval: Math.max(1, Number(d.interval) || 2), expires_at: Date.now() + (Number(d.expires_in) || 600) * 1000 };
    savePending(pend);
    console.log("Sign in to Argus in your browser. Check it shows the code " + pend.user_code + ".");
    console.log("  " + pend.url);
    if (!openBrowser(pend.url)) console.log("  (Open that link yourself if no browser window appeared.)");
  }
  const until = Date.now() + loginWaitMs();
  for (;;) {
    const { status, d } = await postJson(API + "/v1/founder/device/poll", { device_code: pend.device_code });
    if (status === 200 && d.api_key) {
      dropPending();
      if (!validKey(String(d.api_key))) fail("The server's reply didn't contain a usable key. Run this again.");
      return { key: String(d.api_key), email: d.email || "", replaced: !!d.replaced };
    }
    if (status === 403) { dropPending(); fail(d.detail || "The sign-in didn't finish, so no key was sent. Run this again."); }
    if (status === 410) { dropPending(); fail("The sign-in link expired. Run this again for a new one."); }
    if (status !== 202 && status !== 429) fail(d.detail || "Couldn't check the sign-in. Run this again.");
    if (Date.now() + pend.interval * 1000 > until) {
      console.log("\nStill waiting for you to sign in. When you have, run this same command again:");
      console.log("  npx -y argus-aml@latest init --login");
      process.exit(3);
    }
    await sleep((status === 429 ? 5 : pend.interval) * 1000);
  }
}

function savedKey() {
  try {
    return fs.readFileSync(KEY_FILE, "utf8").trim();
  } catch (e) {
    return "";
  }
}

function saveKey(key) {
  const dir = path.dirname(KEY_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (e) { /* not supported on this platform */ }
  writePrivate(KEY_FILE, key + "\n");
  return KEY_FILE;
}

function onPath(cmd) {
  return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
}

// Replace or add the "argus" entry under mcpServers in a JSON config file. A file that isn't valid JSON is left alone.
function writeJsonEntry(file, entry) {
  let cfg = {};
  if (fs.existsSync(file)) {
    try {
      cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      console.error("✗ Left " + file + " alone: it isn't valid JSON.");
      return false;
    }
  }
  cfg.mcpServers = { ...(cfg.mcpServers || {}), argus: entry };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writePrivate(file, JSON.stringify(cfg, null, 2) + "\n");
  return true;
}

// Replace or add the [mcp_servers.argus] table in a TOML file, without touching anything else in it.
function writeTomlTable(file, lines) {
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const block = "[mcp_servers.argus]\n" + lines.join("\n") + "\n";
  const re = /^\[mcp_servers\.argus\]\n(?:(?!\[)[^\n]*\n?)*/m;
  if (re.test(text)) text = text.replace(re, (m, at) => block + (at + m.length < text.length ? "\n" : ""));
  else text = text.replace(/\s*$/, "") + (text.trim() ? "\n\n" : "") + block;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writePrivate(file, text);
  return true;
}

// Each agent: how it's detected, what gets touched, and how to add the server.
const AGENTS = [
  {
    name: "Claude Code",
    found: () => onPath("claude"),
    touches: "`claude mcp add --scope user argus` (your Claude Code user config)",
    add(key) {
      spawnSync("claude", ["mcp", "remove", "argus", "--scope", "user"], { stdio: "ignore" });
      const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "--scope", "user", "argus", MCP,
        "--header", "X-API-Key: " + key], { encoding: "utf8" });
      if (r.status !== 0) {
        console.error("✗ Couldn't add Argus to Claude Code: " + ((r.stderr || "").split(key).join("***").trim() || "unknown error"));
        return false;
      }
      return true;
    },
  },
  {
    name: "Cursor",
    file: path.join(HOME, ".cursor", "mcp.json"),
    found() { return fs.existsSync(path.dirname(this.file)); },
    add(key) { return writeJsonEntry(this.file, { url: MCP, headers: { "X-API-Key": key } }); },
  },
  {
    name: "Codex",
    file: path.join(HOME, ".codex", "config.toml"),
    found() { return fs.existsSync(path.dirname(this.file)); },
    add(key) {
      // JSON.stringify gives a valid TOML basic string for these values
      return writeTomlTable(this.file, ["url = " + JSON.stringify(MCP), 'http_headers = { "X-API-Key" = ' + JSON.stringify(key) + " }"]);
    },
  },
  {
    name: "Windsurf",
    file: path.join(HOME, ".codeium", "windsurf", "mcp_config.json"),
    found() { return fs.existsSync(path.dirname(this.file)); },
    add(key) { return writeJsonEntry(this.file, { serverUrl: MCP, headers: { "X-API-Key": key } }); },
  },
  {
    name: "Claude desktop app",
    file: path.join(claudeAppDir(), "claude_desktop_config.json"),
    found() { return fs.existsSync(path.dirname(this.file)); },
    touches: "`argus` entry in the Claude app's claude_desktop_config.json, running " + BRIDGE_FILE + " (the key stays in the key file)",
    add() {
      const env = API === DEFAULT_API ? undefined : { ARGUS_MCP_URL: MCP };
      return writeJsonEntry(this.file, { command: stableNode(), args: [installBridge()], ...(env ? { env } : {}) });
    },
  },
  {
    name: "Gemini CLI",
    file: path.join(HOME, ".gemini", "settings.json"),
    found() { return fs.existsSync(path.dirname(this.file)); },
    add(key) { return writeJsonEntry(this.file, { httpUrl: MCP, headers: { "X-API-Key": key } }); },
  },
];

function manualInstructions(file) {
  console.log("\nAdd this to any MCP client:");
  console.log("  URL:    " + MCP);
  console.log("  Header: X-API-Key: " + (file ? "(the key in " + file + ")" : "your key"));
}

function printPlan(given, login) {
  console.log("argus-aml init would do this, and nothing else:\n");
  if (login) console.log("  1. POST " + API + "/v1/founder/device, open the sign-in page in your browser, and wait for your\n" +
    "     live key from " + API + "/v1/founder/device/poll (it is never printed)");
  else if (given) console.log("  1. Use the key you gave (" + mask(given) + "); no request is made to create one");
  else console.log("  1. POST " + API + "/v1/founder/sandbox-key to create a sandbox key (no account, no personal data)");
  console.log("  2. Write " + KEY_FILE + " (mode 600: readable only by you)");
  console.log("  3. Add the server " + MCP + " with header X-API-Key to the agents found on this machine:");
  let any = false;
  for (const a of AGENTS) {
    const here = a.found();
    any = any || here;
    console.log("       " + (here ? "found    " : "not found") + "  " + a.name + "  →  " + (a.touches || a.file));
  }
  if (!any) console.log("       (none found: it would print the URL and header for you to add by hand)");
  console.log("\nNothing else is sent or stored. Run without --print to do it.");
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] !== "init") {
    console.log("Usage: npx argus-aml init [--login | --key-stdin] [--print]");
    console.log("  --login       sign in in your browser (Google, GitHub or Microsoft) and get your live key; it comes");
    console.log("                back to this script only and is never printed");
    console.log("  --key-stdin   use a key you already have (your live key, after Daertho issues one): asks for it");
    console.log("                without showing it, or reads it from a pipe");
    console.log("  ARGUS_API_KEY in the environment is used the same way");
    console.log("  --key ak_...  still works, but leaves the key in your shell history");
    console.log("  --print       show what init would do on this machine without doing it");
    process.exit(args.length && !["-h", "--help"].includes(args[0]) ? 1 : 0);
  }
  // a key saved by an earlier run is kept: running init again must never swap a live key for a sandbox one
  const fromArg = argValue(args, "--key");
  const fromStdin = args.includes("--key-stdin");
  const login = args.includes("--login");
  if (fromArg && fromStdin) fail("Use --key-stdin or --key, not both.");
  if (login && (fromArg || fromStdin)) fail("Use --login or a key, not both.");
  if (fromArg) {
    warn("--key leaves your key in your shell history, and other programs on this machine can see it while this runs.");
    warn("Next time use --key-stdin, or set ARGUS_API_KEY in the environment.");
  }
  const typed = fromStdin ? await readKey() : "";
  if (fromStdin && !typed) fail("No key was read from standard input.");
  // --login replaces whatever key is saved with the live one it signs in for, so the saved key is not read
  const given = login ? "" : typed || fromArg || process.env.ARGUS_API_KEY || savedKey();
  if (given && !validKey(given)) {
    fail("That isn't a usable API key: it must be 8 to 256 printable characters with no spaces, quotes or backslashes." +
      (typed || fromArg || process.env.ARGUS_API_KEY ? "" : " It was read from " + KEY_FILE + "; delete that file and run this again."));
  }
  if (args.includes("--print")) return printPlan(given, login);

  let key;
  if (login) {
    const got = await loginKey();
    key = got.key;
    ok("Signed in" + (got.email ? " as " + got.email : ""));
    if (got.replaced) ok("Your earlier key was replaced and no longer works (same allowance and end date)");
  } else {
    key = given || (await sandboxKey());
    ok(given ? "Using your API key (" + mask(key) + ")" : "Sandbox key created");
  }
  const file = saveKey(key);
  ok((login ? "Live key saved to " : "Key saved to ") + file);

  const added = [];
  for (const a of AGENTS) if (a.found() && a.add(key)) added.push(a.name);
  if (added.length) {
    ok("Argus tools added to " + added.join(", "));
    manualInstructions(file);
    console.log("\n" + (added.includes("Claude desktop app") ? "Quit and reopen the Claude app (and restart any other agent), then try:"
      : "Restart your agent, then try:"));
  } else {
    console.log("\nNo supported agent found on this machine.");
    console.log("  It looks for Claude Code, the Claude desktop app, Cursor, Codex, Windsurf and Gemini CLI.");
    console.log("  Install one of them (the Claude app: https://claude.ai/download), then run this again.");
    manualInstructions(file);
    console.log("\nThen try:");
  }
  console.log('  Screen "Sberbank" and tell me what happens next.');
  if (!given && !login) {
    console.log("\nOn a sandbox key only Sberbank and Wagner Group are screened against the real lists. The test names");
    console.log("Sandbox Sanctioned, Sandbox PEP and Sandbox Possible give invented matches, and any other name is not");
    console.log("searched at all, so \"no match\" for it means nothing. Ask for a live key at " + API + "/developers");
  }
}

main().catch((e) => fail("Something went wrong: " + (e && e.message ? e.message : e)));
