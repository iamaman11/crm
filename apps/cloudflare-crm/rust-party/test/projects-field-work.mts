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
import {TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {AutomationService,AutomationTrigger,AutomationRunStatus} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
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
 const milestone={milestoneId:"first",workstreamId:"delivery",title:"Public milestone",owner,customerVisible:true,checklist:[{itemId:"check",title:"Verify"}]};
 await change({case:"saveMilestone",value:milestone});
 await change({case:"saveMilestone",value:{...milestone,milestoneId:"second",title:"Private milestone",customerVisible:false,dependencyIds:["first"],checklist:[]}});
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
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"completeMilestoneId",value:"second"},precondition:pre(v)})).status,409);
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
 await change({case:"completeMilestoneId",value:"first"});
 await change({case:"completeMilestoneId",value:"second"});
 await change({case:"recordRiskIssueDecision",value:{recordId:"risk",kind:ProjectRecordKind.RISK,title:"Risk",description:"Internal",owner}});
 await change({case:"resolveRecord",value:{recordId:"risk",resolution:"Mitigated"}});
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
 await change({case:"applyTemplate",value:application});
 assert.equal((await fixtureRpcError(dispatch,p.changeProject,admin,{projectId,change:{case:"applyTemplate",value:{...application,applicationId:randomUUID()}},precondition:pre(v)})).status,400);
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
     checklist:[{itemId:"offline",title:"Offline step"},{itemId:"concurrent",title:"Concurrent step"}],precondition:pre()});
   await fixtureRpc(dispatch,f.reserveAppointment,admin,{...appoint(conflictAppointmentId,tech),reservation:reservation(tech,"10:00:00","11:00:00"),workOrderId:conflictOrderId});
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,action:{case:"start",value:true},precondition:pre(1n)});
   await page.unroute(routePath);
   await page.goto(base+"/#field-service?workOrderId="+conflictOrderId);
   const offline=page.getByRole("checkbox",{name:"Offline step",exact:true});
   const concurrent=page.getByRole("checkbox",{name:"Concurrent step",exact:true});
   await expect(offline).toBeEnabled();
   const beforeConflict=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   await context.setOffline(true);
   try{
     await offline.click();
     await expect(retry).toBeEnabled();
     await expect(offline).not.toBeChecked();
     await expect(page.getByText(/Нет сети\. Операция/)).toBeVisible();
   }finally{await context.setOffline(false);}
   const offlineMarker=await page.evaluate(()=>JSON.parse(sessionStorage.getItem("crm.field-work.pending.v1")??"null") as {resourceId:string;key:string;expectedVersion:string}|null);
   assert.ok(offlineMarker);assert.equal(offlineMarker.resourceId,"order/"+conflictOrderId);assert.equal(offlineMarker.expectedVersion,"2");
   assert.deepEqual(Object.keys(offlineMarker).sort(),["expectedVersion","key","resourceId"]);
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,
     action:{case:"check",value:{itemId:"concurrent",completed:true}},precondition:pre(2n)});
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
     assert.equal(rejected.confirmedMutation,undefined);assert.equal(rejected.workOrder?.version,3n);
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
   assert.equal(finalConflict?.version,4n);
   assert.ok(finalConflict?.checklist.every(c=>c.completed));
   const afterConflict=await sql("SELECT count(*) AS n FROM crm_audit WHERE action='projects.work_order.check'");
   assert.equal(Number(afterConflict[0]?.n)-Number(beforeConflict[0]?.n),2);
   await fixtureRpc(dispatch,f.performWorkOrder,viewer,{workOrderId:conflictOrderId,expectedAppointmentVersion:1n,
     action:{case:"complete",value:{summary:"Conflict resolved",evidenceReference:"offline-fixture"}},precondition:pre(4n)});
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
   await page.goto(base+"/#projects?projectId="+projectId);
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   await expect(page.getByRole("button",{name:"Добавить направление",exact:true})).toHaveCount(0);
   const linkedTask=page.getByRole("listitem").filter({has:page.getByRole("link",{name:"W9C linked original",exact:true})});
   await expect(linkedTask.getByText(/Задача выполнена.*Ответственный:.*срок/)).toBeVisible();
   await expect(linkedTask.getByText("Исходная версия связи: 1",{exact:true})).toBeVisible();
   await page.reload();await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   const recurringSection=page.getByRole("region",{name:"Расписание задач клиента"});
   await expect(recurringSection.getByText(recurringSubject,{exact:false})).toBeVisible();
   await recurringSection.getByRole("button",{name:"Показать запуски",exact:true}).click();
   await expect(recurringSection.getByRole("link",{name:"Открыть созданную задачу",exact:true})).toHaveCount(2);
   const filters=new URLSearchParams({accountId,owner:"actor:"+identity,day:"2030-01-10",search:title});
   await page.goto(base+"/#projects?"+filters.toString());
   await expect(page.getByRole("link",{name:"Открыть проект",exact:true})).toBeVisible();
   await page.getByRole("link",{name:"Канбан",exact:true}).click();
   await expect(page.getByRole("heading",{name:title+" revised",exact:true})).toBeVisible();
   await page.getByRole("link",{name:"Календарь",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Календарь сроков",exact:true})).toBeVisible();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toBeVisible();
   await page.getByRole("link",{name:"Хронология",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Хронология проектов",exact:true})).toBeVisible();
   await page.reload();
   await expect(page.getByRole("link",{name:title+" revised",exact:true})).toBeVisible();
   for(const [key,value] of filters)assert.equal(new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get(key),value);
   await page.goBack();await expect(page.getByRole("heading",{name:"Календарь сроков",exact:true})).toBeVisible();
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
   await fixtureRpc(dispatch,p.changeProjectGrant,admin,{grantId,change:{case:"revoke",value:true},precondition:pre(1n)});
   await cp.getByRole("button",{name:"Обновить проект клиента",exact:true}).click();
   await expect(cp.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toHaveCount(0);
   await expect(cp.getByRole("heading",{name:title+" revised",exact:true})).toHaveCount(0);
   await cp.reload();await expect(cp.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
   await expect(cp.getByRole("listitem").filter({hasText:"Public milestone"})).toHaveCount(0);
   assert.equal((await fixtureRpcError(dispatch,p.getCustomerProject,tenantB,{grantId})).status,404);
 }finally{await browser.close();}
 await fixtureRpc(dispatch,schedule.putAutomationRule,admin,{...recurringRule,enabled:false,precondition:pre(1n)});
 console.log(JSON.stringify({event:"crm.projects.activities-recurrence",result:"PASS",source_sha:sourceSha,closed_ui:true,distinct_tasks:2,original_task_receipt:true,account_schedule_route:true,all_project_views:true,filters_reload_back:true}));
 const proof=await sql("SELECT count(*) AS n FROM crm_projects_receipts r LEFT JOIN crm_audit a ON a.tenant_id=r.tenant AND a.request_id=r.original_request_id WHERE a.id IS NULL");
 assert.equal(Number(proof[0]?.n),0);
 assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
 console.log(JSON.stringify({event:"crm.projects-field-work",result:"PASS",source_sha:sourceSha,typed_rpc:true,concurrent_reservation:true,task_receipt:true,customer_projection:true,rollback:true,mobile_reload:true}));
}
