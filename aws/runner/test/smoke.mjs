// Smoke test for the runner, against the stand-in worker.
//
//   NODE_MODULES=/path/with/wrangler+miniflare/node_modules node smoke.mjs
//
// Checks: bindings and secrets reach the worker, Durable Object WebSockets and
// alarms work, every kind of state survives a restart, a second runner on the
// same state directory refuses to start, outbound calls follow the egress
// allowlist and rewrites (HTTP, streaming and WebSockets), and `wrangler dev`
// reads the state the runner wrote (same on-disk layout as the local volume).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeModules = process.env.NODE_MODULES;
assert.ok(nodeModules && fs.existsSync(nodeModules), "set NODE_MODULES to a node_modules with wrangler and miniflare");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "sync-runner-smoke-"));
const app = path.join(work, "app");
const data = path.join(work, "data");
fs.cpSync(path.join(here, "standin-worker"), app, { recursive: true });
fs.copyFileSync(path.join(here, "..", "server.mjs"), path.join(app, "server.mjs"));
fs.symlinkSync(nodeModules, path.join(app, "node_modules"));

const wrangler = path.join(nodeModules, ".bin", "wrangler");
const quietEnv = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };

function run(cmd, args, env = {}) {
  const child = spawn(cmd, args, { cwd: app, env: { ...quietEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.output = "";
  child.stdout.on("data", (d) => (child.output += d));
  child.stderr.on("data", (d) => (child.output += d));
  child.exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  return child;
}

// A stand-in upstream: plain HTTP, a chunked "SSE" stream, and a WebSocket echo.
const { WebSocketServer } = createRequire(path.join(nodeModules, "x.js"))("ws");
const upstreamHits = [];
const upstream = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    upstreamHits.push({ path: req.url, key: req.headers["x-api-key"], host: req.headers.host, body });
    if (req.url.startsWith("/v1/messages")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 150);
    } else {
      res.end("upstream:" + req.url);
    }
  });
});
new WebSocketServer({ server: upstream }).on("connection", (ws, req) =>
  ws.on("message", (m) => ws.send(`echo:${m}:${req.url}`)),
);
await new Promise((r) => upstream.listen(18899, "127.0.0.1", r));
const upstreamBase = "http://127.0.0.1:18899";

const runnerEnv = (port) => ({
  EGRESS_ALLOW: "127.0.0.1:18899",
  EGRESS_REWRITE: JSON.stringify({ "api.anthropic.com": `${upstreamBase}`, "sync.example.internal": upstreamBase }),
  WRANGLER_CONFIG: "wrangler.toml",
  PERSIST_ROOT: data,
  PORT: String(port),
  HOST: "127.0.0.1",
  LOG_LEVEL: "warn",
  WORKER_SECRET_LOCAL_API_KEY: "internal-secret",
  WORKER_SECRET_DOCUMENT_PERMISSIONS_SECRET: "permissions-secret",
  WORKER_VAR_SPS_URL: "http://sps.internal:8080",
});

async function waitHealthy(base, child, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`process exited early:\n${child.output}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`not healthy in time:\n${child.output}`);
}

const json = async (base, p) => {
  const res = await fetch(`${base}${p}`);
  assert.equal(res.status, 200, `${p} -> ${res.status}`);
  return res.json();
};

function socket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.messages = [];
    ws.addEventListener("message", (e) => ws.messages.push(JSON.parse(e.data)));
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", reject);
  });
}

const step = (name) => console.log(`- ${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  step("bundle stand-in worker the way the image does");
  const bundle = run(wrangler, ["deploy", "--dry-run", "--outdir", "dist"]);
  assert.equal(await bundle.exited, 0, bundle.output);

  const portA = 18787;
  const base = `http://127.0.0.1:${portA}`;
  step("start runner");
  let a = run("node", ["server.mjs"], runnerEnv(portA));
  await waitHealthy(base, a);

  step("vars, var overrides, secrets and wasm reach the worker");
  assert.deepEqual(await json(base, "/env"), {
    sps: "http://sps.internal:8080",
    internalSecret: "internal-secret",
    permissionsSecret: "permissions-secret",
    wasm: 5,
  });

  step("rewritten egress reaches the target with headers, body and a streamed response");
  const rewritten = await json(base, `/egress?url=${encodeURIComponent("https://api.anthropic.com/v1/messages")}`);
  assert.equal(rewritten.status, 200);
  assert.equal(rewritten.body, "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
  const hit = upstreamHits.at(-1);
  assert.equal(hit.path, "/v1/messages");
  assert.equal(hit.key, "gateway-key");
  assert.equal(hit.host, "127.0.0.1:18899");
  assert.deepEqual(JSON.parse(hit.body), { model: "claude-test" });

  step("allowlisted egress passes, everything else is refused");
  assert.equal((await json(base, `/egress?url=${encodeURIComponent(`${upstreamBase}/hello`)}`)).body, "upstream:/hello");
  const blocked = await json(base, `/egress?url=${encodeURIComponent("https://api.openai.com/v1/responses")}`);
  assert.equal(blocked.status, 403);
  assert.match(blocked.body, /egress blocked/);

  step("rewritten WebSockets connect, query kept");
  const wsReply = await json(base, `/egress-ws?url=${encodeURIComponent("wss://sync.example.internal/document/d/connect?token=t")}`);
  assert.equal(wsReply.reply, "echo:ping:/document/d/connect?token=t");

  step("D1 (migrated from the default directory), KV, R2 and Durable Object storage work");
  assert.equal((await json(base, "/d1")).n, 1);
  assert.equal((await json(base, "/kv")).n, 1);
  assert.equal((await json(base, "/r2")).n, 1);
  assert.deepEqual(await json(base, "/document/doc-1/count"), { sql: 1, kv: 1 });

  step("tagged hibernatable WebSockets fan out to every peer");
  const ws1 = await socket(`ws://127.0.0.1:${portA}/document/doc-1/connect`);
  const ws2 = await socket(`ws://127.0.0.1:${portA}/document/doc-1/connect`);
  ws1.send("hello");
  await sleep(500);
  for (const ws of [ws1, ws2]) assert.deepEqual(ws.messages, [{ echo: "hello", messages: 1, tagged: true }]);

  step("alarms fire");
  await sleep(700);
  const state = await json(base, "/document/doc-1/state");
  assert.ok(state.alarms >= 1, JSON.stringify(state));
  assert.equal(state.sockets, 2);
  ws1.close();
  ws2.close();

  step("a second runner on the same state directory refuses to start");
  const b = run("node", ["server.mjs"], runnerEnv(portA + 1));
  assert.equal(await b.exited, 1, b.output);
  assert.match(b.output, /another runner holds the state directory/);

  step("SIGTERM stops cleanly and releases the lock");
  a.kill("SIGTERM");
  // 0 from our handler, or 143 when Miniflare's signal hook exits first.
  assert.ok([0, 143].includes(await a.exited), a.output);
  assert.ok(!fs.existsSync(path.join(data, ".runner.lock")));

  step("all state survives a restart");
  a = run("node", ["server.mjs"], runnerEnv(portA));
  await waitHealthy(base, a);
  assert.equal((await json(base, "/d1")).n, 2);
  assert.equal((await json(base, "/kv")).n, 2);
  assert.equal((await json(base, "/r2")).n, 2);
  assert.deepEqual(await json(base, "/document/doc-1/count"), { sql: 2, kv: 2 });
  assert.equal((await json(base, "/document/doc-1/state")).messages, 1);
  a.kill("SIGTERM");
  assert.ok([0, 143].includes(await a.exited), a.output);

  step("wrangler dev reads the runner's state (same layout as the local volume)");
  const portW = 18797;
  const dev = run(wrangler, ["dev", "--local", "--ip", "127.0.0.1", "--port", String(portW), "--persist-to", data, "--config", "wrangler.toml", "--var", "SPS_URL:x"]);
  await waitHealthy(`http://127.0.0.1:${portW}`, dev, 90_000);
  assert.equal((await json(`http://127.0.0.1:${portW}`, "/kv")).n, 3);
  assert.equal((await json(`http://127.0.0.1:${portW}`, "/d1")).n, 3);
  assert.deepEqual(await json(`http://127.0.0.1:${portW}`, "/document/doc-1/count"), { sql: 3, kv: 3 });
  dev.kill("SIGTERM");
  await dev.exited;

  console.log("PASS");
} finally {
  upstream.close();
  if (!process.env.KEEP) fs.rmSync(work, { recursive: true, force: true });
}
