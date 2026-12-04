// Black-box tests: a fake Bedrock endpoint, the gateway as a child process.
//   cd aws/bedrock-gateway && npm install && npm test
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PORT = 18601;
const GATEWAY_PORT = 18602;
const gateway = `http://127.0.0.1:${GATEWAY_PORT}`;

const hits = [];
let streamGapMs = 300;
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : undefined;
    hits.push({ path: req.url, headers: req.headers, body, raw });
    if (body?.model === "us.anthropic.claude-throttled") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
      return res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }));
    }
    if (body?.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "x-amzn-requestid": "req-123" });
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      setTimeout(() => res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'), streamGapMs);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model: body?.model, content: [{ type: "text", text: "hi" }] }));
  });
});

let child;
let output = "";
before(async () => {
  await new Promise((r) => fake.listen(FAKE_PORT, "127.0.0.1", r));
  child = spawn("node", [path.join(here, "..", "server.mjs")], {
    env: {
      ...process.env,
      PORT: String(GATEWAY_PORT),
      HOST: "127.0.0.1",
      GATEWAY_KEYS: "key-one,key-two",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_SESSION_TOKEN: "session-token",
      BEDROCK_RUNTIME_URL: `http://127.0.0.1:${FAKE_PORT}/anthropic`,
      BEDROCK_MANTLE_URL: `http://127.0.0.1:${FAKE_PORT}/mantle/anthropic`,
      MODEL_MAP: JSON.stringify({ "claude-special": "global.anthropic.claude-special-v2" }),
      MAX_BODY_MB: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${gateway}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`gateway did not start:\n${output}`);
});
after(() => {
  child?.kill("SIGTERM");
  fake.close();
});

const post = (p, body, headers = {}) =>
  fetch(`${gateway}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "key-one", "anthropic-version": "2023-06-01", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("rejects missing or wrong keys, accepts x-api-key and Bearer", async () => {
  assert.equal((await post("/v1/messages", { model: "claude-x" }, { "x-api-key": "nope" })).status, 401);
  const noKey = await fetch(`${gateway}/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(noKey.status, 401);
  assert.equal((await noKey.json()).error.type, "authentication_error");
  const bearer = await post("/v1/messages", { model: "claude-x", max_tokens: 1 }, { "x-api-key": "", authorization: "Bearer key-two" });
  assert.equal(bearer.status, 200);
});

test("maps model ids, signs with SigV4 and forwards to the Messages route", async () => {
  hits.length = 0;
  const res = await post("/v1/messages", { model: "claude-opus-4-8", max_tokens: 10, messages: [] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).model, "us.anthropic.claude-opus-4-8");
  const hit = hits.at(-1);
  assert.equal(hit.path, "/anthropic/v1/messages");
  assert.match(hit.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=.*host.*, Signature=[0-9a-f]{64}$/);
  assert.equal(hit.headers["x-amz-security-token"], "session-token");
  assert.equal(hit.headers["x-api-key"], undefined, "caller key must not reach Bedrock");
  assert.equal(hit.headers["anthropic-version"], "2023-06-01");
});

test("the signature verifies against the request Bedrock actually receives", async () => {
  hits.length = 0;
  await post("/v1/messages", { model: "claude-opus-4-8", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
  const hit = hits.at(-1);
  const signedHeaders = /SignedHeaders=([^,]+)/.exec(hit.headers.authorization)[1].split(";");
  const amzDate = hit.headers["x-amz-date"];
  const signingDate = new Date(
    `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
  );
  const verifier = new SignatureV4({
    service: "bedrock",
    region: "us-east-1",
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: "session-token" },
    sha256: Sha256,
  });
  const headers = Object.fromEntries(signedHeaders.map((name) => [name, hit.headers[name]]));
  const resigned = await verifier.sign(
    { method: "POST", protocol: "http:", hostname: "127.0.0.1", port: FAKE_PORT, path: hit.path, headers, body: hit.raw },
    { signingDate },
  );
  assert.equal(resigned.headers.authorization, hit.headers.authorization);
});

test("passes geo and in-region ids through and honours MODEL_MAP", async () => {
  hits.length = 0;
  await post("/v1/messages", { model: "global.anthropic.claude-sonnet-5", max_tokens: 1 });
  await post("/v1/messages", { model: "anthropic.claude-haiku-4-5", max_tokens: 1 });
  await post("/v1/messages", { model: "claude-special", max_tokens: 1 });
  assert.deepEqual(
    hits.map((h) => h.body.model),
    ["global.anthropic.claude-sonnet-5", "anthropic.claude-haiku-4-5", "global.anthropic.claude-special-v2"],
  );
  const other = await post("/v1/messages", { model: "gpt-5.5" });
  assert.equal(other.status, 400);
  assert.match((await other.json()).error.message, /not served/);
});

test("drops fast mode (body speed and beta) but keeps other betas", async () => {
  hits.length = 0;
  await post(
    "/v1/messages",
    { model: "claude-opus-4-8", max_tokens: 1, speed: "fast" },
    { "anthropic-beta": "interleaved-thinking-2025-05-14, fast-mode-2026-02-01" },
  );
  const hit = hits.at(-1);
  assert.equal(hit.body.speed, undefined);
  assert.equal(hit.headers["anthropic-beta"], "interleaved-thinking-2025-05-14");
  hits.length = 0;
  await post("/v1/messages", { model: "claude-opus-4-8", max_tokens: 1 }, { "anthropic-beta": "fast-mode-2026-02-01" });
  assert.equal(hits.at(-1).headers["anthropic-beta"], undefined);
});

test("streams SSE through as it arrives", async () => {
  streamGapMs = 600;
  const started = Date.now();
  const res = await post("/v1/messages", { model: "claude-opus-4-8", max_tokens: 1, stream: true });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("request-id"), "req-123");
  const reader = res.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  const firstAt = Date.now() - started;
  assert.match(first, /message_start/);
  assert.ok(firstAt < 450, `first event arrived after ${firstAt}ms; the stream was buffered`);
  let rest = "";
  for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
  assert.match(rest, /message_stop/);
});

test("passes Bedrock errors and retry-after through", async () => {
  const res = await post("/v1/messages", { model: "claude-throttled", max_tokens: 1 });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.equal((await res.json()).error.type, "rate_limit_error");
});

test("count_tokens goes to bedrock-mantle with an in-region id; /anthropic prefix accepted", async () => {
  hits.length = 0;
  const res = await post("/anthropic/v1/messages/count_tokens", { model: "claude-opus-4-8", messages: [] });
  assert.equal(res.status, 200);
  assert.equal(hits.at(-1).path, "/mantle/anthropic/v1/messages/count_tokens");
  assert.equal(hits.at(-1).body.model, "anthropic.claude-opus-4-8");
});

test("refuses unknown routes, non-JSON and oversized bodies", async () => {
  assert.equal((await post("/v1/complete", { model: "claude-x" })).status, 404);
  assert.equal((await fetch(`${gateway}/v1/messages`)).status, 404);
  assert.equal((await post("/v1/messages", "not json")).status, 400);
  const big = await post("/v1/messages", { model: "claude-x", pad: "x".repeat(1.2 * 1024 * 1024) });
  assert.equal(big.status, 413);
});

test("logs carry no prompt content", async () => {
  await post("/v1/messages", { model: "claude-opus-4-8", max_tokens: 1, messages: [{ role: "user", content: "SECRET-PHI-MARKER" }] });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!output.includes("SECRET-PHI-MARKER"));
  assert.match(output, /"message":"request"/);
});
