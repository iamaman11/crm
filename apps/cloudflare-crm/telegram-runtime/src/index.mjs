import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const PORT = 8080;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_OBJECT_BYTES = 16 * 1024 * 1024 + 36;
const NODE_SMOKE_SERVER = String.raw`
import { createServer } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";

async function r2Probe() {
  const id = randomBytes(16).toString("hex");
  const url = "http://crm-r2/probe/" + id;
  const first = Buffer.from("crm-telegram-staging-r2-probe:" + id);
  const created = await fetch(url, { method: "PUT", headers: { "if-none-match": "*" }, body: first });
  if (created.status !== 204) throw new Error("r2_create");
  const read = await fetch(url);
  if (!read.ok || !read.headers.get("etag")) throw new Error("r2_read");
  const current = Buffer.from(await read.arrayBuffer());
  if (!current.equals(first)) throw new Error("r2_integrity");
  const replacement = Buffer.from("crm-telegram-staging-r2-replaced:" + id);
  const replaced = await fetch(url, { method: "PUT", headers: { "if-match": read.headers.get("etag") }, body: replacement });
  if (replaced.status !== 204 || !replaced.headers.get("etag")) throw new Error("r2_cas");
  const deleted = await fetch(url, { method: "DELETE" });
  if (deleted.status !== 204) throw new Error("r2_delete");
  const missing = await fetch(url);
  if (missing.status !== 404) throw new Error("r2_cleanup");
  return { create: true, read: true, compare_and_swap: true, delete: true };
}

function tcpProbe(host) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: 443 });
    let settled = false;
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ endpoint: host + ":443", reachable });
    };
    socket.setTimeout(4000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

const server = createServer(async (request, response) => {
  try {
    if (request.url === "/health" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ready", component: "crm-telegram-container-smoke" }));
      return;
    }
    if (request.url === "/r2-probe" && request.method === "POST") {
      const result = await r2Probe();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
      return;
    }
    if (request.url === "/telegram-tcp-probe" && request.method === "GET") {
      const result = await Promise.all(["149.154.167.50", "149.154.167.51"].map(tcpProbe));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
      return;
    }
    response.writeHead(404);
    response.end();
  } catch {
    response.writeHead(502);
    response.end(JSON.stringify({ status: "probe_failed" }));
  }
});
server.listen(8080, "0.0.0.0");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

export class R2Gateway extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    const props = this.ctx.props;
    const containerId = String(props?.containerId ?? "");
    if (!containerId || containerId.length > 128) return new Response(null, { status: 404 });

    let key;
    let probe = false;
    if (url.pathname === "/session/state.enc") {
      const accountId = String(props?.accountId ?? "");
      const generation = Number(props?.generation);
      if (!/^[1-9][0-9]{0,18}$/.test(accountId) || !Number.isSafeInteger(generation) || generation <= 0) {
        return new Response(null, { status: 404 });
      }
      key = `sessions/${containerId}/${accountId}/${generation}/state.enc`;
    } else {
      const match = url.pathname.match(/^\/probe\/([0-9a-f]{32})$/);
      if (!match) return new Response(null, { status: 404 });
      probe = true;
      key = `staging/probes/${containerId}/${match[1]}.enc`;
    }

    const bucket = this.env.TELEGRAM_SESSIONS;
    if (request.method === "GET") {
      const object = await bucket.get(key, { onlyIf: request.headers });
      if (object === null) return new Response(null, { status: 404 });
      if (!("body" in object)) return new Response(null, { status: 412 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("etag", object.httpEtag);
      headers.set("cache-control", "no-store");
      return new Response(object.body, { status: 200, headers });
    }
    if (request.method === "PUT") {
      const createOnly = request.headers.get("if-none-match") === "*";
      const replaceOnly = request.headers.has("if-match");
      if (!createOnly && !replaceOnly) return new Response(null, { status: 428 });
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (declared > MAX_OBJECT_BYTES) return new Response(null, { status: 413 });
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength < 36 || bytes.byteLength > MAX_OBJECT_BYTES) {
        return new Response(null, { status: 413 });
      }
      const object = await bucket.put(key, bytes, {
        onlyIf: request.headers,
        httpMetadata: { contentType: "application/octet-stream", cacheControl: "no-store" },
      });
      if (object === null) return new Response(null, { status: 412 });
      return new Response(null, { status: 204, headers: { etag: object.httpEtag } });
    }
    if (request.method === "DELETE" && probe) {
      await bucket.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405, headers: { allow: probe ? "GET, PUT, DELETE" : "GET, PUT" } });
  }
}

export class TelegramRuntime extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (!["/health", "/r2-probe", "/telegram-tcp-probe"].includes(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });

    await container.interceptOutboundHttp(
      "crm-r2",
      this.ctx.exports.R2Gateway({
        props: { containerId: this.ctx.id.toString(), accountId: "900001", generation: 1 },
      }),
    );

    if (!container.running) {
      const image = container.images?.base;
      container.start(image
        ? { image, instance: "lite", enableInternet: true }
        : {
            image: "cloudflare/debian-trixie",
            entrypoint: ["node", "--input-type=module", "-e", NODE_SMOKE_SERVER],
            instance: "lite",
            enableInternet: true,
          });
    }
    await container.setInactivityTimeout(IDLE_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const ready = await port.fetch("http://container/health", { signal: AbortSignal.timeout(1_000) });
        if (ready.ok) break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return port.fetch(new Request(`http://container${url.pathname}`, request));
  }
}

export default {
  async fetch() { return new Response(null, { status: 404 }); },
  async scheduled(_controller, env) {
    const id = env.TELEGRAM_RUNTIME.idFromName("crm-telegram-staging-smoke");
    const stub = env.TELEGRAM_RUNTIME.get(id);
    const health = await stub.fetch("https://telegram-runtime/health");
    const r2 = await stub.fetch("https://telegram-runtime/r2-probe", { method: "POST" });
    const tcp = await stub.fetch("https://telegram-runtime/telegram-tcp-probe");
    if (!health.ok || !r2.ok || !tcp.ok) throw new Error("telegram_staging_probe_failed");
    const result = {
      result: "PASS",
      container: await health.json(),
      r2: await r2.json(),
      telegram_tcp: await tcp.json(),
      checked_at: new Date().toISOString(),
    };
    await env.TELEGRAM_SESSIONS.put(
      "staging/probe-results/latest.json",
      JSON.stringify(result),
      { httpMetadata: { contentType: "application/json", cacheControl: "no-store" } },
    );
  },
};
