// Anthropic API → Amazon Bedrock gateway for self-hosted Macro.
//
// Bedrock serves Claude through the Anthropic Messages API itself
// (https://bedrock-runtime.<region>.amazonaws.com/anthropic/v1/messages), so
// this is a pass-through, not a translator. Per request it:
//   - checks the caller's key (Macro services send it as their ANTHROPIC_API_KEY)
//   - maps Anthropic model ids (claude-opus-4-8) to Bedrock ids (us.anthropic.claude-opus-4-8)
//   - drops betas Bedrock does not serve (fast mode by default)
//   - signs with SigV4 using the task or instance role: no long-lived AWS keys
//   - streams Bedrock's response (SSE included) back unchanged
// Request and response bodies are never logged.
//
// Environment:
//   GATEWAY_KEYS        required; comma-separated keys callers may present
//   AWS_REGION          Bedrock region (default us-east-1)
//   MODEL_PREFIX        prefix for claude-* ids (default "us."; "global." or "" for in-region)
//   MODEL_MAP           JSON {"claude-opus-4-8": "us.anthropic.claude-opus-4-8"} exact overrides
//   STRIP_BETAS         comma-separated anthropic-beta values to drop (default fast-mode-2026-02-01)
//   ALLOW_FAST_MODE     set to 1 to forward `speed` and fast-mode betas unchanged
//   MAX_BODY_MB         request size limit (default 32, the Anthropic API's own limit)
//   PORT, HOST          listen address (default 0.0.0.0:8080)
//   BEDROCK_RUNTIME_URL override for the Messages endpoint base (tests, VPC endpoints)
//   BEDROCK_MANTLE_URL  override for the count_tokens endpoint base

import http from "node:http";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { Agent, fetch } from "undici";

const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";
const runtimeBase = new URL(process.env.BEDROCK_RUNTIME_URL ?? `https://bedrock-runtime.${region}.amazonaws.com/anthropic`);
const mantleBase = new URL(process.env.BEDROCK_MANTLE_URL ?? `https://bedrock-mantle.${region}.api.aws/anthropic`);
const modelPrefix = process.env.MODEL_PREFIX ?? "us.";
const modelMap = JSON.parse(process.env.MODEL_MAP || "{}");
const allowFastMode = process.env.ALLOW_FAST_MODE === "1";
const stripBetas = new Set(
  (process.env.STRIP_BETAS ?? "fast-mode-2026-02-01")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean)
    .filter((b) => !(allowFastMode && b.startsWith("fast-mode"))),
);
const maxBodyBytes = Number(process.env.MAX_BODY_MB ?? 32) * 1024 * 1024;
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
const keys = (process.env.GATEWAY_KEYS ?? "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean)
  .map((k) => Buffer.from(k));

const logLine = (level, message, fields = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, source: "bedrock-gateway", message, ...fields }));

if (keys.length === 0) {
  logLine("error", "GATEWAY_KEYS is required; refusing to start an open gateway");
  process.exit(1);
}

const signer = new SignatureV4({
  service: "bedrock",
  region,
  credentials: defaultProvider(),
  sha256: Sha256,
});

// Streams with long thinking pauses must not be cut by client-side timeouts.
const dispatcher = new Agent({ headersTimeout: 15 * 60_000, bodyTimeout: 15 * 60_000, keepAliveTimeout: 30_000 });

const anthropicError = (res, status, type, message) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
};

function authorized(req) {
  const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
  const presented = req.headers["x-api-key"] || bearer;
  if (typeof presented !== "string") return false;
  const candidate = Buffer.from(presented);
  return keys.some((key) => key.length === candidate.length && timingSafeEqual(key, candidate));
}

const GEO = /^(us|eu|apac|jp|au|global|us-gov)\.anthropic\./;

/** Bedrock id for an Anthropic model id, or undefined when this gateway does not serve it. */
function bedrockModel(model, { inRegion = false } = {}) {
  if (typeof model !== "string" || model === "") return undefined;
  let mapped = modelMap[model];
  if (!mapped) {
    if (GEO.test(model) || model.startsWith("anthropic.")) mapped = model;
    else if (model.startsWith("claude-")) mapped = `${modelPrefix}anthropic.${model}`;
    else return undefined;
  }
  // bedrock-mantle (count_tokens) takes in-region ids only.
  return inRegion ? mapped.replace(GEO, "anthropic.") : mapped;
}

function filterBetas(header) {
  if (!header) return undefined;
  const kept = String(header)
    .split(",")
    .map((b) => b.trim())
    .filter((b) => b && !stripBetas.has(b));
  return kept.length ? kept.join(",") : undefined;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const ROUTES = {
  "/v1/messages": { base: () => runtimeBase, inRegion: false },
  "/v1/messages/count_tokens": { base: () => mantleBase, inRegion: true },
};

async function handle(req, res) {
  const started = Date.now();
  const url = new URL(req.url, "http://gateway");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  // Accept both base URL styles: ".../v1/messages" and ".../anthropic/v1/messages".
  const path = url.pathname.replace(/^\/anthropic(?=\/v1\/)/, "");
  const route = ROUTES[path];
  if (!route || req.method !== "POST") return anthropicError(res, 404, "not_found_error", `not served: ${req.method} ${url.pathname}`);
  if (!authorized(req)) return anthropicError(res, 401, "authentication_error", "invalid gateway key");

  let body;
  try {
    body = JSON.parse((await readBody(req)).toString("utf8"));
  } catch (error) {
    if (error.status === 413) return anthropicError(res, 413, "request_too_large", "request exceeds MAX_BODY_MB");
    return anthropicError(res, 400, "invalid_request_error", "body must be JSON");
  }

  const requestedModel = body.model;
  const model = bedrockModel(requestedModel, { inRegion: route.inRegion });
  if (!model) return anthropicError(res, 400, "invalid_request_error", `model not served by this gateway: ${requestedModel}`);
  body.model = model;
  if (!allowFastMode) delete body.speed;

  const target = new URL(route.base());
  target.pathname = target.pathname.replace(/\/$/, "") + path;
  const payload = JSON.stringify(body);
  const headers = {
    host: target.host,
    "content-type": "application/json",
    "anthropic-version": req.headers["anthropic-version"] ?? "2023-06-01",
  };
  const betas = filterBetas(req.headers["anthropic-beta"]);
  if (betas) headers["anthropic-beta"] = betas;

  const signed = await signer.sign({
    method: "POST",
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port ? Number(target.port) : undefined,
    path: target.pathname,
    headers,
    body: payload,
  });

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  // fetch derives Host from the URL, which is what was signed.
  const { host: _signedHost, ...sendHeaders } = signed.headers;
  let upstream;
  try {
    upstream = await fetch(target, { method: "POST", headers: sendHeaders, body: payload, dispatcher, signal: abort.signal });
  } catch (error) {
    logLine("error", "bedrock unreachable", { model, error: String(error?.cause ?? error) });
    return anthropicError(res, 502, "api_error", "Bedrock is unreachable");
  }

  const out = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
  for (const name of ["retry-after", "x-amzn-requestid"]) {
    const value = upstream.headers.get(name);
    if (value) out[name === "x-amzn-requestid" ? "request-id" : name] = value;
  }
  res.writeHead(upstream.status, out);
  if (upstream.body) {
    Readable.fromWeb(upstream.body)
      .on("error", () => res.destroy())
      .pipe(res);
  } else {
    res.end();
  }
  res.on("finish", () =>
    logLine(upstream.status < 400 ? "info" : "warn", "request", {
      path,
      requestedModel,
      model,
      status: upstream.status,
      stream: body.stream === true,
      ms: Date.now() - started,
    }),
  );
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    logLine("error", "gateway error", { error: String(error?.stack ?? error) });
    if (!res.headersSent) anthropicError(res, 500, "api_error", "gateway error");
    else res.destroy();
  });
});
server.requestTimeout = 0; // Streams can run long; Bedrock and the dispatcher bound them.
server.headersTimeout = 60_000;

server.listen(port, host, () =>
  logLine("info", "gateway listening", { port, region, runtime: runtimeBase.origin, modelPrefix, stripBetas: [...stripBetas] }),
);

// Let in-flight streams finish (ECS sends SIGTERM, then SIGKILL after stopTimeout).
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    logLine("info", "shutting down", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 110_000).unref();
  });
}
