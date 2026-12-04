// Production runner for Macro's Cloudflare workers on AWS (or any host you
// control). Used for the sync service and the AI editing worker.
//
// Runs an upstream worker, unchanged, on workerd through Miniflare: the same
// engine `wrangler dev` uses in the local stack, without the dev server.
// Bindings (Durable Objects, KV, R2, D1, vars) come from the upstream wrangler
// config, so a change there is picked up on the next image build with no edit
// here. Nothing is sent to Cloudflare: every binding is served from local
// storage under PERSIST_ROOT, and outbound requests can be limited to an
// allowlist and rewritten (for example api.anthropic.com to a Bedrock gateway).
//
// Environment:
//   WRANGLER_CONFIG       wrangler config to read bindings from (default wrangler.docker.toml)
//   WRANGLER_ENV          named environment in that config (default: top level)
//   WORKER_SCRIPT         bundled entry from `wrangler deploy --dry-run --outdir dist`
//                         (default dist/<config main's name>.js, e.g. dist/shim.js)
//   PERSIST_ROOT          state directory, same layout as `wrangler --persist-to` (default /data)
//   HOST, PORT            listen address (default 0.0.0.0:8787)
//   LOG_LEVEL             none | error | warn | info | debug | verbose (default info)
//   WORKER_SECRET_<NAME>  secret binding NAME for the worker
//   WORKER_VAR_<NAME>     overrides var NAME from the wrangler config
//   SKIP_D1_MIGRATIONS    set to 1 to skip applying D1 migrations at start
//   EGRESS_ALLOW          comma-separated hosts the worker may call (host, host:port or
//                         *.suffix). Unset allows every host; set it in production.
//   EGRESS_REWRITE        JSON {"api.anthropic.com": "http://bedrock-gateway:8080"}:
//                         requests to a key host go to that base URL instead, path and
//                         query kept. Rewritten hosts are allowed. Covers WebSockets.
//   LOCK_STALE_SECONDS    age after which another runner's lock counts as dead (default 30)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Log, LogLevel, Miniflare, fetch as miniflareFetch } from "miniflare";
import { unstable_getMiniflareWorkerOptions, unstable_readConfig } from "wrangler";

const configPath = path.resolve(process.env.WRANGLER_CONFIG ?? "wrangler.docker.toml");
const wranglerEnv = process.env.WRANGLER_ENV || undefined;
const persistRoot = path.resolve(process.env.PERSIST_ROOT ?? "/data");
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8787);
const logLevel = parseLogLevel(process.env.LOG_LEVEL ?? "info");
const lockStaleMs = Number(process.env.LOCK_STALE_SECONDS ?? 30) * 1000;

const log = (message, fields = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: "info", source: "aws-runner", message, ...fields }));
const fail = (message, fields = {}) => {
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", source: "aws-runner", message, ...fields }));
  process.exit(1);
};

function parseLogLevel(name) {
  const level = LogLevel[name.toUpperCase()];
  if (level === undefined) fail(`unknown LOG_LEVEL ${name}`);
  return level;
}

// Collect `<PREFIX><NAME>=value` pairs from the environment as { NAME: value }.
function prefixed(prefix) {
  return Object.fromEntries(
    Object.entries(process.env)
      .filter(([key]) => key.startsWith(prefix) && key.length > prefix.length)
      .map(([key, value]) => [key.slice(prefix.length), value]),
  );
}

// One runner per state directory. workerd keeps Durable Object state in SQLite
// files there; two processes writing them corrupts documents. A shared volume
// (EFS, or two tasks on one host path) would let that happen silently, so the
// runner holds a heartbeat lock and refuses to start while another is alive.
function acquireLock() {
  fs.mkdirSync(persistRoot, { recursive: true });
  const lockPath = path.join(persistRoot, ".runner.lock");
  const owner = `${os.hostname()}:${process.pid}`;
  try {
    const stat = fs.statSync(lockPath);
    const age = Date.now() - stat.mtimeMs;
    if (age < lockStaleMs) {
      const holder = fs.readFileSync(lockPath, "utf8").trim();
      fail("another runner holds the state directory; refusing to start", { lockPath, holder, ageMs: Math.round(age) });
    }
    log("taking over stale lock", { lockPath, ageMs: Math.round(age) });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  fs.writeFileSync(lockPath, owner);
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(lockPath, now, now);
    } catch (error) {
      log("lock heartbeat failed", { error: String(error) });
    }
  }, Math.max(1000, Math.floor(lockStaleMs / 3)));
  heartbeat.unref();
  return () => {
    clearInterval(heartbeat);
    try {
      if (fs.readFileSync(lockPath, "utf8").trim() === owner) fs.rmSync(lockPath);
    } catch {
      // Already gone.
    }
  };
}

// Apply each D1 database's migrations with wrangler itself, so the tracking
// table and file layout match what `wrangler dev` and Cloudflare use.
function applyD1Migrations(config) {
  if (process.env.SKIP_D1_MIGRATIONS === "1") return;
  for (const db of config.d1_databases ?? []) {
    // wrangler's default when the config names no directory.
    const dir = path.resolve(path.dirname(configPath), db.migrations_dir ?? "migrations");
    if (!fs.existsSync(dir)) continue;
    log("applying D1 migrations", { binding: db.binding });
    const args = ["wrangler", "d1", "migrations", "apply", db.binding, "--local", "--persist-to", persistRoot, "--config", configPath];
    if (wranglerEnv) args.push("--env", wranglerEnv);
    const result = spawnSync("npx", args, {
      stdio: "inherit",
      env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    });
    if (result.status !== 0) fail("D1 migrations failed", { binding: db.binding, status: result.status });
  }
}

// Outbound policy for the worker's fetch() and WebSocket calls. Logs name the
// host only: paths and queries can carry document tokens.
function egressPolicy() {
  const allowRaw = process.env.EGRESS_ALLOW?.trim();
  const rewrites = Object.entries(JSON.parse(process.env.EGRESS_REWRITE || "{}")).map(([from, to]) => [
    from.toLowerCase(),
    new URL(to),
  ]);
  if (!allowRaw && rewrites.length === 0) return undefined;
  const allow = allowRaw ? allowRaw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean) : undefined;
  const allowed = (url) =>
    !allow ||
    allow.some((rule) =>
      rule.startsWith("*.") ? url.hostname.endsWith(rule.slice(1)) : rule === url.host || rule === url.hostname,
    );
  const rewriteFor = (url) => rewrites.find(([from]) => from === url.host || from === url.hostname)?.[1];

  return async (request) => {
    const original = new URL(request.url);
    const target = rewriteFor(original);
    if (!target && !allowed(original)) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: "warn", source: "aws-runner", message: "egress blocked", host: original.host }));
      return Response.json({ error: "egress blocked by runner policy", host: original.host }, { status: 403 });
    }
    const url = new URL(original);
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    if (target) {
      url.protocol = target.protocol;
      url.host = target.host;
      url.pathname = target.pathname.replace(/\/$/, "") + original.pathname;
    }
    const headers = new Headers(request.headers);
    headers.delete("host");
    const hasBody = !["GET", "HEAD"].includes(request.method);
    // Miniflare's fetch handles WebSocket upgrades and streams both ways.
    return miniflareFetch(url, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
    });
  };
}

// `wrangler deploy --dry-run --outdir dist` names the bundle after `main`.
function defaultScriptPath(config) {
  const main = config.main ?? "index.js";
  return path.join("dist", `${path.basename(main, path.extname(main))}.js`);
}

async function main() {
  const config = unstable_readConfig({ config: configPath, env: wranglerEnv });
  const scriptPath = path.resolve(process.env.WORKER_SCRIPT ?? defaultScriptPath(config));
  if (!fs.existsSync(scriptPath)) fail("worker bundle not found; build it with `wrangler deploy --dry-run --outdir dist`", { scriptPath });

  const releaseLock = acquireLock();
  // Miniflare's own signal hook may exit the process before shutdown() below
  // finishes; release the lock on every exit path so a restart is not refused.
  process.on("exit", releaseLock);
  applyD1Migrations(config);

  const { workerOptions } = unstable_getMiniflareWorkerOptions(configPath, wranglerEnv);
  const secrets = prefixed("WORKER_SECRET_");
  const varOverrides = prefixed("WORKER_VAR_");
  const outbound = egressPolicy();

  const mf = new Miniflare({
    ...workerOptions,
    name: config.name,
    modules: true,
    modulesRoot: path.dirname(scriptPath),
    scriptPath,
    modulesRules: [
      { type: "ESModule", include: ["**/*.js", "**/*.mjs"] },
      { type: "CompiledWasm", include: ["**/*.wasm"] },
      { type: "Text", include: ["**/*.txt", "**/*.md"] },
    ],
    bindings: { ...workerOptions.bindings, ...varOverrides, ...secrets },
    host,
    port,
    defaultPersistRoot: path.join(persistRoot, "v3"),
    unsafeEphemeralDurableObjects: false,
    // Use the placeholder `request.cf` instead of fetching one from
    // Cloudflare at start: this runner makes no calls to Cloudflare.
    cf: false,
    liveReload: false,
    ...(outbound ? { outboundService: outbound } : {}),
    log: new Log(logLevel),
  });

  const url = await mf.ready;
  log("worker listening", {
    url: url.toString(),
    worker: config.name,
    persistRoot,
    secrets: Object.keys(secrets).sort(),
    varOverrides: Object.keys(varOverrides).sort(),
    egressAllow: process.env.EGRESS_ALLOW || "all",
    egressRewrite: Object.keys(JSON.parse(process.env.EGRESS_REWRITE || "{}")),
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log("shutting down", { signal });
    // Open sockets close here. The worker writes each update to its op log
    // as it arrives, and clients reconnect and resync on their own.
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    try {
      await mf.dispose();
    } finally {
      releaseLock();
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => fail("runner crashed", { error: error?.stack ?? String(error) }));
