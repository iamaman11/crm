// Independent original Automation owner and approval lifecycle. The signed
// prerequisite records are created through their existing owners in fresh D1.
import assert from "node:assert/strict";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {createFixtureDeal,dealCreationInput} from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import {verifyAutomation} from "./automation.mts";
import {verifyAutomationApprovals} from "./automation-approvals.mts";
import {verifyPopulatedAutomationRebuild} from "./automation-upgrade.mts";
import {registerIndependentNativeTests} from "./native-harness.mts";

registerIndependentNativeTests("automation",async ({worker,testHarness,reloadAutomationWorker,probeUnconfiguredTelegramRuntime,sql,statement,batch,rpcFetch,admin,viewer,tenantB,knownService,jwt,serviceJwt})=>{
 const partyId="automation-seed-party",accountId="automation-seed-account",contactId="automation-seed-contact",existingDealId="automation-seed-deal";
 const precondition=(name:string)=>({idempotencyKey:"native-automation-seed-"+name});
 assert.equal((await fixtureRpc(rpcFetch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:"Automation source organization",precondition:precondition("party")})).status,200);
 assert.equal((await fixtureRpc(rpcFetch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:"Automation source account",precondition:precondition("account")})).status,200);
 assert.equal((await fixtureRpc(rpcFetch,ContactPointService.method.createContactPoint,admin,{contactPointId:contactId,partyId,kind:1,value:"automation-source@example.test",preferred:true,precondition:precondition("contact")})).status,200);
 assert.equal((await fixtureRpc(rpcFetch,DealService.method.createPipeline,admin,{pipelineId:"pipeline.enterprise",name:"Enterprise",stages:[{stageId:"lead",name:"Lead",probabilityBasisPoints:1000},{stageId:"qualified",name:"Qualified",probabilityBasisPoints:4500},{stageId:"won",name:"Historical terminal",probabilityBasisPoints:10000}],precondition:precondition("pipeline")})).status,200);
 // The old Deal event is produced before any new rule is published, so the
 // original no-backfill assertion retains its actual persisted source.
 await createFixtureDeal(rpcFetch,admin,{...dealCreationInput(existingDealId,accountId,contactId),precondition:precondition("deal")});
 // The pause/recovery scenarios exercise updates to a published workspace,
 // not creation at version zero. Establish that prerequisite via the owner
 // on this fresh D1, without importing unrelated Admin Studio fixtures.
 const workspace=(await fixtureRpc(rpcFetch,MemberService.method.getWorkspaceSettings,admin,{})).body.settings;
 assert.ok(workspace?.values);
 assert.equal(workspace.version,0n);
 assert.equal(workspace.values.automationPaused,false);
 const candidate={...workspace.values,workspaceName:"Automation acceptance"};
 const preview=(await fixtureRpc(rpcFetch,MemberService.method.previewWorkspaceSettings,admin,{baseVersion:0n,values:candidate})).body;
 assert.match(preview.candidateContentDigest,/^[a-f0-9]{64}$/);
 const published=await fixtureRpc(rpcFetch,MemberService.method.publishWorkspaceSettings,admin,{
   values:candidate,expectedContentDigest:preview.candidateContentDigest,precondition:precondition("workspace")
 });
 assert.equal(published.body.settings?.version,1n);
 assert.equal(published.body.receipt?.resourceVersion,1n);
 assert.equal(published.body.settings?.contentDigest,preview.candidateContentDigest);
 assert.equal(published.body.settings?.values?.automationPaused,false);
 const read=(await fixtureRpc(rpcFetch,MemberService.method.getWorkspaceSettings,viewer,{})).body.settings;
 assert.deepEqual(read,published.body.settings);
 assert.deepEqual(await sql("SELECT version,automation_paused FROM crm_access_workspace_versions WHERE tenant=? ORDER BY version","tenant-a"),[{version:1,automation_paused:0}]);
 assert.equal((await fixtureRpc(rpcFetch,MemberService.method.getWorkspaceSettings,tenantB,{})).body.settings?.version,0n);
 console.log(JSON.stringify({event:"crm.native-automation.workspace-prerequisite",result:"PASS",published_version:1,signed_owner:true,tenant_isolation:true}));
 const runScheduled=(input:Parameters<typeof worker.scheduled>[0])=>
   testHarness.getWorker("crm-rust-party-ci-local").scheduled(input);
 const fixture={dispatch:rpcFetch,sql,accountId,contactId,existingDealId,admin,viewer,tenantB,knownService,jwt,serviceJwt,runScheduled,reloadAutomationWorker,probeUnconfiguredTelegramRuntime};
 await verifyAutomation(fixture);
 await verifyAutomationApprovals(fixture);
 await verifyPopulatedAutomationRebuild({sql,statement,batch},["create_task"]);
});
