import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {verifyProjectsUpgrade} from "./projects-upgrade.mts";
import {CaseService,CasePriority} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {SupportRoutingService} from "../../../../packages/client/gen/crm/support/v2/routing_pb.js";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import type {Route} from "playwright";
import {ProjectService,FieldWorkService,ProjectKind,ProjectStatus,ProjectRecordKind,AppointmentStatus,WorkStatus,PartOutcome,OperationalFieldKind} from "../../../../packages/client/gen/crm/projects/v2/project_pb.js";
import type {ChangeProjectRequestSchema,ChangeProjectResponseSchema,PerformWorkOrderRequestSchema,PerformWorkOrderResponseSchema} from "../../../../packages/client/gen/crm/projects/v2/project_pb.js";
import {PartyService,PartyKind} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {AccountTimelineSource,Customer360Service} from "../../../../packages/client/gen/crm/customer_360/v2/customer_360_pb.js";
import {TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {AutomationService,AutomationTrigger,AutomationRunStatus,AutomationActionKind} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {MemberService,MemberRole} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CatalogService,CatalogItemKind,CatalogLifecycle} from "../../../../packages/client/gen/crm/catalog/v2/catalog_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={dispatch:RpcDispatch;sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;admin:string;viewer:string;tenantB:string;knownService:string;base:string;sourceSha:string;runScheduled:(input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string;noRetry:boolean}>};
const pre=(expectedVersion?:bigint,key=randomUUID())=>({idempotencyKey:key,...(expectedVersion===undefined?{}:{expectedVersion})});
const at=(s:string)=>({seconds:BigInt(Date.parse(s)/1000),nanos:0});
const window=(start:string,end:string,timezone="UTC",offsetSeconds=0)=>({timezone,localStart:{civil:start,offsetSeconds},localEnd:{civil:end,offsetSeconds}});
export async function verifyProjectsFieldWork({dispatch,sql,admin,viewer,tenantB,knownService,base,sourceSha,runScheduled}:Fixture){
 const p=ProjectService.method,f=FieldWorkService.method,m=MemberService.method;
 const identity=(await fixtureRpc(dispatch,m.getMyMembership,admin,{})).body.member?.email;
 const tech=(await fixtureRpc(dispatch,m.getMyMembership,viewer,{})).body.member?.email;
 const external=(await fixtureRpc(dispatch,m.getMyMembership,tenantB,{})).body.member?.email;
 assert.ok(identity&&tech&&external);
 const partyId=randomUUID(),accountId=randomUUID(),projectId=randomUUID(),title="W9C project "+projectId;
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,displayName:title,precondition:pre()});
 const account=(await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:title,precondition:pre()})).body.account;
 assert.ok(account);
 const owner={owner:{case:"assigneeIdentity" as const,value:identity}};
 const details={title,description:"Private W9C fixture",owner,customerVisible:true,deadline:at("2030-01-10T12:00:00Z")};
 const create={projectId,accountId,kind:ProjectKind.CUSTOMER_DELIVERY,details,precondition:pre()};
 const created=await fixtureRpc(dispatch,p.createProject,admin,create);
 assert.equal(created.body.project?.version,1n);
 assert.equal((await fixtureRpc(dispatch,p.createProject,admin,create)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,p.createProject,admin,{...create,details:{...details,title:"changed"}})).status,409);
 assert.equal((await fixtureRpcError(dispatch,p.createProject,viewer,create)).status,403);
 assert.equal((await fixtureRpcError(dispatch,p.getProject,tenantB,{projectId})).status,404);
 assert.deepEqual((await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project,created.body.project);
 assert.ok((await fixtureRpc(dispatch,p.getProject,admin,{projectId,receiptIdempotencyKey:create.precondition.idempotencyKey})).body.confirmedMutation);
 let v=1n;
 const change=async(change:NonNullable<Parameters<typeof fixtureRpc<typeof ChangeProjectRequestSchema,typeof ChangeProjectResponseSchema>>[3]["change"]>)=>{
   const r=await fixtureRpc(dispatch,p.changeProject,admin,{projectId,change,precondition:pre(v)});
   v++;assert.equal(r.body.project?.version,v);return r.body.project!;
 };
 await change({case:"addWorkstream",value:{workstreamId:"delivery",title:"Delivery"}});
 const milestone={milestoneId:"first",workstreamId:"delivery",title:"Public milestone",owner,deadline:at("2030-01-09T12:00:00Z"),customerVisible:true,checklist:[{itemId:"check",title:"Verify"}]};
 await change({case:"saveMilestone",value:milestone});
 const dependentDeadline=at("2030-01-10T12:00:00Z");
 await change({case:"saveMilestone",value:{...milestone,milestoneId:"second",title:"Private milestone",deadline:dependentDeadline,customerVisible:false,dependencyIds:["first"],checklist:[]}});
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"saveMilestone",value:{...milestone,dependencyIds:["second"]}},precondition:pre(v)})).status,400);
 // An inactive historical assignee may remain on its original record but
 // cannot be assigned to a different new milestone.
 const inactiveEmail="w9c-"+randomUUID()+"@example.test";
 await fixtureRpc(dispatch,m.provisionMember,admin,{email:inactiveEmail,role:MemberRole.VIEWER,precondition:pre()});
 const inactiveOwner={owner:{case:"assigneeIdentity" as const,value:inactiveEmail}};
 await change({case:"recordRiskIssueDecision",value:{recordId:"historical-owner",kind:ProjectRecordKind.RISK,title:"Historical assignment",owner:inactiveOwner}});
 await fixtureRpc(dispatch,m.updateMember,admin,{email:inactiveEmail,active:false,precondition:pre(1n)});
 await change({case:"resolveRecord",value:{recordId:"historical-owner",resolution:"Recorded"}});
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"saveMilestone",value:{...milestone,milestoneId:"inactive-owner",owner:inactiveOwner}},precondition:pre(v)})).status,409);
 await change({case:"transition",value:ProjectStatus.ACTIVE});
 const beforeDependency=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
 const dependent=beforeDependency?.milestones.find(m=>m.milestoneId==="second");
 assert.deepEqual(dependent?.owner?.owner,owner.owner);
 assert.equal(dependent?.deadline?.seconds,dependentDeadline.seconds);
 assert.equal(dependent?.deadline?.nanos,dependentDeadline.nanos);
 assert.deepEqual(dependent?.dependencyIds,["first"]);
 assert.equal(dependent?.completedAt,undefined);
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"completeMilestoneId",value:"second"},precondition:pre(v)})).status,409);
 assert.deepEqual((await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project,beforeDependency);
 const taskId=randomUUID(),taskCreate={taskId,accountId,subject:"W9C linked original",priority:2,owner,dueAt:at("2030-01-10T12:00:00Z"),precondition:pre()};
 const task=(await fixtureRpc(dispatch,TaskService.method.createTask,admin,taskCreate)).body;
 const teamId=randomUUID(),queueId=randomUUID(),caseId=randomUUID();
 await fixtureRpc(dispatch,m.createTeam,admin,{teamId,name:"W9C upgrade team",description:"Migration fixture",roster:{memberEmails:[identity]},precondition:pre()});
 await fixtureRpc(dispatch,CaseService.method.createQueue,admin,{queueId,teamId,name:"W9C upgrade queue",precondition:pre()});
 await fixtureRpc(dispatch,CaseService.method.createCase,admin,{caseId,accountId,partyId,queueId,subject:"W9C upgrade case",description:"Migration fixture",priority:CasePriority.NORMAL,precondition:pre()});
 await verifyProjectsUpgrade(sql,{actor:identity,partyId,accountId,taskId,teamId,queueId,caseId,projectId});
 const linked=await change({case:"linkTask",value:{milestoneId:"first",taskId,expectedTaskVersion:1n}});
 assert.equal(linked.tasks[0]?.originalTaskRequestId,task.receipt?.originalRequestId);
 await change({case:"setChecklist",value:{milestoneId:"first",itemId:"check",completed:true}});
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"completeMilestoneId",value:"first"},precondition:pre(v)})).status,409);
 await fixtureRpc(dispatch,TaskService.method.completeTask,admin,{taskId,precondition:pre(1n)});
 const completeFirst={projectId,change:{case:"completeMilestoneId" as const,value:"first"},precondition:pre(v)};
 const firstCompletion=await fixtureRpc(dispatch,p.changeProject,admin,completeFirst);
 v++;assert.equal(firstCompletion.body.project?.version,v);
 const firstCompletionVersion=v;
 assert.equal((await fixtureRpc(dispatch,p.changeProject,admin,completeFirst)).body.receipt?.replayed,true);
 const dependentCompleted=await change({case:"completeMilestoneId",value:"second"});
 const secondCompletionVersion=v;
 const completedDependency=dependentCompleted.milestones.find(m=>m.milestoneId==="second");
 assert.ok(completedDependency?.completedAt);
 assert.equal(completedDependency?.deadline?.seconds,dependentDeadline.seconds);
 assert.equal(completedDependency?.deadline?.nanos,dependentDeadline.nanos);
 assert.deepEqual(completedDependency?.owner?.owner,owner.owner);
 console.log(JSON.stringify({event:"crm.native-w10c-project-dependency",result:"PASS",deadline_and_owner:true,
   predecessor_blocked:true,no_mutation_on_denial:true,completed_after_predecessor:true}));
 await change({case:"recordRiskIssueDecision",value:{recordId:"risk",kind:ProjectRecordKind.RISK,title:"Risk",description:"Internal",owner}});
 await change({case:"resolveRecord",value:{recordId:"risk",resolution:"Mitigated"}});
 const nextOwner={owner:{case:"assigneeIdentity" as const,value:tech}};
 await change({case:"recordRiskIssueDecision",value:{recordId:"risk-decision",kind:ProjectRecordKind.DECISION,
   sourceRecordId:"risk",title:"Risk follow-up",description:"Verify mitigation",owner:nextOwner}});
 const riskRead=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
 const riskDecision=riskRead?.records.find(r=>r.recordId==="risk-decision");
 assert.equal(riskDecision?.sourceRecordId,"risk");
 assert.deepEqual(riskDecision?.owner?.owner,nextOwner.owner);
 const originalRisk=riskRead?.records.find(r=>r.recordId===riskDecision?.sourceRecordId);
 assert.equal(originalRisk?.resolution,"Mitigated");
 assert.ok(originalRisk?.resolvedAt);
 assert.equal((await fixtureRpcError(dispatch,p.getProject,tenantB,{projectId})).status,404);
 console.log(JSON.stringify({event:"crm.native-w10c-project-risk-decision",result:"PASS",original_risk:true,next_owner:true,tenant_isolation:true}));
 await change({case:"recordObservation",value:{observationId:"observation1",milestoneId:"first",sourceReference:"report-1",elapsedSeconds:120n,cost:{currencyCode:"EUR",minorUnits:12345n}}});
 await change({case:"recordObservation",value:{observationId:"observation2",milestoneId:"second",sourceReference:"report-2"}});
 const portfolio=(await fixtureRpc(dispatch,p.getProjectPortfolio,viewer,{accountId})).body;
 assert.equal(portfolio.projectCount,1n);assert.equal(portfolio.observedSeconds,120n);
 assert.equal(portfolio.unknownDurationCount,1n);assert.equal(portfolio.unknownCostCount,1n);
 assert.equal(portfolio.costs[0]?.minorUnits,12345n);
 const templateId=randomUUID();
 const template={templateId,title:"Template",workstreams:[{workstreamId:"stream",title:"Stream"}],milestones:[{milestoneId:"m",workstreamId:"stream",title:"Milestone"}],precondition:pre()};
 await fixtureRpc(dispatch,p.publishWorkTemplate,admin,template);
 await fixtureRpc(dispatch,p.publishWorkTemplate,admin,{...template,title:"Template next",precondition:pre(1n)});
 assert.equal((await fixtureRpc(dispatch,p.getWorkTemplate,viewer,{templateId,version:1n})).body.template?.title,"Template");
 assert.ok((await fixtureRpc(dispatch,p.listWorkTemplates,viewer,{page:{pageSize:100}})).body.templates.some(t=>t.templateId===templateId));
 const application={templateId,templateVersion:1n,periodKey:"2030-01-10",applicationId:randomUUID()};
 const applyTemplate={projectId,change:{case:"applyTemplate" as const,value:application},precondition:pre(v)};
 const applied=await fixtureRpc(dispatch,p.changeProject,admin,applyTemplate);
 v++;assert.equal(applied.body.project?.version,v);
 const appliedSnapshot=await sql("SELECT count(*) AS n FROM crm_projects_receipts");
 const appliedAudit=await sql("SELECT count(*) AS n FROM crm_audit");
 assert.equal((await fixtureRpc(dispatch,p.changeProject,admin,applyTemplate)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"applyTemplate",value:{...application,applicationId:randomUUID()}},precondition:pre(v)})).status,400);
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"applyTemplate",value:{...application,templateVersion:2n,applicationId:randomUUID()}},precondition:pre(v)})).status,400);
 assert.deepEqual((await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project,applied.body.project);
 assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_projects_receipts"),appliedSnapshot);
 assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),appliedAudit);
 assert.equal(applied.body.project?.applications.filter(a=>a.templateId===templateId&&a.periodKey===application.periodKey).length,1);
 // Recurrence remains owned by Activities: publish an ordinary typed
 // scheduled rule, dispatch with no browser open, then link its actual
 // committed Task receipt to an open milestone of this project.
 const ruleId=randomUUID(),startMillis=Date.now()+120_000;
 const recurringSubject="W9C periodic "+ruleId;
 const recurringRule={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
   taskSubject:recurringSubject,assigneeEmail:identity,dueAfterSeconds:0n,scheduleAccountId:accountId,
   scheduleStartMillis:BigInt(startMillis),scheduleIntervalSeconds:60n,precondition:pre()};
 const schedule=AutomationService.method;
 await fixtureRpc(dispatch,schedule.putAutomationRule,admin,recurringRule);
 const tick=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
 await tick(startMillis);await tick(startMillis);await tick(startMillis+60_000);await tick(startMillis+60_000);
 const recurringRuns=(await fixtureRpc(dispatch,schedule.listAutomationRuns,viewer,{ruleId,page:{pageSize:10}})).body.runs;
 assert.equal(recurringRuns.length,2);
 assert.equal(new Set(recurringRuns.map(r=>r.taskId)).size,2);
 for(const run of recurringRuns){
   assert.equal(run.status,AutomationRunStatus.COMMITTED);assert.ok(run.taskRequestId);
   const task=(await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId:run.taskId})).body.task;
   assert.equal(task?.accountId,accountId);assert.equal(task?.subject,recurringSubject);
 }
 // Combined C207/P434: ordinary Project owner, two real scheduled periods.
 const automaticProject=randomUUID(),automaticRule=randomUUID(),automaticStart=startMillis;
 await fixtureRpc(dispatch,p.createProject,admin,{...create,projectId:automaticProject,details:{...details,title:"Automatic recurring project"},precondition:pre()});
 const projectRule={ruleId:automaticRule,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
   taskSubject:"Unused primary",omitPrimaryTask:true,assigneeEmail:identity,scheduleAccountId:accountId,
   scheduleStartMillis:BigInt(automaticStart),scheduleIntervalSeconds:60n,
   draftActions:[{kind:AutomationActionKind.APPLY_PROJECT_TEMPLATE,key:"template",subject:"",dependsOn:[],
     applyProjectTemplate:{accountId,projectId:automaticProject,templateId,templateVersion:1n}}]};
 assert.equal((await fixtureRpcError(dispatch,schedule.putAutomationRule,viewer,{...projectRule,precondition:pre()})).status,403);
 await fixtureRpc(dispatch,schedule.putAutomationRule,admin,{...projectRule,precondition:pre()});
 const preview=(await fixtureRpc(dispatch,schedule.simulateAutomationRule,viewer,{ruleId:automaticRule,version:1n,scheduleOccurrenceMillis:BigInt(automaticStart)})).body;
 assert.equal(preview.hypotheticalEffects[0]?.expectedResourceVersion,1n);
 assert.equal(preview.hypotheticalEffects[0]?.applyProjectTemplate?.periodKey,"schedule-"+automaticStart);
 assert.equal((await fixtureRpc(dispatch,p.getProject,viewer,{projectId:automaticProject})).body.project?.version,1n);
 for(const period of [0,1]){
   const occurrence=automaticStart+period*60_000;
   for(const invocation of [1,2]){
     await tick(occurrence);
     const snapshot=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId:automaticProject})).body.project;
     const expected=BigInt(period+2);
     if(snapshot?.version!==expected){
       const runs=await sql(`SELECT a.source_schedule_millis AS occurrence,a.status,a.condition_outcome,
         a.attempt_count,a.failure_kind,a.last_error_code,e.action_number,e.last_error_code AS action_error,
         (SELECT COUNT(*) FROM crm_activity_automation_action_admissions d WHERE d.tenant=a.tenant AND d.run_seq=a.seq) AS admissions,
         (SELECT COUNT(*) FROM crm_projects_receipts r WHERE r.tenant=a.tenant AND r.resource_id=?) AS project_receipts
         FROM crm_activity_automation_runs a LEFT JOIN crm_activity_automation_action_execution e
         ON e.tenant=a.tenant AND e.run_seq=a.seq WHERE a.rule_id=? ORDER BY a.seq,e.action_number`,automaticProject,automaticRule);
       const history=await sql(`SELECT h.kind,h.attempt,h.action_number,h.error_code FROM crm_activity_automation_step_history h
         JOIN crm_activity_automation_runs a ON a.tenant=h.tenant AND a.seq=h.run_seq WHERE a.rule_id=? ORDER BY h.seq`,automaticRule);
       assert.fail(JSON.stringify({event:"crm.wave10.c207-p434-project-owner",period,invocation,occurrence,
         version:snapshot?.version.toString(),expected:expected.toString(),runs,history}));
     }
     assert.equal(snapshot.applications.length,period+1);
     assert.equal(snapshot.applications[period]?.periodKey,"schedule-"+occurrence);
   }
 }
 const automatic=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId:automaticProject})).body.project;
 assert.equal(automatic?.version,3n);
 assert.equal(automatic?.applications.length,2);
 assert.deepEqual(automatic?.applications.map(a=>[a.templateId,a.templateVersion,a.periodKey]),[
   [templateId,1n,"schedule-"+automaticStart],[templateId,1n,"schedule-"+(automaticStart+60_000)]]);
 assert.equal(automatic?.milestones.length,2);
 const automaticRuns=(await fixtureRpc(dispatch,schedule.listAutomationRuns,viewer,{ruleId:automaticRule,page:{pageSize:10}})).body.runs;
 assert.equal(automaticRuns.length,2);
 for(const run of automaticRuns){
   assert.equal(run.status,AutomationRunStatus.COMMITTED);
   const effect=run.actionEvidence[0];assert.ok(effect?.confirmedRequestId);
   assert.equal(effect.resourceId,automaticProject);
   const evidence=(await fixtureRpc(dispatch,p.getProject,admin,{projectId:automaticProject,receiptIdempotencyKey:effect.taskId})).body.confirmedMutation;
   assert.equal(evidence?.originalRequestId,effect.confirmedRequestId);
 }
 assert.deepEqual(await sql("SELECT version,actor,member_email FROM crm_projects_project_versions WHERE id=? ORDER BY version",automaticProject),[
   {version:1,actor:identity,member_email:identity},
   {version:2,actor:"service:crm-automation",member_email:null},
   {version:3,actor:"service:crm-automation",member_email:null}
 ]);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_users WHERE email='service:crm-automation'"),[{n:0}]);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_projects_project_versions WHERE id=? AND action='apply_template' AND actor='service:crm-automation'",automaticProject),[{n:2}]);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE subject_id=? AND action='projects.project.apply_template' AND actor='service:crm-automation'",automaticProject),[{n:2}]);
 assert.equal((await fixtureRpcError(dispatch,p.getProject,tenantB,{projectId:automaticProject})).status,404);
 await fixtureRpc(dispatch,schedule.putAutomationRule,admin,{...projectRule,enabled:false,precondition:pre(1n)});
 console.log(JSON.stringify({event:"crm.wave10.c207-p434-project-owner",result:"PASS",source_sha:sourceSha,actual_scheduler:true,two_periods:true,system_actor_without_member:true,original_receipts:true,simulation_no_write:true}));
 const firstRecurring=recurringRuns[0];assert.ok(firstRecurring);
 const recurringProject=await change({case:"linkTask",value:{milestoneId:application.applicationId+".m",taskId:firstRecurring.taskId,expectedTaskVersion:1n}});
 assert.equal(recurringProject.tasks.find(t=>t.taskId===firstRecurring.taskId)?.originalTaskRequestId,firstRecurring.taskRequestId);
 // Keep the rule's original revision visible for the browser checks below;
 // disable it before returning to the other native scenarios.

 assert.ok((await fixtureRpc(dispatch,p.listProjectHistory,viewer,{projectId,page:{pageSize:2}})).body.pageInfo?.nextPageToken);
 assert.equal((await fixtureRpc(dispatch,p.listProjects,viewer,{accountId,search:title,page:{pageSize:1}})).body.projects[0]?.projectId,projectId);
 assert.equal((await fixtureRpc(dispatch,p.getProject,viewer,{projectId,version:1n})).body.project?.version,1n);
 const grantId=randomUUID();
 await fixtureRpc(dispatch,p.changeProjectGrant,admin,{grantId,change:{case:"issue",value:{projectId,subject:external,expiresAt:{seconds:BigInt(Math.floor(Date.now()/1000)+3600),nanos:0}}},precondition:pre()});
 assert.equal((await fixtureRpc(dispatch,p.getProjectGrant,admin,{grantId})).body.grant?.subject,external);
 assert.equal((await fixtureRpc(dispatch,p.listProjectGrants,admin,{projectId})).body.grants.length,1);
 const projection=(await fixtureRpc(dispatch,p.getCustomerProject,tenantB,{grantId})).body.project;
 assert.equal(projection?.milestones.length,1);assert.equal(projection?.milestones[0]?.title,"Public milestone");
 assert.equal((await fixtureRpcError(dispatch,p.getCustomerProject,viewer,{grantId})).status,404);
 const profile=(memberIdentity:string)=>({memberIdentity,active:true,territories:["north"],availability:[window("2030-01-10T08:00:00","2030-01-10T18:00:00")],capacityMinutes:240,precondition:pre()});
 const firstProfile=profile(identity),techProfile=profile(tech);
 // A nonexistent civil time must not be persisted even with an explicit offset.
 const invalidProfile={...firstProfile,availability:[window("2030-03-31T02:30:00","2030-03-31T04:00:00","Europe/Warsaw",3600)]};
 assert.equal((await fixtureRpcError(dispatch,f.saveResourceProfile,admin,invalidProfile)).status,400);
 await fixtureRpc(dispatch,f.saveResourceProfile,admin,firstProfile);
 await fixtureRpc(dispatch,f.saveResourceProfile,admin,techProfile);
 assert.equal((await fixtureRpc(dispatch,f.saveResourceProfile,admin,techProfile)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,f.getResourceProfile,viewer,{memberIdentity:tech})).body.profile?.version,1n);
 assert.ok((await fixtureRpc(dispatch,f.listResourceProfiles,viewer,{})).body.profiles.some(x=>x.memberIdentity===tech));
 const reservation=(memberIdentity:string,start="08:00:00",end="09:00:00")=>({memberIdentity,profileVersion:1n,territory:"north",window:window("2030-01-10T"+start,"2030-01-10T"+end)});
 const appoint=(appointmentId:string,memberIdentity:string)=>({appointmentId,accountId,title:"W9C appointment",reservation:reservation(memberIdentity),precondition:pre()});
 const a=appoint(randomUUID(),identity),b=appoint(randomUUID(),identity);
 const race=await Promise.all([fixtureRpcRace(dispatch,f.reserveAppointment,admin,a),fixtureRpcRace(dispatch,f.reserveAppointment,admin,b)]);
 assert.equal(race.filter(r=>r.status===200).length,1);assert.equal(race.filter(r=>r.status===409).length,1);
 const winner=race[0]?.status===200?a:b,loser=winner===a?b:a;
 await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:winner.appointmentId,change:{case:"move",value:reservation(identity,"09:00:00","10:00:00")},precondition:pre(1n)});
 await fixtureRpc(dispatch,f.reserveAppointment,admin,loser);
 await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:loser.appointmentId,change:{case:"finish",value:AppointmentStatus.CANCELLED},precondition:pre(1n)});
 assert.equal((await fixtureRpc(dispatch,f.listAppointmentHistory,viewer,{appointmentId:winner.appointmentId})).body.appointments.length,2);
 assert.equal((await fixtureRpc(dispatch,f.getAppointment,viewer,{appointmentId:winner.appointmentId})).body.appointment?.version,2n);
 // Fill exactly the remaining three hours of the resource's four-hour capacity.
 const capacitySlot={...appoint(randomUUID(),identity),reservation:reservation(identity,"10:00:00","13:00:00")};
 await fixtureRpc(dispatch,f.reserveAppointment,admin,capacitySlot);
 const excessive={...appoint(randomUUID(),identity),reservation:reservation(identity,"13:00:00","14:00:00")};
 assert.equal((await fixtureRpcError(dispatch,f.reserveAppointment,admin,excessive)).status,409);
 await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:capacitySlot.appointmentId,change:{case:"finish",value:AppointmentStatus.CANCELLED},precondition:pre(1n)});
 // Both moves target the same interval; only one CAS+reservation may commit.
 const left={...appoint(randomUUID(),identity),reservation:reservation(identity,"10:00:00","11:00:00")};
 const right={...appoint(randomUUID(),identity),reservation:reservation(identity,"11:00:00","12:00:00")};
 await fixtureRpc(dispatch,f.reserveAppointment,admin,left);
 await fixtureRpc(dispatch,f.reserveAppointment,admin,right);
 const move=(appointmentId:string)=>({appointmentId,change:{case:"move" as const,value:reservation(identity,"12:00:00","13:00:00")},precondition:pre(1n)});
 const moving=await Promise.all([fixtureRpcRace(dispatch,f.changeAppointment,admin,move(left.appointmentId)),fixtureRpcRace(dispatch,f.changeAppointment,admin,move(right.appointmentId))]);
 assert.equal(moving.filter(r=>r.status===200).length,1);assert.equal(moving.filter(r=>r.status===409).length,1);
 for(const [index,slot] of [left,right].entries()){
   const version=moving[index]?.status===200?2n:1n;
   const saved=(await fixtureRpc(dispatch,f.getAppointment,viewer,{appointmentId:slot.appointmentId})).body.appointment;
   assert.equal(saved?.version,version);
   assert.equal(saved?.reservation?.window?.start?.seconds,version===2n?at("2030-01-10T12:00:00Z").seconds:at(index===0?"2030-01-10T10:00:00Z":"2030-01-10T11:00:00Z").seconds);
   await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:slot.appointmentId,change:{case:"finish",value:AppointmentStatus.CANCELLED},precondition:pre(version)});
 }
 const skillId=randomUUID();
 const skill=(await fixtureRpc(dispatch,SupportRoutingService.method.saveSupportSkill,admin,{skillId,name:"W9C specialist "+skillId,description:"Unassigned skill",active:true,precondition:pre()})).body.skill;
 assert.ok(skill);
 const mismatch={...appoint(randomUUID(),tech),reservation:{...reservation(tech),skills:[{skillId,skillVersion:skill.version}]}};
 assert.equal((await fixtureRpcError(dispatch,f.reserveAppointment,admin,mismatch)).status,400);
 const itemId=randomUUID(),versionId=randomUUID();
 await fixtureRpc(dispatch,CatalogService.method.createCatalogItem,admin,{itemId,versionId,kind:CatalogItemKind.PRODUCT,sku:"W9C-"+itemId.slice(0,8),name:"Part",description:"Fixture",category:"parts",family:"parts",unit:"each",lifecycle:CatalogLifecycle.ACTIVE,precondition:pre()});
 await fixtureRpc(dispatch,CatalogService.method.publishCatalogItem,admin,{itemId,versionId,precondition:pre(1n)});
 const workOrderId=randomUUID(),appointmentId=randomUUID(),workTitle="W9C mobile "+workOrderId;
 const order={workOrderId,source:{accountId,accountVersion:account.version,productRevisionId:versionId,supportCase:{sourceId:caseId,version:1n}},title:workTitle,instructions:"Inspect equipment",territory:"north",checklist:[{itemId:"inspect",title:"Inspection"}],precondition:pre()};
 await fixtureRpc(dispatch,f.createWorkOrder,admin,order);
 assert.equal((await fixtureRpc(dispatch,f.createWorkOrder,admin,order)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,f.createWorkOrder,viewer,order)).status,403);
 await fixtureRpc(dispatch,f.reserveAppointment,admin,{...appoint(appointmentId,tech),workOrderId,title:workTitle});
 assert.equal((await fixtureRpc(dispatch,f.listAppointments,viewer,{assignedToMe:true,accountId})).body.appointments[0]?.appointmentId,appointmentId);
 assert.equal((await fixtureRpc(dispatch,f.listWorkOrders,viewer,{assignedToMe:true,accountId})).body.workOrders[0]?.workOrderId,workOrderId);
 const start={workOrderId,expectedAppointmentVersion:1n,action:{case:"start" as const,value:true},precondition:pre(1n)};
 assert.equal((await fixtureRpcError(dispatch,f.performWorkOrder,admin,start)).status,403);
 assert.equal((await fixtureRpcError(dispatch,f.performWorkOrder,knownService,start)).status,403);
 await fixtureRpc(dispatch,f.performWorkOrder,viewer,start);
 assert.equal((await fixtureRpc(dispatch,f.performWorkOrder,viewer,start)).body.receipt?.replayed,true);
 const part={partRequestId:randomUUID(),catalogRevisionId:versionId,quantityCoefficient:125n,quantityScale:2,unit:"each",outcome:PartOutcome.UNKNOWN};
 const perform=async(action:NonNullable<Parameters<typeof fixtureRpc<typeof PerformWorkOrderRequestSchema,typeof PerformWorkOrderResponseSchema>>[3]["action"]>,version:bigint,actor=viewer)=>fixtureRpc(dispatch,f.performWorkOrder,actor,{workOrderId,expectedAppointmentVersion:1n,action,precondition:pre(version)});
 assert.equal((await fixtureRpcError(dispatch,f.performWorkOrder,viewer,{workOrderId,expectedAppointmentVersion:1n,action:{case:"requestPart",value:{...part,outcome:PartOutcome.CONFIRMED,externalReference:"unproven"}},precondition:pre(2n)})).status,400);
 await perform({case:"requestPart",value:part},2n);
 await perform({case:"rejectPart",value:{partRequestId:part.partRequestId,reason:"Unavailable"}},3n,admin);
 assert.equal((await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId})).body.workOrder?.parts[0]?.outcome,PartOutcome.REJECTED);
 // Exercise the real mobile technician UI and the existing shared recovery
 // hook. First request never reaches the Worker; retry sends the identical
 // original bytes and loses its successful acknowledgement. Reload must
 // recover solely from the receipt, never issue a third write.
 const recoveryBrowser=await chromium.launch({headless:true});
 try {
   const context=await recoveryBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:390,height:844},isMobile:true});
   const page=await context.newPage();
   await page.goto(base+"/#field-service?workOrderId="+workOrderId);
   const check=page.getByRole("checkbox",{name:"Inspection",exact:true});
   await expect(check).toBeEnabled();
   const assignmentLink=page.getByRole("link",{name:"Открыть назначение",exact:true});
   await expect(assignmentLink).toBeVisible();
   const assignmentRpc="**"+fixtureRpcPath(f.listAppointments);
   const assignmentAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const assignmentRoute=page.url();
   await page.route(assignmentRpc,route=>route.abort());
   await page.getByRole("button",{name:"Обновить назначение и наряд",exact:true}).click();
   await expect(page.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(assignmentLink).toHaveCount(0);
   await expect(page.getByText("Нет действующего назначения.",{exact:true})).toHaveCount(0);
   await expect(check).toBeDisabled();
   await page.unroute(assignmentRpc);
   await page.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(assignmentLink).toBeVisible();
   await expect(check).toBeEnabled();
   assert.equal(page.url(),assignmentRoute);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),assignmentAudit);
   console.log(JSON.stringify({event:"crm.native-w10c-assignment-confirmed-read",result:"PASS",source_sha:sourceSha,stale_hidden:true,no_false_empty:true,action_blocked:true,retry:true,no_read_audit:true}));
   const routePath="**/crm.projects.v2.FieldWorkService/PerformWorkOrder";
   let calls=0,originalBody:Buffer|null=null,originalRequestId:string|undefined;
   const lose=async(route:Route)=>{
     calls++;
     const body=route.request().postDataBuffer();
     assert.ok(body);
     if(calls===1){originalBody=body;await route.abort("internetdisconnected");return;}
     assert.equal(calls,2,"no duplicate technician write");
     assert.deepEqual(body,originalBody,"retry must use identical original command and key");
     const response=await route.fetch();
     assert.equal(response.status(),200);
     originalRequestId=response.headers()["x-request-id"];
     await route.abort("failed");
   };
   await page.route(routePath,lose);
   await check.click();
   const retry=page.getByRole("button",{name:"Повторить исходную операцию",exact:true});
   await expect(retry).toBeEnabled();
   assert.equal((await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId})).body.workOrder?.version,4n);
   await retry.click();
   await expect(retry).toBeVisible();
   await expect.poll(()=>calls).toBe(2);
   await expect.poll(()=>originalRequestId).toBeTruthy();
   await expect(retry).toBeEnabled();
   const marker=await page.evaluate(()=>JSON.parse(sessionStorage.getItem("crm.field-work.pending.v1")??"null") as {resourceId:string;key:string;expectedVersion:string}|null);
   assert.ok(marker);assert.deepEqual(Object.keys(marker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(marker.resourceId,"order/"+workOrderId);assert.equal(marker.expectedVersion,"4");
   const accept=(dialog:import("playwright").Dialog)=>void dialog.accept();
   page.on("dialog",accept);try{await page.reload();}finally{page.off("dialog",accept);}
   const recover=page.getByRole("button",{name:"Проверить результат записи",exact:true});
   await expect(recover).toBeVisible();await recover.click();
   await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem("crm.field-work.pending.v1"))).toBe(null);
   await expect(check).toBeChecked();
   assert.equal(calls,2);
   const readback=(await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId,receiptIdempotencyKey:marker.key})).body;
   assert.equal(readback.workOrder?.version,5n);assert.equal(readback.confirmedMutation?.originalRequestId,originalRequestId);
   assert.ok(originalRequestId);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE request_id=? AND action='projects.work_order.check'",originalRequestId))[0]?.n),1);
   console.log(JSON.stringify({event:"crm.projects.mobile-recovery",result:"PASS",source_sha:sourceSha,original_key_retry:true,opaque_marker:true,receipt_recovery:true,one_audit:true}));

   // Separate real offline conflict: the open mobile tab retains exactly
   // one intent while a second signed request advances the owner version.
   const conflictOrderId=randomUUID(),conflictAppointmentId=randomUUID();
   await fixtureRpc(dispatch,f.createWorkOrder,admin,{workOrderId:conflictOrderId,source:{accountId,accountVersion:account.version},
     title:"W10C offline conflict",instructions:"Offline fixture",territory:"north",
     checklist:[{itemId:"sync",title:"Offline sync step"},{itemId:"offline",title:"Offline step"},{itemId:"concurrent",title:"Concurrent step"}],precondition:pre()});
   await fixtureRpc(dispatch,f.reserveAppointment,admin,{...appoint(conflictAppointmentId,tech),reservation:reservation(tech,"10:00:00","11:00:00"),workOrderId:conflictOrderId});
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,action:{case:"start",value:true},precondition:pre(1n)});
   await page.unroute(routePath);
   await page.goto(base+"/#field-service?workOrderId="+conflictOrderId);
   const offline=page.getByRole("checkbox",{name:"Offline step",exact:true});
   const concurrent=page.getByRole("checkbox",{name:"Concurrent step",exact:true});
   const sync=page.getByRole("checkbox",{name:"Offline sync step",exact:true});
   await expect(sync).toBeEnabled();
   const beforeSync=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   // Actual disconnected browser, no competing owner mutation. Retain the
   // original intent and explicitly retry after reconnect, not a new edit.
   await context.setOffline(true);
   try{
     await sync.click();
     await expect(retry).toBeEnabled();
     await expect(sync).not.toBeChecked();
     await expect(page.getByText(/Нет сети\. Операция/)).toBeVisible();
   }finally{await context.setOffline(false);}
   const syncMarker=await page.evaluate(()=>JSON.parse(sessionStorage.getItem("crm.field-work.pending.v1")??"null") as {resourceId:string;key:string;expectedVersion:string}|null);
   assert.ok(syncMarker);assert.equal(syncMarker.resourceId,"order/"+conflictOrderId);assert.equal(syncMarker.expectedVersion,"2");
   assert.deepEqual(Object.keys(syncMarker).sort(),["expectedVersion","key","resourceId"]);
   const beforeRetry=(await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId:conflictOrderId,receiptIdempotencyKey:syncMarker.key})).body;
   assert.equal(beforeRetry.workOrder?.version,2n);assert.equal(beforeRetry.confirmedMutation,undefined);
   assert.equal(beforeRetry.workOrder?.checklist.find(item=>item.itemId==="sync")?.completed,false);
   const syncResponse=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(f.performWorkOrder))&&r.request().method()==="POST");
   await retry.click();
   const committedSync=await syncResponse;
   assert.equal(committedSync.status(),200);
   await expect(sync).toBeChecked();
   await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem("crm.field-work.pending.v1"))).toBe(null);
   await expect(retry).toHaveCount(0);
   const synced=(await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId:conflictOrderId,receiptIdempotencyKey:syncMarker.key})).body;
   assert.equal(synced.workOrder?.version,3n);
   assert.equal(synced.workOrder?.checklist.find(item=>item.itemId==="sync")?.completed,true);
   const syncRequestId=committedSync.headers()["x-request-id"];
   assert.ok(syncRequestId);assert.equal(synced.confirmedMutation?.originalRequestId,syncRequestId);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE request_id=? AND action='projects.work_order.check'",syncRequestId))[0]?.n),1);
   const afterSync=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   assert.equal(Number(afterSync[0]?.n)-Number(beforeSync[0]?.n),1);
   await page.reload();
   await expect(sync).toBeChecked();
   await expect(offline).toBeEnabled();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'"),afterSync);
   console.log(JSON.stringify({event:"crm.browser-w10c-offline-sync",result:"PASS",source_sha:sourceSha,real_offline:true,
     explicit_reconnect_retry:true,original_key_receipt:true,one_version:true,one_audit:true,reload:true}));
   const beforeConflict=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   await context.setOffline(true);
   try{
     await offline.click();
     await expect(retry).toBeEnabled();
     await expect(offline).not.toBeChecked();
     await expect(page.getByText(/Нет сети\. Операция/)).toBeVisible();
   }finally{await context.setOffline(false);}
   const offlineMarker=await page.evaluate(()=>JSON.parse(sessionStorage.getItem("crm.field-work.pending.v1")??"null") as {resourceId:string;key:string;expectedVersion:string}|null);
   assert.ok(offlineMarker);assert.equal(offlineMarker.resourceId,"order/"+conflictOrderId);assert.equal(offlineMarker.expectedVersion,"3");assert.notEqual(offlineMarker.key,syncMarker.key);
   assert.deepEqual(Object.keys(offlineMarker).sort(),["expectedVersion","key","resourceId"]);
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,
     action:{case:"check",value:{itemId:"concurrent",completed:true}},precondition:pre(3n)});
   const staleResponse=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(f.performWorkOrder)));
   await retry.click();
   assert.equal((await staleResponse).status(),409);
   await expect(retry).toBeEnabled();
   await page.getByRole("button",{name:"Обновить назначение и наряд",exact:true}).click();
   await expect(concurrent).toBeChecked();
   await expect(offline).not.toBeChecked();
   await expect(offline).toBeDisabled();
   const acceptReview=(dialog:import("playwright").Dialog)=>void dialog.accept();
   page.on("dialog",acceptReview);
   try{
     await page.getByRole("button",{name:"Перейти к сверке квитанции",exact:true}).click();
     await expect(page.getByText(/Совпадающее подтверждение отсутствует\. Это не доказывает откат записи/)).toBeVisible();
     await expect(retry).toHaveCount(0);
     await expect(offline).toBeDisabled();
     const rejected=(await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId:conflictOrderId,receiptIdempotencyKey:offlineMarker.key})).body;
     assert.equal(rejected.confirmedMutation,undefined);assert.equal(rejected.workOrder?.version,4n);
     assert.equal((await fixtureRpcError(dispatch,f.getWorkOrder,tenantB,{workOrderId:conflictOrderId,receiptIdempotencyKey:offlineMarker.key})).status,404);
     await page.getByRole("button",{name:"Прекратить восстановление",exact:true}).click();
   }finally{page.off("dialog",acceptReview);}
   await expect(offline).toBeEnabled();
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.field-work.pending.v1")),null);
   const acceptedResponse=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(f.performWorkOrder)));
   await offline.click();
   assert.equal((await acceptedResponse).status(),200);
   await expect(offline).toBeChecked();
   const finalConflict=(await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId:conflictOrderId})).body.workOrder;
   assert.equal(finalConflict?.version,5n);
   assert.ok(finalConflict?.checklist.every(c=>c.completed));
   const afterConflict=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   assert.equal(Number(afterConflict[0]?.n)-Number(beforeConflict[0]?.n),2);
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,
     action:{case:"complete",value:{summary:"Conflict resolved",evidenceReference:"offline-fixture"}},precondition:pre(5n)});
   await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:conflictAppointmentId,change:{case:"finish",value:AppointmentStatus.FINISHED},precondition:pre(1n)});
   console.log(JSON.stringify({event:"crm.native-w10c-offline-conflict",result:"PASS",source_sha:sourceSha,real_offline:true,cas_conflict:true,receipt_unknown:true,tenant_isolation:true,explicit_review:true,two_commits:true}));
 }finally{await recoveryBrowser.close();}

 await perform({case:"complete",value:{summary:"Equipment inspected",evidenceReference:"report-W9C"}},5n);
 assert.equal((await fixtureRpc(dispatch,f.getWorkOrder,viewer,{workOrderId})).body.workOrder?.status,WorkStatus.COMPLETED);
 assert.equal((await fixtureRpc(dispatch,f.listWorkOrderHistory,viewer,{workOrderId})).body.workOrders.length,6);
 await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId,change:{case:"finish",value:AppointmentStatus.FINISHED},precondition:pre(1n)});
 assert.equal((await fixtureRpcError(dispatch,f.getWorkOrder,tenantB,{workOrderId})).status,404);
 const before=await sql("SELECT count(*) AS n FROM crm_projects_receipts");
 await sql("CREATE TRIGGER w9c_test_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='projects.project.edit' BEGIN SELECT RAISE(ABORT,'W9C_TEST_ROLLBACK'); END");
 const edit={projectId,change:{case:"edit" as const,value:{...details,title:title+" revised"}},precondition:pre(v)};
 try{assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,edit)).status,503);}
 finally{await sql("DROP TRIGGER w9c_test_rollback");}
 assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_projects_receipts"),before);
 await fixtureRpc(dispatch,p.changeProject,admin,edit);
 assert.equal((await fixtureRpc(dispatch,p.changeProject,admin,edit)).body.receipt?.replayed,true);
 const browser=await chromium.launch({headless:true});
 try {
   const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:390,height:844},isMobile:true});
   const page=await context.newPage();
   const originalRun=automaticRuns[0];assert.ok(originalRun?.omitPrimaryTask);
   const runParams=new URLSearchParams({ruleId:automaticRule,ruleVersion:originalRun.ruleVersion.toString(),
     sourceId:originalRun.sourceId,sourceType:String(originalRun.sourceType)});
   await page.goto(base+"/#automation?"+runParams.toString());
   const confirmedActions=page.getByRole("region",{name:"Действия запуска",exact:true});
   const projectResult=confirmedActions.getByRole("link",{name:"Открыть проект",exact:true});
   await expect(projectResult).toHaveAttribute("href","#projects?projectId="+automaticProject);
   await expect(page.locator('a[href^="#tasks?"][href*="taskId="]')).toHaveCount(0);
   await projectResult.click();
   await expect(page.getByRole("heading",{name:"Automatic recurring project",exact:true})).toBeVisible();
   // Customer360 contains immutable Project owner coordinates, not synthetic UI events.
   const beforeTimeline=await sql("SELECT count(*) AS n FROM crm_audit");
   await page.goto(base+"/#accounts/"+accountId);
   const timeline=page.getByRole("region",{name:"Междоменная история клиента",exact:true});
   const milestoneEvents=timeline.getByRole("listitem").filter({hasText:"Этап проекта завершён"});
   await expect(milestoneEvents).toHaveCount(2);
   await expect(milestoneEvents.filter({hasText:"версия "+firstCompletionVersion.toString()})).toHaveCount(1);
   await expect(milestoneEvents.filter({hasText:"версия "+secondCompletionVersion.toString()})).toHaveCount(1);
   await milestoneEvents.first().getByRole("link",{name:"Проект "+projectId,exact:true}).click();
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   await page.goBack();
   await expect(milestoneEvents).toHaveCount(2);
   await page.reload();
   await expect(milestoneEvents).toHaveCount(2);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),beforeTimeline);
   await page.goto(base+"/#projects?projectId="+projectId);
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   await expect(page.getByRole("button",{name:"Добавить направление",exact:true})).toHaveCount(0);
   const linkedTask=page.getByRole("listitem").filter({has:page.getByRole("link",{name:"W9C linked original",exact:true})});
   await expect(linkedTask.getByText(/Задача выполнена.*Ответственный:.*срок/)).toBeVisible();
   await expect(linkedTask.getByText("Исходная версия связи: 1",{exact:true})).toBeVisible();
   const projectTaskAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const projectTaskRpc="**"+fixtureRpcPath(TaskService.method.listTasks);
   await page.route(projectTaskRpc,route=>route.abort("failed"));
   try{
     await page.getByRole("button",{name:"Обновить связанные задачи",exact:true}).click();
     await expect(page.getByText("Актуальное состояние задачи не подтверждено.",{exact:true}).first()).toBeVisible();
     await expect(page.getByRole("link",{name:"W9C linked original",exact:true})).toHaveCount(0);
   }finally{await page.unroute(projectTaskRpc);}
   await page.getByRole("button",{name:"Обновить связанные задачи",exact:true}).click();
   await expect(linkedTask.getByRole("link",{name:"W9C linked original",exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),projectTaskAudit);
   const taskRead=(await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId})).body.task;
   assert.deepEqual(taskRead?.owner?.owner,owner.owner);
   assert.equal(taskRead?.dueAt?.seconds,taskCreate.dueAt.seconds);
   assert.equal(taskRead?.dueAt?.nanos,taskCreate.dueAt.nanos);
   await linkedTask.getByRole("link",{name:"W9C linked original",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Карточка задачи",exact:true})).toBeVisible();
   await expect(page.getByRole("heading",{name:"W9C linked original",exact:true})).toBeVisible();
   await expect(page.getByText("ID: "+taskId+" · версия "+taskRead?.version.toString(),{exact:true})).toBeVisible();
   await expect(page.getByText("Ответственный: "+identity,{exact:true})).toBeVisible();
   await page.goBack();
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   const decisionSection=page.locator("section").filter({has:page.getByRole("heading",{name:/Risk follow-up/,exact:false})}).last();
   await expect(decisionSection).toContainText("источник Risk");
   await expect(decisionSection).toContainText(tech);
   await expect(decisionSection.getByText("ID: risk-decision",{exact:true})).toBeVisible();
   await decisionSection.getByRole("button",{name:"Перейти к источнику: Risk",exact:true}).press("Enter");
   const riskHeading=page.getByRole("heading",{name:"Риск: Risk",exact:true});
   await expect(riskHeading).toBeFocused();
   await expect(riskHeading.locator("..")).toContainText("Mitigated");
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),projectTaskAudit);
   console.log(JSON.stringify({event:"crm.browser-w10c-project-task-risk",result:"PASS",source_sha:sourceSha,
     original_task_link:true,owner_and_due:true,back:true,decision_source_and_owner:true,source_focus:true,task_failure_hides_stale:true,no_read_audit:true}));
   await page.reload();await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   const applicationRegion=page.getByRole("region",{name:"Применение шаблона "+application.applicationId,exact:true});
   const applicationAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   await expect(applicationRegion.getByText("ID шаблона: "+templateId+" · версия 1 · период "+application.periodKey,{exact:true})).toBeVisible();
   const revisionRpc="**"+fixtureRpcPath(p.getWorkTemplate);
   await page.route(revisionRpc,route=>route.abort());
   try{
     await applicationRegion.getByRole("button",{name:"Открыть применённую редакцию",exact:true}).click();
     await expect(applicationRegion.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
     await expect(applicationRegion.getByText(/^Применённый шаблон:/)).toHaveCount(0);
   }finally{await page.unroute(revisionRpc);}
   await applicationRegion.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(applicationRegion.getByText("Применённый шаблон: Template · v1",{exact:true})).toBeVisible();
   await expect(applicationRegion.getByText(/Template next/)).toHaveCount(0);
   await page.reload();
   await applicationRegion.getByRole("button",{name:"Открыть применённую редакцию",exact:true}).click();
   await expect(applicationRegion.getByText("Применённый шаблон: Template · v1",{exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),applicationAudit);
   console.log(JSON.stringify({event:"crm.browser-w10c-applied-template",result:"PASS",source_sha:sourceSha,original_version:true,replay:true,duplicate_period_denied:true,read_fault_recovery:true,reload:true,no_read_audit:true}));
   const recurringSection=page.getByRole("region",{name:"Расписание задач клиента"});
   await expect(recurringSection.getByText(recurringSubject,{exact:false})).toBeVisible();
   await expect(recurringSection.getByText("Unused primary",{exact:false})).toHaveCount(0);
   await recurringSection.getByRole("button",{name:"Показать запуски",exact:true}).click();
   await expect(recurringSection.getByRole("link",{name:"Открыть созданную задачу",exact:true})).toHaveCount(2);
   await expect(recurringSection.getByRole("button",{name:"Связать периодическую задачу",exact:true})).toHaveCount(0);
   const runRpc="**"+fixtureRpcPath(schedule.listAutomationRuns);
   const runAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   await page.route(runRpc,route=>route.abort());
   await recurringSection.getByRole("button",{name:"Обновить запуски",exact:true}).click();
   await expect(recurringSection.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(recurringSection.getByRole("link",{name:"Открыть созданную задачу",exact:true})).toHaveCount(0);
   await expect(recurringSection.getByText("Запусков текущей версии пока нет.",{exact:true})).toHaveCount(0);
   await page.unroute(runRpc);
   await recurringSection.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(recurringSection.getByRole("link",{name:"Открыть созданную задачу",exact:true})).toHaveCount(2);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),runAudit);
   const filters=new URLSearchParams({accountId,owner:"actor:"+identity,day:"2030-01-10",search:title});
   const selectionAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const selectedSource=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
   assert.ok(selectedSource?.details?.deadline);
   assert.equal(selectedSource.details.deadline.seconds,details.deadline.seconds);
   assert.equal(selectedSource.details.deadline.nanos,details.deadline.nanos);
   await page.goto(base+"/#projects?"+filters.toString());
   const settings=(await fixtureRpc(dispatch,MemberService.method.getWorkspaceSettings,viewer,{})).body.settings;
   assert.ok(settings?.values);
   await expect(page.locator("[data-workspace-date-version]")).toHaveAttribute("data-workspace-date-version",settings.version.toString());
   const deadlineText=await page.evaluate(({ms,locale,zone})=>
     new Date(ms).toLocaleString(locale,zone?{timeZone:zone}:undefined),{
       ms:Number(selectedSource.details.deadline.seconds)*1000+Math.floor(selectedSource.details.deadline.nanos/1_000_000),
       locale:settings.version>0n?settings.values.formatLocale:undefined,
       zone:settings.values.displayTimezone
     });
   const fromList=page.getByRole("link",{name:"Открыть проект",exact:true});
   await expect(fromList).toBeVisible();
   await fromList.click();
   await expect(page.getByText("ID: "+projectId,{exact:true})).toBeVisible();
   await expect(page.getByText("Клиент:",{exact:false}).filter({hasText:"срок "+deadlineText}).first()).toBeVisible();
   await page.getByRole("link",{name:"К портфелю",exact:true}).click();
   const selectedPanel=page.getByRole("region",{name:"Выбранный проект",exact:true});
   const assertSelected=async()=>{
     await expect(selectedPanel.getByText(title+" revised",{exact:true})).toBeVisible();
     await expect(selectedPanel.getByText("ID: "+projectId,{exact:true})).toBeVisible();
     await expect(selectedPanel.getByText("Срок: "+deadlineText,{exact:true})).toBeVisible();
     const current=new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
     assert.equal(current.get("selectedProjectId"),projectId);
     for(const [key,value] of filters)assert.equal(current.get(key),value);
   };
   await assertSelected();
   await page.getByRole("link",{name:"Канбан",exact:true}).click();
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   await assertSelected();
   await page.getByRole("link",{name:"Календарь",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Календарь сроков",exact:true})).toBeVisible();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toBeVisible();
   await assertSelected();
   await page.getByRole("link",{name:"Хронология",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Хронология проектов",exact:true})).toBeVisible();
   await page.reload();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toBeVisible();
   for(const [key,value] of filters)assert.equal(new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get(key),value);
   await assertSelected();
   await page.goBack();await expect(page.getByRole("heading",{name:"Календарь сроков",exact:true})).toBeVisible();
   await assertSelected();
   await selectedPanel.getByRole("link",{name:"Открыть выбранный проект",exact:true}).click();
   await expect(page.getByText("ID: "+projectId,{exact:true})).toBeVisible();
   await page.goBack();
   await assertSelected();
   await selectedPanel.getByRole("link",{name:"Снять выбор проекта",exact:true}).click();
   await expect(selectedPanel).toHaveCount(0);
   await page.goBack();
   await assertSelected();
   const foreignContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":tenantB}});
   try{
     const foreignPage=await foreignContext.newPage();
     await foreignPage.goto(base+"/#projects?selectedProjectId="+encodeURIComponent(projectId));
     const foreignPanel=foreignPage.getByRole("region",{name:"Выбранный проект",exact:true});
     await expect(foreignPanel.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
     await expect(foreignPanel.getByText(title+" revised",{exact:true})).toHaveCount(0);
     await expect(foreignPanel.getByRole("link",{name:"Открыть выбранный проект",exact:true})).toHaveCount(0);
   }finally{await foreignContext.close();}
   assert.deepEqual((await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project,selectedSource);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),selectionAudit);
   console.log(JSON.stringify({event:"crm.browser-w10c-project-selection",result:"PASS",source_sha:sourceSha,exact_id:true,deadline:true,views:true,filters:true,back_reload:true,clear:true,tenant_denial:true,no_read_audit:true}));
   const projectRoute=page.url(),projectRpc="**"+fixtureRpcPath(p.listProjects);
   const projectAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   await page.route(projectRpc,route=>route.abort());
   await page.getByRole("button",{name:"Обновить проекты",exact:true}).click();
   await expect(page.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toHaveCount(0);
   await expect(page.getByText("Проектов не найдено.",{exact:true})).toHaveCount(0);
   await expect(page.getByText("Нет событий на выбранную дату.",{exact:true})).toHaveCount(0);
   await page.unroute(projectRpc);await page.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toBeVisible();
   assert.equal(page.url(),projectRoute);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),projectAudit);
   const adminContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin}});
   const ap=await adminContext.newPage();await ap.goto(base+"/#projects?projectId="+projectId);
   const grantCard=ap.locator("section").filter({has:ap.getByRole("heading",{name:"Клиентский доступ",exact:true})}).last();
   const historyCard=ap.locator("section").filter({has:ap.getByRole("heading",{name:"История проекта",exact:true})}).last();
   const grantLink=grantCard.getByRole("link",{name:"Клиентское представление",exact:true});
   const grantIssue=grantCard.getByRole("button",{name:"Выдать доступ",exact:true});
   const grantRevoke=grantCard.getByRole("button",{name:"Отозвать",exact:true});
   await expect(grantLink).toHaveAttribute("href","#customer-project?grantId="+grantId);
   await expect(grantIssue).toBeEnabled();
   const historyHead=(await fixtureRpc(dispatch,p.listProjectHistory,admin,{projectId,page:{pageSize:25}})).body.entries[0];
   assert.ok(historyHead?.originalRequestId);
   const historyRow=historyCard.getByText("запрос "+historyHead.originalRequestId,{exact:false});
   await expect(historyRow).toBeVisible();
   const accessReadAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const grantsRpc="**"+fixtureRpcPath(p.listProjectGrants);
   const historyRpc="**"+fixtureRpcPath(p.listProjectHistory);
   await ap.route(grantsRpc,route=>route.abort("failed"));
   await ap.route(historyRpc,route=>route.abort("failed"));
   try{
     await grantCard.getByRole("button",{name:"Обновить разрешения",exact:true}).click();
     await historyCard.getByRole("button",{name:"Обновить историю проекта",exact:true}).click();
     await expect(grantCard.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
     await expect(historyCard.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
     await expect(grantLink).toHaveCount(0);await expect(grantRevoke).toHaveCount(0);
     await expect(grantIssue).toBeDisabled();
     await expect(grantCard.getByText("Клиентские разрешения не выданы.",{exact:true})).toHaveCount(0);
     await expect(historyRow).toHaveCount(0);
     await expect(historyCard.getByText("На этой странице событий нет.",{exact:true})).toHaveCount(0);
   }finally{await ap.unroute(grantsRpc);await ap.unroute(historyRpc);}
   await grantCard.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await historyCard.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(grantLink).toBeVisible();await expect(grantRevoke).toBeEnabled();
   await expect(grantIssue).toBeEnabled();await expect(historyRow).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),accessReadAudit);
   const adminRecurrence=ap.getByRole("region",{name:"Расписание задач клиента",exact:true});
   await expect(adminRecurrence.getByText(recurringSubject,{exact:false})).toBeVisible();
   await expect(adminRecurrence.getByText("Unused primary",{exact:false})).toHaveCount(0);
   await adminRecurrence.getByRole("button",{name:"Показать запуски",exact:true}).click();
   await expect(adminRecurrence.getByRole("link",{name:"Открыть созданную задачу",exact:true})).toHaveCount(2);
   const secondRecurring=recurringRuns.find(run=>run.taskId!==firstRecurring.taskId);
   assert.ok(secondRecurring);
   const pendingLink=adminRecurrence.getByRole("button",{name:"Связать периодическую задачу",exact:true});
   await expect(pendingLink).toHaveCount(1);
   const linkAudit=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.project.link_task'");
   await adminRecurrence.getByLabel("Этап для периодической задачи",{exact:true}).selectOption(application.applicationId+".m");
   await pendingLink.click();
   await expect(adminRecurrence.getByText("Связана с этапом: Milestone",{exact:true})).toHaveCount(2);
   await expect(pendingLink).toHaveCount(0);
   const linkRead=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
   assert.equal(linkRead?.tasks.find(link=>link.taskId===secondRecurring.taskId)?.originalTaskRequestId,secondRecurring.taskRequestId);
   assert.equal(linkRead?.tasks.filter(link=>link.taskId===secondRecurring.taskId).length,1);
   const linkAfter=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.project.link_task'");
   assert.equal(Number(linkAfter[0]?.n)-Number(linkAudit[0]?.n),1);
   await ap.reload();
   await adminRecurrence.getByRole("button",{name:"Показать запуски",exact:true}).click();
   await expect(adminRecurrence.getByText("Связана с этапом: Milestone",{exact:true})).toHaveCount(2);
   await expect(pendingLink).toHaveCount(0);
   console.log(JSON.stringify({event:"crm.native-w10c-recurring-project-link",result:"PASS",source_sha:sourceSha,original_task_receipt:true,no_duplicate:true,viewer_read_only:true,reload:true,read_fault_recovery:true,one_link_audit:true}));
   // C207/P434: a newer revision must not duplicate the original
   // period; a distinct period must actually expand the new revision once.
   const templateSelect=ap.getByLabel("Шаблон",{exact:true});
   const periodInput=ap.getByLabel("Период выполнения",{exact:true});
   const applyButton=ap.getByRole("button",{name:"Применить выбранную версию",exact:true});
   const beforePeriod=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
   assert.ok(beforePeriod);
   const periodAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const periodReceipts=await sql("SELECT count(*) AS n FROM crm_projects_receipts");
   await templateSelect.selectOption(templateId);
   await periodInput.fill(application.periodKey);
   await expect(applyButton).toBeDisabled();
   await expect(ap.getByText("Шаблон уже применён на этот период · версия 1 · применение "+application.applicationId+". Выберите другой период.",{exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),periodAudit);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_projects_receipts"),periodReceipts);
   const nextPeriod="2030-01-11";
   await periodInput.fill(nextPeriod);
   await expect(applyButton).toBeEnabled();
   const periodResponse=ap.waitForResponse(response=>response.url().endsWith(fixtureRpcPath(p.changeProject))&&response.request().method()==="POST");
   await applyButton.click();
   const appliedResponse=await periodResponse;
   assert.equal(appliedResponse.status(),200);
   const periodRequestId=appliedResponse.headers()["x-request-id"];
   assert.ok(periodRequestId);
   const nextApplication=ap.getByText("ID шаблона: "+templateId+" · версия 2 · период "+nextPeriod,{exact:true});
   await expect(nextApplication).toBeVisible();
   const afterPeriod=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project;
   assert.ok(afterPeriod);
   assert.equal(afterPeriod.version,beforePeriod.version+1n);
   const instance=afterPeriod.applications.find(a=>a.templateId===templateId&&a.periodKey===nextPeriod);
   assert.ok(instance);assert.equal(instance.templateVersion,2n);
   assert.equal(afterPeriod.applications.filter(a=>a.templateId===templateId&&a.periodKey===nextPeriod).length,1);
   assert.equal(afterPeriod.workstreams.length,beforePeriod.workstreams.length+1);
   assert.equal(afterPeriod.milestones.length,beforePeriod.milestones.length+1);
   assert.equal(afterPeriod.workstreams.find(a=>a.workstreamId===instance.applicationId+".stream")?.title,"Stream");
   assert.equal(afterPeriod.milestones.find(a=>a.milestoneId===instance.applicationId+".m")?.workstreamId,instance.applicationId+".stream");
   // History is ascending by version; consume owner-issued keyset tokens
   // and prove the newly committed version rather than assuming newest-first.
   let historyToken="",expectedHistoryVersion=1n;
   const historyTokens=new Set<string>();
   do{
     const history=(await fixtureRpc(dispatch,p.listProjectHistory,viewer,{projectId,page:{pageSize:5,pageToken:historyToken}})).body;
     assert.ok(history.entries.length>0&&history.entries.length<=5);
     for(const entry of history.entries){
       assert.equal(entry.version,expectedHistoryVersion++);
       assert.ok(entry.version<=afterPeriod.version);
       if(entry.version===afterPeriod.version){
         assert.equal(entry.action,"apply_template");
         assert.equal(entry.originalRequestId,periodRequestId);
       }
     }
     historyToken=history.pageInfo?.nextPageToken??"";
     if(historyToken){assert.ok(!historyTokens.has(historyToken));historyTokens.add(historyToken);}
   }while(historyToken);
   assert.equal(expectedHistoryVersion,afterPeriod.version+1n);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_projects_receipts WHERE resource_id=? AND version=? AND original_request_id=?",projectId,Number(afterPeriod.version),periodRequestId))[0]?.n),1);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE request_id=? AND action='projects.project.apply_template'",periodRequestId))[0]?.n),1);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit"))[0]?.n)-Number(periodAudit[0]?.n),1);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_projects_receipts"))[0]?.n)-Number(periodReceipts[0]?.n),1);
   await ap.reload();await expect(nextApplication).toBeVisible();
   await templateSelect.selectOption(templateId);await periodInput.fill(nextPeriod);
   await expect(applyButton).toBeDisabled();
   assert.deepEqual((await fixtureRpc(dispatch,p.getProject,viewer,{projectId})).body.project,afterPeriod);
   assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit"))[0]?.n)-Number(periodAudit[0]?.n),1);
   console.log(JSON.stringify({event:"crm.browser-w10c-repeatable-template-period",result:"PASS",source_sha:sourceSha,duplicate_across_revisions:true,new_period_expansion:true,one_version:true,one_receipt:true,one_audit:true,ascending_history_keyset:true,reload:true,automatic_expansion:false}));
   await ap.getByRole("link",{name:"Настроить повторяющуюся задачу",exact:true}).click();
   await expect(ap.getByLabel("Событие запуска",{exact:true})).toHaveValue(String(AutomationTrigger.SCHEDULE_DUE));
   await expect(ap.getByLabel("Клиент для расписания",{exact:true})).toHaveValue(accountId);
   await ap.reload();await expect(ap.getByLabel("Клиент для расписания",{exact:true})).toHaveValue(accountId);
   // A real reservation from the work-order screen must refresh the
   // linked projection without reload or navigation.
   const uiOrderId=randomUUID(),uiTitle="W10C dispatch "+uiOrderId;
   await fixtureRpc(dispatch,f.createWorkOrder,admin,{workOrderId:uiOrderId,source:{accountId,accountVersion:account.version},title:uiTitle,instructions:"Verify dispatch refresh",territory:"north",checklist:[],precondition:pre()});
   await ap.goto(base+"/#field-service?workOrderId="+uiOrderId);
   await expect(ap.getByText("Нет действующего назначения.",{exact:true})).toBeVisible();
   await ap.getByLabel("Сотрудник / техник",{exact:true}).selectOption(tech);
   await ap.getByLabel("Часовой пояс IANA",{exact:true}).fill("UTC");
   await ap.getByLabel("Начало, местное время",{exact:true}).fill("2030-01-10T14:00:00");
   await ap.getByLabel("Конец, местное время",{exact:true}).fill("2030-01-10T15:00:00");
   await ap.getByRole("button",{name:"Зарезервировать",exact:true}).click();
   await expect(ap.getByRole("link",{name:"Открыть назначение",exact:true})).toBeVisible();
   await expect(ap.getByRole("button",{name:"Зарезервировать",exact:true})).toHaveCount(0);
   const savedAppointments=(await fixtureRpc(dispatch,f.listAppointments,admin,{workOrderId:uiOrderId,status:AppointmentStatus.RESERVED})).body.appointments;
   assert.equal(savedAppointments.length,1);
   const savedAppointment=savedAppointments[0]!;
   assert.equal(savedAppointment.reservation?.memberIdentity,tech);
   await ap.reload();
   await expect(ap.getByRole("link",{name:"Открыть назначение",exact:true})).toBeVisible();
   await ap.getByRole("link",{name:"Открыть назначение",exact:true}).click();
   // P385: move the same confirmed appointment to another eligible
   // technician and window. The original slot must become reservable.
   const occupiedOld={...appoint(randomUUID(),tech),reservation:reservation(tech,"14:00:00","15:00:00")};
   assert.equal((await fixtureRpcError(dispatch,f.reserveAppointment,admin,occupiedOld)).status,409);
   await ap.getByLabel("Сотрудник / техник",{exact:true}).selectOption(identity);
   await ap.getByLabel("Начало, местное время",{exact:true}).fill("2030-01-10T15:00:00");
   await ap.getByLabel("Конец, местное время",{exact:true}).fill("2030-01-10T16:00:00");
   await ap.getByRole("button",{name:"Перенести",exact:true}).click();
   await expect(ap.getByText(/^v2 · Зарезервировано/)).toBeVisible();
   const moved=(await fixtureRpc(dispatch,f.getAppointment,viewer,{appointmentId:savedAppointment.appointmentId})).body.appointment;
   assert.equal(moved?.appointmentId,savedAppointment.appointmentId);
   assert.equal(moved?.workOrderId,uiOrderId);
   assert.equal(moved?.version,2n);
   assert.equal(moved?.reservation?.memberIdentity,identity);
   assert.equal(moved?.reservation?.window?.start?.seconds,at("2030-01-10T15:00:00Z").seconds);
   assert.equal(moved?.reservation?.window?.end?.seconds,at("2030-01-10T16:00:00Z").seconds);
   const historical=(await fixtureRpc(dispatch,f.listAppointmentHistory,viewer,{appointmentId:savedAppointment.appointmentId})).body.appointments;
   assert.equal(historical.length,2);
   assert.equal(historical.find(v=>v.version===1n)?.reservation?.memberIdentity,tech);
   assert.equal(historical.find(v=>v.version===1n)?.reservation?.window?.start?.seconds,at("2030-01-10T14:00:00Z").seconds);
   const reassigned=(await fixtureRpc(dispatch,f.listAppointments,viewer,{workOrderId:uiOrderId,status:AppointmentStatus.RESERVED,assignedToMe:true})).body.appointments;
   assert.equal(reassigned.length,0);
   const reused={...occupiedOld,precondition:pre()};
   assert.equal((await fixtureRpc(dispatch,f.reserveAppointment,admin,reused)).status,200);
   await fixtureRpc(dispatch,f.changeAppointment,admin,{appointmentId:reused.appointmentId,change:{case:"finish",value:AppointmentStatus.CANCELLED},precondition:pre(1n)});
   const movedAudit=await sql("SELECT id,action FROM crm_audit WHERE subject_id=? ORDER BY id",savedAppointment.appointmentId);
   await ap.reload();
   await expect(ap.getByText(/^v2 · Зарезервировано/)).toBeVisible();
   await expect(ap.getByText(/^v1 · Зарезервировано/)).toBeVisible();
   assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE subject_id=? ORDER BY id",savedAppointment.appointmentId),movedAudit);
   console.log(JSON.stringify({event:"crm.browser-w10c-appointment-transfer",result:"PASS",source_sha:sourceSha,original_id:true,technician_changed:true,old_slot_reused:true,old_assignment_removed:true,history:true,reload:true,no_read_audit:true}));
   await ap.getByRole("button",{name:"Отменить назначение",exact:true}).click();
   await expect(ap.getByText(/^Отменено · /)).toBeVisible();
   await ap.goBack();
   await expect(ap.getByRole("button",{name:"Зарезервировать",exact:true})).toBeVisible();
   assert.equal((await fixtureRpc(dispatch,f.listAppointments,admin,{workOrderId:uiOrderId,status:AppointmentStatus.RESERVED})).body.appointments.length,0);
   console.log(JSON.stringify({event:"crm.projects.appointment-refresh",result:"PASS",source_sha:sourceSha,positive_ui:true,one_reservation:true,reload_back:true,cancel_readback:true}));
   // Governed operational case is an original Project with a pinned
   // WorkTemplate version, not a duplicate Support Case or metadata owner.
   const caseTypeId=randomUUID(),caseTypeName="W10C operational "+caseTypeId;
   const caseFields=[{fieldId:"reference",label:"Reference",kind:OperationalFieldKind.TEXT,required:true},{fieldId:"approved",label:"Approval",kind:OperationalFieldKind.FLAG,required:true}];
   const caseType={...template,templateId:caseTypeId,title:caseTypeName,caseFields,precondition:pre()};
   await fixtureRpc(dispatch,p.publishWorkTemplate,admin,caseType);
   assert.equal((await fixtureRpc(dispatch,p.publishWorkTemplate,admin,caseType)).body.receipt?.replayed,true);
   const caseProjectId=randomUUID(),caseTitle="W10C case "+caseProjectId;
   await fixtureRpc(dispatch,p.createProject,admin,{...create,projectId:caseProjectId,details:{...details,title:caseTitle},precondition:pre()});
   const apply={templateId:caseTypeId,templateVersion:1n,periodKey:"2030-01-10",applicationId:randomUUID()};
   const missing={projectId:caseProjectId,change:{case:"applyTemplate" as const,value:apply},precondition:pre(1n)};
   assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,missing)).status,400);
   const wrong={...missing,change:{case:"applyTemplate" as const,value:{...apply,caseValues:[{fieldId:"reference",value:{case:"flag" as const,value:true}}]}}};
   assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,wrong)).status,400);
   assert.equal((await fixtureRpcError(dispatch,p.changeProject,viewer,missing)).status,403);
   await ap.goto(base+"/#projects?projectId="+caseProjectId);
   await expect(grantCard.getByText("Клиентские разрешения не выданы.",{exact:true})).toBeVisible();
   await expect(grantCard.getByRole("link",{name:"Клиентское представление",exact:true})).toHaveCount(0);
   await expect(grantCard.getByRole("button",{name:"Повторить чтение",exact:true})).toHaveCount(0);
   await ap.getByLabel("Шаблон",{exact:true}).selectOption(caseTypeId);
   await ap.getByLabel("Дата регистрации рабочего дела",{exact:true}).fill("2030-01-10");
   await ap.getByLabel("Reference",{exact:true}).fill("Intake reference");
   await ap.getByLabel("Approval",{exact:true}).selectOption("no");
   await ap.getByRole("button",{name:"Зарегистрировать рабочее дело",exact:true}).click();
   await expect(ap.getByRole("heading",{name:"Рабочее дело",exact:true})).toBeVisible();
   await expect(ap.getByText("Intake reference",{exact:true})).toBeVisible();
   const caseRead=(await fixtureRpc(dispatch,p.getProject,viewer,{projectId:caseProjectId})).body.project;
   assert.equal(caseRead?.accountId,accountId);
   assert.equal(caseRead?.operationalCase?.typeVersion,1n);
   assert.deepEqual(caseRead?.operationalCase?.values.map(v=>v.value),[{case:"text",value:"Intake reference"},{case:"flag",value:false}]);
   assert.equal(caseRead?.milestones.length,1);
   await fixtureRpc(dispatch,p.publishWorkTemplate,admin,{...caseType,title:caseTypeName+" revised",precondition:pre(1n)});
   await ap.reload();
   await expect(ap.getByText("Intake reference",{exact:true})).toBeVisible();
   await expect(ap.getByText("Тип: "+caseTypeName+" · версия типа 1",{exact:true})).toBeVisible();
   assert.equal((await fixtureRpc(dispatch,p.getProject,viewer,{projectId:caseProjectId})).body.project?.operationalCase?.title,caseTypeName);
   assert.equal((await fixtureRpcError(dispatch,p.getProject,tenantB,{projectId:caseProjectId})).status,404);
   console.log(JSON.stringify({event:"crm.projects.operational-case",result:"PASS",source_sha:sourceSha,typed_fields:true,original_project:true,account_link:true,version_pinned:true,viewer_read:true,tenant_isolation:true,browser_intake:true}));
   await adminContext.close();
   await page.goto(base+"/#field-service?workOrderId="+workOrderId);
   await expect(page.getByText("Equipment inspected",{exact:true})).toBeVisible();
   await page.reload();await expect(page.getByText("Equipment inspected",{exact:true})).toBeVisible();
   await page.getByRole("link",{name:"Исходное обращение",exact:true}).click();
   const linkedWork=page.getByRole("region",{name:"Связанные выездные наряды",exact:true});
   await expect(linkedWork.getByRole("link",{name:workTitle,exact:true})).toBeVisible();
   await expect(linkedWork.getByText("Результат: Equipment inspected",{exact:true})).toBeVisible();
   await page.reload();
   await expect(linkedWork.getByRole("link",{name:workTitle,exact:true})).toBeVisible();
   const workRpc="**"+fixtureRpcPath(f.listWorkOrders);
   const workAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   await page.route(workRpc,route=>route.abort());
   await linkedWork.getByRole("button",{name:"Обновить связанные наряды",exact:true}).click();
   await expect(linkedWork.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(linkedWork.getByRole("link",{name:workTitle,exact:true})).toHaveCount(0);
   await expect(linkedWork.getByText("Результат: Equipment inspected",{exact:true})).toHaveCount(0);
   await expect(linkedWork.getByText("Связанных нарядов нет.",{exact:true})).toHaveCount(0);
   await page.unroute(workRpc);await linkedWork.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(linkedWork.getByText("Результат: Equipment inspected",{exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),workAudit);
   await linkedWork.getByRole("link",{name:workTitle,exact:true}).click();
   await expect(page.getByText("Equipment inspected",{exact:true})).toBeVisible();
   console.log(JSON.stringify({event:"crm.projects.service-result-link",result:"PASS",source_sha:sourceSha,viewer:true,mobile_reload:true,bidirectional:true}));
   const customer=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":tenantB}});
   const cp=await customer.newPage();await cp.goto(base+"/#customer-project?grantId="+grantId);
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toBeVisible();
   await expect(cp.getByText("Private W9C fixture",{exact:true})).toHaveCount(0);
   await expect(cp.getByText("Private milestone",{exact:false})).toHaveCount(0);
   const customerReadAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   assert.equal((await fixtureRpcError(dispatch,p.getProject,tenantB,{projectId})).status,404);
   assert.equal((await fixtureRpcError(dispatch,f.getWorkOrder,tenantB,{workOrderId})).status,404);
   const customerRpc="**"+fixtureRpcPath(p.getCustomerProject);
   const feedback=cp.locator("section.crm-feedback-danger h2");
   await cp.route(customerRpc,route=>route.abort("failed"));
   let networkMessage:string;
   try{
     await cp.getByRole("button",{name:"Обновить проект клиента",exact:true}).click();
     await expect(cp.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
     networkMessage=await feedback.innerText();
     await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toHaveCount(0);
   }finally{await cp.unroute(customerRpc);}
   await cp.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toBeVisible();
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),customerReadAudit);
   await fixtureRpc(dispatch,p.changeProjectGrant,admin,{grantId,change:{case:"revoke",value:true},precondition:pre(1n)});
   const revokedReadAudit=await sql("SELECT count(*) AS n FROM crm_audit");
   const deniedResponse=cp.waitForResponse(response=>response.url().endsWith(fixtureRpcPath(p.getCustomerProject)));

   await cp.getByRole("button",{name:"Обновить проект клиента",exact:true}).click();
   assert.equal((await deniedResponse).status(),404);
   await expect(cp.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   assert.notEqual(await feedback.innerText(),networkMessage);
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toHaveCount(0);
   await expect(cp.getByRole("heading",{name:title+" revised",exact:true})).toHaveCount(0);
   await cp.reload();await expect(cp.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toHaveCount(0);
   assert.equal((await fixtureRpcError(dispatch,p.getCustomerProject,tenantB,{grantId})).status,404);
   assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),revokedReadAudit);
   console.log(JSON.stringify({event:"crm.browser-w10c-project-access-states",result:"PASS",source_sha:sourceSha,confirmed_empty:true,network_failure:true,access_revoked:true,distinct_feedback:true,grant_and_history_retry:true,private_sources_denied:true,no_read_audit:true}));
 }finally{await browser.close();}
 await fixtureRpc(dispatch,schedule.putAutomationRule,admin,{...recurringRule,enabled:false,precondition:pre(1n)});
 console.log(JSON.stringify({event:"crm.projects.activities-recurrence",result:"PASS",source_sha:sourceSha,closed_ui:true,distinct_tasks:2,original_task_receipt:true,account_schedule_route:true,all_project_views:true,filters_reload_back:true}));
 // Complete a separate project through the original owner, then compare the
 // whole keyset projection to committed versions (including replay).
 const completedId=randomUUID();
 await fixtureRpc(dispatch,p.createProject,admin,{...create,projectId:completedId,precondition:pre()});
 const terminalChange=async(change:NonNullable<Parameters<typeof fixtureRpc<typeof ChangeProjectRequestSchema,typeof ChangeProjectResponseSchema>>[3]["change"]>,expectedVersion:bigint)=>{
   const input={projectId:completedId,change,precondition:pre(expectedVersion)};
   const result=await fixtureRpc(dispatch,p.changeProject,admin,input);
   assert.equal(result.body.project?.version,expectedVersion+1n);
   return input;
 };
 await terminalChange({case:"addWorkstream",value:{workstreamId:"delivery",title:"Delivery"}},1n);
 await terminalChange({case:"saveMilestone",value:{...milestone,checklist:[]}},2n);
 await terminalChange({case:"transition",value:ProjectStatus.ACTIVE},3n);
 await terminalChange({case:"completeMilestoneId",value:"first"},4n);
 const finishProject=await terminalChange({case:"transition",value:ProjectStatus.COMPLETED},5n);
 assert.equal((await fixtureRpc(dispatch,p.changeProject,admin,finishProject)).body.receipt?.replayed,true);
 const overview=Customer360Service.method.getAccountOverview;
 const readProjectTimeline=async(actor:string)=>{
   const events=[];
   let pageToken="";
   const cursors=new Set<string>();
   do{
     const {body}=await fixtureRpc(dispatch,overview,actor,{accountId,page:{pageSize:1,pageToken}});
     assert.ok(body.timeline&&body.pageInfo);
     assert.ok(body.timeline.events.length<=1);
     events.push(...body.timeline.events);
     pageToken=body.pageInfo.nextPageToken;
     if(pageToken){assert.ok(!cursors.has(pageToken));cursors.add(pageToken);}
   }while(pageToken);
   return events.filter(event=>event.source===AccountTimelineSource.PROJECT);
 };
 const timelineAudit=await sql("SELECT count(*) AS n FROM crm_audit");
 const projectEvents=await readProjectTimeline(viewer);
 assert.deepEqual(await readProjectTimeline(admin),projectEvents);
 const expectedEvents=await sql("SELECT id,version,action,occurred_at FROM crm_projects_project_versions WHERE tenant=(SELECT tenant FROM crm_projects_project_versions WHERE id=? LIMIT 1) AND json_extract(state,'$.account_id')=? AND (action IN ('create','complete_milestone') OR (action='transition' AND json_extract(state,'$.status')='completed')) ORDER BY occurred_at DESC,id DESC,version DESC",projectId,accountId);
 assert.equal(projectEvents.length,expectedEvents.length);
 for(const [index,row] of expectedEvents.entries()){
   const event=projectEvents[index];
   assert.ok(event?.occurredAt);
   assert.equal(event.resourceId,row.id);
   assert.equal(event.resourceVersion,BigInt(String(row.version)));
   assert.equal(event.occurredAt.seconds,BigInt(String(row.occurred_at)));
   assert.equal(event.occurredAt.nanos,0);
   assert.equal(event.actionCode,row.action==="create"?"project_created":row.action==="complete_milestone"?"project_milestone_completed":"project_completed");
 }
 assert.equal(projectEvents.filter(event=>event.resourceId===completedId&&event.actionCode==="project_completed").length,1);
 assert.equal(projectEvents.filter(event=>event.resourceId===projectId&&event.actionCode==="project_milestone_completed").length,2);
 assert.equal((await fixtureRpcError(dispatch,overview,tenantB,{accountId,page:{pageSize:1}})).status,404);
 assert.deepEqual(await sql("SELECT count(*) AS n FROM crm_audit"),timelineAudit);
 console.log(JSON.stringify({event:"crm.projects.customer360-completion-timeline",result:"PASS",source_sha:sourceSha,original_versions:true,replay:true,role_parity:true,tenant_isolation:true,keyset:true,mobile_reload_back:true,read_only:true}));
 const proof=await sql("SELECT count(*) AS n FROM crm_projects_receipts r LEFT JOIN crm_audit a ON a.tenant_id=r.tenant AND a.request_id=r.original_request_id WHERE a.id IS NULL");
 assert.equal(Number(proof[0]?.n),0);
 assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
 console.log(JSON.stringify({event:"crm.projects-field-work",result:"PASS",source_sha:sourceSha,typed_rpc:true,concurrent_reservation:true,task_receipt:true,customer_projection:true,rollback:true,mobile_reload:true}));
}
