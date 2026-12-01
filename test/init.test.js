"use strict";
// Checks for bin/init.js. Every run gets its own empty HOME and a PATH without the Claude Code CLI, is always given
// a made-up key, and so never calls the API or touches a real agent config.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const INIT = path.join(__dirname, "..", "bin", "init.js");
const KEY = "ak_made_up_key_for_tests_0123456789";
const posix = process.platform !== "win32";
const mode = (file) => fs.statSync(file).mode & 0o777;

const made = [];
process.on("exit", () => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function home(...dirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-aml-test-"));
  made.push(dir);
  for (const d of dirs) fs.mkdirSync(path.join(dir, d), { recursive: true });
  return dir;
}

function run(dir, args, { env = {}, input } = {}) {
  const r = spawnSync(process.execPath, [INIT, ...args], {
    encoding: "utf8",
    input: input === undefined ? "" : input,
    env: { PATH: "/usr/bin:/bin", HOME: dir, USERPROFILE: dir, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

const keyFile = (dir) => path.join(dir, ".config", "argus", "key");

test("--print with no key: shows the plan, writes nothing", () => {
  const dir = home(".cursor");
  const r = run(dir, ["init", "--print"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /would do this, and nothing else/);
  assert.match(r.out, /\n {7}found {6}Cursor/);
  assert.equal(fs.existsSync(keyFile(dir)), false);
  assert.equal(fs.existsSync(path.join(dir, ".cursor", "mcp.json")), false);
});

test("a key from the environment: saved owner-only, added to the agents found, never printed in full", () => {
  const dir = home(".cursor", ".codex");
  fs.writeFileSync(path.join(dir, ".codex", "config.toml"), 'model = "x"\n');
  const r = run(dir, ["init"], { env: { ARGUS_API_KEY: KEY } });
  assert.equal(r.code, 0, r.all);
  assert.equal(r.err, "");
  assert.equal(r.all.includes(KEY), false);
  assert.equal(fs.readFileSync(keyFile(dir), "utf8"), KEY + "\n");
  const cursor = JSON.parse(fs.readFileSync(path.join(dir, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cursor.mcpServers.argus, { url: "https://argus.unbackoffice.com/mcp", headers: { "X-API-Key": KEY } });
  const toml = fs.readFileSync(path.join(dir, ".codex", "config.toml"), "utf8");
  assert.equal(toml, 'model = "x"\n\n[mcp_servers.argus]\nurl = "https://argus.unbackoffice.com/mcp"\nhttp_headers = { "X-API-Key" = "' + KEY + '" }\n');
  if (posix) {
    assert.equal(mode(keyFile(dir)), 0o600);
    assert.equal(mode(path.dirname(keyFile(dir))), 0o700);
    assert.equal(mode(path.join(dir, ".cursor", "mcp.json")), 0o600);
    assert.equal(mode(path.join(dir, ".codex", "config.toml")), 0o600);
  }
});

test("--key-stdin reads the key from a pipe, with no warning", () => {
  const dir = home();
  const r = run(dir, ["init", "--key-stdin"], { input: KEY + "\n" });
  assert.equal(r.code, 0, r.all);
  assert.equal(r.err, "");
  assert.equal(fs.readFileSync(keyFile(dir), "utf8"), KEY + "\n");
  assert.equal(run(home(), ["init", "--key-stdin"], { input: "" }).code, 1);
});

test("--key still works and warns", () => {
  const dir = home();
  const r = run(dir, ["init", "--key", KEY]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.err, /shell history/);
  assert.equal(r.all.includes(KEY), false);
  assert.equal(fs.readFileSync(keyFile(dir), "utf8"), KEY + "\n");
  assert.equal(run(home(), ["init", "--key", KEY, "--key-stdin"], { input: KEY }).code, 1);
});

test("a key file that was readable by others is made owner-only", { skip: !posix }, () => {
  const dir = home(".config/argus");
  fs.writeFileSync(keyFile(dir), "old\n", { mode: 0o644 });
  fs.chmodSync(keyFile(dir), 0o644);
  fs.chmodSync(path.dirname(keyFile(dir)), 0o755);
  const r = run(dir, ["init"], { env: { ARGUS_API_KEY: KEY } });
  assert.equal(r.code, 0, r.all);
  assert.equal(mode(keyFile(dir)), 0o600);
  assert.equal(mode(path.dirname(keyFile(dir))), 0o700);
});

test("a saved key is kept on the next run", () => {
  const dir = home();
  assert.equal(run(dir, ["init"], { env: { ARGUS_API_KEY: KEY } }).code, 0);
  const r = run(dir, ["init"]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Using your API key/);
  assert.equal(fs.readFileSync(keyFile(dir), "utf8"), KEY + "\n");
});

test("a key with quotes, spaces or line breaks is refused and nothing is written", () => {
  for (const bad of ['ak_"} \nurl = "https://example.com', "ak_with space_0123", "ak_back\\slash_0123", "short"]) {
    const dir = home(".codex");
    const r = run(dir, ["init"], { env: { ARGUS_API_KEY: bad } });
    assert.equal(r.code, 1, bad);
    assert.equal(fs.existsSync(keyFile(dir)), false);
    assert.equal(fs.existsSync(path.join(dir, ".codex", "config.toml")), false);
  }
});

test("another API address is refused unless it is https and explicitly allowed", () => {
  const no = run(home(), ["init", "--print"], { env: { ARGUS_API_URL: "https://api.example.com" } });
  assert.equal(no.code, 1);
  assert.match(no.err, /ARGUS_ALLOW_CUSTOM_URL=1/);
  const http = run(home(), ["init", "--print"], { env: { ARGUS_API_URL: "http://api.example.com", ARGUS_ALLOW_CUSTOM_URL: "1" } });
  assert.equal(http.code, 1);
  const yes = run(home(), ["init", "--print"], { env: { ARGUS_API_URL: "https://api.example.com/", ARGUS_ALLOW_CUSTOM_URL: "1" } });
  assert.equal(yes.code, 0);
  assert.match(yes.out, /https:\/\/api\.example\.com\/mcp/);
  const same = run(home(), ["init", "--print"], { env: { ARGUS_API_URL: "https://argus.unbackoffice.com/" } });
  assert.equal(same.code, 0);
});

const appConfig = (dir) => process.platform === "darwin"
  ? path.join(dir, "Library", "Application Support", "Claude", "claude_desktop_config.json")
  : path.join(dir, ".config", "Claude", "claude_desktop_config.json");

test("the Claude desktop app gets a bridge entry, and the key stays out of its config", { skip: process.platform === "win32" }, () => {
  const dir = home(path.relative("/", path.dirname(appConfig("/"))));
  fs.writeFileSync(appConfig(dir), JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }));
  const r = run(dir, ["init"], { env: { ARGUS_API_KEY: KEY } });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Argus tools added to Claude desktop app/);
  assert.match(r.out, /Quit and reopen the Claude app/);
  const raw = fs.readFileSync(appConfig(dir), "utf8");
  assert.equal(raw.includes(KEY), false);
  const cfg = JSON.parse(raw);
  assert.equal(cfg.theme, "dark");
  assert.deepEqual(cfg.mcpServers.other, { command: "x" });
  const bridge = path.join(dir, ".config", "argus", "bridge.js");
  assert.deepEqual(cfg.mcpServers.argus.args, [bridge]);
  assert.equal(fs.realpathSync(cfg.mcpServers.argus.command), fs.realpathSync(process.execPath));
  assert.equal(fs.readFileSync(bridge, "utf8"), fs.readFileSync(path.join(__dirname, "..", "bin", "bridge.js"), "utf8"));
  if (posix) assert.equal(mode(bridge), 0o600);
});

test("the closing lines name the page's example and say what a sandbox key searches", () => {
  const r = run(home(), ["init"], { env: { ARGUS_API_KEY: KEY } });
  assert.match(r.out, /Screen "Sberbank" and tell me what happens next\./);
  assert.match(r.out, /No supported agent found/);
});

test("the bridge passes messages to the server with the key, and answers back, JSON or SSE", async () => {
  const http = require("http");
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      seen.push({ key: req.headers["x-api-key"], session: req.headers["mcp-session-id"], proto: req.headers["mcp-protocol-version"], method: msg.method });
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s1" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }));
      }
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      if (msg.method === "fail") { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"detail":"bad key"}'); }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\n\n");
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const dir = home(".config/argus");
  fs.writeFileSync(keyFile(dir), KEY + "\n");
  const { spawn } = require("child_process");
  const p = spawn(process.execPath, [path.join(__dirname, "..", "bin", "bridge.js")], {
    env: { PATH: "/usr/bin:/bin", HOME: dir, USERPROFILE: dir, ARGUS_MCP_URL: "http://127.0.0.1:" + server.address().port + "/mcp" },
  });
  let out = "";
  p.stdout.on("data", (c) => { out += c; });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "fail" }) + "\n");
  const deadline = Date.now() + 5000;
  while (out.trim().split("\n").filter(Boolean).length < 3 && Date.now() < deadline) await new Promise((ok) => setTimeout(ok, 20));
  p.kill();
  server.close();
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  const byId = Object.fromEntries(lines.map((m) => [m.id, m]));
  assert.equal(byId[1].result.protocolVersion, "2025-06-18");
  assert.deepEqual(byId[2].result, { tools: [] });
  assert.match(byId[3].error.message, /HTTP 401: bad key/);
  assert.equal(lines.length, 3);
  assert.ok(seen.every((s) => s.key === KEY));
  assert.equal(seen.find((s) => s.method === "tools/list").session, "s1");
  assert.equal(seen.find((s) => s.method === "tools/list").proto, "2025-06-18");
});

test("the Claude app entry uses the node on PATH when it is this node, not a versioned path", { skip: process.platform === "win32" }, () => {
  const dir = home(path.relative("/", path.dirname(appConfig("/"))), "bin");
  fs.symlinkSync(process.execPath, path.join(dir, "bin", "node"));
  const r = run(dir, ["init"], { env: { ARGUS_API_KEY: KEY, PATH: path.join(dir, "bin") + ":/usr/bin:/bin" } });
  assert.equal(r.code, 0, r.all);
  const cfg = JSON.parse(fs.readFileSync(appConfig(dir), "utf8"));
  assert.equal(cfg.mcpServers.argus.command, path.join(dir, "bin", "node"));
});
