import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import type {BrowserSql} from "./browser-boundaries.mts";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {
  DataQualityDefinitionService,DataQualityEvaluationService,DataQualityFindingService,
  DataQualityFindingStatus,PartyCompletenessSemanticVersion,
  PartyQualityEvaluatorSemanticVersion,QualitySeverity
} from "../../../../packages/client/gen/crm/data_quality/v3/quality_pb.js";
import {MemberRole} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture = {
  dispatch:RpcDispatch;
  sql:(query:string,...params:(string|number|null)[])=>Promise<Record<string,unknown>[]>;
  admin:string;viewer:string;tenantB:string;knownService:string;
  jwt:(email:string)=>string;
};

export async function verifyDataQualityStewardship({
  dispatch,sql,admin,viewer,tenantB,knownService,jwt
}:Fixture) {
  const party=PartyService.method;
  const member=MemberService.method;
  const definition=DataQualityDefinitionService.method;
  const evaluation=DataQualityEvaluationService.method;
  const finding=DataQualityFindingService.method;
  const unique=(prefix:string)=>prefix+"-"+randomUUID();
  const id=unique("dq-stewardship-party");
  const ruleKey="party.name.minimum.3bytes";
  const placeholderRuleKey="party.name.placeholder";
  const creation={partyId:id,kind:PartyKind.PERSON,displayName:"A",
    precondition:{idempotencyKey:unique("dq-party-create")}};
  const created=await fixtureRpc(dispatch,party.createParty,admin,creation);
  assert.equal(created.body.party?.version,1n);
  assert.equal(created.body.party?.displayName,"A");
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,viewer,{}))
    .body.ruleSetVersion,undefined,"a tenant without rules returns an empty latest projection");
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyCompletenessProfileVersion,viewer,{}))
    .body.completenessProfileVersion,undefined,"a tenant without a profile returns an empty latest projection");
  assert.equal((await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{partyId:id}))
    .body.evaluationJob,undefined,"a Party with no saved evaluation returns an empty read projection");

  const adminMember=await fixtureRpc(dispatch,member.getMyMembership,admin,{});
  const viewerMember=await fixtureRpc(dispatch,member.getMyMembership,viewer,{});
  const foreignMember=await fixtureRpc(dispatch,member.getMyMembership,tenantB,{});
  const adminEmail=adminMember.body.member?.email??"";
  const viewerEmail=viewerMember.body.member?.email??"";
  const foreignEmail=foreignMember.body.member?.email??"";
  assert.ok(adminEmail.includes("@"));
  assert.ok(viewerEmail.includes("@"));
  assert.ok(foreignEmail.includes("@"));

  const secondAdminEmail=`${unique("dq-steward")}@example.test`;
  const inactiveAdminEmail=`${unique("dq-inactive")}@example.test`;
  const secondAdminCreated=await fixtureRpc(dispatch,member.provisionMember,admin,{
    email:secondAdminEmail,role:MemberRole.ADMIN,
    precondition:{idempotencyKey:unique("dq-provision-steward")}
  });
  assert.equal(secondAdminCreated.body.member?.active,true);
  const secondAdmin=jwt(secondAdminEmail);
  assert.equal((await fixtureRpc(dispatch,member.getMyMembership,secondAdmin,{})).body.member?.role,MemberRole.ADMIN);
  const inactiveCreated=await fixtureRpc(dispatch,member.provisionMember,admin,{
    email:inactiveAdminEmail,role:MemberRole.ADMIN,
    precondition:{idempotencyKey:unique("dq-provision-inactive")}
  });
  const inactiveUpdated=await fixtureRpc(dispatch,member.updateMember,admin,{
    email:inactiveAdminEmail,active:false,
    precondition:{idempotencyKey:unique("dq-deactivate-inactive"),expectedVersion:inactiveCreated.body.member!.version}
  });
  assert.equal(inactiveUpdated.body.member?.active,false);

  const ruleDefinition={
    evaluatorSemanticVersion:PartyQualityEvaluatorSemanticVersion.V1,
    rules:[
      {ruleKey,severity:QualitySeverity.WARNING,
        evaluator:{case:"displayNameMinUtf8Bytes" as const,value:{minimumUtf8Bytes:3}},
        title:"Название не короче трёх байт",
        remediationGuidance:"Уточните настоящее название участника."},
      {ruleKey:placeholderRuleKey,severity:QualitySeverity.WARNING,
        evaluator:{case:"displayNamePlaceholderExactAsciiCasefold" as const,
          value:{placeholderTokens:["unknown","n/a","tbd"]}},
        title:"Название не является заглушкой",
        remediationGuidance:"Замените служебную заглушку на настоящее название."}
    ]
  };
  const publishRulesInput={definition:ruleDefinition,
    precondition:{idempotencyKey:unique("dq-publish-rules")}};
  const publishedRules=await fixtureRpc(dispatch,definition.publishPartyRuleSetVersion,admin,publishRulesInput);
  const rulesRef=publishedRules.body.ruleSetVersion?.ruleSetVersionRef;
  assert.ok(rulesRef?.ruleSetVersionId);
  assert.equal(publishedRules.body.receipt?.resourceVersion,1n);
  const rulesId=rulesRef.ruleSetVersionId;
  const ruleReplay=await fixtureRpc(dispatch,definition.publishPartyRuleSetVersion,admin,publishRulesInput);
  assert.equal(ruleReplay.body.receipt?.replayed,true);
  assert.equal(ruleReplay.body.ruleSetVersion?.ruleSetVersionRef?.ruleSetVersionId,rulesId);
  const duplicateRuleKey=unique("dq-publish-same-rules");
  const duplicateVersion=await fixtureRpc(dispatch,definition.publishPartyRuleSetVersion,admin,{
    definition:ruleDefinition,precondition:{idempotencyKey:duplicateRuleKey}}
  );
  assert.equal(duplicateVersion.body.ruleSetVersion?.ruleSetVersionRef?.ruleSetVersionId,rulesId);
  assert.equal(duplicateVersion.body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,viewer,{
    receiptIdempotencyKey:duplicateRuleKey
  })).body.confirmedMutation?.originalRequestId,publishedRules.body.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,definition.publishPartyRuleSetVersion,admin,{
    definition:{
      ...ruleDefinition,
      rules:ruleDefinition.rules.map(rule=>({...rule,title:rule.title+" (changed)"}))
    },
    precondition:publishRulesInput.precondition
  })).status,409);

  const profileDefinition={
    completenessSemanticVersion:PartyCompletenessSemanticVersion.V1,
    ruleSetVersionRef:{ruleSetVersionId:rulesId},
    components:[
      {componentKey:"party.name.minimum",ruleKey,weightBasisPoints:5000},
      {componentKey:"party.name.not_placeholder",ruleKey:placeholderRuleKey,weightBasisPoints:5000}
    ]
  };
  const publishProfileInput={definition:profileDefinition,
    precondition:{idempotencyKey:unique("dq-publish-profile")}};
  const publishedProfile=await fixtureRpc(dispatch,definition.publishPartyCompletenessProfileVersion,admin,publishProfileInput);
  const profileId=publishedProfile.body.completenessProfileVersion?.completenessProfileVersionRef?.completenessProfileVersionId??"";
  assert.ok(profileId);
  assert.equal(publishedProfile.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,admin,{}))
    .body.ruleSetVersion?.ruleSetVersionRef?.ruleSetVersionId,rulesId);
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyCompletenessProfileVersion,admin,{}))
    .body.completenessProfileVersion?.completenessProfileVersionRef?.completenessProfileVersionId,profileId);
  assert.equal((await fixtureRpcError(dispatch,definition.getPartyRuleSetVersion,tenantB,{
    ruleSetVersionRef:rulesRef
  })).status,404);

  const evalInput=(version:bigint,key:string)=>({
    partyId:id,ruleSetVersionRef:rulesRef!,
    completenessProfileVersionRef:{completenessProfileVersionId:profileId},
    expectedPartyResourceVersion:version,
    precondition:{idempotencyKey:key}
  });
  const firstKey=unique("dq-evaluate-first");
  const raceKey=unique("dq-evaluate-race");
  const parallel=await Promise.all([
    fixtureRpc(dispatch,evaluation.requestPartyEvaluation,admin,evalInput(1n,firstKey)),
    fixtureRpc(dispatch,evaluation.requestPartyEvaluation,admin,evalInput(1n,raceKey))
  ]);
  const firstJobId=parallel[0].body.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
  assert.ok(firstJobId);
  assert.equal(parallel[1].body.evaluationJob?.evaluationJobRef?.evaluationJobId,firstJobId);
  assert.ok(parallel.some(result=>result.body.receipt?.replayed));
  const latestInitialJob=await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{partyId:id});
  assert.equal(latestInitialJob.body.evaluationJob?.evaluationJobRef?.evaluationJobId,firstJobId,
    "Party-scoped read restores the latest saved evaluation after a browser reload");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_evaluation_jobs WHERE tenant='tenant-a' AND party_id=?",id))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_rule_outcomes WHERE tenant='tenant-a' AND job_id=?",firstJobId))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_findings WHERE tenant='tenant-a' AND party_id=?",id))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_finding_observations WHERE tenant='tenant-a' AND finding_id IN (SELECT id FROM crm_data_quality_findings WHERE tenant='tenant-a' AND party_id=?)",id))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant='tenant-a' AND operation='request_evaluation'"))[0]?.n,2,
    "parallel evaluation creates a durable receipt alias for each idempotency key");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action='data_quality.evaluation.complete'"))[0]?.n,1,
    "parallel evaluation of the same Party version creates one audit event");

  const completeness=await fixtureRpc(dispatch,evaluation.getPartyCompletenessResult,viewer,{
    evaluationJobRef:{evaluationJobId:firstJobId}
  });
  assert.equal(completeness.body.completenessResult?.scoreBasisPoints,5000);
  assert.equal(completeness.body.completenessResult?.evaluatedPartyResourceVersion,1n);
  const completenessAdmin=await fixtureRpc(dispatch,evaluation.getPartyCompletenessResult,admin,{
    evaluationJobRef:{evaluationJobId:firstJobId}
  });
  assert.deepEqual(completeness.body.completenessResult,completenessAdmin.body.completenessResult,
    "viewer and admin have identical completeness projections");
  const job=await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,admin,{
    evaluationJobRef:{evaluationJobId:firstJobId},partyId:id
  });
  assert.equal(job.body.evaluationJob?.status,3);
  assert.equal(job.body.evaluationJob?.failedRules,1);
  assert.equal((await fixtureRpcError(dispatch,evaluation.getPartyEvaluationJob,viewer,{
    evaluationJobRef:{evaluationJobId:firstJobId},partyId:unique("dq-wrong-party-scope")
  })).status,404,"evaluation job reads remain bound to the requested Party");
  const beforeReadAudits=(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n;
  const ruleCommitProof=await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,viewer,{
    receiptIdempotencyKey:duplicateRuleKey
  });
  assert.equal(ruleCommitProof.body.confirmedMutation?.resourceVersion,1n);
  const profileCommitProof=await fixtureRpc(dispatch,definition.getLatestPartyCompletenessProfileVersion,viewer,{
    receiptIdempotencyKey:publishProfileInput.precondition.idempotencyKey
  });
  assert.equal(profileCommitProof.body.confirmedMutation?.resourceVersion,1n);
  const evaluationCommitProof=await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{
    partyId:id,receiptIdempotencyKey:raceKey
  });
  assert.equal(evaluationCommitProof.body.evaluationJob?.evaluationJobRef?.evaluationJobId,firstJobId);
  assert.equal(evaluationCommitProof.body.confirmedMutation?.resourceVersion,1n);
  assert.ok(evaluationCommitProof.body.confirmedMutation?.originalRequestId);
  const wrongEvaluationReceipt=await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{
    partyId:unique("dq-wrong-receipt-party"),receiptIdempotencyKey:raceKey
  });
  assert.equal(wrongEvaluationReceipt.body.confirmedMutation,undefined,
    "receipt evidence cannot be replayed against a different Party identity");
  const byPartyAdmin=await fixtureRpc(dispatch,finding.listDataQualityFindingsByParty,admin,{
    partyId:id,page:{pageSize:10,pageToken:""}
  });
  const byPartyViewer=await fixtureRpc(dispatch,finding.listDataQualityFindingsByParty,viewer,{
    partyId:id,page:{pageSize:10,pageToken:""}
  });
  assert.deepEqual(byPartyViewer.body.findings,byPartyAdmin.body.findings,
    "viewer and admin have identical Data Quality read projections");
  assert.equal(byPartyAdmin.body.findings.length,1);
  const initialFinding=byPartyAdmin.body.findings[0]!;
  assert.equal(initialFinding.finding?.status,DataQualityFindingStatus.OPEN);
  const initialObservationId=initialFinding.currentObservation?.findingObservationRef?.findingObservationId??"";
  assert.ok(initialObservationId);
  assert.equal((await fixtureRpc(dispatch,finding.getDataQualityFinding,viewer,{
    findingRef:initialFinding.finding!.findingRef!
  })).body.finding?.currentObservation?.findingObservationRef?.findingObservationId,initialObservationId);
  const ruleSetAdminRead=await fixtureRpc(dispatch,definition.getPartyRuleSetVersion,admin,{ruleSetVersionRef:rulesRef});
  const ruleSetViewerRead=await fixtureRpc(dispatch,definition.getPartyRuleSetVersion,viewer,{ruleSetVersionRef:rulesRef});
  assert.deepEqual(ruleSetViewerRead.body.ruleSetVersion,ruleSetAdminRead.body.ruleSetVersion,
    "viewer and admin have identical versioned rule-set projections");
  const profileRef=publishedProfile.body.completenessProfileVersion!.completenessProfileVersionRef!;
  const profileAdminRead=await fixtureRpc(dispatch,definition.getPartyCompletenessProfileVersion,admin,{
    completenessProfileVersionRef:profileRef
  });
  const profileViewerRead=await fixtureRpc(dispatch,definition.getPartyCompletenessProfileVersion,viewer,{
    completenessProfileVersionRef:profileRef
  });
  assert.deepEqual(profileViewerRead.body.completenessProfileVersion,profileAdminRead.body.completenessProfileVersion,
    "viewer and admin have identical completeness-profile projections");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n,
    beforeReadAudits,"all Data Quality reads are audit-free");

  const findingRef=initialFinding.finding!.findingRef!;
  const version=initialFinding.finding!.resourceVersion;
  const invalidAssignee=(email:string)=>fixtureRpcError(dispatch,finding.assignDataQualityFinding,admin,{
    findingRef,assignedActorId:email,
    precondition:{idempotencyKey:unique("dq-invalid-assignee"),expectedVersion:version}
  });
  assert.equal((await invalidAssignee(viewerEmail)).status,403,"viewer is never a steward");
  assert.equal((await invalidAssignee(foreignEmail)).status,403,"foreign tenant staff cannot be a steward");
  assert.equal((await invalidAssignee(inactiveAdminEmail)).status,403,"inactive Admin cannot be a steward");
  assert.equal((await invalidAssignee("service:ci-fixture.access")).status,403,"service identity cannot be a steward");
  assert.equal((await sql("SELECT version FROM crm_data_quality_findings WHERE tenant='tenant-a' AND id=?",
    findingRef.findingId))[0]?.version,1,"rejected assignment leaves the finding unchanged");

  const assignInput={findingRef,assignedActorId:adminEmail,
    precondition:{idempotencyKey:unique("dq-assign-first"),expectedVersion:version}};
  const parallelAssignments=await Promise.all([
    fixtureRpc(dispatch,finding.assignDataQualityFinding,admin,assignInput),
    fixtureRpc(dispatch,finding.assignDataQualityFinding,admin,assignInput)
  ]);
  assert.ok(parallelAssignments.every(result=>result.body.finding?.assignedActorId===adminEmail),
    "concurrent identical assignment requests return the same committed steward");
  assert.ok(parallelAssignments.every(result=>result.body.finding?.resourceVersion===2n),
    "concurrent idempotent assignment never reports a phantom CAS version");
  assert.ok(parallelAssignments.some(result=>result.body.receipt?.replayed===true),
    "the losing concurrent request reconciles the original idempotency receipt");
  assert.equal(Number((await sql(
    "SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant='tenant-a' AND key=?",
    assignInput.precondition.idempotencyKey
  ))[0]?.n),1,"parallel assignment creates exactly one receipt");
  assert.equal((await fixtureRpcError(dispatch,finding.assignDataQualityFinding,admin,{
    findingRef,assignedActorId:secondAdminEmail,
    precondition:{idempotencyKey:assignInput.precondition.idempotencyKey,expectedVersion:version}
  })).status,409,"reusing an assignment key with a different payload is a stable idempotency conflict");
  const reassigned=await fixtureRpc(dispatch,finding.assignDataQualityFinding,admin,{
    findingRef,assignedActorId:secondAdminEmail,
    precondition:{idempotencyKey:unique("dq-reassign"),expectedVersion:2n}
  });
  assert.equal(reassigned.body.finding?.assignedActorId,secondAdminEmail);
  assert.equal(reassigned.body.finding?.resourceVersion,3n);
  assert.equal((await fixtureRpcError(dispatch,finding.assignDataQualityFinding,secondAdmin,assignInput)).status,403,
    "another Admin cannot replay an assignment receipt created by the original Admin");
  const currentObservationRef=initialFinding.currentObservation!.findingObservationRef!;
  const wrongSteward=await fixtureRpcError(dispatch,finding.acknowledgeDataQualityFinding,admin,{
    findingRef,expectedCurrentObservationRef:currentObservationRef,
    precondition:{idempotencyKey:unique("dq-wrong-steward"),expectedVersion:3n}
  });
  assert.equal(wrongSteward.status,403,"an Admin cannot acknowledge for another assigned Admin");
  const viewerSteward=await fixtureRpcError(dispatch,finding.acknowledgeDataQualityFinding,viewer,{
    findingRef,expectedCurrentObservationRef:currentObservationRef,
    precondition:{idempotencyKey:unique("dq-viewer-steward"),expectedVersion:3n}
  });
  assert.equal(viewerSteward.status,403);
  const serviceSteward=await fixtureRpcError(dispatch,finding.acknowledgeDataQualityFinding,knownService,{
    findingRef,expectedCurrentObservationRef:currentObservationRef,
    precondition:{idempotencyKey:unique("dq-service-steward"),expectedVersion:3n}
  });
  assert.equal(serviceSteward.status,403,"service principal cannot acknowledge a finding");
  const acknowledgeInput={
    findingRef,expectedCurrentObservationRef:currentObservationRef,
    precondition:{idempotencyKey:unique("dq-acknowledge"),expectedVersion:3n}
  };
  const acknowledged=await fixtureRpc(dispatch,finding.acknowledgeDataQualityFinding,secondAdmin,acknowledgeInput);
  assert.equal(acknowledged.body.finding?.status,DataQualityFindingStatus.ACKNOWLEDGED);
  assert.equal(acknowledged.body.finding?.resourceVersion,4n);
  assert.equal((await fixtureRpcError(dispatch,finding.acknowledgeDataQualityFinding,admin,acknowledgeInput)).status,403,
    "another Admin cannot replay an acknowledgement committed by the assigned steward");

  const invalidWaiver=await fixtureRpcError(dispatch,finding.waiveDataQualityFinding,secondAdmin,{
    findingRef,expectedCurrentObservationRef:currentObservationRef,reason:"   ",
    precondition:{idempotencyKey:unique("dq-waive-invalid"),expectedVersion:4n}
  });
  assert.equal(invalidWaiver.status,400,"waiver requires a non-empty canonical reason");
  assert.equal((await sql("SELECT version FROM crm_data_quality_findings WHERE tenant='tenant-a' AND id=?",
    findingRef.findingId))[0]?.version,4,"invalid waiver leaves finding unchanged");
  const beforeFailureState=await sql("SELECT state,version FROM crm_data_quality_findings WHERE tenant='tenant-a' AND id=?",
    findingRef.findingId);
  const beforeFailureReceipts=(await sql("SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant='tenant-a'"))[0]?.n;
  const beforeFailureAudits=(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n;
  const failTrigger="fixture_fail_dq_waive_"+randomUUID().replaceAll("-","");
  await sql("CREATE TRIGGER "+failTrigger+" BEFORE INSERT ON crm_data_quality_receipts WHEN NEW.operation='waive' BEGIN SELECT RAISE(ABORT,'FIXTURE_FORCED_DATA_QUALITY_WRITE_FAILURE'); END");
  const waiveInput={
    findingRef,expectedCurrentObservationRef:currentObservationRef,reason:"Подтверждённое исключение",
    precondition:{idempotencyKey:unique("dq-waive-atomic"),expectedVersion:4n}
  };
  try {
    const failed=await fixtureRpcError(dispatch,finding.waiveDataQualityFinding,secondAdmin,waiveInput);
    assert.ok(failed.status>=400,"forced D1 receipt failure must reject waiver");
    assert.deepEqual(await sql("SELECT state,version FROM crm_data_quality_findings WHERE tenant='tenant-a' AND id=?",
      findingRef.findingId),beforeFailureState,"failed receipt trigger rolls back finding state");
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant='tenant-a'"))[0]?.n,beforeFailureReceipts);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n,beforeFailureAudits);
  } finally {
    await sql("DROP TRIGGER "+failTrigger);
  }
  const waived=await fixtureRpc(dispatch,finding.waiveDataQualityFinding,secondAdmin,waiveInput);
  assert.equal(waived.body.finding?.status,DataQualityFindingStatus.WAIVED);
  assert.equal(waived.body.finding?.waiverReason,"Подтверждённое исключение");
  assert.equal(waived.body.finding?.resourceVersion,5n);
  const waiverReplay=await fixtureRpc(dispatch,finding.waiveDataQualityFinding,secondAdmin,waiveInput);
  assert.equal(waiverReplay.body.receipt?.replayed,true);
  assert.equal(waiverReplay.body.receipt?.resourceVersion,5n);
  assert.equal((await fixtureRpcError(dispatch,finding.waiveDataQualityFinding,admin,waiveInput)).status,403,
    "another Admin cannot replay a waiver committed by the assigned steward");
  const beforeWaiverProofAudits=(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n;
  const waiverCommitProof=await fixtureRpc(dispatch,finding.getDataQualityFinding,viewer,{
    findingRef,receiptIdempotencyKey:waiveInput.precondition.idempotencyKey
  });
  assert.equal(waiverCommitProof.body.confirmedMutation?.resourceVersion,5n);
  assert.equal(waiverCommitProof.body.confirmedMutation?.originalRequestId,waived.body.receipt?.originalRequestId);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'data_quality.%'"))[0]?.n,
    beforeWaiverProofAudits,"receipt reconciliation reads never write audit");

  const updateB=await fixtureRpc(dispatch,party.updateParty,admin,{
    partyId:id,displayName:"B",
    precondition:{idempotencyKey:unique("dq-party-version-2"),expectedVersion:1n}
  });
  assert.equal(updateB.body.party?.version,2n);
  const stalePartyEvaluation=await fixtureRpcError(dispatch,evaluation.requestPartyEvaluation,admin,
    evalInput(1n,unique("dq-stale-party-evaluation")));
  assert.equal(stalePartyEvaluation.status,409,"evaluation cannot run against a stale Party version");
  const evalB=await fixtureRpc(dispatch,evaluation.requestPartyEvaluation,admin,evalInput(2n,unique("dq-evaluate-v2")));
  const jobB=evalB.body.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
  assert.ok(jobB&&jobB!==firstJobId);
  assert.equal((await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{partyId:id}))
    .body.evaluationJob?.evaluationJobRef?.evaluationJobId,jobB,
    "latest Party-scoped evaluation advances when the Party version is reevaluated");
  const afterB=await fixtureRpc(dispatch,finding.getDataQualityFinding,secondAdmin,{findingRef});
  assert.equal(afterB.body.finding?.finding?.status,DataQualityFindingStatus.OPEN,
    "a new failed Party version reopens the same finding");
  assert.equal(afterB.body.finding?.finding?.assignedActorId,secondAdminEmail,
    "new observation preserves existing steward assignment");
  assert.equal(afterB.body.finding?.finding?.waiverReason,undefined,
    "new failed observation clears prior waiver");
  const observationB=afterB.body.finding?.currentObservation?.findingObservationRef?.findingObservationId??"";
  assert.ok(observationB&&observationB!==initialObservationId);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_findings WHERE tenant='tenant-a' AND party_id=?",id))[0]?.n,1,
    "same rule and Party retains one stable finding identity");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_finding_observations WHERE tenant='tenant-a' AND finding_id=?",
    findingRef.findingId))[0]?.n,2,"new Party version appends a new observation to the same finding");
  const staleObservationId=unique("dq-stale-observation-write");
  let staleObservationWriteRejected=false;
  try {
    await sql(
      "INSERT INTO crm_data_quality_finding_observations(tenant,finding_id,id,party_version,state,request_id,actor) VALUES(?,?,?,?,?,?,?)",
      "tenant-a",findingRef.findingId,staleObservationId,99,"{}",unique("dq-stale-observation-request"),adminEmail
    );
  } catch {
    staleObservationWriteRejected=true;
  }
  assert.ok(staleObservationWriteRejected,
    "D1 rejects a stale observation that no longer matches the finding's current observation");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_finding_observations WHERE tenant='tenant-a' AND finding_id=?",
    findingRef.findingId))[0]?.n,2,"rejected stale observation leaves the append-only history unchanged");
  const staleObservation=await fixtureRpcError(dispatch,finding.acknowledgeDataQualityFinding,secondAdmin,{
    findingRef,expectedCurrentObservationRef:currentObservationRef,
    precondition:{idempotencyKey:unique("dq-stale-observation"),expectedVersion:6n}
  });
  assert.equal(staleObservation.status,409,"stale observation reference is rejected by CAS");
  assert.equal((await sql("SELECT version FROM crm_data_quality_findings WHERE tenant='tenant-a' AND id=?",
    findingRef.findingId))[0]?.version,6);

  const updateUnknown=await fixtureRpc(dispatch,party.updateParty,admin,{
    partyId:id,displayName:"unknown",
    precondition:{idempotencyKey:unique("dq-party-version-3"),expectedVersion:2n}
  });
  assert.equal(updateUnknown.body.party?.version,3n);
  const evalUnknown=await fixtureRpc(dispatch,evaluation.requestPartyEvaluation,admin,evalInput(3n,unique("dq-evaluate-v3")));
  const jobUnknown=evalUnknown.body.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
  assert.ok(jobUnknown);
  const unknownCompleteness=await fixtureRpc(dispatch,evaluation.getPartyCompletenessResult,viewer,{
    evaluationJobRef:{evaluationJobId:jobUnknown}
  });
  assert.equal(unknownCompleteness.body.completenessResult?.scoreBasisPoints,5000);
  const placeholderFinding=await fixtureRpc(dispatch,finding.listDataQualityFindingsByParty,viewer,{
    partyId:id,page:{pageSize:1,pageToken:""}
  });
  assert.equal(placeholderFinding.body.findings.length,1);
  assert.ok(placeholderFinding.body.pageInfo?.nextPageToken,
    "stable cursor paginates multiple findings without loading all rows");
  const secondPage=await fixtureRpc(dispatch,finding.listDataQualityFindingsByParty,viewer,{
    partyId:id,page:{pageSize:1,pageToken:placeholderFinding.body.pageInfo!.nextPageToken}
  });
  assert.equal(secondPage.body.findings.length,1);
  assert.notEqual(placeholderFinding.body.findings[0]?.finding?.findingRef?.findingId,
    secondPage.body.findings[0]?.finding?.findingRef?.findingId);
  const minFinding=await fixtureRpc(dispatch,finding.getDataQualityFinding,viewer,{findingRef});
  assert.equal(minFinding.body.finding?.finding?.status,DataQualityFindingStatus.REMEDIATED,
    "a passing outcome for a newer Party version marks the old finding remediated");
  assert.ok(minFinding.body.finding?.finding?.remediatedByRuleOutcomeId);
  const assignedQueue=await fixtureRpc(dispatch,finding.listAssignedDataQualityFindings,secondAdmin,{
    page:{pageSize:10,pageToken:""}
  });
  assert.ok(assignedQueue.body.findings.some(item=>
    item.finding?.findingRef?.findingId===findingRef.findingId));
  assert.equal((await fixtureRpc(dispatch,finding.listAssignedDataQualityFindings,admin,{
    page:{pageSize:10,pageToken:""}
  })).body.findings.some(item=>item.finding?.findingRef?.findingId===findingRef.findingId),false);

  const updateClean=await fixtureRpc(dispatch,party.updateParty,admin,{
    partyId:id,displayName:"Мария",
    precondition:{idempotencyKey:unique("dq-party-version-4"),expectedVersion:3n}
  });
  assert.equal(updateClean.body.party?.version,4n);
  const evalClean=await fixtureRpc(dispatch,evaluation.requestPartyEvaluation,admin,evalInput(4n,unique("dq-evaluate-v4")));
  const jobClean=evalClean.body.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
  const cleanCompleteness=await fixtureRpc(dispatch,evaluation.getPartyCompletenessResult,viewer,{
    evaluationJobRef:{evaluationJobId:jobClean}
  });
  assert.equal(cleanCompleteness.body.completenessResult?.scoreBasisPoints,10000);
  const allFinal=await fixtureRpc(dispatch,finding.listDataQualityFindingsByParty,admin,{
    partyId:id,page:{pageSize:10,pageToken:""}
  });
  assert.equal(allFinal.body.findings.length,2);
  assert.ok(allFinal.body.findings.every(item=>
    item.finding?.status===DataQualityFindingStatus.REMEDIATED));
  assert.equal((await fixtureRpcError(dispatch,finding.getDataQualityFinding,tenantB,{findingRef})).status,404);

  const versionTwoRules=await fixtureRpc(dispatch,definition.publishPartyRuleSetVersion,admin,{
    definition:{...ruleDefinition,rules:ruleDefinition.rules.map(rule=>({...rule,title:rule.title+" v2"}))},
    precondition:{idempotencyKey:unique("dq-publish-rules-v2")}
  });
  const rulesV2=versionTwoRules.body.ruleSetVersion?.ruleSetVersionRef?.ruleSetVersionId??"";
  assert.ok(rulesV2&&rulesV2!==rulesId,"changed rule definition publishes a new immutable version");
  const versionTwoProfile=await fixtureRpc(dispatch,definition.publishPartyCompletenessProfileVersion,admin,{
    definition:{...profileDefinition,ruleSetVersionRef:{ruleSetVersionId:rulesV2},
      components:[
        {componentKey:"party.name.minimum",ruleKey,weightBasisPoints:4000},
        {componentKey:"party.name.not_placeholder",ruleKey:placeholderRuleKey,weightBasisPoints:6000}
      ]},
    precondition:{idempotencyKey:unique("dq-publish-profile-v2")}
  });
  const profileV2=versionTwoProfile.body.completenessProfileVersion?.completenessProfileVersionRef?.completenessProfileVersionId??"";
  assert.ok(profileV2&&profileV2!==profileId,"changed completeness definition publishes a new immutable version");
  const originalJobAfterPublish=await fixtureRpc(dispatch,evaluation.getPartyEvaluationJob,viewer,{
    evaluationJobRef:{evaluationJobId:firstJobId},partyId:id
  });
  const originalCompletenessAfterPublish=await fixtureRpc(dispatch,evaluation.getPartyCompletenessResult,viewer,{
    evaluationJobRef:{evaluationJobId:firstJobId}
  });
  assert.equal(originalJobAfterPublish.body.evaluationJob?.ruleSetVersionRef?.ruleSetVersionId,rulesId);
  assert.equal(originalJobAfterPublish.body.evaluationJob?.completenessProfileVersionRef?.completenessProfileVersionId,profileId);
  assert.equal(originalCompletenessAfterPublish.body.completenessResult?.scoreBasisPoints,5000,
    "publishing newer rule/profile versions never changes a saved evaluation");
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,viewer,{}))
    .body.ruleSetVersion?.ruleSetVersionRef?.ruleSetVersionId,rulesV2);
  assert.equal((await fixtureRpc(dispatch,definition.getLatestPartyCompletenessProfileVersion,viewer,{}))
    .body.completenessProfileVersion?.completenessProfileVersionRef?.completenessProfileVersionId,profileV2);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_rule_set_versions WHERE tenant='tenant-a'"))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_completeness_profile_versions WHERE tenant='tenant-a'"))[0]?.n,2);
  const finalReceipts=(await sql("SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant='tenant-a'"))[0]?.n;
  assert.ok(Number(finalReceipts)>=11);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_evaluation_jobs WHERE tenant='tenant-a' AND party_id=?",id))[0]?.n,4);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_finding_observations o JOIN crm_data_quality_findings f ON f.tenant=o.tenant AND f.id=o.finding_id WHERE f.tenant='tenant-a' AND f.party_id=?",id))[0]?.n,3);

  const browserPartyId=unique("dq-browser-party");
  const browserParty=await fixtureRpc(dispatch,party.createParty,admin,{
    partyId:browserPartyId,kind:PartyKind.PERSON,displayName:"A",
    precondition:{idempotencyKey:unique("dq-browser-party-create")}
  });
  assert.equal(browserParty.body.party?.version,1n);
  return {browserPartyId};
}

/**
 * Native runner calls this after verifyDataQualityStewardship with its returned
 * browserPartyId. The coordinator-owned route contract is #quality?partyId=...
 * and the existing #parties?partyId=... route for editing through Party owner.
 */
export async function verifyDataQualityBrowser({
  base,admin,adminIdentity,partyId,sql
}:{
  base:string;admin:string;adminIdentity:string;partyId:string;sql:BrowserSql;
}) {
  const root=base.replace(/\/$/,"");
  const query=new URLSearchParams({partyId}).toString();
  const qualityUrl=root+"/#quality?"+query;
  const browser=await chromium.launch({headless:true});
  const context=await browser.newContext({
    extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"
  });
  const page=await context.newPage();
  page.setDefaultTimeout(30_000);
  const pageErrors:string[]=[];
  page.on("pageerror",error=>pageErrors.push(error.message));
  const findings=page.locator('section[aria-label="Findings по выбранной Party"]');
  try {
    await page.goto(qualityUrl);
    await page.getByRole("heading",{name:"Качество данных",exact:true}).waitFor();
    await expect(page.getByText("Активная пара версий согласована.",{exact:false})).toBeVisible();
    await expect(page.getByLabel("Минимум UTF-8 байт в названии",{exact:true})).toHaveValue("3");
    await expect(page.getByLabel("Вес правила длины (bps)",{exact:true})).toHaveValue("4000");
    await expect(page.getByLabel("Вес правила заглушки (bps)",{exact:true})).toHaveValue("6000");
    await page.getByLabel("Минимум UTF-8 байт в названии",{exact:true}).fill("4");
    await page.getByRole("button",{name:"Опубликовать новую версию правил",exact:true}).click();
    await expect(page.getByRole("button",{name:"Опубликовать профиль полноты для текущих правил",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Опубликовать профиль полноты для текущих правил",exact:true}).click();
    await expect(page.getByText("Активная пара версий согласована.",{exact:false})).toBeVisible();
    await page.getByRole("button",{name:"Выполнить оценку текущей версии Party",exact:true}).click();
    await expect(page.getByText("Полнота: 60.00%",{exact:true})).toBeVisible({timeout:30_000});
    await expect(findings.getByText("Название не короче 4 байт",{exact:true})).toBeVisible();
    await expect(findings.getByText("Название короче установленного порога UTF-8.",{exact:true})).toBeVisible();
    await expect(findings.getByText("Уточните настоящее название. Проверяется длина UTF-8, а не количество букв.",{exact:true})).toBeVisible();

    await findings.getByLabel("Назначить активному Admin",{exact:true}).selectOption(adminIdentity);
    await findings.getByRole("button",{name:"Назначить / переназначить",exact:true}).click();
    await expect(findings.getByText("Ответственный: "+adminIdentity,{exact:true})).toBeVisible();
    await findings.getByRole("button",{name:"Подтвердить работу",exact:true}).click();
    await expect(findings.getByText(/^Предупреждение · Принято в работу · версия Party \d+$/)).toBeVisible();

    await findings.getByRole("link",{name:"Открыть исходную Party",exact:true}).first().click();
    await page.getByRole("button",{name:"Редактировать",exact:true}).click();
    await page.getByLabel("Имя или название",{exact:true}).fill("unknown");
    await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
    await expect(page.getByRole("heading",{name:"unknown",exact:true})).toBeVisible();
    await page.goto(qualityUrl);
    await page.getByRole("heading",{name:"Качество данных",exact:true}).waitFor();
    await page.getByRole("button",{name:"Выполнить оценку текущей версии Party",exact:true}).click();
    await expect(page.getByText("Полнота: 40.00%",{exact:true})).toBeVisible({timeout:30_000});
    await expect(findings.getByText("Название не является заглушкой",{exact:true})).toBeVisible();
    await expect(findings.getByText("Название совпадает со служебной заглушкой.",{exact:true})).toBeVisible();
    await expect(findings.getByText("Замените точную заглушку unknown, n/a или tbd на настоящее название.",{exact:true})).toBeVisible();

    await findings.getByLabel("Назначить активному Admin",{exact:true}).selectOption(adminIdentity);
    await findings.getByRole("button",{name:"Назначить / переназначить",exact:true}).click();
    await expect(findings.getByText("Ответственный: "+adminIdentity,{exact:true})).toBeVisible();
    await findings.getByLabel("Причина waiver",{exact:true}).fill("Подтверждённое исключение в UI acceptance");
    await findings.getByRole("button",{name:"Снять с контроля",exact:true}).click();
    await expect(findings.getByText(/^Предупреждение · Снято с контроля · версия Party \d+$/)).toBeVisible();
    await expect(findings.getByText("Причина снятия: Подтверждённое исключение в UI acceptance",{exact:true})).toBeVisible();

    await findings.getByRole("link",{name:"Открыть исходную Party",exact:true}).first().click();
    await page.getByRole("button",{name:"Редактировать",exact:true}).click();
    await page.getByLabel("Имя или название",{exact:true}).fill("Мария");
    await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Мария",exact:true})).toBeVisible();
    await page.goto(qualityUrl);
    await page.getByRole("heading",{name:"Качество данных",exact:true}).waitFor();
    await page.getByRole("button",{name:"Выполнить оценку текущей версии Party",exact:true}).click();
    await expect(page.getByText("Полнота: 100.00%",{exact:true})).toBeVisible({timeout:30_000});
    await expect(findings.getByText(/^Предупреждение · Исправлено · версия Party \d+$/)).toHaveCount(2);
    await expect(findings.getByText(/Причина снятия:/)).toHaveCount(0);

    await page.reload();
    await page.getByRole("heading",{name:"Качество данных",exact:true}).waitFor();
    await expect(page.getByText("Полнота: 100.00%",{exact:true})).toBeVisible({timeout:30_000});
    await expect(findings.getByText(/^Предупреждение · Исправлено · версия Party \d+$/)).toHaveCount(2);
    await expect(findings.getByText("Ответственный: "+adminIdentity,{exact:true})).toHaveCount(2);
    await expect(page.getByText("Мария",{exact:true})).toBeVisible();
    assert.deepEqual(pageErrors,[],"Data Quality UI has no uncaught browser errors");

    const partyRows=await sql(
      "SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",partyId
    );
    assert.equal(partyRows.length,1);
    const partyState=JSON.parse(String(partyRows[0]?.state)) as {display_name?:string};
    assert.equal(partyState.display_name,"Мария");
    assert.equal(Number(partyRows[0]?.version),3);
    assert.equal(Number((await sql(
      "SELECT COUNT(*) AS n FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=?",
      "tenant-a",partyId
    ))[0]?.n),3);
    assert.equal(Number((await sql(
      "SELECT COUNT(*) AS n FROM crm_data_quality_findings WHERE tenant=? AND party_id=?",
      "tenant-a",partyId
    ))[0]?.n),2);
    assert.equal(Number((await sql(
      "SELECT COUNT(*) AS n FROM crm_data_quality_finding_observations o JOIN crm_data_quality_findings f ON f.tenant=o.tenant AND f.id=o.finding_id WHERE f.tenant=? AND f.party_id=?",
      "tenant-a",partyId
    ))[0]?.n),2);
    const auditRows=await sql(
      "SELECT action,COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND actor=? AND subject_id IN (SELECT id FROM crm_data_quality_findings WHERE tenant=? AND party_id=?) GROUP BY action",
      "tenant-a",adminIdentity,"tenant-a",partyId
    );
    const auditCounts=new Map(auditRows.map(row=>[String(row.action),Number(row.n)]));
    assert.equal(auditCounts.get("data_quality.finding.assign"),2);
    assert.equal(auditCounts.get("data_quality.finding.acknowledge"),1);
    assert.equal(auditCounts.get("data_quality.finding.waive"),1);
    console.log(JSON.stringify({event:"crm.browser-data-quality",result:"PASS",browser:"Chromium",
      scenario:"publish/evaluate/assign/acknowledge/waive/Party-edit/reevaluate/reload",
      evaluations:3,findings:2,observations:2,receipts_and_audit:true}));
  } finally {
    await context.close().catch(()=>{});
    await browser.close().catch(()=>{});
  }
}
