import { connect } from "cloudflare:sockets";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  accountRuntimeName,
  executionEnabled,
  canAdvanceRuntimeScope,
  commitRuntimeScope,
  claimControlAttempt,
  sendFingerprint,
  controlAttemptKey,
  controlCompletion,
  runtimeRestartReason,
  replayControlResult,
  revocationMayRetry,
  recordUpdateWake,
  completeUpdateWake,
  ContainerLifecycle,
  ContainerCommandQueue,
  stopRunningContainer,
  ACCOUNT_IDLE_TIMEOUT_MS,
  SMOKE_IDLE_TIMEOUT_MS,
  containerIdleDeadline,
  markerDeadline,
  recordIdleDeadline,
  completeIdleDeadline,
  scheduleRuntimeAlarm,
  CONTROL_PATH,
  MAX_CONTROL_BODY_BYTES,
  MAX_PASSWORD_BYTES,
  TWO_FACTOR_PATH,
  parseControlCommand,
  isRuntimeWorkCommand,
  parseControlMetadata,
  readControlBody,
  deriveTelegramSessionKey,
  isAllowedTelegramDc,
  matchesRuntimeGeneration,
  isTunnelId,
  parseRuntimeScope,
  parseTunnelTarget,
  sameRuntimeScope,
  sessionObjectKey,
  messageIndexObjectKey,
} from "./protocol.mjs";

const PORT = 8080;
const MAX_OBJECT_BYTES = 16 * 1024 * 1024 + 36;
const MAX_TUNNEL_WRITE_BYTES = 64 * 1024;
const MAX_TUNNEL_QUEUE_BYTES = 1024 * 1024;
const TUNNEL_READ_WAIT_MS = 55_000;
const RUNTIME_SCOPE_KEY = "telegram-runtime-scope-v1";
const NETWORK_POLICY_KEY = "telegram-network-policy-version";
const revocationKey = (generation) => `telegram-revocation:${generation}`;
const sessionStoredKey = (generation) => `telegram-session-object-stored:${generation}`;
const NETWORK_POLICY_VERSION = 6;
const RUNTIME_NAME_KEY = "telegram-runtime-name-v1";
const UPDATE_WAKE_KEY = "telegram-update-wake-v1";
const IDLE_DEADLINE_KEY = "telegram-idle-deadline-v1";
const DRAIN_TIMEOUT_MS = 10_000;
const runtimeAlarmKeys = (generation) => ({
  scope: RUNTIME_SCOPE_KEY, name: RUNTIME_NAME_KEY,
  revocation: revocationKey(generation), wake: UPDATE_WAKE_KEY, idle: IDLE_DEADLINE_KEY,
});

async function accountContainerEnv(env, scopeId, scope, sessionRequired) {
  const apiId = String(env.TELEGRAM_API_ID ?? "");
  const apiHash = String(env.TELEGRAM_API_HASH ?? "");
  const masterKey = String(env.TELEGRAM_SESSION_MASTER_KEY ?? "");
  if (
    !/^[1-9][0-9]*$/.test(apiId) ||
    !Number.isSafeInteger(Number(apiId)) ||
    Number(apiId) > 2_147_483_647 ||
    !/^[0-9a-f]{32}$/i.test(apiHash)
  ) return null;

  const sessionKey = await deriveTelegramSessionKey(
    masterKey,
    scopeId,
    scope.generation,
    scope.keyVersion,
  );
  if (sessionKey === null) return null;
  return {
    CRM_TELEGRAM_RUNTIME_MODE: "account",
    CRM_TELEGRAM_SCOPE_ID: scopeId,
    CRM_TELEGRAM_GENERATION: String(scope.generation),
    CRM_TELEGRAM_KEY_VERSION: String(scope.keyVersion),
    CRM_TELEGRAM_SESSION_KEY: sessionKey,
    CRM_TELEGRAM_SESSION_REQUIRED: sessionRequired ? "true" : "false",
    CRM_TELEGRAM_API_ID: apiId,
    CRM_TELEGRAM_API_HASH: apiHash,
  };
}

const noStore = { "cache-control": "no-store" };
const empty = (status) => new Response(null, { status, headers: noStore });
const json = (value, status = 200) =>
  Response.json(value, { status, headers: noStore });

export class R2Gateway extends WorkerEntrypoint {
  async fetch(request) {
    if (!executionEnabled(this.env)) return empty(503);
    const url = new URL(request.url);
    const props = this.ctx.props;
    const scopeId = String(props?.scopeId ?? "");
    const generation = Number(props?.generation);
    const keyVersion = Number(props?.keyVersion);
    if (!/^[0-9a-f]{64}$/.test(scopeId)) return empty(404);

    let key;
    let probe = false;
    let index = false;
    if (url.pathname === "/session/state.enc") {
      key = sessionObjectKey(scopeId, generation, keyVersion);
      if (key === null) return empty(404);
    } else if (url.pathname.startsWith("/session/index/")) {
      const match = url.pathname.match(/^\/session\/index\/([0-9a-f]{8})\.enc$/);
      if (!match) return empty(404);
      index = true;
      key = messageIndexObjectKey(scopeId, generation, keyVersion, match[1]);
      if (key === null) return empty(404);
    } else {
      const match = url.pathname.match(/^\/probe\/([0-9a-f]{32})$/);
      if (!match) return empty(404);
      probe = true;
      key = `staging/probes/${scopeId}/${match[1]}.enc`;
    }

    // Reject a stale generation before accessing its encrypted object.
    // Already-started writes target only the old generation's object key.
    let runtime;
    try {
      runtime = this.env.TELEGRAM_RUNTIME.get(this.env.TELEGRAM_RUNTIME.idFromString(scopeId));
      const authorized = await runtime.fetch("https://telegram-runtime/internal/r2/authorize", {
        headers: {
          "x-crm-telegram-generation": String(generation),
          "x-crm-telegram-key-version": String(keyVersion),
        },
      });
      if (authorized.status !== 204) return empty(409);
    } catch {
      return empty(502);
    }
    const bucket = this.env.TELEGRAM_SESSIONS;
    if (request.method === "GET") {
      const object = await bucket.get(key, { onlyIf: request.headers });
      if (object === null) return empty(404);
      if (!("body" in object)) return empty(412);
      if (object.size > MAX_OBJECT_BYTES) return empty(413);
      if (!probe && !index) {
        const marked = await runtime.fetch("https://telegram-runtime/internal/r2/mark-session", {
          method: "POST",
          headers: {
            "x-crm-telegram-generation": String(generation),
            "x-crm-telegram-key-version": String(keyVersion),
          },
        });
        if (marked.status !== 204) return empty(502);
      }
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("etag", object.httpEtag);
      headers.set("cache-control", "no-store");
      return new Response(object.body, { status: 200, headers });
    }
    if (request.method === "PUT") {
      const createOnly = request.headers.get("if-none-match") === "*";
      const replaceOnly = request.headers.has("if-match");
      if (!createOnly && !replaceOnly) return empty(428);
      const contentLength = request.headers.get("content-length");
      if (contentLength === null) return empty(411);
      const declared = Number(contentLength);
      if (!Number.isSafeInteger(declared) || declared < 36 || declared > MAX_OBJECT_BYTES) {
        return empty(413);
      }
      if (request.body === null) return empty(400);
      const object = await bucket.put(key, request.body, {
        onlyIf: request.headers,
        httpMetadata: { contentType: "application/octet-stream", cacheControl: "no-store" },
      });
      if (object === null) return empty(412);
      if (!probe && !index) {
        const marked = await runtime.fetch("https://telegram-runtime/internal/r2/mark-session", {
          method: "POST",
          headers: {
            "x-crm-telegram-generation": String(generation),
            "x-crm-telegram-key-version": String(keyVersion),
          },
        });
        if (marked.status !== 204) return empty(502);
      }
      return new Response(null, { status: 204, headers: { etag: object.httpEtag, ...noStore } });
    }
    if (request.method === "DELETE" && probe) {
      const object = await bucket.get(key);
      if (object === null) return empty(404);
      if (request.headers.get("if-match") !== object.httpEtag) return empty(412);
      await bucket.delete(key);
      return empty(204);
    }
    return new Response(null, {
      status: 405,
      headers: { allow: probe ? "GET, PUT, DELETE" : "GET, PUT", ...noStore },
    });
  }
}

/// Internal-only TCP gateway. The Container can reach this WorkerEntrypoint
/// only through outbound HTTP interception; it is not a public Worker route.
export class TcpGateway extends WorkerEntrypoint {
  async fetch(request) {
    if (!executionEnabled(this.env)) return empty(503);
    const scopeId = String(this.ctx.props?.scopeId ?? "");
    const generation = Number(this.ctx.props?.generation);
    if (
      !/^[0-9a-f]{64}$/.test(scopeId) ||
      !Number.isSafeInteger(generation) ||
      generation <= 0
    ) return empty(404);
    const url = new URL(request.url);
    const allowed =
      (url.pathname === "/open" && request.method === "POST") ||
      (/^\/(write|close)\/[0-9a-f-]{36}$/.test(url.pathname) && request.method === "POST") ||
      (/^\/read\/[0-9a-f-]{36}$/.test(url.pathname) && request.method === "GET");
    if (!allowed) return empty(404);

    try {
      const id = this.env.TELEGRAM_RUNTIME.idFromString(scopeId);
      const stub = this.env.TELEGRAM_RUNTIME.get(id);
      const target = new URL(
        `https://telegram-runtime/internal/tcp${url.pathname}${url.search}`,
      );
      const forwarded = new Request(target, request);
      const headers = new Headers(forwarded.headers);
      headers.set("x-crm-telegram-generation", String(generation));
      return await stub.fetch(new Request(forwarded, { headers }));
    } catch {
      return empty(502);
    }
  }
}

/// Internal-only, metadata-only native update notification. Account scope
/// and generation come from outbound interception props, never the body.
export class UpdateGateway extends WorkerEntrypoint {
  async fetch(request) {
    if (!executionEnabled(this.env)) return empty(503);
    const url = new URL(request.url);
    const scopeId = String(this.ctx.props?.scopeId ?? "");
    const generation = Number(this.ctx.props?.generation);
    if (url.pathname !== "/wake" || url.search || request.method !== "POST" ||
        request.body !== null || !/^[0-9a-f]{64}$/.test(scopeId) ||
        !Number.isSafeInteger(generation) || generation <= 0) return empty(400);
    try {
      const stub = this.env.TELEGRAM_RUNTIME.get(this.env.TELEGRAM_RUNTIME.idFromString(scopeId));
      return await stub.fetch("https://telegram-runtime/internal/updates/wake", {
        method: "POST",
        headers: { "x-crm-telegram-generation": String(generation) },
      });
    } catch {
      return empty(502);
    }
  }
}

export class TelegramRuntime extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sockets = new Map();
    this.lifecycle = new ContainerLifecycle(Date.now());
    this.startingContainer = null;
    this.readyPort = null;
    this.monitoring = null;
    this.stoppingContainer = null;
    this.commands = new ContainerCommandQueue();
    this.revokingGeneration = null;

    // A Durable Object restart does not preserve the Container inactivity
    // timeout. Reapply the persisted scope's policy when the process survives.
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        if (!executionEnabled(env)) {
          // A surviving native process must not be left running just
          // because the new Worker version no longer admits work.
          await this.drainContainer("execution_paused");
          return;
        }
        const scope = await ctx.storage.get(RUNTIME_SCOPE_KEY);
        if (!scope || await ctx.storage.get(revocationKey(scope.generation))) {
          // No valid generation remains. Startup's concurrency barrier
          // cannot service callbacks from a retiring process.
          this.transition("draining", "retired_scope");
          await container.destroy("telegram_retired_scope");
          this.transition("stopped", "retired_scope");
          return;
        }
        this.transition("restoring", "do_restart");
        await container.setInactivityTimeout(
          scope.mode === "account" ? ACCOUNT_IDLE_TIMEOUT_MS : SMOKE_IDLE_TIMEOUT_MS,
        );
        this.observeContainerExit(container);
        // Keep a surviving process on the durable idle deadline. If this
        // is the first deployment of the state machine, create that deadline.
        const idle = await ctx.storage.get(IDLE_DEADLINE_KEY);
        if (idle?.generation !== scope.generation) await this.armIdle(scope);
        else await scheduleRuntimeAlarm(ctx.storage, runtimeAlarmKeys(scope.generation), Date.now());
      });
    }
  }

  async fetch(request) {
    if (!executionEnabled(this.env)) return empty(503);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/internal/tcp/")) return this.fetchTcp(request, url);
    if (url.pathname === "/internal/r2/authorize") return this.authorizeR2(request);
    if (url.pathname === "/internal/r2/mark-session") return this.markSessionStored(request);
    if (url.pathname === "/internal/updates/wake") return this.wakeUpdates(request);
    // Serialize only lifecycle/control requests. Native TCP/R2/update
    // callbacks above must remain independent to complete a running command.
    return this.commands.run(() => this.fetchLifecycle(request, url));
  }

  async wakeUpdates(request) {
    if (request.method !== "POST" || request.body !== null) return empty(400);
    const generation = Number(request.headers.get("x-crm-telegram-generation"));
    if (!Number.isSafeInteger(generation) || generation <= 0 ||
        request.headers.get("x-crm-telegram-generation") !== String(generation)) return empty(400);
    const recovery = request.headers.get("x-crm-telegram-wake") === "recovery";
    const recorded = await recordUpdateWake(this.ctx.storage, runtimeAlarmKeys(generation),
      generation, crypto.randomUUID(), Date.now(), recovery);
    if (!recorded) return empty(409);
    return empty(204);
  }

  async alarm() {
    // Stop surviving native work, but never consume a durable wake in a
    // non-serving version. Cron can rearm it after approved recovery.
    if (!executionEnabled(this.env)) {
      await this.commands.run(() => this.drainContainer("execution_paused"));
      return;
    }
    const wake = await this.ctx.storage.get(UPDATE_WAKE_KEY);
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    const idle = await this.ctx.storage.get(IDLE_DEADLINE_KEY);
    const name = await this.ctx.storage.get(RUNTIME_NAME_KEY);
    const now = Date.now();
    const keys = runtimeAlarmKeys(scope?.generation ?? 0);
    // Useful work has priority over idle shutdown. The projection uses
    // this same DO's control interface, so no lifecycle lock is held over it.
    if (wake && markerDeadline(wake, now) <= now) {
      let nextAt = 0;
      if (scope?.mode === "account" && matchesRuntimeGeneration(scope, wake.generation) &&
          typeof name === "string" && !await this.ctx.storage.get(revocationKey(wake.generation))) {
        nextAt = await this.ctx.exports.TelegramProjection.project(name, String(wake.generation));
      }
      await completeUpdateWake(this.ctx.storage, runtimeAlarmKeys(wake.generation), wake, nextAt, Date.now());
      return;
    }
    if (idle && markerDeadline(idle, now) <= now) {
      // Serialize idle shutdown with real control traffic; the idle
      // decision is revalidated only after earlier commands have completed.
      await this.commands.run(() => this.finishIdle(keys, idle));
      return;
    }
    await scheduleRuntimeAlarm(this.ctx.storage, keys, now);
  }

  async finishIdle(keys, idle) {
    // Re-read under the same queue that owns generation changes.
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    const current = await this.ctx.storage.get(IDLE_DEADLINE_KEY);
    const pending = await this.ctx.storage.get(UPDATE_WAKE_KEY);
    const now = Date.now();
    if (current?.token !== idle.token || markerDeadline(current, now) > now) {
      await scheduleRuntimeAlarm(this.ctx.storage, keys, now);
      return;
    }
    // A stale timer must never stop the successor generation.
    if (!matchesRuntimeGeneration(scope, idle.generation)) {
      await completeIdleDeadline(this.ctx.storage, keys, idle, now);
      return;
    }
    if (!pending || markerDeadline(pending, now) > now) {
      await this.drainContainer("idle");
      await completeIdleDeadline(this.ctx.storage, keys, idle, Date.now());
    } else {
      await scheduleRuntimeAlarm(this.ctx.storage, keys, now);
    }
  }

  async fetchLifecycle(request, url) {
    if (url.pathname === "/v1/runtime/configure") return this.configure(request);
    if (url.pathname === CONTROL_PATH || url.pathname === TWO_FACTOR_PATH) {
      return this.fetchControl(request, url.pathname);
    }
    if (!["/health", "/r2-probe", "/telegram-egress-probe", "/internal/mtproto/status"].includes(url.pathname)) return empty(404);

    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    if (!scope) return empty(409);
    if (await this.ctx.storage.get(revocationKey(scope.generation))) return empty(409);
    // Infrastructure probes must never operate on a real account session.
    if (scope.mode !== "smoke" && ["/r2-probe", "/telegram-egress-probe"].includes(url.pathname)) return empty(403);
    const port = await this.ensureContainer(scope);
    if (port === null) return empty(503);
    const probe = ["/r2-probe", "/telegram-egress-probe"].includes(url.pathname);
    try {
      return await port.fetch(new Request(`http://container${url.pathname}`, request));
    } finally {
      if (probe) await this.noteRuntimeActivity(scope);
    }
  }

  async fetchControl(request, path) {
    if (request.method !== "POST") return empty(405);
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    if (!scope || scope.mode !== "account") return empty(409);
    const metadata = parseControlMetadata(request.headers, scope);
    if (!metadata) return empty(400);
    const secret = path === TWO_FACTOR_PATH;
    const contentType = secret ? "application/octet-stream" : "application/json";
    if (request.headers.get("content-type") !== contentType) return empty(415);
    let bytes;
    let sensitiveBody = secret;
    let workForwarded = false;
    try {
      bytes = await readControlBody(request, secret ? MAX_PASSWORD_BYTES : MAX_CONTROL_BODY_BYTES);
      if (!bytes) return empty(413);
      const command = secret ? "complete_owner_password" : parseControlCommand(bytes);
      if (command === null) return empty(400);
      if (command === "send_reply") sensitiveBody = true;
      const fingerprint = command === "send_reply"
        ? await sendFingerprint(String(this.env.TELEGRAM_SESSION_MASTER_KEY ?? ""),
          this.ctx.id.toString(), metadata, bytes)
        : undefined;
      if (command === "send_reply" && fingerprint === null) return empty(503);
      const retired = await this.ctx.storage.get(revocationKey(scope.generation));
      if (retired) {
        if (command === "status") return this.retiredResponse(metadata, retired, true);
        if (command === "revoke" && !revocationMayRetry(retired)) {
          // A possibly-issued provider logout is never repeated blindly.
          await this.stopRetiredContainer();
          return this.retiredResponse(metadata, retired, false);
        }
        if (command !== "revoke") return empty(409);
      }
      // Claim mutating commands before container startup. If the process is
      // unavailable, the durable outcome is a typed rejection, not an
      // unrecorded attempt that a client might accidentally execute twice.
      // Acknowledgement is a monotonic, repeatable storage operation, not a provider write.
      const replaySafe = ["status", "list_messages", "get_reply_outcome", "acknowledge_messages", "list_accepted_replies", "acknowledge_replies"].includes(command);
      if (!replaySafe) {
        const attempt = await claimControlAttempt(
          this.ctx.storage, RUNTIME_SCOPE_KEY, scope, metadata, command, fingerprint,
        );
        if (attempt.state !== "claimed") {
          return this.controlResponse(metadata, replayControlResult(attempt));
        }
      }
      if (command === "revoke") {
        // Persist the local fence before attempting provider logout.
        await this.ctx.storage.put(revocationKey(scope.generation), {
          requestId: metadata.requestId, confirmed: false, attempted: false,
        });
        this.revokingGeneration = scope.generation;
      }
      let port = null;
      try {
        port = await this.ensureContainer(scope);
      } catch {
        port = null;
      }
      if (port === null) {
        if (command === "revoke") {
          return this.retiredResponse(metadata, { confirmed: false, attempted: false }, false);
        }
        const unavailable = {
          kind: "rejected",
          code: "runner_unavailable",
          retry_after_seconds: null,
        };
        if (!replaySafe) {
          await this.ctx.storage.put(controlAttemptKey(metadata), {
            state: "completed", command, code: unavailable.code,
            ...(command === "send_reply" ? { fingerprint } : {}),
          });
        }
        return this.controlResponse(metadata, unavailable);
      }
      if (command === "revoke") {
        await this.ctx.storage.put(revocationKey(scope.generation), {
          requestId: metadata.requestId, confirmed: false, attempted: true,
        });
      }
      workForwarded = isRuntimeWorkCommand(command);
      const response = await port.fetch(new Request(`http://container${path}`, {
        method: "POST",
        headers: {
          "content-type": contentType,
          "x-crm-telegram-protocol-version": "1",
          "x-crm-telegram-generation": String(metadata.generation),
          "x-crm-telegram-request-id": metadata.requestId,
        },
        body: bytes,
      }));
      if (command === "revoke") {
        const outcome = response.ok ? await response.json() : null;
        const confirmed = outcome?.protocol_version === 1 &&
          outcome.request_id === metadata.requestId &&
          outcome.generation === metadata.generation &&
          outcome.result?.kind === "auth" &&
          outcome.result.progress?.state === "revoked";
        if (confirmed) {
          await this.ctx.storage.put(revocationKey(scope.generation), {
            requestId: metadata.requestId, confirmed: true, attempted: true,
          });
        }
        return this.retiredResponse(metadata, { confirmed }, false);
      }
      if (response.ok) {
        const outcome = await response.clone().json();
        if (!replaySafe) {
          const completed = controlCompletion(command, metadata, outcome);
          if (!completed) return empty(502);
          await this.ctx.storage.put(controlAttemptKey(metadata), {
            ...completed,
            ...(command === "send_reply" ? { fingerprint } : {}),
          });
        }
        const reason = runtimeRestartReason(metadata, outcome);
        if (reason !== null) {
          // A definitive failure is returned to the caller unchanged. Retire
          // only the process, never its authorization or durable journal.
          // Do not re-execute the command that produced this result.
          workForwarded = false;
          try {
            await this.drainContainer(reason);
          } catch {
            console.error(JSON.stringify({
              event: "crm.telegram.container.drain_failed", reason,
            }));
          }
        }
      }
      return new Response(response.body, {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "application/json", ...noStore },
      });
    } catch {
      this.readyPort = null;
      if (this.lifecycle.phase === "ready") this.transition("restoring", "control_transport_failed");
      return empty(502);
    } finally {
      if (sensitiveBody) bytes?.fill(0);
      if (this.revokingGeneration === scope.generation) {
        this.revokingGeneration = null;
        await this.stopRetiredContainer();
      } else if (workForwarded) {
        // Renew after the actual operation, including uncertain transport
        // outcomes. Rejected/replayed requests and status reads never renew.
        await this.noteRuntimeActivity(scope);
      }
    }
  }

  transition(next, reason) {
    const event = this.lifecycle.transition(next, Date.now());
    if (event) console.log(JSON.stringify({ event: "crm.telegram.container.transition", ...event, reason }));
  }

  async armIdle(scope) {
    const now = Date.now();
    await recordIdleDeadline(this.ctx.storage, runtimeAlarmKeys(scope.generation), scope,
      crypto.randomUUID(), containerIdleDeadline(now, scope.mode), now);
  }

  async noteRuntimeActivity(scope, onlyIfMissing = false) {
    if (!this.ctx.container?.running) return;
    try {
      if (onlyIfMissing &&
          (await this.ctx.storage.get(IDLE_DEADLINE_KEY))?.generation === scope.generation) return;
      await this.armIdle(scope);
    } catch {
      // Do not invalidate an already committed result. Native inactivity
      // remains the safety net if the durable alarm cannot be written.
      console.error("CRM_TELEGRAM_IDLE_SCHEDULE_FAILED");
    }
  }

  async drainContainer(reason) {
    if (this.stoppingContainer) return this.stoppingContainer;
    const stopping = this.stopContainer(reason);
    this.stoppingContainer = stopping;
    try {
      await stopping;
    } finally {
      if (this.stoppingContainer === stopping) this.stoppingContainer = null;
    }
  }

  async stopContainer(reason) {
    this.readyPort = null;
    const container = this.ctx.container;
    if (container?.running) {
      this.transition("draining", reason);
      this.observeContainerExit(container);
      // No logout or provider replay. A stopped process does not prove a
      // completed provider operation; interrupted outcomes remain unknown.
      await stopRunningContainer(container, this.monitoring,
        () => scheduler.wait(DRAIN_TIMEOUT_MS));
    }
    if (this.monitoring) await this.monitoring;
    await Promise.all([...this.sockets].map(([id, state]) => this.closeTunnel(id, state)));
    this.transition("stopped", reason);
  }

  async stopRetiredContainer() {
    await this.drainContainer("retired_generation");
  }

  retiredResponse(metadata, retired, statusOnly) {
    const result = statusOnly
      ? { kind: "status", status: {
        telegram_user_id: null, auth_phase: retired.confirmed ? "revoked" : "reauth_required",
        runner_alive: false, send_ready: false,
      } }
      : retired.confirmed
        ? { kind: "auth", progress: { state: "revoked" } }
        : { kind: "rejected", code: "revocation_unconfirmed", retry_after_seconds: null };
    return this.controlResponse(metadata, result);
  }

  controlResponse(metadata, result) {
    return json({
      protocol_version: 1, request_id: metadata.requestId,
      generation: metadata.generation, result,
    });
  }

  async markSessionStored(request) {
    if (request.method !== "POST") return empty(405);
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    if (!scope || scope.mode !== "account" ||
        request.headers.get("x-crm-telegram-generation") !== String(scope.generation) ||
        request.headers.get("x-crm-telegram-key-version") !== String(scope.keyVersion)) {
      return empty(409);
    }
    const retired = await this.ctx.storage.get(revocationKey(scope.generation));
    if (retired && this.revokingGeneration !== scope.generation) return empty(409);
    await this.ctx.storage.put(sessionStoredKey(scope.generation), true);
    return empty(204);
  }

  async authorizeR2(request) {
    if (request.method !== "GET") return empty(405);
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    if (!scope ||
        request.headers.get("x-crm-telegram-generation") !== String(scope.generation) ||
        request.headers.get("x-crm-telegram-key-version") !== String(scope.keyVersion)) return empty(409);
    const retired = await this.ctx.storage.get(revocationKey(scope.generation));
    if (retired && this.revokingGeneration !== scope.generation) return empty(409);
    return empty(204);
  }

  observeContainerExit(container) {
    if (this.monitoring) return;
    this.monitoring = container.monitor()
      .then(() => this.transition("stopped", "native_exit"))
      .catch(() => this.transition("failed", "native_error"))
      .finally(async () => {
        this.readyPort = null;
        await Promise.all([...this.sockets].map(([id, state]) => this.closeTunnel(id, state)));
        this.monitoring = null;
      });
    this.ctx.waitUntil(this.monitoring);
  }

  async ensureContainer(scope) {
    if (this.readyPort && this.ctx.container?.running &&
        sameRuntimeScope(this.readyPort.scope, scope)) return this.readyPort.port;
    this.readyPort = null;
    // Share an in-flight start, without blocking the TCP callbacks required
    // by the native process while it restores its Telegram connection.
    if (this.startingContainer) return this.startingContainer;
    const starting = this.startContainer(scope);
    this.startingContainer = starting;
    try {
      const port = await starting;
      if (!port) {
        if (this.ctx.container?.running) await this.drainContainer("startup_unavailable");
        else this.transition("failed", "startup_unavailable");
      }
      return port;
    } catch (error) {
      if (this.ctx.container?.running) await this.drainContainer("startup_failed");
      else this.transition("failed", "startup_failed");
      throw error;
    } finally {
      if (this.startingContainer === starting) this.startingContainer = null;
    }
  }

  async startContainer(scope) {
    const container = this.ctx.container;
    const image = container?.images?.base;
    if (!container || !image) return null;

    // A previous shutdown failure is never permission to reuse a draining
    // process. Confirm its exit before attempting native startup again.
    if (container.running && ["draining", "failed"].includes(this.lifecycle.phase)) {
      await this.drainContainer("previous_shutdown_incomplete");
    }

    // Restart older Container instances when either the deny-by-default
    // network policy or the account-runtime startup contract changes.
    const policyVersion = await this.ctx.storage.get(NETWORK_POLICY_KEY);
    if (container.running && policyVersion !== NETWORK_POLICY_VERSION) {
      await this.drainContainer("network_policy_changed");
    }
    if (!container.running && this.monitoring) await this.monitoring;
    if (!container.running && !["stopped", "failed"].includes(this.lifecycle.phase)) {
      this.transition("stopped", "native_absent");
    }
    const cold = !container.running;
    const startedAt = Date.now();
    this.transition(cold ? "starting" : "restoring", "demand");
    await this.ctx.storage.put(NETWORK_POLICY_KEY, NETWORK_POLICY_VERSION);

    const scopeId = this.ctx.id.toString();
    const props = { scopeId, generation: scope.generation, keyVersion: scope.keyVersion };
    await container.interceptOutboundHttp("crm-r2", this.ctx.exports.R2Gateway({ props }));
    if (scope.mode === "account") {
      await container.interceptOutboundHttp(
        "crm-updates",
        this.ctx.exports.UpdateGateway({ props: { scopeId, generation: scope.generation } }),
      );
    }
    await container.interceptOutboundHttp(
      "crm-tcp",
      this.ctx.exports.TcpGateway({ props: { scopeId, generation: scope.generation } }),
    );

    const sessionRequired = await this.ctx.storage.get(sessionStoredKey(scope.generation)) === true;
    const runtimeEnv = scope.mode === "account"
      ? await accountContainerEnv(this.env, scopeId, scope, sessionRequired)
      : { CRM_TELEGRAM_RUNTIME_MODE: "smoke" };
    if (runtimeEnv === null) return null;

    if (!container.running) {
      await container.start({
        image,
        instance: scope.mode === "account" ? "standard-1" : "lite",
        enableInternet: false,
        env: runtimeEnv,
      });
    }
    this.transition("restoring", "native_start_accepted");
    await container.setInactivityTimeout(
      scope.mode === "account" ? ACCOUNT_IDLE_TIMEOUT_MS : SMOKE_IDLE_TIMEOUT_MS,
    );
    this.observeContainerExit(container);
    // Cold start establishes an idle deadline even when the first request
    // is diagnostic or its transport fails. Warm readiness recovery must
    // preserve a surviving generation's original deadline.
    await this.noteRuntimeActivity(scope, !cold);

    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + 30_000;
    // Native start() returns before readiness. Only cold starts need this
    // bounded health probe; do not spin or re-probe on every control call.
    while (container.running && Date.now() < deadline) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1_000),
        });
        const health = response.ok ? await response.json() : null;
        if (!response.ok) await response.body?.cancel();
        if (container.running && this.lifecycle.phase === "restoring" &&
            health?.status === "ready" &&
            (scope.mode === "smoke" || ["ready", "busy"].includes(health.mtproto_runtime))) {
          this.transition("ready", "health_verified");
          this.readyPort = { scope, port };
          console.log(JSON.stringify({ event: "crm.telegram.container.ready",
            mode: scope.mode, cold, duration_ms: Math.max(0, Date.now() - startedAt) }));
          return port;
        }
        if (health?.mtproto_runtime === "failed") {
          await this.drainContainer("runner_failed");
          return null;
        }
      } catch {
        // Startup can temporarily refuse the health connection.
      }
      if (container.running && Date.now() < deadline) await scheduler.wait(200);
    }
    return null;
  }

  async configure(request) {
    if (request.method !== "POST") return empty(405);
    if (request.headers.get("content-type") !== "application/json") return empty(415);
    const bytes = await readControlBody(request, 512);
    if (!bytes) return empty(413);
    let body;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      bytes.fill(0);
      return empty(400);
    }
    bytes.fill(0);
    const { runtime_name: name, ...scopeBody } = body ?? {};
    const next = parseRuntimeScope(scopeBody);
    if (!next) return empty(400);
    if (next.mode === "account") {
      if (typeof name !== "string" || !/^crm-telegram-v1-[0-9a-f]{64}$/.test(name) ||
          this.env.TELEGRAM_RUNTIME.idFromName(name).toString() !== this.ctx.id.toString()) return empty(400);
    } else if (name !== undefined) return empty(400);
    const current = await this.ctx.storage.get(RUNTIME_SCOPE_KEY) ?? null;
    if (current && !sameRuntimeScope(current, next)) {
      const retired = await this.ctx.storage.get(revocationKey(current.generation));
      if (!canAdvanceRuntimeScope(current, next, Boolean(retired))) return empty(409);
      // The old generation is already durably fenced. Do not publish the
      // successor until its predecessor has been stopped.
      await this.stopRetiredContainer();
    }
    const configured = await commitRuntimeScope(this.ctx.storage, {
      scope: RUNTIME_SCOPE_KEY, name: RUNTIME_NAME_KEY,
      previousRevocation: revocationKey(current?.generation ?? 0),
      sessionStored: sessionStoredKey(next.generation),
    }, current, next, name, body.require_existing_session === true);
    if (!configured) return empty(409);
    return json({
      configured: true,
      generation: next.generation,
      key_version: next.keyVersion,
      mode: next.mode,
    });
  }

  async fetchTcp(request, url) {
    const scope = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
    if (!scope) return empty(409);
    const generation = Number(request.headers.get("x-crm-telegram-generation"));
    if (!matchesRuntimeGeneration(scope, generation)) return empty(409);
    const retired = await this.ctx.storage.get(revocationKey(generation));
    if (retired && this.revokingGeneration !== generation) return empty(409);
    const action = url.pathname.slice("/internal/tcp/".length);
    if (
      action !== "open" &&
      !/^(read|write|close)\/[0-9a-f-]{36}$/.test(action)
    ) return empty(404);

    if (action === "open") {
      const epoch = this.lifecycle.captureTunnelEpoch();
      if (epoch === null) return empty(409);
      if (request.method !== "POST") return empty(405);
      if (this.sockets.size >= 16) return empty(429);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 512) return empty(413);
      let body;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return empty(400);
      }
      const target = parseTunnelTarget(body);
      if (!target || !isAllowedTelegramDc(target.host, target.port)) return empty(403);
      let socket;
      try {
        socket = connect({ hostname: target.host, port: target.port });
        await socket.opened;
        const current = await this.ctx.storage.get(RUNTIME_SCOPE_KEY);
        const retired = await this.ctx.storage.get(revocationKey(generation));
        if (!matchesRuntimeGeneration(current, generation) ||
            !this.lifecycle.acceptsTunnelEpoch(epoch) ||
            (retired && this.revokingGeneration !== generation)) {
          await socket.close();
          return empty(409);
        }
        // Concurrent opens may have filled the capacity while connect awaited.
        if (this.sockets.size >= 16) {
          await socket.close();
          return empty(429);
        }
        const tunnelId = crypto.randomUUID();
        const state = {
          socket,
          reader: socket.readable.getReader(),
          writer: socket.writable.getWriter(),
          queue: [],
          queuedBytes: 0,
          waiter: null,
          closed: false,
        };
        this.sockets.set(tunnelId, state);
        this.ctx.waitUntil(this.pumpTunnel(tunnelId, state));
        return json({ tunnel_id: tunnelId });
      } catch {
        if (socket) {
          try {
            await socket.close();
          } catch {
            // The failed socket is already unusable.
          }
        }
        return empty(502);
      }
    }

    const match = action.match(/^(read|write|close)\/([0-9a-f-]{36})$/);
    if (!match || !isTunnelId(match[2])) return empty(404);
    const [, operation, tunnelId] = match;
    const state = this.sockets.get(tunnelId);
    if (!state) return empty(404);

    if (operation === "write") {
      if (request.method !== "POST") return empty(405);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > MAX_TUNNEL_WRITE_BYTES) return empty(413);
      // The body read may have yielded while the generation was retired.
      if (state.closed || this.sockets.get(tunnelId) !== state) return empty(410);
      try {
        if (bytes.byteLength > 0) await state.writer.write(bytes);
        return empty(204);
      } catch {
        await this.closeTunnel(tunnelId, state);
        return empty(410);
      }
    }

    if (operation === "read") {
      if (request.method !== "GET") return empty(405);
      if (state.queue.length === 0 && !state.closed) {
        if (state.waiter !== null) return empty(409);
        const result = await this.waitForTunnelData(state);
        if (result === "timeout") return empty(204);
      }
      if (this.sockets.get(tunnelId) !== state) return empty(410);
      if (state.queue.length > 0) {
        const chunk = state.queue.shift();
        state.queuedBytes -= chunk.byteLength;
        return new Response(chunk, {
          status: 200,
          headers: { "content-type": "application/octet-stream", ...noStore },
        });
      }
      return state.closed ? empty(410) : empty(204);
    }

    if (operation === "close") {
      if (request.method !== "POST") return empty(405);
      await this.closeTunnel(tunnelId, state);
      return empty(204);
    }
    return empty(404);
  }

  async pumpTunnel(tunnelId, state) {
    try {
      while (!state.closed) {
        const { value, done } = await state.reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = new Uint8Array(value);
        if (state.queuedBytes + chunk.byteLength > MAX_TUNNEL_QUEUE_BYTES) {
          await this.closeTunnel(tunnelId, state);
          break;
        }
        state.queue.push(chunk);
        state.queuedBytes += chunk.byteLength;
        this.notifyTunnelReader(state);
      }
    } catch {
      // A transport close is surfaced to the local SOCKS5 peer as EOF.
    } finally {
      state.closed = true;
      this.notifyTunnelReader(state);
    }
  }

  async waitForTunnelData(state) {
    let wake;
    const wait = new Promise((resolve) => {
      wake = resolve;
      state.waiter = resolve;
    });
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), TUNNEL_READ_WAIT_MS);
    });
    const result = await Promise.race([wait, timeout]);
    clearTimeout(timer);
    if (state.waiter === wake) state.waiter = null;
    return result;
  }

  notifyTunnelReader(state) {
    if (state.waiter !== null) {
      const wake = state.waiter;
      state.waiter = null;
      wake("ready");
    }
  }

  async closeTunnel(tunnelId, state) {
    this.sockets.delete(tunnelId);
    state.closed = true;
    this.notifyTunnelReader(state);
    await Promise.allSettled([
      state.writer.close(),
      state.reader.cancel(),
      state.socket.close(),
    ]);
  }
}

export async function runStagingProbeIfRequested(_controller, env) {
  if (!executionEnabled(env)) return;
  const trigger = await env.TELEGRAM_SESSIONS.get("staging/probe-trigger");
  if (trigger === null) return;
  await env.TELEGRAM_SESSIONS.delete("staging/probe-trigger");

  const name = await accountRuntimeName("crm-staging", "telegram-infrastructure-probe");
  const id = env.TELEGRAM_RUNTIME.idFromName(name);
  const stub = env.TELEGRAM_RUNTIME.get(id);
  const configured = await stub.fetch("https://telegram-runtime/v1/runtime/configure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ generation: 1, key_version: 1, mode: "smoke" }),
  });
  if (!configured.ok) throw new Error("telegram_staging_runtime_scope_failed");
  const health = await stub.fetch("https://telegram-runtime/health");
  if (!health.ok) throw new Error("telegram_staging_container_health_failed");
  const r2 = await stub.fetch("https://telegram-runtime/r2-probe", { method: "POST" });
  if (!r2.ok) throw new Error("telegram_staging_r2_probe_failed");
  const egress = await stub.fetch("https://telegram-runtime/telegram-egress-probe");
  if (!egress.ok) throw new Error("telegram_staging_allowlisted_egress_probe_failed");

  const result = {
    result: "INFRASTRUCTURE_PASS",
    container: await health.json(),
    r2: await r2.json(),
    telegram_egress: await egress.json(),
    telegram_authentication: "NOT_RUN",
    checked_at: new Date().toISOString(),
  };
  await env.TELEGRAM_SESSIONS.put(
    "staging/probe-results/latest.json",
    JSON.stringify(result),
    { httpMetadata: { contentType: "application/json", cacheControl: "no-store" } },
  );
}

export { accountRuntimeName };
