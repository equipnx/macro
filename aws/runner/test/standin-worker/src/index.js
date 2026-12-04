// Stand-in for the sync worker. Exercises every runtime feature the real
// worker relies on: a SQLite-backed Durable Object with hibernatable,
// tagged WebSockets, Durable Object KV and SQL storage, alarms, D1, KV, R2,
// vars, secrets, a compiled wasm module, and outbound fetch and WebSockets.
import { DurableObject } from "cloudflare:workers";
import addWasm from "./add.wasm";

const add = new WebAssembly.Instance(addWasm).exports.add;

export class DocumentSyncSession extends DurableObject {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/connect")) {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`ws-${crypto.randomUUID()}`]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (pathname.endsWith("/count")) {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
      this.ctx.storage.sql.exec("INSERT INTO hits VALUES (1)");
      const sql = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM hits").one().n;
      const kv = ((await this.ctx.storage.get("kv")) ?? 0) + 1;
      await this.ctx.storage.put("kv", kv);
      await this.ctx.storage.setAlarm(Date.now() + 300);
      return Response.json({ sql, kv });
    }
    if (pathname.endsWith("/state")) {
      return Response.json({
        alarms: (await this.ctx.storage.get("alarms")) ?? 0,
        messages: (await this.ctx.storage.get("messages")) ?? 0,
        sockets: this.ctx.getWebSockets().length,
      });
    }
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    const messages = ((await this.ctx.storage.get("messages")) ?? 0) + 1;
    await this.ctx.storage.put("messages", messages);
    const tags = this.ctx.getTags(ws);
    for (const socket of this.ctx.getWebSockets()) {
      socket.send(JSON.stringify({ echo: message, messages, tagged: tags.length === 1 }));
    }
  }

  async alarm() {
    await this.ctx.storage.put("alarms", ((await this.ctx.storage.get("alarms")) ?? 0) + 1);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response("healthy");
    if (pathname === "/env") {
      return Response.json({
        sps: env.SPS_URL,
        internalSecret: env[env.INTERNAL_API_SECRET_KEY] ?? null,
        permissionsSecret: env.DOCUMENT_PERMISSIONS_SECRET ?? null,
        wasm: add(2, 3),
      });
    }
    if (pathname === "/d1") {
      await env.USER_PEER_MAPPING.prepare("INSERT INTO t (v) VALUES (?)").bind("x").run();
      return Response.json(await env.USER_PEER_MAPPING.prepare("SELECT count(*) AS n FROM t").first());
    }
    if (pathname === "/kv") {
      const n = Number((await env.SNAPSHOT_STORE_KV.get("n")) ?? 0) + 1;
      await env.SNAPSHOT_STORE_KV.put("n", String(n));
      return Response.json({ n });
    }
    if (pathname === "/r2") {
      const object = await env.DOCUMENT_SNAPSHOT_BUCKET.get("n");
      const n = Number(object ? await object.text() : 0) + 1;
      await env.DOCUMENT_SNAPSHOT_BUCKET.put("n", String(n));
      return Response.json({ n });
    }
    if (pathname === "/egress") {
      // Calls the URL in ?url= and reports what came back, for egress tests.
      const target = new URL(request.url).searchParams.get("url");
      const res = await fetch(target, {
        method: "POST",
        headers: { "x-api-key": "gateway-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-test" }),
      });
      return Response.json({ status: res.status, body: await res.text() });
    }
    if (pathname === "/egress-ws") {
      const target = new URL(request.url).searchParams.get("url");
      const ws = new WebSocket(target);
      const reply = await new Promise((resolve, reject) => {
        ws.addEventListener("open", () => ws.send("ping"));
        ws.addEventListener("message", (e) => resolve(e.data));
        ws.addEventListener("error", () => reject(new Error("websocket error")));
        setTimeout(() => reject(new Error("websocket timeout")), 5000);
      });
      ws.close();
      return Response.json({ reply });
    }
    const match = pathname.match(/^\/document\/([^/]+)\//);
    if (match) {
      const id = env.DOCUMENT_SYNC_SESSION.idFromName(match[1]);
      return env.DOCUMENT_SYNC_SESSION.get(id).fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
