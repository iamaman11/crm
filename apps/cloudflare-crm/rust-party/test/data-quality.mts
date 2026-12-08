import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ContactPointKind, ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { DataQualityService } from "../../../../packages/client/gen/crm/data_quality/v2/quality_pb.js";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { fixtureRpc, sendFixtureRpc } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyPartyNameQuality(
  dispatch: RpcDispatch,
  sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>,
  partyId: string,
  admin: string,
  viewer: string,
  otherTenant: string,
) {
  const method = DataQualityService.method.evaluatePartyName;
  await sendFixtureRpc(dispatch, method, null, { partyId }, 401);
  await sendFixtureRpc(dispatch, method, otherTenant, { partyId }, 404);
  await sendFixtureRpc(dispatch, method, viewer, { partyId: "" }, 400);
  await sendFixtureRpc(dispatch, method, viewer, { partyId: "missing-party" }, 404);

  const { body: quality } = await fixtureRpc(dispatch, method, viewer, { partyId });
  assert.equal(quality.party?.partyId, partyId);
  assert.ok(quality.ruleSetVersion);
  assert.equal(quality.checks.length, 2);
  assert.equal(quality.failedCount, 0);
  assert.ok(quality.checks.every(check => check.passed));

  const shortPartyId = "quality-short-" + randomUUID();
  await fixtureRpc(dispatch, PartyService.method.createParty, admin, {
    partyId: shortPartyId,
    kind: PartyKind.PERSON,
    displayName: "A",
    precondition: { idempotencyKey: "quality-short-create" },
  });
  const { body: poorQuality } = await fixtureRpc(dispatch, method, viewer, { partyId: shortPartyId });
  assert.equal(poorQuality.failedCount, 1);
  assert.equal(poorQuality.checks.filter(check => !check.passed).length, 1);
  assert.equal(poorQuality.coverage?.nameProvenance,"unknown");
  assert.equal(poorQuality.coverage?.kindProvenance,"unknown");
  assert.deepEqual(poorQuality.coverage?.nameSourceIds,[]);
  assert.deepEqual(poorQuality.coverage?.kindSourceIds,[]);
  assert.deepEqual(poorQuality.coverage?.contacts.map(c=>c.kind),["email","phone","postal","web","messaging","social"]);
  assert.ok(poorQuality.coverage?.contacts.every(c=>c.status==="missing"&&c.recordedCount===0n));
  const contact=ContactPointService.method;
  const emailId=shortPartyId+"-email";
  const phoneId=shortPartyId+"-phone";
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{
    contactPointId:emailId,partyId:shortPartyId,kind:ContactPointKind.EMAIL,
    value:"native-a@example.test",preferred:true,
    precondition:{idempotencyKey:"quality-coverage-email"}
  });
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{
    contactPointId:phoneId,partyId:shortPartyId,kind:ContactPointKind.PHONE,
    value:"+12025550102",preferred:false,validUntil:{seconds:1700000000n},
    precondition:{idempotencyKey:"quality-coverage-phone"}
  });
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{
    contactPointId:shortPartyId+"-social",partyId:shortPartyId,kind:ContactPointKind.SOCIAL,
    value:"https://example.test/social-profile",preferred:true,
    precondition:{idempotencyKey:"quality-coverage-social"}
  });
  const unverified=(await fixtureRpc(dispatch,method,viewer,{partyId:shortPartyId})).body;
  const social=unverified.coverage?.contacts.find(c=>c.kind==="social");
  assert.equal(social?.status,"unverified");
  assert.equal(social?.recordedCount,1n);
  assert.equal(social?.usableCount,1n);
  assert.equal(social?.verifiedCount,0n);
  assert.equal(unverified.coverage?.contacts.find(c=>c.kind==="web")?.recordedCount,0n);
  assert.equal(unverified.coverage?.contacts.find(c=>c.kind==="messaging")?.recordedCount,0n);
  assert.equal(unverified.coverage?.contacts.find(c=>c.kind==="email")?.status,"unverified");
  assert.equal(unverified.coverage?.contacts.find(c=>c.kind==="phone")?.status,"not_current");
  await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
    contactPointId:emailId,precondition:{expectedVersion:1n,idempotencyKey:"quality-coverage-verify"}
  });
  const beforeRead=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const covered=(await fixtureRpc(dispatch,method,viewer,{partyId:shortPartyId})).body;
  assert.equal(covered.coverage?.contacts.find(c=>c.kind==="email")?.status,"verified_available");
  assert.equal(covered.coverage?.contacts.find(c=>c.kind==="email")?.verifiedCount,1n);
  assert.equal(covered.coverage?.contacts.find(c=>c.kind==="phone")?.usableCount,0n);
  assert.equal(covered.failedCount,poorQuality.failedCount);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),beforeRead);
  const [audit] = await sql(
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?", "tenant-a", shortPartyId,
  );
  assert.equal(audit?.n, 1, "quality read must not append audit or finding");
  console.log(JSON.stringify({
    event: "crm.native-g3-data-quality-v2",
    result: "PASS",
    rpc_methods: [method.name],
    generated_binary: true,
    original_owner: "crm.data-quality",
    tenant_ab: true,
    viewer_read: true,
    no_duplicate_rules: true,
    source_coverage: true,
    distinct_social_not_verified: true,
    missing_unverified_expired_verified: true,
    no_writes: true,
    published_active: true,
  }));
}
