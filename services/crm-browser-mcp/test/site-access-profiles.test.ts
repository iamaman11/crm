import test from "node:test";
import assert from "node:assert/strict";
import {
  siteAccessTargets, siteAccessTargetsForBrowserProfile,
  siteRequestDispositionForTargets,
} from "../src/site-access.ts";

const crmOrigin = "https://crm-dev.crm-5bd5e1e1.workers.dev";
const previewOrigin = "https://crm-preview.example.workers.dev";
const entries = [
  { origin: crmOrigin, clientId: "service-client-id", clientSecret: "service-client-secret" },
  { origin: previewOrigin, clientId: "preview-client-id", clientSecret: "preview-client-secret", requiredCredentials: true },
] as const;

test("named human and Incognito profiles never receive configured service credentials", () => {
  const targets = siteAccessTargetsForBrowserProfile(entries);
  assert.equal(targets.length, 2);
  for (const target of targets) {
    assert.equal(target.clientId, null);
    assert.equal(target.clientSecret, null);
    assert.equal(target.serviceCredentials, false);
    assert.equal(target.requiredCredentials, false);
    assert.equal(siteRequestDispositionForTargets(
      target.origin, target.origin, true, targets,
    ), "public");
  }
});

test("normal workspaces retain the existing optional service-identity behavior", () => {
  const targets = siteAccessTargets(entries);
  assert.equal(targets[0].serviceCredentials, true);
  assert.equal(targets[0].clientId, "service-client-id");
  assert.equal(siteRequestDispositionForTargets(
    crmOrigin, crmOrigin, true, targets,
  ), "site");
  assert.equal(targets[1].requiredCredentials, true);
});
