import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {create,fromJsonString,toJsonString} from "@bufbuild/protobuf";
import {PartyCsvService} from "../../../../packages/client/gen/crm/customer_data_operations/v2/party_csv_pb.js";
import {CustomerDataOperationsSourceService,CustomerDataOperationsService,PartialExecutionPolicy,ImportSourceFormat,ImportTextEncoding,ImportHeaderMode,ImportParserVersion,ImportCanonicalizationVersion,ImportJobStatus} from "../../../../packages/client/gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import type { ImportJob } from "../../../../packages/client/gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import { AutomationActionKind, AutomationActionAdmissionOutcome, AutomationActionStopReason, AutomationApprovalGateStatus, AutomationRunDisposition, AutomationConditionField, AutomationConditionOperator, AutomationConditionOutcome, AutomationRunStatus, AutomationService, AutomationTrigger, AutomationRuleLifecycle, AutomationDraftBaseState, AutomationMigrationProfileSchema } from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import { InteractionService } from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import { TaskService, TaskPriority, TaskStatus } from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import { DealEventKind, DealService } from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import { CasePriority, CaseService, SlaService } from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { AccountService } from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { CustomerSuccessService, HealthSnapshotStatus, RiskDecision } from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {SalesCadenceService,CadenceActionKind,CadenceConditionKind} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentCommand} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {ContactPointService,ContactPointKind} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import { dealCreationInput } from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import { AdministrativeAuditScope, MemberRole, MemberService } from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import { fixtureRpc, fixtureRpcError, fixtureRpcRace, collectFixturePages } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { formatRpcFailure } from "../../scripts/rpc-error-response.mts";
import { verifyAutomationUpgrade } from "./automation-upgrade.mts";

type AutomationFixture = {
 dispatch: RpcDispatch;
 sql: (statement: string, ...bindings: (string | number)[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
 accountId: string; contactId: string; existingDealId: string; admin: string; viewer: string; tenantB: string; knownService: string;
 jwt: (email:string)=>string;
 serviceJwt: (name:string)=>string;
 runScheduled: (input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string;noRetry:boolean}>;
 reloadAutomationWorker: (executionMode?:string)=>Promise<void>;
 probeUnconfiguredTelegramRuntime: ()=>Promise<number>;
};
export async function verifyAutomation({dispatch,sql,accountId,contactId,existingDealId,admin,viewer,tenantB,knownService,jwt,serviceJwt,runScheduled,reloadAutomationWorker,probeUnconfiguredTelegramRuntime}: AutomationFixture) {
 const automation=AutomationService.method;
 const interaction=InteractionService.method;
 const tasks=TaskService.method;
 const member=MemberService.method;
 const assertAdministrativeDecision=async(requestId:string|undefined,action:string,subjectId:string)=>{
   assert.ok(requestId);
   const audit=()=>sql("SELECT id,action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id=? AND request_id=? ORDER BY id","tenant-a",requestId);
   const before=await audit();
   const original=before.filter(row=>row.action===action);
   assert.equal(original.length,1);
   const filter={scope:AdministrativeAuditScope.AUTOMATION,operationId:requestId,subjectId};
   const scoped=await fixtureRpc(dispatch,member.listAdministrativeAudit,admin,filter);
   assert.equal(scoped.status,200,formatRpcFailure(scoped));
   const event=scoped.body.events.find(row=>row.action===action);
   assert.ok(event);assert.equal(event.subjectId,subjectId);
   assert.equal(event.auditId,original[0]?.id);
   assert.equal(event.actor,original[0]?.actor);assert.equal(event.requestId,requestId);
   assert.deepEqual((await fixtureRpc(dispatch,member.listAdministrativeAudit,admin,{operationId:event.auditId})).body.events,[event]);
   assert.deepEqual((await fixtureRpc(dispatch,member.listAdministrativeAudit,admin,{...filter,subjectId:"missing-"+subjectId})).body.events,[]);
   assert.deepEqual((await fixtureRpc(dispatch,member.listAdministrativeAudit,admin,{...filter,scope:AdministrativeAuditScope.ACCESS})).body.events,[]);
   assert.equal((await fixtureRpcError(dispatch,member.listAdministrativeAudit,viewer,filter)).status,403);
   const foreign=await fixtureRpcRace(dispatch,member.listAdministrativeAudit,tenantB,filter);
   assert.ok(foreign.status===200||foreign.status===403);
   if(foreign.status===200)assert.deepEqual(foreign.body?.events,[]);
   assert.deepEqual(await audit(),before);
 };
 const awaitGraphRetry=async(ruleId:string)=>{
   const [state]=await sql("SELECT MIN(d.retry_not_before_unix_millis) deadline,(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) now FROM crm_activity_automation_action_budget_ready d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND a.status='pending'","tenant-a",ruleId);
   assert.ok(state?.deadline!==null&&state?.deadline!==undefined,"expected an eligible graph action");
   const remaining=Number(state.deadline)-Number(state.now);
   assert.ok(remaining<=12000,"fixture retry deadline exceeds its declared bound");
   if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
 };
 // W10 durable drafts: no published rule until an explicit, exact-revision publication.
 await (async function durableDrafts() {
   const suffix=randomUUID(),ruleId="w10-durable-draft-"+suffix;
   const candidate={ruleId,trigger:AutomationTrigger.INTERACTION_CREATED,enabled:false,
     taskSubject:"Unpublished "+suffix,assigneeEmail:"native-a@example.test",dueAfterSeconds:0n};
   const save={candidate,baseVersion:0n,precondition:{idempotencyKey:"draft-save-"+suffix}};
   const published=()=>sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",ruleId);
   const previewBefore=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
   const checked=await fixtureRpc(dispatch,automation.previewAutomationDraft,admin,{candidate,baseVersion:0n});
   assert.equal(checked.status,200,formatRpcFailure(checked));
   assert.equal(checked.body.candidate?.version,1n);assert.equal(checked.body.current,undefined);
   assert.equal(checked.body.candidate?.taskSubject,candidate.taskSubject);
   const checkedDigest=checked.body.candidate!.definitionDigest;
   assert.match(checkedDigest,/^[0-9a-f]{64}$/);
   assert.equal((await fixtureRpc(dispatch,automation.previewAutomationDraft,admin,{
     candidate,baseVersion:0n,expectedDefinitionDigest:checkedDigest
   })).body.candidate?.definitionDigest,checkedDigest);
   const altered={...candidate,taskSubject:"Altered definition "+suffix};
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     candidate:altered,baseVersion:0n,expectedDefinitionDigest:checkedDigest
   })).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
     ...save,candidate:altered,expectedDefinitionDigest:checkedDigest
   })).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,viewer,{candidate,baseVersion:0n})).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate,baseVersion:1n})).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     candidate:{...candidate,enabled:true,assigneeEmail:"absent-"+suffix+"@example.test"},baseVersion:0n
   })).status,400);
   const predicate={field:AutomationConditionField.SOURCE_VERSION,operator:AutomationConditionOperator.EQUAL,integerOperand:1n};
   const groups=(count:number,size:number)=>({anyOf:Array.from({length:count},()=>({allOf:Array.from({length:size},()=>({...predicate}))}))});
   const bounded=await fixtureRpc(dispatch,automation.previewAutomationDraft,admin,{candidate:{...candidate,conditions:groups(4,16)},baseVersion:0n});
   assert.equal(bounded.status,200,formatRpcFailure(bounded));
   assert.equal(bounded.body.candidate?.conditions?.anyOf.length,4);
   for(const [label,conditions] of [["groups",groups(17,1)],["per-group",groups(1,17)],["total",groups(5,13)]] as const){
     const oversized={...candidate,conditions};
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:oversized,baseVersion:0n})).status,400);
     assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{candidate:oversized,baseVersion:0n,precondition:{idempotencyKey:"draft-budget-"+label+"-"+suffix}})).status,400);
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...oversized,precondition:{idempotencyKey:"rule-budget-"+label+"-"+suffix}})).status,400);
   }
   assert.deepEqual(await published(),[]);
   assert.deepEqual(await sql("SELECT draft_version FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=?","tenant-a",ruleId),[]);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),previewBefore);
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,viewer,save)).status,403);
   const graphNodes=[{key:"second",dependsOn:["first"],subject:"Second task"},{key:"first",dependsOn:["primary"],subject:"First task",dueAfterSeconds:60n}];
   // A draft may have a separate deadline before a primary deadline is set;
   // publication still requires a positive primary deadline.
   const graphSave={...save,candidate:{...candidate,trigger:AutomationTrigger.TASK_OVERDUE,draftActions:graphNodes}};
   const v1=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,graphSave);
   assert.equal(v1.status,200,formatRpcFailure(v1));assert.equal(v1.body.draft?.draftVersion,1n);
   assert.deepEqual(v1.body.draft?.candidate?.draftActions.map(node=>node.key),["first","second"]);
   assert.equal((await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{...graphSave,candidate:{...graphSave.candidate,draftActions:[...graphNodes].reverse()}})).body.receipt?.replayed,true);
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:{idempotencyKey:"graph-deny-"+suffix}})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...graphSave.candidate,precondition:{idempotencyKey:"graph-direct-deny-"+suffix}})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:{...candidate,draftActions:[{key:"a",dependsOn:["a"],subject:"Cycle"}]},baseVersion:0n})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{...save,candidate:{...candidate,taskSubject:"Changed"}})).status,409);
   assert.deepEqual(await published(),[]);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationDraft,viewer,{ruleId})).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationDraft,tenantB,{ruleId})).status>=400,true);
   const secondCandidate={...candidate,taskSubject:"Second "+suffix};
   const secondPreview=await fixtureRpc(dispatch,automation.previewAutomationDraft,admin,{candidate:secondCandidate,baseVersion:0n});
   const secondDigest=secondPreview.body.candidate!.definitionDigest;
   assert.notEqual(secondDigest,checkedDigest);
   const v2=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     ...save,candidate:secondCandidate,expectedDefinitionDigest:secondDigest,precondition:{idempotencyKey:"draft-v2-"+suffix,expectedVersion:1n}
   });
   assert.equal(v2.status,200,formatRpcFailure(v2));assert.equal(v2.body.draft?.draftVersion,2n);
   assert.equal(v2.body.draft?.candidate?.definitionDigest,secondDigest);
   const historical=await fixtureRpc(dispatch,automation.getAutomationDraft,admin,{ruleId,draftVersion:1n});
   assert.equal(historical.body.draft?.candidate?.taskSubject,candidate.taskSubject);
   assert.deepEqual(historical.body.draft?.candidate?.draftActions,v1.body.draft?.candidate?.draftActions);
   assert.deepEqual(v2.body.draft?.candidate?.draftActions,[]);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationDraft,admin,{ruleId,receiptIdempotencyKey:save.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
   assert.deepEqual(await published(),[]);
   const list=await fixtureRpc(dispatch,automation.listAutomationDrafts,admin,{page:{pageSize:100}});
   assert.equal(list.status,200,formatRpcFailure(list));
   assert.equal(list.body.drafts.find(item=>item.candidate?.ruleId===ruleId)?.draftVersion,2n);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationDrafts,viewer,{})).status,403);
   const draftCatalog=(baseState:AutomationDraftBaseState,search:string=suffix,pageToken="")=>
     fixtureRpc(dispatch,automation.listAutomationDrafts,admin,{baseState,search,page:{pageSize:1,pageToken}});
   const currentDraft=await draftCatalog(AutomationDraftBaseState.CURRENT,"Second "+suffix);
   assert.equal(currentDraft.status,200,formatRpcFailure(currentDraft));
   assert.deepEqual(currentDraft.body.drafts.map(item=>item.candidate?.ruleId),[ruleId]);
   assert.equal(currentDraft.body.drafts[0]?.draftVersion,2n);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.STALE)).body.drafts,[]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.ARCHIVED)).body.drafts,[]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.CURRENT,candidate.taskSubject)).body.drafts,[]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.CURRENT,"%"+suffix)).body.drafts,[]);
   const draftRows=()=>sql("SELECT draft_version,state,request_id FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version","tenant-a",ruleId);
   const beforeFault=await draftRows();
   const auditCount=()=>sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='automation.draft.save'","tenant-a",ruleId);
   const auditBeforeFault=await auditCount();
   await sql("CREATE TRIGGER fixture_fail_draft_audit BEFORE INSERT ON crm_audit WHEN NEW.action='automation.draft.save' BEGIN SELECT RAISE(ABORT,'fixture draft audit unavailable'); END");
   try{
     const fault={...save,precondition:{idempotencyKey:"draft-fault-"+suffix,expectedVersion:2n}};
     assert.ok((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,fault)).status>=400);
     assert.deepEqual(await draftRows(),beforeFault);
     assert.deepEqual(await auditCount(),auditBeforeFault);
     assert.equal((await fixtureRpc(dispatch,automation.getAutomationDraft,admin,{ruleId,receiptIdempotencyKey:fault.precondition.idempotencyKey})).body.confirmedMutation,undefined);
   }finally{await sql("DROP TRIGGER fixture_fail_draft_audit");}
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
     ...save,precondition:{idempotencyKey:"draft-stale-save-"+suffix,expectedVersion:1n}
   })).status,409);
   // An identical candidate in a different saved revision is a different publication intent.
   const v3=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     ...save,candidate:{...candidate,taskSubject:"Second "+suffix},precondition:{idempotencyKey:"draft-v3-"+suffix,expectedVersion:2n}
   });
   assert.equal(v3.status,200,formatRpcFailure(v3));assert.equal(v3.body.draft?.draftVersion,3n);
   const beforePublication=await draftRows(),auditBeforePublication=await auditCount();
   assert.deepEqual(beforePublication.slice(0,2),beforeFault);
   const publish={ruleId,draftVersion:2n,precondition:{idempotencyKey:"draft-publish-"+suffix}};
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,viewer,publish)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,admin,{...publish,expectedDefinitionDigest:checkedDigest})).status,400);
   assert.deepEqual(await published(),[]);
   assert.deepEqual(await draftRows(),beforePublication);
   assert.deepEqual(await auditCount(),auditBeforePublication);
   const p=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{...publish,expectedDefinitionDigest:secondDigest});
   assert.equal(p.status,200,formatRpcFailure(p));assert.equal(p.body.rule?.taskSubject,"Second "+suffix);
   assert.equal(p.body.rule?.definitionDigest,secondDigest);
   const historicalRule=(await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId,version:1n})).body.rule;
   assert.ok(historicalRule);
   assert.equal(historicalRule.definitionDigest,secondDigest);
   const profileText=toJsonString(AutomationMigrationProfileSchema,create(AutomationMigrationProfileSchema,{
     profileVersion:1,sourceRule:historicalRule
   }));
   const decoded=fromJsonString(AutomationMigrationProfileSchema,profileText);
   assert.equal(decoded.profileVersion,1);
   assert.deepEqual(decoded.sourceRule,historicalRule);
   assert.equal((await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{...publish,expectedDefinitionDigest:secondDigest})).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,publish)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,admin,{...publish,draftVersion:3n})).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...candidate,taskSubject:"Second "+suffix,precondition:publish.precondition
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,admin,{...publish,draftVersion:1n,precondition:{idempotencyKey:"draft-stale-"+suffix}})).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,admin,{...publish,draftVersion:1n})).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...graphSave.candidate,precondition:{idempotencyKey:"graph-stale-direct-"+suffix}
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...graphSave.candidate,precondition:{idempotencyKey:"graph-current-deny-"+suffix,expectedVersion:1n}
   })).status,400);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationDraft,admin,{ruleId})).body.draft?.currentPublishedVersion,1n);
   assert.equal((await published()).length,1);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.CURRENT)).body.drafts,[]);
   assert.equal((await draftCatalog(AutomationDraftBaseState.STALE)).body.drafts[0]?.draftVersion,3n);
   assert.deepEqual(await draftRows(),beforePublication);
   assert.deepEqual(await auditCount(),auditBeforePublication);
   // P238: terminal retirement preserves historical versions, draft receipts and CAS.
   const retire={...candidate,taskSubject:"Second "+suffix,retired:true,precondition:{idempotencyKey:"retire-"+suffix,expectedVersion:1n}};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,retire)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...retire,enabled:true})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...retire,ruleId:"new-"+suffix,precondition:{idempotencyKey:"retire-new-"+suffix}})).status,400);
   const savedRetired=await fixtureRpc(dispatch,automation.putAutomationRule,admin,retire);
   assert.equal(savedRetired.status,200,formatRpcFailure(savedRetired));
   assert.equal(savedRetired.body.rule?.retired,true);
   assert.equal(savedRetired.body.rule?.enabled,false);
   assert.equal(savedRetired.body.rule?.version,2n);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,retire)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId})).body.rule?.retired,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId,version:1n})).body.rule?.retired,false);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId,version:2n})).body.rule?.retired,true);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,tenantB,{ruleId})).status,404);
   const resume={...candidate,enabled:true,precondition:{idempotencyKey:"resume-retired-"+suffix,expectedVersion:2n}};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,resume)).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate,baseVersion:2n})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:2n,precondition:{idempotencyKey:"draft-retired-"+suffix,expectedVersion:3n}})).status,400);
   assert.equal((await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,publish)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationDraft,admin,{ruleId,draftVersion:1n})).body.draft?.currentRetired,true);
   assert.equal((await fixtureRpc(dispatch,automation.listAutomationDrafts,admin,{page:{pageSize:100}})).body.drafts.find(item=>item.candidate?.ruleId===ruleId)?.currentRetired,true);
   assert.deepEqual(await draftRows(),beforePublication);
   assert.equal((await sql("SELECT retired FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",ruleId))[0]?.retired,1);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_rules SET retired=0,enabled=1,version=version+1 WHERE tenant=? AND id=?","tenant-a",ruleId),/AUTOMATION_RULE_RETIRED/);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...candidate,ruleId:"clone-"+suffix,precondition:{idempotencyKey:"clone-retired-"+suffix}})).status,200);
   const activeId="active-"+suffix;
   const active={...candidate,ruleId:activeId,enabled:true};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...active,precondition:{idempotencyKey:"catalog-active-"+suffix}
   })).status,200);
   const beforeCatalog=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
   const catalog=(lifecycle:AutomationRuleLifecycle,search:string=suffix,pageToken="")=>
     fixtureRpc(dispatch,automation.listAutomationRules,viewer,{lifecycle,search,page:{pageSize:1,pageToken}});
   for(const [state,id] of [[AutomationRuleLifecycle.ACTIVE,activeId],
     [AutomationRuleLifecycle.DISABLED,"clone-"+suffix],[AutomationRuleLifecycle.RETIRED,ruleId]] as const){
     const result=await catalog(state);
     assert.equal(result.status,200,formatRpcFailure(result));
     assert.deepEqual(result.body.rules.map(item=>item.ruleId),[id]);
     assert.equal(result.body.pageInfo?.nextPageToken,"");
   }
   const first=await catalog(AutomationRuleLifecycle.UNSPECIFIED);
   const second=await catalog(AutomationRuleLifecycle.UNSPECIFIED,suffix,first.body.pageInfo!.nextPageToken);
   const third=await catalog(AutomationRuleLifecycle.UNSPECIFIED,suffix,second.body.pageInfo!.nextPageToken);
   assert.deepEqual([...first.body.rules,...second.body.rules,...third.body.rules].map(item=>item.ruleId),
     [activeId,"clone-"+suffix,ruleId].sort());
   assert.equal(third.body.pageInfo?.nextPageToken,"");
   assert.deepEqual((await catalog(AutomationRuleLifecycle.UNSPECIFIED,"Second "+suffix)).body.rules.map(item=>item.ruleId),[ruleId]);
   assert.deepEqual((await catalog(AutomationRuleLifecycle.UNSPECIFIED,"%"+suffix)).body.rules,[]);
   assert.deepEqual((await fixtureRpc(dispatch,automation.listAutomationRules,tenantB,{search:suffix})).body.rules,[]);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRules,viewer,{search:"x".repeat(201)})).status,400);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),beforeCatalog);
   const otherDraftId="newdraft-"+suffix;
   assert.equal((await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     ...save,candidate:{...candidate,ruleId:otherDraftId},precondition:{idempotencyKey:"catalog-draft-"+suffix}
   })).status,200);
   const draftAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
   const subjectAudit=await sql("SELECT id FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action IN ('automation.draft.save','activities.automation.rule.create','activities.automation.rule.update') ORDER BY created_at DESC,id DESC","tenant-a",ruleId);
   assert.ok(subjectAudit.length>=4);
   const auditFilter={scope:AdministrativeAuditScope.AUTOMATION,subjectId:ruleId};
   const auditIds:string[]=[];
   let auditCursor="";
   do {
     const result=await fixtureRpc(dispatch,member.listAdministrativeAudit,admin,{...auditFilter,page:{pageSize:2,pageToken:auditCursor}});
     assert.equal(result.status,200,formatRpcFailure(result));
     assert.ok(result.body.events.every(event=>event.subjectId===ruleId));
     auditIds.push(...result.body.events.map(event=>event.auditId));
     assert.ok(auditIds.length<=subjectAudit.length);
     auditCursor=result.body.pageInfo?.nextPageToken??"";
   }while(auditCursor);
   assert.deepEqual(auditIds,subjectAudit.map(row=>row.id));
   const wrongSubjectCursor=auditIds[0];
   assert.ok(wrongSubjectCursor);
   assert.equal((await fixtureRpcError(dispatch,member.listAdministrativeAudit,admin,{...auditFilter,subjectId:otherDraftId,page:{pageToken:wrongSubjectCursor}})).status,400);
   assert.equal((await fixtureRpcError(dispatch,member.listAdministrativeAudit,admin,{subjectId:"x".repeat(201)})).status,400);
   assert.equal((await fixtureRpcError(dispatch,member.listAdministrativeAudit,viewer,auditFilter)).status,403);
   const foreignAudit=await fixtureRpcRace(dispatch,member.listAdministrativeAudit,tenantB,auditFilter);
   assert.ok(foreignAudit.status===200||foreignAudit.status===403);
   if(foreignAudit.status===200)assert.deepEqual(foreignAudit.body?.events,[]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.ARCHIVED)).body.drafts.map(item=>item.candidate?.ruleId),[ruleId]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.CURRENT)).body.drafts.map(item=>item.candidate?.ruleId),[otherDraftId]);
   assert.deepEqual((await draftCatalog(AutomationDraftBaseState.STALE)).body.drafts,[]);
   const draftFirst=await draftCatalog(AutomationDraftBaseState.UNSPECIFIED);
   assert.ok(draftFirst.body.pageInfo?.nextPageToken);
   const draftSecond=await draftCatalog(AutomationDraftBaseState.UNSPECIFIED,suffix,draftFirst.body.pageInfo!.nextPageToken);
   assert.deepEqual([...draftFirst.body.drafts,...draftSecond.body.drafts].map(item=>item.candidate?.ruleId),[ruleId,otherDraftId].sort());
   assert.equal(draftSecond.body.pageInfo?.nextPageToken,"");
   const foreignDrafts=await fixtureRpcRace(dispatch,automation.listAutomationDrafts,tenantB,{search:suffix});
   if(foreignDrafts.status===200)assert.deepEqual(foreignDrafts.body?.drafts,[]);
   else assert.equal(foreignDrafts.status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationDrafts,admin,{search:"x".repeat(201)})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationDrafts,viewer,{search:suffix})).status,403);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),draftAudit);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...active,enabled:false,precondition:{idempotencyKey:"catalog-disable-"+suffix,expectedVersion:1n}
   })).status,200);
 })();
 // P185 bounded: exact assignment events for account-linked Support Cases.
 await (async function caseAndOwnerEvents() {
   const suffix=randomUUID(),person="w8-case-"+suffix+"@example.test";
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w8-case-"+label+"-"+suffix,
     ...(expectedVersion===undefined?{}:{expectedVersion})});
   const c=CaseService.method,teamId="w8-case-team-"+suffix;
   const q1="w8-case-q1-"+suffix,q2="w8-case-q2-"+suffix,caseId="w8-case-"+suffix;
   // The shared Sales fixture Account can already be inactive. Use a
   // dedicated signed Support-compatible Account rather than alter that owner.
   const partyId="w8-case-party-"+suffix,caseAccountId="w8-case-account-"+suffix;
   assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
     partyId,displayName:partyId,kind:PartyKind.ORGANIZATION,precondition:key("party")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
     accountId:caseAccountId,primaryPartyId:partyId,name:caseAccountId,precondition:key("account")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:MemberRole.ADMIN,precondition:key("person")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,{
     teamId,name:teamId,description:"Automation fixture",
     roster:{memberEmails:["native-a@example.test",person]},precondition:key("team")
   })).status,200);
   for(const queueId of [q1,q2]){
     assert.equal((await fixtureRpc(dispatch,c.createQueue,admin,{
       queueId,name:queueId,teamId,precondition:key(queueId===q1?"q1":"q2")
     })).status,200);
   }
   assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{
     caseId,accountId:caseAccountId,subject:"Automation assignment",description:"",
     priority:CasePriority.NORMAL,queueId:q1,assigneeIdentity:"native-a@example.test",
     precondition:key("case")
   })).status,200);
   // Support only permits active Admins as assignees; the dedicated member
   // above is intentionally not the Viewer used by other Task fixtures.
   // One owner event before publication must not be backfilled.
   assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,{
     caseId,queueId:q1,assigneeIdentity:person,precondition:key("before",1n)
   })).body.case?.version,2n);
   const ruleId="w8-case-rule-"+suffix;
   const put={ruleId,trigger:5,enabled:true,taskSubject:"Assignment follow-up "+suffix,
     assigneeEmail:person,dueAfterSeconds:0n,precondition:key("rule")};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,put)).status,403);
   const saved=await fixtureRpc(dispatch,automation.putAutomationRule,admin,put);
   assert.equal(saved.status,200,formatRpcFailure(saved));
   assert.equal(saved.body.rule?.trigger,5);
   const queueRule={...put,ruleId:"w8-case-queue-rule-"+suffix,
     conditions:{anyOf:[{allOf:[
       {field:AutomationConditionField.PREVIOUS_QUEUE_ID,operator:AutomationConditionOperator.EQUAL,textOperand:q1},
       {field:AutomationConditionField.CURRENT_QUEUE_ID,operator:AutomationConditionOperator.EQUAL,textOperand:q2}
     ]}]},precondition:key("queue-rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,queueRule)).status,200);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...queueRule,trigger:AutomationTrigger.TASK_ASSIGNMENT_CHANGED,precondition:key("queue-wrong-source")
   })).status,400);
   const {precondition: _casePutPrecondition,...caseGraphBase}=queueRule;
   const caseGraph={...caseGraphBase,ruleId:"w10-case-graph-"+suffix,draftActions:[
     {key:"a-review",dependsOn:["primary"],subject:"Review queue move "+suffix,priority:3},
     {key:"b-follow-up",dependsOn:["primary","a-review"],subject:"Follow up queue move "+suffix}
   ]};
   const graphSaved=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     candidate:caseGraph,baseVersion:0n,precondition:key("graph-save")
   });
   assert.equal(graphSaved.status,200,formatRpcFailure(graphSaved));
   const graphPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{
     ruleId:caseGraph.ruleId,draftVersion:1n,precondition:key("graph-publish")
   });
   assert.equal(graphPublished.status,200,formatRpcFailure(graphPublished));
   const graphRuns=async()=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:caseGraph.ruleId,page:{pageSize:25}})).body.runs;
   const graphPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:caseGraph.ruleId,version:1n,caseAssignment:{recordId:caseId,accountId:caseAccountId,sourceVersion:4n,
       previousAssignment:q1,currentAssignment:q2,previousAssignee:"native-a@example.test",currentAssignee:"native-a@example.test",
       previousTeam:teamId,currentTeam:teamId}
   });
   assert.equal(graphPreview.status,200,formatRpcFailure(graphPreview));
   assert.equal(graphPreview.body.hypotheticalEffects.length,3);
   assert.deepEqual(await graphRuns(),[]);
   const caseActorRule={...put,ruleId:"w8-case-actor-rule-"+suffix,
     conditions:{anyOf:[{allOf:[
       {field:AutomationConditionField.PREVIOUS_ASSIGNEE_ID,operator:AutomationConditionOperator.EQUAL,textOperand:person},
       {field:AutomationConditionField.CURRENT_ASSIGNEE_ID,operator:AutomationConditionOperator.EQUAL,textOperand:"native-a@example.test"},
       {field:AutomationConditionField.CURRENT_TEAM_ID,operator:AutomationConditionOperator.EQUAL,textOperand:teamId}
     ]}]},precondition:key("case-actor-rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,caseActorRule)).status,200);
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   const rows=()=>sql("SELECT source_version,task_id,source_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_case_id=? ORDER BY source_version","tenant-a",ruleId,caseId);
   await tick();assert.equal((await rows()).length,0);
   const previewQueue=(sourceVersion:bigint,currentAssignment:string)=>fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:queueRule.ruleId,version:1n,caseAssignment:{recordId:caseId,accountId:caseAccountId,sourceVersion,
       previousAssignment:q1,currentAssignment,previousAssignee:person,currentAssignee:"native-a@example.test",
       previousTeam:teamId,currentTeam:teamId}
   });
   const previewNo=await previewQueue(3n,q1),previewYes=await previewQueue(4n,q2);
   assert.equal(previewNo.status,200);assert.equal(previewNo.body.actionPlanned,false);
   assert.equal(previewYes.status,200);assert.equal(previewYes.body.actionPlanned,true);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",queueRule.ruleId))[0]?.n,0);
   const change={caseId,queueId:q1,assigneeIdentity:"native-a@example.test",precondition:key("assign",2n)};
   assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,change)).body.case?.version,3n);
   assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,change)).body.receipt?.replayed,true);
   const moved=await fixtureRpc(dispatch,c.assignCase,admin,{
     caseId,queueId:q2,assigneeIdentity:"native-a@example.test",precondition:key("move",3n)
   });
   assert.equal(moved.body.case?.version,4n);
   assert.equal((await fixtureRpc(dispatch,c.addInternalNote,admin,{
     caseId,text:"Non-assignment fixture",precondition:key("note",4n)
   })).body.case?.version,5n);
   assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,{
     caseId,queueId:q2,assigneeIdentity:"native-a@example.test",precondition:key("unchanged",5n)
   })).body.case?.version,6n);
   await fixtureRpc(dispatch,c.getCase,viewer,{caseId});
   await tick();await tick();
   const persisted=await rows();
   assert.deepEqual(persisted.map(r=>r.source_version),[3,4]);
   assert.notEqual(persisted[0]?.source_id,persisted[1]?.source_id);
   for(const row of persisted){
     const read={ruleId,sourceType:5,sourceId:String(row.source_id),expectedRuleVersion:1n};
     const result=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read);
     assert.equal(result.status,200);
     assert.equal(result.body.run?.sourceRecordId,caseId);
     assert.equal(result.body.run?.sourceType,5);
     assert.equal(result.body.run?.status,2);
     assert.equal((await sql("SELECT account_id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",String(row.task_id)))[0]?.account_id,caseAccountId);
     assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,1);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...put,enabled:false,precondition:key("disable",1n)
   })).status,200);
   const queueRuns=await sql("SELECT source_version,condition_outcome,task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_version","tenant-a",queueRule.ruleId);
   assert.deepEqual(queueRuns.map(row=>[row.source_version,row.condition_outcome]),[[3,"false"],[4,"matched"]]);
   assert.deepEqual(queueRuns.map(row=>row.task_id),[previewNo.body.taskId,previewYes.body.taskId]);
   for(const row of queueRuns)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,row.condition_outcome==="matched"?1:0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...queueRule,enabled:false,precondition:key("queue-disable",1n)
   })).status,200);
   const actorRuns=await sql("SELECT source_version,condition_outcome,task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_version","tenant-a",caseActorRule.ruleId);
   assert.deepEqual(actorRuns.map(row=>[row.source_version,row.condition_outcome]),[[3,"matched"],[4,"false"]]);
   for(const row of actorRuns)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,row.condition_outcome==="matched"?1:0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...caseActorRule,enabled:false,precondition:key("case-actor-disable",1n)
   })).status,200);
   const graphActual=await graphRuns();
   assert.equal(graphActual.length,2);
   const graphFalse=graphActual.find(run=>run.sourceVersion===3n),graphMatch=graphActual.find(run=>run.sourceVersion===4n);
   assert.ok(graphFalse&&graphMatch);
   assert.equal(graphFalse.attemptCount,0n);assert.deepEqual(graphFalse.actionEvidence,[]);
   assert.equal(graphMatch.status,2);assert.equal(graphMatch.sourceRecordId,caseId);
   assert.deepEqual(graphMatch.actionEvidence.map(node=>node.taskId),graphPreview.body.hypotheticalEffects.map(node=>node.taskId));
   assert.deepEqual(graphMatch.actionEvidence.map(node=>node.dependsOnTaskIds),graphPreview.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
   for(const node of graphMatch.actionEvidence){
     const rows=await sql("SELECT r.original_request_id,t.actor,t.account_id FROM crm_activity_task_receipts r JOIN crm_activity_task_records t ON t.tenant=r.tenant AND t.id=r.key WHERE r.tenant=? AND r.key=?","tenant-a",node.taskId);
     assert.deepEqual(rows,[{original_request_id:node.confirmedRequestId,actor:"service:crm-automation",account_id:caseAccountId}]);
   }
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{
     ruleId:caseGraph.ruleId,sourceType:5,sourceId:graphMatch.sourceId,expectedRuleVersion:1n
   })).status,404);
   await reloadAutomationWorker();await tick();assert.deepEqual(await graphRuns(),graphActual);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...caseGraph,enabled:false,precondition:key("graph-disable",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-case-assignment-graph",result:"PASS",original_support_events:true,preview_parity:true,original_receipts:true,no_unmatched_effect:true,tenant_isolation:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-w8-automation-case-assignment",result:"PASS",exact_assignee_team_predicates:true,queue_transition_predicates:true,
     original_support_receipts:true,publication_fence:true,assignee_change:true,queue_change:true,
     unrelated_note_ignored:true,unchanged_assignment_ignored:true,read_ignored:true,replay_once:true,tenant_isolation:true}));

   // P186: owner-scored comparable bands, not an Automation-side rubric.
   // The dedicated active Account has no contacts or Sales deals. Its normal
   // Case gives 63 points (watch), an urgent open Case lowers it to at_risk.
   const cs=CustomerSuccessService.method,healthRule="w8-health-rule-"+suffix;
   const refresh=async(label:string)=>{
     const snapshotId="w8-health-"+label+"-"+suffix;
     const input={snapshotId,accountId:caseAccountId,rubricVersion:"cs-health-v1",precondition:key("health-"+label)};
     const result=await fixtureRpc(dispatch,cs.refreshHealth,admin,input);
     assert.equal(result.status,200,formatRpcFailure(result));
     assert.equal(result.body.snapshot?.status,HealthSnapshotStatus.COMPLETE);
     assert.ok(result.body.snapshot?.score!==undefined);
     return {input,snapshot:result.body.snapshot};
   };
   const first=await refresh("baseline");
   assert.equal(first.snapshot.score,63);
   const healthPut={ruleId:healthRule,trigger:AutomationTrigger.HEALTH_THRESHOLD_CROSSED,enabled:true,
     taskSubject:"Health risk crossing "+suffix,assigneeEmail:person,dueAfterSeconds:0n,
     draftActions:[{key:"review",dependsOn:["primary"],subject:"Review "+suffix,priority:3},{key:"follow-up",dependsOn:["primary","review"],subject:"Follow up "+suffix}],
     conditions:{anyOf:[{allOf:[
       {field:AutomationConditionField.PREVIOUS_HEALTH_SCORE,operator:AutomationConditionOperator.AT_LEAST,integerOperand:60n},
       {field:AutomationConditionField.CURRENT_HEALTH_BAND,operator:AutomationConditionOperator.EQUAL,textOperand:"at_risk"},
       {field:AutomationConditionField.HEALTH_SCORE_DELTA,operator:AutomationConditionOperator.AT_MOST,integerOperand:-12n}
     ]}]},precondition:key("health-rule")};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...healthPut,trigger:AutomationTrigger.DEAL_CREATED,precondition:key("health-wrong-source")
   })).status,400);
   for(const [label,predicate] of [
     ["delta-underflow",{field:AutomationConditionField.HEALTH_SCORE_DELTA,operator:AutomationConditionOperator.AT_MOST,integerOperand:-101n}],
     ["delta-overflow",{field:AutomationConditionField.HEALTH_SCORE_DELTA,operator:AutomationConditionOperator.AT_LEAST,integerOperand:101n}],
     ["delta-text",{field:AutomationConditionField.HEALTH_SCORE_DELTA,operator:AutomationConditionOperator.EQUAL,textOperand:"-12"}],
     ["negative",{field:AutomationConditionField.CURRENT_HEALTH_SCORE,operator:AutomationConditionOperator.AT_LEAST,integerOperand:-1n}],
     ["over100",{field:AutomationConditionField.PREVIOUS_HEALTH_SCORE,operator:AutomationConditionOperator.AT_MOST,integerOperand:101n}],
     ["text-score",{field:AutomationConditionField.CURRENT_HEALTH_SCORE,operator:AutomationConditionOperator.EQUAL,textOperand:"60"}],
     ["unknown-band",{field:AutomationConditionField.CURRENT_HEALTH_BAND,operator:AutomationConditionOperator.EQUAL,textOperand:"unknown"}],
     ["ordered-band",{field:AutomationConditionField.PREVIOUS_HEALTH_BAND,operator:AutomationConditionOperator.AT_LEAST,textOperand:"watch"}]
   ] as const){
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
       ...healthPut,conditions:{anyOf:[{allOf:[predicate]}]},precondition:key("health-invalid-"+label)
     })).status,400);
   }
   const publishedHealth=await fixtureRpc(dispatch,automation.putAutomationRule,admin,healthPut);
   assert.equal(publishedHealth.status,200,formatRpcFailure(publishedHealth));
   const previewHealth=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:healthRule,version:1n,health:{snapshotId:"synthetic-health-"+suffix,accountId:caseAccountId,
       previousBand:"watch",currentBand:"at_risk",previousScore:63n,currentScore:40n}
   });
   assert.equal(previewHealth.status,200);assert.equal(previewHealth.body.actionPlanned,true);
   const previewDelta=async(currentScore:bigint)=>fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:healthRule,version:1n,health:{snapshotId:"synthetic-delta-"+suffix,accountId:caseAccountId,
       previousBand:"watch",currentBand:"at_risk",previousScore:65n,currentScore}
   });
   const boundary=await previewDelta(53n),aboveBoundary=await previewDelta(54n);
   assert.equal(boundary.status,200,formatRpcFailure(boundary));
   assert.equal(boundary.body.conditionOutcome,1);
   assert.equal(aboveBoundary.status,200,formatRpcFailure(aboveBoundary));
   assert.equal(aboveBoundary.body.conditionOutcome,2);
   assert.equal(aboveBoundary.body.actionPlanned,false);
   const repeatBoundary=await previewDelta(53n);
   assert.deepEqual(repeatBoundary.body.conditionEvidence,boundary.body.conditionEvidence);
   assert.deepEqual(repeatBoundary.body.hypotheticalEffects.map(node=>node.taskId),boundary.body.hypotheticalEffects.map(node=>node.taskId));
   const healthRows=()=>sql("SELECT source_health_id,source_health_previous_id,task_id,condition_outcome,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY seq","tenant-a",healthRule);
   assert.deepEqual(await healthRows(),[]);
   await tick();assert.equal((await healthRows()).length,0);
   const same=await refresh("same");
   assert.equal(same.snapshot.score,first.snapshot.score);
   await tick();assert.equal((await healthRows()).length,0);
   // A real owner mutation changes the score without crossing a band.
   // NORMAL (4 penalty) -> LOW (2 penalty) changes watch 63 -> watch 65.
   assert.equal((await fixtureRpc(dispatch,c.changeCasePriority,admin,{
     caseId,priority:CasePriority.LOW,precondition:key("health-same-band",6n)
   })).body.case?.version,7n);
   const sameBand=await refresh("same-band");
   assert.equal(sameBand.snapshot.score,65);
   await tick();assert.equal((await healthRows()).length,0);
   // P348: a real health event selects the explicitly published RiskPlaybook,
   // then reuses its confirmed original evaluation and Task receipt.
   const riskPlaybookId=randomUUID(),riskCadenceId=randomUUID(),riskContactId=randomUUID(),riskPurpose="sales.cadence.health";
   await fixtureRpc(dispatch,cs.saveRiskPlaybook,admin,{
     playbook:{playbookId:riskPlaybookId,accountId:caseAccountId,accountVersion:1n,version:1n,title:"Health risk follow-up",scoreAtOrBelow:60,actionSubject:"Recover customer health",actionDescription:"Original approved risk operation"},precondition:key("risk-playbook")
   });
   await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId:riskCadenceId,name:"Health follow-up",purpose:riskPurpose,steps:[{action:CadenceActionKind.WAIT,condition:CadenceConditionKind.ALWAYS,delaySeconds:172800}],precondition:key("risk-cadence")});
   const riskRule={ruleId:"health-cadence-"+suffix,trigger:AutomationTrigger.HEALTH_THRESHOLD_CROSSED,enabled:true,
     omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.ACCOUNT_ID,operator:AutomationConditionOperator.EQUAL,textOperand:caseAccountId},{field:AutomationConditionField.CURRENT_HEALTH_BAND,operator:AutomationConditionOperator.EQUAL,textOperand:"at_risk"}]}]},
     draftActions:[{kind:AutomationActionKind.ENROLL_CADENCE,key:"enroll",subject:"",dependsOn:[],enrollCadence:{cadenceId:riskCadenceId,cadenceVersion:1n,accountId:caseAccountId,partyId,contactPointId:riskContactId,assigneeIdentity:"native-a@example.test",timezone:"UTC",riskPlaybook:{playbookId:riskPlaybookId,playbookVersion:1n}}}]};
   await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...riskRule,precondition:key("risk-rule")});
   const urgentCase="w8-health-case-"+suffix;
   assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{
     caseId:urgentCase,accountId:caseAccountId,subject:"Health crossing fixture",description:"",
     priority:CasePriority.URGENT,queueId:q1,assigneeIdentity:"native-a@example.test",
     precondition:key("health-case")
   })).status,200);
   const down=await refresh("down");
   assert.equal(down.snapshot.score,53);
   assert.equal((await fixtureRpc(dispatch,cs.refreshHealth,admin,down.input)).body.receipt?.replayed,true);
   const still=await refresh("still");
   assert.equal(still.snapshot.score,down.snapshot.score);
   assert.equal((await fixtureRpc(dispatch,c.resolveCase,admin,{
     caseId:urgentCase,resolutionReason:"Resolved fixture",precondition:key("health-resolve",1n)
   })).status,200);
   const up=await refresh("up");
   assert.equal(up.snapshot.score,65);
   // Create contact evidence after scoring to keep the original score fixture unchanged.
   await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId:riskContactId,partyId,kind:ContactPointKind.EMAIL,value:"native-a@example.test",preferred:false,precondition:key("risk-contact")});
   await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId:riskContactId,precondition:key("risk-verify",1n)});
   await fixtureRpc(dispatch,ConsentAuthorizationService.method.grantVerifiedEmailConsent,admin,{authorizationId:randomUUID(),partyId,contactPointId:riskContactId,purpose:riskPurpose,jurisdiction:"eu",precondition:key("risk-consent")});
   const riskEvaluation=(await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,{accountId:caseAccountId,playbookId:riskPlaybookId,playbookVersion:1n,snapshotId:down.input.snapshotId,precondition:key("risk-evaluate")})).body;
   assert.equal(riskEvaluation.evaluation?.decision,RiskDecision.THRESHOLD_CROSSED);
   const originalRiskTask=riskEvaluation.evaluation?.taskId;
   assert.ok(originalRiskTask);
   await tick();await tick();
   const riskRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:riskRule.ruleId,sourceType:AutomationTrigger.HEALTH_THRESHOLD_CROSSED,sourceId:down.input.snapshotId,expectedRuleVersion:1n})).body.run;
   assert.equal(riskRun?.status,AutomationRunStatus.COMMITTED);
   const riskAction=riskRun?.actionEvidence[0];
   assert.ok(riskAction?.confirmedRequestId);
   const participation=(await fixtureRpc(dispatch,CadenceEnrollmentService.method.getCadenceEnrollment,viewer,{enrollmentId:riskAction.resourceId,receiptIdempotencyKey:riskAction.taskId})).body;
   assert.equal(participation.enrollment?.followupEvidence?.source?.source.case,"riskEvaluation");
   assert.equal(participation.enrollment?.followupEvidence?.originalRequestId,riskEvaluation.receipt?.requestId);
   assert.equal(participation.enrollment?.followupEvidence?.taskId,originalRiskTask);
   assert.equal(participation.enrollment?.followupEvidence?.taskVersion,1n);
   assert.equal(participation.confirmedMutation?.originalRequestId,riskAction.confirmedRequestId);
   await tick();
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollment_events WHERE tenant=? AND enrollment_id=? AND version=1","tenant-a",riskAction.resourceId),[{n:1}]);
   await fixtureRpc(dispatch,CadenceEnrollmentService.method.changeCadenceEnrollment,admin,{enrollmentId:riskAction.resourceId,command:CadenceEnrollmentCommand.CANCEL,precondition:key("risk-enrollment-stop",participation.enrollment?.version)});
   await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...riskRule,enabled:false,precondition:key("risk-rule-stop",1n)});
   console.log(JSON.stringify({event:"crm.wave10.p348-workflow-risk",result:"PASS",original_health_event:true,original_playbook_task:true,original_cadence_receipt:true,one_enrollment:true}));
   const actualHealthPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:healthRule,version:1n,health:{snapshotId:down.input.snapshotId,accountId:caseAccountId,
       previousBand:"watch",currentBand:"at_risk",previousScore:65n,currentScore:53n}
   });
   assert.equal(actualHealthPreview.status,200,formatRpcFailure(actualHealthPreview));
   assert.equal(actualHealthPreview.body.hypotheticalEffects.length,3);
   const healthPersisted=await healthRows();
   assert.deepEqual(healthPersisted.map(r=>[r.source_health_id,r.source_health_previous_id,r.condition_outcome]),[
     [down.input.snapshotId,sameBand.input.snapshotId,"matched"],
     [up.input.snapshotId,still.input.snapshotId,"false"]
   ]);
   for(const row of healthPersisted){
     const read={ruleId:healthRule,sourceType:6,sourceId:String(row.source_health_id),expectedRuleVersion:1n};
     const result=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read);
     assert.equal(result.status,200);
     assert.equal(result.body.run?.sourceRecordId,row.source_health_id);
     assert.equal(result.body.run?.sourcePreviousRecordId,row.source_health_previous_id);
     assert.ok(result.body.run);
     if(row.condition_outcome==="matched"){
       assert.equal(result.body.run.actionEvidence.length,3);
       assert.deepEqual(result.body.run.actionEvidence.map(node=>node.taskId),actualHealthPreview.body.hypotheticalEffects.map(node=>node.taskId));
       assert.deepEqual(result.body.run.actionEvidence.map(node=>node.dependsOnTaskIds),actualHealthPreview.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
       for(const node of result.body.run.actionEvidence){
         const evidence=await sql("SELECT r.original_request_id,t.actor,t.account_id FROM crm_activity_task_receipts r JOIN crm_activity_task_records t ON t.tenant=r.tenant AND t.id=r.key WHERE r.tenant=? AND r.key=?","tenant-a",node.taskId);
         assert.deepEqual(evidence,[{original_request_id:node.confirmedRequestId,actor:"service:crm-automation",account_id:caseAccountId}]);
       }
     }else assert.deepEqual(result.body.run.actionEvidence,[]);
     assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,row.condition_outcome==="matched"?1:0);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...healthPut,enabled:false,precondition:key("health-disable",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-automation-health-threshold",result:"PASS",
     original_customer_success_snapshots:true,baseline_no_backfill:true,unchanged_no_event:true,same_band_score_change_no_event:true,invalid_operands_rejected:true,
     downward_crossing_once:true,upward_condition_false:true,exact_predecessor:true,tenant_isolation:true}));

   // P185 also covers reassignment of original Activities Tasks, without
   // altering its existing owner or treating a repeated read as an event.
   const taskRule="w8-task-assignment-rule-"+suffix;
   const sourceTask="w8-task-assignment-source-"+suffix;
   const taskCreated=await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:sourceTask,accountId:caseAccountId,subject:"Task assignment fixture",
     priority:2,assigneeEmail:"native-a@example.test",precondition:key("task-source")
   });
   assert.equal(taskCreated.status,200,formatRpcFailure(taskCreated));
   const taskPut={ruleId:taskRule,trigger:7,enabled:true,
     taskSubject:"Task assignment follow-up "+suffix,assigneeEmail:person,dueAfterSeconds:0n,
     precondition:key("task-rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,taskPut)).status,200);
   const ownerRule={...taskPut,ruleId:"w8-task-owner-rule-"+suffix,draftActions:[{key:"review",dependsOn:["primary"],subject:"Review "+suffix,priority:3},{key:"follow-up",dependsOn:["primary","review"],subject:"Follow up "+suffix}],
     conditions:{anyOf:[{allOf:[
       {field:AutomationConditionField.PREVIOUS_OWNER_KIND,operator:AutomationConditionOperator.EQUAL,textOperand:"actor"},
       {field:AutomationConditionField.CURRENT_OWNER_KIND,operator:AutomationConditionOperator.EQUAL,textOperand:"team"},
       {field:AutomationConditionField.PREVIOUS_ASSIGNEE_ID,operator:AutomationConditionOperator.IS_PRESENT},
       {field:AutomationConditionField.PREVIOUS_TEAM_ID,operator:AutomationConditionOperator.IS_MISSING},
       {field:AutomationConditionField.CURRENT_ASSIGNEE_ID,operator:AutomationConditionOperator.IS_MISSING},
       {field:AutomationConditionField.CURRENT_TEAM_ID,operator:AutomationConditionOperator.IS_PRESENT}
     ]}]},precondition:key("owner-rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,ownerRule)).status,200);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...ownerRule,conditions:{anyOf:[{allOf:[{field:AutomationConditionField.CURRENT_OWNER_KIND,
       operator:AutomationConditionOperator.EQUAL,textOperand:"invented"}]}]},precondition:key("owner-invalid-kind")
   })).status,400);
   const exactOwnerRule={...taskPut,ruleId:"w8-task-exact-owner-"+suffix,
     conditions:{anyOf:[{allOf:[
       {field:AutomationConditionField.PREVIOUS_ASSIGNEE_ID,operator:AutomationConditionOperator.EQUAL,textOperand:person},
       {field:AutomationConditionField.CURRENT_TEAM_ID,operator:AutomationConditionOperator.EQUAL,textOperand:teamId}
     ]}]},precondition:key("exact-owner")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,exactOwnerRule)).status,200);
   const taskRows=()=>sql("SELECT source_version,source_id,task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_task_assignment_id=? ORDER BY source_version","tenant-a",taskRule,sourceTask);
   await tick();assert.equal((await taskRows()).length,0);
   const assignTask={taskId:sourceTask,assigneeEmail:person,precondition:key("task-assign",1n)};
   assert.equal((await fixtureRpcError(dispatch,tasks.updateTask,viewer,assignTask)).status,403);
   const changedTask=await fixtureRpc(dispatch,tasks.updateTask,admin,assignTask);
   assert.equal(changedTask.status,200,formatRpcFailure(changedTask));
   assert.equal(changedTask.body.task?.version,2n);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,admin,assignTask)).body.receipt?.replayed,true);
   const changedTeam=await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:sourceTask,ownerTeamId:teamId,precondition:key("task-team",2n)
   });
   assert.equal(changedTeam.status,200,formatRpcFailure(changedTeam));
   assert.equal(changedTeam.body.task?.version,3n);
   const ordinaryUpdate=await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:sourceTask,subject:{operation:{case:"set",value:"Ordinary subject change"}},precondition:key("task-title",3n)
   });
   assert.equal(ordinaryUpdate.status,200,formatRpcFailure(ordinaryUpdate));
   assert.equal(ordinaryUpdate.body.task?.version,4n);
   await fixtureRpc(dispatch,tasks.getTask,admin,{taskId:sourceTask});
   await fixtureRpc(dispatch,tasks.getTask,admin,{taskId:sourceTask});
   await tick();await tick();
   const assignments=await taskRows();
   assert.deepEqual(assignments.map(r=>r.source_version),[2,3]);
   assert.notEqual(assignments[0]?.source_id,assignments[1]?.source_id);
   for(const row of assignments){
     const read={ruleId:taskRule,sourceType:7,sourceId:String(row.source_id),expectedRuleVersion:1n};
     const result=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read);
     assert.equal(result.status,200);
     assert.equal(result.body.run?.sourceRecordId,sourceTask);
     assert.equal(result.body.run?.status,2);
     assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,1);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...taskPut,enabled:false,precondition:key("task-rule-disable",1n)
   })).status,200);
   const taskGraphPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:ownerRule.ruleId,version:1n,taskAssignment:{recordId:sourceTask,accountId:caseAccountId,sourceVersion:3n,
       previousAssignment:"actor",currentAssignment:"team",previousAssignee:person,currentTeam:teamId}
   });
   assert.equal(taskGraphPreview.status,200,formatRpcFailure(taskGraphPreview));
   assert.equal(taskGraphPreview.body.hypotheticalEffects.length,3);
   const incompleteOwnerPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:ownerRule.ruleId,version:1n,taskAssignment:{recordId:sourceTask,accountId:caseAccountId,sourceVersion:3n,
       previousAssignment:"actor",currentAssignment:"team",previousAssignee:person}
   });
   assert.equal(incompleteOwnerPreview.status,200,formatRpcFailure(incompleteOwnerPreview));
   assert.equal(incompleteOwnerPreview.body.conditionOutcome,3);
   assert.equal(incompleteOwnerPreview.body.actionPlanned,false);
   assert.deepEqual(incompleteOwnerPreview.body.hypotheticalEffects,[]);
   const ownerRuns=await sql("SELECT source_version,condition_outcome,task_id,source_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_version","tenant-a",ownerRule.ruleId);
   for(const row of ownerRuns){
     const result=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:ownerRule.ruleId,sourceType:7,sourceId:String(row.source_id),expectedRuleVersion:1n});
     assert.equal(result.status,200);
     assert.ok(result.body.run);
     if(row.source_version===3){
       assert.equal(result.body.run.actionEvidence.length,3);
       assert.deepEqual(result.body.run.actionEvidence.map(node=>node.taskId),taskGraphPreview.body.hypotheticalEffects.map(node=>node.taskId));
       assert.deepEqual(result.body.run.actionEvidence.map(node=>node.dependsOnTaskIds),taskGraphPreview.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
       for(const node of result.body.run.actionEvidence){
         const evidence=await sql("SELECT r.original_request_id,t.actor,t.account_id FROM crm_activity_task_receipts r JOIN crm_activity_task_records t ON t.tenant=r.tenant AND t.id=r.key WHERE r.tenant=? AND r.key=?","tenant-a",node.taskId);
         assert.deepEqual(evidence,[{original_request_id:node.confirmedRequestId,actor:"service:crm-automation",account_id:caseAccountId}]);
       }
     }else assert.deepEqual(result.body.run.actionEvidence,[]);
   }
   assert.deepEqual(ownerRuns.map(row=>[row.source_version,row.condition_outcome]),[[2,"false"],[3,"matched"]]);
   for(const row of ownerRuns)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,row.condition_outcome==="matched"?1:0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...ownerRule,enabled:false,precondition:key("owner-disable",1n)
   })).status,200);
   const exactOwnerRuns=await sql("SELECT source_version,condition_outcome,task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_version","tenant-a",exactOwnerRule.ruleId);
   assert.deepEqual(exactOwnerRuns.map(row=>[row.source_version,row.condition_outcome]),[[2,"false"],[3,"matched"]]);
   for(const row of exactOwnerRuns)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,row.condition_outcome==="matched"?1:0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...exactOwnerRule,enabled:false,precondition:key("exact-owner-disable",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-automation-task-assignment",result:"PASS",exact_assignee_team_predicates:true,owner_kind_transition_predicates:true,
     original_task_receipts:true,actor_reassignment:true,team_reassignment:true,
     read_and_subject_ignored:true,replay_once:true,tenant_isolation:true}));

   // The new assignment-triggered mutation operates on the original
   // source revision, not on the follow-up task or an invented snapshot.
   const sourceMutationId="w10-assignment-mutation-"+suffix;
   const targetId="w10-assignment-target-"+suffix;
   const patchRule={...taskPut,ruleId:sourceMutationId,omitPrimaryTask:true,
     draftActions:[{key:"assign-back",kind:2,targetActionKey:"source-task",dependsOn:[],subject:"",
       assigneeEmail:"native-a@example.test",priority:TaskPriority.URGENT}],
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.ACCOUNT_ID,
       operator:AutomationConditionOperator.EQUAL,textOperand:caseAccountId},{
       field:AutomationConditionField.CURRENT_ASSIGNEE_ID,
       operator:AutomationConditionOperator.EQUAL,textOperand:person}]}]},
     precondition:key("source-mutation-rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,patchRule)).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{taskId:targetId,accountId:caseAccountId,
     subject:"Existing assigned task",assigneeEmail:"native-a@example.test",priority:2,precondition:key("source-mutation-task")})).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,admin,{taskId:targetId,assigneeEmail:person,
     precondition:key("source-mutation-assign",1n)})).status,200);
   const previewInput={ruleId:sourceMutationId,version:1n,taskAssignment:{recordId:targetId,accountId:caseAccountId,sourceVersion:2n,
     previousAssignment:"actor",currentAssignment:"actor",previousAssignee:"native-a@example.test",currentAssignee:person}};
   const sourcePreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,previewInput);
   assert.equal(sourcePreview.status,200,formatRpcFailure(sourcePreview));
   assert.equal(sourcePreview.body.hypotheticalEffects[0]?.resourceId,targetId);
   assert.equal(sourcePreview.body.hypotheticalEffects[0]?.expectedResourceVersion,2n);
   assert.equal(sourcePreview.body.synthetic,false);
   const forgedPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ...previewInput,taskAssignment:{...previewInput.taskAssignment,currentAssignee:"native-a@example.test"}
   });
   assert.equal(forgedPreview.status,200,formatRpcFailure(forgedPreview));
   assert.equal(forgedPreview.body.synthetic,false);
   assert.deepEqual(forgedPreview.body.conditionEvidence,sourcePreview.body.conditionEvidence);
   assert.deepEqual(forgedPreview.body.hypotheticalEffects,sourcePreview.body.hypotheticalEffects);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,viewer,{
     ...previewInput,taskAssignment:{...previewInput.taskAssignment,sourceVersion:99n}
   })).status,404);
   await tick();await tick();
   const sourceRuns=()=>sql("SELECT source_version,source_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_task_assignment_id=? ORDER BY source_version","tenant-a",sourceMutationId,targetId);
   const originalRuns=await sourceRuns();
   assert.deepEqual(originalRuns.map(row=>[row.source_version,row.status]),[[2,"committed"]]);
   const originalRead={ruleId:sourceMutationId,sourceType:7,sourceId:String(originalRuns[0]?.source_id),expectedRuleVersion:1n};
   const originalRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,originalRead)).body.run;
   assert.equal(originalRun?.omitPrimaryTask,true);
   assert.equal(originalRun?.actionEvidence.length,1);
   assert.equal(sourcePreview.body.hypotheticalEffects.length,1);
   const originalEffect=originalRun?.actionEvidence[0];assert.ok(originalEffect);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",originalRun!.taskId),[]);
   assert.equal(originalEffect.resourceId,targetId);assert.equal(originalEffect.expectedResourceVersion,2n);
   const [targetRecord]=await sql("SELECT version,state,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",targetId);
   assert.equal(Number(targetRecord?.version),3);
   const targetState=JSON.parse(String(targetRecord?.state));
   assert.equal(targetState.owner.actor_id,"native-a@example.test");assert.equal(targetState.priority,"urgent");
   assert.equal(targetState.subject,"Existing assigned task");assert.equal(targetRecord?.actor,"service:crm-automation");
   const [originalReceipt]=await sql("SELECT state,original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",originalEffect.taskId);
   assert.equal(originalReceipt?.original_request_id,originalEffect.confirmedRequestId);
   assert.equal(JSON.parse(String(originalReceipt?.state)).task_id,targetId);
   await reloadAutomationWorker();await tick();
   assert.deepEqual(await sourceRuns(),originalRuns,"a rule cannot consume its own reassignment receipt");
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...patchRule,enabled:false,precondition:key("source-mutation-disable",1n)})).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-existing-assigned-task",result:"PASS",source_version:2,original_owner_receipt:true,no_self_retrigger:true,reload:true}));

   // Approval is also available for an actual overdue timer. Use a dedicated
   // Account condition so the rule cannot authorize unrelated fixture Tasks.
   const overdueRuleId="w8-overdue-gate-"+suffix;
   const overduePut={ruleId:overdueRuleId,trigger:AutomationTrigger.TASK_OVERDUE,enabled:true,
     taskSubject:"Approved overdue follow-up",assigneeEmail:person,dueAfterSeconds:0n,
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.ACCOUNT_ID,
       operator:AutomationConditionOperator.EQUAL,textOperand:caseAccountId}]}]},
     approvalPolicy:{mode:1,firstApprover:"native-a@example.test",secondApprover:"",delaySeconds:0n,expirySeconds:3600n},
     precondition:key("overdue-gate")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,overduePut)).status,200);
   const dueSeconds=BigInt(Math.floor(Date.now()/1000)-10);
   const sources=["w8-overdue-approved-"+suffix,"w8-overdue-stale-"+suffix];
   for(const [index,taskId] of sources.entries()){
     assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
       taskId,accountId:caseAccountId,subject:"Overdue gate "+index,priority:2,
       assigneeEmail:person,dueAt:{seconds:dueSeconds,nanos:0},precondition:key("overdue-source-"+index)
     })).status,200);
   }
   await tick();await tick();
   const read=(sourceId:string)=>({ruleId:overdueRuleId,sourceType:AutomationTrigger.TASK_OVERDUE,
     sourceId,expectedRuleVersion:1n});
   const get=async(sourceId:string)=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read(sourceId))).body.run;
   const approvedRun=await get(sources[0]!),stale=await get(sources[1]!);
   assert.ok(approvedRun?.approvalGate&&stale?.approvalGate);
   assert.equal(approvedRun.approvalGate.status,1);assert.equal(stale.approvalGate.status,1);
   const receipts=(id:string)=>sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",id);
   assert.equal((await receipts(approvedRun.taskId))[0]?.n,0);
   assert.equal((await receipts(stale.taskId))[0]?.n,0);
   const vote=(sourceId:string,taskId:string,label:string)=>({ruleId:overdueRuleId,sourceType:AutomationTrigger.TASK_OVERDUE,
     sourceId,ruleVersion:1n,expectedTaskId:taskId,decision:1,precondition:key(label)});
   const input=vote(sources[0]!,approvedRun.taskId,"overdue-vote");
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,viewer,input)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,tenantB,input)).status,404);
   assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,input)).status,200);
   assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,input)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:sources[1]!,dueAt:{operation:{case:"set",value:{seconds:dueSeconds+86400n,nanos:0}}},
     precondition:key("overdue-reschedule",1n)
   })).status,200);
   // The live source fence now closes both rule-level and action-level
   // approval gates before Cron persists the stale observation.
   const staleInput=vote(sources[1]!,stale.taskId,"stale-vote");
   const staleDecisions=()=>sql("SELECT COUNT(*) n FROM crm_activity_automation_approval_decisions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND a.source_id=?","tenant-a",overdueRuleId,sources[1]!);
   const assertStaleVoteDenied=async()=>{
     const denied=await fixtureRpcError(dispatch,automation.decideAutomationApproval,admin,staleInput);
     assert.equal(denied.status,400);
     assert.equal(denied.body.code,"failed_precondition");
     assert.deepEqual(await staleDecisions(),[{n:0}]);
     assert.equal((await receipts(stale.taskId))[0]?.n,0);
   };
   assert.equal((await get(sources[1]!))?.approvalGate?.status,AutomationApprovalGateStatus.SOURCE_STALE);
   await assertStaleVoteDenied();
   await reloadAutomationWorker();
   await tick();await tick();
   assert.equal((await get(sources[0]!))?.status,2);
   assert.equal((await receipts(approvedRun.taskId))[0]?.n,1);
   const fenced=await get(sources[1]!);
   assert.equal(fenced?.disposition,AutomationRunDisposition.SOURCE_STALE);assert.equal(fenced?.attemptCount,0n);
   assert.equal(fenced?.approvalGate?.status,AutomationApprovalGateStatus.SOURCE_STALE);
   await assertStaleVoteDenied();
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...overduePut,enabled:false,precondition:key("overdue-gate-disable",1n)
   })).status,200);
   // Remove the old due source from later overdue-rule discovery.
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:sources[0]!,dueAt:{operation:{case:"set",value:{seconds:dueSeconds+86400n,nanos:0}}},
     precondition:key("overdue-cleanup",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-overdue-approval",result:"PASS",
     real_timer:true,zero_before_vote:true,viewer_denied:true,tenant_denied:true,
     receipt_replay:true,reload:true,approved_once:true,rescheduled_source_fenced:true,stale_vote_denied_before_and_after_cron:true}));

   // An original Task can stop being overdue while the pinned run is
   // waiting for its execution deadline. Both the real scheduler and the
   // atomic attempt boundary must observe the current episode.
   const waitRuleId="w10-overdue-live-wait-"+suffix;
   const waitPredicates=[
     {field:AutomationConditionField.ACCOUNT_ID,operator:AutomationConditionOperator.EQUAL,textOperand:caseAccountId},
     {field:AutomationConditionField.SOURCE_TASK_PRIORITY,operator:AutomationConditionOperator.EQUAL,textOperand:"urgent"}
   ];
   const waitCandidate={ruleId:waitRuleId,trigger:AutomationTrigger.TASK_OVERDUE,enabled:true,
     taskSubject:"Overdue after wait "+suffix,assigneeEmail:person,dueAfterSeconds:0n,waitAfterSeconds:120n,
     conditions:{anyOf:[AutomationConditionOperator.IS_TRUE,AutomationConditionOperator.IS_FALSE].map(operator=>({
       allOf:[...waitPredicates,{field:AutomationConditionField.SOURCE_TASK_HAS_REMINDER,operator}]
     }))}};
   const waitPut={...waitCandidate,precondition:key("overdue-live-wait")};
   const waitPublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,waitPut);
   assert.equal(waitPublished.status,200,formatRpcFailure(waitPublished));
   assert.deepEqual(waitPublished.body.rule?.conditions?.anyOf.map(group=>group.allOf.at(-1)?.operator),
     [AutomationConditionOperator.IS_TRUE,AutomationConditionOperator.IS_FALSE]);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     baseVersion:0n,candidate:{...waitCandidate,ruleId:"wrong-reminder-trigger-"+suffix,trigger:AutomationTrigger.INTERACTION_CREATED,
       conditions:{anyOf:[{allOf:[{field:AutomationConditionField.SOURCE_TASK_HAS_REMINDER,operator:AutomationConditionOperator.IS_FALSE}]}]}}
   })).status,400);
   const liveSources=["w10-overdue-live-control-"+suffix,"w10-overdue-live-complete-"+suffix];
   const dueMillis=Math.ceil((Date.now()+60_000)/1000)*1000;
   for(const [index,taskId] of liveSources.entries()){
     assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
       taskId,accountId:caseAccountId,subject:"Overdue wait "+index,priority:TaskPriority.URGENT,
       assigneeEmail:person,dueAt:{seconds:BigInt(dueMillis/1000),nanos:0},
       ...(index===0?{reminderAt:{seconds:BigInt(dueMillis/1000)-10n,nanos:0}}:{}),
       precondition:key("overdue-live-source-"+index)
     })).status,200);
   }
   const liveTick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   await liveTick(dueMillis);
   const liveRead=async(sourceId:string)=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId:waitRuleId,sourceType:AutomationTrigger.TASK_OVERDUE,sourceId,expectedRuleVersion:1n
   })).body.run;
   const control=await liveRead(liveSources[0]!);
   const invalidated=await liveRead(liveSources[1]!);
   assert.ok(control&&invalidated);
   assert.deepEqual(control.conditionEvidence.map(group=>group.predicateOutcomes.at(-1)),
     [AutomationConditionOutcome.MATCHED,AutomationConditionOutcome.FALSE]);
   assert.deepEqual(invalidated.conditionEvidence.map(group=>group.predicateOutcomes.at(-1)),
     [AutomationConditionOutcome.FALSE,AutomationConditionOutcome.MATCHED]);
   console.log(JSON.stringify({event:"crm.native-w10-task-reminder-condition",result:"PASS",published_operators:true,
     original_task_true_and_false:true,wrong_trigger_denied:true}));
   assert.equal(control.disposition,AutomationRunDisposition.WAITING_TIME);
   assert.equal(invalidated.disposition,AutomationRunDisposition.WAITING_TIME);
   assert.equal(control.attemptCount,0n);assert.equal(invalidated.attemptCount,0n);
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,admin,{
     taskId:liveSources[1]!,precondition:key("overdue-live-complete",1n)
   })).status,200);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_overdue_source_invalid s JOIN crm_activity_automation_runs a ON a.tenant=s.tenant AND a.seq=s.run_seq WHERE a.tenant=? AND a.rule_id=? AND a.source_id=?","tenant-a",waitRuleId,liveSources[1]!))[0]?.n,1);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_runs SET attempt_count=attempt_count+1 WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",waitRuleId,liveSources[1]!),/AUTOMATION_TASK_SOURCE_STALE/);
   await reloadAutomationWorker();
   await liveTick(Number(control.waitUntilUnixMillis)-1);
   assert.equal((await receipts(control.taskId))[0]?.n,0);
   await liveTick(Number(control.waitUntilUnixMillis));await liveTick(Number(control.waitUntilUnixMillis));
   const controlAfter=await liveRead(liveSources[0]!);
   const invalidAfter=await liveRead(liveSources[1]!);
   assert.equal(controlAfter?.status,2);assert.equal((await receipts(control.taskId))[0]?.n,1);
   assert.equal(invalidAfter?.disposition,AutomationRunDisposition.SOURCE_STALE);
   assert.equal(invalidAfter?.attemptCount,0n);assert.equal((await receipts(invalidated.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:liveSources[1]!})).body.task?.status,TaskStatus.COMPLETED);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...waitPut,enabled:false,precondition:key("overdue-live-disable",1n)
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,admin,{
     taskId:liveSources[0]!,precondition:key("overdue-live-cleanup",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-overdue-live-wait",result:"PASS",source_completion_observed:true,atomic_attempt_denied:true,zero_stale_receipt:true,control_once:true,reload:true}));
 })();
 // SK-08A: preserve the signed manual Interaction workflow while scheduled
 // Deal and Task sources use the same durable run ledger and original Task owner.
 await (async function manualInteractionRecovery() {
   const suffix=randomUUID(),ruleId="automation-rule-"+suffix;
   const sourceId="automation-source-"+suffix;
   const person="automation-person-"+suffix+"@example.test";
   const rkey=(label: string,version?: bigint)=>({idempotencyKey:"automation-"+label+"-"+suffix,
     ...(version===undefined?{}:{expectedVersion:version})});
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:rkey("provision")
   })).status,200);
   const put={ruleId,trigger:1,enabled:true,
     taskSubject:"SK08A customer follow-up",assigneeEmail:person,
     dueAfterSeconds:3600n,precondition:rkey("rule")};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,put)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...put,trigger:0,precondition:rkey("unsupported")
   })).status,400);
   const created=await fixtureRpc(dispatch,automation.putAutomationRule,admin,put);
   assert.equal(created.status,200,formatRpcFailure(created));
   assert.equal(created.body.rule?.version,1n);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,put)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...put,taskSubject:"Another intent, same key"
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,tenantB,{ruleId})).status,404);
   const read=await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{
     ruleId,receiptIdempotencyKey:put.precondition.idempotencyKey
   });
   assert.equal(read.status,200);
   assert.deepEqual(read.body.rule,created.body.rule);
   assert.equal(read.body.confirmedMutation?.resourceVersion,1n);
   const all=await fixtureRpc(dispatch,automation.listAutomationRules,viewer,{page:{pageSize:100}});
   assert.equal(all.status,200);
   assert.ok(all.body.rules.some(value=>value.ruleId===ruleId));
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=?",
     "tenant-a",ruleId))[0]?.n,1);
   const interactionInput=(id: string,label: string)=>({
     interactionId:id,accountId,kind:1,text:"Automated interaction "+label,
     occurredAt:{seconds:1780000000n,nanos:0},
     precondition:rkey("interaction-"+label)
   });
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,
     interactionInput(sourceId,"one"))).status,200);
   const runInput=(id: string,keyLabel: string)=>({ruleId,interactionId:id,
     expectedRuleVersion:1n,precondition:rkey(keyLabel)});
   const runRace=async(input: ReturnType<typeof runInput>)=>{
     const response=await fixtureRpcRace(dispatch,automation.runInteractionAutomation,admin,input);
     return {status:response.status};
   };
   const firstRun=runInput(sourceId,"run");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,firstRun)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,tenantB,firstRun)).status,404);
   const startCount=(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id LIKE 'automation-%'",
     "tenant-a"))[0]?.n;
   assert.ok(typeof startCount==="number");
   const executed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,firstRun);
   assert.equal(executed.status,200,formatRpcFailure(executed));
   assert.equal(executed.body.receipt?.resourceVersion,1n);
   assert.equal(executed.body.run?.status,2);
   assert.equal(executed.body.run?.disposition,1);
   assert.equal(executed.body.run?.attemptCount,1n);
   assert.equal(executed.body.run?.canCancel,false);
   assert.ok(executed.body.run);
   const taskId=executed.body.run.taskId;
   const task=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId})).body.task;
   assert.ok(task?.owner?.owner.value && task.dueAt);
   assert.equal(task.accountId,accountId);
   assert.equal(task.subject,put.taskSubject);
   assert.equal(task.owner.owner.value,person);
   assert.equal(task.status,1);
   assert.ok(task.dueAt.seconds>0n);
   const replay=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,firstRun);
   assert.equal(replay.status,200,formatRpcFailure(replay));
   assert.equal(replay.body.receipt?.replayed,true);
   assert.equal(replay.body.run?.taskId,taskId);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id LIKE 'automation-%'",
     "tenant-a"))[0]?.n,startCount+1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",taskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     "tenant-a",taskId))[0]?.n,1);
   const proof=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:sourceId,receiptIdempotencyKey:firstRun.precondition.idempotencyKey
   });
   assert.equal(proof.status,200);
   assert.equal(proof.body.confirmedMutation?.resourceVersion,1n);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:sourceId,receiptIdempotencyKey:"wrong-request-key"
   })).body.confirmedMutation,undefined);
   assert.ok((await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:25}}))
     .body.runs.some(x=>x.taskId===taskId&&x.status===2));
   assert.equal((await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,{ruleId,page:{pageSize:25}}))
     .body.runs.length,0);
   // Tenant execution pause is independent of navigation and preserves original receipts.
   const workspace=(await fixtureRpc(dispatch,member.getWorkspaceSettings,admin,{})).body.settings;
   assert.ok(workspace?.values);
   const pauseValues={...workspace.values,automationPaused:true};
   const pausePreview=await fixtureRpc(dispatch,member.previewWorkspaceSettings,admin,{baseVersion:workspace.version,values:pauseValues});
   assert.equal(pausePreview.body.automationExecutionChanged,true);
   assert.equal((await fixtureRpc(dispatch,member.getWorkspaceSettings,viewer,{})).body.settings?.values?.automationPaused,false);
   const pauseRequest={values:pauseValues,precondition:rkey("module-pause",workspace.version)};
   assert.equal((await fixtureRpcError(dispatch,member.publishWorkspaceSettings,viewer,pauseRequest)).status,403);
   const paused=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,pauseRequest);
   assert.equal(paused.status,200,formatRpcFailure(paused));
   assert.equal(paused.body.settings?.values?.automationPaused,true);
   assert.equal((await fixtureRpc(dispatch,member.getWorkspaceSettings,tenantB,{})).body.settings?.values?.automationPaused,false);
   const moduleBlockedSource="automation-paused-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(moduleBlockedSource,"module-paused"))).status,200);
   const moduleBlockedInput=runInput(moduleBlockedSource,"module-paused-run");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,moduleBlockedInput)).status,400);
   assert.deepEqual(await sql("SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",ruleId,moduleBlockedSource),[]);
   const pausedReplay=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,firstRun);
   assert.equal(pausedReplay.status,200,formatRpcFailure(pausedReplay));
   assert.equal(pausedReplay.body.receipt?.replayed,true);
   assert.equal(pausedReplay.body.run?.taskId,taskId);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",taskId))[0]?.n,1);
   const resumed=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,{
     values:workspace.values,precondition:rkey("module-resume",workspace.version+1n)
   });
   assert.equal(resumed.status,200,formatRpcFailure(resumed));
   assert.equal(resumed.body.settings?.values?.automationPaused,false);
   assert.equal((await fixtureRpc(dispatch,member.getWorkspaceSettings,viewer,{version:workspace.version+1n})).body.settings?.values?.automationPaused,true);
   const afterResume=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,moduleBlockedInput);
   assert.equal(afterResume.status,200,formatRpcFailure(afterResume));
   assert.equal(afterResume.body.run?.status,2);
   console.log(JSON.stringify({event:"crm.native-w10-automation-module-policy",result:"PASS",manual_denied:true,original_receipt_replayed:true,tenant_isolation:true,immutable_restore:true,resumed:true}));
   await verifyAutomationUpgrade(sql,ruleId,taskId);
   // A pending run preserves the exact snapshot after human revocation. It
   // cannot create a Task until that human is reactivated by signed Access.
   const second="automation-second-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,
     interactionInput(second,"two"))).status,200);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:false,precondition:rkey("revoke",1n)
   })).status,200);
   const alias=runInput(sourceId,"run-alias");
   const aliasReplay=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,alias);
   assert.equal(aliasReplay.status,200,formatRpcFailure(aliasReplay));
   assert.equal(aliasReplay.body.receipt?.replayed,true);
   assert.equal(aliasReplay.body.run?.taskId,taskId);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:sourceId,receiptIdempotencyKey:alias.precondition.idempotencyKey
   })).body.confirmedMutation?.resourceVersion,1n);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
     ...alias,expectedRuleVersion:2n
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
     ...firstRun,interactionId:second
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
     ...alias,interactionId:second
   })).status,409);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:second
   })).status,404);
   const secondInput=runInput(second,"run-two");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,secondInput)).status,400);
   const pending=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:second});
   assert.equal(pending.status,200);
   assert.equal(pending.body.run?.status,1);
   assert.equal(pending.body.run?.disposition,3);
   assert.equal(pending.body.run?.attemptCount,0n);
   assert.equal(pending.body.run?.canCancel,true);
   assert.equal(pending.body.confirmedMutation,undefined);
   const waitingList=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:25}});
   assert.equal(waitingList.body.runs.find(x=>x.interactionId===second)?.disposition,3);
   const auditBeforeFiltered=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
   const pendingOnly=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{
     ruleId,ruleVersion:1n,status:AutomationRunStatus.PENDING,page:{pageSize:1}
   });
   assert.equal(pendingOnly.status,200,formatRpcFailure(pendingOnly));
   assert.deepEqual(pendingOnly.body.runs.map(run=>run.interactionId),[second]);
   const committedOnly=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{
     ruleId,ruleVersion:1n,status:AutomationRunStatus.COMMITTED,page:{pageSize:1}
   });
   assert.equal(committedOnly.status,200,formatRpcFailure(committedOnly));
   assert.deepEqual(committedOnly.body.runs.map(run=>run.interactionId),[sourceId]);
   assert.deepEqual((await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{
     ruleId,ruleVersion:2n,status:AutomationRunStatus.PENDING
   })).body.runs,[]);
   assert.deepEqual((await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,{
     ruleId,ruleVersion:1n,status:AutomationRunStatus.PENDING
   })).body.runs,[]);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{ruleVersion:1n})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{ruleId,ruleVersion:0n})).status,400);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),auditBeforeFiltered);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:true,precondition:rkey("reactivate",2n)
   })).status,200);
   const ready=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:second});
   assert.equal(ready.body.run?.disposition,2);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
     ...runInput(second,"wrong-pinned-version"),expectedRuleVersion:2n
   })).status,400);
   const recovered=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,secondInput);
   assert.equal(recovered.status,200,formatRpcFailure(recovered));
   assert.equal(recovered.body.run?.status,2);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,secondInput))
     .body.receipt?.replayed,true);
   // Concurrent distinct sources with a single request key: at most one
   // claim and one original Task. The losing source must have no run row.
   const raceA="automation-key-race-a-"+suffix,raceB="automation-key-race-b-"+suffix;
   for(const [id,label] of [[raceA,"key-a"],[raceB,"key-b"]] as const)
     assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(id,label))).status,200);
   const keyRace=await Promise.all([raceA,raceB].map(id=>
     runRace(runInput(id,"shared-key"))));
   assert.deepEqual(keyRace.map(x=>x.status).sort((a,b)=>a-b),[200,409]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND interaction_id IN (?,?)",
     "tenant-a",ruleId,raceA,raceB))[0]?.n,1);

   // Native D1 task-audit failure: actual write rolls back, attempt is
   // durably bounded and the original intent remains available for recovery.
   const exhausted="automation-exhausted-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(exhausted,"exhausted"))).status,200);
   const exhaustedInput=runInput(exhausted,"exhausted-run");
   const recoverable="automation-recoverable-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(recoverable,"recoverable"))).status,200);
   const recoverableInput=runInput(recoverable,"recoverable-run");
   await sql("CREATE TRIGGER fixture_fail_automation_task BEFORE INSERT ON crm_audit "+
     "WHEN NEW.action='activity_tasks.create' BEGIN SELECT RAISE(ABORT,'fixture task rollback'); END;");
   let failed: Awaited<ReturnType<typeof getRun>> | undefined;
   const getRun=async()=>{
     const result=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:exhausted});
     assert.ok(result.body.run);
     return result.body.run;
   };
   try {
     for(let i=1;i<=5;i++){
       assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,exhaustedInput)).status,503);
       failed=await getRun();
       assert.equal(failed.attemptCount,BigInt(i));
       assert.equal(failed.disposition,i===5?8:7);
       assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,exhaustedInput)).status,400);
       // Seed elapsed backoff in the same native D1; no wall-clock sleeps.
       if(i<5)await sql("UPDATE crm_activity_automation_runs SET next_attempt_at_unix_millis=0 WHERE tenant=? AND task_id=?","tenant-a",failed.taskId);
     }
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,recoverableInput)).status,503);
   }finally{await sql("DROP TRIGGER fixture_fail_automation_task");}
   const recoverableRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:recoverable})).body.run;
   assert.ok(recoverableRun);
   assert.equal(recoverableRun.attemptCount,1n);
   await sql("UPDATE crm_activity_automation_runs SET next_attempt_at_unix_millis=0 WHERE tenant=? AND task_id=?","tenant-a",recoverableRun.taskId);
   const recoveredError=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,recoverableInput);
   assert.equal(recoveredError.status,200,formatRpcFailure(recoveredError));
   assert.equal(recoveredError.body.run?.status,2);
   assert.equal(recoveredError.body.run?.attemptCount,2n);
   assert.ok(!recoveredError.body.run?.lastErrorCode);
   const errorSummaryQuery={ruleId,ruleVersion:1n,includeSummary:true,status:AutomationRunStatus.COMMITTED,page:{pageSize:1}};
   const recoveredSummary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,errorSummaryQuery);
   assert.equal(recoveredSummary.status,200,formatRpcFailure(recoveredSummary));
   assert.equal(recoveredSummary.body.summary?.historyErrorEvents,1n);
   assert.equal(recoveredSummary.body.summary?.runsWithHistoryErrors,1n);
   assert.equal(recoveredSummary.body.summary?.committedAfterHistoryError,1n);
   assert.equal(recoveredSummary.body.summary?.withCurrentError,0n);
   const hiddenErrors=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,errorSummaryQuery);
   assert.equal(hiddenErrors.body.summary?.historyErrorEvents,0n);
   assert.equal(hiddenErrors.body.summary?.committedAfterHistoryError,0n);
   assert.ok(failed);
   assert.equal(failed.stepHistory.filter(step=>step.kind===4).length,5);
   assert.equal(failed.stepHistory.filter(step=>step.kind===8).length,5);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",failed.taskId))[0]?.n,0);
   const stoppedQueue={ruleId,ruleVersion:1n,includeSummary:true,stoppedFailuresOnly:true,page:{pageSize:1}};
   const stoppedResult=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,stoppedQueue);
   assert.equal(stoppedResult.status,200,formatRpcFailure(stoppedResult));
   assert.deepEqual(stoppedResult.body.runs.map(run=>run.taskId),[failed.taskId]);
   assert.equal(stoppedResult.body.summary?.total,1n);
   assert.equal(stoppedResult.body.runs[0]?.disposition,8);
   assert.equal(stoppedResult.body.pageInfo?.nextPageToken??"","");
   const hiddenStopped=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,stoppedQueue);
   assert.deepEqual(hiddenStopped.body.runs,[]);assert.equal(hiddenStopped.body.summary?.total,0n);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{...stoppedQueue,needsReconciliation:true})).status,400);
   const cancelInput={ruleId,interactionId:exhausted,expectedRuleVersion:1n,precondition:rkey("cancel-exhausted")};
   assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,viewer,cancelInput)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,tenantB,cancelInput)).status,404);
   assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,admin,{
     ...cancelInput,precondition:exhaustedInput.precondition
   })).status,409);
   const cancelled=await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,cancelInput);
   assert.equal(cancelled.status,200,formatRpcFailure(cancelled));
   assert.equal(cancelled.body.run?.status,3);
   assert.equal(cancelled.body.run?.disposition,9);
   assert.equal(cancelled.body.run?.canCancel,false);
   assert.ok(cancelled.body.run);
   await assertAdministrativeDecision(cancelled.body.receipt?.originalRequestId,"activities.automation.run.cancel",cancelled.body.run.taskId);
   const afterCancelQueue=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,stoppedQueue);
   assert.deepEqual(afterCancelQueue.body.runs,[]);assert.equal(afterCancelQueue.body.summary?.total,0n);
   const cancelledErrors=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...errorSummaryQuery,status:AutomationRunStatus.CANCELLED});
   assert.equal(cancelledErrors.status,200,formatRpcFailure(cancelledErrors));
   assert.equal(cancelledErrors.body.summary?.historyErrorEvents,5n);
   assert.equal(cancelledErrors.body.summary?.runsWithHistoryErrors,1n);
   assert.equal(cancelledErrors.body.summary?.committedAfterHistoryError,0n);
   const failuresQuery={ruleId,ruleVersion:1n,withHistoryErrors:true,includeSummary:true,page:{pageSize:1}};
   const failures=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,failuresQuery);
   assert.equal(failures.status,200,formatRpcFailure(failures));
   assert.equal(failures.body.summary?.total,2n);
   assert.equal(failures.body.summary?.historyErrorEvents,6n);
   assert.equal(failures.body.runs.length,1);
   const failureNext=failures.body.pageInfo?.nextPageToken;
   assert.ok(failureNext);
   const failuresNext=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{
     ...failuresQuery,page:{pageSize:1,pageToken:failureNext}
   });
   assert.deepEqual(failuresNext.body.summary,failures.body.summary);
   assert.deepEqual(new Set([...failures.body.runs,...failuresNext.body.runs].map(run=>run.taskId)),
     new Set([failed.taskId,recoverableRun.taskId]));
   const committedFailures=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{
     ...failuresQuery,status:AutomationRunStatus.COMMITTED
   });
   assert.equal(committedFailures.body.summary?.total,1n);
   assert.equal(committedFailures.body.runs[0]?.taskId,recoverableRun.taskId);
   const foreignFailures=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,failuresQuery);
   assert.equal(foreignFailures.body.summary?.total,0n);
   assert.deepEqual(foreignFailures.body.runs,[]);
   const targetRun=[...failures.body.runs,...failuresNext.body.runs].find(run=>run.taskId===failed.taskId);
   assert.ok(targetRun);
   for(const lookupId of [targetRun.sourceId,targetRun.sourceEventId,targetRun.taskId,targetRun.originalRequestId]){
     assert.ok(lookupId);
     const exact=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...failuresQuery,lookupId});
     assert.equal(exact.status,200,formatRpcFailure(exact));
     assert.deepEqual(exact.body.runs.map(run=>run.taskId),[failed.taskId]);
     assert.equal(exact.body.summary?.total,1n);
     assert.equal(exact.body.pageInfo?.nextPageToken??"","");
     const foreign=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,{...failuresQuery,lookupId});
     assert.deepEqual(foreign.body.runs,[]);
     assert.equal(foreign.body.summary?.total,0n);
   }
   const missing=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...failuresQuery,lookupId:targetRun.taskId+"-absent"});
   assert.deepEqual(missing.body.runs,[]);assert.equal(missing.body.summary?.total,0n);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{...failuresQuery,lookupId:" "+targetRun.taskId})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{...failuresQuery,lookupId:"x".repeat(201)})).status,400);
   assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,cancelInput)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:exhausted,receiptIdempotencyKey:cancelInput.precondition.idempotencyKey
   })).body.confirmedMutation?.originalRequestId,cancelled.body.receipt?.originalRequestId);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:exhausted,receiptIdempotencyKey:exhaustedInput.precondition.idempotencyKey
   })).body.confirmedMutation,undefined);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,exhaustedInput)).status,400);
   await assert.rejects(()=>sql(
     "INSERT INTO crm_activity_task_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor) "+
     "SELECT tenant,?,account_id,state,version,?,idem_digest,request_id,actor FROM crm_activity_task_records WHERE tenant=? AND id=?",
     failed.taskId,failed.taskId,"tenant-a",taskId),/AUTOMATION_TASK_LEASE_REQUIRED/);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activities.automation.run.cancel'","tenant-a",failed.taskId))[0]?.n,1);
   assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,admin,{
     ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:rkey("cancel-committed")
   })).status,400);
   // Two real signed calls to one run may return a replay or contention.
   // Neither can create a second Task or consume another successful attempt.
   const leaseRace="automation-lease-race-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(leaseRace,"lease-race"))).status,200);
   const leaseResults=await Promise.all(["lease-a","lease-b"].map(key=>
     runRace(runInput(leaseRace,key))));
   assert.ok(leaseResults.some(x=>x.status===200));
   assert.ok(leaseResults.every(x=>[200,409].includes(x.status)));
   const leaseRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:leaseRace})).body.run;
   assert.ok(leaseRun);
   assert.equal(leaseRun.attemptCount,1n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'","tenant-a",leaseRun.taskId))[0]?.n,1);
   // Keep one durable claim without a Task; test the commit-time D1 guard
   // against the exact pending row after rule revocation, not a mock.
   const blocked="automation-blocked-"+suffix;
   // Separate rule holders let the tenant cap be tested below while the
   // target rule still has capacity. Publish before revoking the assignee.
   const tenantQuotaRules=Array.from({length:4},(_,i)=>"automation-tenant-capacity-"+i+"-"+suffix);
   for(const [i,id] of tenantQuotaRules.entries()){
     const createdQuotaRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
       ...put,ruleId:id,precondition:rkey("tenant-capacity-rule-"+i)
     });
     assert.equal(createdQuotaRule.status,200,formatRpcFailure(createdQuotaRule));
   }
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(blocked,"blocked"))).status,200);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:false,precondition:rkey("revoke-blocked",3n)
   })).status,200);
   const quotaSources=Array.from({length:5},(_,i)=>"automation-capacity-"+i+"-"+suffix);
   for(const [i,id] of quotaSources.entries()){
     assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(id,"capacity-"+i))).status,200);
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,runInput(id,"capacity-"+i))).status,400);
   }
   const tenantQuotaHolders=tenantQuotaRules.flatMap((id,i)=>Array.from({length:4},(_,j)=>({ruleId:id,sourceId:"automation-tenant-holder-"+i+"-"+j+"-"+suffix,keyLabel:"tenant-holder-"+i+"-"+j})));
   for(const holder of tenantQuotaHolders){
     assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(holder.sourceId,holder.keyLabel))).status,200);
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
       ...runInput(holder.sourceId,holder.keyLabel),ruleId:holder.ruleId
     })).status,400);
   }
   const blockedInput=runInput(blocked,"blocked-run");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,blockedInput)).status,400);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:true,precondition:rkey("reactivate-blocked",4n)
   })).status,200);
   const blockedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:blocked
   })).body.run;
   assert.ok(blockedRun);
   assert.equal(blockedRun.status,1);
   // Native durable lease recovery fixture: seed a previously acquired lease
   // as if its worker stopped; verify the live API and physical write fence.
   await sql("UPDATE crm_activity_automation_runs SET attempt_count=1,lease_request_id=?,lease_actor=?,lease_until_unix_millis=unixepoch('now')*1000+60000,next_attempt_at_unix_millis=unixepoch('now')*1000+65000 WHERE tenant=? AND task_id=?",
     "fixture-lease-"+suffix,person,"tenant-a",blockedRun.taskId);
   const actionExecution=()=>sql("SELECT e.attempt_count,e.lease_request_id,e.lease_actor,e.lease_until_unix_millis,e.next_attempt_at_unix_millis,e.due_anchor_millis FROM crm_activity_automation_action_execution e JOIN crm_activity_automation_action_intents i ON i.tenant=e.tenant AND i.run_seq=e.run_seq AND i.action_number=e.action_number WHERE i.tenant=? AND i.effect_key=?","tenant-a",blockedRun.taskId);
   const leasedAction=(await actionExecution())[0];assert.ok(leasedAction);
   assert.equal(leasedAction.attempt_count,1);
   assert.equal(leasedAction.lease_request_id,"fixture-lease-"+suffix);
   assert.equal(leasedAction.lease_actor,person);
   assert.ok(Number(leasedAction.lease_until_unix_millis)>0);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_execution SET lease_request_id='forged' WHERE tenant=? AND run_seq=(SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?)","tenant-a","tenant-a",blockedRun.taskId),/AUTOMATION_ACTION_EXECUTION_FENCE/);
   assert.deepEqual((await actionExecution())[0],leasedAction);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:blocked})).body.run?.disposition,6);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,blockedInput)).status,409);
   await assert.rejects(()=>sql(
     "INSERT INTO crm_activity_task_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor) "+
     "SELECT tenant,?,account_id,state,version,?,idem_digest,request_id,actor FROM crm_activity_task_records WHERE tenant=? AND id=?",
     blockedRun.taskId,blockedRun.taskId,"tenant-a",taskId),/AUTOMATION_TASK_LEASE_REQUIRED/);
   await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND task_id=?",
     "tenant-a",blockedRun.taskId);
   assert.equal((await actionExecution())[0]?.lease_until_unix_millis,0);
   assert.equal((await actionExecution())[0]?.next_attempt_at_unix_millis,0);
   assert.equal((await actionExecution())[0]?.attempt_count,1);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:blocked})).body.run?.disposition,2);
   // Seed four previously acquired leases at the actual D1 boundary. The
   // fifth durable run must wait without consuming an attempt or a receipt.
   const holders=quotaSources.slice(0,4);
   for(const [i,id] of holders.entries()){
     await sql("UPDATE crm_activity_automation_runs SET attempt_count=1,lease_request_id=?,lease_actor=?,lease_until_unix_millis=unixepoch('now')*1000+60000,next_attempt_at_unix_millis=unixepoch('now')*1000+65000 WHERE tenant=? AND rule_id=? AND interaction_id=?",
       "fixture-capacity-"+i+"-"+suffix,person,"tenant-a",ruleId,id);
   }
   const capacitySource=quotaSources[4]!;
   const capacityInput=runInput(capacitySource,"capacity-4");
   const capacityBefore=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:capacitySource})).body.run;
   assert.ok(capacityBefore);
   assert.equal(capacityBefore.disposition,17);
   assert.deepEqual(capacityBefore.quotaSnapshot?.ruleActive && {
     used:capacityBefore.quotaSnapshot.ruleActive.used,limit:capacityBefore.quotaSnapshot.ruleActive.limit,
     reached:capacityBefore.quotaSnapshot.ruleActive.reached
   },{used:4n,limit:4n,reached:true});
   assert.equal(capacityBefore.quotaSnapshot?.tenantActive?.limit,16n);
   assert.equal(capacityBefore.quotaSnapshot?.tenantActive?.reached,false);
   assert.equal(capacityBefore.attemptCount,0n);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,capacityInput)).status,409);
   assert.equal((await sql("SELECT attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",capacityBefore.taskId))[0]?.attempt_count,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",capacityBefore.taskId))[0]?.n,0);
   await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=? AND interaction_id=?","tenant-a",ruleId,holders[0]!);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:capacitySource})).body.run?.disposition,2);
   const capacityResumed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,capacityInput);
   assert.equal(capacityResumed.status,200,formatRpcFailure(capacityResumed));
   assert.equal(capacityResumed.body.run?.taskId,capacityBefore.taskId);
   assert.equal(capacityResumed.body.run?.attemptCount,1n);
   assert.equal(capacityResumed.body.run?.status,2);
   assert.equal(capacityResumed.body.run?.quotaSnapshot,undefined);
   for(const [i,id] of holders.entries()){
     await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=? AND interaction_id=?","tenant-a",ruleId,id);
     assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{ruleId,interactionId:id,expectedRuleVersion:1n,precondition:rkey("cancel-capacity-"+i)})).status,200);
   }
   // The target rule has zero active leases. All sixteen holders belong to
   // four different rules; only the tenant-wide limit can block this run.
   for(const holder of tenantQuotaHolders){
     await sql("UPDATE crm_activity_automation_runs SET attempt_count=1,lease_request_id=?,lease_actor=?,lease_until_unix_millis=unixepoch('now')*1000+60000,next_attempt_at_unix_millis=unixepoch('now')*1000+65000 WHERE tenant=? AND rule_id=? AND interaction_id=?",
       "fixture-"+holder.keyLabel+"-"+suffix,person,"tenant-a",holder.ruleId,holder.sourceId);
   }
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND status='pending' AND cancel_request_id IS NULL AND lease_until_unix_millis>unixepoch('now')*1000","tenant-a"))[0]?.n,16);
   const tenantCapacitySource="automation-tenant-target-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(tenantCapacitySource,"tenant-target"))).status,200);
   const tenantCapacityInput=runInput(tenantCapacitySource,"tenant-target");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,tenantCapacityInput)).status,409);
   const tenantCapacity=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:tenantCapacitySource})).body.run;
   assert.ok(tenantCapacity);
   assert.equal(tenantCapacity.disposition,17);
   assert.equal(tenantCapacity.quotaSnapshot?.tenantActive?.used,16n);
   assert.equal(tenantCapacity.quotaSnapshot?.tenantActive?.limit,16n);
   assert.equal(tenantCapacity.quotaSnapshot?.tenantActive?.reached,true);
   assert.equal(tenantCapacity.quotaSnapshot?.ruleActive?.used,0n);
   assert.equal(tenantCapacity.quotaSnapshot?.ruleActive?.reached,false);
   assert.equal(tenantCapacity.attemptCount,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",tenantCapacity.taskId))[0]?.n,0);
   // A foreign tenant cannot inspect the queued intent. Existing committed
   // receipt replay remains available even when tenant capacity is full.
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{ruleId,interactionId:tenantCapacitySource})).status,404);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,firstRun)).body.receipt?.replayed,true);
   const firstHolder=tenantQuotaHolders[0]!;
   await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=? AND interaction_id=?","tenant-a",firstHolder.ruleId,firstHolder.sourceId);
   const tenantResumed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,tenantCapacityInput);
   assert.equal(tenantResumed.status,200,formatRpcFailure(tenantResumed));
   assert.equal(tenantResumed.body.run?.taskId,tenantCapacity.taskId);
   assert.equal(tenantResumed.body.run?.attemptCount,1n);
   for(const holder of tenantQuotaHolders){
     await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=? AND interaction_id=?","tenant-a",holder.ruleId,holder.sourceId);
     assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{ruleId:holder.ruleId,interactionId:holder.sourceId,expectedRuleVersion:1n,precondition:rkey("cancel-"+holder.keyLabel)})).status,200);
   }
   // A separate rule has no active leases. Seed immutable historical starts
   // in local D1. Test the rule limit independently, then the tenant limit.
   const rateRule=firstHolder.ruleId;
   const seedRateHistory=async (holder:typeof firstHolder,atSeconds:number,label:string)=>{
     await sql("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<120) "+
       "INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis) "+
       "SELECT a.tenant,a.seq,1,'started',?||n.i,?*1000 FROM crm_activity_automation_runs a CROSS JOIN n "+
       "WHERE a.tenant=? AND a.rule_id=? AND a.interaction_id=?",
       "fixture-rate-"+label+"-"+suffix+"-",atSeconds,"tenant-a",holder.ruleId,holder.sourceId);
   };
   const d1Seconds=async()=>Number((await sql("SELECT unixepoch('now') AS seconds"))[0]?.seconds);
   await seedRateHistory(firstHolder,(await d1Seconds())-120,"old");
   const rateOldSource="automation-rate-old-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(rateOldSource,"rate-old"))).status,200);
   const rateOldInput={...runInput(rateOldSource,"rate-old"),ruleId:rateRule};
   const rateOld=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,rateOldInput);
   assert.equal(rateOld.status,200,formatRpcFailure(rateOld));
   // Already-aged starts leave a bounded 25-second real-clock window.
   // No production clock override or rewriting the immutable history.
   const rateWindowStart=(await d1Seconds())-35;
   assert.ok(Number.isSafeInteger(rateWindowStart));
   await seedRateHistory(firstHolder,rateWindowStart,"recent");
   const rateSource="automation-rate-current-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(rateSource,"rate-current"))).status,200);
   const rateInput={...runInput(rateSource,"rate-current"),ruleId:rateRule};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,rateInput)).status,409);
   const rateBlocked=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:rateRule,interactionId:rateSource})).body.run;
   assert.ok(rateBlocked);
   assert.equal(rateBlocked.disposition,18);
   assert.ok((rateBlocked.quotaSnapshot?.ruleRecent?.used??0n)>=120n);
   assert.equal(rateBlocked.quotaSnapshot?.ruleRecent?.limit,120n);
   assert.equal(rateBlocked.quotaSnapshot?.ruleRecent?.reached,true);
   assert.equal(rateBlocked.quotaSnapshot?.ruleActive?.reached,false);
   assert.equal(rateBlocked.attemptCount,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",rateBlocked.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,rateOldInput)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{ruleId:rateRule,interactionId:rateSource})).status,404);
   // Saturate the tenant using the other three distinct rules. The original
   // target rule remains below its own limit and has no active leases.
   for(const [i,id] of tenantQuotaRules.slice(1).entries()){
     const holder=tenantQuotaHolders.find(item=>item.ruleId===id);
     assert.ok(holder);
     await seedRateHistory(holder,rateWindowStart,"tenant-"+i);
   }
   const rateCounts=(await sql("SELECT COUNT(*) AS tenant_count,COALESCE(SUM(a.rule_id=?),0) AS rule_count "+
     "FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs a ON a.tenant=h.tenant AND a.seq=h.run_seq "+
     "WHERE h.tenant=? AND h.kind='started' AND h.at_unix_millis>unixepoch('now')*1000-60000",
     ruleId,"tenant-a"))[0];
   assert.ok(Number(rateCounts?.tenant_count)>=480);
   assert.ok(Number(rateCounts?.rule_count)<120);
   const tenantRateSource="automation-tenant-rate-target-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(tenantRateSource,"tenant-rate-target"))).status,200);
   const tenantRateInput=runInput(tenantRateSource,"tenant-rate-target");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,tenantRateInput)).status,409);
   const tenantRateBlocked=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:tenantRateSource})).body.run;
   assert.ok(tenantRateBlocked);
   assert.equal(tenantRateBlocked.disposition,18);
   assert.ok((tenantRateBlocked.quotaSnapshot?.tenantRecent?.used??0n)>=480n);
   assert.equal(tenantRateBlocked.quotaSnapshot?.tenantRecent?.limit,480n);
   assert.equal(tenantRateBlocked.quotaSnapshot?.tenantRecent?.reached,true);
   assert.equal(tenantRateBlocked.quotaSnapshot?.ruleRecent?.reached,false);
   assert.equal(tenantRateBlocked.attemptCount,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",tenantRateBlocked.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,firstRun)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{ruleId,interactionId:tenantRateSource})).status,404);
   const remainingSeconds=rateWindowStart+60-(await d1Seconds());
   assert.ok(remainingSeconds<=25);
   if(remainingSeconds>0) await new Promise(resolve=>setTimeout(resolve,remainingSeconds*1000+100));
   assert.ok((await d1Seconds())>=rateWindowStart+60);
   // Both originally blocked intents resume with their original keys and
   // Task identities. Each acquires precisely one attempt and one receipt.
   for(const [input,blockedRun] of [[rateInput,rateBlocked],[tenantRateInput,tenantRateBlocked]] as const){
     const read={ruleId:input.ruleId,interactionId:input.interactionId};
     assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read)).body.run?.disposition,2);
     const resumed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,input);
     assert.equal(resumed.status,200,formatRpcFailure(resumed));
     assert.equal(resumed.body.run?.taskId,blockedRun.taskId);
     assert.equal(resumed.body.run?.quotaSnapshot,undefined);
     assert.equal(resumed.body.run?.attemptCount,1n);
     assert.equal(resumed.body.run?.status,2);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",blockedRun.taskId))[0]?.n,1);
     assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,input)).body.receipt?.replayed,true);
   }
   console.log(JSON.stringify({event:"crm.native-w10-automation-quota-boundaries",result:"PASS",rule_active_limit:4,tenant_active_limit:16,rule_recent_limit:120,tenant_recent_limit:480,typed_dispositions:true,zero_blocked_attempts_and_receipts:true,exact_recovery:true,tenant_denial:true,replay_under_quota:true}));
   for(const [i,id] of tenantQuotaRules.entries()){
     assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
       ...put,ruleId:id,enabled:false,precondition:rkey("disable-tenant-capacity-rule-"+i,1n)
     })).status,200);
   }
   // Native D1 aborts only the run finalization audit; original Task and
   // receipt were committed in their own atomic owner statement.
   const reconcileSource="automation-reconcile-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,
     interactionInput(reconcileSource,"reconcile"))).status,200);
   const reconcileInput=runInput(reconcileSource,"reconcile-run");
   await sql("CREATE TRIGGER fixture_fail_automation_commit BEFORE INSERT ON crm_audit "+
     "WHEN NEW.action='activities.automation.run.committed' "+
     "BEGIN SELECT RAISE(ABORT,'fixture run finalization rollback'); END;");
   try {
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,reconcileInput)).status,503);
   } finally {await sql("DROP TRIGGER fixture_fail_automation_commit");}
   const unreconciled=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:reconcileSource,receiptIdempotencyKey:reconcileInput.precondition.idempotencyKey
   });
   assert.equal(unreconciled.body.run?.status,1);
   assert.equal(unreconciled.body.run?.disposition,5);
   assert.equal(unreconciled.body.run?.canCancel,false);
   assert.equal(unreconciled.body.run?.actionEvidence.length,1);
   assert.equal(unreconciled.body.run?.actionEvidence[0]?.receiptObserved,true);
   assert.equal(unreconciled.body.run?.actionEvidence[0]?.confirmedRequestId,"");
   assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,admin,{
     ruleId,interactionId:reconcileSource,expectedRuleVersion:1n,precondition:rkey("cancel-receipt")
   })).status,400);
   assert.equal(unreconciled.body.confirmedMutation,undefined);
   assert.ok(unreconciled.body.run);
   const reconcileTask=unreconciled.body.run.taskId;
   const reconcileDeadline=()=>sql("SELECT a.task_due_anchor_millis,a.task_due_delay_seconds,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) AS due_nanos FROM crm_activity_automation_runs a JOIN crm_activity_task_records t ON t.tenant=a.tenant AND t.id=a.task_id WHERE a.tenant=? AND a.task_id=?","tenant-a",reconcileTask);
   const confirmationRows=()=>sql("SELECT c.receipt_request_id,c.confirmed_at_unix_millis FROM crm_activity_automation_action_confirmations c JOIN crm_activity_automation_action_intents i ON i.tenant=c.tenant AND i.run_seq=c.run_seq AND i.action_number=c.action_number WHERE i.tenant=? AND i.effect_key=?","tenant-a",reconcileTask);
   assert.deepEqual(await confirmationRows(),[]);
   await assert.rejects(()=>sql("INSERT INTO crm_activity_automation_action_confirmations(tenant,run_seq,action_number,receipt_request_id,confirmed_at_unix_millis) SELECT i.tenant,i.run_seq,i.action_number,r.original_request_id,0 FROM crm_activity_automation_action_intents i JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key WHERE i.tenant=? AND i.effect_key=?","tenant-a",reconcileTask),/AUTOMATION_ACTION_CONFIRMATION_INVALID/);
   assert.deepEqual(await confirmationRows(),[]);
   const originalDeadline=await reconcileDeadline();
   assert.ok(Number(originalDeadline[0]?.task_due_anchor_millis)>0);
   assert.equal(BigInt(String(originalDeadline[0]?.due_nanos)),BigInt(String(originalDeadline[0]?.task_due_anchor_millis))*1_000_000n+BigInt(String(originalDeadline[0]?.task_due_delay_seconds))*1_000_000_000n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",reconcileTask))[0]?.n,1);
   const disabled=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...put,enabled:false,precondition:rkey("disable",1n)
   });
   assert.equal(disabled.status,200,formatRpcFailure(disabled));
   assert.equal(disabled.body.rule?.version,2n);
   const terminal=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:blocked});
   assert.equal(terminal.body.run?.disposition,4);
   const reconcileAfterDisable=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:reconcileSource
   });
   assert.equal(reconcileAfterDisable.body.run?.disposition,5);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,reconcileInput)).status,403);
   const reconciled=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,reconcileInput);
   assert.equal(reconciled.status,200,formatRpcFailure(reconciled));
   assert.equal(reconciled.body.run?.disposition,1);
   assert.equal(reconciled.body.run?.actionEvidence[0]?.receiptObserved,true);
   assert.equal(reconciled.body.run?.actionEvidence[0]?.confirmedRequestId,reconciled.body.run?.taskRequestId);
   assert.equal(reconciled.body.run?.actionEvidence[0]?.attemptCount,unreconciled.body.run?.actionEvidence[0]?.attemptCount);
   const confirmedAction=await confirmationRows();
   assert.equal(confirmedAction.length,1);
   assert.equal(confirmedAction[0]?.receipt_request_id,reconciled.body.run?.taskRequestId);
   assert.ok(Number(confirmedAction[0]?.confirmed_at_unix_millis)>0);
   assert.equal(reconciled.body.receipt?.replayed,true);
   assert.deepEqual(await reconcileDeadline(),originalDeadline,"receipt-only recovery preserves the exact first-attempt deadline");
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:reconcileSource,receiptIdempotencyKey:reconcileInput.precondition.idempotencyKey
   })).body.confirmedMutation?.resourceVersion,1n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     "tenant-a",reconcileTask))[0]?.n,1);
   // Attempt the same physical Task INSERT boundary after disabling the rule.
   // A real D1 trigger, not the earlier Rust check, must reject it.
   await assert.rejects(()=>sql(
     "INSERT INTO crm_activity_task_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor) "+
     "SELECT tenant,?,account_id,state,version,?,idem_digest,request_id,actor "+
     "FROM crm_activity_task_records WHERE tenant=? AND id=?",
     blockedRun.taskId,blockedRun.taskId,"tenant-a",taskId),/AUTOMATION_RULE_NOT_ENABLED_OR_STALE/);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,blockedInput)).status,400);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
     "tenant-a",blockedRun.taskId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",blockedRun.taskId))[0]?.n,0);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=?",
     "tenant-a",ruleId))[0]?.n,2);
   const third="automation-third-"+suffix;
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,
     interactionInput(third,"three"))).status,200);
   const countBeforeDenied=(await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id LIKE 'automation-%'",
     "tenant-a"))[0]?.n;
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{
     ...runInput(third,"run-three"),expectedRuleVersion:2n
   })).status,400);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id LIKE 'automation-%'",
     "tenant-a"))[0]?.n,countBeforeDenied);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,viewer,{
     ruleId,interactionId:third
   })).status,404);
   // P238: retirement of a currently active rule must use the same
   // physical execution fence, without destroying already committed receipts.
   const retireId="automation-retire-active-"+suffix;
   const retirePut={...put,ruleId:retireId,taskPriority:TaskPriority.URGENT,reminderAfterSeconds:1800n,precondition:rkey("retire-active-create")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,retirePut)).status,200);
   const retirePending="automation-retire-pending-"+suffix,retireReceipt="automation-retire-receipt-"+suffix,retireNew="automation-retire-new-"+suffix;
   for(const [id,label] of [[retirePending,"retire-pending"],[retireReceipt,"retire-receipt"],[retireNew,"retire-new"]] as const){
     assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,interactionInput(id,label))).status,200);
   }
   const previewPriority=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:retireId,version:1n,interactionId:retireReceipt});
   assert.equal(previewPriority.status,200,formatRpcFailure(previewPriority));
   assert.equal(previewPriority.body.actionPlanned,true);
   assert.equal(previewPriority.body.taskPriority,TaskPriority.URGENT);
   assert.equal(previewPriority.body.reminderAfterSeconds,1800n);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...retirePut,reminderAfterSeconds:3601n,precondition:rkey("invalid-reminder",1n)})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...retirePut,dueAfterSeconds:0n,precondition:rkey("reminder-without-due",1n)})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...retirePut,taskPriority:99 as TaskPriority,precondition:rkey("invalid-priority",1n)})).status,400);
   const pendingInput={...runInput(retirePending,"retire-pending-run"),ruleId:retireId};
   const receiptInput={...runInput(retireReceipt,"retire-receipt-run"),ruleId:retireId};
   await sql("CREATE TRIGGER fixture_retire_task_failure BEFORE INSERT ON crm_audit WHEN NEW.action='activity_tasks.create' BEGIN SELECT RAISE(ABORT,'fixture retirement pending'); END");
   try{assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,pendingInput)).status,503);}
   finally{await sql("DROP TRIGGER fixture_retire_task_failure");}
   await sql("CREATE TRIGGER fixture_retire_finalize_failure BEFORE INSERT ON crm_audit WHEN NEW.action='activities.automation.run.committed' BEGIN SELECT RAISE(ABORT,'fixture retirement receipt'); END");
   try{assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,receiptInput)).status,503);}
   finally{await sql("DROP TRIGGER fixture_retire_finalize_failure");}
   const retiredPending=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:retireId,interactionId:retirePending})).body.run;
   const retiredReceipt=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:retireId,interactionId:retireReceipt})).body.run;
   assert.ok(retiredPending);assert.ok(retiredReceipt);
   assert.equal(retiredPending.attemptCount,1n);assert.equal(retiredReceipt.disposition,5);
   const retirePublication={...retirePut,enabled:false,retired:true,precondition:rkey("retire-active",1n)};
   const retired=await fixtureRpc(dispatch,automation.putAutomationRule,admin,retirePublication);
   assert.equal(retired.status,200,formatRpcFailure(retired));assert.equal(retired.body.rule?.retired,true);
   await reloadAutomationWorker();
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId:retireId})).body.rule?.retired,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId:retireId,version:1n})).body.rule?.enabled,true);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:retireId,interactionId:retirePending})).body.run?.disposition,4);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,pendingInput)).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,{...runInput(retireNew,"retire-new-run"),ruleId:retireId,expectedRuleVersion:2n})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,viewer,{ruleId:retireId,interactionId:retireNew})).status,404);
   const receiptRecovery=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,receiptInput);
   assert.equal(receiptRecovery.status,200,formatRpcFailure(receiptRecovery));
   assert.equal(receiptRecovery.body.run?.taskId,retiredReceipt.taskId);
   const reminderTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:retiredReceipt.taskId})).body.task;
   assert.equal(reminderTask?.priority,TaskPriority.URGENT);
   assert.ok(reminderTask?.reminderAt&&reminderTask.dueAt);
   assert.equal(reminderTask.dueAt.seconds-reminderTask.reminderAt.seconds,1800n);
   assert.equal(reminderTask.dueAt.nanos,reminderTask.reminderAt.nanos);
   assert.equal(receiptRecovery.body.receipt?.replayed,true);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",retiredPending.taskId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",retiredReceipt.taskId))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,retirePublication)).body.receipt?.replayed,true);
   console.log(JSON.stringify({event:"crm.native-w10-retired-active-rule",result:"PASS",pending_fenced:true,new_source_denied:true,original_receipt_recovered:true,old_revision_readable:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-sk08a-rule-run",result:"PASS",
     generated_connect:true,signed_access:true,original_task_owner:true,
     exact_source_receipt:true,tenant_ab:true,viewer_write_denied:true,
     rule_version_cas:true,single_task_audit:true,exact_replay:true,
     durable_pending:true,revocation_recovery:true,disabled_fail_closed:true,
     request_key_conflict:true,concurrent_key_conflict:true,alias_receipt:true,
     atomic_rule_guard:true,typed_disposition:true,pinned_retry:true,
     original_receipt_reconciliation_after_disable:true,bounded_attempts:true,backoff:true,
     cancellation_receipt:true,cancelled_task_fence:true,concurrent_lease:true,
     expired_lease_readiness:true,stale_writer_fence:true,production_cron_disabled:true}));
 })();
 // P188: a real signed service identity starts one ordinary Interaction rule.
 // Membership is seeded only in the isolated native Access fixture, exactly
 // as for the harness service account; production enrollment is unchanged.
 await (async function serviceIntegrationStart() {
   const suffix=randomUUID(),ruleId="w10-service-rule-"+suffix;
   const name="w10-start-"+suffix+".access",identity="service:"+name;
   const token=serviceJwt(name),unknown=serviceJwt("w10-unknown-"+suffix+".access");
   const person="w10-service-owner-"+suffix+"@example.test";
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w10-service-"+label+"-"+suffix,
     ...(expectedVersion===undefined?{}:{expectedVersion})});
   await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",identity,"tenant-a","admin");
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("person")
   })).status,200);
   const put={ruleId,trigger:AutomationTrigger.INTERACTION_CREATED,enabled:true,
     taskSubject:"Integration follow-up "+suffix,assigneeEmail:person,dueAfterSeconds:0n,precondition:key("rule")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,put)).status,200);
   const makeSource=async(label:string)=>{
     const interactionId="w10-service-"+label+"-"+suffix;
     assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,{
       interactionId,accountId,kind:1,text:"Integration "+label,occurredAt:{seconds:1780000000n,nanos:0},precondition:key("source-"+label)
     })).status,200);
     return interactionId;
   };
   const sourceId=await makeSource("positive");
   const input={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("run")};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,input)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,tenantB,input)).status,404);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,unknown,input)).status,401);
   const executed=await fixtureRpc(dispatch,automation.runInteractionAutomation,token,input);
   assert.equal(executed.status,200,formatRpcFailure(executed));
   const run=executed.body.run;assert.ok(run);
   assert.equal(run.status,2);assert.equal(run.requestedBy,identity);
   assert.equal(run.serviceInitiation?.scope,1);assert.equal(run.serviceInitiation?.memberVersion,1n);
   assert.equal((await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:run.taskId})).body.task?.owner?.owner.value,person);
   assert.deepEqual(await sql("SELECT actor,request_id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",run.taskId),[{actor:identity,request_id:run.taskRequestId}]);
   assert.deepEqual(await sql("SELECT actor FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'","tenant-a",run.taskId),[{actor:identity}]);
   const replay=await fixtureRpc(dispatch,automation.runInteractionAutomation,token,input);
   assert.equal(replay.body.receipt?.replayed,true);assert.equal(replay.body.run?.taskId,run.taskId);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,knownService,{
     ...input,precondition:key("other-service")
   })).status,403);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId))[0]?.n,1);
   const read=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
   assert.deepEqual(read.body.run?.serviceInitiation,run.serviceInitiation);
   const humanOnlyId="w10-service-human-only-"+suffix;
   const humanOnly={...put,ruleId:humanOnlyId,waitAfterSeconds:60n,precondition:key("human-only")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,humanOnly)).status,200);
   const humanSource=await makeSource("human-only");
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,token,{
     ...input,ruleId:humanOnlyId,interactionId:humanSource,precondition:key("denied")
   })).status,403);
   assert.deepEqual(await sql("SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",humanOnlyId),[]);
   // A temporarily unavailable Task owner leaves a durable service claim.
   // The existing scheduler may continue the original claim while its
   // initiator membership is still exactly active.
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:false,precondition:key("owner-off",1n)
   })).status,200);
   const resumeId=await makeSource("resume");
   const resumeInput={...input,interactionId:resumeId,precondition:key("resume")};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,token,resumeInput)).status,400);
   const resumeBefore=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:resumeId})).body.run;
   assert.ok(resumeBefore);assert.equal(resumeBefore.attemptCount,0n);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:true,precondition:key("owner-on",2n)
   })).status,200);
   assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   const resumeAfter=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:resumeId})).body.run;
   assert.equal(resumeAfter?.status,2);assert.equal(resumeAfter?.taskId,resumeBefore.taskId);
   assert.equal(resumeAfter?.requestedBy,identity);assert.equal(resumeAfter?.attemptCount,1n);
   assert.deepEqual(await sql("SELECT actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",resumeBefore.taskId),[{actor:"service:crm-automation"}]);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,token,resumeInput)).body.receipt?.replayed,true);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:false,precondition:key("owner-off-again",3n)
   })).status,200);
   // A separate pending claim must not resume after service revocation.
   const pendingId=await makeSource("pending");
   const pendingInput={...input,interactionId:pendingId,precondition:key("pending")};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,token,pendingInput)).status,400);
   const pending=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:pendingId})).body.run;
   assert.ok(pending);assert.equal(pending.attemptCount,0n);
   assert.equal(pending.serviceInitiation?.memberVersion,1n);
   // Fixture-only change to the independently enrolled service principal.
   await sql("UPDATE crm_users SET active=0,version=version+1 WHERE tenant_id=? AND email=?","tenant-a",identity);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,token,pendingInput)).status,401);
   assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,{
     email:person,active:true,precondition:key("owner-on-after-revoke",4n)
   })).status,200);
   const revoked=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:pendingId})).body.run;
   assert.equal(revoked?.disposition,AutomationRunDisposition.AUTHORITY_MISSING);
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,pendingInput)).status,400);
   assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   const after=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:pendingId})).body.run;
   assert.equal(after?.attemptCount,0n);assert.equal(after?.disposition,AutomationRunDisposition.AUTHORITY_MISSING);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...put,enabled:false,precondition:key("disable",1n)
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...humanOnly,enabled:false,precondition:key("disable-human",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-service-start",result:"PASS",signed_service:true,pinned_membership:true,actual_task_actor:true,original_receipt:true,foreign_viewer_unknown_denied:true,other_service_denied:true,human_only_no_claim:true,scheduled_resume:true,revoked_pending_no_effect:true}));
 })();
 // SK-08A.3: the same native Worker Cron dispatches immutable Deal-created
 // events and overdue original Tasks. No browser, HTTP route or second Task
 // writer participates. Repeated ticks and recovery preserve one Task receipt.
 await (async function autonomousDispatch() {
   const suffix=randomUUID();
   const key=(label:string)=>({idempotencyKey:"automation-scheduled-"+label+"-"+suffix});
   const person="automation-scheduled-"+suffix+"@example.test";
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("member")
   })).status,200);
   const tick=async()=>{
     const result=await runScheduled({
       cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+60_000)
     });
     assert.equal(result.outcome,"ok","native Cron callback must return without throwing");
     assert.equal(result.noRetry,false);
   };

   // A deal created before publication is not backfilled. A new deal is
   // discovered from the immutable Sales lifecycle event after publication.
   const oldDealRunCount=(await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND source_type='deal_created' AND source_id=?",
     "tenant-a",existingDealId)).at(0)?.n;
   const oldDealEvent=(await sql(
     "SELECT rowid FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND action='created'",
     "tenant-a",existingDealId))[0];
   assert.ok(oldDealEvent);
   const dealRuleId="automation-deal-rule-"+suffix;
   const dealRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ruleId:dealRuleId,trigger:3,enabled:true,taskSubject:"Deal-created follow-up "+suffix,
     assigneeEmail:person,dueAfterSeconds:3600n,precondition:key("deal-rule")
   });
   assert.equal(dealRule.status,200,formatRpcFailure(dealRule));
   const publishedDealCursor=(await sql(
     "SELECT published_after_deal_event_rowid FROM crm_activity_automation_rules WHERE tenant=? AND id=?",
     "tenant-a",dealRuleId))[0];
   assert.ok(publishedDealCursor);
   assert.ok(Number(publishedDealCursor.published_after_deal_event_rowid)>=Number(oldDealEvent.rowid),
     "a newly published rule starts after every existing Deal event");
   const revisedDealRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ruleId:dealRuleId,trigger:3,enabled:true,taskSubject:"Deal-created follow-up "+suffix,
     assigneeEmail:person,dueAfterSeconds:3600n,
     precondition:{expectedVersion:1n,idempotencyKey:"automation-deal-rule-v2-"+suffix}
   });
   assert.equal(revisedDealRule.status,200,formatRpcFailure(revisedDealRule));
   const revisedCursor=(await sql(
     "SELECT version,published_after_deal_event_rowid FROM crm_activity_automation_rules WHERE tenant=? AND id=?",
     "tenant-a",dealRuleId))[0];
   assert.equal(revisedCursor?.version,2);
   assert.ok(Number(revisedCursor?.published_after_deal_event_rowid)>=Number(oldDealEvent.rowid));
   const dealId="automation-deal-source-"+suffix;
   const dealInput={...dealCreationInput(dealId,accountId,contactId),
     name:"Automation source deal "+suffix,precondition:key("deal-create")};
   const createdDeal=await fixtureRpc(dispatch,DealService.method.createDeal,admin,dealInput);
   assert.equal(createdDeal.status,200,formatRpcFailure(createdDeal));
   const dealEvent=(await sql(
     "SELECT rowid,deal_version,action FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND action='created'",
     "tenant-a",dealId))[0];
   assert.ok(dealEvent);
   assert.ok(Number(dealEvent.rowid)>Number(revisedCursor?.published_after_deal_event_rowid),
     "a Deal created after publication must be beyond the durable rowid cursor");
   await Promise.all([tick(),tick()]);
   await tick();
   const dealRuns=await sql(
     "SELECT source_event_id,rule_version,source_version,task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='deal_created' AND source_id=?",
     "tenant-a",dealRuleId,dealId);
   assert.equal(dealRuns.length,1,"repeated Cron ticks must claim one Deal source");
   const dealRun=dealRuns[0]!;
   assert.equal(dealRun.status,"committed");
   assert.equal(dealRun.rule_version,2);
   assert.equal(dealRun.source_version,dealEvent.deal_version);
   assert.equal(dealRun.attempt_count,1);
   const dealTaskId=String(dealRun.task_id);
   const dealTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:dealTaskId})).body.task;
   assert.ok(dealTask);
   assert.equal(dealTask.accountId,accountId);
   assert.equal(dealTask.assigneeIdentity,person);
   assert.equal(dealTask.subject,"Deal-created follow-up "+suffix);
   assert.equal(dealTask.relatedDealId,dealId);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",dealTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     "tenant-a",dealTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create' AND actor=?",
     "tenant-a",dealTaskId,"service:crm-automation"))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND source_type='deal_created' AND source_id=?",
     "tenant-b",dealId))[0]?.n,0,"tenant B must not observe or execute tenant A's source");
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND source_type='deal_created' AND source_id=?",
     "tenant-a",existingDealId))[0]?.n,oldDealRunCount,
     "publishing a Deal rule must not replay old lifecycle events");

   // Task-overdue is a timer over the current open Task version. A completed
   // or rescheduled source before a tick is never dispatched.
   const overdueRuleId="automation-overdue-rule-"+suffix;
   const commonOverduePredicates=[
     {field:AutomationConditionField.SOURCE_TASK_PRIORITY,operator:AutomationConditionOperator.EQUAL,textOperand:"normal"},
     {field:AutomationConditionField.CURRENT_OWNER_KIND,operator:AutomationConditionOperator.EQUAL,textOperand:"actor"}
   ];
   const thresholdCandidate={ruleId:overdueRuleId,trigger:AutomationTrigger.TASK_OVERDUE,enabled:true,
     taskSubject:"Overdue follow-up "+suffix,assigneeEmail:person,dueAfterSeconds:0n,overdueGraceSeconds:15n};
   const thresholdPreview=await fixtureRpc(dispatch,automation.previewAutomationDraft,admin,{baseVersion:0n,candidate:thresholdCandidate});
   assert.equal(thresholdPreview.status,200,formatRpcFailure(thresholdPreview));
   assert.equal(thresholdPreview.body.candidate?.overdueGraceSeconds,15n);
   for(const candidate of [
     {...thresholdCandidate,overdueGraceSeconds:-1n},
     {...thresholdCandidate,overdueGraceSeconds:31_536_001n},
     {...thresholdCandidate,trigger:AutomationTrigger.INTERACTION_CREATED}
   ]){
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{baseVersion:0n,candidate})).status,400);
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...candidate,precondition:key("invalid-grace")})).status,400);
   }
   assert.deepEqual(await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",overdueRuleId),[]);
   const overdueRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ruleId:overdueRuleId,trigger:2,enabled:true,taskSubject:"Overdue follow-up "+suffix,
     assigneeEmail:person,dueAfterSeconds:0n,overdueGraceSeconds:15n,conditions:{anyOf:[
       {allOf:[...commonOverduePredicates,{field:AutomationConditionField.SOURCE_TASK_DESCRIPTION_LENGTH,operator:AutomationConditionOperator.IS_MISSING}]},
       {allOf:[...commonOverduePredicates,{field:AutomationConditionField.SOURCE_TASK_DESCRIPTION_LENGTH,operator:AutomationConditionOperator.EQUAL,integerOperand:0n}]}
     ]},precondition:key("overdue-rule")
   });
   assert.equal(overdueRule.status,200,formatRpcFailure(overdueRule));
   assert.equal(overdueRule.body.rule?.overdueGraceSeconds,15n);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId:overdueRuleId,version:1n})).body.rule?.overdueGraceSeconds,15n);
   const overdueSourceId="automation-overdue-source-"+suffix;
   const overdueDueAtSeconds=BigInt(Math.floor((Date.now()+120_000)/1000));
   // One millisecond past a whole second is not exactly representable as
   // a JavaScript Number of epoch nanoseconds. Keep the claim check exact.
   const overdueDueAtNanos=1_000_000;
   const overdueSource=await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:overdueSourceId,accountId,subject:"Original overdue task "+suffix,priority:2,
     dueAt:{seconds:overdueDueAtSeconds,nanos:overdueDueAtNanos},
     precondition:key("overdue-source")
   });
   assert.equal(overdueSource.status,200,formatRpcFailure(overdueSource));
   const previewOverdue=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:overdueRuleId,version:1n,overdueTaskId:overdueSourceId
   });
   assert.equal(previewOverdue.status,200);assert.equal(previewOverdue.body.actionPlanned,false);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,tenantB,{
     ruleId:overdueRuleId,version:1n,overdueTaskId:overdueSourceId
   })).status,404);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",overdueRuleId,overdueSourceId))[0]?.n,0);
   const thresholdMillis=(overdueDueAtSeconds+15n)*1000n+BigInt(overdueDueAtNanos/1_000_000);
   const thresholdTick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   await thresholdTick(Number(thresholdMillis-1n));
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",overdueRuleId,overdueSourceId))[0]?.n,0);
   await thresholdTick(Number(thresholdMillis));await thresholdTick(Number(thresholdMillis));
   const overdueRuns=await sql(
     "SELECT source_version,CAST(source_checked_at_unix_nanos AS TEXT) checked_at,task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,overdueSourceId);
   assert.equal(overdueRuns.length,1,"a Task source is consumed once across Cron ticks");
   const overdueRun=overdueRuns[0]!;
   assert.equal(overdueRun.status,"committed");
   assert.equal(overdueRun.source_version,1);
   assert.equal(overdueRun.checked_at,(thresholdMillis*1_000_000n).toString(),
     "the D1 source guard must preserve the exact scheduled event time");
   assert.equal(overdueRun.attempt_count,1);
   console.log(JSON.stringify({event:"crm.native-w10-overdue-threshold",result:"PASS",before_threshold_no_claim:true,at_threshold_once:true,pinned_grace:true}));
   const overdueTaskId=String(overdueRun.task_id);
   assert.notEqual(overdueTaskId,overdueSourceId);
   const previewGenerated=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:overdueRuleId,version:1n,overdueTaskId:overdueTaskId
   });
   assert.equal(previewGenerated.status,200);assert.equal(previewGenerated.body.actionPlanned,false);
   assert.equal((await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:overdueTaskId}))
     .body.task?.subject,"Overdue follow-up "+suffix);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",overdueTaskId))[0]?.n,1);

   // Two overlapping real scheduled callbacks may discover the same overdue
   // source. The durable run identity and lease must still commit one Task.
   const concurrentSourceId="automation-overdue-concurrent-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:concurrentSourceId,accountId,subject:"Overdue concurrent source",description:"",priority:2,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("concurrent-source")
   })).status,200);
   const previewConcurrent=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:overdueRuleId,version:1n,overdueTaskId:concurrentSourceId
   });
   assert.equal(previewConcurrent.status,200);assert.equal(previewConcurrent.body.actionPlanned,true);
   assert.equal(previewConcurrent.body.conditionOutcome,1);
   assert.deepEqual(previewConcurrent.body.conditionEvidence.map(group=>group.predicateOutcomes),[[1,1,2],[1,1,1]]);
   assert.equal((await sql("SELECT json_extract(state,'$.description') AS description FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",concurrentSourceId))[0]?.description,"");
   const nonmatchingSourceId="automation-overdue-nonmatching-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:nonmatchingSourceId,accountId,subject:"Overdue high priority source",priority:TaskPriority.HIGH,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("nonmatching-source")
   })).status,200);
   const previewNonmatching=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:overdueRuleId,version:1n,overdueTaskId:nonmatchingSourceId
   });
   assert.equal(previewNonmatching.status,200);assert.equal(previewNonmatching.body.conditionOutcome,2);
   assert.equal(previewNonmatching.body.actionPlanned,false);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",overdueRuleId,nonmatchingSourceId))[0]?.n,0);
   const concurrentTicks=await Promise.all([0,1].map(()=>runScheduled({
     cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+60_000)
   })));
   assert.ok(concurrentTicks.every(result=>result.outcome==="ok"));
   const concurrentRuns=await sql(
     "SELECT task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,concurrentSourceId);
   assert.equal(concurrentRuns.length,1,"concurrent Cron callbacks share one durable source run");
   assert.equal(concurrentRuns[0]?.status,"committed");
   assert.equal(concurrentRuns[0]?.attempt_count,1);
   const concurrentTaskId=String(concurrentRuns[0]?.task_id);
   const actualEmpty=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:overdueRuleId,sourceType:2,sourceId:concurrentSourceId,expectedRuleVersion:1n})).body.run;
   assert.deepEqual(actualEmpty?.conditionEvidence,previewConcurrent.body.conditionEvidence);
   const actualAbsent=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:overdueRuleId,sourceType:2,sourceId:overdueSourceId,expectedRuleVersion:1n})).body.run;
   assert.deepEqual(actualAbsent?.conditionEvidence.map(group=>group.predicateOutcomes),[[1,1,1],[1,1,3]]);
   console.log(JSON.stringify({event:"crm.native-w10-task-description-conditions",result:"PASS",absent_distinct_from_empty:true,empty_zero:true,real_receipt:true,preview_real_parity:true}));
   assert.equal(concurrentTaskId,previewConcurrent.body.taskId);
   const nonmatchingRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId:overdueRuleId,sourceType:2,sourceId:nonmatchingSourceId,expectedRuleVersion:1n
   })).body.run;
   assert.ok(nonmatchingRun);
   assert.equal(nonmatchingRun.status,4);assert.equal(nonmatchingRun.disposition,13);
   assert.equal(nonmatchingRun.attemptCount,0n);assert.equal(nonmatchingRun.canCancel,false);
   assert.equal(nonmatchingRun.conditionEvidenceAvailable,true);
   assert.deepEqual(nonmatchingRun.conditionEvidence,previewNonmatching.body.conditionEvidence);
   assert.equal((await sql("SELECT condition_outcome FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",overdueRuleId,nonmatchingSourceId))[0]?.condition_outcome,"false");
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",nonmatchingRun.taskId))[0]?.n,0);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",concurrentTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     "tenant-a",concurrentTaskId))[0]?.n,1);

   // Lost acknowledgement after the original Task receipt is durable:
   // recovery replays that exact receipt, never creates a second Task.
   const reconcileSourceId="automation-overdue-reconcile-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:reconcileSourceId,accountId,subject:"Overdue reconcile source",priority:2,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("reconcile-source")
   })).status,200);
   await sql("CREATE TRIGGER fixture_fail_scheduled_automation_commit BEFORE INSERT ON crm_audit "+
     "WHEN NEW.action='activities.automation.run.committed' "+
     "BEGIN SELECT RAISE(ABORT,'fixture scheduled run finalization rollback'); END;");
   try { await tick(); } finally { await sql("DROP TRIGGER fixture_fail_scheduled_automation_commit"); }
   const pendingReconcile=(await sql(
     "SELECT task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,reconcileSourceId))[0];
   assert.ok(pendingReconcile);
   assert.equal(pendingReconcile.status,"pending");
   const reconciledTaskId=String(pendingReconcile.task_id);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",reconciledTaskId))[0]?.n,1,"Task receipt survives a failed run acknowledgement");
   await tick();
   const recovered=(await sql(
     "SELECT status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,reconcileSourceId))[0];
   assert.equal(recovered?.status,"committed");
   assert.equal(recovered?.attempt_count,1,"receipt reconciliation does not create another attempt");
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
     "tenant-a",reconciledTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     "tenant-a",reconciledTaskId))[0]?.n,1);

   // Operator cancellation fences a pending run before Task commit.
   const cancelSourceId="automation-overdue-cancel-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:cancelSourceId,accountId,subject:"Overdue cancellation source",priority:2,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("cancel-source")
   })).status,200);
   await sql("CREATE TRIGGER fixture_fail_scheduled_automation_task BEFORE INSERT ON crm_activity_task_records "+
     "WHEN NEW.id LIKE 'automation-%' BEGIN SELECT RAISE(ABORT,'fixture scheduled Task blocked'); END;");
   try { await tick(); } finally { await sql("DROP TRIGGER fixture_fail_scheduled_automation_task"); }
   const cancelRun=(await sql(
     "SELECT task_id,last_error_code FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,cancelSourceId))[0];
   assert.ok(cancelRun);
   assert.ok(cancelRun.last_error_code,"run journal records the safe failure code");
   const failureView=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId:overdueRuleId,sourceType:2,sourceId:cancelSourceId,expectedRuleVersion:1n
   });
   assert.equal(failureView.status,200,formatRpcFailure(failureView));
   assert.equal(failureView.body.run?.lastErrorCode,cancelRun.last_error_code);
   const cancelled=await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{
     ruleId:overdueRuleId,sourceType:2,sourceId:cancelSourceId,expectedRuleVersion:1n,
     precondition:key("cancel-scheduled")
   });
   assert.equal(cancelled.status,200,formatRpcFailure(cancelled));
   assert.equal(cancelled.body.run?.status,3);
   assert.equal(cancelled.body.run?.disposition,9);
   await tick();
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
     "tenant-a",String(cancelRun.task_id)))[0]?.n,0,"cancelled scheduled intent cannot create a Task");
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=? AND cancel_request_id IS NOT NULL",
     "tenant-a",overdueRuleId,cancelSourceId))[0]?.n,1);

   // If the source is completed while a failed run is waiting for backoff,
   // an active lease must fence stale-source marking until the lease expires.
   const staleSourceId="automation-overdue-stale-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:staleSourceId,accountId,subject:"Overdue stale source",priority:2,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("stale-source")
   })).status,200);
   await sql("CREATE TRIGGER fixture_fail_scheduled_stale_task BEFORE INSERT ON crm_activity_task_records "+
     "WHEN NEW.id LIKE 'automation-%' BEGIN SELECT RAISE(ABORT,'fixture stale Task blocked'); END;");
   try { await tick(); } finally { await sql("DROP TRIGGER fixture_fail_scheduled_stale_task"); }
   const staleRun=(await sql(
     "SELECT task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,staleSourceId))[0];
   assert.ok(staleRun);
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,knownService,{
     taskId:staleSourceId,precondition:{expectedVersion:1n,idempotencyKey:"automation-complete-stale-"+suffix}
   })).status,200);
   const staleLeaseRequest="fixture-stale-live-lease-"+suffix;
   await sql("UPDATE crm_activity_automation_runs SET lease_request_id=?,lease_actor=?, "+
     "lease_until_unix_millis=unixepoch('now')*1000+60000,next_attempt_at_unix_millis=0 "+
     "WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     staleLeaseRequest,"service:crm-automation","tenant-a",overdueRuleId,staleSourceId);
   await tick();
   const liveLeaseRun=(await sql(
     "SELECT source_stale FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,staleSourceId))[0];
   assert.equal(liveLeaseRun?.source_stale,0,"a live lease must fence the stale-source transition");
   await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 "+
     "WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=? AND lease_request_id=?",
     "tenant-a",overdueRuleId,staleSourceId,staleLeaseRequest);
   await tick();
   const stale=(await sql(
     "SELECT source_stale,last_error_code FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,staleSourceId))[0];
   assert.equal(stale?.source_stale,1);
   assert.equal(stale?.last_error_code,"AUTOMATION_TASK_SOURCE_STALE");
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activities.automation.run.source_stale'",
     "tenant-a",String(staleRun.task_id)))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
     "tenant-a",String(staleRun.task_id)))[0]?.n,0);

   // Cloudflare may invoke Cron after its nominal scheduledTime. A Task
   // that became overdue during that delay must be caught up on this tick.
   const delayedSourceId="automation-overdue-delayed-"+suffix;
   const delayedDueAtSeconds=BigInt(Math.floor((Date.now()-30_000)/1000));
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:delayedSourceId,accountId,subject:"Overdue delayed source",priority:2,
     dueAt:{seconds:delayedDueAtSeconds,nanos:0},precondition:key("delayed-source")
   })).status,200);
   // Real due work exists before the admission fence closes. The same
   // D1 survives the Worker reload; a paused/unknown version must neither
   // read/write through a signed RPC nor dispatch this overdue source.
   const maintenanceSnapshot=()=>sql(
     "SELECT (SELECT COUNT(*) FROM crm_activity_automation_runs) AS runs,"+
     "(SELECT COUNT(*) FROM crm_activity_task_records) AS tasks,"+
     "(SELECT COUNT(*) FROM crm_activity_task_receipts) AS receipts,"+
     "(SELECT COUNT(*) FROM crm_audit) AS audits");
   const beforeMaintenance=await maintenanceSnapshot();
   assert.equal(await probeUnconfiguredTelegramRuntime(),409);
   const deniedTaskId="automation-maintenance-denied-"+suffix;
   for(const mode of ["paused","unknown"]){
     await reloadAutomationWorker(mode);
     assert.equal(await probeUnconfiguredTelegramRuntime(),503);
     const read=await fixtureRpcError(dispatch,tasks.getTask,admin,{taskId:delayedSourceId});
     assert.equal(read.status,503);
     assert.equal(read.body.code,"unavailable");
     const denied=await fixtureRpcError(dispatch,tasks.createTask,admin,{
       taskId:deniedTaskId,accountId,subject:"Must not execute while closed",priority:2,
       precondition:key("maintenance-denied")
     });
     assert.equal(denied.status,503);
     assert.equal(denied.body.code,"unavailable");
     assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
     assert.deepEqual(await maintenanceSnapshot(),beforeMaintenance);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
       "tenant-a",deniedTaskId))[0]?.n,0);
   }
   await reloadAutomationWorker();
   assert.equal(await probeUnconfiguredTelegramRuntime(),409);
   assert.equal((await fixtureRpc(dispatch,tasks.getTask,admin,{taskId:delayedSourceId})).body.task?.version,1n);
   const delayedTick=await runScheduled({
     cron:"*/5 * * * *",scheduledTime:new Date(Date.now()-60_000)
   });
   assert.equal(delayedTick.outcome,"ok");
   const delayedRun=(await sql(
     "SELECT source_version,source_checked_at_unix_nanos,task_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,delayedSourceId))[0];
   assert.ok(delayedRun,"a delayed scheduled invocation must catch up overdue Tasks");
   assert.equal(delayedRun.status,"committed");
   await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,delayedSourceId))[0]?.n,1);
   console.log(JSON.stringify({event:"crm.wave11.execution-admission-fence",result:"PASS",
     paused_rpc_denied:true,unknown_rpc_denied:true,cron_zero_writes:true,telegram_do_denied:true,resumed_due_once:true,
     in_flight_drain_proven:false,local_only:true}));
   assert.ok(Number(delayedRun.source_checked_at_unix_nanos)>=Number(delayedDueAtSeconds*1_000_000_000n),
     "the D1 guard must use the later actual Worker clock after a delayed Cron event");

   // A task rescheduled before its first due scan is not an overdue source.
   const rescheduledSourceId="automation-overdue-rescheduled-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:rescheduledSourceId,accountId,subject:"Overdue rescheduled source",priority:2,
     dueAt:{seconds:1700000000n,nanos:0},precondition:key("rescheduled-source")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,knownService,{
     taskId:rescheduledSourceId,dueAt:{operation:{case:"set",value:{
       seconds:1900000000n,nanos:0
     }}},precondition:{expectedVersion:1n,idempotencyKey:"automation-reschedule-"+suffix}
   })).status,200);
   await tick();
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     "tenant-a",overdueRuleId,rescheduledSourceId))[0]?.n,0);
   // An edit cannot re-arm a consumed overdue episode. A real deadline
   // change can, even without publishing a new rule version.
   const revisedRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ruleId:overdueRuleId,trigger:2,enabled:true,
     taskSubject:"Overdue follow-up revision "+suffix,assigneeEmail:person,
     dueAfterSeconds:0n,draftActions:[{key:"review",dependsOn:["primary"],subject:"Review overdue "+suffix}],
     precondition:{expectedVersion:1n,idempotencyKey:"automation-overdue-rule-v2-"+suffix}
   });
   assert.equal(revisedRule.status,200,formatRpcFailure(revisedRule));
   await tick();
   await tick();
   const versionedRuns=()=>sql(
     "SELECT rule_version,source_id,source_overdue_episode,task_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_overdue_task_id=? ORDER BY seq",
     "tenant-a",overdueRuleId,overdueSourceId);
   const initialEpisodes=await versionedRuns();
   assert.equal(initialEpisodes.length,1,"editing a rule cannot duplicate a reminder for the same overdue episode");
   assert.equal(initialEpisodes[0]?.rule_version,1);
   const secondDue=BigInt(Math.floor((Date.now()+180_000)/1000));
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,knownService,{
     taskId:overdueSourceId,dueAt:{operation:{case:"set",value:{seconds:secondDue,nanos:0}}},
     precondition:{expectedVersion:1n,idempotencyKey:"automation-overdue-second-deadline-"+suffix}
   })).status,200);
   await tick();
   assert.deepEqual(await versionedRuns(),initialEpisodes,"future deadline cannot trigger early");
   const secondTick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Number(secondDue*1000n))})).outcome,"ok");
   await Promise.all([secondTick(),secondTick()]);await secondTick();
   const episodes=await versionedRuns();
   assert.equal(episodes.length,2);
   assert.deepEqual(episodes.map(row=>row.rule_version),[1,2]);
   assert.deepEqual(episodes.map(row=>row.source_overdue_episode),[1,2]);
   assert.equal(episodes[1]?.status,"committed");
   assert.notEqual(episodes[0]?.task_id,episodes[1]?.task_id);
   assert.notEqual(episodes[0]?.source_id,episodes[1]?.source_id);
   const secondRead={ruleId:overdueRuleId,sourceType:2,sourceId:String(episodes[1]?.source_id),expectedRuleVersion:2n};
   const secondRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,secondRead)).body.run;
   assert.equal(secondRun?.sourceRecordId,overdueSourceId);
   assert.equal(secondRun?.taskId,episodes[1]?.task_id);
   assert.equal(secondRun?.actionEvidence.length,2);
   assert.deepEqual(secondRun?.actionEvidence[1]?.dependsOnTaskIds,[secondRun?.taskId]);
   for(const node of secondRun!.actionEvidence)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",node.taskId))[0]?.n,1);
   await reloadAutomationWorker();await secondTick();
   assert.deepEqual(await versionedRuns(),episodes);
   for(const episode of episodes)assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(episode.task_id)))[0]?.n,1);
   const thirdDue=secondDue+120n;
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,knownService,{
     taskId:overdueSourceId,dueAt:{operation:{case:"set",value:{seconds:thirdDue,nanos:0}}},
     precondition:{expectedVersion:2n,idempotencyKey:"automation-overdue-third-deadline-"+suffix}
   })).status,200);
   const thirdTick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Number(thirdDue*1000n))})).outcome,"ok");
   await thirdTick();await thirdTick();
   const thirdEpisodes=await versionedRuns();
   assert.equal(thirdEpisodes.length,3);
   assert.deepEqual(thirdEpisodes.map(row=>row.rule_version),[1,2,2]);
   assert.deepEqual(thirdEpisodes.map(row=>row.source_overdue_episode),[1,2,3]);
   assert.equal(thirdEpisodes[2]?.status,"committed");
   const thirdRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...secondRead,sourceId:String(thirdEpisodes[2]?.source_id)})).body.run;
   assert.equal(thirdRun?.actionEvidence.length,2);
   assert.equal(new Set([...secondRun!.actionEvidence,...thirdRun!.actionEvidence].map(node=>node.taskId)).size,4);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(thirdEpisodes[2]?.task_id)))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,knownService,{
     taskId:overdueSourceId,subject:{operation:{case:"set",value:"Unrelated subject edit"}},
     precondition:{expectedVersion:3n,idempotencyKey:"automation-overdue-subject-"+suffix}
   })).status,200);
   await thirdTick();assert.deepEqual(await versionedRuns(),thirdEpisodes,"unrelated edit does not re-arm");
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,knownService,{
     taskId:overdueSourceId,precondition:{expectedVersion:4n,idempotencyKey:"automation-overdue-complete-"+suffix}
   })).status,200);
   await thirdTick();assert.deepEqual(await versionedRuns(),thirdEpisodes,"completed Task is no longer an overdue source");
   const partialSource="w10-overdue-partial-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{taskId:partialSource,accountId,subject:"Overdue graph partial",priority:2,dueAt:{seconds:1700000000n,nanos:0},precondition:key("partial-overdue-source")})).status,200);
   const partialPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:overdueRuleId,version:2n,overdueTaskId:partialSource});
   assert.equal(partialPreview.status,200);assert.equal(partialPreview.body.hypotheticalEffects.length,2);
   const blockedEffect=partialPreview.body.hypotheticalEffects[1]!.taskId;
   await sql("CREATE TRIGGER fixture_fail_overdue_graph_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN NEW.key='"+blockedEffect+"' BEGIN SELECT RAISE(ABORT,'fixture overdue graph receipt rollback'); END");
   try{await tick();}finally{await sql("DROP TRIGGER fixture_fail_overdue_graph_receipt");}
   const partialRead={ruleId:overdueRuleId,sourceType:2,sourceId:partialSource,expectedRuleVersion:2n};
   const partialRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,partialRead)).body.run;
   assert.ok(partialRun);assert.equal(partialRun.actionEvidence.length,2);
   assert.deepEqual(partialRun.actionEvidence.map(node=>node.taskId),partialPreview.body.hypotheticalEffects.map(node=>node.taskId));
   assert.ok(partialRun.actionEvidence[0]?.confirmedRequestId);assert.ok(!partialRun.actionEvidence[1]?.confirmedRequestId);
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,knownService,{taskId:partialSource,precondition:{expectedVersion:1n,idempotencyKey:"complete-graph-source-"+suffix}})).status,200);
   const staleReady=()=>sql("SELECT a.attempt_count,a.seq FROM crm_activity_automation_overdue_stale_ready r JOIN crm_activity_automation_runs a ON a.tenant=r.tenant AND a.seq=r.run_seq WHERE a.tenant=? AND a.rule_id=? AND a.source_id=?","tenant-a",overdueRuleId,partialSource);
   assert.equal((await staleReady()).length,1,"source invalidation must not depend on next action retry eligibility");
   await reloadAutomationWorker();await tick();
   const stopped=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,partialRead)).body.run;
   assert.equal(stopped?.actionEvidence[0]?.confirmedRequestId,partialRun.actionEvidence[0]?.confirmedRequestId);
   assert.equal(stopped?.attemptCount,partialRun.attemptCount);
   assert.deepEqual(stopped?.actionEvidence.map(node=>node.attemptCount),partialRun.actionEvidence.map(node=>node.attemptCount));
   assert.deepEqual(await staleReady(),[]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs a ON a.tenant=h.tenant AND a.seq=h.run_seq WHERE a.tenant=? AND a.rule_id=? AND a.source_id=? AND h.kind='source_stale'","tenant-a",overdueRuleId,partialSource))[0]?.n,1);
   await tick();
   const staleReplay=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,partialRead)).body.run;
   assert.equal(staleReplay?.disposition,stopped?.disposition);
   assert.equal(staleReplay?.attemptCount,stopped?.attemptCount);
   assert.deepEqual(staleReplay?.actionEvidence.map(node=>[node.taskId,node.confirmedRequestId,node.attemptCount]),stopped?.actionEvidence.map(node=>[node.taskId,node.confirmedRequestId,node.attemptCount]));
   assert.equal((await sql("SELECT source_stale FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",overdueRuleId,partialSource))[0]?.source_stale,1);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",blockedEffect))[0]?.n,0);
   // A human must not approve or delegate remaining work once the original
   // overdue episode is invalid, even before Cron persists that observation.
   const gatedRule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ruleId:overdueRuleId,trigger:AutomationTrigger.TASK_OVERDUE,enabled:true,
     taskSubject:"Overdue gated primary "+suffix,assigneeEmail:person,dueAfterSeconds:0n,
     draftActions:[{key:"review",dependsOn:["primary"],subject:"Review overdue gated "+suffix,
       approvalPolicy:{mode:1,firstApprover:"native-a@example.test",secondApprover:"",delaySeconds:0n,expirySeconds:3600n}}],
     precondition:{expectedVersion:2n,idempotencyKey:"automation-overdue-rule-v3-"+suffix}
   });
   assert.equal(gatedRule.status,200,formatRpcFailure(gatedRule));
   const gatedSource="w10-overdue-gated-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{taskId:gatedSource,accountId,subject:"Overdue gated source",priority:2,dueAt:{seconds:1700000000n,nanos:0},precondition:key("gated-overdue-source")})).status,200);
   await tick();
   const gatedRead={ruleId:overdueRuleId,sourceType:AutomationTrigger.TASK_OVERDUE,sourceId:gatedSource,expectedRuleVersion:3n};
   const readGated=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,gatedRead)).body.run;
   const gatedBefore=await readGated();
   assert.ok(gatedBefore?.actionEvidence[0]?.confirmedRequestId);
   const gatedAction=gatedBefore.actionEvidence[1]!;
   assert.equal(gatedAction.actionApprovalGate?.status,AutomationApprovalGateStatus.WAITING_APPROVAL);
   assert.equal(gatedAction.attemptCount,0n);
   const gateCounts=()=>sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_approval_decisions d WHERE d.tenant=a.tenant AND d.run_seq=a.seq) votes,(SELECT COUNT(*) FROM crm_activity_automation_approval_delegations d WHERE d.tenant=a.tenant AND d.run_seq=a.seq) delegations,(SELECT COUNT(*) FROM crm_activity_task_receipts r WHERE r.tenant=a.tenant AND r.key=?) receipts FROM crm_activity_automation_runs a WHERE a.tenant=? AND a.rule_id=? AND a.source_id=?",gatedAction.taskId,"tenant-a",overdueRuleId,gatedSource);
   const countsBefore=await gateCounts();
   assert.deepEqual(countsBefore,[{votes:0,delegations:0,receipts:0}]);
   assert.equal((await fixtureRpc(dispatch,tasks.completeTask,knownService,{taskId:gatedSource,precondition:{expectedVersion:1n,idempotencyKey:"complete-gated-source-"+suffix}})).status,200);
   const gateVote={ruleId:overdueRuleId,ruleVersion:3n,sourceType:AutomationTrigger.TASK_OVERDUE,sourceId:gatedSource,expectedTaskId:gatedAction.taskId,
     decision:1,precondition:key("stale-gate-vote")};
   assert.equal((await readGated())?.actionEvidence[1]?.actionApprovalGate?.status,AutomationApprovalGateStatus.SOURCE_STALE);
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,admin,gateVote)).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,admin,{...gateVote,decision:3,delegateEmail:person,precondition:key("stale-gate-delegate")})).status,400);
   assert.deepEqual(await gateCounts(),countsBefore);
   await reloadAutomationWorker();await tick();
   const gatedAfter=await readGated();
   assert.equal(gatedAfter?.disposition,AutomationRunDisposition.SOURCE_STALE);
   assert.equal(gatedAfter?.actionEvidence[1]?.actionApprovalGate?.status,AutomationApprovalGateStatus.SOURCE_STALE);
   assert.equal(gatedAfter?.actionEvidence[0]?.confirmedRequestId,gatedBefore.actionEvidence[0]?.confirmedRequestId);
   assert.equal(gatedAfter?.attemptCount,gatedBefore.attemptCount);
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,admin,gateVote)).status,400);
   assert.deepEqual(await gateCounts(),countsBefore);
   console.log(JSON.stringify({event:"crm.native-w10-stale-approval",result:"PASS",before_cron:true,after_cron:true,decision_fenced:true,delegation_fenced:true,original_receipt_retained:true}));
   console.log(JSON.stringify({event:"crm.native-w10-overdue-graph",result:"PASS",distinct_episodes:true,preview_parity:true,partial_receipt_retained:true,stale_effect_stopped:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-w8-overdue-episodes",result:"PASS",rule_edit_no_duplicate:true,same_revision_rearms:true,
     actual_reschedule_rearms:true,before_due_no_effect:true,unrelated_edit_no_rearm:true,completed_source_fenced:true,
     replay_once:true,signed_source_readback:true,reload:true}));

   console.log(JSON.stringify({event:"crm.native-sk08a-autonomous-dispatch",result:"PASS",
     real_worker_scheduled:true,deal_created:true,task_overdue:true,closed_browser_independent:true,
     bounded_catch_up:true,tenant_isolation:true,duplicate_source_fenced:true,
     original_task_owner:true,system_actor_audited:true,receipt_recovery:true,
     operator_cancellation:true,stale_source_fenced:true,rescheduled_source_ignored:true,
     concurrent_cron:true,late_scheduled_time_catch_up:true,versioned_rule_identity:true,journal_error_code:true}));
 })();

 // Typed condition decisions are durable even when no Task is authorized.
 await (async function typedConditionsAndExecutableGraphs() {
   const suffix=randomUUID(),person="w8-condition-"+suffix+"@example.test";
   const key=(label:string)=>({idempotencyKey:"w8-condition-"+label+"-"+suffix});
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("person")
   })).status,200);
   const baseRule={trigger:3,enabled:true,taskSubject:"W8 typed condition",assigneeEmail:person,dueAfterSeconds:0n};
   const predicate={field:1,operator:1,textOperand:accountId};
   const sourceRuleId="w10-reusable-"+suffix;
   const sourceRule={...baseRule,ruleId:sourceRuleId,taskSubject:"W10 reusable source",taskPriority:TaskPriority.URGENT,dueAfterSeconds:600n,reminderAfterSeconds:120n,enabled:false,conditions:{anyOf:[{allOf:[predicate]}]}};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...sourceRule,precondition:key("source-v1")})).status,200);
   const pin={ruleId:sourceRuleId,version:1n,groupNumber:1};
   const badRuleId="w10-invalid-source-"+suffix;
   for(const [label,source,operand] of [["self",{...pin,ruleId:badRuleId},accountId],["missing",{...pin,version:99n},accountId],["mismatch",pin,"different-account"]] as const){
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
       baseVersion:0n,candidate:{...baseRule,ruleId:badRuleId,conditions:{anyOf:[{source,allOf:[{...predicate,textOperand:operand}]}]}}
     })).status,400,label);
   }
   const publish=async(label:string,textOperand:string)=>{
     const ruleId="w8-condition-"+label+"-"+suffix;
     const conditions={anyOf:[{allOf:[{...predicate,textOperand}],...(label==="yes"?{source:pin}:{})},
       ...(label==="yes"?[{allOf:[{...predicate,textOperand:"different-account"},{...predicate,textOperand:accountId}]}]:[])]};
     const put={...baseRule,ruleId,conditions,precondition:key(label),...(label==="yes"?{
       actionSourceRuleId:sourceRuleId,actionSourceVersion:1n,taskSubject:sourceRule.taskSubject,taskPriority:sourceRule.taskPriority,
       dueAfterSeconds:sourceRule.dueAfterSeconds,reminderAfterSeconds:sourceRule.reminderAfterSeconds
     }:{})};
     const saved=await fixtureRpc(dispatch,automation.putAutomationRule,admin,put);
     assert.equal(saved.status,200,formatRpcFailure(saved));
     const read=await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId});
     assert.deepEqual(read.body.rule,saved.body.rule);
     return ruleId;
   };
   const yes=await publish("yes",accountId),no=await publish("no","different-account");
   const pinned=await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId:yes,version:1n});
   assert.equal(pinned.body.rule?.conditions?.anyOf[0]?.source?.ruleId,pin.ruleId);
   assert.equal(pinned.body.rule?.conditions?.anyOf[0]?.source?.version,pin.version);
   assert.equal(pinned.body.rule?.conditions?.anyOf[0]?.source?.groupNumber,pin.groupNumber);
   assert.equal(pinned.body.rule?.actionSourceRuleId,sourceRuleId);assert.equal(pinned.body.rule?.actionSourceVersion,1n);
   const actionCandidate={...sourceRule,ruleId:badRuleId,actionSourceRuleId:sourceRuleId,actionSourceVersion:1n};
   for(const candidate of [{...actionCandidate,taskSubject:"Tampered action"},{...actionCandidate,actionSourceVersion:99n},
     {...actionCandidate,actionSourceRuleId:badRuleId},{...actionCandidate,actionSourceRuleId:yes}]){
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{baseVersion:0n,candidate})).status,400);
   }
   assert.ok([400,403].includes((await fixtureRpcError(dispatch,automation.previewAutomationDraft,tenantB,{baseVersion:0n,candidate:actionCandidate})).status));
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     baseVersion:0n,candidate:{...baseRule,ruleId:badRuleId,conditions:{anyOf:[{source:{ruleId:yes,version:1n,groupNumber:1},allOf:[predicate]}]}}
   })).status,400);
   const changed=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...sourceRule,taskSubject:"W10 changed reusable source",taskPriority:TaskPriority.LOW,dueAfterSeconds:0n,reminderAfterSeconds:0n,conditions:{anyOf:[{allOf:[{...predicate,textOperand:"different-account"}]}]},precondition:{...key("source-v2"),expectedVersion:1n}
   });
   assert.equal(changed.status,200,formatRpcFailure(changed));
   assert.equal(changed.body.rule?.version,2n);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId:yes,version:1n})).body.rule,pinned.body.rule);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,ruleId:"w8-invalid-"+suffix,conditions:{anyOf:[{allOf:[{...predicate,field:3}]}]},
     precondition:key("invalid")
   })).status,400);
   const dealId="w8-condition-deal-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(dealId,accountId,contactId),name:"W8 condition source",precondition:key("deal")
   })).status,200);
   const simulationCounts=()=>sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_runs WHERE tenant='tenant-a') runs,(SELECT COUNT(*) FROM crm_activity_automation_run_requests WHERE tenant='tenant-a') requests,(SELECT COUNT(*) FROM crm_activity_automation_action_intents WHERE tenant='tenant-a') actions,(SELECT COUNT(*) FROM crm_activity_automation_action_confirmations WHERE tenant='tenant-a') action_confirmations,(SELECT COUNT(*) FROM crm_activity_task_records WHERE tenant='tenant-a') tasks,(SELECT COUNT(*) FROM crm_activity_task_receipts WHERE tenant='tenant-a') receipts,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id='tenant-a') audit");
   const beforeSimulation=await simulationCounts();
   const draftRuleId="w10-unpublished-"+suffix;
   const draftRequest={ruleId:draftRuleId,version:0n,
     draft:{ruleId:draftRuleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,
       taskSubject:"Unpublished simulation",assigneeEmail:"native-a@example.test"},
     deal:{dealId:"draft-deal-"+suffix,accountId,sourceVersion:1n}};
   const draftPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,draftRequest);
   assert.equal(draftPreview.status,200,formatRpcFailure(draftPreview));
   assert.equal(draftPreview.body.draft,true);assert.equal(draftPreview.body.version,1n);
   assert.equal(draftPreview.body.actionPlanned,true);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,viewer,draftRequest)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{
     ...draftRequest,draft:{...draftRequest.draft,assigneeEmail:"missing-"+suffix+"@example.test"}
   })).status,400);
   const budgetPredicate={field:AutomationConditionField.SOURCE_VERSION,operator:AutomationConditionOperator.EQUAL,integerOperand:1n};
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{
     ...draftRequest,draft:{...draftRequest.draft,conditions:{anyOf:[{allOf:Array.from({length:17},()=>({...budgetPredicate}))}]}}
   })).status,400);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",draftRuleId))[0]?.n,0);
   assert.deepEqual(await simulationCounts(),beforeSimulation);
   const simulatedYes=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:yes,version:1n,deal:{dealId,accountId,sourceVersion:1n}
   });
   const simulatedNo=await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,{
     ruleId:no,version:1n,deal:{dealId,accountId,sourceVersion:1n}
   });
   assert.equal(simulatedYes.status,200,formatRpcFailure(simulatedYes));
   assert.equal(simulatedNo.status,200,formatRpcFailure(simulatedNo));
   assert.equal(simulatedYes.body.synthetic,true);
   assert.equal(simulatedYes.body.actionPlanned,true);
   assert.equal(simulatedNo.body.actionPlanned,false);
   assert.equal(simulatedYes.body.conditionOutcome,1);
   assert.equal(simulatedYes.body.taskSubject,sourceRule.taskSubject);
   assert.equal(simulatedYes.body.taskPriority,TaskPriority.URGENT);
   assert.equal(simulatedYes.body.dueAfterSeconds,600n);assert.equal(simulatedYes.body.reminderAfterSeconds,120n);
   assert.equal(simulatedNo.body.conditionOutcome,2);
   assert.deepEqual((await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,{
     ruleId:yes,version:1n,deal:{dealId,accountId,sourceVersion:1n}
   })).body,simulatedYes.body);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,tenantB,{
     ruleId:yes,version:1n,deal:{dealId,accountId,sourceVersion:1n}
   })).status,404);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{
     ruleId:yes,version:1n
   })).status,400);
   assert.deepEqual(await simulationCounts(),beforeSimulation);
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   await tick();await tick();
   const get=(ruleId:string)=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,sourceType:3,sourceId:dealId,expectedRuleVersion:1n
   });
   const matched=(await get(yes)).body.run,skipped=(await get(no)).body.run;
   assert.ok(matched&&skipped);
   assert.equal(simulatedYes.body.taskId,matched.taskId);
   assert.equal(simulatedNo.body.taskId,skipped.taskId);
   assert.deepEqual(simulatedYes.body.conditionEvidence,matched.conditionEvidence);
   assert.deepEqual(simulatedNo.body.conditionEvidence,skipped.conditionEvidence);
   assert.equal(matched.status,2);
   const pinnedTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:matched.taskId})).body.task;
   assert.equal(pinnedTask?.subject,sourceRule.taskSubject);assert.equal(pinnedTask?.priority,TaskPriority.URGENT);
   assert.ok(pinnedTask?.dueAt&&pinnedTask.reminderAt);
   assert.equal(pinnedTask.dueAt.seconds-pinnedTask.reminderAt.seconds,480n);
   const actionSnapshot=await sql("SELECT json_extract(state,'$.action_source_rule_id') id,json_extract(state,'$.action_source_version') version FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? AND version=1","tenant-a",yes);
   assert.deepEqual(actionSnapshot.map(row=>[row.id,row.version]),[[sourceRuleId,1]]);
   const intentEvidence=await sql("SELECT run_request_digest,requested_by,original_request_id,created_at_unix_millis,completed_at_unix_millis FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",yes,dealId);
   assert.equal(intentEvidence.length,1);
   assert.match(matched.originalIntentDigest,/^[a-f0-9]{64}$/);
   assert.equal(matched.originalIntentDigest,intentEvidence[0]?.run_request_digest);
   assert.equal(matched.requestedBy,intentEvidence[0]?.requested_by);
   assert.equal(matched.originalRequestId,intentEvidence[0]?.original_request_id);
   assert.equal(matched.createdAtUnixMillis,BigInt(Number(intentEvidence[0]?.created_at_unix_millis)));
   assert.equal(matched.completedAtUnixMillis,BigInt(Number(intentEvidence[0]?.completed_at_unix_millis)));
   assert.equal(matched.conditionEvidenceAvailable,true);
   assert.deepEqual(matched.conditionEvidence.map(group=>group.predicateOutcomes),[[1],[2,1]]);
   assert.equal(skipped.conditionEvidenceAvailable,true);
   assert.deepEqual(skipped.conditionEvidence.map(group=>group.predicateOutcomes),[[2]]);
   assert.equal(skipped.status,4);
   assert.equal(skipped.disposition,13);
   assert.equal(skipped.attemptCount,0n);
   assert.equal(skipped.canCancel,false);
   const summaryBefore=await simulationCounts();
   const summaryQuery={ruleId:yes,ruleVersion:1n,includeSummary:true,page:{pageSize:1}};
   const summary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,summaryQuery);
   assert.equal(summary.status,200,formatRpcFailure(summary));
   assert.equal(summary.body.summary?.total,1n);
   assert.equal(summary.body.summary?.committed,1n);
   assert.equal(summary.body.summary?.attempts,matched.attemptCount);
   assert.equal(summary.body.summary?.completionSamples,1n);
   assert.equal(matched.completionDurationMillis,matched.completedAtUnixMillis-matched.createdAtUnixMillis);
   assert.equal(skipped.completionDurationMillis,undefined);
   assert.equal(summary.body.summary?.meanCompletionMillis,matched.completionDurationMillis);
   assert.equal(summary.body.summary?.maxCompletionMillis,matched.completedAtUnixMillis-matched.createdAtUnixMillis);
   assert.equal(summary.body.summary?.oldestPendingCreatedAtUnixMillis,undefined);
   const pastPage=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...summaryQuery,page:{pageSize:1,pageToken:"9007199254740991"}});
   assert.deepEqual(pastPage.body.runs,[]);
   assert.deepEqual(pastPage.body.summary,summary.body.summary);
   const noActionSummary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:no,includeSummary:true,status:AutomationRunStatus.NO_ACTION});
   assert.equal(noActionSummary.body.summary?.noAction,1n);
   assert.equal(noActionSummary.body.summary?.attempts,0n);
   assert.equal(noActionSummary.body.summary?.historyErrorEvents,0n);
   assert.equal(noActionSummary.body.summary?.completionSamples,0n);
   assert.equal(noActionSummary.body.summary?.maxCompletionMillis,0n);
   assert.equal(noActionSummary.body.summary?.oldestPendingCreatedAtUnixMillis,undefined);
   const hiddenSummary=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,summaryQuery);
   assert.equal(hiddenSummary.body.summary?.total,0n);
   assert.equal(hiddenSummary.body.summary?.oldestPendingCreatedAtUnixMillis,undefined);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,admin,{includeSummary:true})).status,400);
   const from=matched.createdAtUnixMillis<skipped.createdAtUnixMillis?matched.createdAtUnixMillis:skipped.createdAtUnixMillis;
   const before=(matched.createdAtUnixMillis>skipped.createdAtUnixMillis?matched.createdAtUnixMillis:skipped.createdAtUnixMillis)+1n;
   const periodQuery={lookupId:dealId,includeSummary:true,createdFromUnixMillis:from,createdBeforeUnixMillis:before,page:{pageSize:1}};
   const period=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,periodQuery);
   assert.equal(period.status,200,formatRpcFailure(period));
   const expectedPeriod=await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND source_type='deal_created' AND source_id=? AND created_at_unix_millis>=? AND created_at_unix_millis<?","tenant-a",dealId,Number(from),Number(before));
   assert.ok(period.body.summary);
   assert.equal(period.body.summary.total,BigInt(Number(expectedPeriod[0]?.n)));
   assert.ok(period.body.summary.total>=2n);
   const next=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...periodQuery,page:{pageSize:1,pageToken:"9007199254740991"}});
   assert.deepEqual(next.body.runs,[]);
   assert.deepEqual(next.body.summary,period.body.summary);
   const boundary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...periodQuery,ruleId:yes,createdFromUnixMillis:matched.createdAtUnixMillis,createdBeforeUnixMillis:matched.createdAtUnixMillis+1n});
   assert.equal(boundary.body.summary?.total,1n);
   const excluded=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...periodQuery,ruleId:yes,createdFromUnixMillis:matched.createdAtUnixMillis-1n,createdBeforeUnixMillis:matched.createdAtUnixMillis});
   assert.equal(excluded.body.summary?.total,0n);
   assert.equal((await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,periodQuery)).body.summary?.total,0n);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{createdFromUnixMillis:from})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{...periodQuery,createdBeforeUnixMillis:from})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.listAutomationRuns,viewer,{...periodQuery,createdBeforeUnixMillis:from+32n*86_400_000n})).status,400);
   assert.deepEqual(await simulationCounts(),summaryBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",skipped.taskId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",no,dealId))[0]?.n,1);
   const unknownRule="w8-condition-unknown-"+suffix,sourceId="w8-condition-interaction-"+suffix;
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,trigger:1,ruleId:unknownRule,conditions:{anyOf:[{allOf:[{field:2,operator:1,textOperand:dealId,negate:true}]}]},
     precondition:key("unknown")
   })).status,200);
   // No linked deal: NOT unknown remains unknown, never true.
   assert.equal((await fixtureRpc(dispatch,interaction.createInteraction,admin,{
     interactionId:sourceId,accountId,kind:1,text:"W8 unknown fact",occurredAt:{seconds:1700000000n,nanos:0},precondition:key("source")
   })).status,200);
   const unknownBefore=await simulationCounts();
   const simulatedUnknown=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:unknownRule,version:1n,interactionId:sourceId
   });
   assert.equal(simulatedUnknown.status,200,formatRpcFailure(simulatedUnknown));
   assert.equal(simulatedUnknown.body.synthetic,false);
   assert.equal(simulatedUnknown.body.conditionOutcome,3);
   assert.equal(simulatedUnknown.body.actionPlanned,false);
   assert.deepEqual(await simulationCounts(),unknownBefore);
   const request={ruleId:unknownRule,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("run")};
   const unknown=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
   assert.equal(simulatedUnknown.body.taskId,unknown.body.run?.taskId);
   assert.deepEqual(simulatedUnknown.body.conditionEvidence,unknown.body.run?.conditionEvidence);
   assert.equal(unknown.status,200,formatRpcFailure(unknown));
   assert.equal(unknown.body.run?.status,4);assert.equal(unknown.body.run?.disposition,14);
   assert.equal(unknown.body.run?.conditionEvidenceAvailable,true);
   assert.deepEqual(unknown.body.run?.conditionEvidence.map(group=>group.predicateOutcomes),[[3]]);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request)).body.receipt?.replayed,true);
   const read=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId:unknownRule,interactionId:sourceId,receiptIdempotencyKey:request.precondition.idempotencyKey
   });
   assert.equal(read.body.confirmedMutation?.originalRequestId,unknown.body.receipt?.originalRequestId);
   const evidenceRows=()=>sql("SELECT condition_evidence_json FROM crm_activity_automation_runs WHERE tenant=? AND rule_id IN (?,?,?) ORDER BY rule_id","tenant-a",yes,no,unknownRule);
   const evidenceBefore=await evidenceRows();
   assert.equal(evidenceBefore.length,3);
   await reloadAutomationWorker();
   await tick();
   assert.deepEqual(await evidenceRows(),evidenceBefore);
   const afterReload=(await get(yes)).body.run;
   assert.deepEqual(afterReload?.conditionEvidence,matched.conditionEvidence);
   assert.equal(afterReload?.originalIntentDigest,matched.originalIntentDigest);
   assert.equal(afterReload?.originalRequestId,matched.originalRequestId);
   assert.deepEqual((await get(no)).body.run?.conditionEvidence,skipped.conditionEvidence);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId:unknownRule,interactionId:sourceId
   })).body.run?.conditionEvidence,unknown.body.run?.conditionEvidence);
   console.log(JSON.stringify({event:"crm.native-w8-automation-conditions",result:"PASS",predicate_evidence:true,all_predicates_evaluated:true,evidence_reload:true,typed_operands:true,
     durable_no_action:true,unknown_negation:true,source_replay:true,viewer_readback:true}));

   // Interaction predicates use original immutable facts, not a second evaluator.
   const interactionPredicateCases=[
     ["call",AutomationConditionField.INTERACTION_KIND,"call",false,1,2,1],
     ["meeting",AutomationConditionField.INTERACTION_KIND,"meeting",false,2,4,0],
     ["direction",AutomationConditionField.TELEGRAM_DIRECTION,"inbound",true,3,4,0]
   ] as const;
   for(const [label,field,textOperand,negate,outcome,status,attempts] of interactionPredicateCases){
     const ruleId="w10-interaction-"+label+"-"+suffix;
     const candidate={...baseRule,ruleId,trigger:AutomationTrigger.INTERACTION_CREATED,
       conditions:{anyOf:[{allOf:[{field,operator:AutomationConditionOperator.EQUAL,textOperand,negate}]}]}};
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
       baseVersion:0n,candidate:{...candidate,trigger:AutomationTrigger.DEAL_CREATED}
     })).status,400);
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
       baseVersion:0n,candidate:{...candidate,conditions:{anyOf:[{allOf:[{field,operator:AutomationConditionOperator.EQUAL,textOperand:"invalid"}]}]}}
     })).status,400);
     const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...candidate,precondition:key("interaction-rule-"+label)});
     assert.equal(published.status,200,formatRpcFailure(published));
     const before=await simulationCounts(),query={ruleId,version:1n,interactionId:sourceId};
     const preview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,query);
     assert.equal(preview.status,200,formatRpcFailure(preview));
     assert.equal(preview.body.conditionOutcome,outcome);
     assert.equal(preview.body.actionPlanned,outcome===1);
     assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,tenantB,query)).status,404);
     assert.deepEqual(await simulationCounts(),before);
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("interaction-run-"+label)};
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,request)).status,403);
     const executed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(executed.status,200,formatRpcFailure(executed));
     const run=executed.body.run;assert.ok(run);
     assert.equal(run.status,status);assert.equal(run.attemptCount,BigInt(attempts));
     assert.equal(run.actionEvidence.length,outcome===1?1:0);
     assert.equal(run.taskId,preview.body.taskId);
     assert.deepEqual(run.conditionEvidence,preview.body.conditionEvidence);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId))[0]?.n,attempts);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=?","tenant-a",run.taskId))[0]?.n,outcome===1?1:0);
     assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request)).body.receipt?.replayed,true);
   }

   // P198: actual linked Sales owner read, not the current Deal event or
   // caller-supplied synthetic facts. Use an isolated Deal and two sources.
   const relatedDealId="w10-related-deal-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(relatedDealId,accountId,contactId),precondition:key("related-deal")
   })).status,200);
   const relatedRuleId="w10-related-rule-"+suffix;
   const relatedCandidate={...baseRule,ruleId:relatedRuleId,trigger:AutomationTrigger.INTERACTION_CREATED,
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.RELATED_DEAL_STATUS,
       operator:AutomationConditionOperator.NOT_EQUAL,textOperand:"lost"}]}]}};
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     baseVersion:0n,candidate:{...relatedCandidate,trigger:AutomationTrigger.DEAL_CREATED}
   })).status,400);
   const relatedPut=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...relatedCandidate,precondition:key("related-rule")
   });
   assert.equal(relatedPut.status,200,formatRpcFailure(relatedPut));
   const relatedSource=async(label:string)=>{
     const interactionId="w10-related-"+label+"-"+suffix;
     const created=await fixtureRpc(dispatch,interaction.createInteraction,admin,{
       interactionId,accountId,dealId:relatedDealId,kind:1,text:"Related "+label,
       occurredAt:{seconds:1700000000n,nanos:0},precondition:key("related-source-"+label)
     });
     assert.equal(created.status,200,formatRpcFailure(created));
     return interactionId;
   };
   const openSource=await relatedSource("open"),changedSource=await relatedSource("changed");
   const relatedPreview=(interactionId:string,token=viewer)=>fixtureRpc(dispatch,automation.simulateAutomationRule,token,{
     ruleId:relatedRuleId,version:1n,interactionId
   });
   const relatedRun=(interactionId:string,label:string)=>fixtureRpc(dispatch,automation.runInteractionAutomation,admin,{
     ruleId:relatedRuleId,interactionId,expectedRuleVersion:1n,precondition:key("related-run-"+label)
   });
   // Tenant membership is the current visibility contract, not a second
   // record ACL. Revocation must deny both original and derived reads.
   const relatedReaderEmail="w10-related-reader-"+suffix+"@example.test";
   const relatedReader=jwt(relatedReaderEmail);
   const relatedQuery={ruleId:relatedRuleId,version:1n,interactionId:openSource};
   const dealQuery={dealId:relatedDealId};
   const readerProvision=await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:relatedReaderEmail,role:MemberRole.VIEWER,precondition:key("related-reader")
   });
   assert.equal(readerProvision.status,200,formatRpcFailure(readerProvision));
   const readerBefore=await simulationCounts();
   const readerDeal=await fixtureRpc(dispatch,DealService.method.getDeal,relatedReader,dealQuery);
   assert.equal(readerDeal.status,200,formatRpcFailure(readerDeal));
   assert.equal(readerDeal.body.deal?.dealId,relatedDealId);
   const readerPreview=await relatedPreview(openSource,relatedReader);
   assert.equal(readerPreview.status,200,formatRpcFailure(readerPreview));
   assert.equal(readerPreview.body.conditionOutcome,AutomationConditionOutcome.MATCHED);
   assert.deepEqual(await simulationCounts(),readerBefore);
   const readerRevoked=await fixtureRpc(dispatch,member.updateMember,admin,{
     email:relatedReaderEmail,active:false,precondition:{...key("related-reader-revoke"),expectedVersion:1n}
   });
   assert.equal(readerRevoked.status,200,formatRpcFailure(readerRevoked));
   const revokedBefore=await simulationCounts();
   assert.equal((await fixtureRpcError(dispatch,DealService.method.getDeal,relatedReader,dealQuery)).status,401);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,relatedReader,relatedQuery)).status,401);
   const unaffectedReader=await relatedPreview(openSource);
   assert.equal(unaffectedReader.status,200,formatRpcFailure(unaffectedReader));
   assert.deepEqual(unaffectedReader.body.conditionEvidence,readerPreview.body.conditionEvidence);
   assert.deepEqual(await simulationCounts(),revokedBefore);
   const relatedBefore=await simulationCounts();
   const openPreview=await relatedPreview(openSource);
   assert.equal(openPreview.body.conditionOutcome,1);
   assert.equal(openPreview.body.synthetic,false);
   const missingPreview=await relatedPreview(sourceId);
   assert.equal(missingPreview.body.conditionOutcome,3);
   assert.equal(missingPreview.body.actionPlanned,false);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,tenantB,{
     ruleId:relatedRuleId,version:1n,interactionId:openSource
   })).status,404);
   assert.deepEqual(await simulationCounts(),relatedBefore);
   const openRun=await relatedRun(openSource,"open");
   assert.equal(openRun.status,200,formatRpcFailure(openRun));
   assert.equal(openRun.body.run?.status,2);
   assert.deepEqual(openRun.body.run?.conditionEvidence,openPreview.body.conditionEvidence);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",openRun.body.run!.taskId))[0]?.n,1);
   assert.equal((await relatedPreview(changedSource)).body.conditionOutcome,1);
   const closed=await fixtureRpc(dispatch,DealService.method.closeDeal,admin,{
     dealId:relatedDealId,outcome:3,reasonCode:"w10.related_test",
     precondition:{...key("related-close"),expectedVersion:1n}
   });
   assert.equal(closed.status,200,formatRpcFailure(closed));
   const closedPreview=await relatedPreview(changedSource);
   assert.equal(closedPreview.body.conditionOutcome,2);
   const closedRun=await relatedRun(changedSource,"closed");
   assert.equal(closedRun.status,200,formatRpcFailure(closedRun));
   assert.equal(closedRun.body.run?.attemptCount,0n);
   assert.deepEqual(closedRun.body.run?.conditionEvidence,closedPreview.body.conditionEvidence);
   const missingRun=await relatedRun(sourceId,"missing");
   assert.equal(missingRun.status,200,formatRpcFailure(missingRun));
   assert.equal(missingRun.body.run?.attemptCount,0n);
   assert.deepEqual(missingRun.body.run?.conditionEvidence,missingPreview.body.conditionEvidence);
   for(const run of [closedRun,missingRun]){
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.body.run!.taskId))[0]?.n,0);
   }
   const originalReplay=await relatedRun(openSource,"open");
   assert.equal(originalReplay.body.receipt?.replayed,true);
   assert.deepEqual(originalReplay.body.run?.conditionEvidence,openPreview.body.conditionEvidence);
   console.log(JSON.stringify({event:"crm.native-w10-related-deal-condition",result:"PASS",original_sales_read:true,live_status_change:true,preview_parity:true,unknown_not_true:true,tenant_denial:true,signed_membership_revocation:true,unaffected_active_viewer:true,zero_preview_effects:true,original_receipt_replay:true}));

   // First-match decision table must select the exact original Task effect in
   // preview and execution, with stable replay and no effect from later matches.
   const decisionId="w10-decision-table-"+suffix;
   const branch=(textOperand:string,subject:string,priority:1|2|3|4,dueAfterSeconds:bigint)=>({
     allOf:[{field:AutomationConditionField.INTERACTION_KIND,operator:AutomationConditionOperator.EQUAL,textOperand}],
     taskAction:{subject,priority,dueAfterSeconds}
   });
   const decisionRule={...baseRule,ruleId:decisionId,trigger:AutomationTrigger.INTERACTION_CREATED,
     conditions:{anyOf:[branch("meeting","Not selected",1,100n),branch("call","First selected "+suffix,4,900n),branch("call","Later match",2,1800n)]}};
   const decisionWrite=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...decisionRule,precondition:key("decision-table-rule")
   });
   assert.equal(decisionWrite.status,200,formatRpcFailure(decisionWrite));
   const decisionBefore=await simulationCounts();
   const decisionPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:decisionId,version:1n,interactionId:sourceId});
   assert.equal(decisionPreview.status,200,formatRpcFailure(decisionPreview));
   assert.equal(decisionPreview.body.taskSubject,"First selected "+suffix);
   assert.equal(decisionPreview.body.taskPriority,4);
   assert.equal(decisionPreview.body.dueAfterSeconds,900n);
   const hypotheticalActions=[
     {key:"join",dependsOn:["left","right"],subject:"Join"},
     {key:"right",dependsOn:["primary"],subject:"Right"},
     {key:"left",dependsOn:["primary"],subject:"Left"}
   ];
   const graphInput={ruleId:decisionId,version:1n,interactionId:sourceId,draft:decisionRule,hypotheticalActions};
   const graphPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,graphInput);
   assert.equal(graphPreview.status,200,formatRpcFailure(graphPreview));
   const graph=graphPreview.body.hypotheticalEffects;
   assert.deepEqual(graph.map(effect=>effect.key),["primary","left","right","join"]);
   assert.deepEqual(graph[3]?.dependsOnTaskIds,[graph[1]?.taskId,graph[2]?.taskId]);
   assert.deepEqual((await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,{...graphInput,hypotheticalActions:[...hypotheticalActions].reverse()})).body.hypotheticalEffects,graph);
   const savedGraphInput={...graphInput,draft:{...decisionRule,draftActions:hypotheticalActions},hypotheticalActions:[]};
   const savedGraphPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,savedGraphInput);
   assert.equal(savedGraphPreview.status,200,formatRpcFailure(savedGraphPreview));
   assert.deepEqual(savedGraphPreview.body.hypotheticalEffects,graph);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{...savedGraphInput,hypotheticalActions})).status,400);
   const cyclicNodes=[{key:"a",dependsOn:["b"],subject:"A"},{key:"b",dependsOn:["a"],subject:"B"}];
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{...graphInput,draft:{...decisionRule,enabled:false},hypotheticalActions:cyclicNodes})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{...graphInput,draft:{...decisionRule,dueAfterSeconds:600n,reminderAfterSeconds:120n},hypotheticalActions:[{key:"short",dependsOn:["primary"],subject:"Too short",dueAfterSeconds:60n}]})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,viewer,graphInput)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{ruleId:decisionId,version:1n,interactionId:sourceId,hypotheticalActions})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.simulateAutomationRule,admin,{...graphInput,hypotheticalActions:[{key:"a",dependsOn:["b"],subject:"A"},{key:"b",dependsOn:["a"],subject:"B"}]})).status,400);
   assert.deepEqual(await simulationCounts(),decisionBefore);
   const decisionRequest={ruleId:decisionId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("decision-table-run")};
   const decisionRun=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,decisionRequest);
   assert.equal(decisionRun.status,200,formatRpcFailure(decisionRun));
   assert.equal(decisionRun.body.run?.status,2);
   const decisionTaskId=decisionRun.body.run?.taskId;
   assert.ok(decisionTaskId);
   const decisionTasks=await sql("SELECT state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",decisionTaskId);
   assert.equal(decisionTasks.length,1);
   const decisionState=JSON.parse(String(decisionTasks[0]?.state));
   assert.equal(decisionState.subject,decisionPreview.body.taskSubject);
   assert.equal(decisionState.priority,"urgent");
   const deadline=(await sql("SELECT a.task_due_delay_seconds,a.task_due_anchor_millis,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) due FROM crm_activity_automation_runs a JOIN crm_activity_task_records t ON t.tenant=a.tenant AND t.id=a.task_id WHERE a.tenant=? AND a.task_id=?","tenant-a",decisionTaskId))[0];
   assert.ok(deadline);assert.equal(deadline.task_due_delay_seconds,900);
   assert.equal(BigInt(String(deadline.due)),BigInt(String(deadline.task_due_anchor_millis))*1_000_000n+900_000_000_000n);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,decisionRequest)).body.receipt?.replayed,true);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",decisionTaskId))[0]?.n,1);
   const actionEvidence=()=>sql("SELECT e.action_number,e.action_kind,e.capability_version,e.effect_key,e.intent_json,e.receipt_request_id,e.confirmed_request_id,e.run_status,e.attempt_count FROM crm_activity_automation_action_evidence e WHERE e.tenant=? AND e.effect_key=?","tenant-a",decisionTaskId);
   const actions=await actionEvidence();
   assert.equal(actions.length,1);
   const action=actions[0];assert.ok(action);
   assert.equal(action.action_number,1);assert.equal(action.action_kind,"create_task");
   assert.equal(action.capability_version,2);
   assert.equal(action.effect_key,decisionTaskId);assert.equal(action.run_status,"committed");
   assert.equal(action.attempt_count,1);
   assert.equal(JSON.parse(String(action.intent_json)).subject,decisionState.subject);
   const originalRun=await sql("SELECT seq,task_intent,task_request_id FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",decisionTaskId);
   assert.equal(action.intent_json,originalRun[0]?.task_intent);
   assert.equal(action.receipt_request_id,originalRun[0]?.task_request_id);
   assert.ok(action.receipt_request_id);
   assert.equal(action.confirmed_request_id,action.receipt_request_id);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_confirmations SET receipt_request_id='forged' WHERE tenant=? AND run_seq=?","tenant-a",Number(originalRun[0]?.seq)),/AUTOMATION_ACTION_CONFIRMATION_IMMUTABLE/);
   await assert.rejects(()=>sql("DELETE FROM crm_activity_automation_action_confirmations WHERE tenant=? AND run_seq=?","tenant-a",Number(originalRun[0]?.seq)),/AUTOMATION_ACTION_CONFIRMATION_RETAINED/);
   const typedActions=decisionRun.body.run?.actionEvidence;assert.ok(typedActions);
   assert.equal(typedActions.length,1);
   const typedAction=typedActions[0];assert.ok(typedAction);
   assert.equal(typedAction.actionNumber,1);assert.equal(typedAction.kind,1);
   assert.equal(typedAction.capabilityVersion,2);
   assert.equal(typedAction.capabilityMethod,"crm.activities.v2.TaskService/CreateTask");
   assert.equal(typedAction.taskId,decisionTaskId);assert.equal(typedAction.attemptCount,1n);
   assert.equal(typedAction.dueAfterSeconds,900n);
   assert.deepEqual(typedAction.dependsOnTaskIds,[]);
   assert.equal(typedAction.receiptObserved,true);
   assert.equal(typedAction.phase,5);
   assert.deepEqual(typedAction.admissions,[]);
   assert.equal(typedAction.confirmedRequestId,action.receipt_request_id);
   const actionRead={ruleId:decisionId,interactionId:sourceId};
   const readBefore=await simulationCounts();
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,actionRead)).body.run?.actionEvidence,typedActions);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,actionRead)).status,404);
   const listed=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:decisionId,page:{pageSize:10}})).body.runs;
   assert.equal(listed.length,1);assert.deepEqual(listed[0]?.actionEvidence,typedActions);
   assert.deepEqual(await simulationCounts(),readBefore);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_intents SET intent_json='{}' WHERE tenant=? AND effect_key=?","tenant-a",decisionTaskId),/AUTOMATION_ACTION_INTENT_IMMUTABLE/);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_intents SET capability_version=3 WHERE tenant=? AND effect_key=?","tenant-a",decisionTaskId),/AUTOMATION_ACTION_INTENT_IMMUTABLE/);
   await assert.rejects(()=>sql("DELETE FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=?","tenant-a",decisionTaskId),/AUTOMATION_ACTION_INTENT_RETAINED/);
   await assert.rejects(()=>sql("INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json) VALUES(?,?,2,'create_task',?,'{}')","tenant-a",Number(originalRun[0]?.seq),decisionTaskId+"-forged"),/AUTOMATION_ACTION_INTENT_MISMATCH/);
   assert.deepEqual(await sql("SELECT effect_key FROM crm_activity_automation_action_evidence WHERE tenant=? AND effect_key=?","tenant-b",decisionTaskId),[]);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,decisionRequest)).body.receipt?.replayed,true);
   assert.deepEqual(await actionEvidence(),actions);
   console.log(JSON.stringify({event:"crm.native-w10-action-intent",result:"PASS",immutable:true,original_receipt:true,no_preview_write:true,replay:true}));
   console.log(JSON.stringify({event:"crm.native-w10-decision-table",result:"PASS",first_match:true,preview_parity:true,one_effect:true,replay:true}));
   // A real manual graph may have no implicit primary Task. Its public
   // completion evidence must follow the first original owner receipt.
   const explicitId="w10-explicit-receipt-"+suffix;
   const explicitRule={...decisionRule,ruleId:explicitId,omitPrimaryTask:true,
     draftActions:[{key:"only",kind:1,dependsOn:[],subject:"Explicit owner receipt "+suffix}]};
   await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...explicitRule,precondition:key("explicit-rule")});
   const explicitRequest={ruleId:explicitId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("explicit-run")};
   const explicit=(await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,explicitRequest)).body;
   assert.equal(explicit.run?.status,2);assert.equal(explicit.run?.omitPrimaryTask,true);
   const explicitAction=explicit.run?.actionEvidence[0];assert.ok(explicitAction?.confirmedRequestId);
   assert.equal(explicit.run?.actionEvidence.length,1);assert.equal(explicitAction.actionNumber,2);
   assert.equal(explicit.receipt?.originalRequestId,explicitAction.confirmedRequestId);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",explicit.run!.taskId),[]);
   const ownerReceipt=await sql("SELECT key,digest,original_request_id,state FROM crm_activity_automation_owner_receipts WHERE tenant=? AND key=?","tenant-a",explicitAction.taskId);
   assert.equal(ownerReceipt.length,1);
   assert.deepEqual(ownerReceipt,await sql("SELECT key,digest,original_request_id,state FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",explicitAction.taskId));
   assert.deepEqual(await sql("SELECT key FROM crm_activity_automation_owner_receipts WHERE tenant=? AND key=?","tenant-b",explicitAction.taskId),[]);
   const beforeExplicitRead=await simulationCounts();
   const explicitRead={ruleId:explicitId,interactionId:sourceId,receiptIdempotencyKey:explicitRequest.precondition.idempotencyKey};
   await reloadAutomationWorker();
   const confirmedExplicit=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,explicitRead)).body;
   assert.equal(confirmedExplicit.confirmedMutation?.originalRequestId,explicitAction.confirmedRequestId);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...explicitRead,receiptIdempotencyKey:decisionRequest.precondition.idempotencyKey})).body.confirmedMutation,undefined);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,explicitRead)).status,404);
   const replayExplicit=(await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,explicitRequest)).body;
   assert.equal(replayExplicit.receipt?.replayed,true);
   assert.equal(replayExplicit.receipt?.originalRequestId,explicitAction.confirmedRequestId);
   assert.deepEqual(await simulationCounts(),beforeExplicitRead);
   console.log(JSON.stringify({event:"crm.wave10.owner-receipt-readback",result:"PASS",explicit_graph:true,no_primary_task:true,original_owner_receipt:true,wrong_key_denied:true,tenant_isolation:true,reload:true,replay:true}));
   const serialRuleId="w10-executable-serial-"+suffix;
   const serialRule={...decisionRule,ruleId:serialRuleId,dueAfterSeconds:600n,reminderAfterSeconds:300n,
     conditions:{anyOf:[branch("meeting","Not selected",1,300n),...decisionRule.conditions.anyOf.slice(1)]},draftActions:[{key:"follow-up",dependsOn:["primary"],subject:"Serial follow-up "+suffix,priority:1,dueAfterSeconds:1800n,retryDelaySeconds:7n,reminderAfterSeconds:1200n,assigneeEmail:"native-a@example.test"}]};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...serialRule,dueAfterSeconds:0n,precondition:key("serial-no-anchor")})).status,400);
   // Every possible primary branch must permit the inherited reminder.
   // Preserve the original short branch as a negative case, even though
   // the representative call would select another branch.
   const shortBranch={...serialRule,conditions:decisionRule.conditions};
   const shortBranchBefore=await simulationCounts();
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:shortBranch,baseVersion:0n})).status,400);
   const shortBranchRejected=await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
     candidate:shortBranch,baseVersion:0n,precondition:key("serial-short-branch")
   });
   assert.equal(shortBranchRejected.status,400);
   assert.equal(shortBranchRejected.body.code,"invalid_argument");
   assert.deepEqual(await simulationCounts(),shortBranchBefore);
   const invalidApproval={...serialRule,approvalPolicy:{mode:1,firstApprover:"absent-"+suffix+"@example.test",secondApprover:"",delaySeconds:0n,expirySeconds:3600n}};
   const unsupportedBefore=await simulationCounts();
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...invalidApproval,precondition:key("graph-approval-denied")})).status,400);
   assert.deepEqual(await simulationCounts(),unsupportedBefore);
   assert.equal((await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
     candidate:{...serialRule,draftActions:[{...serialRule.draftActions[0],retryDelaySeconds:3601n}]},
     baseVersion:0n,precondition:key("serial-invalid-retry")
   })).status,400);
   for(const reminderAfterSeconds of [-1n,1801n]){
     const invalid=await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
       candidate:{...serialRule,draftActions:[{...serialRule.draftActions[0],reminderAfterSeconds}]},
       baseVersion:0n,precondition:key("serial-invalid-reminder-"+reminderAfterSeconds)
     });
     assert.equal(invalid.status,400);
   }
   for(const target of [{assigneeEmail:"absent-"+suffix+"@example.test"},{assigneeEmail:"native-a@example.test",ownerTeamId:"absent-team"}]){
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
       baseVersion:0n,candidate:{...serialRule,draftActions:[{...serialRule.draftActions[0],...target}]}
     })).status,400);
   }
   const serialSaved=await fixtureRpcRace(dispatch,automation.saveAutomationDraft,admin,{candidate:serialRule,baseVersion:0n,precondition:key("serial-save")});
   assert.equal(serialSaved.status,200,JSON.stringify(serialSaved.errorBody));
   const serialPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId:serialRuleId,draftVersion:1n,precondition:key("serial-publish")});
   assert.equal(serialPublished.status,200,formatRpcFailure(serialPublished));
   assert.equal(serialPublished.body.rule?.draftActions.length,1);
   assert.equal(serialPublished.body.rule?.draftActions[0]?.priority,1);
   assert.equal(serialPublished.body.rule?.draftActions[0]?.retryDelaySeconds,7n);
   assert.equal(serialPublished.body.rule?.draftActions[0]?.reminderAfterSeconds,1200n);
   const serialBefore=await simulationCounts();
   const serialPlan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:serialRuleId,version:1n,interactionId:sourceId});
   assert.equal(serialPlan.status,200,formatRpcFailure(serialPlan));
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.key),["primary","follow-up"]);
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.capabilityVersion),[2,2]);
   assert.ok(serialPlan.body.hypotheticalEffects.every(node=>node.capabilityMethod==="crm.activities.v2.TaskService/CreateTask"));
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.priority),[4,1]);
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.dueAfterSeconds),[900n,1800n]);
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.reminderAfterSeconds),[300n,1200n]);
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.assigneeEmail),[serialRule.assigneeEmail,"native-a@example.test"]);
   assert.deepEqual(serialPlan.body.hypotheticalEffects.map(node=>node.retryDelaySeconds),[5n,7n]);
   assert.deepEqual(await simulationCounts(),serialBefore);
   const serialRequest={ruleId:serialRuleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("serial-execute")};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,serialRequest)).status,403);
   // Fail the second effect before the owner's receipt; its Task must roll back.
   await sql("CREATE TRIGGER fixture_fail_serial_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=2) BEGIN SELECT RAISE(ABORT,'fixture second receipt rollback'); END");
   try{
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,serialRequest)).status>=400);
   }finally{await sql("DROP TRIGGER fixture_fail_serial_receipt");}
   const beforeSecond=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:serialRuleId,interactionId:sourceId})).body.run;
   assert.ok(beforeSecond);
   assert.equal(beforeSecond.status,1);
   assert.equal(beforeSecond.attemptCount,1n);
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.attemptCount),[1n,1n]);
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.dependsOnTaskIds),serialPlan.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
   const edges=await sql("SELECT d.action_number,d.predecessor_number,d.predecessor_key FROM crm_activity_automation_action_dependencies d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY d.action_number,d.predecessor_number","tenant-a",serialRuleId);
   const primaryTask=serialPlan.body.hypotheticalEffects[0]?.taskId;
   assert.ok(primaryTask);
   assert.deepEqual(edges.map(edge=>[edge.action_number,edge.predecessor_number,edge.predecessor_key]),[[2,1,primaryTask]]);
   assert.deepEqual(await sql("SELECT d.action_number FROM crm_activity_automation_action_dependencies d WHERE d.tenant=? AND d.predecessor_key=?","tenant-b",primaryTask),[]);
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.phase),[5,1]);
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.admissions.map(a=>a.runAttempt)),[[1n],[1n]]);
   assert.equal(beforeSecond.actionEvidence[0]?.admissions[0]?.failureKind,"");
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.admissions.map(a=>a.outcome)),[
     [AutomationActionAdmissionOutcome.CONFIRMED],[AutomationActionAdmissionOutcome.FAILED]
   ]);
   const secondFailure=beforeSecond.actionEvidence[1]?.admissions[0];
   assert.ok(secondFailure?.failureKind);assert.ok(secondFailure.errorCode);
   assert.ok(secondFailure.failedAtUnixMillis>0n);
   assert.equal(secondFailure.retryNotBeforeUnixMillis-secondFailure.failedAtUnixMillis,7000n);
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>node.retryDelaySeconds),[5n,7n]);
   assert.ok(beforeSecond.actionEvidence[0]?.confirmedRequestId);
   assert.equal(beforeSecond.actionEvidence[1]?.receiptObserved,false);
   assert.equal(beforeSecond.actionEvidence[1]?.confirmedInputDigest,"");
   assert.equal(beforeSecond.actionEvidence[1]?.confirmedAtUnixMillis,0n);
   assert.ok(secondFailure.admittedAtUnixMillis>0n);
   assert.ok(secondFailure.failedAtUnixMillis>=secondFailure.admittedAtUnixMillis);
   const [failureClock]=await sql("SELECT d.admitted_at_unix_millis,f.failed_at_unix_millis,f.retry_not_before_unix_millis FROM crm_activity_automation_action_failures f JOIN crm_activity_automation_action_admissions d ON d.tenant=f.tenant AND d.run_seq=f.run_seq AND d.action_number=f.action_number AND d.run_attempt=f.run_attempt JOIN crm_activity_automation_runs a ON a.tenant=f.tenant AND a.seq=f.run_seq WHERE f.tenant=? AND a.rule_id=? AND f.action_number=2","tenant-a",serialRuleId);
   assert.ok(failureClock);
   assert.deepEqual([secondFailure.admittedAtUnixMillis,secondFailure.failedAtUnixMillis,secondFailure.retryNotBeforeUnixMillis],
     [BigInt(Number(failureClock.admitted_at_unix_millis)),BigInt(Number(failureClock.failed_at_unix_millis)),BigInt(Number(failureClock.retry_not_before_unix_millis))]);
   assert.match(beforeSecond.actionEvidence[0]!.confirmedInputDigest,/^[a-f0-9]{64}$/);
   const secondTask=serialPlan.body.hypotheticalEffects[1]?.taskId;
   assert.ok(secondTask);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",secondTask),[]);
   const firstReceipt=beforeSecond.actionEvidence[0]?.confirmedRequestId;
   assert.deepEqual(beforeSecond.actionEvidence.map(node=>[node.taskSubject,node.taskPriority,node.dueAfterSeconds]),serialPlan.body.hypotheticalEffects.map(node=>[node.subject,node.priority,node.dueAfterSeconds]));
   // Publish a new enabled revision before the second Task exists.
   // The original run must retain its admitted plan and authority.
   const serialRevision=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...serialRule,draftActions:[{...serialRule.draftActions[0],dueAfterSeconds:2400n,retryDelaySeconds:11n,reminderAfterSeconds:0n,assigneeEmail:""}],
     precondition:{...key("serial-deadline-v2"),expectedVersion:1n}
   });
   assert.equal(serialRevision.status,200,formatRpcFailure(serialRevision));
   assert.equal(serialRevision.body.rule?.version,2n);
   const serialPlanV2=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:serialRuleId,version:2n,interactionId:sourceId});
   assert.equal(serialPlanV2.status,200,formatRpcFailure(serialPlanV2));
   assert.deepEqual(serialPlanV2.body.hypotheticalEffects.map(node=>node.dueAfterSeconds),[900n,2400n]);
   assert.deepEqual(serialPlanV2.body.hypotheticalEffects.map(node=>node.reminderAfterSeconds),[300n,0n]);
   assert.deepEqual(serialPlanV2.body.hypotheticalEffects.map(node=>node.assigneeEmail),[serialRule.assigneeEmail,serialRule.assigneeEmail]);
   assert.equal(serialRevision.body.rule?.draftActions[0]?.reminderAfterSeconds,0n);
   assert.deepEqual(serialPlanV2.body.hypotheticalEffects.map(node=>node.retryDelaySeconds),[5n,11n]);
   const serialPlanV1=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:serialRuleId,version:1n,interactionId:sourceId});
   assert.equal(serialPlanV1.status,200,formatRpcFailure(serialPlanV1));
   assert.deepEqual(serialPlanV1.body.hypotheticalEffects,serialPlan.body.hypotheticalEffects);
   const pinnedReadBefore=await simulationCounts();
   const pinnedRead=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:serialRuleId,interactionId:sourceId})).body.run;
   assert.ok(pinnedRead);
   assert.deepEqual(pinnedRead.actionEvidence.map(node=>[node.taskId,node.dueAfterSeconds,node.dependsOnTaskIds]),serialPlanV1.body.hypotheticalEffects.map(node=>[node.taskId,node.dueAfterSeconds,node.dependsOnTaskIds]));
   assert.deepEqual(pinnedRead.actionEvidence.map(node=>node.retryDelaySeconds),[5n,7n]);
   assert.deepEqual(pinnedRead.actionEvidence.map(node=>node.reminderAfterSeconds),[300n,1200n]);
   assert.deepEqual(await simulationCounts(),pinnedReadBefore);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",secondTask),[]);
   // Respect the original action deadline, including after rule publication.
   await awaitGraphRetry(serialRuleId);
   const retryReady=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:serialRuleId,interactionId:sourceId})).body.run;
   assert.ok(retryReady);
   assert.equal(retryReady.actionEvidence[1]?.retryNotBeforeUnixMillis,secondFailure.retryNotBeforeUnixMillis);
   assert.equal(retryReady.disposition,AutomationRunDisposition.RETRY_READY);
   // Lose the second confirmation after the original Task owner commits.
   // The first confirmation and both receipts must survive worker reload.
   await sql("CREATE TRIGGER fixture_fail_serial_confirmation BEFORE INSERT ON crm_activity_automation_action_confirmations WHEN NEW.action_number=2 BEGIN SELECT RAISE(ABORT,'fixture second confirmation unavailable'); END");
   try{
     const unconfirmed=await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,serialRequest);
     assert.equal(unconfirmed.body.code,"unavailable",JSON.stringify(unconfirmed.body));
   }finally{await sql("DROP TRIGGER fixture_fail_serial_confirmation");}
   const partial=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:serialRuleId,interactionId:sourceId});
   assert.equal(partial.body.run?.status,1);
   assert.equal(partial.body.run?.actionEvidence.length,2);
   assert.equal(partial.body.run?.attemptCount,2n);
   assert.deepEqual(partial.body.run?.actionEvidence.map(node=>node.attemptCount),[1n,2n]);
   assert.deepEqual(partial.body.run?.actionEvidence.map(node=>node.phase),[5,4]);
   assert.deepEqual(partial.body.run?.actionEvidence.map(node=>node.admissions.map(a=>a.runAttempt)),[[1n],[1n,2n]]);
   assert.equal(partial.body.run?.actionEvidence[0]?.confirmedRequestId,firstReceipt);
   assert.equal(partial.body.run?.actionEvidence[1]?.receiptObserved,true);
   assert.equal(partial.body.run?.actionEvidence[1]?.confirmedRequestId,"");
   assert.deepEqual(partial.body.run?.actionEvidence.map(node=>node.admissions.map(a=>a.outcome)),[
     [AutomationActionAdmissionOutcome.CONFIRMED],[AutomationActionAdmissionOutcome.FAILED,AutomationActionAdmissionOutcome.RECEIPT_OBSERVED]
   ]);
   const reconciliationQueue={ruleId:serialRuleId,needsReconciliation:true,includeSummary:true,page:{pageSize:1}};
   const beforeQueueRead=await simulationCounts();
   const needsReconciliation=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,reconciliationQueue);
   assert.equal(needsReconciliation.status,200,formatRpcFailure(needsReconciliation));
   assert.equal(needsReconciliation.body.summary?.total,1n);
   assert.equal(needsReconciliation.body.runs[0]?.sourceEventId,partial.body.run?.sourceEventId);
   assert.equal(needsReconciliation.body.runs[0]?.disposition,5);
   const hiddenReconciliation=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,reconciliationQueue);
   assert.deepEqual(hiddenReconciliation.body.runs,[]);assert.equal(hiddenReconciliation.body.summary?.total,0n);
   assert.deepEqual(await simulationCounts(),beforeQueueRead);
   const serialRecords=()=>sql("SELECT i.action_number,i.effect_key,r.original_request_id,t.state FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.effect_key WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",serialRuleId);
   const serialActual=await serialRecords();
   assert.equal(serialActual.length,2);
   assert.deepEqual(serialActual.map(row=>row.effect_key),serialPlan.body.hypotheticalEffects.map(node=>node.taskId));
   assert.deepEqual(serialActual.map(row=>JSON.parse(String(row.state)).subject),serialPlan.body.hypotheticalEffects.map(node=>node.subject));
   assert.deepEqual(serialActual.map(row=>JSON.parse(String(row.state)).priority),["urgent","low"]);
   assert.deepEqual(serialActual.map(row=>JSON.parse(String(row.state)).owner.actor_id),[serialRule.assigneeEmail,"native-a@example.test"]);
   const serialDeadlines=await sql("SELECT CASE WHEN i.action_number=1 THEN a.task_due_anchor_millis ELSE (SELECT d.admitted_at_unix_millis FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number ORDER BY d.run_attempt LIMIT 1) END AS task_due_anchor_millis,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) due,CAST(json_extract(t.state,'$.reminder_at_unix_nanos') AS TEXT) reminder FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.effect_key WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",serialRuleId);
   assert.equal(serialDeadlines.length,2);
   assert.ok(Number(serialDeadlines[0]?.task_due_anchor_millis)>0);
   assert.deepEqual(serialDeadlines.map(row=>BigInt(String(row.due))-BigInt(String(row.task_due_anchor_millis))*1_000_000n),[900_000_000_000n,1_800_000_000_000n]);
   assert.deepEqual(serialDeadlines.map(row=>BigInt(String(row.reminder))-BigInt(String(row.task_due_anchor_millis))*1_000_000n),[300_000_000_000n,1_200_000_000_000n]);
   const serialIntents=await sql("SELECT i.intent_json FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",serialRuleId);
   assert.deepEqual(serialIntents.map(row=>JSON.parse(String(row.intent_json)).priority),["urgent","low"]);
   await reloadAutomationWorker();
   const serialRun=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,serialRequest);
   assert.equal(serialRun.status,200,formatRpcFailure(serialRun));
   assert.equal(serialRun.body.run?.status,2);
   const reconciledQueue=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,reconciliationQueue);
   assert.deepEqual(reconciledQueue.body.runs,[]);assert.equal(reconciledQueue.body.summary?.total,0n);
   console.log(JSON.stringify({event:"crm.native-w10-recovery-queue",result:"PASS",stopped_filter:true,receipt_reconciliation_filter:true,cancel_removes:true,reconciled_removes:true,tenant_isolation:true,read_only:true}));
   assert.equal(serialRun.body.run?.ruleVersion,1n);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.reminderAfterSeconds),[300n,1200n]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.assigneeEmail),[serialRule.assigneeEmail,"native-a@example.test"]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>[node.capabilityMethod,node.capabilityVersion]),serialPlan.body.hypotheticalEffects.map(node=>[node.capabilityMethod,node.capabilityVersion]));
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.retryDelaySeconds),[5n,7n]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.dependsOnTaskIds),serialPlan.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>[node.taskSubject,node.taskPriority,node.dueAfterSeconds]),serialPlan.body.hypotheticalEffects.map(node=>[node.subject,node.priority,node.dueAfterSeconds]));
   assert.equal(serialRun.body.run?.attemptCount,partial.body.run?.attemptCount);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.confirmedRequestId),serialActual.map(row=>row.original_request_id));
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.attemptCount),[1n,2n]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.phase),[5,5]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.admissions.map(a=>a.outcome)),[
     [AutomationActionAdmissionOutcome.CONFIRMED],[AutomationActionAdmissionOutcome.FAILED,AutomationActionAdmissionOutcome.CONFIRMED]
   ]);
   assert.deepEqual(serialRun.body.run?.actionEvidence.map(node=>node.admissions.map(({outcome,...journal})=>journal)),
     partial.body.run?.actionEvidence.map(node=>node.admissions.map(({outcome,...journal})=>journal)));
   const admissionRows=await sql("SELECT d.action_number,d.run_attempt,d.request_id FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY d.action_number,d.run_attempt","tenant-a",serialRuleId);
   assert.deepEqual(serialRun.body.run?.actionEvidence.flatMap(node=>node.admissions.map(a=>[node.actionNumber,a.runAttempt,a.requestId])),admissionRows.map(row=>[row.action_number,BigInt(Number(row.run_attempt)),row.request_id]));
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:serialRuleId,interactionId:sourceId})).body.run?.actionEvidence,serialRun.body.run?.actionEvidence);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{ruleId:serialRuleId,interactionId:sourceId})).status,404);
   const physicalAttempts=()=>sql("SELECT d.action_number,COUNT(*) AS effect_attempt_count,MAX(d.run_attempt) AS last_started_run_attempt FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? GROUP BY d.action_number ORDER BY d.action_number","tenant-a",serialRuleId);
   const attempts=await physicalAttempts();
   assert.deepEqual(attempts.map(row=>[row.effect_attempt_count,row.last_started_run_attempt]),[[1,1],[2,2]]);
   await assert.rejects(()=>sql("INSERT INTO crm_activity_automation_action_admissions(tenant,run_seq,action_number,run_attempt,request_id,actor) SELECT tenant,seq,2,attempt_count+1,'forged',requested_by FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",serialRuleId),/AUTOMATION_ACTION_ADMISSION_FENCE/);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_admissions SET request_id='forged' WHERE tenant=? AND run_seq IN(SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?)","tenant-a","tenant-a",serialRuleId),/AUTOMATION_ACTION_ADMISSION_IMMUTABLE/);
   await assert.rejects(()=>sql("DELETE FROM crm_activity_automation_action_admissions WHERE tenant=? AND run_seq IN(SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?)","tenant-a","tenant-a",serialRuleId),/AUTOMATION_ACTION_ADMISSION_RETAINED/);
   assert.deepEqual(await physicalAttempts(),attempts);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,serialRequest)).body.receipt?.replayed,true);
   assert.deepEqual(await serialRecords(),serialActual);
   assert.deepEqual(await physicalAttempts(),attempts);
   console.log(JSON.stringify({event:"crm.native-w10-executable-serial",result:"PASS",effects:2,preview_parity:true,partial_confirmation_recovery:true,second_receipt_rollback:true,replay:true,typed_admission_history:true}));

   // A node may exhaust its own budget before the shared run cap.
   await (async function verifyNodeCap(){
     const ruleId="w10-node-cap-"+suffix;
     const candidate={...serialRule,ruleId,draftActions:[{...serialRule.draftActions[0],retryAttemptLimit:1n,retryDelaySeconds:1n}]};
     const invalid=await fixtureRpcError(dispatch,automation.saveAutomationDraft,admin,{
       candidate:{...candidate,draftActions:[{...candidate.draftActions[0],retryAttemptLimit:6n}]},baseVersion:0n,precondition:key("node-cap-invalid")
     });
     assert.equal(invalid.status,400);
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("node-cap-save")});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("node-cap-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     assert.deepEqual(plan.body.hypotheticalEffects.map(node=>node.attemptLimit),[5n,1n]);
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("node-cap-run")};
     await sql("CREATE TRIGGER fixture_fail_node_cap BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=2 AND a.rule_id LIKE 'w10-node-cap-%') BEGIN SELECT RAISE(ABORT,'fixture node cap'); END");
     try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);}
     finally{await sql("DROP TRIGGER fixture_fail_node_cap");}
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const stopped=(await read()).body.run;
     assert.ok(stopped);
     assert.equal(stopped.attemptCount,1n);
     assert.equal(stopped.attemptLimit,6n);
     assert.deepEqual(stopped.actionEvidence.map(node=>[node.attemptCount,node.attemptLimit,node.phase]),[[1n,5n,5],[1n,1n,6]]);
     assert.ok(stopped.actionEvidence[0]?.confirmedRequestId);
     assert.equal(stopped.actionEvidence[1]?.receiptObserved,false);
     const queue=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,stoppedFailuresOnly:true,includeSummary:true,page:{pageSize:1}});
     assert.equal(queue.status,200,formatRpcFailure(queue));
     assert.equal(queue.body.summary?.total,1n);
     assert.equal(queue.body.runs[0]?.sourceEventId,stopped.sourceEventId);
     await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=?","tenant-a",ruleId);
     await reloadAutomationWorker();
     const rejected=await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request);
     assert.ok(rejected.status>=400);
     const retained=(await read()).body.run;
     assert.equal(retained?.attemptCount,1n);
     assert.deepEqual(retained?.actionEvidence,stopped.actionEvidence);
     assert.deepEqual(stopped.actionEvidence.map(node=>node.canRecover),[false,true]);
     const recovery={ruleId,sourceType:AutomationTrigger.INTERACTION_CREATED,sourceId,expectedRuleVersion:1n,
       expectedTaskId:stopped.actionEvidence[1]!.taskId,reason:"Owner storage restored",precondition:key("node-cap-recovery")};
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,viewer,recovery)).status,403);
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,tenantB,recovery)).status,404);
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,admin,{...recovery,reason:""})).status,400);
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,admin,{...recovery,expectedTaskId:stopped.taskId})).status,400);
     // A failed audit must roll back the authorization and its receipt.
     await sql("CREATE TRIGGER fixture_fail_operator_recovery BEFORE INSERT ON crm_audit WHEN NEW.action='activities.automation.action.recovery' BEGIN SELECT RAISE(ABORT,'fixture operator audit failure'); END");
     try{
       assert.ok((await fixtureRpcError(dispatch,automation.recoverAutomationAction,admin,recovery)).status>=400);
       assert.equal((await read()).body.run?.actionEvidence[1]?.recovery,undefined);
       assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId,receiptIdempotencyKey:recovery.precondition.idempotencyKey})).body.confirmedMutation,undefined);
     }finally{await sql("DROP TRIGGER fixture_fail_operator_recovery");}
     const granted=await fixtureRpc(dispatch,automation.recoverAutomationAction,admin,recovery);
     assert.equal(granted.status,200,formatRpcFailure(granted));
     const authorized=granted.body.run;assert.ok(authorized);
     assert.equal(authorized.attemptCount,1n);
     assert.equal(authorized.attemptLimit,7n);
     assert.deepEqual(authorized.actionEvidence.map(node=>node.attemptLimit),[5n,2n]);
     assert.deepEqual(authorized.actionEvidence.map(node=>node.attemptCount),[1n,1n]);
     assert.deepEqual(authorized.actionEvidence[0],stopped.actionEvidence[0]);
     assert.deepEqual(authorized.actionEvidence[1]?.admissions,stopped.actionEvidence[1]?.admissions);
     assert.equal(authorized.actionEvidence[1]?.recovery?.reason,recovery.reason);
     assert.equal(authorized.actionEvidence[1]?.recovery?.originalRequestId,granted.body.receipt?.originalRequestId);
     assert.equal(authorized.actionEvidence[1]?.canRecover,false);
     assert.equal((await fixtureRpc(dispatch,automation.recoverAutomationAction,admin,recovery)).body.receipt?.replayed,true);
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,admin,{...recovery,reason:"Different reason"})).status,409);
     assert.equal((await fixtureRpcError(dispatch,automation.recoverAutomationAction,admin,{...recovery,precondition:key("node-cap-recovery-duplicate")})).status,400);
     const proof=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId,receiptIdempotencyKey:recovery.precondition.idempotencyKey});
     assert.equal(proof.body.confirmedMutation?.originalRequestId,granted.body.receipt?.originalRequestId);
     await awaitGraphRetry(ruleId);
     await reloadAutomationWorker();
     const done=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(done.status,200,formatRpcFailure(done));assert.equal(done.body.run?.status,2);
     assert.deepEqual(done.body.run?.actionEvidence.map(node=>node.attemptCount),[1n,2n]);
     assert.equal(done.body.run?.actionEvidence[0]?.confirmedRequestId,stopped.actionEvidence[0]?.confirmedRequestId);
     assert.deepEqual(done.body.run?.actionEvidence[1]?.admissions[0],stopped.actionEvidence[1]?.admissions[0]);
     assert.deepEqual(done.body.run?.actionEvidence[1]?.recovery,authorized.actionEvidence[1]?.recovery);
     assert.equal(done.body.run?.stepHistory.filter(step=>step.kind===19&&step.actionNumber===2).length,1);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activities.automation.action.recovery' AND subject_id=?","tenant-a",recovery.expectedTaskId))[0]?.n,1);
     await assertAdministrativeDecision(granted.body.receipt?.originalRequestId,"activities.automation.action.recovery",recovery.expectedTaskId);
     console.log(JSON.stringify({event:"crm.native-w10-node-cap",result:"PASS",pinned_node_cap:true,global_cap_retained:true,stopped_queue:true,no_duplicate_effect:true,reload:true}));
     console.log(JSON.stringify({event:"crm.native-w10-operator-recovery",result:"PASS",exact_action:true,one_grant:true,audit_rollback:true,readback:true,replay:true,confirmed_sibling_retained:true,original_failure_retained:true}));
   })();

   // Import the entire immutable action graph, even after its source changed.
   await (async function verifyReusableGraph(){
     const ruleId="w10-reused-graph-"+suffix;
     const candidate={...serialRule,ruleId,actionSourceRuleId:serialRuleId,actionSourceVersion:1n};
     const continuation={key:"after-template",subject:"Review reused graph",dependsOn:["primary","follow-up"],dueAfterSeconds:600n};
     const extended={...candidate,ruleId:ruleId+"-extended",draftActions:[...candidate.draftActions,continuation]};
     const before=await simulationCounts();
     for(const dependencies of [["primary"],["follow-up"],[]]){
       const invalid={...extended,draftActions:[...candidate.draftActions,{...continuation,dependsOn:dependencies}]};
       assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
       assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...invalid,precondition:key("invalid-template-continuation")})).status,400);
     }
     for(const invalid of [{...candidate,draftActions:[]},
       {...candidate,draftActions:[{...candidate.draftActions[0],subject:"tampered"}]},
       {...candidate,retryAttemptLimit:1n},{...candidate,retryDelaySeconds:17n},
       {...candidate,actionSourceVersion:2n}]){
       assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
       assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...invalid,precondition:key("invalid-graph-template")})).status,400);
     }
     assert.deepEqual(await simulationCounts(),before);
     const saved=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...candidate,precondition:key("reused-graph")});
     assert.equal(saved.status,200,formatRpcFailure(saved));
     assert.equal(saved.body.rule?.actionSourceVersion,1n);
     assert.deepEqual(saved.body.rule?.draftActions,serialPublished.body.rule?.draftActions);
     assert.equal(saved.body.rule?.retryAttemptLimit,serialPublished.body.rule?.retryAttemptLimit);
     assert.equal(saved.body.rule?.retryDelaySeconds,serialPublished.body.rule?.retryDelaySeconds);
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     const templateEffects=(effects:typeof serialPlan.body.hypotheticalEffects)=>effects.map(node=>[node.key,node.subject,node.assigneeEmail,node.dueAfterSeconds,node.reminderAfterSeconds,node.attemptLimit,node.retryDelaySeconds]);
     assert.deepEqual(templateEffects(plan.body.hypotheticalEffects),templateEffects(serialPlan.body.hypotheticalEffects));
     const ran=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,{ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("reused-graph-run")});
     assert.equal(ran.status,200,formatRpcFailure(ran));
     assert.equal(ran.body.run?.status,2);
     assert.deepEqual(ran.body.run?.actionEvidence.map(node=>node.taskId),plan.body.hypotheticalEffects.map(node=>node.taskId));
     assert.deepEqual(ran.body.run?.actionEvidence.map(node=>[node.attemptLimit,node.retryDelaySeconds]),plan.body.hypotheticalEffects.map(node=>[node.attemptLimit,node.retryDelaySeconds]));
     for(const effect of ran.body.run?.actionEvidence??[]){
       assert.ok(effect.confirmedRequestId);
       const [receipt]=await sql("SELECT r.original_request_id,r.digest,c.confirmed_at_unix_millis FROM crm_activity_automation_action_intents i JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key JOIN crm_activity_automation_action_confirmations c ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number WHERE i.tenant=? AND i.effect_key=?","tenant-a",effect.taskId);
       assert.equal(receipt?.original_request_id,effect.confirmedRequestId);
       assert.equal(receipt?.digest,effect.confirmedInputDigest);
       assert.match(effect.confirmedInputDigest,/^[a-f0-9]{64}$/);
       assert.equal(BigInt(String(receipt?.confirmed_at_unix_millis)),effect.confirmedAtUnixMillis);
       assert.ok(effect.confirmedAtUnixMillis>0n);
       const [admission]=await sql("SELECT d.admitted_at_unix_millis FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number WHERE i.tenant=? AND i.effect_key=? AND d.request_id=?","tenant-a",effect.taskId,effect.confirmedRequestId);
       const confirmed=effect.admissions.find(item=>item.requestId===effect.confirmedRequestId);
       assert.ok(confirmed);
       assert.equal(confirmed.admittedAtUnixMillis,BigInt(String(admission?.admitted_at_unix_millis)));
       assert.ok(effect.confirmedAtUnixMillis>=confirmed.admittedAtUnixMillis);
     }
     await reloadAutomationWorker();
     const restored=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     assert.equal(restored.status,200,formatRpcFailure(restored));
     assert.deepEqual(restored.body.run?.actionEvidence,ran.body.run?.actionEvidence);
     const composed=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...extended,precondition:key("reused-graph-extended")});
     assert.equal(composed.status,200,formatRpcFailure(composed));
     assert.equal(composed.body.rule?.actionSourceVersion,1n);
     assert.deepEqual(composed.body.rule?.draftActions.slice(0,-1),saved.body.rule?.draftActions);
     const composedPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:extended.ruleId,version:1n,interactionId:sourceId});
     assert.equal(composedPreview.status,200,formatRpcFailure(composedPreview));
     const effects=composedPreview.body.hypotheticalEffects;
     assert.equal(effects.length,plan.body.hypotheticalEffects.length+1);
     assert.deepEqual(templateEffects(effects.slice(0,-1)),templateEffects(plan.body.hypotheticalEffects));
     const next=effects.at(-1)!;
     assert.deepEqual([...next.dependsOnTaskIds].sort(),effects.slice(0,-1).map(node=>node.taskId).sort());
     const runInput={ruleId:extended.ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("reused-graph-extended-run")};
     const executed=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,runInput);
     assert.equal(executed.status,200,formatRpcFailure(executed));
     assert.equal(executed.body.run?.status,2);
     assert.deepEqual(executed.body.run?.actionEvidence.map(node=>node.taskId),effects.map(node=>node.taskId));
     assert.ok(executed.body.run?.actionEvidence.every(node=>node.confirmedRequestId));
     await reloadAutomationWorker();
     const repeated=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,runInput);
     assert.deepEqual(repeated.body.run?.actionEvidence,executed.body.run?.actionEvidence);
     assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",next.taskId),[{n:1}]);
     console.log(JSON.stringify({event:"crm.native-w10-reusable-graph",result:"PASS",exact_source_revision:true,full_graph:true,tampering_denied:true,original_receipts:true,pinned_subflow_continuation:true,missing_dependency_denied:true,one_continuation:true}));
   })();

   // Real owner mutation, distinct effect key and primary Task resource.
   await (async function verifyManualTaskUpdate(){
     const ruleId="w10-task-update-"+suffix;
     const update={key:"patch",kind:2,dependsOn:["primary"],subject:"",descriptionPatch:"",clearDue:true};
     const candidate={...serialRule,ruleId,draftActions:[update,{key:"next",kind:2,dependsOn:["patch"],subject:"Final task "+suffix,priority:TaskPriority.URGENT},
       {key:"secondary",dependsOn:["primary"],subject:"Secondary task "+suffix},
       {key:"secondary-patch",kind:2,targetActionKey:"secondary",dependsOn:["secondary"],subject:"Secondary updated "+suffix}]};
     for(const invalid of [
       {...candidate,draftActions:[{...update,dependsOn:[]}]},
       {...candidate,draftActions:[{key:"noop",kind:2,dependsOn:["primary"],subject:""}]},
       {...candidate,draftActions:[{...update,dueAfterSeconds:600n}]},
       {...candidate,draftActions:[update,{...serialRule.draftActions[0],dependsOn:["patch"],waitForCompletion:true}]},
       {...candidate,draftActions:[update,{key:"parallel-patch",kind:2,dependsOn:["primary"],subject:"Unordered"}]},
       {...candidate,draftActions:[{...update,targetActionKey:"missing"}]},
       {...candidate,draftActions:[update,{key:"bad-target",kind:2,targetActionKey:"patch",dependsOn:["patch"],subject:"Wrong resource"}]},
       {...candidate,draftActions:[{key:"branch",dependsOn:["primary"],subject:"Branch"},{...update,targetActionKey:"branch"}]}
     ]){
       assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
     }
     const saved=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...candidate,precondition:key("task-update-rule")});
     assert.equal(saved.status,200,formatRpcFailure(saved));
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     assert.deepEqual(plan.body.hypotheticalEffects.map(node=>node.kind),[1,2,2,1,2]);
     const [primary,mutation,next,secondary,secondaryPatch]=plan.body.hypotheticalEffects;
     assert.ok(secondary&&secondaryPatch);
     assert.equal(secondaryPatch.resourceId,secondary.taskId);
     assert.equal(secondaryPatch.expectedResourceVersion,1n);
     assert.ok(primary&&mutation&&next);
     assert.equal(next.expectedResourceVersion,2n);
     assert.equal(next.resourceId,primary.taskId);
     assert.deepEqual(next.dependsOnTaskIds,[mutation.taskId]);
     assert.equal(mutation.resourceId,primary.taskId);
     assert.notEqual(mutation.taskId,mutation.resourceId);
     assert.equal(mutation.expectedResourceVersion,1n);
     assert.equal(mutation.capabilityMethod,"crm.activities.v2.TaskService/UpdateTask");
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("task-update-run")};
     assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,request)).status,403);
     const ran=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(ran.status,200,formatRpcFailure(ran));
     assert.equal(ran.body.run?.status,2);
     const effect=ran.body.run?.actionEvidence[1];assert.ok(effect);
     assert.equal(effect.kind,2);assert.equal(effect.resourceId,primary.taskId);
     const [record]=await sql("SELECT version,state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",primary.taskId);
     assert.equal(Number(record?.version),3);
     assert.equal(JSON.parse(String(record?.state)).subject,"Final task "+suffix);
     assert.equal(JSON.parse(String(record?.state)).priority,"urgent");
     assert.equal(ran.body.run?.actionEvidence[2]?.expectedResourceVersion,2n);
     assert.equal(JSON.parse(String(record?.state)).description??null,null);
     assert.equal(JSON.parse(String(record?.state)).due_at_unix_nanos??null,null);
     assert.equal(effect.descriptionPatch,"");
     assert.equal(effect.clearDue,true);
     assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",mutation.taskId),[]);
     const [receipt]=await sql("SELECT original_request_id,digest,state FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",mutation.taskId);
     assert.equal(receipt?.original_request_id,effect.confirmedRequestId);
     assert.equal(receipt?.digest,effect.confirmedInputDigest);
     assert.equal(JSON.parse(String(receipt?.state)).task_id,primary.taskId);
     assert.equal(JSON.parse(String(receipt?.state)).version,2);
     assert.equal(JSON.parse(String(receipt?.state)).subject,primary.subject);
     const [nextReceipt]=await sql("SELECT state,original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",next.taskId);
     assert.equal(JSON.parse(String(nextReceipt?.state)).version,3);
     assert.equal(nextReceipt?.original_request_id,ran.body.run?.actionEvidence[2]?.confirmedRequestId);
     const [secondaryRecord]=await sql("SELECT version,state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",secondary.taskId);
     assert.equal(Number(secondaryRecord?.version),2);
     assert.equal(JSON.parse(String(secondaryRecord?.state)).subject,"Secondary updated "+suffix);
     const [secondaryReceipt]=await sql("SELECT state,original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",secondaryPatch.taskId);
     assert.equal(JSON.parse(String(secondaryReceipt?.state)).task_id,secondary.taskId);
     assert.equal(secondaryReceipt?.original_request_id,ran.body.run?.actionEvidence[4]?.confirmedRequestId);
     await reloadAutomationWorker();
     const replay=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(replay.status,200,formatRpcFailure(replay));
     assert.deepEqual(replay.body.run?.actionEvidence,ran.body.run?.actionEvidence);
     assert.deepEqual(await sql("SELECT version,state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",primary.taskId),[record]);
     assert.deepEqual(await sql("SELECT version,state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",secondary.taskId),[secondaryRecord]);
     console.log(JSON.stringify({event:"crm.native-w10-task-update",result:"PASS",original_owner:true,distinct_effect:true,version_cas:true,multiple_resources:true,original_receipt:true,replay:true}));
   })();

   // A confirmed creation receipt is not a human completion. Cron must
   // neither consume attempts while waiting nor create the successor early.
   await (async function verifyHumanCompletionWait(){
     const ruleId="w10-human-wait-"+suffix;
     const candidate={...serialRule,ruleId,draftActions:[
       {...serialRule.draftActions[0],waitForCompletion:true}
     ]};
     const invalid={...candidate,draftActions:[{...candidate.draftActions[0],dependsOn:[]}]};
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
     const saved=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("human-wait-save")});
     assert.equal(saved.status,200,formatRpcFailure(saved));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("human-wait-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     assert.deepEqual(plan.body.hypotheticalEffects.map(node=>node.waitForCompletion),[false,true]);
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("human-wait-run")};
     const started=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(started.status,200,formatRpcFailure(started));
     const waiting=started.body.run;assert.ok(waiting);
     assert.equal(waiting.disposition,19);
     assert.deepEqual(waiting.actionEvidence.map(node=>node.attemptCount),[1n,0n]);
     assert.deepEqual(waiting.actionEvidence[1]?.unfinishedPredecessorIds,[waiting.taskId]);
     assert.equal(waiting.actionEvidence[1]?.receiptObserved,false);
     await reloadAutomationWorker();await tick();
     assert.deepEqual((await read()).body.run?.actionEvidence,waiting.actionEvidence);
     const complete=await fixtureRpc(dispatch,tasks.completeTask,admin,{taskId:waiting.taskId,precondition:{...key("human-wait-complete"),expectedVersion:1n}});
     assert.equal(complete.status,200,formatRpcFailure(complete));assert.equal(complete.body.changed,true);
     await tick();
     const done=(await read()).body.run;assert.ok(done);
     assert.equal(done.status,2);
     assert.deepEqual(done.actionEvidence.map(node=>node.attemptCount),[1n,1n]);
     assert.deepEqual(done.actionEvidence[1]?.unfinishedPredecessorIds,[]);
     assert.equal(done.actionEvidence[0]?.confirmedRequestId,waiting.actionEvidence[0]?.confirmedRequestId);
     assert.ok(done.actionEvidence[1]?.confirmedRequestId);
     const [deadline]=await sql("SELECT (SELECT d.admitted_at_unix_millis FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number ORDER BY d.run_attempt LIMIT 1) AS anchor,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) AS due,CAST(json_extract(t.state,'$.reminder_at_unix_nanos') AS TEXT) AS reminder,CAST(json_extract(p.state,'$.completed_at_unix_nanos') AS TEXT) AS completed FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.effect_key JOIN crm_activity_task_records p ON p.tenant=a.tenant AND p.id=a.task_id WHERE i.tenant=? AND a.rule_id=? AND i.action_number=2","tenant-a",ruleId);
     assert.ok(deadline);
     const anchor=BigInt(String(deadline.anchor));
     assert.ok(anchor>=BigInt(String(deadline.completed))/1_000_000n);
     assert.equal(BigInt(String(deadline.due)),anchor*1_000_000n+1_800_000_000_000n);
     assert.equal(BigInt(String(deadline.reminder)),anchor*1_000_000n+1_200_000_000_000n);
     await tick();assert.deepEqual((await read()).body.run?.actionEvidence,done.actionEvidence);
     console.log(JSON.stringify({event:"crm.native-w10-human-completion-wait",result:"PASS",original_task_completion:true,no_wait_attempts:true,cron:true,reload:true,original_receipts:true}));
   })();

   // ANY human completion still requires every predecessor creation receipt.
   await (async function verifyAnyCompletionJoin(){
     const ruleId="w10-any-completion-"+suffix;
     const branch={...serialRule.draftActions[0],key:"branch",dependsOn:["primary"]};
     const join={...branch,key:"join",dependsOn:["primary","branch"],subject:"Any completion join "+suffix,waitForCompletion:true,completionJoinAny:true};
     const candidate={...serialRule,ruleId,draftActions:[branch,join]};
     for(const invalid of [{...join,waitForCompletion:false},{...join,dependsOn:["primary"]}]){
       assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:{...candidate,draftActions:[branch,invalid]},baseVersion:0n})).status,400);
     }
     const saved=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("any-completion-save")});
     assert.equal(saved.status,200,formatRpcFailure(saved));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("any-completion-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     assert.deepEqual(plan.body.hypotheticalEffects.map(node=>node.completionJoinAny),[false,false,true]);
     const read=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId})).body.run;
     const started=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,{ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("any-completion-run")});
     assert.equal(started.status,200,formatRpcFailure(started));
     const waiting=started.body.run;assert.ok(waiting);
     assert.equal(waiting.disposition,19);
     assert.deepEqual(waiting.actionEvidence.map(node=>node.attemptCount),[1n,1n,0n]);
     assert.equal(waiting.actionEvidence[2]?.completionPending,true);
     assert.equal(waiting.actionEvidence[2]?.unfinishedPredecessorIds.length,2);
     await reloadAutomationWorker();await tick();
     assert.deepEqual((await read())?.actionEvidence,waiting.actionEvidence);
     const complete=await fixtureRpc(dispatch,tasks.completeTask,admin,{taskId:waiting.actionEvidence[1]!.taskId,precondition:{...key("any-completion-branch"),expectedVersion:1n}});
     assert.equal(complete.status,200,formatRpcFailure(complete));
     await tick();
     const done=await read();assert.ok(done);
     assert.equal(done.status,2);
     assert.deepEqual(done.actionEvidence.map(node=>node.attemptCount),[1n,1n,1n]);
     assert.equal(done.actionEvidence[2]?.completionPending,false);
     assert.deepEqual(done.actionEvidence[2]?.unfinishedPredecessorIds,[waiting.taskId]);
     assert.ok(done.actionEvidence[2]?.confirmedRequestId);
     assert.equal(done.actionEvidence[0]?.confirmedRequestId,waiting.actionEvidence[0]?.confirmedRequestId);
     const primary=await fixtureRpc(dispatch,tasks.completeTask,admin,{taskId:waiting.taskId,precondition:{...key("any-completion-primary"),expectedVersion:1n}});
     assert.equal(primary.status,200,formatRpcFailure(primary));
     await tick();
     const final=await read();assert.ok(final);
     assert.deepEqual(final.actionEvidence[2]?.unfinishedPredecessorIds,[]);
     assert.equal(final.actionEvidence[2]?.confirmedRequestId,done.actionEvidence[2]?.confirmedRequestId);
     assert.deepEqual(final.actionEvidence.map(node=>node.attemptCount),[1n,1n,1n]);
     console.log(JSON.stringify({event:"crm.native-w10-any-completion-join",result:"PASS",reverse_completion:true,remaining_task_retained:true,one_successor_receipt:true,reload:true}));
   })();

   // An individual timer is pinned to run creation, not the Task deadline
   // or retry. A future Cron timestamp cannot bypass the actual D1 clock.
   await (async function verifyIndividualActionTimer(){
     const ruleId="w10-action-timer-"+suffix;
     const candidate={...serialRule,ruleId,draftActions:[
       {...serialRule.draftActions[0],startAfterSeconds:12n}
     ]};
     for(const startAfterSeconds of [-1n,31536001n]){
       const invalid={...candidate,draftActions:[{...candidate.draftActions[0],startAfterSeconds}]};
       assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
     }
     const saved=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("timer-save")});
     assert.equal(saved.status,200,formatRpcFailure(saved));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("timer-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const plan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(plan.status,200,formatRpcFailure(plan));
     assert.deepEqual(plan.body.hypotheticalEffects.map(node=>node.startAfterSeconds),[0n,12n]);
     const read=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId})).body.run;
     const started=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,{ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("timer-run")});
     assert.equal(started.status,200,formatRpcFailure(started));
     const waiting=started.body.run;assert.ok(waiting);
     assert.equal(waiting.disposition,20);
     assert.deepEqual(waiting.actionEvidence.map(node=>node.attemptCount),[1n,0n]);
     const deadline=waiting.actionEvidence[1]!.startNotBeforeUnixMillis;
     assert.equal(deadline,waiting.createdAtUnixMillis+12000n);
     assert.equal(waiting.actionEvidence[1]?.phase,7);
     assert.equal(waiting.actionEvidence[1]?.retryNotBeforeUnixMillis,0n);
     await reloadAutomationWorker();
     const [clock]=await sql("SELECT unixepoch('now')*1000 now");
     if(BigInt(String(clock?.now))<deadline){
       assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Number(deadline)+60_000)})).outcome,"ok");
       const pending=await read();
       const [afterClock]=await sql("SELECT unixepoch('now')*1000 now");
       if(BigInt(String(afterClock?.now))<deadline){
         assert.equal(pending?.attemptCount,waiting.attemptCount);
         assert.equal(pending?.actionEvidence[1]?.attemptCount,0n);
       }
       assert.equal(pending?.actionEvidence[1]?.startNotBeforeUnixMillis,deadline);
     }
     // The existing admission fence uses D1 seconds. Wait only until that
     // actual wall-clock deadline, never mutate timestamps or fake a tick.
     const remaining=Math.ceil(Number(deadline)/1000)*1000-Date.now();
     if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
     await tick();
     const done=await read();assert.ok(done);
     assert.equal(done.status,2);
     assert.deepEqual(done.actionEvidence.map(node=>node.attemptCount),[1n,1n]);
     assert.equal(done.actionEvidence[0]?.confirmedRequestId,waiting.actionEvidence[0]?.confirmedRequestId);
     assert.equal(done.actionEvidence[1]?.startNotBeforeUnixMillis,deadline);
     const [admission]=await sql("SELECT d.admitted_at_unix_millis admitted FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND d.action_number=2","tenant-a",ruleId);
     assert.ok(BigInt(String(admission?.admitted))>=deadline);
     await tick();assert.deepEqual((await read())?.actionEvidence,done.actionEvidence);
     console.log(JSON.stringify({event:"crm.native-w10-action-timer",result:"PASS",pinned_start:true,no_wait_attempts:true,real_clock:true,reload:true,original_receipts:true}));
   })();

   // Cancellation after a confirmed predecessor stops only remaining work.
   await (async function verifyPartialGraphCancellation(){
     const ruleId="w10-cancel-human-wait-"+suffix;
     const candidate={...serialRule,ruleId,draftActions:[
       {...serialRule.draftActions[0],waitForCompletion:true}
     ]};
     const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...candidate,precondition:key("partial-cancel-rule")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("partial-cancel-run")};
     const started=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(started.status,200,formatRpcFailure(started));
     const waiting=started.body.run;assert.ok(waiting);
     assert.equal(waiting.disposition,19);assert.equal(waiting.canCancel,true);
     assert.ok(waiting.actionEvidence[0]?.confirmedRequestId);
     const successor=waiting.actionEvidence[1]?.taskId;assert.ok(successor);
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const retained=()=>sql("SELECT state FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",waiting.taskId);
     const before=await retained();assert.equal(before.length,1);
     const cancelInput={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("partial-cancel")};
     assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,viewer,cancelInput)).status,403);
     assert.equal((await fixtureRpcError(dispatch,automation.cancelAutomationRun,tenantB,cancelInput)).status,404);
     const stopped=await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,cancelInput);
     assert.equal(stopped.status,200,formatRpcFailure(stopped));
     assert.equal(stopped.body.run?.disposition,9);assert.equal(stopped.body.run?.canCancel,false);
     assert.equal(stopped.body.run?.actionEvidence[0]?.confirmedRequestId,waiting.actionEvidence[0]?.confirmedRequestId);
     assert.equal(stopped.body.run?.actionEvidence[1]?.phase,6);
     assert.deepEqual(await retained(),before);
     const replay=await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,cancelInput);
     assert.equal(replay.body.receipt?.replayed,true);
     assert.equal(replay.body.receipt?.originalRequestId,stopped.body.receipt?.originalRequestId);
     const complete=await fixtureRpc(dispatch,tasks.completeTask,admin,{taskId:waiting.taskId,precondition:{...key("partial-cancel-complete"),expectedVersion:1n}});
     assert.equal(complete.status,200,formatRpcFailure(complete));
     await reloadAutomationWorker();await tick();
     const final=(await read()).body.run;assert.ok(final);
     assert.equal(final.disposition,9);
     assert.deepEqual(final.actionEvidence.map(node=>node.attemptCount),[1n,0n]);
     assert.equal(final.actionEvidence[0]?.confirmedRequestId,waiting.actionEvidence[0]?.confirmedRequestId);
     assert.equal(final.actionEvidence[1]?.receiptObserved,false);
     assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",successor),[]);
     assert.deepEqual(await sql("SELECT key FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",successor),[]);
     await assertAdministrativeDecision(stopped.body.receipt?.originalRequestId,"activities.automation.run.cancel",waiting.taskId);
     console.log(JSON.stringify({event:"crm.native-w10-partial-graph-cancel",result:"PASS",confirmed_task_retained:true,remaining_effect_stopped:true,role_tenant:true,replay:true,cron_reload:true}));
   })();

   // More than five coordination rounds are legitimate when each effect
   // remains within its own pinned admission cap. A chain isolates each
   // failure so a later node cannot consume an earlier node's budget.
   await (async function verifyIndependentBudgets(){
     const ruleId="w10-independent-budget-"+suffix;
     const draftActions=Array.from({length:6},(_,index)=>({
       key:"step-"+(index+1),dependsOn:[index===0?"primary":"step-"+index],
       subject:"Independent budget "+index,priority:1 as const,retryAttemptLimit:2n
     }));
     const candidate={...serialRule,ruleId,retryAttemptLimit:2n,retryDelaySeconds:1n,draftActions};
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("independent-budget-save")});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("independent-budget-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("independent-budget-run")};
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     for(let failedNode=2;failedNode<=7;failedNode++){
       await sql("CREATE TRIGGER fixture_fail_independent_budget BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number="+failedNode+" AND a.rule_id LIKE 'w10-independent-budget-%') BEGIN SELECT RAISE(ABORT,'fixture node failure'); END");
       try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);}
       finally{await sql("DROP TRIGGER fixture_fail_independent_budget");}
       const run=(await read()).body.run;assert.ok(run);
       assert.equal(run.attemptCount,BigInt(failedNode-1));
       assert.equal(run.attemptLimit,14n);
       assert.deepEqual(run.actionEvidence.map(node=>node.attemptLimit),Array(7).fill(2n));
       assert.equal(run.actionEvidence.filter(node=>node.confirmedRequestId).length,failedNode-1);
       assert.equal(run.actionEvidence[failedNode-1]?.attemptCount,1n);
       await awaitGraphRetry(ruleId);
     }
     await reloadAutomationWorker();
     const done=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(done.status,200,formatRpcFailure(done));
     assert.equal(done.body.run?.status,2);
     assert.equal(done.body.run?.attemptCount,7n);
     assert.deepEqual(done.body.run?.actionEvidence.map(node=>node.attemptCount),[1n,2n,2n,2n,2n,2n,2n]);
     assert.equal(new Set(done.body.run?.actionEvidence.map(node=>node.taskId)).size,7);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key WHERE a.tenant=? AND a.rule_id=?","tenant-a",ruleId))[0]?.n,7);
     assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request)).body.receipt?.replayed,true);
     console.log(JSON.stringify({event:"crm.native-w10-independent-action-budgets",result:"PASS",rounds:7,effects:7,per_node_cap:2,original_receipts:true,reload:true}));
   })();

   // An exhausted earlier branch cannot consume another branch's remaining
   // admission or authorize a join whose original receipt is missing.
   await (async function verifyIndependentExhaustion(){
     const ruleId="w10-independent-exhaustion-"+suffix;
     const candidate={...serialRule,ruleId,retryAttemptLimit:2n,retryDelaySeconds:1n,draftActions:[
       {key:"a-stop",dependsOn:["primary"],subject:"Exhausted branch",priority:1 as const,retryAttemptLimit:1n},
       {key:"b-recover",dependsOn:["primary"],subject:"Recoverable branch",priority:1 as const,retryAttemptLimit:2n},
       {key:"c-child",dependsOn:["b-recover"],subject:"Independent continuation",priority:1 as const},
       {key:"d-join",dependsOn:["a-stop","c-child"],subject:"Blocked join",priority:1 as const}
     ]};
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("independent-exhaustion-save")});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("independent-exhaustion-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("independent-exhaustion-run")};
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const stopped=()=>fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,stoppedFailuresOnly:true,includeSummary:true,page:{pageSize:1}});
     await sql("CREATE TRIGGER fixture_fail_independent_exhaustion BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number IN (2,3) AND a.rule_id LIKE 'w10-independent-exhaustion-%') BEGIN SELECT RAISE(ABORT,'fixture independent exhaustion'); END");
     try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);}
     finally{await sql("DROP TRIGGER fixture_fail_independent_exhaustion");}
     const partial=(await read()).body.run;assert.ok(partial);
     assert.deepEqual(partial.actionEvidence.map(node=>node.phase),[5,6,1,2,2]);
     assert.equal(partial.actionEvidence[1]?.stopReason,AutomationActionStopReason.ACTION_BUDGET_EXHAUSTED);
     assert.equal(partial.actionEvidence[2]?.stopReason,AutomationActionStopReason.UNSPECIFIED);
     assert.deepEqual(partial.actionEvidence.map(node=>node.attemptCount),[1n,1n,1n,0n,0n]);
     assert.equal((await stopped()).body.summary?.total,0n);
     await awaitGraphRetry(ruleId);
     await reloadAutomationWorker();
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     const final=(await read()).body.run;assert.ok(final);
     assert.equal(final.status,1);
     assert.equal(final.attemptCount,2n);
     assert.deepEqual(final.actionEvidence.map(node=>node.attemptCount),[1n,1n,2n,1n,0n]);
     assert.deepEqual(final.actionEvidence.map(node=>Boolean(node.confirmedRequestId)),[true,false,true,true,false]);
     assert.equal(final.actionEvidence[1]?.stopReason,AutomationActionStopReason.ACTION_BUDGET_EXHAUSTED);
     assert.equal(final.actionEvidence[4]?.stopReason,AutomationActionStopReason.RUN_BUDGET_EXHAUSTED);
     assert.equal(final.actionEvidence[3]?.stopReason,AutomationActionStopReason.UNSPECIFIED);
     assert.equal(final.actionEvidence[0]?.confirmedRequestId,partial.actionEvidence[0]?.confirmedRequestId);
     assert.deepEqual(final.actionEvidence[1]?.admissions,partial.actionEvidence[1]?.admissions);
     assert.equal((await stopped()).body.summary?.total,1n);
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     assert.equal((await read()).body.run?.attemptCount,2n);
     console.log(JSON.stringify({event:"crm.native-w10-independent-exhaustion",result:"PASS",exhausted_branch_unchanged:true,independent_branch_recovered:true,descendant_completed:true,join_blocked:true,stopped_queue:true}));
   })();

   // Distinct retry deadlines are enforced across coordination rounds.
   // The long branch is deliberately not advanced; no artificial parent
   // deadline reset can admit it before its immutable failure deadline.
   await (async function verifyIndependentDeadlines(){
     const ruleId="w10-independent-deadlines-"+suffix;
     const candidate={...serialRule,ruleId,retryAttemptLimit:3n,draftActions:[
       {key:"a-long",dependsOn:["primary"],subject:"Long retry",priority:1 as const,retryDelaySeconds:3600n},
       {key:"b-short",dependsOn:["primary"],subject:"Short retry",priority:1 as const,retryDelaySeconds:1n},
       {key:"c-child",dependsOn:["b-short"],subject:"Independent child",priority:1 as const},
       {key:"d-join",dependsOn:["a-long","c-child"],subject:"Waiting join",priority:1 as const}
     ]};
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("independent-deadline-save")});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("independent-deadline-publish")});
     assert.equal(published.status,200,formatRpcFailure(published));
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("independent-deadline-run")};
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     await sql("CREATE TRIGGER fixture_fail_independent_deadlines BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number IN (2,3) AND a.rule_id LIKE 'w10-independent-deadlines-%') BEGIN SELECT RAISE(ABORT,'fixture independent deadlines'); END");
     try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);}
     finally{await sql("DROP TRIGGER fixture_fail_independent_deadlines");}
     const partial=(await read()).body.run;assert.ok(partial);
     const long=partial.actionEvidence[1]!.admissions[0]!,short=partial.actionEvidence[2]!.admissions[0]!;
     assert.equal(long.retryNotBeforeUnixMillis-long.failedAtUnixMillis,3600000n);
     assert.equal(short.retryNotBeforeUnixMillis-short.failedAtUnixMillis,1000n);
     assert.equal(partial.nextAttemptAtUnixMillis,short.retryNotBeforeUnixMillis);
     assert.deepEqual(partial.actionEvidence.map(node=>node.retryNotBeforeUnixMillis),[0n,long.retryNotBeforeUnixMillis,short.retryNotBeforeUnixMillis,0n,0n]);
     assert.ok(partial.actionEvidence.every(node=>node.approvalGateStatus===0));
     await awaitGraphRetry(ruleId);
     await reloadAutomationWorker();
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     const progressed=(await read()).body.run;assert.ok(progressed);
     assert.equal(progressed.attemptCount,2n);
     assert.equal(progressed.nextAttemptAtUnixMillis,long.retryNotBeforeUnixMillis);
     assert.deepEqual(progressed.actionEvidence.map(node=>node.retryNotBeforeUnixMillis),[0n,long.retryNotBeforeUnixMillis,0n,0n,0n]);
     assert.deepEqual(progressed.actionEvidence.map(node=>node.attemptCount),[1n,1n,2n,1n,0n]);
     assert.deepEqual(progressed.actionEvidence.map(node=>Boolean(node.confirmedRequestId)),[true,false,true,true,false]);
     assert.deepEqual(progressed.actionEvidence[1]?.admissions,partial.actionEvidence[1]?.admissions);
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     assert.equal((await read()).body.run?.attemptCount,2n);
     console.log(JSON.stringify({event:"crm.native-w10-independent-action-deadlines",result:"PASS",short_branch_recovered:true,long_branch_not_admitted:true,join_blocked:true,earliest_deadline:true,reload:true}));
   })();

   // A definitive owner rejection (successful zero-row write, no receipt)
   // is different from an unknown commit. Both primary and additional nodes
   // may reject without suppressing a genuinely independent branch.
   for(const rejectedAction of [1,2]){
     const ruleId="w10-independent-rejection-"+rejectedAction+"-"+suffix;
     const candidate={...serialRule,ruleId,retryAttemptLimit:3n,retryDelaySeconds:1n,draftActions:[
       {key:"a-branch",dependsOn:rejectedAction===1?[]:["primary"],subject:"Branch A",priority:1 as const},
       {key:"b-recover",dependsOn:rejectedAction===1?[]:["primary"],subject:"Branch B",priority:1 as const},
       {key:"c-child",dependsOn:["b-recover"],subject:"Independent child",priority:1 as const},
       {key:"d-join",dependsOn:rejectedAction===1?["primary","c-child"]:["a-branch","c-child"],subject:"Blocked join",priority:1 as const}
     ]};
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("independent-rejection-save-"+rejectedAction)});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("independent-rejection-publish-"+rejectedAction)});
     assert.equal(published.status,200,formatRpcFailure(published));
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("independent-rejection-run-"+rejectedAction)};
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const stopped=()=>fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,stoppedFailuresOnly:true,includeSummary:true,page:{pageSize:1}});
     await sql("CREATE TRIGGER fixture_reject_independent_action BEFORE INSERT ON crm_activity_task_records WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number="+rejectedAction+" AND a.rule_id LIKE 'w10-independent-rejection-%') BEGIN SELECT RAISE(IGNORE); END");
     await sql("CREATE TRIGGER fixture_fail_independent_rejection_sibling BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=3 AND a.rule_id LIKE 'w10-independent-rejection-%') BEGIN SELECT RAISE(ABORT,'fixture sibling receipt unavailable'); END");
     try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);}
     finally{
       await sql("DROP TRIGGER fixture_fail_independent_rejection_sibling");
       await sql("DROP TRIGGER fixture_reject_independent_action");
     }
     const partial=(await read()).body.run;assert.ok(partial);
     const rejected=partial.actionEvidence[rejectedAction-1]!;
     assert.equal(rejected.admissions[0]?.failureKind,"rejected");
     assert.equal(rejected.attemptCount,1n);
     assert.equal(rejected.attemptLimit,3n);
     assert.equal(rejected.phase,6);
     assert.equal(rejected.receiptObserved,false);
     assert.equal(partial.actionEvidence[2]?.attemptCount,1n);
     assert.equal((await stopped()).body.summary?.total,0n);
     await awaitGraphRetry(ruleId);
     await reloadAutomationWorker();
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     const final=(await read()).body.run;assert.ok(final);
     assert.equal(final.status,1);
     assert.equal(final.attemptCount,2n);
     assert.deepEqual(final.actionEvidence[rejectedAction-1],rejected);
     assert.deepEqual(final.actionEvidence.map(node=>Boolean(node.confirmedRequestId)),rejectedAction===1?[false,true,true,true,false]:[true,false,true,true,false]);
     assert.equal(final.actionEvidence[2]?.attemptCount,2n);
     assert.equal(final.actionEvidence[3]?.attemptCount,1n);
     assert.equal(final.actionEvidence[4]?.attemptCount,0n);
     assert.equal((await stopped()).body.summary?.total,1n);
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     assert.equal((await read()).body.run?.attemptCount,2n);
     console.log(JSON.stringify({event:"crm.native-w10-independent-action-rejection",result:"PASS",rejected_action:rejectedAction,original_rejection:true,independent_branch_recovered:true,descendant_completed:true,join_blocked:true,stopped_queue:true}));
   }

   // A lost failure acknowledgement is not proof of either success or failure.
   // Preserve the actual admission across lease expiry and later recovery.
   const interruptedRuleId="w10-interrupted-"+suffix;
   const interruptedDraft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     candidate:{...serialRule,ruleId:interruptedRuleId},baseVersion:0n,precondition:key("interrupted-save")
   });
   assert.equal(interruptedDraft.status,200,formatRpcFailure(interruptedDraft));
   const interruptedPublication=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{
     ruleId:interruptedRuleId,draftVersion:1n,precondition:key("interrupted-publish")
   });
   assert.equal(interruptedPublication.status,200,formatRpcFailure(interruptedPublication));
   const interruptedRead={ruleId:interruptedRuleId,interactionId:sourceId};
   const interruptedRequest={...interruptedRead,expectedRuleVersion:1n,precondition:key("interrupted-execute")};
   await sql("CREATE TRIGGER fixture_fail_interrupted_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=1 AND a.rule_id LIKE 'w10-interrupted-%') BEGIN SELECT RAISE(ABORT,'fixture interrupted receipt'); END");
   await sql("CREATE TRIGGER fixture_fail_interrupted_release BEFORE INSERT ON crm_activity_automation_action_failures WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND a.rule_id LIKE 'w10-interrupted-%') BEGIN SELECT RAISE(ABORT,'fixture interrupted failure journal'); END");
   try{
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,interruptedRequest)).status>=400);
   }finally{
     await sql("DROP TRIGGER fixture_fail_interrupted_release");
     await sql("DROP TRIGGER fixture_fail_interrupted_receipt");
   }
   const interrupted=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,interruptedRead)).body.run;
   assert.ok(interrupted);
   const initialAdmission=interrupted.actionEvidence[0]?.admissions[0];
   assert.ok(initialAdmission);
   assert.equal(initialAdmission.outcome,AutomationActionAdmissionOutcome.IN_FLIGHT);
   assert.equal(initialAdmission.failureKind,"");
   const originalAdmissionActor=(await sql("SELECT d.actor FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND d.action_number=1","tenant-a",interruptedRuleId))[0]?.actor;
   assert.ok(originalAdmissionActor);
   assert.equal(initialAdmission.actor,originalAdmissionActor);
   const unknownFilter={ruleId:interruptedRuleId,withUnknownAdmissions:true,includeSummary:true,page:{pageSize:1}};
   const unknownQueue=()=>fixtureRpc(dispatch,automation.listAutomationRuns,viewer,unknownFilter);
   const activeQueue=await unknownQueue();
   assert.equal(activeQueue.status,200,formatRpcFailure(activeQueue));
   assert.deepEqual(activeQueue.body.runs,[]);
   assert.equal(activeQueue.body.summary?.unknownActionAdmissions,0n);
   assert.equal(interrupted.actionEvidence[0]?.receiptObserved,false);
   assert.equal(interrupted.actionEvidence[1]?.attemptCount,0n);
   await sql("UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,next_attempt_at_unix_millis=0 WHERE tenant=? AND rule_id=?","tenant-a",interruptedRuleId);
   await reloadAutomationWorker();
   const unknownAdmission=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,interruptedRead)).body.run?.actionEvidence[0]?.admissions[0];
   assert.deepEqual(unknownAdmission,{...initialAdmission,outcome:AutomationActionAdmissionOutcome.UNKNOWN});
   const beforeUnknownReads=await simulationCounts();
   const expiredQueue=await unknownQueue();
   assert.equal(expiredQueue.status,200,formatRpcFailure(expiredQueue));
   assert.equal(expiredQueue.body.runs[0]?.sourceEventId,interrupted.sourceEventId);
   assert.equal(expiredQueue.body.summary?.total,1n);
   assert.equal(expiredQueue.body.summary?.unknownActionAdmissions,1n);
   assert.equal(expiredQueue.body.summary?.actionFailureEvents,0n);
   const hiddenUnknown=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,unknownFilter);
   assert.equal(hiddenUnknown.status,200,formatRpcFailure(hiddenUnknown));
   assert.deepEqual(hiddenUnknown.body.runs,[]);
   assert.equal(hiddenUnknown.body.summary?.unknownActionAdmissions,0n);
   assert.deepEqual(await simulationCounts(),beforeUnknownReads);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,interruptedRead)).status,404);
   const interruptedRecovered=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,interruptedRequest);
   assert.equal(interruptedRecovered.status,200,formatRpcFailure(interruptedRecovered));
   assert.equal(interruptedRecovered.body.run?.status,2);
   assert.deepEqual(interruptedRecovered.body.run?.actionEvidence.map(node=>node.admissions.map(a=>a.outcome)),[
     [AutomationActionAdmissionOutcome.UNKNOWN,AutomationActionAdmissionOutcome.CONFIRMED],
     [AutomationActionAdmissionOutcome.CONFIRMED]
   ]);
   assert.deepEqual(interruptedRecovered.body.run?.actionEvidence[0]?.admissions[0],unknownAdmission);
   const recoveredQueue=await unknownQueue();
   assert.equal(recoveredQueue.status,200,formatRpcFailure(recoveredQueue));
   assert.equal(recoveredQueue.body.summary?.committed,1n);
   assert.equal(recoveredQueue.body.summary?.unknownActionAdmissions,1n);
   assert.deepEqual(recoveredQueue.body.runs[0]?.actionEvidence,interruptedRecovered.body.run?.actionEvidence);
   const pendingUnknown=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...unknownFilter,status:AutomationRunStatus.PENDING});
   assert.deepEqual(pendingUnknown.body.runs,[]);
   assert.equal(pendingUnknown.body.summary?.unknownActionAdmissions,0n);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,interruptedRequest)).body.receipt?.replayed,true);
   console.log(JSON.stringify({event:"crm.native-w10-action-admission-outcome",result:"PASS",active:true,unknown:true,recovered:true,original_receipt:true,tenant_isolation:true}));

   // Diamond: the join must wait for both original Task confirmations.
   // Fail the earlier sibling; the later independent sibling must still
   // commit in that same round, before the failed branch is recovered.
   const dagRuleId="w10-executable-diamond-"+suffix;
   const dagRule={...serialRule,ruleId:dagRuleId,draftActions:[
     {key:"c-join",dependsOn:["b-branch","a-branch"],subject:"DAG join "+suffix,priority:4,dueAfterSeconds:2700n},
     {key:"b-branch",dependsOn:["primary"],subject:"DAG B "+suffix,priority:2,dueAfterSeconds:1800n,reminderAfterSeconds:0n},
     {key:"a-branch",dependsOn:["primary"],subject:"DAG A "+suffix,priority:1,dueAfterSeconds:1200n}
   ]};
   const dagDraft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate:dagRule,baseVersion:0n,precondition:key("dag-draft")});
   assert.equal(dagDraft.status,200,formatRpcFailure(dagDraft));
   assert.deepEqual(dagDraft.body.draft?.candidate?.draftActions.map(node=>node.key),["a-branch","b-branch","c-join"]);
   assert.deepEqual(await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",dagRuleId),[]);
   const dagPublish={ruleId:dagRuleId,draftVersion:1n,precondition:key("dag-publish")};
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,viewer,dagPublish)).status,403);
   const dagPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,dagPublish);
   assert.equal(dagPublished.status,200,formatRpcFailure(dagPublished));
   assert.deepEqual(dagPublished.body.rule?.draftActions,dagDraft.body.draft?.candidate?.draftActions);
   assert.equal((await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,dagPublish)).body.receipt?.replayed,true);
   const dagBefore=await simulationCounts();
   const dagPlan=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:dagRuleId,version:1n,interactionId:sourceId});
   assert.deepEqual(dagPlan.body.hypotheticalEffects.map(node=>node.reminderAfterSeconds),[300n,300n,0n,300n]);
   assert.equal(dagPlan.status,200,formatRpcFailure(dagPlan));
   const dagEffects=dagPlan.body.hypotheticalEffects;
   assert.deepEqual(dagEffects.map(node=>node.key),["primary","a-branch","b-branch","c-join"]);
   assert.deepEqual(dagEffects.map(node=>node.dueAfterSeconds),[900n,1200n,1800n,2700n]);
   assert.deepEqual(dagEffects[3]?.dependsOnTaskIds,dagEffects.slice(1,3).map(node=>node.taskId));
   assert.deepEqual(await simulationCounts(),dagBefore);
   const dagRequest={ruleId:dagRuleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("dag-execute")};
   assert.equal((await fixtureRpcError(dispatch,automation.runInteractionAutomation,viewer,dagRequest)).status,403);
   await sql("CREATE TRIGGER fixture_fail_dag_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=2 AND a.rule_id LIKE 'w10-executable-diamond-%') BEGIN SELECT RAISE(ABORT,'fixture DAG branch receipt rollback'); END");
   try{
     assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,dagRequest)).status>=400);
   }finally{await sql("DROP TRIGGER fixture_fail_dag_receipt");}
   const dagRead={ruleId:dagRuleId,interactionId:sourceId};
   const dagPartial=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,dagRead)).body.run;
   assert.ok(dagPartial);
   assert.equal(dagPartial.status,1);
   assert.deepEqual(dagPartial.actionEvidence.map(node=>node.phase),[5,1,5,2]);
   assert.deepEqual(dagPartial.actionEvidence.map(node=>node.attemptCount),[1n,1n,1n,0n]);
   assert.deepEqual(dagPartial.actionEvidence.map(node=>node.admissions.filter(a=>a.failureKind).length),[0,1,0,0]);
   const branchFailure=dagPartial.actionEvidence[1]!.admissions[0]!;
   assert.equal(branchFailure.retryNotBeforeUnixMillis-branchFailure.failedAtUnixMillis,5000n);
   const dagPhysical=()=>sql("SELECT i.action_number,i.effect_key,r.original_request_id,t.state FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key LEFT JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.effect_key WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",dagRuleId);
   const dagPartialPhysical=await dagPhysical();
   assert.equal(dagPartialPhysical.length,4);
   assert.deepEqual(dagPartialPhysical.map(row=>Boolean(row.original_request_id)),[true,false,true,false]);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_runs SET graph_task_intents_json='[]' WHERE tenant=? AND rule_id=?","tenant-a",dagRuleId),/AUTOMATION_ACTION_INTENT_IMMUTABLE/);
   assert.deepEqual(await sql("SELECT d.action_number FROM crm_activity_automation_action_dependencies_ready d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND d.action_number=4","tenant-a",dagRuleId),[]);
   assert.deepEqual(await sql("SELECT d.action_number FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? AND d.action_number=4","tenant-a",dagRuleId),[]);
   await awaitGraphRetry(dagRuleId);
   await reloadAutomationWorker();
   // A first failure of the join is still a first effect failure, even
   // though this is already the second parent attempt.
   await sql("CREATE TRIGGER fixture_fail_dag_join_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=4 AND a.rule_id LIKE 'w10-executable-diamond-%') BEGIN SELECT RAISE(ABORT,'fixture DAG join receipt rollback'); END");
   try{assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,dagRequest)).status>=400);}
   finally{await sql("DROP TRIGGER fixture_fail_dag_join_receipt");}
   const joinPartial=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,dagRead)).body.run;
   assert.ok(joinPartial);assert.equal(joinPartial.attemptCount,2n);
   const joinFailure=joinPartial.actionEvidence[3]!.admissions[0]!;
   const graphSummaryQuery={ruleId:dagRuleId,includeSummary:true,page:{pageSize:1}};
   const partialSummary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,graphSummaryQuery);
   assert.equal(partialSummary.status,200,formatRpcFailure(partialSummary));
   assert.equal(partialSummary.body.summary?.plannedActions,4n);
   assert.equal(partialSummary.body.summary?.confirmedActions,3n);
   assert.equal(partialSummary.body.summary?.actionAttempts,5n);
   assert.equal(partialSummary.body.summary?.actionFailureEvents,2n);
   assert.equal(partialSummary.body.summary?.attempts,2n);
   assert.equal(joinFailure.runAttempt,2n);assert.ok(joinFailure.failureKind);
   assert.equal(joinFailure.retryNotBeforeUnixMillis-joinFailure.failedAtUnixMillis,5000n);
   assert.deepEqual(joinPartial.actionEvidence[1]?.admissions[0],branchFailure);
   assert.deepEqual(joinPartial.actionEvidence.map(node=>node.admissions.filter(a=>a.failureKind).length),[0,1,0,1]);
   const failures=await sql("SELECT f.action_number,f.run_attempt,f.failure_kind,f.error_code,f.failed_at_unix_millis,f.retry_not_before_unix_millis FROM crm_activity_automation_action_failures f JOIN crm_activity_automation_runs a ON a.tenant=f.tenant AND a.seq=f.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY f.action_number,f.run_attempt","tenant-a",dagRuleId);
   assert.deepEqual(failures.map(f=>[f.action_number,f.run_attempt]),[[2,1],[4,2]]);
   assert.deepEqual(failures.map(f=>Number(f.retry_not_before_unix_millis)-Number(f.failed_at_unix_millis)),[5000,5000]);
   await assert.rejects(()=>sql("UPDATE crm_activity_automation_action_failures SET error_code='tampered' WHERE tenant=? AND run_seq=(SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?)","tenant-a","tenant-a",dagRuleId),/AUTOMATION_ACTION_FAILURE_IMMUTABLE/);
   await awaitGraphRetry(dagRuleId);
   await reloadAutomationWorker();
   const dagRun=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,dagRequest);
   assert.equal(dagRun.status,200,formatRpcFailure(dagRun));
   assert.equal(dagRun.body.run?.status,2);
   const dagActual=await dagPhysical();
   assert.deepEqual(dagActual.map(row=>row.effect_key),dagEffects.map(node=>node.taskId));
   assert.deepEqual(dagActual.map(row=>JSON.parse(String(row.state)).subject),dagEffects.map(node=>node.subject));
   assert.deepEqual(dagRun.body.run?.actionEvidence.map(node=>node.dependsOnTaskIds),dagEffects.map(node=>node.dependsOnTaskIds));
   assert.deepEqual(dagRun.body.run?.actionEvidence.map(node=>node.confirmedRequestId),dagActual.map(row=>row.original_request_id));
   assert.deepEqual(dagRun.body.run?.actionEvidence.map(node=>node.attemptCount),[1n,2n,1n,2n]);
   assert.deepEqual(dagRun.body.run?.actionEvidence.map(node=>node.admissions.filter(a=>a.failureKind).length),[0,1,0,1]);
   assert.deepEqual(dagRun.body.run?.actionEvidence[3]?.admissions[0],joinFailure);
   const completedSummary=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,graphSummaryQuery);
   assert.equal(completedSummary.status,200,formatRpcFailure(completedSummary));
   assert.equal(completedSummary.body.summary?.plannedActions,4n);
   assert.equal(completedSummary.body.summary?.confirmedActions,4n);
   assert.equal(completedSummary.body.summary?.actionAttempts,6n);
   assert.equal(completedSummary.body.summary?.actionFailureEvents,2n);
   assert.equal(completedSummary.body.summary?.attempts,3n);
   const completedRun=dagRun.body.run!;
   assert.equal(completedRun.completionDurationMillis,completedRun.completedAtUnixMillis-completedRun.createdAtUnixMillis);
   assert.equal(joinPartial.completionDurationMillis,undefined);
   assert.equal(completedSummary.body.summary?.completionSamples,1n);
   assert.equal(completedSummary.body.summary?.meanCompletionMillis,completedRun.completionDurationMillis);
   assert.equal(completedSummary.body.summary?.maxCompletionMillis,completedRun.completionDurationMillis);
   const [usage]=await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_action_intents i WHERE i.tenant=a.tenant AND i.run_seq=a.seq) planned,(SELECT COUNT(*) FROM crm_activity_automation_action_confirmations c WHERE c.tenant=a.tenant AND c.run_seq=a.seq) confirmed,(SELECT COUNT(*) FROM crm_activity_automation_action_admissions d WHERE d.tenant=a.tenant AND d.run_seq=a.seq) admissions,(SELECT COUNT(*) FROM crm_activity_automation_action_failures f WHERE f.tenant=a.tenant AND f.run_seq=a.seq) failures,requested_by,run_request_digest,original_request_id,completed_at_unix_millis-created_at_unix_millis duration FROM crm_activity_automation_runs a WHERE a.tenant=? AND a.rule_id=?","tenant-a",dagRuleId);
   assert.deepEqual(usage,{planned:4,confirmed:4,admissions:6,failures:2,requested_by:completedRun.requestedBy,run_request_digest:completedRun.originalIntentDigest,original_request_id:completedRun.originalRequestId,duration:Number(completedRun.completionDurationMillis)});
   assert.match(completedRun.originalIntentDigest,/^[a-f0-9]{64}$/);
   const lookupBefore=await simulationCounts();
   for(const lookupId of [dagEffects[3]!.taskId,dagRun.body.run!.actionEvidence[3]!.confirmedRequestId,joinFailure.requestId]){
     assert.ok(lookupId);
     const exact=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{...graphSummaryQuery,lookupId});
     assert.equal(exact.status,200,formatRpcFailure(exact));
     assert.equal(exact.body.runs.length,1);assert.equal(exact.body.runs[0]?.sourceEventId,dagRun.body.run?.sourceEventId);
     assert.deepEqual(exact.body.summary,completedSummary.body.summary);
     const foreign=await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,{...graphSummaryQuery,lookupId});
     assert.equal(foreign.status,200);assert.deepEqual(foreign.body.runs,[]);
     assert.equal(foreign.body.summary?.plannedActions,0n);
     assert.equal(foreign.body.summary?.confirmedActions,0n);
     assert.equal(foreign.body.summary?.actionAttempts,0n);
     assert.equal(foreign.body.summary?.actionFailureEvents,0n);
   }
   assert.deepEqual(await simulationCounts(),lookupBefore);
   console.log(JSON.stringify({event:"crm.native-w10-action-explorer",result:"PASS",effect_lookup:true,admission_lookup:true,receipt_lookup:true,aggregate_parity:true,tenant_isolation:true,read_only:true}));
   console.log(JSON.stringify({event:"crm.native-w10-run-usage-evidence",result:"PASS",planned:4,confirmed:4,admissions:6,failures:2,measured_wall_time:true,original_identity_digest:true,monetary_cost_measured:false}));
   assert.deepEqual(dagRun.body.run?.actionEvidence.map(node=>node.phase),[5,5,5,5]);
   assert.deepEqual([dagActual[0],dagActual[2]],[dagPartialPhysical[0],dagPartialPhysical[2]]);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,dagRead)).status,404);
   assert.equal((await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,dagRequest)).body.receipt?.replayed,true);
   assert.deepEqual(await dagPhysical(),dagActual);
   console.log(JSON.stringify({event:"crm.native-w10-executable-diamond",result:"PASS",effects:4,join_requires_both:true,branch_rollback:true,reverse_branch_completion:true,preview_parity:true,replay:true}));
   console.log(JSON.stringify({event:"crm.native-w10-effect-backoff",result:"PASS",per_effect_exponent:true,immutable_failure_history:true,original_receipts:true,reload:true}));

   // An approval authorizes the entire immutable graph. A rejected gate has
   // no owner receipts; an approved graph can recover after a partial effect.
   const approvalPolicy={mode:1,firstApprover:"native-a@example.test",secondApprover:"",delaySeconds:0n,expirySeconds:3600n};
   // A vote for one exact action must never authorize its sibling or join.
   for(const firstDecision of [1,2]){
     const ruleId="w10-scoped-approval-"+firstDecision+"-"+suffix;
     const candidate={...serialRule,ruleId,draftActions:[
       {key:"a-vote",dependsOn:["primary"],subject:"First gated branch",priority:1 as const,approvalPolicy},
       {key:"b-vote",dependsOn:["primary"],subject:"Second gated branch",priority:1 as const,approvalPolicy},
       {key:"c-free",dependsOn:["primary"],subject:"Ungated branch",priority:1 as const},
       {key:"d-join",dependsOn:["a-vote","b-vote","c-free"],subject:"Approval join",priority:1 as const}
     ]};
     const draft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{candidate,baseVersion:0n,precondition:key("scoped-approval-save-"+firstDecision)});
     assert.equal(draft.status,200,formatRpcFailure(draft));
     const published=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{ruleId,draftVersion:1n,precondition:key("scoped-approval-publish-"+firstDecision)});
     assert.equal(published.status,200,formatRpcFailure(published));
     const planned=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,interactionId:sourceId});
     assert.equal(planned.status,200,formatRpcFailure(planned));
     assert.deepEqual(planned.body.hypotheticalEffects.map(node=>node.approvalRequired),[false,true,true,false,false]);
     assert.deepEqual(planned.body.hypotheticalEffects.map(node=>Boolean(node.actionApprovalPolicy)),[false,true,true,false,false]);
     const request={ruleId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("scoped-approval-run-"+firstDecision)};
     const read=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,interactionId:sourceId});
     const initial=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(initial.status,200,formatRpcFailure(initial));
     const run=initial.body.run;assert.ok(run);
     assert.equal(run.approvalGate,undefined);
     assert.deepEqual(run.actionEvidence.map(node=>Boolean(node.confirmedRequestId)),[true,false,false,true,false]);
     assert.deepEqual(run.actionEvidence.map(node=>node.attemptCount),[1n,0n,0n,1n,0n]);
     assert.deepEqual(run.actionEvidence.map(node=>node.actionApprovalGate?.status??0),[0,1,1,0,0]);
     const first=run.actionEvidence[1]!,second=run.actionEvidence[2]!;
     assert.deepEqual(first.actionApprovalGate?.coveredTaskIds,[first.taskId]);
     assert.deepEqual(second.actionApprovalGate?.coveredTaskIds,[second.taskId]);
     const vote={ruleId,ruleVersion:1n,sourceType:AutomationTrigger.INTERACTION_CREATED,sourceId,expectedTaskId:first.taskId,
       decision:firstDecision,precondition:key("scoped-approval-vote-a-"+firstDecision)};
     assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,viewer,vote)).status,403);
     assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,tenantB,vote)).status,404);
     const voted=await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,vote);
     assert.equal(voted.status,200,formatRpcFailure(voted));assert.equal(voted.body.evidence?.actionNumber,2);
     assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,vote)).body.receipt?.replayed,true);
     await assertAdministrativeDecision(voted.body.receipt?.originalRequestId,firstDecision===1?"activities.automation.approval.approve":"activities.automation.approval.reject",first.taskId);
     assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,admin,{...vote,expectedTaskId:second.taskId})).status,409);
     await reloadAutomationWorker();await tick();
     const progressed=(await read()).body.run;assert.ok(progressed);
     assert.equal(progressed.actionEvidence[2]?.attemptCount,0n);
     assert.equal(progressed.actionEvidence[2]?.actionApprovalGate?.status,1);
     assert.equal(Boolean(progressed.actionEvidence[1]?.confirmedRequestId),firstDecision===1);
     const votedB=await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,{...vote,expectedTaskId:second.taskId,decision:1,precondition:key("scoped-approval-vote-b-"+firstDecision)});
     assert.equal(votedB.status,200,formatRpcFailure(votedB));assert.equal(votedB.body.evidence?.actionNumber,3);
     await tick();
     const done=(await read()).body.run;assert.ok(done);
     assert.deepEqual(done.actionEvidence.map(node=>Boolean(node.confirmedRequestId)),firstDecision===1?[true,true,true,true,true]:[true,false,true,true,false]);
     assert.equal(done.status,firstDecision===1?2:1);
     assert.equal(done.actionEvidence[0]?.confirmedRequestId,run.actionEvidence[0]?.confirmedRequestId);
     assert.equal(done.actionEvidence[3]?.confirmedRequestId,run.actionEvidence[3]?.confirmedRequestId);
     assert.equal(done.actionEvidence[2]?.actionApprovalGate?.status,9);
     assert.deepEqual(done.stepHistory.filter(step=>step.actionNumber>0).map(step=>step.actionNumber),[2,3]);
     console.log(JSON.stringify({event:"crm.native-w10-action-approval",result:"PASS",first_decision:firstDecision,isolated_votes:true,ungated_branch:true,original_receipts:true,join_fenced:true,reload:true}));
   }
   for(const decision of [2,1]){
     const approvedGraphId="w10-approved-graph-"+decision+"-"+suffix;
     const graphRule={...serialRule,ruleId:approvedGraphId,approvalPolicy};
     const graphSave=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
       candidate:graphRule,baseVersion:0n,precondition:key("approved-graph-save-"+decision)
     });
     assert.equal(graphSave.status,200,formatRpcFailure(graphSave));
     const graphPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{
       ruleId:approvedGraphId,draftVersion:1n,precondition:key("approved-graph-publish-"+decision)
     });
     assert.equal(graphPublished.status,200,formatRpcFailure(graphPublished));
     const request={ruleId:approvedGraphId,interactionId:sourceId,expectedRuleVersion:1n,precondition:key("approved-graph-run-"+decision)};
     const pending=await fixtureRpc(dispatch,automation.runInteractionAutomation,admin,request);
     assert.equal(pending.status,200,formatRpcFailure(pending));
     assert.equal(pending.body.run?.approvalGate?.status,1);
     assert.equal(pending.body.run?.attemptCount,0n);
     assert.equal(pending.body.run?.actionEvidence.length,2);
     const planned=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:approvedGraphId,version:1n,interactionId:sourceId});
     assert.equal(planned.status,200,formatRpcFailure(planned));
     assert.ok(planned.body.hypotheticalEffects.every(node=>node.approvalRequired));
     const covered=pending.body.run!.actionEvidence.map(node=>node.taskId);
     assert.deepEqual(pending.body.run?.approvalGate?.coveredTaskIds,covered);
     assert.deepEqual(planned.body.hypotheticalEffects.map(node=>node.taskId),covered);
     assert.deepEqual(pending.body.run?.actionEvidence.map(node=>node.approvalGateStatus),[1,1]);
     const physical=()=>sql("SELECT i.effect_key,r.original_request_id,c.receipt_request_id FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key LEFT JOIN crm_activity_automation_action_confirmations c ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",approvedGraphId);
     const initial=await physical();
     assert.equal(initial.length,2);assert.ok(initial.every(row=>!row.original_request_id));
     const vote={ruleId:approvedGraphId,ruleVersion:1n,sourceType:AutomationTrigger.INTERACTION_CREATED,sourceId,expectedTaskId:pending.body.run!.taskId,decision,precondition:key("approved-graph-vote-"+decision)};
     assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,viewer,vote)).status,403);
     assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,tenantB,vote)).status,404);
     const voted=await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,vote);
     assert.equal(voted.status,200,formatRpcFailure(voted));
     assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,vote)).body.receipt?.replayed,true);
     if(decision===2){
       await tick();
       assert.deepEqual(await physical(),initial);
       const rejected=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:approvedGraphId,interactionId:sourceId})).body.run;
       assert.equal(rejected?.approvalGate?.status,4);assert.equal(rejected?.attemptCount,0n);
       assert.deepEqual(rejected?.approvalGate?.coveredTaskIds,covered);
       assert.deepEqual(rejected?.actionEvidence.map(node=>node.approvalGateStatus),[4,4]);
       continue;
     }
     await sql("CREATE TRIGGER fixture_fail_approved_graph_receipt BEFORE INSERT ON crm_activity_task_receipts WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key AND i.action_number=2 AND a.rule_id LIKE 'w10-approved-graph-1-%') BEGIN SELECT RAISE(ABORT,'fixture approved graph receipt rollback'); END");
     try{
       assert.ok((await fixtureRpcError(dispatch,automation.runInteractionAutomation,admin,request)).status>=400);
     }finally{await sql("DROP TRIGGER fixture_fail_approved_graph_receipt");}
     const partial=await physical();
     assert.ok(partial[0]?.original_request_id);assert.ok(!partial[1]?.original_request_id);
     const partialRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:approvedGraphId,interactionId:sourceId})).body.run;
     assert.equal(partialRun?.approvalGate?.status,3);
     await awaitGraphRetry(approvedGraphId);
     await reloadAutomationWorker();await tick();
     const complete=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:approvedGraphId,interactionId:sourceId})).body.run;
     assert.equal(complete?.status,2);assert.equal(complete?.approvalGate?.status,9);
     assert.deepEqual(complete?.approvalGate?.coveredTaskIds,covered);
     assert.deepEqual(complete?.actionEvidence.map(node=>node.approvalGateStatus),[9,9]);
     const receipts=await physical();
     assert.deepEqual(receipts[0],partial[0]);
     assert.ok(receipts.every(row=>row.original_request_id&&row.original_request_id===row.receipt_request_id));
     assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,vote)).body.receipt?.replayed,true);
     await tick();assert.deepEqual(await physical(),receipts);
   }
   console.log(JSON.stringify({event:"crm.native-w10-approved-graph",result:"PASS",rejection_no_effect:true,viewer_denied:true,partial_retry:true,original_receipts:true,reload:true}));

   // An additional graph effect is just as automation-generated as the primary.
   // A-branch inherits a reminder, so the owner must reject moving its due
   // time before that reminder. Use the explicitly reminder-free B-branch
   // for the positive overdue-source cycle guard, without bypassing the owner.
   const pastDue=BigInt(Math.floor((Date.now()-30_000)/1000));
   const remindedDagTask=dagEffects[1]?.taskId;
   assert.ok(remindedDagTask);
   const remindedDagBefore=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:remindedDagTask})).body.task;
   assert.ok(remindedDagBefore?.reminderAt);
   assert.ok(remindedDagBefore.reminderAt.seconds>pastDue);
   const invalidDagDue=await fixtureRpcError(dispatch,tasks.updateTask,admin,{
     taskId:remindedDagTask,dueAt:{operation:{case:"set",value:{seconds:pastDue,nanos:0}}},
     precondition:{...key("dag-overdue-reminder-conflict"),expectedVersion:1n}
   });
   assert.equal(invalidDagDue.status,400);
   assert.equal(invalidDagDue.body.code,"invalid_argument");
   assert.deepEqual((await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:remindedDagTask})).body.task,remindedDagBefore);
   const dagOverdueTask=dagEffects[2]?.taskId;
   assert.ok(dagOverdueTask);
   const dagOriginalTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:dagOverdueTask})).body.task;
   assert.ok(dagOriginalTask?.dueAt);
   assert.equal(dagOriginalTask.reminderAt,undefined);
   const dagDueUpdate=await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:dagOverdueTask,dueAt:{operation:{case:"set",value:{seconds:pastDue,nanos:0}}},
     precondition:{...key("dag-overdue-source"),expectedVersion:1n}
   });
   assert.equal(dagDueUpdate.status,200,formatRpcFailure(dagDueUpdate));
   const dagDueTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:dagOverdueTask})).body.task;
   assert.equal(dagDueTask?.dueAt?.seconds,pastDue);
   assert.equal(dagDueTask?.status,1);
   const dagOverdueRuleId="w10-dag-overdue-"+suffix;
   const dagOverdueRule={...baseRule,ruleId:dagOverdueRuleId,trigger:AutomationTrigger.TASK_OVERDUE,
     conditions:{anyOf:[{allOf:[predicate]}]}};
   const dagOverduePublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...dagOverdueRule,precondition:key("dag-overdue-rule")
   });
   assert.equal(dagOverduePublished.status,200,formatRpcFailure(dagOverduePublished));
   const dagOverdueBefore=await simulationCounts();
   const dagOverduePreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:dagOverdueRuleId,version:1n,overdueTaskId:dagOverdueTask
   });
   assert.equal(dagOverduePreview.status,200,formatRpcFailure(dagOverduePreview));
   assert.equal(dagOverduePreview.body.actionPlanned,false);
   assert.deepEqual(await simulationCounts(),dagOverdueBefore);
   const recursiveRuns=()=>sql("SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND source_type='task_overdue' AND (source_id=? OR source_overdue_task_id=?)","tenant-a",dagOverdueTask,dagOverdueTask);
   assert.deepEqual(await recursiveRuns(),[]);
   await tick();await reloadAutomationWorker();await tick();
   assert.deepEqual(await recursiveRuns(),[]);
   const restoreDagDue=await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId:dagOverdueTask,dueAt:{operation:{case:"set",value:dagOriginalTask.dueAt}},
     precondition:{...key("dag-overdue-restore"),expectedVersion:2n}
   });
   assert.equal(restoreDagDue.status,200,formatRpcFailure(restoreDagDue));
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...dagOverdueRule,enabled:false,precondition:{...key("dag-overdue-disable"),expectedVersion:1n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-dag-overdue-cycle-guard",result:"PASS",additional_effect:true,preview_read_only:true,native_cron_no_recursive_run:true,reload:true}));


   // A Deal-created graph must be claimed by the existing native scheduler,
   // with the exact same immutable effect IDs as the read-only preview.
   const scheduledDagId="w10-scheduled-dag-"+suffix;
   const scheduledDag={...baseRule,ruleId:scheduledDagId,trigger:AutomationTrigger.DEAL_CREATED,
     dueAfterSeconds:600n,conditions:{anyOf:[{allOf:[predicate]}]},
     draftActions:[{key:"follow-up",dependsOn:["primary"],subject:"Scheduled DAG follow-up "+suffix,dueAfterSeconds:1200n}]};
   const scheduledDraft=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     candidate:scheduledDag,baseVersion:0n,precondition:key("scheduled-dag-save")
   });
   assert.equal(scheduledDraft.status,200,formatRpcFailure(scheduledDraft));
   const scheduledPublish={ruleId:scheduledDagId,draftVersion:1n,precondition:key("scheduled-dag-publish")};
   assert.equal((await fixtureRpcError(dispatch,automation.publishAutomationDraft,viewer,scheduledPublish)).status,403);
   const scheduledPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,scheduledPublish);
   assert.equal(scheduledPublished.status,200,formatRpcFailure(scheduledPublished));
   // A second rule on the same Deal source must wait for signed approval,
   // while the no-approval graph executes independently.
   const scheduledGateId="w10-scheduled-gate-"+suffix;
   const scheduledGateRule={...scheduledDag,ruleId:scheduledGateId,approvalPolicy};
   const scheduledGatePublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...scheduledGateRule,precondition:key("scheduled-gate-publish")
   });
   assert.equal(scheduledGatePublished.status,200,formatRpcFailure(scheduledGatePublished));
   const scheduledUpdateId="w10-scheduled-update-"+suffix;
   const scheduledUpdateRule={...scheduledDag,ruleId:scheduledUpdateId,draftActions:[
     {key:"rename",kind:2,dependsOn:["primary"],subject:"Scheduled rename "+suffix,priority:TaskPriority.URGENT,assigneeEmail:"native-a@example.test",descriptionPatch:"Scheduled description "+suffix,dueAfterSeconds:1200n}
   ]};
   const scheduledUpdatePublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...scheduledUpdateRule,precondition:key("scheduled-update-publish")
   });
   assert.equal(scheduledUpdatePublished.status,200,formatRpcFailure(scheduledUpdatePublished));
   const scheduledDeal="w10-scheduled-dag-deal-"+suffix;
   const scheduledBefore=await simulationCounts();
   const scheduledPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:scheduledDagId,version:1n,deal:{dealId:scheduledDeal,accountId,sourceVersion:1n}
   });
   assert.equal(scheduledPreview.status,200,formatRpcFailure(scheduledPreview));
   assert.equal(scheduledPreview.body.hypotheticalEffects.length,2);
   assert.deepEqual(await simulationCounts(),scheduledBefore);
   const scheduledEffects=scheduledPreview.body.hypotheticalEffects;
   const scheduledRows=()=>sql("SELECT i.effect_key,t.actor,t.state,r.original_request_id FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq LEFT JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.effect_key LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",scheduledDagId);
   await tick();assert.deepEqual(await scheduledRows(),[]);
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(scheduledDeal,accountId,contactId),name:"W10 scheduled graph source",precondition:key("scheduled-dag-deal")
   })).status,200);
   await tick();await tick();
   const scheduledActual=await scheduledRows();
   assert.deepEqual(scheduledActual.map(row=>row.effect_key),scheduledEffects.map(effect=>effect.taskId));
   assert.deepEqual(scheduledActual.map(row=>JSON.parse(String(row.state)).subject),scheduledEffects.map(effect=>effect.subject));
   assert.deepEqual(scheduledActual.map(row=>row.actor),["service:crm-automation","service:crm-automation"]);
   assert.ok(scheduledActual.every(row=>row.original_request_id));
   const scheduledRead={ruleId:scheduledDagId,sourceType:AutomationTrigger.DEAL_CREATED,sourceId:scheduledDeal,expectedRuleVersion:1n};
   const scheduledRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,scheduledRead)).body.run;
   assert.equal(scheduledRun?.status,2);
   assert.deepEqual(scheduledRun?.actionEvidence.map(node=>node.dependsOnTaskIds),scheduledEffects.map(node=>node.dependsOnTaskIds));
   assert.deepEqual(scheduledRun?.actionEvidence.map(node=>node.confirmedRequestId),scheduledActual.map(row=>row.original_request_id));
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,scheduledRead)).status,404);
   await reloadAutomationWorker();await tick();assert.deepEqual(await scheduledRows(),scheduledActual);
   const autonomous=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...scheduledRead,ruleId:scheduledUpdateId})).body.run;
   assert.equal(autonomous?.status,2);
   const effect=autonomous?.actionEvidence[1];assert.ok(effect);
   assert.equal(effect.kind,2);assert.equal(effect.resourceId,autonomous?.taskId);
   assert.notEqual(effect.resourceId,effect.taskId);
   const readTask=()=>sql("SELECT version,state,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",effect.resourceId);
   const [task]=await readTask();
   assert.equal(Number(task?.version),2);
   assert.equal(JSON.parse(String(task?.state)).subject,"Scheduled rename "+suffix);
   assert.equal(JSON.parse(String(task?.state)).priority,"urgent");
   assert.equal(JSON.parse(String(task?.state)).owner.actor_id,"native-a@example.test");
   assert.equal(JSON.parse(String(task?.state)).description,"Scheduled description "+suffix);
   assert.equal(effect.descriptionPatch,"Scheduled description "+suffix);
   assert.equal(effect.dueAfterSeconds,1200n);
   const [firstAdmission]=await sql("SELECT MIN(d.admitted_at_unix_millis) AS anchor FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number WHERE i.tenant=? AND i.effect_key=?","tenant-a",effect.taskId);
   assert.equal(JSON.parse(String(task?.state)).due_at_unix_nanos,Number(BigInt(String(firstAdmission?.anchor))*1_000_000n+1200n*1_000_000_000n));
   assert.equal(task?.actor,"service:crm-automation");
   assert.deepEqual(await sql("SELECT original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",effect.taskId),[{original_request_id:effect.confirmedRequestId}]);
   assert.deepEqual(await sql("SELECT actor FROM crm_audit WHERE tenant_id=? AND request_id=? AND action='activity_tasks.update'","tenant-a",effect.confirmedRequestId),[{actor:"service:crm-automation"}]);
   await assert.rejects(()=>sql("UPDATE crm_activity_task_records SET actor='service:crm-automation',idem_key='unreserved-system-update' WHERE tenant=? AND id=?","tenant-a",effect.resourceId),/AUTOMATION_TASK_UPDATE_EFFECT_FENCE/);
   await reloadAutomationWorker();await tick();
   assert.deepEqual(await readTask(),[task]);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...scheduledUpdateRule,enabled:false,precondition:{...key("scheduled-update-disable"),expectedVersion:1n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-autonomous-task-update",result:"PASS",closed_ui:true,original_owner:true,original_receipt:true,system_audit:true,unreserved_key_denied:true,reload:true}));
   const scheduledGateRead={...scheduledRead,ruleId:scheduledGateId};
   const gatedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,scheduledGateRead)).body.run;
   assert.ok(gatedRun);assert.equal(gatedRun.approvalGate?.status,1);assert.equal(gatedRun.attemptCount,0n);
   assert.equal(gatedRun.actionEvidence.length,2);
   assert.ok(gatedRun.actionEvidence.every(node=>!node.confirmedRequestId));
   const gatedVote={ruleId:scheduledGateId,sourceType:AutomationTrigger.DEAL_CREATED,sourceId:scheduledDeal,
     ruleVersion:1n,expectedTaskId:gatedRun.taskId,decision:1,precondition:key("scheduled-gate-vote")};
   assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,viewer,gatedVote)).status,403);
   assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,admin,gatedVote)).status,200);
   await reloadAutomationWorker();await tick();await tick();
   const gatedComplete=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,scheduledGateRead)).body.run;
   assert.equal(gatedComplete?.status,2);assert.equal(gatedComplete?.approvalGate?.status,9);
   assert.equal(gatedComplete?.actionEvidence.length,2);
   for(const node of gatedComplete!.actionEvidence){
     const rows=await sql("SELECT original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",node.taskId);
     assert.deepEqual(rows,[{original_request_id:node.confirmedRequestId}]);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...scheduledGateRule,enabled:false,precondition:{...key("scheduled-gate-disable"),expectedVersion:1n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-scheduled-approved-graph",result:"PASS",waiting_no_attempt:true,viewer_denied:true,original_receipts:true,reload:true}));
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...scheduledDag,enabled:false,precondition:{...key("scheduled-dag-disable"),expectedVersion:1n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-scheduled-dag",result:"PASS",closed_ui:true,preview_parity:true,original_receipts:true,reload:true}));

   // Empty tenants must not delay a signed Deal/Task effect. Then turn
   // these local-only fixtures into active-rule tenants to cross a real page.
   const prefix="000-w8-cursor-"+suffix+"-";
   const dummyTenants=Array.from({length:51},(_,index)=>prefix+String(index).padStart(3,"0"));
   const cursor=async()=>String((await sql("SELECT tenant FROM crm_activity_automation_schedule_cursor WHERE id=1"))[0]?.tenant??"");
   assert.equal(await cursor(),"","previous fixture traversal must have wrapped");
   await sql("INSERT INTO crm_tenants(id,name) VALUES "+dummyTenants.map(()=>"(?, 'W8 scheduler cursor fixture')").join(","),...dummyTenants);
   const elapsed:number[]=[];
   try {
     const sparseDeal="w8-sparse-deal-"+suffix;
     assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
       ...dealCreationInput(sparseDeal,accountId,contactId),name:"W8 sparse tenant source",precondition:key("sparse-deal")
     })).status,200);
     const sparseRows=()=>sql("SELECT task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",yes,sparseDeal);
     await tick();
     const sparse=(await sparseRows())[0];
     assert.ok(sparse,"empty tenants must not consume a scheduler page");
     assert.equal(sparse.status,"committed");
     assert.equal(sparse.attempt_count,1);
     assert.equal(await cursor(),"");
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(sparse.task_id)))[0]?.n,1);
     // Seed isolated, authorized active rules with no source events. The D1
     // owner triggers create their immutable versions and receipts as usual.
     const placeholders=dummyTenants.map(()=>"?").join(",");
     await sql("INSERT INTO crm_users(email,tenant_id,role,active) SELECT id||'@example.test',id,'admin',1 FROM crm_tenants WHERE id IN ("+placeholders+")",...dummyTenants);
     await sql("INSERT INTO crm_activity_automation_rules(tenant,id,version,trigger,trigger_kind,enabled,task_subject,assignee_email,due_after_seconds,idem_key,idem_digest,request_id,actor) SELECT id,'cursor-fixture',1,'interaction_created','deal_created',1,'Cursor fixture',id||'@example.test',0,'cursor-fixture',lower(hex(zeroblob(32))),'cursor-fixture',id||'@example.test' FROM crm_tenants WHERE id IN ("+placeholders+")",...dummyTenants);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_rule_authority WHERE tenant IN ("+placeholders+")",...dummyTenants))[0]?.n,51);
     const ordered=(await sql("SELECT t.id FROM crm_tenants t WHERE EXISTS(SELECT 1 FROM crm_activity_automation_rules r WHERE r.tenant=t.id AND r.enabled=1) OR EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=t.id AND a.status='pending' AND a.cancel_request_id IS NULL) ORDER BY t.id")).map(row=>String(row.id));
     const targetIndex=ordered.indexOf("tenant-a");
     assert.ok(targetIndex>=51,"target must be beyond the first scheduler page");
     const scaledDeal="w8-cursor-deal-"+suffix;
     assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
       ...dealCreationInput(scaledDeal,accountId,contactId),name:"W8 cursor source",precondition:key("cursor-deal")
     })).status,200);
     const readPhysical=()=>sql("SELECT task_id,status,attempt_count FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",yes,scaledDeal);
     const pageSize=50;
     for(let offset=0;offset<ordered.length;offset+=pageSize){
       const started=performance.now();
       await tick();
       elapsed.push(Math.round(performance.now()-started));
       const end=Math.min(offset+pageSize,ordered.length);
       assert.equal(await cursor(),end===ordered.length?"":ordered[end-1]);
       const rows=await readPhysical();
       if(end<=targetIndex)assert.deepEqual(rows,[],"no effect before its tenant is reached");
       else{
         assert.equal(rows.length,1);assert.equal(rows[0]?.status,"committed");
         assert.equal(rows[0]?.attempt_count,1);
       }
     }
     const persisted=(await readPhysical())[0];
     assert.ok(persisted);
     await tick();
     assert.deepEqual(await readPhysical(),[persisted]);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(persisted.task_id)))[0]?.n,1);
     // A repeat page traversal or a signed read cannot create another effect.
     const auditBefore=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",String(persisted.task_id)))[0]?.n;
     const paged=await collectFixturePages(async pageToken=>{
       const {body}=await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:yes,page:{pageSize:1,pageToken}});
       return {items:body.runs,nextPageToken:body.pageInfo?.nextPageToken};
     });
     // Both the related-owner and scheduled DAG fixtures create real Deals
     // under this Account while the matching rule is enabled.
     const expectedSources=[dealId,relatedDealId,scheduledDeal,sparseDeal,scaledDeal].sort();
     assert.deepEqual(paged.map(run=>run.sourceId).sort(),expectedSources);
     assert.equal(new Set(paged.map(run=>run.sourceEventId)).size,expectedSources.length);
     for(const run of paged){
       assert.equal(run.status,2,run.sourceId);
       assert.equal(run.attemptCount,1n,run.sourceId);
       const receipts=await sql("SELECT original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId);
       assert.equal(receipts.length,1,run.sourceId);
       assert.ok(receipts[0]?.original_request_id,run.sourceId);
     }
     assert.deepEqual(await sparseRows(),[sparse]);
     assert.ok(paged.some(run=>run.taskId===persisted.task_id));
     assert.equal((await fixtureRpc(dispatch,automation.listAutomationRuns,tenantB,{ruleId:yes,page:{pageSize:1}})).body.runs.length,0);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",String(persisted.task_id)))[0]?.n,auditBefore);
     console.log(JSON.stringify({event:"crm.native-w8-automation-tenant-continuation",result:"PASS",
       tenants:ordered.length,batch:pageSize,ticks:elapsed.length,elapsed_ms:elapsed,
       empty_tenants_skipped:true,sparse_effect_once:true,later_tenant_effect_once:true,filtered_pagination:true,read_only:true,tenant_isolation:true}));
   } finally {
     // Empty tenants do not consume scheduler pages (proved above). Keep
     // their parent rows and immutable audit; remove only executable fixtures.
     // The whole local D1 is disposed by the harness, not by deleting history.
     const placeholders=dummyTenants.map(()=>"?").join(",");
     const fixtureAudit=()=>sql("SELECT id,tenant_id,action,subject_id,created_at,request_id,actor FROM crm_audit WHERE tenant_id IN ("+placeholders+") ORDER BY id",...dummyTenants);
     const retainedAudit=await fixtureAudit();
     await sql("DELETE FROM crm_activity_automation_rule_receipts WHERE tenant IN ("+placeholders+")",...dummyTenants);
     await sql("DELETE FROM crm_activity_automation_rule_versions WHERE tenant IN ("+placeholders+")",...dummyTenants);
     await sql("DELETE FROM crm_activity_automation_rules WHERE tenant IN ("+placeholders+")",...dummyTenants);
     await sql("DELETE FROM crm_users WHERE tenant_id IN ("+placeholders+")",...dummyTenants);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_tenants WHERE id IN ("+placeholders+")",...dummyTenants))[0]?.n,dummyTenants.length);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_rules WHERE tenant IN ("+placeholders+")",...dummyTenants))[0]?.n,0);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant IN ("+placeholders+")",...dummyTenants))[0]?.n,0);
     assert.deepEqual(await fixtureAudit(),retainedAudit);
   }
   // The next actual Cron wraps the cursor with only inert, audited tenants left.
   await tick();
   assert.equal(await cursor(),"");
   for(const [ruleId,textOperand,label] of [[yes,accountId,"yes"],[no,"different-account","no"]] as const){
     assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
       ...baseRule,ruleId,enabled:false,conditions:{anyOf:[{allOf:[{...predicate,textOperand}]}]},
       precondition:{...key("disable-"+label),expectedVersion:1n}
     })).status,200);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,trigger:1,ruleId:unknownRule,enabled:false,conditions:{anyOf:[{allOf:[{field:2,operator:1,textOperand:dealId,negate:true}]}]},
     precondition:{...key("disable-unknown"),expectedVersion:1n}
   })).status,200);
 })();

 // P303: the existing scheduler calls the original Sales owner. A manual
 // CAS winner must not be overwritten by the immutable source revision.
 await (async function verifyAutomaticStageMove(){
   const suffix=randomUUID(),ruleId="w10-p303-"+suffix,pipelineId="p303-pipeline-"+suffix;
   const good="p303-good-"+suffix,stale="p303-stale-"+suffix;
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"p303-"+label+"-"+suffix,...(expectedVersion===undefined?{}:{expectedVersion})});
   const sales=DealService.method;
   await fixtureRpc(dispatch,sales.createPipeline,admin,{
     pipelineId,name:"P303 original Sales",stages:[{stageId:"lead",name:"Lead",probabilityBasisPoints:1000},
       {stageId:"qualified",name:"Qualified",probabilityBasisPoints:5000}],precondition:key("pipeline")
   });
   const action={kind:5,key:"advance",dependsOn:[],subject:"",advanceStage:{pipelineId,stageId:"qualified"}};
   const rule={ruleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,omitPrimaryTask:true,
     taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",draftActions:[action],
     conditions:{anyOf:[good,stale].map(dealId=>({allOf:[{field:AutomationConditionField.DEAL_ID,
       operator:AutomationConditionOperator.EQUAL,textOperand:dealId}]}))}};
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{baseVersion:0n,candidate:{...rule,trigger:AutomationTrigger.INTERACTION_CREATED}})).status,400);
   const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key("publish")})).body.rule;
   assert.equal(published?.draftActions[0]?.kind,5);
   assert.equal(published?.draftActions[0]?.advanceStage?.stageId,"qualified");
   for(const [id,label] of [[good,"good"],[stale,"stale"]] as const){
     await fixtureRpc(dispatch,sales.createDeal,admin,{...dealCreationInput(id,accountId,contactId),
       stage:{pipelineId,stageId:"lead"},precondition:key(label)});
   }
   const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,deal:{dealId:good,accountId,sourceVersion:1n}})).body;
   assert.equal(preview.hypotheticalEffects.length,1);
   assert.equal(preview.hypotheticalEffects[0]?.resourceId,good);
   assert.equal(preview.hypotheticalEffects[0]?.expectedResourceVersion,1n);
   assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.sales.v2.DealService/AdvanceStage");
   const manual=(await fixtureRpc(dispatch,sales.advanceStage,admin,{dealId:stale,targetStage:{pipelineId,stageId:"qualified"},targetStatus:1,precondition:key("manual",1n)})).body;
   assert.equal(manual.deal?.version,2n);
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   await tick();await tick();
   const runs=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:10}})).body.runs;
   const done=runs.find(run=>run.sourceRecordId===good),conflict=runs.find(run=>run.sourceRecordId===stale);
   assert.ok(done&&conflict);assert.equal(done.status,AutomationRunStatus.COMMITTED);
   assert.notEqual(conflict.status,AutomationRunStatus.COMMITTED);
   const effect=done.actionEvidence[0];assert.ok(effect?.confirmedRequestId);
   assert.equal(effect.kind,5);assert.equal(effect.resourceId,good);assert.equal(effect.expectedResourceVersion,1n);
   assert.equal(effect.advanceStage?.stageId,"qualified");
   assert.equal(effect.taskId,preview.hypotheticalEffects[0]?.taskId);
   assert.equal(conflict.actionEvidence[0]?.receiptObserved,false);
   const goodDeal=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:good})).body.deal;
   assert.equal(goodDeal?.stage?.stageId,"qualified");assert.equal(goodDeal?.version,2n);
   assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:stale})).body.deal?.version,2n);
   const receipts=()=>sql("SELECT e.deal_id,e.deal_version,e.actor,e.request_id,r.key,r.digest FROM crm_sales_deal_events e JOIN crm_sales_deal_receipts r ON r.tenant=e.tenant AND r.original_request_id=e.request_id WHERE e.tenant=? AND e.deal_id IN (?,?) AND e.action='moved' ORDER BY e.deal_id","tenant-a",good,stale);
   const before=await receipts();assert.equal(before.length,2);
   assert.equal(before.find(row=>row.deal_id===good)?.key,effect.taskId);
   assert.equal(before.find(row=>row.deal_id===good)?.request_id,effect.confirmedRequestId);
   assert.equal(before.find(row=>row.deal_id===good)?.actor,"service:crm-automation");
   assert.equal(before.find(row=>row.deal_id===stale)?.request_id,manual.receipt?.requestId);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id IN (?,?,?)","tenant-a",done.taskId,effect.taskId,conflict.taskId),[]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=? AND action='sales_deals.advance'","tenant-a",good,effect.confirmedRequestId))[0]?.n,1);
   await reloadAutomationWorker();await tick();await tick();
   assert.deepEqual(await receipts(),before);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:key("disable",1n)})).status,200);
   console.log(JSON.stringify({event:"crm.wave10.p303-owner-stage",result:"PASS",original_sales_owner:true,pinned_source_cas:true,original_receipt:true,no_implicit_task:true,manual_winner_preserved:true,reload:true}));
 })();

 // Original immutable Sales lifecycle events, with old/new field operands.
 // Every owner revision is a separate source even for the same Deal.
 await (async function dealLifecycle() {
   const suffix=randomUUID(),ruleId="w8-change-rule-"+suffix,dealId="w8-change-deal-"+suffix;
   const person="w8-change-person-"+suffix+"@example.test";
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w8-change-"+label+"-"+suffix,
     ...(expectedVersion===undefined?{}:{expectedVersion})});
   const sales=DealService.method;
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("person")
   })).status,200);
   const teamId="w10-change-team-"+suffix;
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,{
     teamId,name:teamId,roster:{memberEmails:[person]},precondition:key("team")
   })).status,200);
   const pipelineId="w8-change-pipeline-"+suffix;
   assert.equal((await fixtureRpc(dispatch,sales.createPipeline,admin,{
     pipelineId,name:"W8 changes",stages:[{stageId:"lead",name:"Lead",probabilityBasisPoints:1000},
       {stageId:"qualified",name:"Qualified",probabilityBasisPoints:5000}],precondition:key("pipeline")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,sales.createDeal,admin,{
     ...dealCreationInput(dealId,accountId,contactId),stage:{pipelineId,stageId:"lead",ordinal:1},
     precondition:key("deal")
   })).status,200);
   const put={ruleId,trigger:4,enabled:true,taskSubject:"W8 immutable deal change",taskPriority:TaskPriority.LOW,ownerTeamId:teamId,dueAfterSeconds:0n,
     conditions:{anyOf:[{allOf:[{field:4,operator:1,textOperand:"moved"},
       {field:5,operator:1,textOperand:"lead"},{field:6,operator:1,textOperand:"qualified"}]},
       {allOf:[{field:4,operator:1,textOperand:"closed"},{field:7,operator:1,textOperand:"open"},
         {field:8,operator:1,textOperand:"lost"}]},
       {allOf:[{field:4,operator:1,textOperand:"reopened"},{field:7,operator:1,textOperand:"lost"},
         {field:8,operator:1,textOperand:"open"}]}]},
     precondition:key("rule")};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...put,trigger:3,precondition:key("invalid-source")
   })).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...put,conditions:{anyOf:[{allOf:[{field:4,operator:1,textOperand:"invented"}]}]},precondition:key("invalid-action")
   })).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...put,assigneeEmail:person,precondition:key("mixed-owner")})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...put,ownerTeamId:"missing-"+suffix,precondition:key("missing-team")})).status,400);
   for(const action of ["deleted","restored"]){
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
       ...put,conditions:{anyOf:[{allOf:[{field:4,operator:1,textOperand:action}]}]},precondition:key("unsupported-"+action)
     })).status,400);
   }
   const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,put);
   assert.equal(published.status,200,formatRpcFailure(published));assert.equal(published.body.rule?.trigger,4);
   const updateRuleId="w10-deal-update-"+suffix;
   const updateRule={...put,ruleId:updateRuleId,conditions:{anyOf:[{allOf:[
     {field:AutomationConditionField.DEAL_ID,operator:AutomationConditionOperator.EQUAL,textOperand:dealId},
     {field:AutomationConditionField.DEAL_EVENT_ACTION,operator:AutomationConditionOperator.EQUAL,textOperand:"updated"}
   ]}]},precondition:key("update-rule")};
   const updatePublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,updateRule);
   assert.equal(updatePublished.status,200,formatRpcFailure(updatePublished));
   const changeGraphId="w10-deal-change-graph-"+suffix;
   // Draft candidates carry no nested write precondition: the outer
   // SaveAutomationDraft request owns its independent idempotency key.
   const {precondition: _changePutPrecondition,...changeGraphBase}=put;
   const changeGraph={...changeGraphBase,ruleId:changeGraphId,draftActions:[
     {key:"a-review",dependsOn:["primary"],subject:"Review transition "+suffix,priority:3},
     {key:"b-follow-up",dependsOn:["primary","a-review"],subject:"Follow up transition "+suffix}
   ]};
   const graphSaved=await fixtureRpc(dispatch,automation.saveAutomationDraft,admin,{
     candidate:changeGraph,baseVersion:0n,precondition:key("change-graph-save")
   });
   assert.equal(graphSaved.status,200,formatRpcFailure(graphSaved));
   const graphPublished=await fixtureRpc(dispatch,automation.publishAutomationDraft,admin,{
     ruleId:changeGraphId,draftVersion:1n,precondition:key("change-graph-publish")
   });
   assert.equal(graphPublished.status,200,formatRpcFailure(graphPublished));
   const graphRuns=async()=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:changeGraphId,page:{pageSize:25}})).body.runs;
   const graphPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId:changeGraphId,version:1n,deal:{dealId,accountId,sourceVersion:2n,
       change:{action:"moved",previousStageId:"lead",stageId:"qualified",previousStatus:"open",status:"open"}}
   });
   assert.equal(graphPreview.status,200,formatRpcFailure(graphPreview));
   assert.equal(graphPreview.body.hypotheticalEffects.length,3);
   assert.equal(published.body.rule?.ownerTeamId,teamId);assert.equal(published.body.rule?.assigneeEmail,"");
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,put)).body.receipt?.replayed,true);
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   const list=async()=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:25}})).body.runs;
   await tick();assert.deepEqual(await list(),[],"creation before publication must not be consumed");
   assert.deepEqual(await graphRuns(),[]);
   const move=async(stageId:string,version:bigint,label:string)=>{
     const input={dealId,targetStage:{pipelineId,stageId},targetStatus:1,precondition:key(label,version)};
     const saved=await fixtureRpc(dispatch,sales.advanceStage,admin,input);
     assert.equal(saved.status,200,formatRpcFailure(saved));
     assert.equal((await fixtureRpc(dispatch,sales.advanceStage,admin,input)).body.receipt?.replayed,true);
   };
   await move("qualified",1n,"first");
   // A later original update is already committed before Cron reads the
   // first event. Its mutable current state must not replace the first facts.
   assert.equal((await fixtureRpc(dispatch,sales.updateDeal,admin,{
     dealId,name:{operation:{case:"set",value:"Changed name after move"}},precondition:key("edit",2n)
   })).status,200);
   const closeInput={dealId,outcome:3,reasonCode:"w8.cancelled",precondition:key("close",3n)};
   assert.equal((await fixtureRpc(dispatch,sales.closeDeal,admin,closeInput)).status,200);
   assert.equal((await fixtureRpc(dispatch,sales.closeDeal,admin,closeInput)).body.receipt?.replayed,true);
   const reopenInput={dealId,reasonCode:"w8.revisit",precondition:key("reopen",4n)};
   assert.equal((await fixtureRpc(dispatch,sales.reopenDeal,admin,reopenInput)).status,200);
   assert.equal((await fixtureRpc(dispatch,sales.reopenDeal,admin,reopenInput)).body.receipt?.replayed,true);
   await tick();await tick();
   const runs=await list();
   assert.equal(runs.length,4);
   const first=runs.find(run=>run.sourceVersion===2n),edit=runs.find(run=>run.sourceVersion===3n);
   const closed=runs.find(run=>run.sourceVersion===4n),reopened=runs.find(run=>run.sourceVersion===5n);
   assert.ok(first&&edit&&closed&&reopened);
   assert.equal(closed.sourceDealAction,"closed");assert.equal(closed.status,2);
   assert.equal(reopened.sourceDealAction,"reopened");assert.equal(reopened.status,2);
   assert.equal(new Set(runs.map(run=>run.sourceEventId)).size,4);
   assert.equal(new Set(runs.map(run=>run.taskId)).size,4);
   for(const run of [closed,reopened]){
     assert.equal(run.sourceRecordId,dealId);assert.equal(run.attemptCount,1n);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId))[0]?.n,1);
   }
   assert.equal(first.status,2);assert.equal(first.sourceType,4);assert.equal(first.sourceRecordId,dealId);
   assert.equal(first.sourceDealAction,"moved");
   const teamTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:first.taskId})).body.task;
   assert.equal(teamTask?.priority,TaskPriority.LOW);
   assert.deepEqual(teamTask?.owner?.owner,{case:"teamId",value:teamId});
   assert.equal((await sql("SELECT json_extract(state,'$.owner.team_id') owner FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",first.taskId))[0]?.owner,teamId);
   assert.equal(edit.disposition,13);assert.equal(edit.attemptCount,0n);
   assert.equal(edit.sourceRecordId,dealId);assert.equal(edit.sourceDealAction,"updated");
   const originalEvents=await fixtureRpc(dispatch,sales.listDealEvents,viewer,{dealId,page:{pageSize:25}});
   assert.equal(originalEvents.status,200,formatRpcFailure(originalEvents));
   assert.deepEqual(originalEvents.body.events.map(event=>[event.dealVersion,event.kind] as const).sort((a,b)=>Number(a[0])-Number(b[0])),[
     [1n,DealEventKind.CREATED],[2n,DealEventKind.MOVED],[3n,DealEventKind.UPDATED],
     [4n,DealEventKind.CLOSED],[5n,DealEventKind.REOPENED]
   ]);
   const updateRuns=async()=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:updateRuleId,page:{pageSize:25}})).body.runs;
   const updateHistory=await updateRuns();
   assert.equal(updateHistory.length,4);
   const updateMatches=updateHistory.filter(run=>run.status===AutomationRunStatus.COMMITTED);
   assert.equal(updateMatches.length,1);
   const updated=updateMatches[0]!;
   assert.equal(updated.sourceRecordId,dealId);assert.equal(updated.sourceVersion,3n);
   assert.equal(updated.sourceDealAction,"updated");assert.equal(updated.sourceId,edit.sourceId);
   assert.equal(updated.attemptCount,1n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",updated.taskId))[0]?.n,1);
   for(const run of updateHistory.filter(run=>run.taskId!==updated.taskId)){
     assert.equal(run.attemptCount,0n);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId))[0]?.n,0);
   }
   assert.notEqual(first.sourceEventId,edit.sourceEventId);assert.notEqual(first.sourceId,edit.sourceId);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{
     ruleId,sourceType:4,sourceId:first.sourceId,expectedRuleVersion:1n
   })).body.run?.taskId,first.taskId);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{
     ruleId,sourceType:4,sourceId:first.sourceId,expectedRuleVersion:1n
   })).status,404);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",first.taskId))[0]?.n,1);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",edit.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...put,enabled:false,precondition:key("disable",1n)
   })).status,200);
   const graphActual=await graphRuns();
   assert.equal(graphActual.length,4);
   const graphFirst=graphActual.find(run=>run.sourceVersion===2n);
   assert.ok(graphFirst);assert.equal(graphFirst.status,2);
   assert.deepEqual(graphFirst.actionEvidence.map(node=>node.taskId),graphPreview.body.hypotheticalEffects.map(node=>node.taskId));
   assert.deepEqual(graphFirst.actionEvidence.map(node=>node.dependsOnTaskIds),graphPreview.body.hypotheticalEffects.map(node=>node.dependsOnTaskIds));
   const unmatched=graphActual.find(run=>run.sourceVersion===3n);
   assert.ok(unmatched);assert.equal(unmatched.attemptCount,0n);assert.deepEqual(unmatched.actionEvidence,[]);
   const committed=graphActual.filter(run=>run.status===2);
   assert.equal(committed.length,3);
   assert.equal(new Set(committed.flatMap(run=>run.actionEvidence.map(node=>node.taskId))).size,9);
   for(const run of committed){
     assert.equal(run.sourceRecordId,dealId);assert.equal(run.actionEvidence.length,3);
     for(const node of run.actionEvidence){
       const rows=await sql("SELECT r.original_request_id,t.actor,json_extract(t.state,'$.owner.team_id') owner FROM crm_activity_task_receipts r JOIN crm_activity_task_records t ON t.tenant=r.tenant AND t.id=r.key WHERE r.tenant=? AND r.key=?","tenant-a",node.taskId);
       assert.deepEqual(rows,[{original_request_id:node.confirmedRequestId,actor:"service:crm-automation",owner:teamId}]);
     }
   }
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,{
     ruleId:changeGraphId,sourceType:4,sourceId:graphFirst.sourceId,expectedRuleVersion:1n
   })).status,404);
   await reloadAutomationWorker();await tick();assert.deepEqual(await graphRuns(),graphActual);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...changeGraph,enabled:false,precondition:key("change-graph-disable",1n)
   })).status,200);
   assert.deepEqual(await updateRuns(),updateHistory);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...updateRule,enabled:false,precondition:key("update-rule-disable",1n)
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-record-lifecycle",result:"PASS",original_sales_events:true,update_effect_once:true,nonmatching_zero_effects:true,unsupported_delete_restore_denied:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-w10-deal-change-graph",result:"PASS",immutable_source_versions:true,preview_parity:true,team_owner:true,original_receipts:true,no_unmatched_effect:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-w8-deal-lifecycle",result:"PASS",original_events:true,
     old_new_fields:true,closed_reopened_status:true,distinct_event_revisions:true,duplicate_event_once:true,foreign_event_denied:true}));
 })();

 // A distinct native schedule consumes UTC occurrences, not Deal events.
 await (async function nativeSchedule() {
   const suffix=randomUUID(),ruleId="w8-schedule-"+suffix;
   const key=(label:string)=>({idempotencyKey:"w8-schedule-"+label+"-"+suffix});
   const start=Date.now()+120_000;
   const put={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
     taskSubject:"W8 schedule "+suffix,assigneeEmail:"native-a@example.test",dueAfterSeconds:0n,
     scheduleAccountId:accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:60n,
     precondition:key("publish")};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,put)).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...put,scheduleAccountId:"missing-account",precondition:key("missing")
   })).status,400);
   const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,put);
   assert.equal(published.status,200,formatRpcFailure(published));
   assert.equal(published.body.rule?.scheduleStartMillis,BigInt(start));
   const occurrence=new Date(start);
   const weekday=BigInt(occurrence.getUTCDay()||7),hour=BigInt(occurrence.getUTCHours());
   const scheduleConditions={anyOf:[{allOf:[
     {field:33,operator:1,integerOperand:weekday},
     {field:34,operator:1,integerOperand:hour}
   ]}]};
   const once={...put,ruleId:"w8-once-"+suffix,scheduleIntervalSeconds:0n,conditions:scheduleConditions,draftActions:[{key:"review",dependsOn:["primary"],subject:"Review "+suffix,priority:3},{key:"follow-up",dependsOn:["primary","review"],subject:"Follow up "+suffix}],precondition:key("once")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,once)).status,200);
   const skippedTime={...put,ruleId:"w10-skipped-time-"+suffix,scheduleIntervalSeconds:0n,
     conditions:{anyOf:[{allOf:[{field:34,operator:1,integerOperand:(hour+1n)%24n}]}]},precondition:key("skipped-time")};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,skippedTime)).status,200);
   const zonedStart=Math.ceil(start/1000)*1000;
   const civil=new Date(zonedStart+9*3_600_000);
   const zoned={...put,ruleId:"w10-zoned-time-"+suffix,scheduleStartMillis:0n,scheduleIntervalSeconds:0n,
     scheduleCalendarFrequency:1,scheduleCalendarInterval:1n,scheduleCalendarCount:1n,
     scheduleTimezone:"Asia/Tokyo",scheduleLocalStart:civil.toISOString().slice(0,19),
     conditions:{anyOf:[{allOf:[
       {field:35,operator:1,integerOperand:BigInt(civil.getUTCDay()||7)},
       {field:36,operator:1,integerOperand:BigInt(civil.getUTCHours())},
       {field:34,operator:1,integerOperand:BigInt(new Date(zonedStart).getUTCHours())}
     ]}]},precondition:key("zoned-time")};
   const zonedPublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,zoned);
   assert.equal(zonedPublished.status,200,formatRpcFailure(zonedPublished));
   assert.equal(zonedPublished.body.rule?.scheduleStartMillis,BigInt(zonedStart));
   // Exercise the same original calendar generator over a DST transition,
   // without publishing this draft or advancing the real scheduler clock.
   const {precondition: _zonedPrecondition,...zonedDraft}=zoned;
   const {precondition: _putPrecondition,...putDraft}=put;
   const {precondition: _oncePrecondition,...onceDraft}=once;
   const dstRule={...zonedDraft,ruleId:"w10-dst-"+suffix,scheduleCalendarCount:2n,
     scheduleTimezone:"Europe/Warsaw",scheduleLocalStart:"2027-03-27T08:00:00",
     conditions:{anyOf:[
       {allOf:[{field:35,operator:1,integerOperand:6n},{field:36,operator:1,integerOperand:8n},{field:34,operator:1,integerOperand:7n}]},
       {allOf:[{field:35,operator:1,integerOperand:7n},{field:36,operator:1,integerOperand:8n},{field:34,operator:1,integerOperand:6n}]}
     ]}};
   for(const [iso,expected] of [
     ["2027-03-27T07:00:00Z",[[1,1,1],[2,1,2]]],
     ["2027-03-28T06:00:00Z",[[2,1,2],[1,1,1]]]
   ] as const){
     const result=await fixtureRpc(dispatch,automation.simulateAutomationRule,admin,{
       ruleId:dstRule.ruleId,version:0n,draft:dstRule,scheduleOccurrenceMillis:BigInt(Date.parse(iso))
     });
     assert.equal(result.status,200,formatRpcFailure(result));
     assert.equal(result.body.actionPlanned,true);
     assert.deepEqual(result.body.conditionEvidence.map(group=>group.predicateOutcomes),expected);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",result.body.taskId))[0]?.n,0);
   }
   assert.deepEqual(await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a",dstRule.ruleId),[]);
   assert.deepEqual(await sql("SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",dstRule.ruleId),[]);
   assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{
     baseVersion:0n,candidate:{...putDraft,ruleId:"invalid-zone-"+suffix,conditions:zoned.conditions}
   })).status,400);
   for(const [field,value] of [[33,0n],[34,24n],[35,0n],[36,24n]] as const){
     const invalid={...onceDraft,ruleId:"invalid-time-"+suffix,conditions:{anyOf:[{allOf:[{field,operator:1,integerOperand:value}]}]}};
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{baseVersion:0n,candidate:invalid})).status,400);
   }
   // Real autonomous owner operations: explicit Create -> ScheduleReminder -> Complete.
   const work={...put,ruleId:"w10-task-work-"+suffix,scheduleIntervalSeconds:0n,omitPrimaryTask:true,dueAfterSeconds:3600n,
     draftActions:[
       {key:"prepare",kind:1,dependsOn:[],subject:"Owner work "+suffix},
       {key:"remind",kind:3,targetActionKey:"prepare",dependsOn:["prepare"],subject:"",reminderAfterSeconds:600n},
       {key:"finish",kind:4,targetActionKey:"prepare",dependsOn:["remind"],subject:""}
     ],precondition:key("task-work")};
   for(const invalid of [
     {...work,draftActions:work.draftActions.map(node=>node.key==="remind"?{...node,reminderAfterSeconds:0n}:node)},
     {...work,draftActions:work.draftActions.map(node=>node.key==="finish"?{...node,subject:"Forbidden patch"}:node)},
     {...work,draftActions:work.draftActions.map(node=>node.key==="finish"?{...node,dependsOn:["prepare"]}:node)}
   ])assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
   // A selected Task is neither the source event nor a graph-created Task.
   const selectedTaskId="w10-selected-"+suffix;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId:selectedTaskId,accountId,subject:"Existing task "+suffix,description:"Existing notes",
     priority:TaskPriority.NORMAL,assigneeEmail:"native-a@example.test",precondition:key("selected-task")
   })).status,200);
   const target={taskId:selectedTaskId,version:1n};
   // A rootless graph of mutations never uses the template assignee.
   // An unrelated inactive/nonexistent template assignee must not block it.
   const selected={...work,ruleId:"w10-selected-rule-"+suffix,assigneeEmail:"unused-template@example.test",
     draftActions:[
       {key:"edit",kind:2,existingTask:target,dependsOn:[],subject:"Updated existing task"},
       {key:"remind",kind:3,existingTask:target,dependsOn:["edit"],subject:"",reminderAfterSeconds:600n},
       {key:"finish",kind:4,existingTask:target,dependsOn:["remind"],subject:""}
     ],precondition:key("selected-rule")};
   for(const invalid of [
     {...selected,draftActions:selected.draftActions.map(node=>({...node,existingTask:{...target,version:99n}}))},
     {...selected,draftActions:selected.draftActions.map(node=>node.key==="finish"?{...node,dependsOn:["edit"]}:node)},
     {...selected,draftActions:[...selected.draftActions,{key:"late-reminder",kind:3,existingTask:target,dependsOn:["finish"],subject:"",reminderAfterSeconds:600n}]},
     {...selected,draftActions:[...selected.draftActions,{key:"finish-again",kind:4,existingTask:target,dependsOn:["finish"],subject:""}]},
     {...selected,draftActions:selected.draftActions.map(node=>node.key==="edit"?{...node,targetActionKey:"source-task"}:node)},
     {...selected,trigger:AutomationTrigger.INTERACTION_CREATED,scheduleAccountId:"",scheduleStartMillis:0n}
   ])assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n})).status,400);
   // The same missing assignee is still rejected if an actual creation inherits it.
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
     ...work,ruleId:"w10-missing-inherited-owner-"+suffix,assigneeEmail:selected.assigneeEmail,precondition:key("missing-inherited-owner")
   })).status,400);
   const selectedPublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,selected);
   assert.equal(selectedPublished.status,200,formatRpcFailure(selectedPublished));
   const selectedPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:selected.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)});
   assert.equal(selectedPreview.status,200,formatRpcFailure(selectedPreview));
   assert.deepEqual(selectedPreview.body.hypotheticalEffects.map(node=>node.resourceId),[selectedTaskId,selectedTaskId,selectedTaskId]);
   assert.deepEqual(selectedPreview.body.hypotheticalEffects.map(node=>node.expectedResourceVersion),[1n,2n,3n]);
   assert.deepEqual(selectedPreview.body.hypotheticalEffects.map(node=>node.subject),["Updated existing task","Updated existing task","Updated existing task"]);
   assert.equal((await sql("SELECT version FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedTaskId))[0]?.version,1);
   const workPublished=await fixtureRpc(dispatch,automation.putAutomationRule,admin,work);
   assert.equal(workPublished.status,200,formatRpcFailure(workPublished));
   const workPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:work.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)});
   assert.equal(workPreview.status,200,formatRpcFailure(workPreview));
   assert.deepEqual(workPreview.body.hypotheticalEffects.map(node=>node.kind),[1,3,4]);
   assert.deepEqual(workPreview.body.hypotheticalEffects.map(node=>node.expectedResourceVersion),[0n,1n,2n]);
   assert.deepEqual(workPreview.body.hypotheticalEffects.map(node=>node.reminderAfterSeconds),[0n,600n,0n]);
   const tick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   const rows=(id:string)=>sql("SELECT source_schedule_millis,task_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_schedule_millis","tenant-a",id);
   const previewSchedule=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)
   });
   const previewOffSeries=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start+1)
   });
   assert.equal(previewSchedule.status,200);assert.equal(previewSchedule.body.actionPlanned,true);
   assert.equal(previewOffSeries.status,200);assert.equal(previewOffSeries.body.actionPlanned,false);
   assert.deepEqual(await rows(ruleId),[]);
   await tick(start-1);assert.deepEqual(await rows(ruleId),[]);assert.deepEqual(await rows(once.ruleId),[]);
   const workspace=(await fixtureRpc(dispatch,member.getWorkspaceSettings,admin,{})).body.settings;
   assert.ok(workspace?.values);
   const paused=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,{
     values:{...workspace.values,automationPaused:true},precondition:{...key("pause"),expectedVersion:workspace.version}
   });
   assert.equal(paused.status,200,formatRpcFailure(paused));
   await tick(start);
   for(const id of [ruleId,once.ruleId,selected.ruleId,work.ruleId])assert.deepEqual(await rows(id),[]);
   assert.equal((await sql("SELECT version FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedTaskId))[0]?.version,1);
   const resumed=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,{
     values:workspace.values,precondition:{...key("resume"),expectedVersion:workspace.version+1n}
   });
   assert.equal(resumed.status,200,formatRpcFailure(resumed));
   console.log(JSON.stringify({event:"crm.native-w10-module-schedule-pause",result:"PASS",no_new_runs:true,no_owner_mutation:true,restored:true}));
   await Promise.all([tick(start),tick(start)]);await tick(start);
   assert.deepEqual((await rows(ruleId)).map(row=>row.source_schedule_millis),[start]);
   assert.deepEqual((await rows(once.ruleId)).map(row=>row.source_schedule_millis),[start]);
   await reloadAutomationWorker();
   await tick(start+180_000);await tick(start+180_000);await tick(start+180_000);await tick(start+180_000);
   const runs=await rows(ruleId);
   assert.deepEqual(runs.map(row=>row.source_schedule_millis),[start,start+60_000,start+120_000,start+180_000]);
   assert.equal((await rows(once.ruleId)).length,1);
   const zonedPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:zoned.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(zonedStart)});
   const zonedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:zoned.ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+zonedStart,expectedRuleVersion:1n})).body.run;
   assert.ok(zonedRun);assert.equal(zonedRun.status,2);
   assert.equal(zonedPreview.body.actionPlanned,true);
   assert.deepEqual(zonedRun.conditionEvidence,zonedPreview.body.conditionEvidence);
   assert.deepEqual(zonedRun.conditionEvidence.map(group=>group.predicateOutcomes),[[1,1,1]]);
   assert.equal(zonedRun.taskId,zonedPreview.body.taskId);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",zonedRun.taskId))[0]?.n,1);
   assert.equal((await rows(zoned.ruleId)).length,1);
   const selectedRead={ruleId:selected.ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n};
   const selectedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,selectedRead)).body.run;
   assert.ok(selectedRun);assert.equal(selectedRun.status,2);assert.equal(selectedRun.omitPrimaryTask,true);
   assert.deepEqual(selectedRun.actionEvidence.map(node=>node.taskId),selectedPreview.body.hypotheticalEffects.map(node=>node.taskId));
   assert.deepEqual(selectedRun.actionEvidence.map(node=>node.expectedResourceVersion),[1n,2n,3n]);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedRun.taskId),[]);
   const [selectedRecord]=await sql("SELECT state,version,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedTaskId);
   assert.equal(selectedRecord?.version,4);
   const selectedState=JSON.parse(String(selectedRecord?.state));
   assert.equal(selectedState.subject,"Updated existing task");
   assert.equal(selectedState.description,"Existing notes");
   assert.equal(selectedState.status,"completed");
   assert.equal(selectedState.reminder_at_unix_nanos??null,null);
   assert.equal(selectedRecord?.actor,"service:crm-automation");
   // A selected completed revision cannot receive a reminder or completion
   // even in a fresh rule. The original owner revision remains unchanged.
   for(const kind of [3,4]){
     const invalid={...selected,ruleId:"w10-closed-"+kind+"-"+suffix,
       draftActions:[{key:"closed",kind,existingTask:{taskId:selectedTaskId,version:4n},dependsOn:[],subject:"",
         ...(kind===3?{reminderAfterSeconds:600n}:{})}],precondition:key("closed-"+kind)};
     const denied=await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate:invalid,baseVersion:0n});
     assert.equal(denied.status,400);
   }
   assert.deepEqual(await sql("SELECT state,version,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedTaskId),[selectedRecord]);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,selectedRead)).status,404);
   const workRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId:work.ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n})).body.run;
   assert.ok(workRun);assert.equal(workRun.status,2);assert.equal(workRun.omitPrimaryTask,true);
   const workEffects=workRun.actionEvidence;
   assert.deepEqual(workEffects.map(node=>node.taskId),workPreview.body.hypotheticalEffects.map(node=>node.taskId));
   assert.deepEqual(workEffects.map(node=>node.kind),[1,3,4]);
   assert.deepEqual(workEffects.map(node=>node.expectedResourceVersion),[0n,1n,2n]);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",workRun.taskId),[]);
   const workTaskId=workEffects[0]!.resourceId;
   const receipts=await sql("SELECT i.action_kind,r.state,r.original_request_id FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key WHERE a.tenant=? AND a.rule_id=? ORDER BY i.action_number","tenant-a",work.ruleId);
   assert.deepEqual(receipts.map(row=>row.action_kind),["create_task","schedule_reminder","complete_task"]);
   assert.deepEqual(receipts.map(row=>row.original_request_id),workEffects.map(node=>node.confirmedRequestId));
   const states=receipts.map(row=>JSON.parse(String(row.state)));
   assert.deepEqual(states.map(state=>[state.task_id,state.version,state.status]),[[workTaskId,1,"open"],[workTaskId,2,"open"],[workTaskId,3,"completed"]]);
   assert.ok(states[1].reminder_at_unix_nanos>states[1].updated_at_unix_nanos);
   assert.ok(states[1].reminder_at_unix_nanos<=states[1].due_at_unix_nanos);
   assert.equal(states[2].reminder_at_unix_nanos??null,null);
   const audits=await sql("SELECT action,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action IN ('activity_tasks.reminder_scheduled','activity_tasks.complete') ORDER BY rowid","tenant-a",workTaskId);
   assert.deepEqual(audits.map(row=>[row.action,row.actor]),[["activity_tasks.reminder_scheduled","service:crm-automation"],["activity_tasks.complete","service:crm-automation"]]);
   await reloadAutomationWorker();await tick(start+180_000);
   assert.deepEqual(await rows(work.ruleId),[{source_schedule_millis:start,task_id:workRun.taskId,status:"committed"}]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?","tenant-a",workTaskId))[0]?.n,3);
   console.log(JSON.stringify({event:"crm.native-w10-task-owner-work",result:"PASS",explicit_graph:true,original_reminder_complete_receipts:true,service_actor:true,exact_cas:true,no_implicit_task:true,reload:true}));
   for(const row of [...runs,...await rows(once.ruleId)]){
     assert.equal(row.status,"committed");
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,1);
   }
   const read={ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n};
   const saved=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read);
   assert.equal(saved.body.run?.sourceType,AutomationTrigger.SCHEDULE_DUE);
   assert.equal(saved.body.run?.sourceVersion,BigInt(start));
   assert.equal(saved.body.run?.taskId,previewSchedule.body.taskId);
   const oncePreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:once.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)});
   const onceRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,ruleId:once.ruleId})).body.run;
   assert.ok(onceRun);assert.equal(onceRun.status,2);assert.equal(onceRun.actionEvidence.length,3);
   assert.equal(oncePreview.body.actionPlanned,true);
   assert.deepEqual(onceRun.conditionEvidence,oncePreview.body.conditionEvidence);
   assert.deepEqual(onceRun.conditionEvidence.map(group=>group.predicateOutcomes),[[1,1]]);
   const skippedPreview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:skippedTime.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)});
   const skippedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,ruleId:skippedTime.ruleId})).body.run;
   assert.ok(skippedRun);assert.equal(skippedRun.status,4);assert.equal(skippedRun.attemptCount,0n);
   assert.equal(skippedPreview.body.actionPlanned,false);
   assert.deepEqual(skippedRun.conditionEvidence,skippedPreview.body.conditionEvidence);
   assert.deepEqual(skippedRun.conditionEvidence.map(group=>group.predicateOutcomes),[[2]]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",skippedRun.taskId))[0]?.n,0);
   assert.equal((await rows(skippedTime.ruleId)).length,1);
   assert.deepEqual(onceRun.actionEvidence.map(node=>node.taskId),oncePreview.body.hypotheticalEffects.map(node=>node.taskId));
   for(const node of onceRun.actionEvidence)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",node.taskId))[0]?.n,1);
   console.log(JSON.stringify({event:"crm.native-w10-schedule-graph",result:"PASS",preview_parity:true,original_receipts:true,duplicate_tick:true,reload:true}));
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);
   assert.deepEqual(await sql("SELECT state,version,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",selectedTaskId),[selectedRecord]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?","tenant-a",selectedTaskId))[0]?.n,4);
   console.log(JSON.stringify({event:"crm.native-w10-selected-existing-task",result:"PASS",exact_owner_revision:true,existing_resource_chain:true,account_scope:true,preview_parity:true,tenant_isolation:true,no_implicit_task:true,reload:true}));
   for(const rule of [put,once,work,selected,skippedTime,zoned])assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...rule,enabled:false,precondition:{...key("disable-"+rule.ruleId),expectedVersion:1n}
   })).status,200);
   await tick(start+240_000);assert.equal((await rows(ruleId)).length,4);
   console.log(JSON.stringify({event:"crm.native-w8-schedule",result:"PASS",distinct_timer_source:true,
     before_at_due:true,one_off:true,anchored_recurrence:true,bounded_catchup:true,duplicate_tick:true,
     native_reload:true,original_task_receipts:true,tenant_isolation:true,disable_fence:true}));
 })();

 // A human edit after publication must win over the pinned stale Task CAS.
 // No downstream reminder/completion and no retry can overwrite the newer owner revision.
 await (async function staleSelectedTask() {
   const suffix=randomUUID(),ruleId="w10-stale-target-"+suffix,taskId="w10-stale-task-"+suffix;
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"stale-"+label+"-"+suffix,...(expectedVersion===undefined?{}:{expectedVersion})});
   const start=Date.now()+120_000;
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{
     taskId,accountId,subject:"Initial title",priority:TaskPriority.NORMAL,
     assigneeEmail:"native-a@example.test",precondition:key("create")
   })).status,200);
   const target={taskId,version:1n};
   const rule={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,omitPrimaryTask:true,
     taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",dueAfterSeconds:0n,
     scheduleAccountId:accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:0n,
     draftActions:[
       {key:"edit",kind:2,existingTask:target,dependsOn:[],subject:"Automation title"},
       {key:"finish",kind:4,existingTask:target,dependsOn:["edit"],subject:""}
     ]};
   const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key("publish")});
   assert.equal(published.status,200,formatRpcFailure(published));
   const changed=await fixtureRpc(dispatch,tasks.updateTask,admin,{
     taskId,subject:{operation:{case:"set",value:"Human title"}},precondition:key("human",1n)
   });
   assert.equal(changed.status,200,formatRpcFailure(changed));
   assert.equal(changed.body.task?.version,2n);
   const readTask=()=>sql("SELECT version,state,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",taskId);
   const [before]=await readTask();
   assert.equal(JSON.parse(String(before?.state)).subject,"Human title");
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start)})).outcome,"ok");
   await tick();await tick();
   const read={ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n};
   const first=await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read);
   assert.equal(first.status,200,formatRpcFailure(first));
   const run=first.body.run;assert.ok(run);
   assert.notEqual(run.status,AutomationRunStatus.COMMITTED);
   assert.deepEqual(run.actionEvidence.map(action=>action.expectedResourceVersion),[1n,2n]);
   assert.ok(run.actionEvidence.every(action=>!action.confirmedRequestId));
   const failures=()=>sql("SELECT f.action_number,f.failure_kind,f.error_code FROM crm_activity_automation_action_failures f JOIN crm_activity_automation_runs a ON a.tenant=f.tenant AND a.seq=f.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY f.action_number,f.run_attempt","tenant-a",ruleId);
   const failure=await failures();
   assert.deepEqual(failure,[{action_number:2,failure_kind:"rejected",error_code:"ACTIVITIES_TASK_VERSION_CONFLICT"}]);
   const admissions=()=>sql("SELECT d.action_number,d.run_attempt FROM crm_activity_automation_action_admissions d JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq WHERE a.tenant=? AND a.rule_id=? ORDER BY d.action_number,d.run_attempt","tenant-a",ruleId);
   const initialAdmissions=await admissions();
   assert.equal(initialAdmissions.length,1);assert.equal(initialAdmissions[0]?.action_number,2);
   await reloadAutomationWorker();await tick();await tick();
   assert.deepEqual(await readTask(),[before]);
   assert.deepEqual(await failures(),failure);
   assert.deepEqual(await admissions(),initialAdmissions);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?","tenant-a",taskId))[0]?.n,2);
   assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",run.taskId),[]);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:key("disable",1n)})).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-stale-selected-task",result:"PASS",human_cas_preserved:true,terminal_rejection:true,no_downstream_effect:true,no_retry_after_reload:true}));
 })();

 // A native wait is independent of approval and persists across rule revisions.
 await (async function durableWait() {
   const suffix=randomUUID(),person="w8-wait-"+suffix+"@example.test";
   const key=(label:string)=>({idempotencyKey:"w8-wait-"+label+"-"+suffix});
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("person")
   })).status,200);
   const teamId="w10-wait-team-"+suffix;
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,{
     teamId,name:teamId,roster:{memberEmails:[person]},precondition:key("team")
   })).status,200);
   const ruleId="w8-wait-rule-"+suffix;
   const baseRule={ruleId,trigger:3,enabled:true,taskSubject:"Pinned wait "+suffix,
     ownerTeamId:teamId,dueAfterSeconds:60n,waitAfterSeconds:120n};
   const saved=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...baseRule,precondition:key("rule")});
   assert.equal(saved.status,200,formatRpcFailure(saved));
   const dealId="w8-wait-deal-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(dealId,accountId,contactId),name:"W8 native wait",precondition:key("deal")
   })).status,200);
   const tick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   const start=Date.now()+60_000;
   await tick(start);
   const get=()=>fixtureRpc(dispatch,automation.getAutomationRun,viewer,{ruleId,sourceType:3,sourceId:dealId,expectedRuleVersion:1n});
   const pending=(await get()).body.run;
   assert.ok(pending);assert.equal(pending.disposition,15);assert.equal(pending.attemptCount,0n);
   const due=Number(pending.waitUntilUnixMillis);
   assert.equal(due,start+120_000);
   const policy=(await fixtureRpc(dispatch,member.getWorkspaceSettings,admin,{})).body.settings;
   assert.ok(policy?.values);
   const disabledModule=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,{
     values:{...policy.values,automationPaused:true},precondition:{...key("pause-module"),expectedVersion:policy.version}
   });
   assert.equal(disabledModule.status,200,formatRpcFailure(disabledModule));
   await tick(due-1);
   const pausedPending=(await get()).body.run;
   assert.equal(pausedPending?.disposition,AutomationRunDisposition.MODULE_PAUSED);
   assert.equal(pausedPending?.attemptCount,0n);
   assert.equal(pausedPending?.ruleVersion,1n);
   const pendingSummary=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,includeSummary:true,status:AutomationRunStatus.PENDING})).body.summary;
   assert.equal(pendingSummary?.pending,1n);
   assert.equal(pendingSummary?.oldestPendingCreatedAtUnixMillis,pending.createdAtUnixMillis);
   assert.equal(pendingSummary?.completionSamples,0n);
   assert.equal(pendingSummary?.maxCompletionMillis,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId))[0]?.n,0);
   const enabledModule=await fixtureRpc(dispatch,member.publishWorkspaceSettings,admin,{
     values:policy.values,precondition:{...key("resume-module"),expectedVersion:policy.version+1n}
   });
   assert.equal(enabledModule.status,200,formatRpcFailure(enabledModule));
   assert.equal((await get()).body.run?.disposition,AutomationRunDisposition.WAITING_TIME);
   console.log(JSON.stringify({event:"crm.native-w10-module-pending",result:"PASS",typed_paused_state:true,pinned_version:true,no_attempt:true,wait_restored:true}));
   const revision=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,ownerTeamId:"",assigneeEmail:person,taskSubject:"New version "+suffix,waitAfterSeconds:0n,
     precondition:{...key("revision"),expectedVersion:1n}
   });
   assert.equal(revision.status,200,formatRpcFailure(revision));
   const pinnedRead={ruleId,version:1n};
   const physicalRules=()=>sql("SELECT version,state,request_id FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? ORDER BY version","tenant-a",ruleId);
   const auditCount=()=>sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",ruleId);
   const rulesBefore=await physicalRules(),auditBefore=await auditCount();
   assert.equal(rulesBefore.length,2);
   const exact=(await fixtureRpc(dispatch,automation.getAutomationRule,viewer,pinnedRead)).body;
   assert.deepEqual(exact.rule,saved.body.rule);
   assert.equal(exact.confirmedMutation,undefined);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId})).body.rule,revision.body.rule);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRule,admin,{ruleId,version:2n})).body.rule,revision.body.rule);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,viewer,{ruleId,version:0n})).status,400);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,viewer,{ruleId,version:99n})).status,404);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,tenantB,pinnedRead)).status,404);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRule,viewer,{
     ...pinnedRead,receiptIdempotencyKey:key("rule").idempotencyKey
   })).status,400);
   assert.deepEqual(await physicalRules(),rulesBefore);
   assert.deepEqual(await auditCount(),auditBefore);
   await tick(due-1);
   const beforeReload=(await get()).body.run;
   assert.equal(beforeReload?.disposition,15);
   assert.ok(beforeReload);
   const readStoredRun=()=>sql("SELECT * FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",pending.taskId);
   const readReceiptCount=()=>sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId);
   const persistedBefore=await readStoredRun();
   assert.equal(persistedBefore.length,1);
   assert.equal(persistedBefore[0]?.task_due_delay_seconds,60);
   assert.equal(persistedBefore[0]?.task_due_anchor_millis,0);
   assert.equal((await readReceiptCount())[0]?.n,0);
   await reloadAutomationWorker();
   assert.deepEqual(await readStoredRun(),persistedBefore,"native reload must preserve the exact durable run");
   assert.deepEqual((await get()).body.run,beforeReload,"signed readback must preserve pinned version, wait and history");
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,pinnedRead)).body,exact);
   assert.deepEqual(await physicalRules(),rulesBefore);
   assert.deepEqual(await auditCount(),auditBefore);
   console.log(JSON.stringify({event:"crm.native-w8-automation-rule-revision-read",result:"PASS",
     current_and_historical_distinct:true,exact_original_rule:true,tenant_isolation:true,read_only:true,
     missing_version_denied:true,invalid_version_denied:true,native_reload:true}));
   // Rollback is a new revision, even while the original v1 run is waiting.
   const restore={...baseRule,precondition:{...key("waiting-revision"),expectedVersion:2n}};
   const restored=await fixtureRpc(dispatch,automation.putAutomationRule,admin,restore);
   assert.equal(restored.status,200,formatRpcFailure(restored));
   assert.equal(restored.body.rule?.version,3n);
   assert.equal(restored.body.rule?.taskSubject,baseRule.taskSubject);
   assert.equal(restored.body.rule?.waitAfterSeconds,120n);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,restore)).status,200);
   assert.equal((await physicalRules()).length,3);
   assert.deepEqual((await physicalRules()).slice(0,2),rulesBefore);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,pinnedRead)).body,exact);
   assert.equal((await fixtureRpc(dispatch,automation.getAutomationRule,viewer,{ruleId})).body.rule?.version,3n);
   assert.deepEqual(await readStoredRun(),persistedBefore);
   await tick(due-1);
   assert.equal((await get()).body.run?.disposition,15);
   assert.equal((await readReceiptCount())[0]?.n,0);
   const archiveTeam=await fixtureRpc(dispatch,member.updateTeam,admin,{
     teamId,active:false,precondition:{...key("team-archive"),expectedVersion:1n}
   });
   assert.equal(archiveTeam.status,200,formatRpcFailure(archiveTeam));
   await tick(due);
   const ownerBlocked=(await get()).body.run;
   assert.equal(ownerBlocked?.disposition,3);assert.equal(ownerBlocked?.attemptCount,0n);
   assert.equal((await readReceiptCount())[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",pending.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,{
     teamId,active:true,precondition:{...key("team-reactivate"),expectedVersion:2n}
   })).status,200);
   await tick(due);await tick(due+1);
   const completed=(await get()).body.run;
   assert.equal(completed?.status,2);assert.equal(completed?.ruleVersion,1n);
   assert.equal(completed?.waitReleasedAtUnixMillis,BigInt(due));
   assert.equal(completed?.attemptCount,1n);
   const pinnedTask=(await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:pending.taskId})).body.task;
   assert.deepEqual(pinnedTask?.owner?.owner,{case:"teamId",value:teamId});
   assert.equal((await sql("SELECT json_extract(state,'$.owner.team_id') AS owner FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",pending.taskId))[0]?.owner,teamId);
   assert.deepEqual(completed?.stepHistory.map(step=>step.kind),[1,2,3,4,9]);
   const deadline=(await sql("SELECT a.task_due_anchor_millis,a.task_due_delay_seconds,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) AS due_nanos FROM crm_activity_automation_runs a JOIN crm_activity_task_records t ON t.tenant=a.tenant AND t.id=a.task_id WHERE a.tenant=? AND a.task_id=?","tenant-a",pending.taskId))[0];
   assert.ok(Number(deadline?.task_due_anchor_millis)>=Number(persistedBefore[0]?.created_at_unix_millis));
   assert.equal(BigInt(String(deadline?.due_nanos)),BigInt(String(deadline?.task_due_anchor_millis))*1_000_000n+60_000_000_000n);
   await reloadAutomationWorker();await tick(due+2);
   assert.deepEqual((await sql("SELECT a.task_due_anchor_millis,a.task_due_delay_seconds,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) AS due_nanos FROM crm_activity_automation_runs a JOIN crm_activity_task_records t ON t.tenant=a.tenant AND t.id=a.task_id WHERE a.tenant=? AND a.task_id=?","tenant-a",pending.taskId))[0],deadline);
   console.log(JSON.stringify({event:"crm.native-w8-relative-effect-deadline",result:"PASS",pinned_duration:true,not_anchored_while_waiting:true,exact_first_attempt_anchor:true,reload_replay:true}));
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId))[0]?.n,1);
   assert.equal((await sql("SELECT json_extract(task_intent,'$.subject') subject FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",pending.taskId))[0]?.subject,baseRule.taskSubject);
   // A new waiting v3 run is irrevocably fenced by explicit disable, unlike
   // an ordinary enabled revision. Re-enable starts only newly eligible sources.
   const fencedDeal="w8-wait-fenced-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(fencedDeal,accountId,contactId),name:"W8 disable fence",precondition:key("fenced-deal")
   })).status,200);
   await tick(due+60_000);
   const fencedRead={ruleId,sourceType:3,sourceId:fencedDeal,expectedRuleVersion:3n};
   const fenced=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,fencedRead)).body.run;
   assert.ok(fenced);assert.equal(fenced.disposition,15);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,enabled:false,precondition:{...key("disable"),expectedVersion:3n}
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,precondition:{...key("reenable"),expectedVersion:4n}
   })).status,200);
   await tick(Number(fenced.waitUntilUnixMillis));await tick(Number(fenced.waitUntilUnixMillis)+1);
   const afterFence=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,fencedRead)).body.run;
   assert.equal(afterFence?.disposition,4);assert.equal(afterFence?.attemptCount,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",fenced.taskId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?","tenant-a",ruleId,fencedDeal))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{
     ...fencedRead,precondition:key("cancel-fenced")
   })).status,200);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...baseRule,enabled:false,precondition:{...key("disable-final"),expectedVersion:5n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-automation-wait",result:"PASS",before_due_no_effect:true,
     pinned_version:true,native_worker_reload:true,persisted_run_equal:true,signed_history_readback:true,
     at_due_once:true,duplicate_tick:true,disable_reenable_fence:true,team_revocation_zero_effects:true,pinned_team_after_reactivation:true}));
 })();

 // The accepted versioned Support calendar, not a second timezone engine.
 await (async function businessCalendar() {
   const suffix=randomUUID(),calendarId="w8-calendar-"+suffix,ruleId="w8-calendar-rule-"+suffix;
   const key=(label:string)=>({idempotencyKey:"w8-calendar-"+label+"-"+suffix});
   const start=new Date(Date.UTC(new Date().getUTCFullYear()+1,0,1,15,30));
   while(start.getUTCDay()!==5)start.setUTCDate(start.getUTCDate()+1);
   const holiday=new Date(start);holiday.setUTCDate(holiday.getUTCDate()+3);
   const due=new Date(start);due.setUTCDate(due.getUTCDate()+4);due.setUTCHours(8,30,0,0);
   const calendar={calendarId,active:true,timezone:"Europe/Warsaw",weekly:Array.from({length:5},(_,i)=>({
     weekday:i+1,windows:[{startMinute:540,endMinute:1020}]
   })),exceptions:[{localDate:holiday.toISOString().slice(0,10),windows:[]}],precondition:key("calendar")};
   const s=SlaService.method;
   assert.equal((await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,calendar)).body.calendar?.version,1n);
   const foreignId="w8-foreign-calendar-"+suffix;
   assert.equal((await fixtureRpc(dispatch,s.saveBusinessCalendar,tenantB,{
     ...calendar,calendarId:foreignId,precondition:key("foreign")
   })).body.calendar?.version,1n);
   const person="w8-calendar-person-"+suffix+"@example.test";
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{
     email:person,role:1,precondition:key("person")
   })).status,200);
   const put={ruleId,trigger:3,enabled:true,taskSubject:"W8 business calendar wait",assigneeEmail:person,dueAfterSeconds:0n,
     waitAfterSeconds:3600n,waitCalendarId:calendarId,waitCalendarVersion:1n,precondition:key("rule")};
   for(const [label,patch] of [
     ["foreign",{waitCalendarId:foreignId}],["missing",{waitCalendarVersion:999n}],
     ["incompatible",{waitAfterSeconds:0n}],["no-version",{waitCalendarVersion:0n}]
   ] as const){
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
       ...put,...patch,precondition:key(label)
     })).status,400);
   }
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,put)).status,403);
   const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,put)).body;
   assert.equal(published.rule?.waitCalendarId,calendarId);
   assert.equal(published.rule?.waitCalendarVersion,1n);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,put)).body.receipt?.replayed,true);
   // New Support revision changes both timezone and schedule BEFORE the event
   // is claimed; the rule must still use its explicitly pinned v1.
   assert.equal((await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{
     ...calendar,timezone:"UTC",weekly:Array.from({length:7},(_,i)=>({weekday:i+1,windows:[{startMinute:0,endMinute:1440}]})),
     exceptions:[],precondition:{...key("calendar-v2"),expectedVersion:1n}
   })).body.calendar?.version,2n);
   const dealId="w8-calendar-deal-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(dealId,accountId,contactId),name:"W8 business calendar source",precondition:key("deal")
   })).status,200);
   const tick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   const read={ruleId,sourceType:3,sourceId:dealId,expectedRuleVersion:1n};
   const get=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read)).body.run;
   await tick(start.getTime());
   const pending=await get();assert.ok(pending);
   assert.equal(pending.disposition,15);assert.equal(pending.attemptCount,0n);
   assert.equal(pending.waitUntilUnixMillis,BigInt(due.getTime()));
   assert.equal(pending.waitCalendarId,calendarId);assert.equal(pending.waitCalendarVersion,1n);
   await tick(due.getTime()-1);
   assert.equal((await get())?.attemptCount,0n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId))[0]?.n,0);
   await tick(due.getTime());await tick(due.getTime()+1);
   assert.equal((await get())?.status,2);
   assert.equal((await get())?.waitReleasedAtUnixMillis,BigInt(due.getTime()));
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",pending.taskId))[0]?.n,1);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);

   // Cross the IANA spring offset transition using the same immutable v1.
   // Friday 16:30 local plus 60 business minutes reaches Monday 09:30
   // local; the Monday UTC deadline is an hour earlier after DST.
   const sunday=new Date(Date.UTC(start.getUTCFullYear(),2,31,15,30));
   while(sunday.getUTCDay()!==0)sunday.setUTCDate(sunday.getUTCDate()-1);
   const dstStart=new Date(sunday);dstStart.setUTCDate(dstStart.getUTCDate()-2);
   const dstDue=new Date(sunday);dstDue.setUTCDate(dstDue.getUTCDate()+1);dstDue.setUTCHours(7,30,0,0);
   const dstDeal="w8-dst-deal-"+suffix;
   assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(dstDeal,accountId,contactId),name:"W8 DST source",precondition:key("dst-deal")
   })).status,200);
   await tick(dstStart.getTime());
   const dstRun=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,sourceId:dstDeal})).body.run;
   const dstPending=await dstRun();assert.ok(dstPending);
   assert.equal(dstPending.waitUntilUnixMillis,BigInt(dstDue.getTime()));
   await tick(dstDue.getTime()-1);assert.equal((await dstRun())?.attemptCount,0n);
   await tick(dstDue.getTime());await tick(dstDue.getTime()+1);
   assert.equal((await dstRun())?.status,2);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",dstPending.taskId))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{
     ...put,enabled:false,precondition:{...key("disable"),expectedVersion:1n}
   })).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-automation-business-calendar",result:"PASS",pinned_support_revision:true,
     iana_timezone:true,weekend_holiday:true,dst_transition:true,before_at_after:true,one_receipt:true,foreign_calendar_denied:true}));
 })();
 // No callback between committed source and enabled revision edit.
 await (async function publicationRace() {
   const suffix=randomUUID(),person="w8-window-"+suffix+"@example.test";
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w8-window-"+label+"-"+suffix,...(expectedVersion?{expectedVersion}:{})});
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{email:person,role:1,precondition:key("person")})).status,200);
   const ruleId="w8-window-rule-"+suffix;
   const put={ruleId,trigger:3,enabled:true,taskSubject:"Old revision "+suffix,assigneeEmail:person,dueAfterSeconds:0n};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...put,precondition:key("v1")})).status,200);
   const before="w8-window-before-"+suffix,after="w8-window-after-"+suffix;
   const create=async(id:string,label:string)=>assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
     ...dealCreationInput(id,accountId,contactId),name:label,precondition:key(label)
   })).status,200);
   await create(before,"old-source");
   const rows=()=>sql("SELECT source_id,rule_version,task_id,status,json_extract(task_intent,'$.subject') AS subject FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY rule_version,source_id","tenant-a",ruleId);
   assert.deepEqual(await rows(),[]);
   const next={...put,taskSubject:"New revision "+suffix};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...next,precondition:key("v2",1n)})).status,200);
   await create(after,"new-source");
   await reloadAutomationWorker();
   const tick=async(at=Date.now())=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
   await tick();await tick();
   const observed=await rows();
   assert.deepEqual(observed.map(x=>[x.source_id,x.rule_version,x.status,x.subject]),[[before,1,"committed",put.taskSubject],[after,2,"committed",next.taskSubject]]);
   for(const row of observed)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,1);
   await reloadAutomationWorker();await tick();assert.deepEqual(await rows(),observed);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...next,enabled:false,precondition:key("disable",2n)})).status,200);
   // A real due instant passes without calling the callback, then the rule
   // is edited. Old due occurrence is claimed from the old publication.
   const timerId="w8-window-timer-"+suffix,start=Date.now()+1500;
   const timer={ruleId:timerId,trigger:8,enabled:true,taskSubject:"Old due "+suffix,assigneeEmail:person,dueAfterSeconds:0n,
     scheduleAccountId:accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:0n};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...timer,precondition:key("timer-v1")})).status,200);
   await new Promise(resolve=>setTimeout(resolve,Math.max(0,start-Date.now()+30)));
   const timerRows=()=>sql("SELECT rule_version,source_schedule_millis,task_id,status,json_extract(task_intent,'$.subject') AS subject FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY rule_version","tenant-a",timerId);
   assert.deepEqual(await timerRows(),[]);
   const newStart=Date.now()+120_000,newTimer={...timer,taskSubject:"New due "+suffix,scheduleStartMillis:BigInt(newStart)};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...newTimer,precondition:key("timer-v2",1n)})).status,200);
   await reloadAutomationWorker();await tick();await tick();
   assert.deepEqual((await timerRows()).map(x=>[x.rule_version,x.source_schedule_millis,x.status,x.subject]),[[1,start,"committed",timer.taskSubject]]);
   await tick(newStart);await tick(newStart);
   const timerObserved=await timerRows();
   assert.deepEqual(timerObserved.map(x=>[x.rule_version,x.source_schedule_millis,x.status,x.subject]),[[1,start,"committed",timer.taskSubject],[2,newStart,"committed",newTimer.taskSubject]]);
   for(const row of timerObserved)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...newTimer,enabled:false,precondition:key("timer-disable",2n)})).status,200);
   console.log(JSON.stringify({event:"crm.native-w8-publication-windows",result:"PASS",unclaimed_event_kept:true,unclaimed_due_kept:true,old_new_boundaries:true,reload:true,one_receipt_per_source:true}));
 })();

 // Existing source Task is a real owner resource, not a created graph Task.
 await (async function mutateOriginalOverdueTask() {
   const suffix=randomUUID(),partyId="w10-original-party-"+suffix,accountId="w10-original-account-"+suffix;
   const ruleId="w10-original-overdue-"+suffix,taskId="w10-original-task-"+suffix;
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w10-original-"+label+"-"+suffix,...(expectedVersion===undefined?{}:{expectedVersion})});
   assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,displayName:partyId,kind:PartyKind.ORGANIZATION,precondition:key("party")})).status,200);
   assert.equal((await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:accountId,precondition:key("account")})).status,200);
   const patch={key:"resolve",kind:2,targetActionKey:"source-task",dependsOn:["primary"],subject:"",priority:TaskPriority.URGENT,clearDue:true};
   const rule={ruleId,trigger:AutomationTrigger.TASK_OVERDUE,enabled:true,taskSubject:"Original task follow-up "+suffix,
     assigneeEmail:"native-a@example.test",dueAfterSeconds:0n,
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.ACCOUNT_ID,operator:AutomationConditionOperator.EQUAL,textOperand:accountId}]}]},
     draftActions:[patch]};
   for(const candidate of [{...rule,trigger:AutomationTrigger.DEAL_CREATED},{...rule,draftActions:[{...patch,dependsOn:[]}]}]){
     assert.equal((await fixtureRpcError(dispatch,automation.previewAutomationDraft,admin,{candidate,baseVersion:0n})).status,400);
   }
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key("rule")})).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.createTask,admin,{taskId,accountId,subject:"Original title",description:"Original notes",
     priority:TaskPriority.NORMAL,assigneeEmail:"native-a@example.test",dueAt:{seconds:1700000000n,nanos:0},precondition:key("source")})).status,200);
   assert.equal((await fixtureRpc(dispatch,tasks.updateTask,admin,{taskId,subject:{operation:{case:"set",value:"Original title v2"}},precondition:key("human-edit",1n)})).status,200);
   const preview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,overdueTaskId:taskId});
   assert.equal(preview.status,200,formatRpcFailure(preview));
   const mutation=preview.body.hypotheticalEffects[1];assert.ok(mutation);
   assert.equal(mutation.resourceId,taskId);assert.equal(mutation.expectedResourceVersion,2n);
   assert.equal(mutation.subject,"Original title v2");assert.notEqual(mutation.taskId,taskId);
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   await tick();await tick();
   const [run]=await sql("SELECT status,source_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_overdue_task_id=?","tenant-a",ruleId,taskId);
   assert.equal(run?.status,"committed");
   const read={ruleId,sourceType:AutomationTrigger.TASK_OVERDUE,sourceId:String(run?.source_id),expectedRuleVersion:1n};
   const result=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read)).body.run;
   const effect=result?.actionEvidence[1];assert.ok(effect);
   assert.equal(effect.resourceId,taskId);assert.equal(effect.expectedResourceVersion,2n);
   const readTask=()=>sql("SELECT version,state,actor FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",taskId);
   const [record]=await readTask();
   assert.equal(Number(record?.version),3);
   const state=JSON.parse(String(record?.state));
   assert.equal(state.subject,"Original title v2");assert.equal(state.description,"Original notes");
   assert.equal(state.priority,"urgent");assert.equal(state.due_at_unix_nanos??null,null);
   assert.equal(record?.actor,"service:crm-automation");
   const [receipt]=await sql("SELECT state,original_request_id FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",effect.taskId);
   assert.equal(receipt?.original_request_id,effect.confirmedRequestId);
   assert.equal(JSON.parse(String(receipt?.state)).task_id,taskId);
   assert.equal(JSON.parse(String(receipt?.state)).version,3);
   await reloadAutomationWorker();await tick();
   assert.deepEqual(await readTask(),[record]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_overdue_task_id=?","tenant-a",ruleId,taskId))[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:key("disable",1n)})).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-existing-source-task",result:"PASS",source_version:2,original_owner_receipt:true,deadline_cleared:true,reload:true}));
 })();

 // P189: actual signed import owner RPCs and the native scheduled callback.
 await (async function importCompletion() {
   const suffix=randomUUID(),person="w8-import-"+suffix+"@example.test";
   const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"w8-import-"+label+"-"+suffix,...(expectedVersion===undefined?{}:{expectedVersion})});
   const jobs=CustomerDataOperationsService.method,source=CustomerDataOperationsSourceService.method;
   assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,{email:person,role:1,precondition:key("person")})).status,200);
   const importPartyId="w8-import-party-"+suffix,importAccountId="w8-import-account-"+suffix;
   assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:importPartyId,displayName:importPartyId,kind:PartyKind.ORGANIZATION,precondition:key("destination-party")})).status,200);
   assert.equal((await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId:importAccountId,primaryPartyId:importPartyId,name:importAccountId,precondition:key("destination-account")})).status,200);
   const registered=await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{displayName:"W8 terminal import "+suffix,precondition:key("register")});
   const sourceId=registered.body.source?.sourceId;assert.ok(sourceId);
   const sha=(bytes:Uint8Array)=>new Uint8Array(createHash("sha256").update(bytes).digest());
   const create=async(label:string,lines:string[])=>{
     const bytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+lines.join("\r\n")+"\r\n");
     const artifact=(await fixtureRpc(dispatch,source.createPartyImportSourceArtifact,admin,{expectedSizeBytes:BigInt(bytes.length),expectedSha256:sha(bytes),precondition:key(label+"-artifact")})).body.sourceArtifact;
     assert.ok(artifact);
     assert.equal((await fixtureRpc(dispatch,source.appendPartyImportSourceChunk,admin,{artifactId:artifact.artifactId,chunkIndex:1,chunkSha256:sha(bytes),chunkBytes:bytes,precondition:key(label+"-chunk")})).status,200);
     assert.equal((await fixtureRpc(dispatch,source.finalizePartyImportSourceArtifact,admin,{artifactId:artifact.artifactId,precondition:key(label+"-final")})).status,200);
     const jobId="w8-import-"+label+"-"+suffix;
     const created=await fixtureRpc(dispatch,source.createPartyImportJobFromSourceArtifact,admin,{importJobId:jobId,artifactId:artifact.artifactId,sourceId,sourceName:"W8 import "+suffix,sourceSystemId:sourceId,
       parserProfile:{format:ImportSourceFormat.CSV,encoding:ImportTextEncoding.UTF8,delimiterAscii:44,quoteAscii:34,headerMode:ImportHeaderMode.REQUIRED_FIRST_ROW,parserVersion:ImportParserVersion.CSV_V1,canonicalizationVersion:ImportCanonicalizationVersion.V1},
       mapping:{partyKindColumn:"kind",displayNameColumn:"display_name",sourceExternalIdColumn:"party_id"},
       partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,precondition:key(label+"-job")});
     assert.equal(created.status,200,formatRpcFailure(created));assert.ok(created.body.importJob);
     let job: ImportJob=created.body.importJob;
     for(let start=1;start<=job.totalRows;){
       const result=await fixtureRpc(dispatch,jobs.validatePartyImportRows,admin,{importJobId:jobId,startRowPosition:start,maxRows:20,expectedVersion:job.version,precondition:key(label+"-validate-"+start)});
       assert.equal(result.status,200,formatRpcFailure(result));assert.ok(result.body.importJob);assert.ok(result.body.importRows.length);
       start+=result.body.importRows.length;job=result.body.importJob;
     }
     const finalized=await fixtureRpc(dispatch,jobs.finalizePartyImportValidation,admin,{importJobId:jobId,expectedVersion:job.version,precondition:key(label+"-validated")});
     assert.equal(finalized.status,200,formatRpcFailure(finalized));assert.ok(finalized.body.importJob);return finalized.body.importJob;
   };
   const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()})).outcome,"ok");
   const ruleId="w8-import-rule-"+suffix;
   const put={ruleId,trigger:AutomationTrigger.IMPORT_FINISHED,enabled:true,taskSubject:"Review partial import "+suffix,assigneeEmail:person,dueAfterSeconds:0n,importAccountId,draftActions:[{key:"review",dependsOn:["primary"],subject:"Review "+suffix,priority:3},{key:"follow-up",dependsOn:["primary","review"],subject:"Follow up "+suffix}],
     conditions:{anyOf:[{allOf:[{field:AutomationConditionField.IMPORT_OUTCOME,operator:AutomationConditionOperator.EQUAL,textOperand:"partial"},
       {field:AutomationConditionField.IMPORT_INVALID_ROWS,operator:AutomationConditionOperator.AT_LEAST,integerOperand:1n},
       {field:AutomationConditionField.IMPORT_INVALID_RATE_BPS,operator:AutomationConditionOperator.AT_LEAST,integerOperand:476n},
       {field:AutomationConditionField.IMPORT_SUCCESS_RATE_BPS,operator:AutomationConditionOperator.AT_MOST,integerOperand:9523n},
       {field:AutomationConditionField.IMPORT_UNPROCESSED_ROWS,operator:AutomationConditionOperator.EQUAL,integerOperand:0n}]}]}};
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...put,precondition:key("viewer")})).status,403);
   assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...put,importAccountId:"missing-"+suffix,precondition:key("missing-account")})).status,400);
   for(const [label,field,integerOperand] of [
     ["rate-negative",AutomationConditionField.IMPORT_INVALID_RATE_BPS,-1n],
     ["rate-overflow",AutomationConditionField.IMPORT_SUCCESS_RATE_BPS,10001n],
     ["unprocessed-negative",AutomationConditionField.IMPORT_UNPROCESSED_ROWS,-1n]
   ] as const){
     assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{
       ...put,conditions:{anyOf:[{allOf:[{field,operator:AutomationConditionOperator.EQUAL,integerOperand}]}]},precondition:key(label)
     })).status,400);
   }
   const rule=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...put,precondition:key("rule")});
   assert.equal(rule.status,200,formatRpcFailure(rule));assert.equal(rule.body.rule?.importAccountId,importAccountId);
   const job=await create("partial",Array.from({length:21},(_,i)=>"w8-ext-"+suffix+"-"+i+","+(i===20?"unsupported-kind":"person")+",Import Party "+i));
   assert.equal(job.invalidRows,1);assert.equal(job.validRows,20);
   const execute=(version:bigint,label:string)=>({importJobId:job.importJobId,expectedVersion:version,precondition:key(label)});
   const batch=await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,execute(job.version,"batch1"));
   assert.equal(batch.status,200,formatRpcFailure(batch));const executing=batch.body.importJob;assert.ok(executing);
   assert.equal(executing.checkpointRowPosition,20);
   const physical=()=>sql("SELECT version,outcome,total_rows,succeeded_rows,invalid_rows,checkpoint,original_request_id,receipt_key FROM crm_activity_automation_import_results WHERE tenant=? AND job_id=?","tenant-a",job.importJobId);
   await tick();assert.deepEqual(await physical(),[]);
   const last=execute(executing.version,"batch2");
   // Abort the terminal receipt projection itself: the original terminal
   // job transition must roll back together with receipt and event.
   await sql("CREATE TRIGGER fixture_fail_import_result BEFORE INSERT ON crm_activity_automation_import_results BEGIN SELECT RAISE(ABORT,'fixture terminal event unavailable'); END;");
   try {assert.ok((await fixtureRpcError(dispatch,jobs.startPartyImportExecution,admin,last)).status>=400);}
   finally {await sql("DROP TRIGGER fixture_fail_import_result");}
   assert.deepEqual(await physical(),[]);
   const recovery=(await fixtureRpc(dispatch,jobs.getPartyImportJob,admin,{importJobId:job.importJobId})).body.importJob;
   assert.equal(recovery?.checkpointRowPosition,20);assert.equal(recovery?.status,ImportJobStatus.EXECUTING);
   const completed=await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,last);
   assert.equal(completed.status,200,formatRpcFailure(completed));assert.equal(completed.body.importJob?.status,ImportJobStatus.COMPLETED);
   const evidence=await physical();assert.equal(evidence.length,1);
   const previewImport=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
     ruleId,version:1n,importResult:{jobId:job.importJobId,sourceVersion:completed.body.importJob!.version,
       outcome:"partial",totalRows:21n,succeededRows:20n,invalidRows:1n,checkpoint:21n}
   });
   assert.equal(previewImport.status,200);assert.equal(previewImport.body.actionPlanned,true);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",ruleId))[0]?.n,0);
   assert.deepEqual([evidence[0]?.outcome,evidence[0]?.total_rows,evidence[0]?.succeeded_rows,evidence[0]?.invalid_rows,evidence[0]?.checkpoint],["partial",21,20,1,21]);
   assert.equal((await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,last)).status,200);
   assert.deepEqual(await physical(),evidence);
   // Change the enabled rule before Cron. The original published condition
   // and account destination must be retained for this terminal event.
   const next={...put,taskSubject:"New rule "+suffix,conditions:{anyOf:[{allOf:[
     {field:AutomationConditionField.IMPORT_OUTCOME,operator:AutomationConditionOperator.EQUAL,textOperand:"completed"},
     {field:AutomationConditionField.IMPORT_SUCCESS_RATE_BPS,operator:AutomationConditionOperator.EQUAL,integerOperand:10000n},
     {field:AutomationConditionField.IMPORT_UNPROCESSED_ROWS,operator:AutomationConditionOperator.EQUAL,integerOperand:0n}
   ]}]}};
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...next,precondition:key("edit",1n)})).status,200);
   await reloadAutomationWorker();await Promise.all([tick(),tick()]);await tick();
   const read={ruleId,sourceType:AutomationTrigger.IMPORT_FINISHED,sourceId:job.importJobId,expectedRuleVersion:1n};
   const run=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read)).body.run;assert.ok(run);
   assert.equal(run.status,2);assert.equal(run.sourceVersion,completed.body.importJob?.version);
   assert.equal(run.taskId,previewImport.body.taskId);
   assert.equal(run.actionEvidence.length,3);
   assert.deepEqual(run.actionEvidence.map(node=>node.taskId),previewImport.body.hypotheticalEffects.map(node=>node.taskId));
   for(const node of run.actionEvidence)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",node.taskId))[0]?.n,1);
   assert.equal(run.sourceRecordId,job.importJobId);
   assert.equal(run.importResult?.outcome,"partial");assert.equal(run.importResult?.invalidRows,1n);assert.equal(run.importResult?.succeededRows,20n);
   assert.equal((await fixtureRpcError(dispatch,automation.getAutomationRun,tenantB,read)).status,404);
   const effect=()=>sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",run.taskId);
   assert.equal((await effect())[0]?.n,1);
   assert.equal((await fixtureRpc(dispatch,tasks.getTask,viewer,{taskId:run.taskId})).body.task?.subject,put.taskSubject);
   await reloadAutomationWorker();await tick();assert.equal((await effect())[0]?.n,1);
   assert.deepEqual((await fixtureRpc(dispatch,automation.getAutomationRun,viewer,read)).body.run,run);
   const full=await create("full",["w8-full-"+suffix+",person,Complete import"]);
   assert.equal((await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,{importJobId:full.importJobId,expectedVersion:full.version,precondition:key("full-execute")})).status,200);
   const rejected=await create("rejected",["w8-rejected-"+suffix+",unsupported-kind,Rejected import"]);
   assert.equal(rejected.invalidRows,1);assert.equal(rejected.validRows,0);
   assert.equal((await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,{importJobId:rejected.importJobId,expectedVersion:rejected.version,precondition:key("rejected-execute")})).status,200);
   const cancelled=await create("cancel",Array.from({length:21},(_,i)=>"w8-cancel-"+suffix+"-"+i+",person,Cancel import "+i));
   const cancelBatch=await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,{importJobId:cancelled.importJobId,expectedVersion:cancelled.version,precondition:key("cancel-batch")});
   assert.equal(cancelBatch.status,200,formatRpcFailure(cancelBatch));assert.ok(cancelBatch.body.importJob);
   assert.equal(cancelBatch.body.importJob.checkpointRowPosition,20);
   await tick();
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_import_results WHERE tenant=? AND job_id=?","tenant-a",cancelled.importJobId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,jobs.cancelPartyImportJob,admin,{importJobId:cancelled.importJobId,expectedVersion:cancelBatch.body.importJob.version,precondition:key("cancel-execute")})).status,200);
   await tick();await tick();
   const fullRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,sourceId:full.importJobId,expectedRuleVersion:2n})).body.run;
   assert.equal(fullRun?.importResult?.outcome,"completed");assert.equal(fullRun?.status,2);assert.ok(fullRun);
   assert.equal(fullRun.actionEvidence.length,3);
   assert.equal((await sql("SELECT account_id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",fullRun.taskId))[0]?.account_id,importAccountId);
   const rejectedRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,sourceId:rejected.importJobId,expectedRuleVersion:2n})).body.run;
   assert.ok(rejectedRun);assert.equal(rejectedRun.importResult?.outcome,"rejected");
   assert.equal(rejectedRun.importResult?.invalidRows,1n);assert.equal(rejectedRun.importResult?.succeededRows,0n);
   assert.equal(rejectedRun.attemptCount,0n);assert.deepEqual(rejectedRun.actionEvidence,[]);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",rejectedRun.taskId))[0]?.n,0);
   const cancelledRun=(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,{...read,sourceId:cancelled.importJobId,expectedRuleVersion:2n})).body.run;
   assert.equal(cancelledRun?.importResult?.outcome,"cancelled");assert.equal(cancelledRun?.attemptCount,0n);assert.deepEqual(cancelledRun?.actionEvidence,[]);
   assert.equal(cancelledRun?.importResult?.succeededRows,20n);assert.equal(cancelledRun?.importResult?.checkpoint,20n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",cancelledRun!.taskId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...next,enabled:false,precondition:key("disable",2n)})).status,200);
   console.log(JSON.stringify({event:"crm.native-w10-import-graph",result:"PASS",preview_parity:true,original_receipts:true,original_rule_revision:true,false_no_effect:true,reload:true}));
   console.log(JSON.stringify({event:"crm.native-w8-import-terminal-result",result:"PASS",signed_original_import:true,nonterminal_no_event:true,partial_counts:true,terminal_receipt_atomic:true,fault_recovery:true,original_rule_revision:true,full_and_cancelled_distinct:true,rejected_distinct:true,cancelled_partial_counts:true,destination_readback:true,condition_no_action:true,tenant_isolation:true,duplicate_tick_once:true,reload:true}));
 })();

}
