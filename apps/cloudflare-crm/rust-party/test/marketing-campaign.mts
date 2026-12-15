import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import {fromBinary} from "@bufbuild/protobuf";
import {dealCreationInput} from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import {DealService,DealStatus,PartnerContribution,PartnerDecision} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {MarketingCampaignService,CampaignStatus as S,CampaignCohort as H,CampaignEventKind as E,CampaignLineageKind as L,CampaignAdDesiredStatus as Ad,CampaignAdEffectiveStatus as Effective} from "../../../../packages/client/gen/crm/sales/v2/marketing_campaign_pb.js";
import type {CampaignLineageFact} from "../../../../packages/client/gen/crm/sales/v2/marketing_campaign_pb.js";
import {SalesCadenceService,CadenceActionKind as A,CadenceConditionKind as C} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentStatus} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {MarketingSegmentService} from "../../../../packages/client/gen/crm/sales/v2/marketing_segment_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {PartyRelationshipService,RelationshipStatus} from "../../../../packages/client/gen/crm/party_relationships/v2/relationship_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyMarketingCampaign({dispatch,sql,admin,viewer,tenantB,sourceSha,base,runScheduled}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;sourceSha:string;base:string;runScheduled:(offsetMs?:number)=>Promise<unknown>;
}){
  const rpc=MarketingCampaignService.method,key=()=>({idempotencyKey:randomUUID()}),prefix="campaign-"+randomUUID();
  const purpose="marketing.campaign.native",cadenceId=prefix+"-journey";
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId,name:"Campaign journey",purpose,steps:[{action:A.TASK,subject:"Prepare campaign contact",condition:C.ALWAYS}],precondition:key()});
  const accounts=[];
  for(const suffix of ["a","b"]){
    const partyId=prefix+"-party-"+suffix,accountId=prefix+"-account-"+suffix;
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:prefix+" "+suffix,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:prefix+" "+suffix,precondition:key()});
    const contactPointId=prefix+"-contact-"+suffix;
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId,contactPointId,kind:1,value:"native-a@example.test",preferred:false,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId,precondition:{...key(),expectedVersion:1n}});
    await fixtureRpc(dispatch,ConsentAuthorizationService.method.grantVerifiedEmailConsent,admin,{authorizationId:prefix+"-consent-"+suffix,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:key()});
    accounts.push({partyId,accountId,contactPointId});
  }
  const a=accounts[0]!,b=accounts[1]!,segmentId=prefix+"-segment";
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{segmentId,name:"Campaign audience",selection:{selection:{case:"staticAccounts",value:{accountIds:[a.accountId,b.accountId]}}},precondition:key()});
  const campaignId=prefix+"-root",childId=prefix+"-child";
  const first={definition:{campaignId,name:"Root",goal:"Qualified account",segment:{id:segmentId,version:1n},journey:{id:cadenceId,version:1n},status:S.ACTIVE,ownBudget:{currencyCode:"EUR",minorUnits:9007199254740993n},controlBasisPoints:10000,treatmentName:"B",suppressedPartyIds:[a.partyId]},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,viewer,first)).status,403);
  const saved=await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,first);
  assert.equal(saved.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,first)).body.receipt?.replayed,true);
  const initial=(await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId})).body.campaign;
  assert.equal(initial?.definition?.ownBudget?.minorUnits,9007199254740993n);
  assert.deepEqual(initial?.members.map(m=>[m.partyId,m.cohort]),[[a.partyId,H.SUPPRESSED],[b.partyId,H.CONTROL]]);
  const child={definition:{...first.definition,campaignId:childId,parentId:campaignId,name:"Child",ownBudget:{currencyCode:"EUR",minorUnits:10n},controlBasisPoints:0},precondition:key()};
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,child);
  const enrollment=CadenceEnrollmentService.method;
  const input=(member:typeof a,id:string,version:bigint)=>({enrollmentId:prefix+"-member-"+randomUUID(),cadenceId,cadenceVersion:1n,campaignId:id,campaignVersion:version,partyId:member.partyId,accountId:member.accountId,contactPointId:member.contactPointId,assigneeIdentity:"native-a@example.test",timezone:"UTC",precondition:key()});
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,input(b,campaignId,1n))).status,403);
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,input(a,childId,1n))).status,403);
  const deals=DealService.method;
  // Earlier lifecycle fixtures intentionally reorder the shared pipeline. Use
  // the current canonical stage and let the Sales owner assign its ordinal.
  const pipeline=(await fixtureRpc(dispatch,deals.getPipeline,viewer,{pipelineId:"pipeline.enterprise"})).body.pipeline;
  const stage=pipeline?.stages.find(s=>s.stageId==="qualified"&&!s.archived);
  assert.ok(stage);
  const createDeal=async(member:typeof a)=>{
    const dealId="campaign-deal-"+randomUUID();
    const created=await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(dealId,member.accountId,member.contactPointId),stage:{pipelineId:"pipeline.enterprise",stageId:stage.stageId,ordinal:stage.ordinal},precondition:key()});
    assert.equal(created.body.deal?.dealId,dealId);
    assert.equal(created.body.deal?.status,DealStatus.OPEN);
    return dealId;
  };
  const dealId=await createDeal(b),foreignDealId=await createDeal(a);
  const member={...input(b,childId,1n),dealId};
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,{...member,dealId:foreignDealId,precondition:key()})).status,400);
  const batch=[{...member,segmentId,segmentVersion:1n},{...input(a,childId,1n),segmentId,segmentVersion:1n}];
  assert.equal((await fixtureRpc(dispatch,enrollment.enrollCadence,admin,batch[0]!)).body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,batch[1]!)).status,403);
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,{...input(b,campaignId,1n),segmentId,segmentVersion:1n})).status,403);
  const pausedChild={definition:{...child.definition,status:S.PAUSED},precondition:{...key(),expectedVersion:1n}};
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,pausedChild);
  await runScheduled();
  const waiting=(await fixtureRpc(dispatch,enrollment.getCadenceEnrollment,viewer,{enrollmentId:member.enrollmentId})).body.enrollment;
  assert.equal(waiting?.status,CadenceEnrollmentStatus.ACTIVE);
  assert.equal(waiting?.lastTaskId,undefined);
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,{definition:child.definition,precondition:{...key(),expectedVersion:2n}});
  let completed;
  for(let i=1;i<=5;i++){
    await runScheduled(i*300001);
    completed=(await fixtureRpc(dispatch,enrollment.getCadenceEnrollment,viewer,{enrollmentId:member.enrollmentId})).body.enrollment;
    if(completed?.status===CadenceEnrollmentStatus.COMPLETED)break;
  }
  assert.equal(completed?.status,CadenceEnrollmentStatus.COMPLETED);
  assert.equal(completed.campaignVersion,1n);
  assert.equal(completed.segmentId,segmentId);assert.equal(completed.segmentVersion,1n);
  assert.ok(completed.lastTaskId);
  assert.equal(completed.dealId,dealId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records t,json_each(t.state,'$.related_resources') link WHERE t.tenant=? AND t.id=? AND json_extract(link.value,'$.resource_type')='sales.deal' AND json_extract(link.value,'$.resource_id')=?","tenant-a",completed.lastTaskId,dealId),[{n:1}]);
  assert.equal((await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,viewer,{campaignId:childId,page:{pageSize:10}})).body.enrollments.length,1);
  // Deal card reads only exact linked enrollments through the original
  // typed list owner. An unrelated Deal in the same fixture is excluded.
  const dealScope={dealId,orderByDue:true,page:{pageSize:1}};
  const linkedRead=(await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,viewer,dealScope)).body;
  assert.deepEqual(linkedRead.enrollments,[completed]);
  assert.equal(linkedRead.pageInfo?.nextPageToken,"");
  assert.deepEqual((await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,admin,{dealId,page:{pageSize:1}})).body.enrollments,[completed]);
  assert.equal((await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,viewer,{dealId:foreignDealId,orderByDue:true})).body.enrollments.length,0);
  assert.equal((await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,tenantB,dealScope)).body.enrollments.length,0);
  assert.equal((await fixtureRpcError(dispatch,enrollment.listCadenceEnrollments,viewer,{dealId,enrollmentId:member.enrollmentId})).status,400);
  const unscoped=(await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,viewer,{orderByDue:true,page:{pageSize:1}})).body;
  assert.ok(unscoped.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpcError(dispatch,enrollment.listCadenceEnrollments,viewer,{...dealScope,page:{pageSize:1,pageToken:unscoped.pageInfo.nextPageToken}})).status,400);
  console.log(JSON.stringify({event:"crm.native.deal-cadence-guidance",result:"PASS",source_sha:sourceSha,exact_deal:true,viewer_parity:true,tenant:true,scope_cursor:true,original_task:true}));
  // Exercise the real Deal card using the very same signed fixture and
  // exact original Task receipt, not a mock client or a second owner.
  // StageTiming is intentionally absent for checklist-only stages. Exercise
  // a separate owner-created pipeline, leaving the shared catalog unchanged.
  const checklistPipelineId=prefix+"-checklist",checklistDealId=prefix+"-checklist-deal";
  const checklist=[{itemId:"budget",label:"Confirm campaign budget"},{itemId:"decision",label:"Confirm decision maker"}];
  const checklistPipeline=(await fixtureRpc(dispatch,deals.createPipeline,admin,{
    pipelineId:checklistPipelineId,name:"Campaign checklist fixture",stages:[{stageId:"review",name:"Review",probabilityBasisPoints:4500,rules:{exitChecklist:checklist}}],precondition:key()
  })).body.pipeline;
  assert.ok(checklistPipeline);
  assert.deepEqual(checklistPipeline.stages[0]?.rules?.exitChecklist,checklist.map(item=>({$typeName:"crm.sales.v2.StageChecklistItem",...item})));
  const checklistDeal=(await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(checklistDealId,b.accountId,b.contactPointId),stage:{pipelineId:checklistPipelineId,stageId:"review",ordinal:1},precondition:key()})).body.deal;
  assert.equal(checklistDeal?.dealId,checklistDealId);
  assert.equal((await fixtureRpc(dispatch,deals.getDeal,viewer,{dealId:checklistDealId})).body.stageTiming,undefined);
  const auditBeforePlan=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const taskId=completed.lastTaskId;
  const browser=await chromium.launch({headless:true});
  try{
    for(const [token,mobile] of [[admin,false],[viewer,true]] as const){
      const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":token},timezoneId:"UTC",viewport:mobile?{width:390,height:844}:{width:1280,height:800}});
      try{
        const page=await context.newPage();
        const openPlan=async()=>{
          const region=page.getByRole("region",{name:"Подробности сделки "+dealId,exact:true});
          const pending=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(enrollment.listCadenceEnrollments))&&r.request().method()==="POST");
          await region.getByText("План работы и следующие действия",{exact:true}).click();
          const response=await pending;
          assert.equal(response.status(),200);
          assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
          const inputBytes=response.request().postDataBuffer();assert.ok(inputBytes);
          const request=fromBinary(enrollment.listCadenceEnrollments.input,inputBytes);
          assert.equal(request.dealId,dealId);assert.equal(request.orderByDue,true);
          const body=fromBinary(enrollment.listCadenceEnrollments.output,new Uint8Array(await response.body()));
          assert.deepEqual(body.enrollments,[completed]);
          const plan=region.locator("details").filter({has:page.getByText("План работы и следующие действия",{exact:true})});
          await expect(plan.getByRole("heading",{name:"Campaign journey · редакция 1",exact:true})).toBeVisible();
          await expect(plan.getByText(/^Завершено · версия /)).toBeVisible();
          await expect(plan.getByText(/Запланированный шаг:/)).toHaveCount(0);
          const link=plan.getByRole("link",{name:"Открыть подтверждённую задачу",exact:true});
          await expect(link).toHaveAttribute("href","#tasks?"+new URLSearchParams({accountId:b.accountId,taskId}).toString());
          await expect(region.getByRole("region",{name:"Обязательные пункты текущего этапа"})).toBeVisible();
          if(stage.rules?.exitChecklist.length){
            for(const item of stage.rules.exitChecklist)
              await expect(region.getByRole("region",{name:"Обязательные пункты текущего этапа"}).getByText(item.label,{exact:true})).toBeVisible();
          }else{
            await expect(region.getByText("Для текущего этапа обязательный чек-лист не задан.",{exact:true})).toBeVisible();
          }
        };
        await page.goto(base+"/#sales/"+encodeURIComponent(dealId));
        await openPlan();
        await page.reload();
        await openPlan();
        await page.getByRole("link",{name:"Открыть подтверждённую задачу",exact:true}).click();
        await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
        await page.getByRole("heading",{name:"Prepare campaign contact",exact:true}).waitFor();
        await page.goBack();
        await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
        await page.goto(base+"/#sales/"+encodeURIComponent(checklistDealId));
        const checklistCard=page.getByRole("region",{name:"Подробности сделки "+checklistDealId,exact:true});
        await checklistCard.getByText("План работы и следующие действия",{exact:true}).click();
        const checklistRegion=checklistCard.getByRole("region",{name:"Обязательные пункты текущего этапа"});
        await expect(checklistRegion.getByText("Воронка v"+String(checklistPipeline.version)+" · Review. Подтверждение пунктов выполняется при штатном переходе этапа.",{exact:true})).toBeVisible();
        for(const item of checklist)
          await expect(checklistRegion.getByText(item.label,{exact:true})).toBeVisible();
        await expect(checklistCard.getByRole("region",{name:"Сроки текущего этапа"})).toHaveCount(0);
        await expect(checklistRegion.getByText("Точная версия правил этапа не подтверждена. Обновите карточку.",{exact:true})).toHaveCount(0);
      }finally{await context.close();}
    }
  }finally{await browser.close();}
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),auditBeforePlan);
  console.log(JSON.stringify({event:"crm.browser.deal-cadence-guidance",result:"PASS",source_sha:sourceSha,desktop:true,mobile:true,viewer_parity:true,exact_deal_rpc:true,exact_task:true,checklist:true,checklist_without_timing:true,reload:true,back:true,no_read_mutation:true}));
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",member.enrollmentId),[{n:1}]);
  const revision={definition:{...first.definition,status:S.PAUSED},precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,revision)).body.receipt?.resourceVersion,2n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId})).body.campaign?.members,initial?.members);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId,version:1n})).body.campaign,initial);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{...revision,precondition:{...key(),expectedVersion:1n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getMarketingCampaign,tenantB,{campaignId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId,receiptIdempotencyKey:first.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  const before=(await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId})).body;
  assert.equal(before.campaignCount,2);
  assert.equal(before.totals[0]?.plannedMinorUnits,9007199254741003n);
  assert.equal(before.totals[0]?.observedMinorUnits,undefined);
  const cost={campaignId:childId,sourceSystem:"invoice",sourceRecordId:prefix+"-invoice",amount:{currencyCode:"EUR",minorUnits:123n},observedAtUnixNanos:BigInt(Date.now())*1000000n,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignCost,viewer,cost)).status,403);
  const recorded=await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,cost);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,cost)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignCost,admin,{...cost,campaignId,precondition:key()})).status,409);
  const read=(await fixtureRpc(dispatch,rpc.getCampaignCost,viewer,{sourceSystem:cost.sourceSystem,sourceRecordId:cost.sourceRecordId,receiptIdempotencyKey:cost.precondition.idempotencyKey})).body;
  assert.equal(read.fact?.amount?.minorUnits,123n);
  assert.equal(read.fact?.campaignVersion,3n);
  assert.equal(read.confirmedMutation?.originalRequestId,recorded.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignCosts,viewer,{campaignId:childId,page:{pageSize:10}})).body.facts.length,1);
  const after=(await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId})).body;
  assert.equal(after.totals[0]?.observedMinorUnits,123n);
  assert.equal(after.totals[0]?.campaignsWithObservation,1);
  const usd={...cost,sourceRecordId:prefix+"-usd",amount:{currencyCode:"USD",minorUnits:55n},precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,usd);
  const currencies=(await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId})).body.totals;
  assert.deepEqual(currencies.map(v=>[v.currencyCode,v.plannedMinorUnits,v.observedMinorUnits]),[["EUR",9007199254741003n,123n],["USD",0n,55n]]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignCost,tenantB,{sourceSystem:cost.sourceSystem,sourceRecordId:cost.sourceRecordId})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_campaign_costs WHERE tenant=? AND source_record_id=?","tenant-a",cost.sourceRecordId),[{n:1}]);
  const correction={...cost,amount:{...cost.amount,minorUnits:99n},correctionReason:"Corrected invoice",precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignCost,viewer,correction)).status,403);
  const corrected=await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,correction);
  assert.equal(corrected.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,correction)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignCost,admin,{...correction,precondition:{...key(),expectedVersion:1n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignCost,admin,{...correction,amount:{currencyCode:"USD",minorUnits:99n},precondition:{...key(),expectedVersion:2n}})).status,409);
  const historyRead=(await fixtureRpc(dispatch,rpc.getCampaignCost,viewer,{sourceSystem:cost.sourceSystem,sourceRecordId:cost.sourceRecordId,revision:1n})).body.fact;
  assert.equal(historyRead?.amount?.minorUnits,123n);
  const correctionRead=(await fixtureRpc(dispatch,rpc.getCampaignCost,viewer,{sourceSystem:cost.sourceSystem,sourceRecordId:cost.sourceRecordId,receiptIdempotencyKey:cost.precondition.idempotencyKey})).body;
  assert.equal(correctionRead.fact?.amount?.minorUnits,99n);assert.equal(correctionRead.fact?.revision,2n);
  assert.equal(correctionRead.confirmedMutation?.originalRequestId,recorded.body.receipt?.requestId);
  assert.equal(correctionRead.confirmedMutation?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId})).body.totals[0]?.observedMinorUnits,99n);
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignCosts,viewer,{campaignId:childId,page:{pageSize:10}})).body.facts.length,2);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_campaign_costs WHERE tenant=? AND source_record_id=?","tenant-a",cost.sourceRecordId),[{n:2}]);
  // Hierarchy totals and their drill-down use the same latest source facts.
  const rootCost={...cost,campaignId,sourceRecordId:prefix+"-root-cost",amount:{currencyCode:"EUR",minorUnits:7n},precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,rootCost);
  const zeroCost={...cost,sourceRecordId:prefix+"-zero-cost",amount:{currencyCode:"GBP",minorUnits:0n},precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignCost,admin,zeroCost);
  const drillAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const totals=(await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId})).body;
  assert.deepEqual(totals.totals.map(t=>[t.currencyCode,t.observedMinorUnits]),[["EUR",106n],["GBP",0n],["USD",55n]]);
  for(const total of totals.totals){
    const selection={campaignId,includeDescendants:true,currencyCode:total.currencyCode};
    const read=async(token:string)=>{
      const rows=[];
      let cursor="";
      do{
        const page=(await fixtureRpc(dispatch,rpc.listCampaignCosts,token,{...selection,page:{pageSize:1,pageToken:cursor}})).body;
        rows.push(...page.facts);
        cursor=page.pageInfo?.nextPageToken??"";
      }while(cursor);
      return rows;
    };
    const rows=await read(viewer);
    assert.deepEqual(await read(admin),rows);
    assert.equal(new Set(rows.map(f=>f.sourceSystem+":"+f.sourceRecordId)).size,rows.length);
    assert.ok(rows.every(f=>f.amount?.currencyCode===total.currencyCode));
    assert.equal(rows.reduce((sum,f)=>sum+(f.amount?.minorUnits??0n),0n),total.observedMinorUnits);
    assert.equal(new Set(rows.map(f=>f.campaignId)).size,total.campaignsWithObservation);
    if(total.currencyCode==="EUR")assert.equal(rows.find(f=>f.sourceRecordId===cost.sourceRecordId)?.revision,2n);
  }
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignCosts,viewer,{campaignId})).body.facts.length,1);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignCosts,tenantB,{campaignId,includeDescendants:true})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignCosts,viewer,{campaignId,includeDescendants:true,currencyCode:"invalid"})).status,400);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),drillAudit);
  console.log(JSON.stringify({event:"crm.native.w10-campaign-cost-drilldown",result:"PASS",currencyParity:true,correctedSource:true,zeroObservation:true,uniqueSources:true,tenantIsolation:true,readOnly:true}));
  console.log(JSON.stringify({event:"crm.native.campaign-cost-correction",result:"PASS",source_sha:sourceSha,source_history:true,no_double_count:true,replay:true,cas:true,role:true}));
  const registration={campaignId:childId,eventId:prefix+"-event",partyId:b.partyId,accountId:b.accountId,kind:E.REGISTERED,sourceSystem:"registration",sourceRecordId:prefix+"-registration",occurredAtUnixNanos:BigInt(Date.now())*1000000n,precondition:key()};
  const attendance={...registration,kind:E.ATTENDED,sourceRecordId:prefix+"-attendance",precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,viewer,registration)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,attendance)).status,409);
  const registered=await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,registration);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,registration)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,{...registration,precondition:key()})).status,409);
  await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,attendance);
  const eventRead=(await fixtureRpc(dispatch,rpc.getCampaignEvent,viewer,{sourceSystem:registration.sourceSystem,sourceRecordId:registration.sourceRecordId,receiptIdempotencyKey:registration.precondition.idempotencyKey})).body;
  assert.equal(eventRead.fact?.eventId,registration.eventId);
  assert.equal(eventRead.confirmedMutation?.originalRequestId,registered.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignEvent,tenantB,{sourceSystem:registration.sourceSystem,sourceRecordId:registration.sourceRecordId})).status,404);
  const program={accountId:a.accountId,terms:{program:"Referral",tier:"Standard",certificationReference:"reviewed-native",certifiedUntil:{seconds:BigInt(Math.floor(Date.now()/1000)+3600),nanos:0},source:true,influence:false,active:true,referralPoints:25},precondition:key()};
  assert.equal((await fixtureRpc(dispatch,deals.setPartnerProgram,admin,program)).body.program?.terms?.referralPoints,25);
  const partnerRegistration={registrationId:prefix+"-referral",dealId,expectedDealVersion:1n,partnerAccountId:a.accountId,contribution:PartnerContribution.SOURCE,sourceReference:"original-referral",precondition:key()};
  await fixtureRpc(dispatch,deals.registerDealPartner,admin,partnerRegistration);
  await fixtureRpc(dispatch,deals.decideDealPartner,admin,{registrationId:partnerRegistration.registrationId,dealId,expectedDealVersion:1n,decision:PartnerDecision.ACCEPT,reason:"Verified source",precondition:{...key(),expectedVersion:1n}});
  const award={dealId,expectedDealVersion:2n,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,deals.awardReferralCredit,admin,award)).status,409);
  const close={dealId,outcome:DealStatus.WON,reasonCode:"contract-signed",precondition:{...key(),expectedVersion:1n}};
  const won=await fixtureRpc(dispatch,deals.closeDeal,admin,close);
  assert.equal(won.body.deal?.status,DealStatus.WON);
  assert.equal((await fixtureRpc(dispatch,deals.closeDeal,admin,close)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,deals.getReferralCredit,viewer,{dealId})).body.eligiblePoints,25);
  assert.equal((await fixtureRpcError(dispatch,deals.awardReferralCredit,viewer,award)).status,403);
  const awarded=await fixtureRpc(dispatch,deals.awardReferralCredit,admin,award);
  assert.equal(awarded.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,deals.awardReferralCredit,admin,award)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,deals.awardReferralCredit,admin,{...award,precondition:key()})).status,409);
  const referral=(await fixtureRpc(dispatch,deals.getReferralCredit,viewer,{dealId,receiptIdempotencyKey:award.precondition.idempotencyKey})).body;
  assert.equal(referral.credit?.points,25);assert.equal(referral.credit?.partnerAccountId,a.accountId);
  assert.equal(referral.credit?.wonRequestId,won.body.receipt?.requestId);
  assert.equal(referral.confirmedMutation?.originalRequestId,awarded.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,deals.getReferralCredit,tenantB,{dealId})).status,404);
  assert.equal((await fixtureRpc(dispatch,deals.getReferralCredit,viewer,{dealId:foreignDealId})).body.credit,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_referral_credits WHERE tenant=? AND deal_id=?","tenant-a",dealId),[{n:1}]);
  console.log(JSON.stringify({event:"crm.native.referral-credit",result:"PASS",source_sha:sourceSha,won_source:true,program_version:true,one_credit:true,replay:true,role_tenant:true}));
  const facts=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,partyId:b.partyId,page:{pageSize:20}})).body.facts;
  assert.equal(facts.length,5);
  assert.deepEqual(new Set(facts.map(f=>f.kind)),new Set([L.REGISTERED,L.ATTENDED,L.ENROLLED,L.TASK_PREPARED,L.DEAL_WON]));
  const conversion=facts.find(f=>f.kind===L.DEAL_WON);
  assert.equal(conversion?.dealId,dealId);
  assert.equal(conversion?.originalRequestId,won.body.receipt?.requestId);
  assert.equal(conversion?.wonDealVersion,2n);
  assert.equal(conversion?.wonCloseCurrent,true);
  assert.deepEqual(conversion?.wonCloseAmount,won.body.deal?.commercialCloseFact?.amount);
  assert.equal(conversion?.wonCloseAmount?.minorUnits,12500n);
  assert.equal(conversion?.wonCloseAmount?.currencyCode,"USD");
  assert.equal(facts.find(f=>f.kind===L.TASK_PREPARED)?.taskId,completed.lastTaskId);
  assert.equal(facts.find(f=>f.kind===L.TASK_PREPARED)?.dealId,dealId);
  assert.equal(facts.find(f=>f.kind===L.TASK_PREPARED)?.originalRequestId,completed.lastTaskRequestId);
  const enrollmentFact=facts.find(f=>f.kind===L.ENROLLED),taskFact=facts.find(f=>f.kind===L.TASK_PREPARED);
  assert.ok(enrollmentFact&&taskFact&&taskFact.occurredAtUnixNanos>=enrollmentFact.occurredAtUnixNanos);
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignLineage,tenantB,{campaignId:childId,page:{pageSize:20}})).body.facts.length,0);
  const firstFact=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,page:{pageSize:1}})).body;
  assert.ok(firstFact.pageInfo?.nextPageToken);
  assert.notEqual((await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,page:{pageSize:1,pageToken:firstFact.pageInfo.nextPageToken}})).body.facts[0]?.factId,firstFact.facts[0]?.factId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_campaign_events WHERE tenant=? AND campaign_id=?","tenant-a",childId),[{n:2}]);
  // Edition summaries never mix facts from other versions or count multiple
  // tasks/events for the same account as multiple converted accounts.
  const summary=async(id:string,version:bigint)=> (await fixtureRpc(dispatch,rpc.getCampaignCohortSummary,viewer,{campaignId:id,campaignVersion:version})).body.cohorts;
  const historical=await summary(childId,1n);
  assert.deepEqual(historical.map(c=>[c.cohort,c.accounts,c.registeredAccounts,c.attendedAccounts,c.enrolledAccounts,c.taskPreparedAccounts,c.linkedWonAccounts]),[[H.CONTROL,0,0,0,0,0,0],[H.TREATMENT,1,0,0,1,1,1],[H.SUPPRESSED,1,0,0,0,0,0]]);
  const recent=await summary(childId,3n);
  assert.deepEqual(recent.map(c=>[c.cohort,c.accounts,c.registeredAccounts,c.attendedAccounts,c.enrolledAccounts,c.taskPreparedAccounts,c.linkedWonAccounts]),[[H.CONTROL,0,0,0,0,0,0],[H.TREATMENT,1,1,1,0,0,0],[H.SUPPRESSED,1,0,0,0,0,0]]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignCohortSummary,tenantB,{campaignId:childId,campaignVersion:1n})).status,404);
  assert.ok(conversion);
  const attributionRequest={campaignId:childId,wonFactId:conversion.factId};
  const attribution=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body;
  assert.equal(attribution.won?.originalRequestId,won.body.receipt?.requestId);
  assert.equal(attribution.observedTouchCount,2);
  assert.equal(attribution.firstObservedTouch?.sourceRecordId,registration.sourceRecordId);
  assert.equal(attribution.lastObservedTouch?.sourceRecordId,attendance.sourceRecordId);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignDealAttribution,tenantB,attributionRequest)).status,404);
  // A later source event can be recorded with its real earlier occurrence.
  // Cross-campaign credit is observed, not inferred from prepared tasks.
  const prior={...registration,campaignId,eventId:prefix+"-root-event",sourceRecordId:prefix+"-root-registration",occurredAtUnixNanos:registration.occurredAtUnixNanos-1n,precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,prior);
  const independent={...prior,partyId:a.partyId,accountId:a.accountId,sourceRecordId:prefix+"-other-registration",precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,independent);
  const updated=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body;
  assert.equal(updated.observedTouchCount,3);
  assert.equal(updated.firstObservedTouch?.campaignId,campaignId);
  assert.equal(updated.firstObservedTouch?.sourceRecordId,prior.sourceRecordId);
  assert.equal(updated.lastObservedTouch?.sourceRecordId,attendance.sourceRecordId);
  const control=await summary(campaignId,2n);
  assert.equal(control.find(c=>c.cohort===H.CONTROL)?.registeredAccounts,1);
  assert.equal(control.find(c=>c.cohort===H.SUPPRESSED)?.registeredAccounts,1);
  for(const suffix of ["buyer1","buyer2"]){
    const buyer=prefix+"-"+suffix,relationshipId=prefix+"-link-"+suffix;
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:buyer,kind:1,displayName:buyer,precondition:key()});
    const rel={relationshipId,fromPartyId:b.partyId,toPartyId:buyer,type:{code:"buying_group",directionality:1,fromRole:"account",toRole:"buyer"},precondition:key()};
    await fixtureRpc(dispatch,PartyRelationshipService.method.createPartyRelationship,admin,rel);
    const groupEvent={...registration,partyId:buyer,sourceRecordId:prefix+"-"+suffix,occurredAtUnixNanos:BigInt(Date.now())*1000000n,precondition:key(),buyingGroupRelationship:{id:relationshipId,version:1n}};
    assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,{...groupEvent,accountId:a.accountId,precondition:key()})).status,400);
    assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,{...groupEvent,buyingGroupRelationship:{id:relationshipId,version:2n},precondition:key()})).status,400);
    assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,{...registration,partyId:buyer,sourceRecordId:groupEvent.sourceRecordId,precondition:key()})).status,400);
    const registeredGroup=await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,groupEvent);
    const g=(await fixtureRpc(dispatch,rpc.getCampaignEvent,viewer,{sourceSystem:groupEvent.sourceSystem,sourceRecordId:groupEvent.sourceRecordId,receiptIdempotencyKey:groupEvent.precondition.idempotencyKey})).body;
    assert.equal(g.fact?.accountId,b.accountId);assert.equal(g.fact?.partyId,buyer);assert.equal(g.fact?.buyingGroupRelationship?.id,relationshipId);assert.equal(g.confirmedMutation?.originalRequestId,registeredGroup.body.receipt?.requestId);
    await fixtureRpc(dispatch,PartyRelationshipService.method.updatePartyRelationship,admin,{relationshipId,status:RelationshipStatus.INACTIVE,precondition:{...key(),expectedVersion:1n}});
    assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignEvent,admin,{...groupEvent,kind:E.ATTENDED,sourceRecordId:prefix+"-denied-"+suffix,precondition:key(),buyingGroupRelationship:{id:relationshipId,version:2n}})).status,400);
    assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,groupEvent)).body.receipt?.replayed,true);
  }
  assert.equal((await summary(childId,3n)).find(c=>c.cohort===H.TREATMENT)?.registeredAccounts,1);
  assert.equal((await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body.observedTouchCount,3);
  // Drill-down is the exact original selection, even after edition changes
  // and multiple Party observations on the same Account.
  const auditBeforeDrill=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  for(const [id,version] of [[childId,1n],[childId,3n],[campaignId,2n]] as const){
    const groups=await summary(id,version);
    for(const group of groups){
      const selection={campaignId:id,campaignVersion:version,cohort:group.cohort};
      const read=async(token:string)=>{
        const collected=[];
        let cursor="";
        do{
          const page=(await fixtureRpc(dispatch,rpc.listCampaignLineage,token,{...selection,page:{pageSize:1,pageToken:cursor}})).body;
          collected.push(...page.facts);
          cursor=page.pageInfo?.nextPageToken??"";
        }while(cursor);
        return collected;
      };
      const rows=await read(viewer);
      assert.deepEqual(await read(admin),rows);
      assert.equal(new Set(rows.map(f=>f.factId)).size,rows.length);
      assert.ok(rows.every(f=>f.campaignId===id&&f.campaignVersion===version));
      for(const [kind,count] of [[L.REGISTERED,group.registeredAccounts],[L.ATTENDED,group.attendedAccounts],[L.ENROLLED,group.enrolledAccounts],[L.TASK_PREPARED,group.taskPreparedAccounts],[L.DEAL_WON,group.linkedWonAccounts]] as const){
        const matching=rows.filter(f=>f.kind===kind);
        assert.equal(new Set(matching.map(f=>f.accountId)).size,count);
        const filtered=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{...selection,kind,page:{pageSize:100}})).body.facts;
        assert.deepEqual(filtered,matching);
      }
    }
  }
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,tenantB,{campaignId:childId,campaignVersion:1n,cohort:H.TREATMENT})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,cohort:H.TREATMENT})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,campaignVersion:0n})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,campaignVersion:1n,kind:L.UNSPECIFIED})).status,400);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),auditBeforeDrill);
  console.log(JSON.stringify({event:"crm.native.w10-campaign-cohort-drilldown",result:"PASS",exactEdition:true,cohortParity:true,kindParity:true,pagination:true,viewerParity:true,tenantIsolation:true,readOnly:true}));
  assert.deepEqual(await sql("SELECT COUNT(DISTINCT party_id) n FROM crm_sales_campaign_events WHERE tenant=? AND campaign_id=? AND account_id=? AND buying_group_id IS NOT NULL","tenant-a",childId,b.accountId),[{n:2}]);
  console.log(JSON.stringify({event:"crm.native.campaign-buying-group",result:"PASS",source_sha:sourceSha,two_buyers:true,same_account:true,source_version:true,inactive_denial:true,distinct_account:true,replay:true}));
  const adsId=prefix+"-ads";
  const adPlan={accountRef:"meta-fixture-account",startsAtUnixNanos:BigInt(Date.now())*1000000n,endsAtUnixNanos:BigInt(Date.now()+86400000)*1000000n,dailyLimitMinorUnits:5n,desiredStatus:Ad.DRAFT,creatives:[{creativeId:"variant-a",version:1n,title:"A",body:"Original A"},{creativeId:"variant-b",version:1n,title:"B",body:"Original B"}]};
  const adDefinition={...child.definition,campaignId:adsId,status:S.DRAFT,adPlan};
  const adFirst={definition:adDefinition,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,viewer,adFirst)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{definition:{...adDefinition,adPlan:{...adPlan,dailyLimitMinorUnits:11n}},precondition:key()})).status,400);
  const adSaved=await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,adFirst);
  assert.equal(adSaved.body.receipt?.resourceVersion,1n);
  const firstAd=(await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId:adsId})).body.campaign;
  assert.equal(firstAd?.members.find(m=>m.partyId===a.partyId)?.creative,undefined);
  const assigned=firstAd?.members.find(m=>m.partyId===b.partyId)?.creative;
  assert.ok(assigned);
  const revisedPlan={...adPlan,desiredStatus:Ad.ACTIVE,creatives:adPlan.creatives.map(c=>({...c,version:2n,body:"Revised "+c.title}))};
  const adEdit={definition:{...adDefinition,status:S.ACTIVE,adPlan:revisedPlan},precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{definition:{...adEdit.definition,adPlan:{...revisedPlan,accountRef:"other-account"}},precondition:{...key(),expectedVersion:1n}})).status,400);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,adEdit)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,adEdit)).body.receipt?.replayed,true);
  const secondAd=(await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId:adsId})).body.campaign;
  assert.equal(secondAd?.members.find(m=>m.partyId===b.partyId)?.creative?.id,assigned.id);
  assert.equal(secondAd?.members.find(m=>m.partyId===b.partyId)?.creative?.version,2n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId:adsId,version:1n})).body.campaign,firstAd);
  const pause={definition:{...adEdit.definition,status:S.PAUSED,adPlan:{...revisedPlan,desiredStatus:Ad.PAUSED}},precondition:{...key(),expectedVersion:2n}};
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,pause)).body.receipt?.resourceVersion,3n);
  assert.equal((await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId:adsId})).body.totals[0]?.observedMinorUnits,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.getMarketingCampaign,tenantB,{campaignId:adsId})).status,404);
  const observation={campaignId:adsId,campaignVersion:3n,accountRef:adPlan.accountRef,providerCampaignRef:"meta-fixture-campaign",sourceSystem:"manual-fixture",sourceRecordId:prefix+"-ad-observation",observedAtUnixNanos:BigInt(Date.now())*1000000n,effectiveStatus:Effective.ACTIVE,dailyLimitMinorUnits:5n,totalLimitMinorUnits:11n,currencyCode:"EUR",precondition:key()};
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignAdObservations,viewer,{campaignId:adsId,campaignVersion:3n})).body.observations.length,0);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignAdObservation,viewer,observation)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignAdObservation,admin,{...observation,accountRef:"wrong-account",precondition:key()})).status,400);
  const obs=await fixtureRpc(dispatch,rpc.recordCampaignAdObservation,admin,observation);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignAdObservation,admin,observation)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCampaignAdObservation,admin,{...observation,precondition:key()})).status,409);
  const recordedObservation=(await fixtureRpc(dispatch,rpc.listCampaignAdObservations,viewer,{campaignId:adsId,campaignVersion:3n,receiptIdempotencyKey:observation.precondition.idempotencyKey})).body;
  assert.equal(recordedObservation.observations[0]?.statusMatches,false);
  assert.equal(recordedObservation.observations[0]?.dailyLimitMatches,true);
  assert.equal(recordedObservation.observations[0]?.totalLimitMatches,false);
  assert.equal(recordedObservation.confirmedMutation?.originalRequestId,obs.body.receipt?.requestId);
  const unknown={...observation,sourceRecordId:prefix+"-ad-unknown",observedAtUnixNanos:observation.observedAtUnixNanos-1n,effectiveStatus:Effective.UNKNOWN,precondition:key()};
  const {dailyLimitMinorUnits:_daily,totalLimitMinorUnits:_total,...unknownFact}=unknown;
  await fixtureRpc(dispatch,rpc.recordCampaignAdObservation,admin,unknownFact);
  const observationPage=(await fixtureRpc(dispatch,rpc.listCampaignAdObservations,viewer,{campaignId:adsId,campaignVersion:3n,page:{pageSize:1}})).body;
  assert.equal(observationPage.observations[0]?.sourceRecordId,observation.sourceRecordId);
  const earlier=(await fixtureRpc(dispatch,rpc.listCampaignAdObservations,viewer,{campaignId:adsId,campaignVersion:3n,page:{pageSize:1,pageToken:observationPage.pageInfo?.nextPageToken??""}})).body.observations[0];
  assert.equal(earlier?.sourceRecordId,unknown.sourceRecordId);
  assert.equal(earlier?.statusMatches,undefined);assert.equal(earlier?.dailyLimitMatches,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.listCampaignAdObservations,viewer,{campaignId:adsId,campaignVersion:2n})).body.observations.length,0);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignAdObservations,tenantB,{campaignId:adsId,campaignVersion:3n})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.getCampaignHierarchyTotals,viewer,{campaignId:adsId})).body.totals[0]?.observedMinorUnits,undefined);
  console.log(JSON.stringify({event:"crm.native.campaign-ad-reconciliation",result:"PASS",source_sha:sourceSha,desired_effective_separate:true,unknown:true,mismatch:true,version:true,source_replay:true,role_tenant:true,no_spend:true}));
  console.log(JSON.stringify({event:"crm.native.campaign-ad-plan",result:"PASS",source_sha:sourceSha,creative_versions:true,stable_assignment:true,limit:true,pause:true,unknown_spend:true,role_tenant:true}));
  console.log(JSON.stringify({event:"crm.native.campaign-cohort-attribution",result:"PASS",source_sha:sourceSha,edition:true,distinct_accounts:true,control:true,first_last:true,independent_party:true,role_tenant:true}));
  const list=(await fixtureRpc(dispatch,rpc.listMarketingCampaigns,viewer,{campaignId,page:{pageSize:1}})).body;
  assert.equal(list.campaigns[0]?.version,1n);assert.ok(list.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listMarketingCampaigns,viewer,{campaignId,page:{pageSize:1,pageToken:list.pageInfo.nextPageToken}})).body.campaigns[0]?.version,2n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=?","tenant-a",campaignId),[{n:2}]);
  // Reopening and achieving the same goal again cannot award a second credit.
  const beforeReopen=(await summary(childId,1n)).find(c=>c.cohort===H.TREATMENT);
  assert.equal(beforeReopen?.currentLinkedWonDeals,1);
  assert.equal(beforeReopen?.currentLinkedWonUnknownAmountDeals,0);
  assert.deepEqual(beforeReopen?.currentLinkedWonValues.map(v=>[v.currencyCode,v.minorUnits]),[["USD",12500n]]);
  const reopened=await fixtureRpc(dispatch,deals.reopenDeal,admin,{dealId,reasonCode:"customer-revisited",precondition:{...key(),expectedVersion:2n}});
  assert.equal(reopened.body.deal?.status,DealStatus.OPEN);
  const reopenedSummary=(await summary(childId,1n)).find(c=>c.cohort===H.TREATMENT);
  assert.equal(reopenedSummary?.linkedWonAccounts,1);
  assert.equal(reopenedSummary?.currentLinkedWonDeals,0);
  assert.deepEqual(reopenedSummary?.currentLinkedWonValues,[]);
  const currentSelection={campaignId:childId,campaignVersion:1n,cohort:H.TREATMENT,kind:L.DEAL_WON,currentWon:{}};
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,currentSelection)).body.facts,[]);
  const historicalClose=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body.won;
  assert.equal(historicalClose?.wonCloseCurrent,false);
  assert.deepEqual(historicalClose?.wonCloseAmount,conversion.wonCloseAmount);
  assert.equal((await fixtureRpc(dispatch,deals.getReferralCredit,viewer,{dealId})).body.credit?.wonRequestId,won.body.receipt?.requestId);
  const wonAgain=await fixtureRpc(dispatch,deals.closeDeal,admin,{...close,precondition:{...key(),expectedVersion:3n}});
  assert.equal(wonAgain.body.deal?.status,DealStatus.WON);
  const againSummary=(await summary(childId,1n)).find(c=>c.cohort===H.TREATMENT);
  assert.equal(againSummary?.linkedWonAccounts,1);
  assert.equal(againSummary?.currentLinkedWonDeals,1);
  assert.deepEqual(againSummary?.currentLinkedWonValues.map(v=>[v.currencyCode,v.minorUnits]),[["USD",12500n]]);
  const wonRows=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{campaignId:childId,campaignVersion:1n,cohort:H.TREATMENT,kind:L.DEAL_WON,page:{pageSize:20}})).body.facts;
  assert.deepEqual(wonRows.map(f=>[f.wonDealVersion,f.wonCloseCurrent,f.wonCloseAmount?.minorUnits]),[[2n,false,12500n],[4n,true,12500n]]);
  assert.equal(wonRows[1]?.originalRequestId,wonAgain.body.receipt?.requestId);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,currentSelection)).body.facts,wonRows.filter(f=>f.wonCloseCurrent));
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCampaignCohortSummary,admin,{campaignId:childId,campaignVersion:1n})).body.cohorts,await summary(childId,1n));
  console.log(JSON.stringify({event:"crm.native.w10-campaign-commercial-close-values",result:"PASS",originalClose:true,exactAmount:true,unknownDistinct:true,reopen:true,noDoubleCount:true,viewerParity:true}));
  assert.equal((await fixtureRpcError(dispatch,deals.awardReferralCredit,admin,{dealId,expectedDealVersion:4n,precondition:key()})).status,409);
  assert.equal((await fixtureRpc(dispatch,deals.awardReferralCredit,admin,award)).body.receipt?.replayed,true);
  assert.deepEqual((await fixtureRpc(dispatch,deals.getReferralCredit,viewer,{dealId})).body.credit,referral.credit);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_referral_credits WHERE tenant=? AND deal_id=?","tenant-a",dealId),[{n:1}]);
  // A/B uses the same canonical allocation and original scheduled Task
  // owner for both arms. Select a deterministic threshold separating the
  // two fixture parties (IDs themselves are unique to this run).
  const bucket=(id:string,party:string)=>{
    const hash=createHash("sha256");
    for(const part of [id,party]){
      const bytes=Buffer.from(part),length=Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(bytes.length));hash.update(length);hash.update(bytes);
    }
    return hash.digest().readUInt32BE(0)%10000;
  };
  let experimentId=prefix+"-ab";
  while(bucket(experimentId,a.partyId)===bucket(experimentId,b.partyId))experimentId=prefix+"-ab-"+randomUUID();
  const controlBasisPoints=Math.min(bucket(experimentId,a.partyId),bucket(experimentId,b.partyId))+1;
  const baseline=bucket(experimentId,a.partyId)<controlBasisPoints?a:b;
  const treatment=baseline===a?b:a;
  const baselineId=prefix+"-cadence-a",treatmentId=prefix+"-cadence-b";
  for(const [id,subject] of [[baselineId,"Baseline A"],[treatmentId,"Treatment B"]] as const){
    await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId:id,name:subject,purpose,steps:[{action:A.TASK,subject,condition:C.ALWAYS}],precondition:key()});
  }
  const experiment={definition:{...first.definition,campaignId:experimentId,name:"Cadence A/B",ownBudget:{currencyCode:"EUR",minorUnits:0n},journey:{id:treatmentId,version:1n},controlJourney:{id:baselineId,version:1n},controlBasisPoints,suppressedPartyIds:[]},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,viewer,experiment)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{definition:{...experiment.definition,controlJourney:{id:treatmentId,version:1n}},precondition:key()})).status,400);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,experiment)).body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,experiment)).body.receipt?.replayed,true);
  const experimentAssignment=(await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId:experimentId})).body.campaign;
  assert.equal(experimentAssignment?.definition?.controlJourney?.id,baselineId);
  assert.equal(experimentAssignment?.members.find(m=>m.partyId===baseline.partyId)?.cohort,H.CONTROL);
  assert.equal(experimentAssignment?.members.find(m=>m.partyId===treatment.partyId)?.cohort,H.TREATMENT);
  const controlInput={...input(baseline,experimentId,1n),cadenceId:baselineId,segmentId,segmentVersion:1n};
  const treatmentInput={...input(treatment,experimentId,1n),cadenceId:treatmentId,segmentId,segmentVersion:1n};
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,{...controlInput,cadenceId:treatmentId,precondition:key()})).status,403);
  assert.equal((await fixtureRpcError(dispatch,enrollment.enrollCadence,admin,{...treatmentInput,cadenceId:baselineId,precondition:key()})).status,403);
  for(const participant of [controlInput,treatmentInput]){
    assert.equal((await fixtureRpc(dispatch,enrollment.enrollCadence,admin,participant)).body.receipt?.resourceVersion,1n);
    assert.equal((await fixtureRpc(dispatch,enrollment.enrollCadence,admin,participant)).body.receipt?.replayed,true);
  }
  const {controlJourney:_baselineRemoved,...withoutBaseline}=experiment.definition;
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{definition:withoutBaseline,precondition:{...key(),expectedVersion:1n}})).status,400);
  const pausedExperiment={definition:{...experiment.definition,status:S.PAUSED},precondition:{...key(),expectedVersion:1n}};
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,pausedExperiment);
  await runScheduled();
  for(const participant of [controlInput,treatmentInput]){
    const pending=(await fixtureRpc(dispatch,enrollment.getCadenceEnrollment,viewer,{enrollmentId:participant.enrollmentId})).body.enrollment;
    assert.equal(pending?.lastTaskId,undefined);
    assert.equal(pending?.status,CadenceEnrollmentStatus.ACTIVE);
  }
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,{definition:experiment.definition,precondition:{...key(),expectedVersion:2n}});
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId:experimentId})).body.campaign?.members,experimentAssignment?.members);
  for(let i=1;i<=5;i++)await runScheduled(i*300001);
  for(const [participant,subject] of [[controlInput,"Baseline A"],[treatmentInput,"Treatment B"]] as const){
    const done=(await fixtureRpc(dispatch,enrollment.getCadenceEnrollment,viewer,{enrollmentId:participant.enrollmentId})).body.enrollment;
    assert.equal(done?.status,CadenceEnrollmentStatus.COMPLETED);
    assert.equal(done.cadenceId,participant.cadenceId);
    assert.equal(done.campaignVersion,1n);
    assert.ok(done.lastTaskId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=? WHERE i.tenant=? AND i.cadence_enrollment_id=? AND json_extract(t.state,'$.subject')=?",done.lastTaskId,"tenant-a",participant.enrollmentId,subject),[{n:1}]);
    assert.equal((await fixtureRpc(dispatch,enrollment.listCadenceEnrollments,viewer,{campaignId:experimentId,cadenceId:participant.cadenceId,page:{pageSize:10}})).body.enrollments.length,1);
  }
  const comparison=await summary(experimentId,1n);
  assert.deepEqual(comparison.map(c=>[c.cohort,c.accounts,c.enrolledAccounts,c.taskPreparedAccounts]),[[H.CONTROL,1,1,1],[H.TREATMENT,1,1,1],[H.SUPPRESSED,0,0,0]]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignCohortSummary,tenantB,{campaignId:experimentId,campaignVersion:1n})).status,404);
  console.log(JSON.stringify({event:"crm.native.cadence-ab-experiment",result:"PASS",source_sha:sourceSha,immutable_arms:true,wrong_arm_denied:true,stable_assignment:true,original_tasks:true,cohort_summary:true,pause_resume:true,replay:true,role_tenant:true}));
  // Reconcile independent original close facts in one edition/cohort.
  // A zero booked value is a known value; an absent amount is not zero.
  const moneyCases=[
    {label:"eur",amount:{currencyCode:"EUR",minorUnits:9007199254740993n}},
    {label:"usd",amount:{currencyCode:"USD",minorUnits:12500n}},
    {label:"zero",amount:{currencyCode:"GBP",minorUnits:0n}},
    {label:"unknown",amount:undefined},
  ] as const;
  const moneyMembers=[];
  for(const sample of moneyCases){
    const partyId=prefix+"-money-party-"+sample.label,accountId=prefix+"-money-account-"+sample.label;
    const contactPointId=prefix+"-money-contact-"+sample.label;
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:partyId,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:accountId,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId,contactPointId,kind:1,value:"native-a@example.test",preferred:false,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId,precondition:{...key(),expectedVersion:1n}});
    await fixtureRpc(dispatch,ConsentAuthorizationService.method.grantVerifiedEmailConsent,admin,{authorizationId:prefix+"-money-consent-"+sample.label,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:key()});
    moneyMembers.push({...sample,partyId,accountId,contactPointId});
  }
  const moneySegmentId=prefix+"-money-segment",moneyCampaignId=prefix+"-money-campaign";
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{segmentId:moneySegmentId,name:"Monetary reconciliation audience",selection:{selection:{case:"staticAccounts",value:{accountIds:moneyMembers.map(m=>m.accountId)}}},precondition:key()});
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,{definition:{...child.definition,campaignId:moneyCampaignId,parentId:undefined,name:"Monetary reconciliation",segment:{id:moneySegmentId,version:1n},suppressedPartyIds:[]},precondition:key()});
  const originalCloses=[];
  for(const member of moneyMembers){
    const dealId="campaign-money-deal-"+randomUUID();
    await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(dealId,member.accountId,member.contactPointId),amount:member.amount,stage:{pipelineId:"pipeline.enterprise",stageId:stage.stageId,ordinal:stage.ordinal},precondition:key()});
    await fixtureRpc(dispatch,enrollment.enrollCadence,admin,{...input(member,moneyCampaignId,1n),dealId,segmentId:moneySegmentId,segmentVersion:1n});
    const closeInput={dealId,outcome:DealStatus.WON,reasonCode:"contract-signed",precondition:{...key(),expectedVersion:1n}};
    const closed=await fixtureRpc(dispatch,deals.closeDeal,admin,closeInput);
    assert.equal(closed.body.deal?.status,DealStatus.WON);
    assert.equal((await fixtureRpc(dispatch,deals.closeDeal,admin,closeInput)).body.receipt?.replayed,true);
    originalCloses.push({dealId,requestId:closed.body.receipt?.requestId,amount:member.amount});
  }
  for(let i=1;i<=5;i++)await runScheduled(i*300001);
  const monetaryAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const monetary=(await summary(moneyCampaignId,1n)).find(c=>c.cohort===H.TREATMENT);
  assert.equal(monetary?.accounts,4);
  assert.equal(monetary?.linkedWonAccounts,4);
  assert.equal(monetary?.currentLinkedWonDeals,4);
  assert.equal(monetary?.currentLinkedWonUnknownAmountDeals,1);
  assert.deepEqual(monetary?.currentLinkedWonValues.map(v=>[v.currencyCode,v.minorUnits]),[["EUR",9007199254740993n],["GBP",0n],["USD",12500n]]);
  const monetaryRows:CampaignLineageFact[]=[];
  let monetaryCursor="";
  do{
    const page=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{campaignId:moneyCampaignId,campaignVersion:1n,cohort:H.TREATMENT,kind:L.DEAL_WON,page:{pageSize:1,pageToken:monetaryCursor}})).body;
    monetaryRows.push(...page.facts);
    monetaryCursor=page.pageInfo?.nextPageToken??"";
  }while(monetaryCursor);
  assert.equal(monetaryRows.length,4);
  assert.equal(new Set(monetaryRows.map(f=>f.dealId)).size,4);
  for(const original of originalCloses){
    const fact=monetaryRows.find(f=>f.dealId===original.dealId);
    assert.ok(fact);
    assert.equal(fact.wonCloseCurrent,true);
    assert.equal(fact.wonDealVersion,2n);
    assert.equal(fact.originalRequestId,original.requestId);
    assert.equal(fact.wonCloseAmount?.currencyCode,original.amount?.currencyCode);
    assert.equal(fact.wonCloseAmount?.minorUnits,original.amount?.minorUnits);
  }
  const monetarySelection={campaignId:moneyCampaignId,campaignVersion:1n,cohort:H.TREATMENT,kind:L.DEAL_WON};
  for(const value of monetary!.currentLinkedWonValues){
    const selection={...monetarySelection,currentWon:{currencyCode:value.currencyCode}};
    const facts=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,selection)).body.facts;
    assert.deepEqual(facts,monetaryRows.filter(f=>f.wonCloseAmount?.currencyCode===value.currencyCode));
    assert.equal(facts.reduce((sum,f)=>sum+f.wonCloseAmount!.minorUnits,0n),value.minorUnits);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listCampaignLineage,admin,selection)).body.facts,facts);
  }
  const unknownAmountRows=(await fixtureRpc(dispatch,rpc.listCampaignLineage,viewer,{...monetarySelection,currentWon:{unknownAmountOnly:true}})).body.facts;
  assert.equal(unknownAmountRows.length,monetary!.currentLinkedWonUnknownAmountDeals);
  assert.deepEqual(unknownAmountRows,monetaryRows.filter(f=>!f.wonCloseAmount));
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{...monetarySelection,currentWon:{currencyCode:"EUR",unknownAmountOnly:true}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{...monetarySelection,currentWon:{currencyCode:"invalid"}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{...monetarySelection,cohort:undefined,currentWon:{}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,viewer,{...monetarySelection,kind:L.REGISTERED,currentWon:{}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCampaignLineage,tenantB,{...monetarySelection,currentWon:{}})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCampaignCohortSummary,admin,{campaignId:moneyCampaignId,campaignVersion:1n})).body.cohorts,await summary(moneyCampaignId,1n));
  assert.equal((await fixtureRpcError(dispatch,rpc.getCampaignCohortSummary,tenantB,{campaignId:moneyCampaignId,campaignVersion:1n})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),monetaryAudit);
  // C242: the original win remains the inclusive cutoff even after a reopen and reclose.
  const beforeCutoff=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body;
  const atClose={...prior,eventId:prefix+"-at-close",sourceRecordId:prefix+"-at-close",
    occurredAtUnixNanos:conversion.occurredAtUnixNanos,precondition:key()};
  const afterClose={...atClose,eventId:prefix+"-after-close",sourceRecordId:prefix+"-after-close",
    occurredAtUnixNanos:atClose.occurredAtUnixNanos+1n,precondition:key()};
  await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,afterClose);
  const later=(await fixtureRpc(dispatch,rpc.getCampaignEvent,viewer,{sourceSystem:afterClose.sourceSystem,sourceRecordId:afterClose.sourceRecordId})).body;
  assert.equal(later.fact?.occurredAtUnixNanos,afterClose.occurredAtUnixNanos);
  const excluded=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body;
  assert.equal(excluded.observedTouchCount,beforeCutoff.observedTouchCount);
  assert.deepEqual(excluded.lastObservedTouch,beforeCutoff.lastObservedTouch);
  await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,atClose);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCampaignEvent,admin,atClose)).body.receipt?.replayed,true);
  const included=(await fixtureRpc(dispatch,rpc.getCampaignDealAttribution,viewer,attributionRequest)).body;
  assert.equal(included.observedTouchCount,beforeCutoff.observedTouchCount+1);
  assert.deepEqual(included.firstObservedTouch,beforeCutoff.firstObservedTouch);
  assert.equal(included.lastObservedTouch?.sourceRecordId,atClose.sourceRecordId);
  assert.equal(included.won?.originalRequestId,conversion.originalRequestId);
  console.log(JSON.stringify({event:"crm.wave10.c242-attribution-cutoff",result:"PASS",source_sha:sourceSha,originalWin:true,inclusive:true,plusOneNanoExcluded:true,replay:true}));
  console.log(JSON.stringify({event:"crm.native.w10-campaign-multicurrency-close",result:"PASS",source_sha:sourceSha,originalClose:true,exactBeyondJsSafeInteger:true,separateCurrencies:true,knownZero:true,unknownAmount:true,pagedSourceParity:true,replay:true,viewerParity:true,tenantIsolation:true,readOnly:true}));
  console.log(JSON.stringify({event:"crm.native.referral-repeat-goal",result:"PASS",source_sha:sourceSha,first_won_retained:true,second_won_no_duplicate:true}));
  console.log(JSON.stringify({event:"crm.native.marketing-campaign",result:"PASS",source_sha:sourceSha,immutable:true,cohort:true,suppression:true,exact_money:true,hierarchy:true,unknown_cost:true,source_replay:true,separate_currency:true,campaign_execution:true,registration_attendance:true,source_lineage:true,linked_deal_task:true,won_deal_fact:true,role_tenant:true}));
}
