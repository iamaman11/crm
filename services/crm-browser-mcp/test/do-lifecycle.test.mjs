import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";

// Run the exact production CrmBrowserSession class compiled by the existing
// Wrangler dry run. Physically restart workerd against one persisted SQLite
// Durable Object storage, without test-only production API or Browser Run.
test("CrmBrowserSession preserves its provider identity across workerd restart", {
  timeout: 45_000,
}, async () => {
  const buildDir = process.env.MCP_TEST_BUNDLE_DIR;
  assert.ok(buildDir, "MCP_TEST_BUNDLE_DIR is required");
  const scripts = readdirSync(buildDir).filter(file => /\.(?:m?js)$/.test(file));
  assert.equal(scripts.length, 1,
    "expected exactly one Wrangler-built Worker entrypoint: " + scripts.join(", "));
  // Import the production compiled CrmBrowserSession; add only local RPC
  // helpers for seeding/inspecting its state, never changing its real restore.
  const fixturePath = join(buildDir, "__lifecycle_fixture.js");
  writeFileSync(fixturePath, [
    'import { CrmBrowserSession } from "./' + scripts[0] + '";',
    'export class LifecycleTestSession extends CrmBrowserSession {',
    '  async seedSynthetic(id) {',
    '    await this.ctx.storage.put("browser_session_id", id);',
    '    await this.ctx.storage.put("browser_recording", true);',
    '    await this.ctx.storage.put("browser_page_identity", {targetId:"target-before-restart",browserContextId:"incognito-before-restart"});',
    '    await this.ctx.storage.put("browser_profile", "pollock");',
    '    await this.ctx.storage.put("browser_profile_record", {version:1,status:"ready",expectedEmail:"pollocklowrance801@gmail.com",verifiedEmail:"pollocklowrance801@gmail.com",role:"viewer",verifiedAt:123});',
    '    await this.ctx.storage.put("browser_profile_storage_state", {cookies:[{name:"CF_Authorization",value:"synthetic-secret",domain:"crm-dev.crm-5bd5e1e1.workers.dev"}],origins:[{origin:"https://crm-dev.crm-5bd5e1e1.workers.dev",localStorage:[]}]});',
    '    this.syntheticMemoryMarker = "alive-before-restart";',
    '  }',
    '  async storedId() { return await this.ctx.storage.get("browser_session_id"); }',
    '  async recorded() { return await this.ctx.storage.get("browser_recording"); }',
    '  async pageIdentity() { return JSON.stringify(await this.ctx.storage.get("browser_page_identity")); }',
    '  async profileName() { return await this.ctx.storage.get("browser_profile"); }',
    '  async profileRecord() { return JSON.stringify(await this.ctx.storage.get("browser_profile_record")); }',
    '  async profileStorage() { return JSON.stringify(await this.ctx.storage.get("browser_profile_storage_state")); }',
    '  async memoryMarker() { return this.syntheticMemoryMarker ?? null; }',
    '  async seedExpiredHandoff() {',
    '    const deps = this.lifecycleDependencies();',
    '    const id = await this.ctx.storage.get("browser_session_id");',
    '    await this.ctx.storage.put("browser_handoff", {sessionId:id,handoffId:"synthetic-handoff",status:"waiting_human",startedAt:1,deadline:600000});',
    '    await this.ctx.storage.put("visual_baseline", {synthetic:true});',
    '    this.detachCount = 0;',
    '    this.handoff.cdp = {detach: async () => {this.detachCount++; throw new Error("Target already closed");}};',
    '    this.inspection.consoleLog = [{text:"old browser"}];',
    '    this.lifecycleDependencies = () => ({...deps,binding:{getSession:async () => {throw new Error("Session not found (status=404)");}}});',
    '  }',
    '  async expiredCleanupReceipt() {',
    '    return JSON.stringify({detaches:this.detachCount,cdpCleared:this.handoff.cdp===null,sessionCleared:!(await this.ctx.storage.get("browser_session_id")),handoffCleared:!(await this.ctx.storage.get("browser_handoff")),baselineCleared:!(await this.ctx.storage.get("visual_baseline")),consoleCleared:this.inspection.consoleLog.length===0});',
    '  }',
    '  async seedConnectedPageFixture(mode) {',
    '    const pages = [];',
    '    const context = {pages:() => pages,newCDPSession:async page => ({send:async () => ({targetInfo:{type:"page",targetId:page.syntheticTargetId,browserContextId:""}}),detach:async () => {}})};',
    '    const targetId = mode === "exact" ? "expected-target" : "different-target";',
    '    const page = {syntheticTargetId:targetId,isClosed:() => false,url:() => "https://example.org/",on:() => {},context:() => context};',
    '    pages.push(page);',
    '    this.lifecycle.browser = {isConnected:() => true,contexts:() => [context]};',
    '    this.lifecycle.context = context;',
    '    this.lifecycle.page = page;',
    '    this.lifecycle.browserSessionId = "synthetic-connected-session";',
    '    this.lifecycle.recoveredPageMissing = false;',
    '    this.lifecycle.tabIds.clear();',
    '    await this.ctx.storage.put("browser_session_id", "synthetic-connected-session");',
    '    await this.ctx.storage.put("browser_page_identity", {targetId:"expected-target",browserContextId:"default"});',
    '  }',
    '  async connectedPageRestoreReceipt() {',
    '    let error = null;',
    '    try { await this.restore(); } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }',
    '    return JSON.stringify({error,pageUrl:this.lifecycle.page?.url() ?? null,recoveredPageMissing:this.lifecycle.recoveredPageMissing});',
    '  }',
    '}',
    'export default { fetch() { return new Response("fixture-only", {status: 404}); } };',
  ].join("\n") + "\n");
  const storageDir = mkdtempSync(join(tmpdir(), "crm-browser-mcp-do-"));
  const workspaceName = "owner:synthetic@example.invalid:workspace:df03890b-62b8-4d1c-a5c9-a8ff2b381035";
  const sessionId = "synthetic-provider-session-do-not-connect";
  const internal = "https://crm-browser-internal.invalid/internal";
  let mf;

  // Miniflare 5 accepts Cloudflare worker config and an explicit module
  // manifest. The compiled production bundle is loaded unchanged, together
  // with a local-only test subclass that exposes seeding/inspection RPCs.
  const start = () => new Miniflare({
    resourcePersistencePath: storageDir,
    workers: [{
      config: {
        name: "crm-browser-mcp-lifecycle-local",
        compatibilityDate: "2026-11-13",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "__lifecycle_fixture.js",
          modulesRoot: buildDir,
          modules: {
            "__lifecycle_fixture.js": {
              type: "esm", contents: readFileSync(fixturePath, "utf8"),
            },
            [scripts[0]]: {
              type: "esm", contents: readFileSync(join(buildDir, scripts[0]), "utf8"),
            },
          },
        },
        exports: {
          LifecycleTestSession: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          SESSIONS: {
            type: "durable-object",
            worker: "crm-browser-mcp-lifecycle-local",
            exportName: "LifecycleTestSession",
          },
        },
      },
    }],
  });

  const command = async (stub, cmd) => {
    const response = await stub.fetch(internal, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cmd),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  try {
    mf = start();
    const ns = await mf.getDurableObjectNamespace("SESSIONS");
    const originalId = ns.idFromName(workspaceName);
    const originalIdString = originalId.toString();
    const stub = ns.get(originalId);
    const probe = await command(stub, { op: "runtime" });
    assert.equal(probe.ok, true);
    assert.match(probe.data.epoch, /^browser-mcp-\d{8}-fence-\d+$/);

    await stub.seedSynthetic(sessionId);
    assert.equal(await stub.storedId(), sessionId);
    assert.equal(await stub.recorded(), true);
    assert.deepEqual(JSON.parse(await stub.pageIdentity()), {targetId:"target-before-restart",browserContextId:"incognito-before-restart"});
    assert.equal(await stub.memoryMarker(), "alive-before-restart");
    assert.equal(await stub.profileName(), "pollock");
    assert.match(await stub.profileRecord(), /"role":"viewer"/);
    assert.match(await stub.profileStorage(), /CF_Authorization/);

    // Disposing the host discards DO and Playwright in-memory handles.
    // A separate workerd host must reconstruct the object from its storage.
    await mf.dispose();
    mf = undefined;

    mf = start();
    const recreatedNs = await mf.getDurableObjectNamespace("SESSIONS");
    const recreatedId = recreatedNs.idFromName(workspaceName);
    assert.equal(recreatedId.toString(), originalIdString);
    const recreated = recreatedNs.get(recreatedId);
    const reprobe = await command(recreated, { op: "runtime" });
    assert.equal(reprobe.ok, true);
    assert.equal(reprobe.data.epoch, probe.data.epoch);

    assert.equal(await recreated.storedId(), sessionId);
    assert.equal(await recreated.recorded(), true);
    assert.deepEqual(JSON.parse(await recreated.pageIdentity()), {targetId:"target-before-restart",browserContextId:"incognito-before-restart"});
    assert.equal(await recreated.memoryMarker(), null,
      "a new DO process must not preserve its previous in-memory marker");
    assert.equal(await recreated.profileName(), "pollock");
    assert.match(await recreated.profileRecord(), /"verifiedEmail":"pollocklowrance801@gmail.com"/);
    assert.match(await recreated.profileStorage(), /CF_Authorization/);

    // This isolated test intentionally has no Browser Run binding. Restoring
    // an inaccessible provider must fail closed WITHOUT discarding its saved
    // session ID, allowing a later real provider reconnect to retry safely.
    const result = await command(recreated, {
      op: "status", expectedRuntimeEpoch: reprobe.data.epoch,
    });
    assert.equal(result.ok, false, "missing Browser Run cannot be reported open");
    assert.equal(await recreated.storedId(), sessionId);
    assert.equal(await recreated.recorded(), true);
    assert.deepEqual(JSON.parse(await recreated.pageIdentity()), {targetId:"target-before-restart",browserContextId:"incognito-before-restart"},
      "provider outage must not erase the original incognito target identity");

    // Same physical DO, simulated authoritative provider 404. Run the real
    // production status/restore path with an orphaned handoff CDP handle.
    const savedProfile = await recreated.profileStorage();
    await recreated.seedExpiredHandoff();
    const expired = await command(recreated, {
      op: "status", expectedRuntimeEpoch: reprobe.data.epoch,
    });
    assert.equal(expired.ok, true);
    assert.equal(expired.data.state, "closed");
    assert.equal(expired.data.humanHandoff, null, "status must not report a deleted handoff");
    assert.deepEqual(JSON.parse(await recreated.expiredCleanupReceipt()), {
      detaches: 1, cdpCleared: true, sessionCleared: true, handoffCleared: true,
      baselineCleared: true, consoleCleared: true,
    });
    assert.equal(await recreated.profileStorage(), savedProfile,
      "provider expiry must preserve the saved human profile");

    // A provider can remain connected after the selected page target closes.
    // The same-URL replacement must not be mistaken for the original target.
    await recreated.seedConnectedPageFixture("exact");
    assert.deepEqual(JSON.parse(await recreated.connectedPageRestoreReceipt()), {
      error:null, pageUrl:"https://example.org/", recoveredPageMissing:false,
    }, "a connected provider must reattach the exact original target");

    await recreated.seedConnectedPageFixture("different");
    assert.deepEqual(JSON.parse(await recreated.connectedPageRestoreReceipt()), {
      error:"BROWSER_SESSION_PAGE_NOT_RESTORED", pageUrl:null, recoveredPageMissing:true,
    }, "a different target with the same URL is not the original workspace page");
  } finally {
    if (mf) await mf.dispose();
    rmSync(storageDir, { recursive: true, force: true });
    rmSync(fixturePath, { force: true });
  }
});
