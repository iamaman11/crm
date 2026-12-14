import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { APIResponse, Request, Response } from "playwright";
import { parseFixtureConnectCode } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { string } from "../../scripts/json-boundary.mts";
import type { RpcEvidence } from "./rpc-browser-evidence.mts";

export type BrowserSql = (query: string, ...params: (string | number)[]) => Promise<ReadonlyArray<Record<string, unknown>>>;

const EXPECTED_RESULT = {
  "signed-readback": "The signed version endpoint reports the candidate SHA",
  "browser-setup": "Start Chromium with the expected test identity",
  "navigation": "Render the expected application route",
  "reload": "Reload the React shell and restore the route",
  "scenario": "Pass the browser and D1 assertions at the reported test line",
  "party-create": "Save one Party and verify its D1 evidence",
  "party-reload": "Read the saved Party after a reload",
  "account-create": "Save one Account and verify its D1 evidence",
  "viewer-denial": "Deny the viewer write and leave D1 unchanged",
  "tenant-isolation": "Show only the second test tenant's data",
  "anonymous-denial": "Stop the anonymous request at Cloudflare Access",
  "correlation": "Match browser requests with the expected source and D1 evidence",
  "cleanup": "Restore the test role and close the browser",
} as const;

export type BrowserFailurePhase = keyof typeof EXPECTED_RESULT;
type BrowserFailureContext = {
  scenario: "typed-browser" | "published-smoke" | "live";
  phase: BrowserFailurePhase;
  sourceSha: string;
  directory: string;
  steps?: ReadonlyArray<string>;
  requests?: ReadonlyArray<RpcEvidence>;
  network?: ReadonlyArray<PublishedNetworkEvidence>;
};

type PublishedNetworkEvidence = {
  sequence: number;
  phase: BrowserFailurePhase;
  method: "GET" | "POST" | "other";
  path: string | null;
  resource: "document" | "script" | "stylesheet" | "fetch" | "xhr" | "other";
  status: number | null;
  observed_sha: string | null;
  request_id: string | null;
  cf_ray: string | null;
  outcome: "response" | "request-failed";
};

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// A separate bounded failure-only view. Never log query, fragment, credentials,
// arbitrary URL paths, payloads, response bodies, or unvalidated header values.
// Generated RPC descriptors provide the only exact RPC path allowlist.
export function capturePublishedNetworkEvidence(
  base: string,
  rpcPaths: readonly string[],
  currentPhase: () => BrowserFailurePhase,
) {
  const origin = new URL(base).origin;
  const allowed = new Set(["/", "/api/version", "/api/session", ...rpcPaths]);
  const recent: PublishedNetworkEvidence[] = [];
  const failures: PublishedNetworkEvidence[] = [];
  const reads = new Set<Promise<void>>();
  let sequence = 0;
  const push = (request: Request, status: number | null, outcome: PublishedNetworkEvidence["outcome"]) => {
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    const raw = url.pathname;
    const path = allowed.has(raw) ? raw
      : /^\/assets\/[^/]+\.js$/.test(raw) ? "/assets/:bundle.js"
      : /^\/assets\/[^/]+\.css$/.test(raw) ? "/assets/:bundle.css"
      : null;
    const method = request.method();
    const resource = request.resourceType();
    const entry: PublishedNetworkEvidence = {
      sequence: ++sequence, phase: currentPhase(),
      method: method === "GET" || method === "POST" ? method : "other",
      path,
      resource: resource === "document" || resource === "script" || resource === "stylesheet" ||
        resource === "fetch" || resource === "xhr" ? resource : "other",
      status: status !== null && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      observed_sha: null, request_id: null, cf_ray: null, outcome,
    };
    recent.push(entry);
    if (recent.length > 32) recent.shift();
    if (entry.status === null || entry.status >= 400) {
      failures.push(entry);
      if (failures.length > 8) failures.shift();
    }
    return entry;
  };
  const recordResponse = (response: Response) => {
    const entry = push(response.request(), response.status(), "response");
    if (!entry) return;
    const capture = (headers: Record<string, string>) => {
      const sha = headers["x-crm-source-sha"];
      const id = headers["x-request-id"];
      const ray = headers["cf-ray"];
      if (sha && /^[a-f0-9]{40}$/i.test(sha)) entry.observed_sha = sha;
      if (id && UUID.test(id)) entry.request_id = id;
      if (ray && /^[a-f0-9]{16,32}(?:-[A-Z]{3})?$/i.test(ray)) entry.cf_ray = ray;
    };
    capture(response.headers());
    const read = response.allHeaders().then(capture).catch(() => {});
    reads.add(read);
    void read.then(() => reads.delete(read));
  };
  const recordFailure = (request: Request) => { push(request, null, "request-failed"); };
  const flush = async () => { while (reads.size) await Promise.all(reads); };
  // Preserve earlier errors even if later successful polling fills the ring.
  const snapshot = () => [...new Set([...failures, ...recent])].sort((a, b) => a.sequence - b.sequence);
  return {recordResponse, recordFailure, flush, snapshot};
}

const SAFE_ERROR_NAMES = new Set([
  "AssertionError", "Error", "RangeError", "TimeoutError", "TypeError", "UnknownError",
]);

// Failure output excludes raw response paths and payloads, browser content,
// history, and audit rows. Published smoke may supply its sanitized network view.
// The successful release proof is separate.
export function reportBrowserFailure(
  error: unknown,
  { scenario, phase, sourceSha, directory, steps = [], requests = [], network }: BrowserFailureContext,
): Error {
  const sourceFile = `${scenario}.mts`;
  const candidateName = error instanceof Error ? error.name : "UnknownError";
  const name = SAFE_ERROR_NAMES.has(candidateName) ? candidateName : "UnknownError";
  const stack = error instanceof Error ? error.stack ?? "" : "";
  // The delegated test may fail before its first checkpoint. Retain its
  // source coordinate, never the full stack or arbitrary path fragments.
  const allowedFiles = scenario === "typed-browser" ? [
    sourceFile, "browser-automation.mts", "browser-communication-preferences.mts",
    "browser-email.mts", "browser-external-calendar.mts", "browser-mobile.mts",
    "browser-phone-channels.mts", "browser-recovery.mts", "browser-web-chat.mts",
    "service-analytics.mts", "service-cases.mts", "service-depth.mts",
    "service-routing.mts", "service-sla.mts",
  ] : [sourceFile];
  const framePattern = /^\s+at .*[/\\]([a-z-]+\.mts):(\d{1,7}):(\d{1,7})\)?$/;
  const frame = stack.split("\n").slice(1)
    .map(line => framePattern.exec(line))
    .find((match): match is RegExpExecArray => match !== null && allowedFiles.includes(match[1] ?? ""));
  const location = frame ? `${frame[1]}:${frame[2]}:${frame[3]}` : null;
  const message = `${scenario} failed during ${phase} after checkpoint ${steps.length}`;
  const safe = new Error(message);
  safe.name = name;
  safe.stack = `${name}: ${message}${location ? `\n    at ${location}` : ""}`;

  const recentRequests = requests.slice(-8).map(request => {
    // An unverified response can still show that a request failed, but its
    // correlation headers cannot establish which Worker handled it.
    const correlated = request.source_sha === sourceSha && request.runtime === "native-workers-rs";
    return {
      status: Number.isInteger(request.status) && request.status >= 100 && request.status <= 599
        ? request.status : null,
      request_id: correlated && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(request.request_id ?? "")
        ? request.request_id : null,
      connect_code: correlated && typeof parseFixtureConnectCode(request.error_code ?? "") === "number"
        ? request.error_code : null,
    };
  });
  try {
    writeFileSync(resolve(directory, "failure.json"), JSON.stringify({
      result: "FAIL",
      source_sha: /^[a-f0-9]{40}$/.test(sourceSha) ? sourceSha : null,
      scenario, phase, error: name,
      expected: EXPECTED_RESULT[phase],
      checkpoint: steps.length,
      last_completed: steps.at(-1) ?? null,
      location,
      recent_requests: recentRequests,
      ...(network ? { network } : {}),
    }, null, 2) + "\n");
  } catch {
    console.error("Browser failure evidence could not be saved");
  }
  return safe;
}

export async function withBrowserCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let completed = false;
  try {
    const result = await run();
    completed = true;
    return result;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (completed) throw error;
      console.error("Browser cleanup failed after an earlier failure");
    }
  }
}

// The query is selected by the test, while D1 results are an external boundary.
export function browserFirstId(sql: BrowserSql, tenant: string) {
  return async (table: string, column: string, value: string): Promise<string> => {
    const rows = await sql("SELECT id FROM " + table + " WHERE tenant=? AND json_extract(state,?)=?",
      tenant, "$." + column, value);
    assert.equal(rows.length, 1);
    return string(rows[0]?.id);
  };
}

// Query strings may contain privacy probes; only compare the RPC pathname.
export function matchesRpcPath(response: APIResponse | Response, path: string): boolean {
  return new URL(response.url()).pathname===path;
}
