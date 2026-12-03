import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const PORT = 8080;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_OBJECT_BYTES = 16 * 1024 * 1024 + 36;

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
      if (object.size > MAX_OBJECT_BYTES) return new Response(null, { status: 413 });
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
      const contentLength = request.headers.get("content-length");
      if (contentLength === null) return new Response(null, { status: 411 });
      const declared = Number(contentLength);
      if (!Number.isSafeInteger(declared) || declared < 36 || declared > MAX_OBJECT_BYTES) {
        return new Response(null, { status: 413 });
      }
      if (request.body === null) return new Response(null, { status: 400 });
      const object = await bucket.put(key, request.body, {
        onlyIf: request.headers,
        httpMetadata: { contentType: "application/octet-stream", cacheControl: "no-store" },
      });
      if (object === null) return new Response(null, { status: 412 });
      return new Response(null, { status: 204, headers: { etag: object.httpEtag } });
    }
    if (request.method === "DELETE" && probe) {
      const object = await bucket.get(key);
      if (object === null) return new Response(null, { status: 404 });
      if (request.headers.get("if-match") !== object.httpEtag) return new Response(null, { status: 412 });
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
    const image = container?.images?.base;
    if (!container || !image) return new Response(null, { status: 503 });

    await container.interceptOutboundHttp(
      "crm-r2",
      this.ctx.exports.R2Gateway({
        props: { containerId: this.ctx.id.toString(), accountId: "900001", generation: 1 },
      }),
    );

    if (!container.running) {
      container.start({ image, instance: "lite", enableInternet: true });
    }
    await container.setInactivityTimeout(IDLE_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!ready) return new Response(null, { status: 503 });
    return port.fetch(new Request(`http://container${url.pathname}`, request));
  }
}

export async function runStagingProbeIfRequested(_controller, env) {
  const trigger = await env.TELEGRAM_SESSIONS.get("staging/probe-trigger");
  if (trigger === null) return;
  await env.TELEGRAM_SESSIONS.delete("staging/probe-trigger");

  const id = env.TELEGRAM_RUNTIME.idFromName("crm-telegram-staging-smoke");
  const stub = env.TELEGRAM_RUNTIME.get(id);
  const health = await stub.fetch("https://telegram-runtime/health");
  if (!health.ok) throw new Error("telegram_staging_container_health_failed");
  const r2 = await stub.fetch("https://telegram-runtime/r2-probe", { method: "POST" });
  if (!r2.ok) throw new Error("telegram_staging_r2_probe_failed");
  const tcp = await stub.fetch("https://telegram-runtime/telegram-tcp-probe");
  if (!tcp.ok) throw new Error("telegram_staging_tcp_probe_failed");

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
}
