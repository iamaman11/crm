import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capturePublishedNetworkEvidence, reportBrowserFailure, withBrowserCleanup } from "../rust-party/test/browser-boundaries.mts";
import { captureBrowserRpcEvidence } from "../rust-party/test/rpc-browser-evidence.mts";

const sourceSha = "0123456789abcdef0123456789abcdef01234567";
const requestId = "561679ff-b6e2-4c5b-bdf4-428278f2e547";

for (const scenario of ["typed-browser", "published-smoke"]) {
  test(`${scenario} writes only safe failure evidence, including an actionable checkpoint`, t => {
    const directory = mkdtempSync(join(tmpdir(), "crm-browser-failure-"));
    const file = join(directory, "failure.json");
    t.after(() => {
      unlinkSync(file);
      rmdirSync(directory);
    });
    const marker = "private-crm-form-sentinel";
    const error = new Error(`Playwright matcher output ${marker}`, {cause: new Error(marker)});
    error.name = "AssertionError";
    const frame = scenario === "typed-browser"
      ? "C:\\crm\\apps\\typed-browser.mts:173:12"
      : "file:///crm/apps/published-smoke.mts:173:12";
    error.stack = `AssertionError: ${marker}\n    at expectPage (node_modules/playwright/test.js:12:3)\n    at scenario (${frame})`;
    error.matcherResult = { actual: marker };

    const capture = captureBrowserRpcEvidence();
    const record = (status, headers) => capture.recordResponse({
      url: () => `https://example.test/crm.test.v1.TestService/${marker}?secret=${marker}#${marker}`,
      status: () => status, headers: () => headers,
    });
    const verified = {"x-crm-runtime": "native-workers-rs", "x-crm-source-sha": sourceSha};
    record(403, {...verified, "x-request-id": requestId, "x-crm-error-code": "permission_denied"});
    record(500, {...verified, "x-request-id": marker, "x-crm-error-code": marker});
    record(503, {...verified, "x-request-id": marker, "x-crm-error-code": "constructor"});
    record(404, {...verified, "x-crm-source-sha": marker, "x-request-id": requestId});
    assert.equal(capture.requests[1].error_code, marker);

    const safe = reportBrowserFailure(error, {
      scenario, directory, sourceSha, phase: "viewer-denial",
      steps: ["signed-access", "account-create"], requests: capture.requests,
    });
    assert.equal(safe.name, "AssertionError");
    assert.equal(safe.message, `${scenario} failed during viewer-denial after checkpoint 2`);
    assert.ok(safe.stack.endsWith(`at ${scenario}.mts:173:12`));
    assert.doesNotMatch(safe.stack, /private-crm-form-sentinel|node_modules|matcherResult/);
    assert.equal(safe.cause, undefined);
    const serialized = readFileSync(file, "utf8");
    assert.doesNotMatch(serialized, /private-crm-form-sentinel|constructor/);
    assert.deepEqual(readdirSync(directory), ["failure.json"]);
    assert.deepEqual(JSON.parse(serialized), {
      result: "FAIL", source_sha: sourceSha, scenario, phase: "viewer-denial", error: "AssertionError",
      expected: "Deny the viewer write and leave D1 unchanged",
      checkpoint: 2, last_completed: "account-create", location: `${scenario}.mts:173:12`,
      recent_requests: [
        {status: 403, request_id: requestId, connect_code: "permission_denied"},
        {status: 500, request_id: null, connect_code: null},
        {status: 503, request_id: null, connect_code: null},
        {status: 404, request_id: null, connect_code: null},
      ],
    });
  });
}

test("native delegated failure exposes only the first allowlisted helper coordinate", t => {
  const directory = mkdtempSync(join(tmpdir(), "crm-native-helper-failure-"));
  const file = join(directory, "failure.json");
  t.after(() => { unlinkSync(file); rmdirSync(directory); });
  const marker = "private-helper-sentinel";
  for (const [scenario, expected] of [
    ["typed-browser", "browser-phone-channels.mts:37:9"],
    ["published-smoke", "published-smoke.mts:80:2"],
    ["live", "live.mts:81:3"],
  ]) {
    const error = new Error(marker);
    error.stack = [
      "Error: " + marker,
      "    at hidden (file:///private/" + marker + "/unknown-helper.mts:10:2)",
      "    at helper (C:\\private\\" + marker + "\\browser-phone-channels.mts:37:9)",
      "    at parent (file:///private/" + marker + "/typed-browser.mts:4900:8)",
      "    at published (file:///private/" + marker + "/published-smoke.mts:80:2)",
      "    at live (file:///private/" + marker + "/live.mts:81:3)",
    ].join("\n");
    const safe = reportBrowserFailure(error, {scenario, directory, sourceSha, phase:"scenario", steps:["prior"]});
    assert.equal(safe.message, scenario + " failed during scenario after checkpoint 1");
    assert.ok(safe.stack.endsWith("at " + expected));
    assert.doesNotMatch(safe.stack, /private|unknown-helper/);
    const raw = readFileSync(file, "utf8");
    assert.equal(JSON.parse(raw).location, expected);
    assert.doesNotMatch(raw, /private|unknown-helper/);
  }
  const unknown = new Error(marker);
  unknown.stack = "Error: " + marker + "\n    at unknown (file:///private/unknown-helper.mts:5:6)";
  const safe = reportBrowserFailure(unknown, {scenario:"typed-browser", directory, sourceSha, phase:"scenario"});
  assert.equal(JSON.parse(readFileSync(file,"utf8")).location, null);
  assert.doesNotMatch(safe.stack, /unknown-helper|private/);
});

test("browser cleanup preserves the first failure and still fails on a sole cleanup error", async t => {
  const log = t.mock.method(console, "error", () => {});
  const primary = new Error("private-primary");
  const cleanup = new Error("private-restore");
  const failCleanup = async () => {throw cleanup;};
  await assert.rejects(withBrowserCleanup(async () => {throw primary;}, failCleanup), error => error === primary);
  assert.deepEqual(log.mock.calls.map(call => call.arguments),
    [["Browser cleanup failed after an earlier failure"]]);
  await assert.rejects(withBrowserCleanup(async () => undefined, failCleanup), error => error === cleanup);
});

test("failure evidence I/O cannot replace or expose the browser error", t => {
  const log = t.mock.method(console, "error", () => {});
  const directory = mkdtempSync(join(tmpdir(), "crm-browser-failure-"));
  t.after(() => rmdirSync(directory));
  const error = new Error("private text");
  error.name = "private label";
  const safe = reportBrowserFailure(error, {
    scenario: "live", phase: "signed-readback", sourceSha, directory: join(directory, "missing"),
  });
  assert.equal(safe.name, "UnknownError");
  assert.equal(safe.message, "live failed during signed-readback after checkpoint 0");
  assert.doesNotMatch(safe.stack, /private/);
  assert.deepEqual(log.mock.calls.map(call => call.arguments),
    [["Browser failure evidence could not be saved"]]);
});

test("published failure correlates document, bundle, RPC and transport errors without raw private URLs", async t => {
  const directory = mkdtempSync(join(tmpdir(), "crm-published-network-"));
  const file = join(directory, "failure.json");
  t.after(() => { unlinkSync(file); rmdirSync(directory); });
  const marker = "private-crm-network-sentinel";
  const rpc = "/crm.parties.v3.PartyService/ListParties";
  let phase = "navigation";
  const network = capturePublishedNetworkEvidence("https://example.test", [rpc], () => phase);
  const request = (path, method, resource) => ({
    url: () => "https://example.test" + path + "?secret=" + marker + "#" + marker,
    method: () => method, resourceType: () => resource,
  });
  const response = (req, status, headers, complete = headers) => ({
    request: () => req, status: () => status, headers: () => headers,
    allHeaders: async () => complete,
  });
  network.recordResponse(response(request("/", "GET", "document"), 200, {}));
  network.recordResponse(response(request("/assets/" + marker + ".js", "GET", "script"), 404,
    {}, {"cf-ray":"a634f922fe7f63a5-DFW"}));
  phase = "party-reload";
  network.recordResponse(response(request(rpc, "POST", "fetch"), 404,
    {"x-crm-source-sha":sourceSha,"x-request-id":requestId,"cf-ray":marker}));
  network.recordFailure(request("/" + marker, "POST", "fetch"));
  for (let i=0;i<40;i++) network.recordResponse(response(request("/api/version","GET","fetch"),200,{}));
  await network.flush();
  reportBrowserFailure(new Error(marker), {
    scenario:"published-smoke",phase:"party-reload",sourceSha,directory,
    steps:["party-create"],network:network.snapshot(),
  });
  const raw=readFileSync(file,"utf8");
  assert.doesNotMatch(raw,new RegExp(marker));
  const evidence=JSON.parse(raw).network;
  assert.ok(evidence.length<=40);
  assert.ok(evidence.some(x=>x.path==="/assets/:bundle.js" && x.resource==="script" &&
    x.method==="GET" && x.status===404 && x.cf_ray==="a634f922fe7f63a5-DFW"));
  assert.ok(evidence.every((x,i)=>i===0 || x.sequence>evidence[i-1].sequence));
  assert.ok(evidence.some(x=>x.path===rpc && x.phase==="party-reload" && x.method==="POST" && x.observed_sha===sourceSha &&
    x.request_id===requestId && x.status===404 && x.cf_ray===null));
  assert.ok(evidence.some(x=>x.path===null && x.status===null && x.outcome==="request-failed"));
});
