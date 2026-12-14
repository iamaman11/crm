import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {fromBinary} from "@bufbuild/protobuf";
import {expect} from "playwright/test";
import type {Locator,Page,Response} from "playwright";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {RoutingExclusionReason,RoutingStrategy,SupportRoutingService} from "../../../../packages/client/gen/crm/support/v2/routing_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

const member=MemberService.method;
const cases=CaseService.method;
const routing=SupportRoutingService.method;
const pre=(expectedVersion?:bigint,key=randomUUID())=>({
  idempotencyKey:key,
  ...(expectedVersion===undefined?{}:{expectedVersion}),
});

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;
};

async function provision(dispatch:RpcDispatch,admin:string,email:string){
  await fixtureRpc(dispatch,member.provisionMember,admin,{
    email,role:MemberRole.ADMIN,precondition:pre(),
  });
}

async function createTeam(dispatch:RpcDispatch,admin:string,teamId:string,memberEmails:string[]){
  await fixtureRpc(dispatch,member.createTeam,admin,{
    teamId,name:"Routing "+teamId,description:"Service routing acceptance fixture",
    roster:{memberEmails},precondition:pre(),
  });
}

async function createQueue(dispatch:RpcDispatch,admin:string,queueId:string,teamId:string){
  await fixtureRpc(dispatch,cases.createQueue,admin,{
    queueId,name:"Routing queue "+queueId,teamId,precondition:pre(),
  });
}

async function createCase(dispatch:RpcDispatch,admin:string,partyId:string,accountId:string,queueId:string,subject:string){
  const caseId=randomUUID();
  await fixtureRpc(dispatch,cases.createCase,admin,{
    caseId,partyId,accountId,subject,description:"Routing acceptance fixture",
    priority:CasePriority.NORMAL,queueId,precondition:pre(),
  });
  return caseId;
}

async function saveSkill(dispatch:RpcDispatch,admin:string,skillId:string,key=randomUUID(),expectedVersion?:bigint){
  const input={skillId,name:"Skill "+skillId,description:"Versioned routing skill",active:true,
    precondition:pre(expectedVersion,key)};
  const result=await fixtureRpc(dispatch,routing.saveSupportSkill,admin,input);
  return {input,result};
}

async function setProfile(dispatch:RpcDispatch,admin:string,email:string,skillIds:string[],capacity:bigint,
  key=randomUUID(),expectedVersion?:bigint,active=true){
  const input={memberEmail:email,skillIds,maxOpenCases:capacity,active,
    precondition:pre(expectedVersion,key)};
  const result=await fixtureRpc(dispatch,routing.setMemberRoutingProfile,admin,input);
  return {input,result};
}

async function savePolicy(dispatch:RpcDispatch,admin:string,queueId:string,skillIds:string[],
  key=randomUUID(),expectedVersion?:bigint,active=true){
  const input={queueId,active,requiredSkillIds:skillIds,
    strategy:RoutingStrategy.LEAST_UTILIZED_V1,precondition:pre(expectedVersion,key)};
  const result=await fixtureRpc(dispatch,routing.saveQueueRoutingPolicy,admin,input);
  return {input,result};
}

async function collectPages<T>(load:(pageToken?:string)=>Promise<{items:T[];nextPageToken?:string}>):Promise<T[]>{
  const result:T[]=[];let pageToken:string|undefined;
  for(let page=0;page<100;page++){
    const current=await load(pageToken);result.push(...current.items);
    if(!current.nextPageToken)return result;
    pageToken=current.nextPageToken;
  }
  throw new Error("routing fixture pagination did not terminate");
}

export async function verifyServiceRouting({
  dispatch,sql,admin,viewer,tenantB,knownService,
}:Fixture){
  const identity=(await fixtureRpc(dispatch,member.getMyMembership,admin,{})).body.member?.email;
  const viewerIdentity=(await fixtureRpc(dispatch,member.getMyMembership,viewer,{})).body.member?.email;
  const serviceIdentity=(await fixtureRpc(dispatch,member.getMyMembership,knownService,{})).body.member?.email;
  assert.ok(identity&&viewerIdentity&&serviceIdentity);
  const tenant=String((await sql("SELECT tenant_id FROM crm_users WHERE email=?",identity))[0]?.tenant_id);
  assert.ok(tenant&&tenant!=="undefined");

  // Independent active Party/Account and members: the preceding regression
  // fixtures can deactivate accounts or leave open cases assigned to the actor.
  const partyId=randomUUID(),accountId=randomUUID();
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId,displayName:"Routing party "+partyId,kind:PartyKind.ORGANIZATION,precondition:pre(),
  });
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
    accountId,primaryPartyId:partyId,name:"Routing account "+accountId,precondition:pre(),
  });
  const first="routing-first-"+randomUUID()+"@example.test";
  const second="routing-second-"+randomUUID()+"@example.test";
  const inactive="routing-inactive-"+randomUUID()+"@example.test";
  const crossTeam="routing-cross-"+randomUUID()+"@example.test";
  const noSkill="routing-no-skill-"+randomUUID()+"@example.test";
  const solo="routing-solo-"+randomUUID()+"@example.test";
  for(const email of [first,second,inactive,crossTeam,noSkill,solo])await provision(dispatch,admin,email);

  const teamId=randomUUID(),otherTeamId=randomUUID(),soloTeamId=randomUUID(),inactiveTeamId=randomUUID();
  await createTeam(dispatch,admin,teamId,[first,second,inactive,viewerIdentity,noSkill]);
  await createTeam(dispatch,admin,otherTeamId,[crossTeam]);
  await createTeam(dispatch,admin,soloTeamId,[solo]);
  await createTeam(dispatch,admin,inactiveTeamId,[first]);
  const billingSkill=randomUUID(),returnsSkill=randomUUID();
  const billingKey=randomUUID();
  const billing=await saveSkill(dispatch,admin,billingSkill,billingKey);
  await saveSkill(dispatch,admin,returnsSkill);
  assert.equal(billing.result.body.skill?.version,1n);
  assert.equal((await fixtureRpc(dispatch,routing.saveSupportSkill,admin,billing.input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,routing.saveSupportSkill,admin,{
    ...billing.input,name:"Conflicting skill intent",
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,routing.setMemberRoutingProfile,viewer,{
    memberEmail:viewerIdentity,skillIds:[billingSkill],maxOpenCases:2n,active:true,precondition:pre(),
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,routing.setMemberRoutingProfile,admin,{
    memberEmail:serviceIdentity,skillIds:[billingSkill],maxOpenCases:2n,active:true,precondition:pre(),
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,routing.setMemberRoutingProfile,admin,{
    memberEmail:viewerIdentity,skillIds:[billingSkill],maxOpenCases:2n,active:true,precondition:pre(),
  })).status,400);

  const profileKeys=new Map<string,string>();
  for(const [email,skills,capacity] of [
    [first,[billingSkill],2n],[second,[billingSkill],1n],[inactive,[billingSkill],3n],
    [crossTeam,[billingSkill],3n],[noSkill,[returnsSkill],3n],
  ] as const){
    const saved=await setProfile(dispatch,admin,email,[...skills],capacity);
    assert.equal(saved.result.status,200);
    assert.equal(saved.result.body.profile?.version,1n);
    profileKeys.set(email,saved.input.precondition.idempotencyKey);
  }
  assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
    email:inactive,active:false,precondition:pre(1n),
  })).status,200);
  const inactiveProfile=await setProfile(dispatch,admin,inactive,[billingSkill],3n,randomUUID(),1n,false);
  assert.equal(inactiveProfile.result.body.profile?.version,2n);
  assert.equal(inactiveProfile.result.body.profile?.active,false);

  const queueId=randomUUID();
  await createQueue(dispatch,admin,queueId,teamId);
  const policyKey=randomUUID();
  const policy=await savePolicy(dispatch,admin,queueId,[billingSkill],policyKey);
  assert.equal(policy.result.body.policy?.version,1n);
  assert.equal((await fixtureRpc(dispatch,routing.saveQueueRoutingPolicy,admin,policy.input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,routing.saveQueueRoutingPolicy,admin,{
    ...policy.input,active:false,
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,routing.saveQueueRoutingPolicy,viewer,{
    queueId,active:true,requiredSkillIds:[billingSkill],
    strategy:RoutingStrategy.LEAST_UTILIZED_V1,precondition:pre(),
  })).status,403);

  const loadCase=await createCase(dispatch,admin,partyId,accountId,queueId,"Routing load "+randomUUID());
  await fixtureRpc(dispatch,cases.assignCase,admin,{
    caseId:loadCase,queueId,assigneeIdentity:first,precondition:pre(1n),
  });
  const targetCase=await createCase(dispatch,admin,partyId,accountId,queueId,"Routing target "+randomUUID());
  const preview=await fixtureRpc(dispatch,routing.previewCaseRouting,viewer,{caseId:targetCase});
  assert.equal(preview.status,200);
  assert.equal(preview.body.selectedMemberEmail,second,"least-utilized ratio must choose 0/1 over 1/2");
  const candidateByEmail=new Map(preview.body.candidates.map(candidate=>[candidate.memberEmail,candidate]));
  assert.equal(candidateByEmail.get(inactive)?.exclusionReason,RoutingExclusionReason.MEMBER_INACTIVE);
  assert.equal(candidateByEmail.get(serviceIdentity)?.exclusionReason,RoutingExclusionReason.SERVICE_IDENTITY);
  assert.equal(candidateByEmail.get(viewerIdentity)?.exclusionReason,RoutingExclusionReason.MEMBER_ROLE_UNSUPPORTED);
  assert.equal(candidateByEmail.get(crossTeam)?.exclusionReason,RoutingExclusionReason.NOT_IN_QUEUE_TEAM);
  assert.equal(candidateByEmail.get(noSkill)?.exclusionReason,RoutingExclusionReason.MISSING_REQUIRED_SKILL);
  assert.equal(candidateByEmail.get(first)?.eligible,true);
  assert.equal(candidateByEmail.get(first)?.openCaseCount,1n);
  assert.equal(candidateByEmail.get(second)?.eligible,true);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,viewer,{
    caseId:targetCase,expectedPolicyVersion:1n,precondition:pre(1n),
  })).status,403,"Viewer cannot dispatch an automatic routing decision");
  assert.equal((await fixtureRpcError(dispatch,routing.previewCaseRouting,tenantB,{caseId:targetCase})).status,404);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=?",tenant,targetCase))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_receipts WHERE tenant=? AND resource_id=?",tenant,targetCase))[0]?.n,1);

  const routeKey=randomUUID();
  const dispatchInput={caseId:targetCase,expectedPolicyVersion:1n,precondition:pre(1n,routeKey)};
  const routed=await fixtureRpc(dispatch,routing.dispatchCaseRouting,admin,dispatchInput);
  assert.equal(routed.status,200);
  assert.equal(routed.body.case?.assigneeIdentity,second);
  assert.equal(routed.body.case?.version,2n);
  assert.equal(routed.body.decision?.selectedMemberEmail,second);
  assert.equal(routed.body.decision?.teamId,teamId);
  assert.equal(routed.body.decision?.selectedCapacity,1n);
  assert.equal(routed.body.decision?.policyVersion,1n);
  assert.equal(routed.body.decision?.profileVersion,1n);
  assert.equal(routed.body.decision?.requiredSkills.length,1);
  assert.equal(routed.body.decision?.requiredSkills[0]?.skillId,billingSkill);
  assert.equal(routed.body.decision?.requiredSkills[0]?.skillVersion,1n);
  assert.equal(routed.body.decision?.caseVersion,2n);
  assert.equal(routed.body.decision?.selectedOpenCaseCount,0n);
  assert.equal((await fixtureRpc(dispatch,routing.dispatchCaseRouting,admin,dispatchInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    ...dispatchInput,expectedPolicyVersion:2n,
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    ...dispatchInput,precondition:pre(1n),
  })).status,409);
  const dispatchEvidence=(await fixtureRpc(dispatch,routing.getRoutingReceipt,admin,{idempotencyKey:routeKey})).body;
  assert.equal(dispatchEvidence.resourceKind,"case");
  assert.equal(dispatchEvidence.resourceId,targetCase);
  assert.equal(dispatchEvidence.resourceVersion,2n);
  assert.ok(dispatchEvidence.confirmedMutation?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,routing.getRoutingReceipt,tenantB,{idempotencyKey:routeKey})).status,404);

  const skillEvidence=(await fixtureRpc(dispatch,routing.getRoutingReceipt,viewer,{
    idempotencyKey:billingKey,
  })).body;
  assert.equal(skillEvidence.resourceKind,"skill");
  assert.equal(skillEvidence.resourceId,billingSkill);
  const profileEvidence=(await fixtureRpc(dispatch,routing.getRoutingReceipt,viewer,{
    idempotencyKey:profileKeys.get(second)!,
  })).body;
  assert.equal(profileEvidence.resourceKind,"member_profile");
  const policyEvidence=(await fixtureRpc(dispatch,routing.getRoutingReceipt,viewer,{idempotencyKey:policyKey})).body;
  assert.equal(policyEvidence.resourceKind,"queue_policy");

  const skills=await collectPages<import("../../../../packages/client/gen/crm/support/v2/routing_pb.js").SupportSkill>(async pageToken=>{
    const body=(await fixtureRpc(dispatch,routing.listSupportSkills,viewer,{
      page:{pageSize:1,...(pageToken?{pageToken}:{})},
    })).body;
    const nextPageToken=body.pageInfo?.nextPageToken;
    return {items:body.skills,...(nextPageToken?{nextPageToken}:{})};
  });
  assert.ok(skills.some(skill=>skill.skillId===billingSkill));
  assert.equal((await fixtureRpc(dispatch,routing.listSupportSkills,viewer,{page:{pageSize:20}})).body.canWrite,false);
  assert.equal((await fixtureRpc(dispatch,routing.listSupportSkills,admin,{page:{pageSize:20}})).body.canWrite,true);
  const profiles=await collectPages<import("../../../../packages/client/gen/crm/support/v2/routing_pb.js").MemberRoutingProfile>(async pageToken=>{
    const body=(await fixtureRpc(dispatch,routing.listMemberRoutingProfiles,viewer,{
      page:{pageSize:1,...(pageToken?{pageToken}:{})},includeInactive:true,
    })).body;
    const nextPageToken=body.pageInfo?.nextPageToken;
    return {items:body.profiles,...(nextPageToken?{nextPageToken}:{})};
  });
  assert.ok(profiles.some(profile=>profile.memberEmail===viewerIdentity)===false);
  assert.ok(profiles.some(profile=>profile.memberEmail===second));
  const inactiveRead=profiles.find(profile=>profile.memberEmail===inactive);
  assert.equal(inactiveRead?.version,2n);
  assert.equal(inactiveRead?.active,false);
  const activeProfiles=await collectPages<import("../../../../packages/client/gen/crm/support/v2/routing_pb.js").MemberRoutingProfile>(async pageToken=>{
    const body=(await fixtureRpc(dispatch,routing.listMemberRoutingProfiles,viewer,{
      page:{pageSize:1,...(pageToken?{pageToken}:{})},includeInactive:false,
    })).body;
    const nextPageToken=body.pageInfo?.nextPageToken;
    return {items:body.profiles,...(nextPageToken?{nextPageToken}:{})};
  });
  assert.ok(activeProfiles.every(profile=>profile.active));
  assert.deepEqual(activeProfiles.map(profile=>profile.memberEmail),profiles.filter(profile=>profile.active).map(profile=>profile.memberEmail));
  assert.deepEqual((await fixtureRpc(dispatch,routing.listSupportSkills,tenantB,{page:{pageSize:20}})).body.skills,[]);
  assert.deepEqual((await fixtureRpc(dispatch,routing.listMemberRoutingProfiles,tenantB,{page:{pageSize:20}})).body.profiles,[]);

  const history=(await fixtureRpc(dispatch,routing.listCaseRoutingHistory,viewer,{
    caseId:targetCase,page:{pageSize:1},
  })).body;
  assert.equal(history.decisions.length,1);
  assert.equal(history.decisions[0]?.decisionId,targetCase+":2");
  assert.equal(history.decisions[0]?.selectedMemberEmail,second);
  const workload=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId})).body;
  assert.equal(workload.policyConfigured,true);
  assert.equal(workload.policyVersion,1n);
  assert.equal(workload.openCaseCount,2n);
  assert.equal(workload.unassignedCaseCount,0n);
  assert.equal((await fixtureRpc(dispatch,routing.getQueueRoutingPolicy,viewer,{queueId})).body.policy?.version,1n);

  // The original manual assignment contract remains unchanged: automatic
  // capacity is not retroactively imposed on the manual Admin operation.
  const manualOverCapacity=await createCase(dispatch,admin,partyId,accountId,queueId,"Manual assignment "+randomUUID());
  const manual=await fixtureRpc(dispatch,cases.assignCase,admin,{
    caseId:manualOverCapacity,queueId,assigneeIdentity:second,precondition:pre(1n),
  });
  assert.equal(manual.status,200);
  assert.equal(manual.body.case?.assigneeIdentity,second);
  const overloaded=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId})).body.candidates.find(candidate=>candidate.memberEmail===second);
  assert.ok(overloaded);
  assert.equal(overloaded.capacity,1n);
  assert.equal(overloaded.openCaseCount,2n);
  assert.equal(overloaded.exclusionReason,RoutingExclusionReason.AT_CAPACITY);

  // AR13: resolve the overload through the original Case owner, not a
  // separate supervisor write. Exactly at capacity is no longer overload.
  const redistribute={caseId:manualOverCapacity,queueId,assigneeIdentity:first,precondition:pre(2n)};
  assert.equal((await fixtureRpcError(dispatch,cases.assignCase,viewer,redistribute)).status,403);
  const reassigned=(await fixtureRpc(dispatch,cases.assignCase,admin,redistribute)).body;
  assert.equal(reassigned.case?.assigneeIdentity,first);
  assert.equal(reassigned.case?.version,3n);
  assert.ok(reassigned.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,cases.assignCase,admin,redistribute)).body.receipt?.replayed,true);
  const redistributionProof=(await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:manualOverCapacity,
    receiptIdempotencyKey:redistribute.precondition.idempotencyKey})).body;
  assert.deepEqual(redistributionProof.case,reassigned.case);
  assert.equal(redistributionProof.confirmedMutation?.originalRequestId,reassigned.receipt.requestId);
  assert.equal((await fixtureRpcError(dispatch,cases.getCase,tenantB,{caseId:manualOverCapacity})).status,404);
  const beforeResolvedRead=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenant);
  const resolved=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId})).body;
  const previousOwner=resolved.candidates.find(candidate=>candidate.memberEmail===second);
  const newOwner=resolved.candidates.find(candidate=>candidate.memberEmail===first);
  assert.equal(previousOwner?.openCaseCount,1n);
  assert.equal(previousOwner?.capacity,1n);
  assert.equal(newOwner?.openCaseCount,2n);
  assert.equal(newOwner?.capacity,2n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenant),beforeResolvedRead);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=?",
    tenant,manualOverCapacity,reassigned.receipt.requestId),[{n:1}]);
  console.log(JSON.stringify({event:"crm.native.ar13-supervisor-redistribution",result:"PASS",original_case_owner:true,
    overload_resolved:true,receipt_replay:true,viewer_denial:true,tenant_isolation:true,no_read_writes:true}));

  // A skill revision makes pinned profiles/policies stale until explicitly
  // refreshed. The read surface explains the stale policy and does not route.
  const skillV2=await saveSkill(dispatch,admin,billingSkill,randomUUID(),1n);
  assert.equal(skillV2.result.body.skill?.version,2n);
  const staleWorkload=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId})).body;
  assert.equal(staleWorkload.policyCurrent,false);
  const stalePolicy=(await fixtureRpc(dispatch,routing.getQueueRoutingPolicy,viewer,{queueId})).body;
  assert.equal(stalePolicy.current,false);
  const staleCase=await createCase(dispatch,admin,partyId,accountId,queueId,"Stale policy "+randomUUID());
  const stalePreview=(await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:staleCase})).body;
  assert.equal(stalePreview.selectedMemberEmail,undefined);
  assert.match(stalePreview.explanation,/устарели/i);
  const profileV2=await setProfile(dispatch,admin,second,[billingSkill],5n,randomUUID(),1n);
  assert.equal(profileV2.result.body.profile?.version,2n);
  const policyV2=await savePolicy(dispatch,admin,queueId,[billingSkill],randomUUID(),1n);
  assert.equal(policyV2.result.body.policy?.version,2n);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    caseId:staleCase,expectedPolicyVersion:1n,precondition:pre(1n),
  })).status,409);
  const currentPolicy=(await fixtureRpc(dispatch,routing.getQueueRoutingPolicy,viewer,{queueId})).body;
  assert.equal(currentPolicy.current,true);
  const refreshedPreview=(await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:staleCase})).body;
  assert.equal(refreshedPreview.selectedMemberEmail,second);
  const refreshed=await fixtureRpc(dispatch,routing.dispatchCaseRouting,admin,{
    caseId:staleCase,expectedPolicyVersion:2n,precondition:pre(1n),
  });
  assert.equal(refreshed.status,200);
  assert.equal(refreshed.body.case?.assigneeIdentity,second);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    caseId:staleCase,expectedPolicyVersion:2n,precondition:pre(1n),
  })).status,409,"a new key cannot replay a stale case version");

  // Capacity is rechecked in the D1 decision trigger, not only in a preview.
  const soloSkill=randomUUID();
  await saveSkill(dispatch,admin,soloSkill);
  await setProfile(dispatch,admin,solo,[soloSkill],1n);
  const soloQueue=randomUUID();
  await createQueue(dispatch,admin,soloQueue,soloTeamId);
  await savePolicy(dispatch,admin,soloQueue,[soloSkill]);
  const raceOne=await createCase(dispatch,admin,partyId,accountId,soloQueue,"Capacity race one "+randomUUID());
  const raceTwo=await createCase(dispatch,admin,partyId,accountId,soloQueue,"Capacity race two "+randomUUID());
  assert.equal((await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:raceOne})).body.selectedMemberEmail,solo);
  assert.equal((await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:raceTwo})).body.selectedMemberEmail,solo);
  const raceResults=await Promise.all([
    fixtureRpcRace(dispatch,routing.dispatchCaseRouting,admin,{
      caseId:raceOne,expectedPolicyVersion:1n,precondition:pre(1n,randomUUID()),
    }),
    fixtureRpcRace(dispatch,routing.dispatchCaseRouting,admin,{
      caseId:raceTwo,expectedPolicyVersion:1n,precondition:pre(1n,randomUUID()),
    }),
  ]);
  assert.equal(raceResults.filter(result=>result.status===200).length,1);
  assert.equal(raceResults.filter(result=>result.status!==200).length,1);
  assert.equal((await sql(
    "SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=(SELECT tenant_id FROM crm_users WHERE email=?) AND assignee=? AND status IN ('open','in_progress')",
    identity,solo,
  ))[0]?.n,1);
  const capacityWorkload=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId:soloQueue})).body;
  assert.equal(capacityWorkload.candidates.find(candidate=>candidate.memberEmail===solo)?.exclusionReason,
    RoutingExclusionReason.AT_CAPACITY);
  const noCandidateCase=await createCase(dispatch,admin,partyId,accountId,soloQueue,"No candidate "+randomUUID());
  assert.equal((await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:noCandidateCase})).body.selectedMemberEmail,undefined);
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    caseId:noCandidateCase,expectedPolicyVersion:1n,precondition:pre(1n),
  })).status,409);

  // A failed immutable decision insert rolls the case CAS, case receipt,
  // event, SLA projection and audit back together; the same key can retry.
  const profileV3=await setProfile(dispatch,admin,solo,[soloSkill],3n,randomUUID(),1n);
  assert.equal(profileV3.result.body.profile?.version,2n);
  const policySoloV2=await savePolicy(dispatch,admin,soloQueue,[soloSkill],randomUUID(),1n);
  assert.equal(policySoloV2.result.body.policy?.version,2n);
  const atomicCase=await createCase(dispatch,admin,partyId,accountId,soloQueue,"Atomic route "+randomUUID());
  const tenantId=tenant;
  const atomicKey=randomUUID();
  await sql("CREATE TRIGGER test_fail_support_routing_decision BEFORE INSERT ON crm_support_routing_decisions WHEN NEW.case_id='"+atomicCase+"' BEGIN SELECT RAISE(ABORT,'injected routing failure'); END");
  const atomicInput={caseId:atomicCase,expectedPolicyVersion:2n,precondition:pre(1n,atomicKey)};
  try{
    assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,atomicInput)).status,503);
    assert.equal((await sql("SELECT version,assignee FROM crm_support_cases WHERE tenant=? AND id=?",tenantId,atomicCase))[0]?.version,1);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_receipts WHERE tenant=? AND key=?",tenantId,atomicKey))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=?",tenantId,atomicCase))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_decisions WHERE tenant=? AND case_id=?",tenantId,atomicCase))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id IN (SELECT request_id FROM crm_support_receipts WHERE tenant=? AND key=?)",tenantId,atomicCase,tenantId,atomicKey))[0]?.n,0);
  }finally{await sql("DROP TRIGGER test_fail_support_routing_decision");}
  const atomicRouted=await fixtureRpc(dispatch,routing.dispatchCaseRouting,admin,atomicInput);
  assert.equal(atomicRouted.status,200);
  assert.equal(atomicRouted.body.case?.version,2n);
  assert.equal((await fixtureRpc(dispatch,routing.dispatchCaseRouting,admin,atomicInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,routing.getRoutingReceipt,viewer,{idempotencyKey:atomicKey})).body.resourceVersion,2n);

  // Inactive queue teams never route even when member/profile/policy existed.
  const inactiveQueue=randomUUID();
  await createQueue(dispatch,admin,inactiveQueue,inactiveTeamId);
  await savePolicy(dispatch,admin,inactiveQueue,[billingSkill]);
  const inactiveCase=await createCase(dispatch,admin,partyId,accountId,inactiveQueue,"Inactive team "+randomUUID());
  await fixtureRpc(dispatch,member.updateTeam,admin,{
    teamId:inactiveTeamId,active:false,precondition:pre(1n),
  });
  const inactivePreview=(await fixtureRpc(dispatch,routing.previewCaseRouting,admin,{caseId:inactiveCase})).body;
  assert.equal(inactivePreview.selectedMemberEmail,undefined);
  assert.ok(inactivePreview.candidates.every(candidate=>
    candidate.exclusionReason===RoutingExclusionReason.TEAM_INACTIVE));
  assert.equal((await fixtureRpcError(dispatch,routing.dispatchCaseRouting,admin,{
    caseId:inactiveCase,expectedPolicyVersion:1n,precondition:pre(1n),
  })).status,409);

  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_decisions WHERE tenant=? AND case_id=?",tenantId,targetCase))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=? AND kind='assign'",tenantId,targetCase))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_receipts WHERE tenant=? AND resource_id=? AND resource_kind='case'",tenantId,targetCase))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.routing.dispatch'",tenantId,targetCase))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_receipts WHERE tenant=? AND resource_kind='skill'",tenantId))[0]?.n,4);
  const retiredSkill=(await fixtureRpc(dispatch,routing.saveSupportSkill,admin,{
    skillId:returnsSkill,name:"Retired routing skill",description:"Inactive catalogue read regression",
    active:false,precondition:pre(1n),
  })).body.skill;
  assert.equal(retiredSkill?.version,2n);
  assert.equal(retiredSkill?.active,false);
  const auditBeforeList=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantId);
  const listSkills=async(includeInactive:boolean)=>collectPages<import("../../../../packages/client/gen/crm/support/v2/routing_pb.js").SupportSkill>(async pageToken=>{
    const body=(await fixtureRpc(dispatch,routing.listSupportSkills,viewer,{
      page:{pageSize:1,...(pageToken?{pageToken}:{})},includeInactive,
    })).body;
    const nextPageToken=body.pageInfo?.nextPageToken;
    return {items:body.skills,...(nextPageToken?{nextPageToken}:{})};
  });
  const allSkills=await listSkills(true),activeSkills=await listSkills(false);
  assert.equal(allSkills.find(skill=>skill.skillId===returnsSkill)?.version,2n);
  assert.equal(allSkills.find(skill=>skill.skillId===returnsSkill)?.active,false);
  assert.deepEqual(activeSkills.map(skill=>skill.skillId),allSkills.filter(skill=>skill.active).map(skill=>skill.skillId));
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantId),auditBeforeList);
  // AR13: a member who actually loses current assignment eligibility
  // is different from a merely inactive routing profile. Keep the existing
  // Case history, explicitly reassign it, and restore the member afterwards.
  const unavailable={email:first,active:false,precondition:pre(1n)};
  const membershipChange=(await fixtureRpc(dispatch,member.updateMember,admin,unavailable)).body;
  assert.equal(membershipChange.member?.active,false);
  assert.equal(membershipChange.member?.version,2n);
  assert.ok(membershipChange.receipt?.requestId);
  const inactiveMemberProof=(await fixtureRpc(dispatch,member.getMember,viewer,{email:first,
    receiptIdempotencyKey:unavailable.precondition.idempotencyKey})).body;
  assert.equal(inactiveMemberProof.confirmedMutation?.originalRequestId,membershipChange.receipt.requestId);
  const missingOwner=(await fixtureRpc(dispatch,routing.getQueueWorkload,viewer,{queueId})).body.candidates.find(candidate=>candidate.memberEmail===first);
  assert.equal(missingOwner?.eligible,false);
  assert.equal(missingOwner?.exclusionReason,RoutingExclusionReason.MEMBER_INACTIVE);
  const stillAssigned=(await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:manualOverCapacity})).body.case;
  assert.equal(stillAssigned?.assigneeIdentity,first);
  assert.equal(stillAssigned?.version,3n);
  const replacement={caseId:manualOverCapacity,queueId,assigneeIdentity:second,precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,cases.assignCase,admin,{...replacement,assigneeIdentity:first})).status,400);
  const replaced=(await fixtureRpc(dispatch,cases.assignCase,admin,replacement)).body;
  assert.equal(replaced.case?.assigneeIdentity,second);
  assert.equal(replaced.case?.version,4n);
  assert.ok(replaced.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,cases.assignCase,admin,replacement)).body.receipt?.replayed,true);
  const replacementProof=(await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:manualOverCapacity,
    receiptIdempotencyKey:replacement.precondition.idempotencyKey})).body;
  assert.equal(replacementProof.confirmedMutation?.originalRequestId,replaced.receipt.requestId);
  assert.deepEqual(replacementProof.case,replaced.case);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=?",
    tenant,manualOverCapacity,replaced.receipt.requestId),[{n:1}]);
  const restored=(await fixtureRpc(dispatch,member.updateMember,admin,{email:first,active:true,precondition:pre(2n)})).body.member;
  assert.equal(restored?.active,true);
  assert.equal(restored?.version,3n);
  assert.deepEqual((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:manualOverCapacity})).body.case,replaced.case,
    "Restoring staff access must not silently undo an original Case assignment");
  console.log(JSON.stringify({event:"crm.native.ar13-inactive-member-reassignment",result:"PASS",
    actual_membership_revocation:true,original_case_reassignment:true,receipt_replay:true,restoration_preserves_assignment:true}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.service-routing.native",result:"PASS",
    deterministic_selection:true,version_pinned_skills:true,profile_capacity:true,
    eligibility_explanations:true,tenant_isolation:true,capacity_race:true,
    atomic_rollback_retry:true,manual_assignment_unchanged:true,
    immutable_decision_receipts_audit:true,inactive_profile_and_skill_paged_filters:true}));
}

type BrowserFixture={
  page:Page;
  sql:BrowserSql;
  tenantA:string;
  caseId:string;
  queueId:string;
  adminIdentity:string;
  runId:string;
  reloadDocument:()=>Promise<unknown>;
  checkpoint:(name:string)=>void;
  assertMutation:(response:Response,operation:string)=>Promise<void>;
};

export async function verifyBrowserServiceRouting({
  page,sql,tenantA,caseId,queueId,adminIdentity,runId,reloadDocument,checkpoint,assertMutation,
}:BrowserFixture){
  const mutate=async(button:Locator,method:Parameters<typeof fixtureRpcPath>[0],profileVersion?:bigint)=>{
    const pending=page.waitForResponse(response=>
      new URL(response.url()).pathname===fixtureRpcPath(method)&&response.request().method()==="POST");
    await button.click();
    const response=await pending;
    if(profileVersion!==undefined){
      const bytes=response.request().postDataBuffer();assert.ok(bytes);
      const input=fromBinary(routing.setMemberRoutingProfile.input,bytes);
      console.log(JSON.stringify({event:"crm.browser-routing-profile-cas",expected_version:profileVersion.toString(),
        sent_version:input.precondition?.expectedVersion?.toString()??"missing",same_member:input.memberEmail===adminIdentity,status:response.status()}));
      assert.equal(input.memberEmail,adminIdentity);
      assert.equal(input.precondition?.expectedVersion,profileVersion);
    }
    await assertMutation(response,method.name);
    await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
  };
  await expect(page.getByRole("heading",{name:"Навыки и маршрутизация",exact:true})).toBeVisible();
  const skillId="browser-routing-"+runId;
  await page.getByLabel("ID навыка",{exact:true}).fill(skillId);
  await page.getByLabel("Название навыка",{exact:true}).fill("Browser billing skill");
  await page.getByLabel("Описание навыка",{exact:true}).fill("Browser routing acceptance");
  await mutate(page.getByRole("button",{name:"Сохранить навык",exact:true}),routing.saveSupportSkill);

  const profileForm=page.getByRole("form",{name:"Настроить профиль маршрутизации сотрудника"});
  await profileForm.getByLabel("Сотрудник",{exact:true}).selectOption(adminIdentity);
  await profileForm.getByLabel("Навыки сотрудника",{exact:true}).selectOption(skillId);
  await profileForm.getByLabel("Максимум открытых обращений",{exact:true}).fill("5");
  await mutate(profileForm.getByRole("button",{name:"Сохранить профиль",exact:true}),routing.setMemberRoutingProfile);

  await page.getByLabel("Очередь маршрутизации",{exact:true}).selectOption(queueId);
  const policyForm=page.getByRole("form",{name:"Настроить политику очереди"});
  await policyForm.getByLabel("Обязательные навыки",{exact:true}).selectOption(skillId);
  await mutate(policyForm.getByRole("button",{name:"Сохранить политику",exact:true}),routing.saveQueueRoutingPolicy);

  await page.getByRole("button",{name:"Рассчитать маршрут",exact:true}).click();
  await expect(page.getByText("Предлагаемый исполнитель: "+adminIdentity,{exact:true})).toBeVisible();
  await mutate(page.getByRole("button",{name:"Назначить автоматически",exact:true}),routing.dispatchCaseRouting);
  await reloadDocument();
  await expect(page.getByRole("heading",{name:"История автоматической маршрутизации",exact:true})).toBeVisible();
  await expect(page.getByText("v8 · "+adminIdentity,{exact:true})).toBeVisible();

  const row=(await sql("SELECT assignee,version FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0];
  assert.deepEqual(row,{assignee:adminIdentity,version:8});
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_decisions WHERE tenant=? AND case_id=?",tenantA,caseId))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=?",tenantA,caseId))[0]?.n,8);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_receipts WHERE tenant=? AND resource_id=?",tenantA,caseId))[0]?.n,8);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.routing.dispatch'",tenantA,caseId))[0]?.n,1);
  // The W9B browser scenario already committed two public replies (staff and
  // customer) and one manual service decision. All three are independently
  // audited against the same case, without incrementing its lifecycle version.
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.case.public_reply'",tenantA,caseId))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.case.service_exception'",tenantA,caseId))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?",tenantA,caseId))[0]?.n,12);
  checkpoint("service-routing-skills-profiles-policy-preview-dispatch-history-reload");

  // A temporary routing-profile deactivation is a real owner action,
  // not a simulated absence or an implicit change of Case ownership.
  await profileForm.getByLabel("Сотрудник",{exact:true}).selectOption(adminIdentity);
  await expect(profileForm.getByText("Версия профиля: 1",{exact:true})).toBeVisible();
  await profileForm.getByLabel("Активность",{exact:true}).selectOption("false");
  await mutate(profileForm.getByRole("button",{name:"Сохранить профиль",exact:true}),routing.setMemberRoutingProfile,1n);
  checkpoint("W10C supervisor disabled routing profile version 2 committed");
  const team=(await sql("SELECT team_id FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0]?.team_id;
  assert.equal(typeof team,"string");
  const sourceUrl=page.url();
  const exceptionsUrl=new URL(sourceUrl);
  exceptionsUrl.hash="workday?teamId="+encodeURIComponent(String(team))+"&view=exceptions";
  const before=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
  await page.goto(exceptionsUrl.toString());
  const exceptions=page.getByRole("region",{name:"Обращения и SLA",exact:true});
  const exception=exceptions.getByRole("listitem").filter({has:page.locator('a[href="#service?caseId='+encodeURIComponent(caseId)+'"]')});
  await expect(exception.getByText(/Профиль маршрутизации ответственного отключён/)).toBeVisible();
  await reloadDocument();
  await expect(exception.getByText(/Профиль маршрутизации ответственного отключён/)).toBeVisible();
  const workloadRpc="**"+fixtureRpcPath(routing.getQueueWorkload);
  const refreshExceptions=exceptions.getByRole("button",{name:"Обновить: Обращения и SLA",exact:true});
  await page.route(workloadRpc,route=>route.abort());
  await refreshExceptions.click();
  await expect(exception.getByText(/Нагрузка сотрудника не подтверждена/)).toBeVisible();
  await expect(exceptions.getByText(/Неполные сведения:/)).toBeVisible();
  await expect(exception.getByText(/Профиль маршрутизации ответственного отключён/)).toHaveCount(0);
  await page.unroute(workloadRpc);
  await refreshExceptions.click();
  await expect(exception.getByText(/Профиль маршрутизации ответственного отключён/)).toBeVisible();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),before);
  await exception.getByRole("link").click();
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  await profileForm.getByLabel("Сотрудник",{exact:true}).selectOption(adminIdentity);
  await expect(profileForm.getByText("Версия профиля: 2",{exact:true})).toBeVisible();
  await expect(profileForm.getByLabel("Активность",{exact:true})).toHaveValue("false");
  checkpoint("W10C supervisor returned to confirmed inactive profile version 2");
  await profileForm.getByLabel("Активность",{exact:true}).selectOption("true");
  await profileForm.getByLabel("Навыки сотрудника",{exact:true}).selectOption([]);
  await mutate(profileForm.getByRole("button",{name:"Сохранить профиль",exact:true}),routing.setMemberRoutingProfile,2n);
  await page.goto(exceptionsUrl.toString());
  const skillAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
  await expect(exception.getByText(/У ответственного отсутствует обязательный навык/)).toBeVisible();
  await reloadDocument();
  await expect(exception.getByText(/У ответственного отсутствует обязательный навык/)).toBeVisible();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),skillAudit);
  await exception.getByRole("link").click();
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  await profileForm.getByLabel("Сотрудник",{exact:true}).selectOption(adminIdentity);
  await expect(profileForm.getByText("Версия профиля: 3",{exact:true})).toBeVisible();
  await profileForm.getByLabel("Навыки сотрудника",{exact:true}).selectOption(skillId);
  await mutate(profileForm.getByRole("button",{name:"Сохранить профиль",exact:true}),routing.setMemberRoutingProfile,3n);
  await page.goto(exceptionsUrl.toString());
  await expect(exceptions.getByRole("button",{name:"Обновить: Обращения и SLA",exact:true})).toBeEnabled();
  await expect(exceptions.getByText(/Проверено исходных записей на странице:/)).toBeVisible();
  await expect(exception.getByText(/Профиль маршрутизации ответственного отключён/)).toHaveCount(0);
  await expect(exception.getByText(/У ответственного отсутствует обязательный навык/)).toHaveCount(0);
  assert.deepEqual((await sql("SELECT assignee,version FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0],row);
  await page.goto(sourceUrl);
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  checkpoint("W10C supervisor routing profile, missing required skill, failed workload read, reload and recovery without Case mutation");
}

export async function verifyBrowserServiceRoutingViewer(page:Page){
  await expect(page.getByRole("heading",{name:"Навыки и маршрутизация",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Рассчитать маршрут",exact:true})).toBeVisible();
  for(const name of ["Сохранить навык","Сохранить профиль","Сохранить политику","Назначить автоматически"]){
    await expect(page.getByRole("button",{name,exact:true})).toHaveCount(0);
  }
  await expect(page.getByRole("heading",{name:"История автоматической маршрутизации",exact:true})).toBeVisible();
}
