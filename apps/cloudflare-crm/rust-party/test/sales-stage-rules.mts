import assert from "node:assert/strict";
import {chromium} from "playwright";
import {DealService,DealCloseClassification,PipelineStageForwardMode,PipelineStageBackwardMode,DealStageRecommendation} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc, fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {formatRpcFailure} from "../../scripts/rpc-error-response.mts";

type Fixture={
  dispatch:RpcDispatch;
  admin:string;
  viewer:string;
  tenantB:string;
  accountId:string;
  base:string;
  sourceSha:string;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
};

export async function verifySalesStageRules({dispatch,admin,viewer,tenantB,accountId,sql,base:browserBase,sourceSha}:Fixture){
  const sales=DealService.method;
  const pipelineId="wave8-stage-rules";
  const stages=[
    {stageId:"initial",name:"Initial",probabilityBasisPoints:1000,rules:{forwardMode:PipelineStageForwardMode.NEXT_ACTIVE,exit:{requireAmount:true},targetDurationSeconds:3600,slaDurationSeconds:7200}},
    {stageId:"qualified",name:"Qualified",probabilityBasisPoints:5000,rules:{entry:{requireExpectedCloseDate:true},targetDurationSeconds:1800,slaDurationSeconds:3600}},
    {stageId:"final",name:"Final",probabilityBasisPoints:9000,rules:{entry:{adminOnly:true},backwardMode:PipelineStageBackwardMode.WITH_REASON,exitChecklist:[{itemId:"budget",label:"Budget checked"},{itemId:"decision",label:"Decision maker checked"}]}}
  ];
  const created=await fixtureRpc(dispatch,sales.createPipeline,admin,{
    pipelineId,name:"Stage criteria",stages,precondition:{idempotencyKey:"w8d-stage-rules-create"}
  });
  assert.equal(created.status,200,formatRpcFailure(created));
  assert.equal(created.body.pipeline?.stages[0]?.rules?.forwardMode,PipelineStageForwardMode.NEXT_ACTIVE);
  const read=(await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId})).body.pipeline;
  assert.equal(read?.stages[0]?.rules?.exit?.requireAmount,true);
  assert.equal(read?.stages[1]?.rules?.entry?.requireExpectedCloseDate,true);
  assert.equal((await fixtureRpcError(dispatch,sales.getPipeline,tenantB,{pipelineId})).status,404);
  const stage=(stageId:string,ordinal:number)=>({pipelineId,stageId,ordinal});
  const base={name:"Stage criteria deal",accountId};
  assert.equal((await fixtureRpcError(dispatch,sales.createDeal,admin,{
    ...base,dealId:"w8d-stage-direct-denied",stage:stage("qualified",2),
    precondition:{idempotencyKey:"w8d-stage-direct-denied"}
  })).status,409,"direct creation cannot bypass entry criteria");
  const dealId="w8d-stage-rules-deal";
  const deal=await fixtureRpc(dispatch,sales.createDeal,admin,{
    ...base,dealId,stage:stage("initial",1),precondition:{idempotencyKey:"w8d-stage-deal-create"}
  });
  assert.equal(deal.status,200,formatRpcFailure(deal));
  const firstTiming=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.stageTiming;
  assert.equal(firstTiming?.catalogVersion,1n);
  assert.equal(firstTiming?.targetDurationSeconds,3600);
  assert.equal(firstTiming?.slaDurationSeconds,7200);
  assert.ok(firstTiming?.enteredAt&&firstTiming.targetDueAt&&firstTiming.slaDueAt);
  assert.equal(firstTiming.targetDueAt.seconds-firstTiming.enteredAt.seconds,3600n);
  assert.equal(firstTiming.slaDueAt.seconds-firstTiming.enteredAt.seconds,7200n);
  assert.equal(firstTiming.slaBreached,false);
  const firstBoard=await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId,stageId:"initial",page:{pageSize:1}});
  assert.equal(firstBoard.status,200,formatRpcFailure(firstBoard));
  assert.deepEqual(firstBoard.body.stageTimings.map(entry=>entry.dealId),[dealId]);
  const boardTiming=firstBoard.body.stageTimings[0]?.timing;
  assert.equal(boardTiming?.catalogVersion,firstTiming.catalogVersion);
  assert.deepEqual(boardTiming?.enteredAt,firstTiming.enteredAt);
  assert.deepEqual(boardTiming?.slaDueAt,firstTiming.slaDueAt);
  assert.equal(boardTiming?.slaBreached,false);
  assert.equal((await fixtureRpcError(dispatch,sales.listStageDeals,tenantB,{pipelineId,stageId:"initial"})).status,404);
  const move=(targetStage:ReturnType<typeof stage>,expectedVersion:bigint,key:string)=>({
    dealId,targetStage,targetStatus:1,precondition:{expectedVersion,idempotencyKey:key}
  });
  const denied=move(stage("qualified",2),1n,"w8d-stage-exit-denied");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,denied)).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.closeDeal,admin,{
    dealId,outcome:2,reasonCode:"test",precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-close-denied"}
  })).status,409,"closing cannot bypass exit criteria");
  const updated=await fixtureRpc(dispatch,sales.updateDeal,admin,{
    dealId,amount:{operation:{case:"set",value:{currencyCode:"USD",minorUnits:12345n}}},
    precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-add-amount"}
  });
  assert.equal(updated.status,200,formatRpcFailure(updated));
  assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.stageTiming?.enteredAt,firstTiming.enteredAt);
  assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.stageTiming?.slaDueAt,firstTiming.slaDueAt);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,
    move(stage("qualified",2),2n,"w8d-stage-entry-denied"))).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,
    move(stage("final",3),2n,"w8d-stage-skip-denied"))).status,409);
  const complete=await fixtureRpc(dispatch,sales.updateDeal,admin,{
    dealId,expectedCloseDate:{operation:{case:"set",value:{year:2027,month:12,day:1}}},
    precondition:{expectedVersion:2n,idempotencyKey:"w8d-stage-add-date"}
  });
  assert.equal(complete.status,200,formatRpcFailure(complete));
  const request=move(stage("qualified",2),3n,"w8d-stage-valid");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,viewer,request)).status,403);
  const applied=await fixtureRpc(dispatch,sales.advanceStage,admin,request);
  assert.equal(applied.status,200,formatRpcFailure(applied));
  assert.equal(applied.body.deal?.stage?.stageId,"qualified");
  assert.equal(applied.body.deal?.version,4n);
  assert.equal((await fixtureRpc(dispatch,sales.advanceStage,admin,request)).body.receipt?.replayed,true);
  const actual=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal;
  assert.equal(actual?.version,4n);
  assert.equal(actual?.stage?.stageId,"qualified");
  const nextTiming=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.stageTiming;
  assert.equal(nextTiming?.targetDurationSeconds,1800);
  assert.ok(nextTiming?.enteredAt&&nextTiming.slaDueAt);
  assert.equal(nextTiming.slaDueAt.seconds-nextTiming.enteredAt.seconds,3600n);
  assert.deepEqual(nextTiming.enteredAt,applied.body.deal?.updatedAt);
  const nextBoard=await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId,stageId:"qualified",page:{pageSize:1}});
  assert.equal(nextBoard.status,200,formatRpcFailure(nextBoard));
  assert.deepEqual(nextBoard.body.stageTimings.map(entry=>entry.dealId),[dealId]);
  assert.deepEqual(nextBoard.body.stageTimings[0]?.timing?.enteredAt,nextTiming.enteredAt);
  assert.deepEqual(nextBoard.body.stageTimings[0]?.timing?.slaDueAt,nextTiming.slaDueAt);
  assert.deepEqual((await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId,stageId:"initial"})).body.stageTimings,[]);
  const audit=()=>sql("SELECT count(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const readAudit=await audit();
  const boardBrowser=await chromium.launch({headless:true});
  try {
    const context=await boardBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:1280,height:900}});
    try{
      const page=await context.newPage();
      await page.clock.install();
      await page.goto(browserBase+"/#sales?"+new URLSearchParams({pipelineId}));
      const column=page.getByRole("region",{name:"Этап Qualified",exact:true});
      const risk=column.getByRole("group",{name:"Сроки этапа: "+base.name,exact:true});
      await risk.getByText(/^SLA: не нарушен/).waitFor();
      await column.getByText(/ · версия 4$/).waitFor();
      assert.deepEqual(await audit(),readAudit);
      const delegated=await fixtureRpc(dispatch,sales.setOpportunityParticipant,admin,{
        dealId,email:"native-viewer@example.test",role:3,
        precondition:{expectedVersion:4n,idempotencyKey:"w8d-stage-delegate"}
      });
      assert.equal(delegated.status,200,formatRpcFailure(delegated));
      assert.equal(delegated.body.deal?.version,5n);
      const afterWrite=await audit();
      // The independent admin command committed after this Viewer read.
      // Exercise the configured client timer deterministically, while the
      // signed Worker's D1 reads and clock remain real. No sleep/poll fixture.
      const refreshed=page.waitForResponse(response=>response.url().endsWith("/crm.sales.v2.DealService/ListStageDeals")&&response.status()===200);
      await page.clock.fastForward(30_000);
      await refreshed;
      await column.getByText(/ · версия 5$/).waitFor();
      const reload=page.getByRole("button",{name:"Обновить доску",exact:true});
      await reload.click();
      await risk.getByText(/^SLA: не нарушен/).waitFor();
      assert.equal(new URL(page.url()).hash,"#sales?"+new URLSearchParams({pipelineId}));
      assert.deepEqual(await audit(),afterWrite);
    }finally{await context.close();}
  }finally{await boardBrowser.close();}
  console.log(JSON.stringify({event:"crm.workspace.stage-timing",result:"PASS",source_sha:sourceSha,original_entry:true,board_detail_parity:true,tenant_denial:true,moved_card:true,browser_refresh:true,cross_session_version:true,configured_client_interval_ms:30000,virtual_client_clock:true,read_only:true}));
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant=? AND key IN ('w8d-stage-exit-denied','w8d-stage-entry-denied','w8d-stage-skip-denied','w8d-stage-close-denied','w8d-stage-direct-denied')","tenant-a"))[0]?.n,0);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records WHERE tenant=? AND deal_id=?","tenant-a",dealId))[0]?.n,1);

  // Model the losing stage mutation after a competing non-stage write took
  // its expected next version. The version-only guard would accept this row.
  await assert.rejects(sql(
    "INSERT INTO crm_sales_link_delivery_records(tenant,delivery_id,event_id,deal_id,deal_version,task_id,disposition,state_json,request_id,actor) VALUES(?,?,?,?,5,NULL,'ignored','{}',?,?)",
    "tenant-a","w8d-false-delivery","w8d-false-event",dealId,
    "w8d-competing-request","native-a@example.test"
  ));
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records WHERE tenant=? AND deal_id=? AND deal_version=5","tenant-a",dealId))[0]?.n,0);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.capabilities?.advance,true,
    "the signed lead has the existing scoped permission before the stage restriction");
  const restricted=move(stage("final",3),5n,"w8d-stage-admin-only");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,viewer,restricted)).status,403);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal?.version,5n);
  const adminApplied=await fixtureRpc(dispatch,sales.advanceStage,admin,restricted);
  assert.equal(adminApplied.status,200,formatRpcFailure(adminApplied));
  assert.equal(adminApplied.body.deal?.stage?.stageId,"final");
  const back=move(stage("qualified",2),6n,"w8d-stage-back");
  const exitChecklist={catalogVersion:1n,completedItemIds:["budget","decision"]};
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{...back,exitChecklist})).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...back,transitionReasonCode:"customer.reconsidered"
  })).status,409,"required checklist cannot be omitted");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...back,transitionReasonCode:"customer.reconsidered",exitChecklist:{...exitChecklist,completedItemIds:["budget"]}
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...back,transitionReasonCode:"customer.reconsidered",exitChecklist:{...exitChecklist,catalogVersion:2n}
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.closeDeal,admin,{
    dealId,outcome:3,reasonCode:"lost",precondition:{expectedVersion:6n,idempotencyKey:"w8d-stage-checklist-close-denied"}
  })).status,409,"closing must obey the same checklist");
  const withReason={...back,transitionReasonCode:"customer.reconsidered",exitChecklist};
  const regressed=await fixtureRpc(dispatch,sales.advanceStage,admin,withReason);
  assert.equal(regressed.status,200,formatRpcFailure(regressed));
  assert.equal(regressed.body.deal?.stage?.stageId,"qualified");
  assert.equal(regressed.body.deal?.version,7n);
  assert.equal(regressed.body.deal?.status,1);
  assert.equal((await fixtureRpc(dispatch,sales.advanceStage,admin,withReason)).body.receipt?.replayed,true);
  const events=(await fixtureRpc(dispatch,sales.listDealEvents,viewer,{dealId,page:{pageSize:10}})).body.events;
  const backEvent=events.find(event=>event.dealVersion===7n);
  assert.equal(backEvent?.previousStageId,"final");
  assert.equal(backEvent?.stageId,"qualified");
  assert.equal(backEvent?.reasonCode,"customer.reconsidered");
  assert.equal(backEvent?.completedExitChecklist?.catalogVersion,1n);
  assert.deepEqual(backEvent?.completedExitChecklist?.items.map(item=>item.label),["Budget checked","Decision maker checked"]);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...move(stage("initial",1),7n,"w8d-stage-back-forbidden"),transitionReasonCode:"customer.reconsidered"
  })).status,409,"a reason cannot override a forbidden regression");
  const copyId="wave8-stage-rules-copy";
  const cloneRequest={pipelineId:copyId,name:"Independent copy",cloneFrom:{pipelineId,version:1n},
    precondition:{idempotencyKey:"w8d-stage-copy"}};
  assert.equal((await fixtureRpcError(dispatch,sales.createPipeline,viewer,cloneRequest)).status,403);
  const copy=await fixtureRpc(dispatch,sales.createPipeline,admin,cloneRequest);
  assert.equal(copy.status,200,formatRpcFailure(copy));
  assert.deepEqual(copy.body.pipeline?.stages,created.body.pipeline?.stages);
  assert.equal(copy.body.pipeline?.clonedFrom?.pipelineId,pipelineId);
  assert.equal(copy.body.pipeline?.clonedFrom?.version,1n);
  assert.equal((await fixtureRpc(dispatch,sales.listStageDeals,viewer,{
    pipelineId:copyId,stageId:"final"
  })).body.totalCount,0n);
  assert.equal((await fixtureRpcError(dispatch,sales.createPipeline,admin,{
    ...cloneRequest,pipelineId:"w8d-clone-mixed",stages,
    precondition:{idempotencyKey:"w8d-stage-copy-mixed"}
  })).status,400);
  const changed=await fixtureRpc(dispatch,sales.updatePipeline,admin,{
    pipelineId:copyId,name:"Independent changed copy",
    stages:stages.map((s,i)=>i===0?{...s,name:"New initial"}:s),
    precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-copy-update"}
  });
  assert.equal(changed.status,200,formatRpcFailure(changed));
  assert.equal(changed.body.pipeline?.clonedFrom?.version,1n);
  assert.equal((await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId})).body.pipeline?.stages[0]?.name,"Initial");
  const sourceEdit=await fixtureRpc(dispatch,sales.updatePipeline,admin,{
    pipelineId,name:"Changed source",stages,
    precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-source-update"}
  });
  assert.equal(sourceEdit.status,200,formatRpcFailure(sourceEdit));
  assert.equal((await fixtureRpc(dispatch,sales.createPipeline,admin,cloneRequest)).body.receipt?.replayed,true,
    "the original clone receipt is replayable even after the source changes");
  assert.equal((await fixtureRpcError(dispatch,sales.createPipeline,admin,{
    ...cloneRequest,pipelineId:"w8d-clone-stale",
    precondition:{idempotencyKey:"w8d-stage-copy-stale"}
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.getPipeline,tenantB,{pipelineId:copyId})).status,404);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_pipeline_records WHERE tenant=? AND id=?","tenant-a","w8d-clone-stale"))[0]?.n,0);
  const transferRequest={...move({pipelineId:copyId,stageId:"initial",ordinal:1},7n,"w8d-stage-transfer"),
    transfer:{sourceCatalogVersion:2n,targetCatalogVersion:2n},transitionReasonCode:"pipeline.reassigned"};
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,viewer,transferRequest)).status,403);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...transferRequest,transfer:{sourceCatalogVersion:1n,targetCatalogVersion:2n}
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,{
    ...transferRequest,transfer:{sourceCatalogVersion:2n,targetCatalogVersion:1n}
  })).status,409);
  const plainMove=move({pipelineId:copyId,stageId:"initial",ordinal:1},7n,"w8d-stage-transfer");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,plainMove)).status,400);
  const noReason={...plainMove,transfer:transferRequest.transfer};
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,noReason)).status,409);
  const moved=await fixtureRpc(dispatch,sales.advanceStage,admin,transferRequest);
  assert.equal(moved.status,200,formatRpcFailure(moved));
  assert.equal(moved.body.deal?.dealId,dealId);
  assert.equal(moved.body.deal?.version,8n);
  assert.equal(moved.body.deal?.stage?.pipelineId,copyId);
  assert.equal(moved.body.deal?.accountId,accountId);
  assert.deepEqual(moved.body.deal?.amount,regressed.body.deal?.amount);
  assert.deepEqual(moved.body.deal?.opportunityTeam,regressed.body.deal?.opportunityTeam);
  assert.equal((await fixtureRpc(dispatch,sales.advanceStage,admin,transferRequest)).body.receipt?.replayed,true);
  const transferEvent=(await fixtureRpc(dispatch,sales.listDealEvents,viewer,{dealId,page:{pageSize:10}})).body.events[0];
  assert.equal(transferEvent?.previousPipelineId,pipelineId);
  assert.equal(transferEvent?.previousCatalogVersion,2n);
  assert.equal(transferEvent?.pipelineId,copyId);
  assert.equal(transferEvent?.catalogVersion,2n);
  assert.equal(transferEvent?.reasonCode,"pipeline.reassigned");
  assert.equal((await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId,stageId:"qualified"})).body.totalCount,0n);
  assert.equal((await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId:copyId,stageId:"initial"})).body.totalCount,1n);
  // An emptied active stage can now be archived through the existing guarded
  // catalog update; no destructive stage rebase or duplicate Deal is required.
  const archived=await fixtureRpc(dispatch,sales.updatePipeline,admin,{
    pipelineId,name:"Changed source",stages:stages.map(s=>s.stageId==="qualified"?{...s,archived:true}:s),
    precondition:{expectedVersion:2n,idempotencyKey:"w8d-stage-source-archive"}
  });
  assert.equal(archived.status,200,formatRpcFailure(archived));
  const migrationKey="w8d-catalog-migration";
  const migrationStages=stages.map(s=>s.stageId==="initial"?{...s,archived:true}:s);
  const secondId="w8d-migration-second-deal";
  const second=await fixtureRpc(dispatch,sales.createDeal,admin,{
    ...base,dealId:secondId,stage:{pipelineId:copyId,stageId:"initial",ordinal:1},
    precondition:{idempotencyKey:"w8d-migration-second-create"}
  });
  assert.equal(second.status,200,formatRpcFailure(second));
  const newStage={stageId:"new-qualified",name:"New qualified",probabilityBasisPoints:4000,
    rules:{entry:{requireAmount:true}}};
  const proposed={pipelineId:copyId,name:"Migrated copy",stages:[...migrationStages,newStage],
    precondition:{expectedVersion:2n,idempotencyKey:migrationKey}};
  assert.equal((await fixtureRpcError(dispatch,sales.updatePipeline,admin,proposed)).status,409);
  const migration=[{sourceStageId:"initial",targetStageId:"new-qualified",reasonCode:"catalog.reconfigured"}];
  assert.equal((await fixtureRpcError(dispatch,sales.updatePipeline,viewer,{...proposed,migration})).status,403);
  assert.equal((await fixtureRpcError(dispatch,sales.updatePipeline,admin,{...proposed,migration})).status,409,
    "one Deal failing target entry must prevent the whole catalog migration");
  assert.equal((await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId:copyId})).body.pipeline?.version,2n);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal?.version,8n);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:secondId})).body.deal?.version,1n);
  const secondReady=await fixtureRpc(dispatch,sales.updateDeal,admin,{
    dealId:secondId,amount:{operation:{case:"set",value:{currencyCode:"USD",minorUnits:500n}}},
    precondition:{expectedVersion:1n,idempotencyKey:"w8d-migration-second-ready"}
  });
  assert.equal(secondReady.status,200,formatRpcFailure(secondReady));
  await sql("CREATE TRIGGER fixture_fail_wave8_catalog_migration BEFORE INSERT ON crm_audit WHEN NEW.subject_id='w8d-migration-second-deal' AND NEW.action='sales_deals.advance' BEGIN SELECT RAISE(ABORT,'fixture migration audit failure'); END");
  try{
    await fixtureRpcError(dispatch,sales.updatePipeline,admin,{...proposed,migration});
    assert.equal((await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId:copyId})).body.pipeline?.version,2n);
    assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal?.version,8n);
    assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:secondId})).body.deal?.version,2n);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_pipeline_receipts WHERE tenant=? AND key=?","tenant-a",migrationKey))[0]?.n,0);
  }finally{await sql("DROP TRIGGER fixture_fail_wave8_catalog_migration");}
  const migrated=await fixtureRpc(dispatch,sales.updatePipeline,admin,{...proposed,migration});
  assert.equal(migrated.status,200,formatRpcFailure(migrated));
  assert.equal(migrated.body.pipeline?.version,3n);
  const migratedDeal=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal;
  assert.equal(migratedDeal?.version,9n);
  assert.equal(migratedDeal?.stage?.stageId,"new-qualified");
  assert.equal(migratedDeal?.dealId,dealId);
  assert.deepEqual(migratedDeal?.amount,moved.body.deal?.amount);
  const migratedSecond=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:secondId})).body.deal;
  assert.equal(migratedSecond?.version,3n);
  assert.equal(migratedSecond?.stage?.stageId,"new-qualified");
  assert.equal((await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId:copyId,stageId:"new-qualified"})).body.totalCount,2n);
  assert.equal((await fixtureRpc(dispatch,sales.updatePipeline,admin,{...proposed,migration})).body.receipt?.replayed,true);
  const migrationEvent=(await fixtureRpc(dispatch,sales.listDealEvents,viewer,{dealId,page:{pageSize:10}})).body.events[0];
  assert.equal(migrationEvent?.previousStageId,"initial");
  assert.equal(migrationEvent?.stageId,"new-qualified");
  assert.equal(migrationEvent?.previousCatalogVersion,2n);
  assert.equal(migrationEvent?.catalogVersion,3n);
  assert.equal(migrationEvent?.reasonCode,"catalog.reconfigured");
  assert.equal(migrationEvent?.completedExitChecklist,undefined);
  // A separate original Deal proves cancellation and reopening without
  // changing any existing lifecycle fixture or its expected history.
  const cancelId="w8d-cancel-reopen";
  await fixtureRpc(dispatch,sales.createDeal,admin,{dealId:cancelId,name:"Cancellation and reopening",accountId,
    stage:{pipelineId:copyId,stageId:"new-qualified",ordinal:migratedDeal?.stage?.ordinal??1},
    amount:{currencyCode:"USD",minorUnits:500n},expectedCloseDate:{year:2027,month:12,day:31},
    precondition:{idempotencyKey:"w8d-cancel-create"}});
  await fixtureRpc(dispatch,sales.closeDeal,admin,{dealId:cancelId,outcome:3,reasonCode:"customer.cancelled",
    closeClassification:DealCloseClassification.CANCELLED,precondition:{expectedVersion:1n,idempotencyKey:"w8d-cancel-close"}});
  const browser=await chromium.launch({headless:true});
  try {
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},viewport:{width:390,height:844},timezoneId:"UTC"});
    try {
      const page=await context.newPage();
      await page.goto(browserBase+"/#sales/"+encodeURIComponent(cancelId));
      await page.getByText("Статус: Отменена",{exact:true}).waitFor();
      await page.getByText("Классификация закрытия: отмена",{exact:true}).waitFor();
      await page.getByRole("button",{name:"Открыть повторно",exact:true}).first().click();
      await page.getByLabel("Причина повторного открытия",{exact:true}).fill("customer.revisited");
      const pending=page.waitForResponse(r=>r.url().endsWith("/crm.sales.v2.DealService/ReopenDeal")&&r.request().method()==="POST");
      await page.locator("form").filter({has:page.getByLabel("Причина повторного открытия",{exact:true})})
        .getByRole("button",{name:"Открыть повторно",exact:true}).click();
      const response=await pending;
      assert.equal(response.status(),200);
      assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
      await page.reload();
      await page.getByText("Классификация закрытия: отмена",{exact:true}).first().waitFor();
      const reopened=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:cancelId})).body.deal;
      assert.equal(reopened?.status,1);
      assert.equal(reopened?.version,3n);
      assert.equal(reopened?.closeClassification,DealCloseClassification.UNSPECIFIED);
      const history=(await fixtureRpc(dispatch,sales.listDealEvents,viewer,{dealId:cancelId,page:{pageSize:10}})).body.events;
      assert.equal(history[0]?.reasonCode,"customer.revisited");
      assert.equal(history[0]?.closeClassification,DealCloseClassification.CANCELLED);
      assert.equal(history[1]?.reasonCode,"customer.cancelled");
      assert.equal(history[1]?.closeClassification,DealCloseClassification.CANCELLED);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
    }finally{await context.close();}
  }finally{await browser.close();}
  console.log(JSON.stringify({event:"crm.browser.sales-cancellation-reopen",result:"PASS",source_sha:sourceSha,mobile:true,reload:true,immutable_reason:true,original_owner:true}));
  // Independent disposable original-owner fixture. The existing INSERT
  // trigger writes the historical created event; no event row is rewritten.
  const riskPipeline="w10c-risk-threshold";
  const freshId="w10c-risk-fresh",lateId="w10c-risk-late";
  const riskCatalog=await fixtureRpc(dispatch,sales.createPipeline,admin,{
    pipelineId:riskPipeline,name:"W10C risk thresholds",
    stages:[
      {stageId:"initial",name:"Risk",probabilityBasisPoints:1000,rules:{targetDurationSeconds:3600,slaDurationSeconds:7200}},
      {stageId:"final",name:"Done",probabilityBasisPoints:9000}
    ],precondition:{idempotencyKey:"w10c-risk-pipeline"}
  });
  assert.equal(riskCatalog.status,200,formatRpcFailure(riskCatalog));
  const fresh=await fixtureRpc(dispatch,sales.createDeal,admin,{
    dealId:freshId,name:"Fresh risk fixture",accountId,
    stage:{pipelineId:riskPipeline,stageId:"initial",ordinal:1},
    precondition:{idempotencyKey:"w10c-risk-create-fresh"}
  });
  assert.equal(fresh.status,200,formatRpcFailure(fresh));
  const historicalNanos=(BigInt(Date.now())*1000000n-86400n*1000000000n).toString();
  const inserted=await sql(
    "INSERT INTO crm_sales_deal_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor,last_action) "+
    "SELECT tenant,?,account_id,json_set(replace(state,?,?),'$.name','Late risk fixture','$.created_at_unix_nanos',CAST(? AS INTEGER),'$.updated_at_unix_nanos',CAST(? AS INTEGER)),version,?,'w10c-risk-fixture',lower(hex(randomblob(16))),actor,'sales_deals.create' "+
    "FROM crm_sales_deal_records WHERE tenant=? AND id=? RETURNING id",
    lateId,JSON.stringify(freshId),JSON.stringify(lateId),historicalNanos,historicalNanos,"w10c-risk-create-late","tenant-a",freshId);
  assert.equal(inserted[0]?.id,lateId);
  const oldEvent=await sql("SELECT CAST(occurred_at_unix_nanos AS TEXT) AS entered FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND action='created'","tenant-a",lateId);
  assert.equal(oldEvent[0]?.entered,historicalNanos);
  const thresholdAudit=await audit();
  const both=await fixtureRpc(dispatch,sales.listStageDeals,viewer,{pipelineId:riskPipeline,stageId:"initial"});
  assert.equal(both.status,200,formatRpcFailure(both));
  assert.equal(both.body.totalCount,2n);
  const freshTiming=both.body.stageTimings.find(entry=>entry.dealId===freshId)?.timing;
  const lateTiming=both.body.stageTimings.find(entry=>entry.dealId===lateId)?.timing;
  assert.ok(freshTiming?.enteredAt&&lateTiming?.enteredAt);
  assert.equal(freshTiming.targetExceeded,false);
  assert.equal(freshTiming.slaBreached,false);
  assert.equal(lateTiming.targetExceeded,true);
  assert.equal(lateTiming.slaBreached,true);
  assert.equal(freshTiming.recommendation,DealStageRecommendation.UNSPECIFIED);
  assert.equal(lateTiming.recommendation,DealStageRecommendation.REVIEW_SLA_BREACH);
  const lateDetail=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId:lateId})).body.stageTiming;
  assert.deepEqual(lateDetail?.enteredAt,lateTiming.enteredAt);
  assert.deepEqual(lateDetail?.slaDueAt,lateTiming.slaDueAt);
  assert.equal(lateDetail?.recommendation,lateTiming.recommendation);
  assert.equal((await fixtureRpcError(dispatch,sales.getDeal,tenantB,{dealId:lateId})).status,404);
  const riskBrowser=await chromium.launch({headless:true});
  try {
    const context=await riskBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:1280,height:900}});
    try{
      const page=await context.newPage();
      await page.goto(browserBase+"/#sales?"+new URLSearchParams({pipelineId:riskPipeline}));
      const newRisk=page.getByRole("group",{name:"Сроки этапа: Fresh risk fixture",exact:true});
      const oldRisk=page.getByRole("group",{name:"Сроки этапа: Late risk fixture",exact:true});
      await newRisk.getByText(/^Целевой срок: не превышен/).waitFor();
      await newRisk.getByText(/^SLA: не нарушен/).waitFor();
      await oldRisk.getByText(/^Целевой срок: превышен/).waitFor();
      await oldRisk.getByText(/^SLA: нарушен/).waitFor();
      const advice=page.getByRole("region",{name:"Рекомендация по сделке",exact:true});
      await advice.getByText("Нарушен SLA этапа",{exact:true}).waitFor();
      assert.equal(await advice.count(),1,"fresh deal has no unsupported risk recommendation");
      const source=advice.getByRole("link",{name:"Открыть исходную сделку",exact:true});
      assert.ok((await source.getAttribute("href"))?.includes(lateId));
      await source.click();
      const original=page.getByRole("region",{name:"Подробности сделки "+lateId,exact:true});
      await original.getByRole("region",{name:"Рекомендация по сделке",exact:true}).getByText("Нарушен SLA этапа",{exact:true}).waitFor();
      const tasks=original.getByRole("link",{name:"Проверить задачи этой сделки",exact:true});
      assert.ok((await tasks.getAttribute("href"))?.includes(lateId));
    }finally{await context.close();}
  }finally{await riskBrowser.close();}
  assert.deepEqual(await audit(),thresholdAudit);
  console.log(JSON.stringify({event:"crm.workspace.stage-timing-threshold",result:"PASS",source_sha:sourceSha,opposite_sides:true,original_event_trigger:true,board_detail_parity:true,browser:true,no_read_audit:true,typed_recommendation:true,source_deal_navigation:true,tenant_isolation:true}));
  console.log(JSON.stringify({event:"crm.native-sales-stage-rules",result:"PASS",entry:true,exit:true,skip:true,replay:true,tenant:true,delegated_role:true,clone:true,regression_reason:true,transfer:true,archive_after_move:true,stage_timing:true,checklist:true,catalog_migration:true,migration_multi_deal_atomic_rollback:true}));
}
