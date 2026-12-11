import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DealService, SalesOverlayRole } from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import { MemberRole, MemberService } from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import { AccountService, AccountPartyRole } from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { OpportunityTeamRole, SalesRoutingSource, DealBuyerRole } from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {PartyRelationshipService,RelationshipStatus} from "../../../../packages/client/gen/crm/party_relationships/v2/relationship_pb.js";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import { decodeFixtureDetail, dispatchFixtureRpc, fixtureRpc, fixtureRpcError } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import { record, records } from "../../scripts/json-boundary.mts";
import { formatRpcFailure } from "../../scripts/rpc-error-response.mts";

type CoverageFixture = {
 dispatch: RpcDispatch;
 sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
 accountId: string;
 admin: string;
 viewer: string;
 tenantB: string;
};
export async function verifySalesCoverage({dispatch,sql,accountId,admin,viewer,tenantB}: CoverageFixture) {
 const sales=DealService.method, member=MemberService.method;
   // SK-07.D1: signed generated RPCs against the original Sales owners.
   const suffix=randomUUID(),root="territory-root-"+suffix,child="territory-child-"+suffix;
   const email="coverage-"+suffix+"@example.test";
   const human={owner:{case:"assigneeIdentity",value:email}} as const;
   const primary={owner:{case:"assigneeIdentity",value:"native-a@example.test"}} as const;
   const pre=(label: string,version?: bigint)=>({idempotencyKey:"coverage-"+label+"-"+suffix,...(version===undefined?{}:{expectedVersion:version})});
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{email,role:MemberRole.VIEWER,precondition:pre("member")})).status,200);
   const configuration={name:"Coverage root "+suffix,defaultOwner:primary};
   const rootCreate={territoryId:root,configuration,precondition:pre("root")};
   const created=await fixtureRpc(dispatch,sales.createTerritory,admin,rootCreate);
   assert.equal(created.status,200,formatRpcFailure(created));
   assert.equal(created.body.territory?.version,1n);
   assert.equal((await fixtureRpc(dispatch,sales.createTerritory,admin,rootCreate)).body.receipt?.replayed,true);
   const childConfig={name:"Coverage child "+suffix,parentId:root,defaultOwner:primary};
   assert.equal((await fixtureRpc(dispatch,sales.createTerritory,admin,{territoryId:child,configuration:childConfig,precondition:pre("child")})).status,200);
   const read=await fixtureRpc(dispatch,sales.getTerritory,viewer,{territoryId:root,receiptIdempotencyKey:rootCreate.precondition.idempotencyKey});
   assert.equal(read.status,200);
   assert.deepEqual(read.body.territory,created.body.territory);
   assert.equal(read.body.confirmedMutation?.resourceVersion,1n);
   assert.equal((await fixtureRpcError(dispatch,sales.getTerritory,tenantB,{territoryId:root})).status,404);
   assert.equal((await fixtureRpc(dispatch,sales.listTerritories,tenantB,{})).body.territories.length,0);
   assert.equal((await fixtureRpc(dispatch,sales.listTerritories,viewer,{page:{pageSize:1}})).body.territories.length,1);
   assert.equal((await fixtureRpcError(dispatch,sales.updateTerritory,admin,{territoryId:root,
     configuration:{...configuration,parentId:child},precondition:pre("cycle",1n)})).status,409);
   assert.equal((await fixtureRpcError(dispatch,sales.updateTerritory,admin,{territoryId:root,
     configuration:{...configuration,archived:true},precondition:pre("blocked-parent",1n)})).status,409);
   const assignmentConfig={territoryId:child,primaryOwner:human,overlays:[{role:SalesOverlayRole.SPECIALIST,owner:primary}]};
   const assignmentInput={accountId,configuration:assignmentConfig,precondition:pre("assignment")};
   assert.equal((await fixtureRpc(dispatch,sales.getSalesAccountAssignment,viewer,{accountId})).body.assignment,undefined);
   const assignment=await fixtureRpc(dispatch,sales.createSalesAccountAssignment,admin,assignmentInput);
   assert.equal(assignment.status,200,formatRpcFailure(assignment));
   assert.equal(assignment.body.assignment?.version,1n);
   assert.equal((await fixtureRpc(dispatch,sales.createSalesAccountAssignment,admin,assignmentInput)).body.receipt?.replayed,true);
   const aRead=await fixtureRpc(dispatch,sales.getSalesAccountAssignment,viewer,{accountId,receiptIdempotencyKey:assignmentInput.precondition.idempotencyKey});
   assert.deepEqual(aRead.body.assignment,assignment.body.assignment);
   assert.equal(aRead.body.confirmedMutation?.resourceVersion,1n);
   assert.equal((await fixtureRpcError(dispatch,sales.getSalesAccountAssignment,tenantB,{accountId})).status,404);
   assert.equal((await fixtureRpc(dispatch,sales.listSalesAccountAssignments,tenantB,{})).body.assignments.length,0);
   const filtered=await fixtureRpc(dispatch,sales.listSalesAccountAssignments,viewer,{territoryId:child,primaryOwnerFilter:human});
   assert.deepEqual(filtered.body.assignments.map(a=>a.accountId),[accountId]);
   assert.equal((await fixtureRpcError(dispatch,sales.updateTerritory,admin,{territoryId:child,
     configuration:{...childConfig,archived:true},precondition:pre("blocked-child",1n)})).status,409);
   assert.equal((await fixtureRpcError(dispatch,member.updateMember,admin,{email,active:false,precondition:pre("blocked-member",1n)})).status,409);
   assert.equal((await fixtureRpcError(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,
     configuration:{...assignmentConfig,overlays:[{role:SalesOverlayRole.SPECIALIST,owner:human}]},precondition:pre("duplicate",1n)})).status,400);
   const before=await sql("SELECT state,version FROM crm_sales_account_assignment_records WHERE tenant=? AND id=?","tenant-a",accountId);
   const count=(await sql("SELECT COUNT(*) n FROM crm_sales_account_assignment_receipts WHERE tenant=?","tenant-a"))[0]?.n;
   await sql("CREATE TRIGGER fixture_fail_coverage_audit BEFORE INSERT ON crm_audit WHEN NEW.action='sales.account_assignment.update' BEGIN SELECT RAISE(ABORT,'fixture coverage audit rollback'); END;");
   try{
     const fail=await fixtureRpcError(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,configuration:{...assignmentConfig,archived:true},precondition:pre("fault",1n)});
     assert.equal(fail.status,503);
     assert.equal(fail.body.code,"unavailable");
     const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(fail.body).details));
     assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
     assert.equal(detail.domainCode,"SALES_COVERAGE_WRITE_UNCONFIRMED");
     assert.equal(detail.requestId,fail.headers.get("x-request-id"));
     assert.deepEqual(await sql("SELECT state,version FROM crm_sales_account_assignment_records WHERE tenant=? AND id=?","tenant-a",accountId),before);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_account_assignment_receipts WHERE tenant=?","tenant-a"))[0]?.n,count);
   }finally{await sql("DROP TRIGGER fixture_fail_coverage_audit");}
  const auditCount=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action LIKE 'sales.account_assignment.%'",
    "tenant-a",accountId))[0]?.n;
  assert.equal(auditCount,1,"the existing assignment audit must be present before the adapter-failure probe");
  await sql("ALTER TABLE crm_sales_account_assignment_receipts RENAME TO fixture_unavailable_assignment_receipts");
  try{
    const unavailable=await fixtureRpcError(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,
      configuration:{...assignmentConfig,archived:true},precondition:pre("unavailable",1n)});
    assert.equal(unavailable.status,503);
    assert.equal(unavailable.body.code,"unavailable");
    const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(unavailable.body).details));
    assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
    assert.equal(detail.domainCode,"SALES_COVERAGE_WRITE_FAILED");
    assert.equal(detail.requestId,unavailable.headers.get("x-request-id"));
    assert.deepEqual(await sql("SELECT state,version FROM crm_sales_account_assignment_records WHERE tenant=? AND id=?","tenant-a",accountId),before);
    assert.equal((await sql("SELECT COUNT(*) n FROM fixture_unavailable_assignment_receipts WHERE tenant=?","tenant-a"))[0]?.n,count);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action LIKE 'sales.account_assignment.%'",
      "tenant-a",accountId))[0]?.n,auditCount);
  }finally{await sql("ALTER TABLE fixture_unavailable_assignment_receipts RENAME TO crm_sales_account_assignment_receipts");}
   const archived=await fixtureRpc(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,
     configuration:{...assignmentConfig,archived:true},precondition:pre("archive-assignment",1n)});
   assert.equal(archived.status,200,formatRpcFailure(archived));
   assert.equal(archived.body.assignment?.version,2n);
   assert.equal((await fixtureRpcError(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,
     configuration:assignmentConfig,precondition:pre("stale",1n)})).status,409);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{email,active:false,precondition:pre("deactivate",1n)})).status,200);
   assert.equal((await fixtureRpcError(dispatch,sales.updateSalesAccountAssignment,admin,{accountId,
     configuration:assignmentConfig,precondition:pre("inactive-owner",2n)})).status,409);
   assert.equal((await fixtureRpc(dispatch,sales.updateTerritory,admin,{territoryId:child,
     configuration:{...childConfig,archived:true},precondition:pre("archive-child",1n)})).status,200);
   assert.equal((await fixtureRpc(dispatch,sales.updateTerritory,admin,{territoryId:root,
     configuration:{...configuration,archived:true},precondition:pre("archive-root",1n)})).status,200);
   assert.equal((await fixtureRpc(dispatch,sales.listTerritories,viewer,{})).body.territories.length,0);
   const archivedTerritories=(await fixtureRpc(dispatch,sales.listTerritories,viewer,{includeArchived:true})).body.territories;
   assert.deepEqual(archivedTerritories.filter(t=>[root,child].includes(t.territoryId)).map(t=>t.configuration?.archived),[true,true]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id IN (?,?) AND action LIKE 'sales.territory.%'","tenant-a",root,child))[0]?.n,4);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action LIKE 'sales.account_assignment.%'","tenant-a",accountId))[0]?.n,2);
   const raceTeam="coverage-team-"+suffix,raceTerritory="coverage-race-"+suffix;
   const teamOwner={owner:{case:"teamId",value:raceTeam}} as const;
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,{teamId:raceTeam,name:"Coverage race "+suffix,
     roster:{memberEmails:["native-a@example.test"]},precondition:pre("race-team")})).status,200);
   const raceConfig={name:"Coverage race "+suffix,defaultOwner:teamOwner};
   const [assigned,teamArchived]=await Promise.all([
     dispatchFixtureRpc(dispatch,sales.createTerritory,admin,{territoryId:raceTerritory,configuration:raceConfig,precondition:pre("race-territory")}),
     dispatchFixtureRpc(dispatch,member.updateTeam,admin,{teamId:raceTeam,active:false,precondition:pre("race-archive",1n)})
   ]);
   assert.equal(Number(assigned.status===200)+Number(teamArchived.status===200),1);
   if(assigned.status===200){
     assert.equal(teamArchived.status,409);
     assert.equal((await fixtureRpc(dispatch,sales.updateTerritory,admin,{territoryId:raceTerritory,
       configuration:{...raceConfig,archived:true},precondition:pre("race-cleanup",1n)})).status,200);
     assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,{teamId:raceTeam,active:false,precondition:pre("race-archive",1n)})).status,200);
   }else{
     assert.equal(assigned.status,409);
   }
   console.log(JSON.stringify({event:"crm.native-sk07d1-coverage",result:"PASS",
     typed_ownership:true,hierarchy:true,tenant_ab:true,archive_guard:true,overlay:true,cas_replay:true,atomic_audit_rollback:true}));
}

// Separate signed tenant and catalog: two explicitly classified business
// territories, not inferred geographic coordinates or a geocoding service.
export async function verifyTerritoryBoundary({dispatch,sql,admin,viewer,tenantB,tenant,adminEmail,viewerEmail,sourceSha,base}:
  Omit<CoverageFixture,"accountId">&{tenant:string;adminEmail:string;viewerEmail:string;sourceSha:string;base:string}){
  const sales=DealService.method, accounts=AccountService.method;
  const key=()=>({idempotencyKey:randomUUID()});
  const owner=(email:string)=>({owner:{case:"assigneeIdentity",value:email}} as const);
  const pipelineId="territory-boundary-pipeline",stageId="new",stage={pipelineId,stageId,ordinal:1};
  await fixtureRpc(dispatch,sales.createPipeline,admin,{pipelineId,name:"Territory boundary",stages:[{stageId,name:"New",probabilityBasisPoints:2000}],precondition:key()});
  const west={territoryId:"boundary-west",accountId:"boundary-account-west",partyId:"boundary-party-west",contactId:"boundary-contact-west",name:"West area",email:adminEmail,priority:10};
  const east={territoryId:"boundary-east",accountId:"boundary-account-east",partyId:"boundary-party-east",contactId:"boundary-contact-east",name:"East area",email:viewerEmail,priority:20};
  for(const area of [west,east]){
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:area.partyId,kind:2,displayName:area.name,precondition:key()});
    await fixtureRpc(dispatch,accounts.createAccount,admin,{accountId:area.accountId,primaryPartyId:area.partyId,name:area.name,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId:area.partyId,contactPointId:area.contactId,kind:1,value:area.email,preferred:true,precondition:key()});
    await fixtureRpc(dispatch,sales.createTerritory,admin,{territoryId:area.territoryId,configuration:{name:area.name,defaultOwner:owner(area.email)},precondition:key()});
    await fixtureRpc(dispatch,sales.createSalesAccountAssignment,admin,{accountId:area.accountId,configuration:{territoryId:area.territoryId,primaryOwner:owner(area.email)},precondition:key()});
    await fixtureRpc(dispatch,sales.createSalesRoutingRule,admin,{ruleId:"rule-"+area.territoryId,configuration:{name:area.name,priority:area.priority,criteria:{territoryId:area.territoryId,pipelineId},target:owner(area.email),dispatch:1,overflow:1},precondition:key()});
  }
  const facts=(accountId:string)=>({accountId,stage,amount:{currencyCode:"EUR",minorUnits:100n}});
  const counters=()=>sql("SELECT (SELECT COUNT(*) FROM crm_sales_deal_records WHERE tenant=?1) deals,(SELECT COUNT(*) FROM crm_sales_deal_receipts WHERE tenant=?1) receipts,(SELECT COUNT(*) FROM crm_sales_deal_events WHERE tenant=?1) events,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?1) audits",tenant);
  const before=await counters();
  const previews=await Promise.all([west,east].map(area=>fixtureRpc(dispatch,sales.previewSalesRouting,viewer,facts(area.accountId))));
  for(const [index,area] of [west,east].entries()){
    const preview=previews[index]?.body;
    assert.ok(preview?.decision);
    assert.equal(preview.decision.source,SalesRoutingSource.RULE);
    assert.equal(preview.decision.territoryId,area.territoryId);
    assert.equal(preview.decision.territoryVersion,1n);
    assert.equal(preview.decision.assignmentVersion,1n);
    assert.deepEqual(preview.decision.selectedOwner?.owner,owner(area.email).owner);
    assert.deepEqual((await fixtureRpc(dispatch,sales.previewSalesRouting,admin,facts(area.accountId))).body,preview);
    assert.equal((await fixtureRpcError(dispatch,sales.previewSalesRouting,tenantB,facts(area.accountId))).status,409);
  }
  assert.notEqual(previews[0]?.body.expectedDecision,previews[1]?.body.expectedDecision);
  assert.equal((await fixtureRpcError(dispatch,sales.previewSalesRouting,viewer,{...facts(west.accountId),territoryId:east.territoryId})).status,409);
  assert.deepEqual(await counters(),before);
  const deal=(accountId:string,dealId:string,expectedDecision?:string,primaryContactId?:string)=>({
    ...facts(accountId),dealId,name:dealId,automaticRouting:{...(expectedDecision?{expectedDecision}:{})},
    ...(primaryContactId?{primaryContactId}:{}),precondition:key()
  });
  const firstWest=deal(west.accountId,"boundary-deal-west",previews[0]?.body.expectedDecision,west.contactId);
  const firstEast=deal(east.accountId,"boundary-deal-east",previews[1]?.body.expectedDecision,east.contactId);
  for(const [index,input] of [firstWest,firstEast].entries()){
    const saved=(await fixtureRpc(dispatch,sales.createDeal,admin,input)).body;
    assert.deepEqual(saved.deal?.initialRouting,previews[index]?.body.decision);
    assert.equal(saved.deal?.primaryContactId,input.primaryContactId);
    assert.equal(saved.receipt?.replayed,false);
    assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:input.dealId})).body.deal,saved.deal);
    assert.equal((await fixtureRpcError(dispatch,sales.getDeal,tenantB,{dealId:input.dealId})).status,404);
  }
  // The account's original Party association is independent of the primary
  // contact selected on any single Deal, and of employee opportunity grants.
  const westAccount=(await fixtureRpc(dispatch,accounts.getAccount,viewer,{accountId:west.accountId})).body.account;
  assert.equal(westAccount?.parties[0]?.partyId,west.partyId);
  assert.equal(westAccount?.parties[0]?.role,AccountPartyRole.PRIMARY);
  const wrongTerritory=deal(west.accountId,"boundary-deal-denied");
  const noWrites=await counters();
  assert.equal((await fixtureRpcError(dispatch,sales.createDeal,admin,{...wrongTerritory,automaticRouting:{territoryId:east.territoryId}})).status,409);
  assert.deepEqual(await counters(),noWrites);
  const revised=await fixtureRpc(dispatch,sales.updateSalesAccountAssignment,admin,{accountId:west.accountId,configuration:{territoryId:east.territoryId,primaryOwner:owner(east.email)},precondition:{...key(),expectedVersion:1n}});
  assert.equal(revised.body.assignment?.version,2n);
  const movedPreview=(await fixtureRpc(dispatch,sales.previewSalesRouting,viewer,facts(west.accountId))).body;
  assert.equal(movedPreview.decision?.territoryId,east.territoryId);
  assert.equal(movedPreview.decision?.assignmentVersion,2n);
  assert.deepEqual(movedPreview.decision?.selectedOwner?.owner,owner(east.email).owner);
  const stale=deal(west.accountId,"boundary-deal-stale",previews[0]?.body.expectedDecision);
  const beforeStale=await counters();
  assert.equal((await fixtureRpcError(dispatch,sales.createDeal,admin,stale)).status,409);
  assert.deepEqual(await counters(),beforeStale);
  const replay=(await fixtureRpc(dispatch,sales.createDeal,admin,firstWest)).body;
  assert.equal(replay.receipt?.replayed,true);
  assert.deepEqual(replay.deal?.initialRouting,previews[0]?.body.decision);
  assert.deepEqual(await counters(),beforeStale);
  const next=deal(west.accountId,"boundary-deal-moved",movedPreview.expectedDecision);
  const moved=(await fixtureRpc(dispatch,sales.createDeal,admin,next)).body;
  assert.equal(moved.deal?.primaryContactId,"");
  assert.deepEqual(moved.deal?.initialRouting,movedPreview.decision);
  assert.deepEqual((await fixtureRpc(dispatch,accounts.getAccount,viewer,{accountId:west.accountId})).body.account,westAccount);
  const original=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:firstWest.dealId})).body.deal;
  assert.equal(original?.primaryContactId,west.contactId);
  assert.deepEqual(original?.initialRouting,previews[0]?.body.decision);
  const currentAssignment=(await fixtureRpc(dispatch,sales.getSalesAccountAssignment,viewer,{accountId:west.accountId})).body.assignment;
  assert.deepEqual(currentAssignment?.configuration?.primaryOwner?.owner,owner(viewerEmail).owner);
  const observer=(await fixtureRpc(dispatch,sales.setOpportunityParticipant,admin,{dealId:firstWest.dealId,email:viewerEmail,role:OpportunityTeamRole.OBSERVER,precondition:{...key(),expectedVersion:1n}})).body;
  const lead=(await fixtureRpc(dispatch,sales.setOpportunityParticipant,admin,{dealId:next.dealId,email:viewerEmail,role:OpportunityTeamRole.LEAD,precondition:{...key(),expectedVersion:1n}})).body;
  assert.equal(observer.deal?.opportunityTeam[0]?.role,OpportunityTeamRole.OBSERVER);
  assert.equal(lead.deal?.opportunityTeam[0]?.role,OpportunityTeamRole.LEAD);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:firstWest.dealId})).body.capabilities?.close,false);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:next.dealId})).body.capabilities?.close,true);
  assert.deepEqual((await fixtureRpc(dispatch,sales.getSalesAccountAssignment,viewer,{accountId:west.accountId})).body.assignment,currentAssignment);
  // A genuinely unknown explicit territory without an account assignment is
  // a typed routing conflict, not an internal/storage failure.
  const absentAccount="boundary-account-unclassified";
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:"boundary-party-unclassified",kind:2,displayName:"Unclassified",precondition:key()});
  await fixtureRpc(dispatch,accounts.createAccount,admin,{accountId:absentAccount,primaryPartyId:"boundary-party-unclassified",name:"Unclassified",precondition:key()});
  const absentTerritory="boundary-territory-absent";
  const beforeAbsent=await counters();
  assert.equal((await fixtureRpcError(dispatch,sales.previewSalesRouting,viewer,{...facts(absentAccount),territoryId:absentTerritory})).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.createDeal,admin,{...deal(absentAccount,"boundary-deal-absent"),automaticRouting:{territoryId:absentTerritory}})).status,409);
  assert.deepEqual(await counters(),beforeAbsent);
  // C58/P358: one real buyer linked to the Account, different roles on its two Deals.
  const buyerParty="boundary-customer-buyer",relationshipId="boundary-customer-relationship",relationships=PartyRelationshipService.method;
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:buyerParty,kind:1,displayName:"Boundary buyer",precondition:key()});
  const relation=(await fixtureRpc(dispatch,relationships.createPartyRelationship,admin,{
    relationshipId,fromPartyId:west.partyId,toPartyId:buyerParty,type:{code:"buying_group",directionality:1,fromRole:"account",toRole:"buyer"},precondition:key()
  })).body.relationship;
  assert.ok(relation);
  const buyerChange=(dealId:string,role:DealBuyerRole,version:bigint)=>({dealId,buyerChange:{partyId:buyerParty,role,relationshipId,relationshipVersion:relation.version},precondition:{...key(),expectedVersion:version}});
  const westRole=buyerChange(firstWest.dealId,DealBuyerRole.DECISION_MAKER,2n);
  const movedRole=buyerChange(next.dealId,DealBuyerRole.INFLUENCER,2n);
  const beforeDenied=await counters();
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,viewer,movedRole)).status,403,"employee Lead cannot manage customer roster");
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,tenantB,westRole)).status,404);
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,{...westRole,buyerChange:{...westRole.buyerChange,relationshipVersion:2n}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,{...westRole,dealId:firstEast.dealId,precondition:{...key(),expectedVersion:1n}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,{...westRole,buyerChange:{partyId:east.partyId,role:DealBuyerRole.CONTACT}})).status,400,"a direct buyer must belong to this Account");
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,{...westRole,buyerChange:{partyId:buyerParty,role:DealBuyerRole.CONTACT}})).status,400,"a related buyer requires exact relationship evidence");
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,{...westRole,name:{operation:{case:"set",value:"Mixed"}}})).status,400);
  assert.deepEqual(await counters(),beforeDenied);
  const buyerSaved=(await fixtureRpc(dispatch,sales.updateDeal,admin,westRole)).body;
  assert.equal(buyerSaved.deal?.buyers[0]?.role,DealBuyerRole.DECISION_MAKER);
  assert.equal(buyerSaved.deal?.buyers[0]?.relationshipVersion,relation.version);
  assert.equal((await fixtureRpc(dispatch,sales.updateDeal,admin,westRole)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,buyerChange(firstWest.dealId,DealBuyerRole.CHAMPION,2n))).status,409);
  assert.equal((await sql("SELECT json_extract(state,'$.buyers[0].role') AS role FROM crm_sales_deal_receipts WHERE tenant=? AND key=?",tenant,westRole.precondition.idempotencyKey))[0]?.role,"decision_maker");
  await fixtureRpc(dispatch,sales.updateDeal,admin,movedRole);
  const buyerRead=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:next.dealId})).body.deal;
  assert.equal(buyerRead?.buyers[0]?.role,DealBuyerRole.INFLUENCER);
  assert.equal(buyerRead?.buyers[0]?.partyId,buyerParty);
  assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,admin,{dealId:next.dealId})).body.deal,buyerRead);
  assert.deepEqual((await fixtureRpc(dispatch,relationships.getPartyRelationship,viewer,{relationshipId})).body.relationship,relation);
  assert.deepEqual((await fixtureRpc(dispatch,accounts.getAccount,viewer,{accountId:west.accountId})).body.account,westAccount);
  const fault=buyerChange(firstWest.dealId,DealBuyerRole.CHAMPION,3n);
  const beforeFault=await counters();
  await sql("CREATE TRIGGER fixture_fail_buyer_audit BEFORE INSERT ON crm_audit WHEN NEW.tenant_id='tenant-territory-boundary' AND NEW.subject_id='boundary-deal-west' BEGIN SELECT RAISE(ABORT,'buyer rollback'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,fault)).status,503);
    assert.deepEqual(await counters(),beforeFault);
    assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:firstWest.dealId})).body.deal,buyerSaved.deal);
  }finally{await sql("DROP TRIGGER fixture_fail_buyer_audit");}
  // Real mobile UI reads the independent roles and edits a direct Account member.
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},viewport:{width:390,height:844},timezoneId:"UTC"});
    try{
      const page=await context.newPage();
      await page.goto(base+"/#sales/"+encodeURIComponent(firstWest.dealId));
      const group=page.getByRole("region",{name:"Покупательская группа сделки",exact:true});
      await expect(group.getByText("Принимает решение",{exact:false}).first()).toBeVisible();
      await group.getByRole("searchbox",{name:"Поиск: Покупатель сделки",exact:true}).fill(west.name);
      await group.getByRole("button",{name:"Найти",exact:true}).click();
      const picker=group.getByRole("combobox",{name:"Покупатель сделки",exact:true});
      await expect(picker.getByRole("option",{name:west.name,exact:true})).toHaveCount(1);
      await picker.selectOption(west.partyId);
      await group.getByLabel("Роль покупателя",{exact:true}).selectOption(String(DealBuyerRole.PROCUREMENT));
      await group.getByRole("button",{name:"Сохранить роль покупателя",exact:true}).click();
      await expect(group.getByRole("button",{name:"Убрать роль Закупки",exact:true})).toBeVisible();
      await page.reload();
      await expect(group.getByRole("button",{name:"Убрать роль Закупки",exact:true})).toBeVisible();
      await group.getByRole("button",{name:"Убрать роль Закупки",exact:true}).click();
      await expect(group.getByRole("button",{name:"Убрать роль Закупки",exact:true})).toHaveCount(0);
    }finally{await context.close();}
  }finally{await browser.close();}
  await fixtureRpc(dispatch,relationships.updatePartyRelationship,admin,{relationshipId,status:RelationshipStatus.INACTIVE,precondition:{...key(),expectedVersion:relation.version}});
  assert.equal((await fixtureRpcError(dispatch,sales.updateDeal,admin,buyerChange(next.dealId,DealBuyerRole.CHAMPION,3n))).status,400);
  const removed=(await fixtureRpc(dispatch,sales.updateDeal,admin,{dealId:next.dealId,buyerChange:{partyId:buyerParty},precondition:{...key(),expectedVersion:3n}})).body;
  assert.deepEqual(removed.deal?.buyers,[]);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:firstWest.dealId})).body.deal?.buyers[0]?.role,DealBuyerRole.DECISION_MAKER);
  console.log(JSON.stringify({event:"crm.native.deal-buying-roles",result:"PASS",source_sha:sourceSha,independent_deal_roles:true,original_relationship:true,admin_only:true,tenant:true,replay:true,rollback:true,stale_link_denied:true,mobile_reload:true}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native.territory-boundary",result:"PASS",source_sha:sourceSha,explicit_account_classification:true,two_owners:true,independent_deals:true,reclassification:true,stale_preview_denied:true,original_route_preserved:true,unknown_territory_denied:true,role_tenant:true,receipt_replay:true,zero_rejected_effects:true}));
  console.log(JSON.stringify({event:"crm.native.account-deal-role-independence",result:"PASS",source_sha:sourceSha,account_party_primary:true,deal_primary_contact_independent:true,employee_account_assignment_unchanged:true,deal_observer_vs_lead:true,customer_buying_roles:true}));
}
