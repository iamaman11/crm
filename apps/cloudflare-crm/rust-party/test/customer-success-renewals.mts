// Gate A coverage: typed owner RPCs, immutable D1 receipts/history, current-vs-snapshot
// Sales state, explicit supersession/link transfer, queue filters, Activities follow-up,
// role/tenant isolation, and retry-safe mutation recovery.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {
  CustomerSuccessService,
  RenewalOpportunityKind,
  RenewalSourceKind,
  RenewalDecision,
  RenewalQueueSort,
  RenewalLinkFilter,
  SuccessPlanStatus,
  RenewalStage,
  RenewalRisk,
} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {DealService,DealStatus} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {TaskPriority} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,decodeFixtureDetail} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {DomainErrorDetailSchema} from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import {record as jsonRecord,records} from "../../scripts/json-boundary.mts";

type Sql=(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
type Fixture={
  dispatch:RpcDispatch;sql:Sql;accountId:string;dealId:string;admin:string;viewer:string;tenantB:string;
  customerSuccessAccountId:string;planId:string;snapshotId:string;latestSnapshotId:string;reviewId:string;playbookId:string;
  inactivePlanId:string;renewalDateEpochDays:number;ownerIdentity:string;
};
const pre=(label:string,expectedVersion?:bigint)=>({
  idempotencyKey:"customer-success-renewal-"+label+"-"+randomUUID(),
  ...(expectedVersion===undefined?{}:{expectedVersion}),
});
const count=async(sql:Sql,statement:string,...bindings:(string|number)[])=>{
  const rows=await sql(statement,...bindings);
  return Number(rows[0]?.n??0);
};

export async function verifyCustomerSuccessRenewals({
  dispatch,sql,dealId,admin,viewer,tenantB,customerSuccessAccountId,planId,
  snapshotId,latestSnapshotId,reviewId,playbookId,inactivePlanId,renewalDateEpochDays,ownerIdentity,
}:Fixture){
  const cs=CustomerSuccessService.method;
  const suffix=randomUUID().replace(/-/g,"");
  const renewalDealId="cs-renewal-deal-"+suffix;
  const renewalDeal=await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:renewalDealId,name:"Customer Success Renewal Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("deal-create"),
  });
  assert.equal(renewalDeal.body.deal?.status,DealStatus.OPEN);
  assert.equal(renewalDeal.body.deal?.version,1n);

  const salesReceiptsBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant='tenant-a'");
  const tasksBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId);
  const periodStart=renewalDateEpochDays-365;
  const periodEnd=renewalDateEpochDays-300;
  const renewalInput={
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.HEALTH_SNAPSHOT,sourceId:snapshotId,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.OPEN,nextAction:"Confirm the renewal decision with the customer",
    linkedDealId:renewalDealId,expectedDealVersion:1n,precondition:pre("renewal-create"),
  };
  const created=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,renewalInput);
  const record=created.body.item?.coordination;
  assert.ok(record?.recordId);
  const recordId=record.recordId;
  assert.equal(record.version,1n);
  assert.equal(record.planVersion,2n);
  assert.equal(record.accountVersion,1n);
  assert.equal(record.sourceKind,RenewalSourceKind.HEALTH_SNAPSHOT);
  assert.equal(record.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",
    recordId),1);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant='tenant-a'"),salesReceiptsBefore,
    "renewal coordination must not create or mutate a Sales Deal");
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId),tasksBefore,
    "renewal coordination must not create an Activities task implicitly");

  const firstRead=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(firstRead.body.item?.coordination?.decision,RenewalDecision.OPEN);
  assert.equal(firstRead.body.currentDeal?.status,DealStatus.OPEN);
  assert.equal(firstRead.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);

  // The same plan/kind/source-version/period is one opportunity, even with a
  // new idempotency key. A late duplicate still returns its original snapshot.
  const repeatedInput={...renewalInput,precondition:pre("renewal-repeat")};
  const repeated=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,repeatedInput);
  assert.equal(repeated.body.item?.coordination?.recordId,recordId);
  assert.equal(repeated.body.receipt?.replayed,true);
  assert.equal(repeated.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND plan_id=?",
    planId),1);

  const closedDeal=await fixtureRpc(dispatch,DealService.method.closeDeal,admin,{
    dealId:renewalDealId,outcome:DealStatus.WON,reasonCode:"CUSTOMER_SUCCESS_RENEWAL_TEST",
    precondition:pre("deal-close",1n),
  });
  assert.equal(closedDeal.body.deal?.version,2n);
  assert.equal(closedDeal.body.deal?.status,DealStatus.WON);
  const afterClose=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(afterClose.body.item?.coordination?.decision,RenewalDecision.OPEN,
    "Sales Won must not infer the Customer Success renewal outcome");
  assert.equal(afterClose.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN,
    "the original Sales snapshot must remain immutable");
  assert.equal(afterClose.body.currentDeal?.status,DealStatus.WON);
  assert.equal(afterClose.body.currentDeal?.version,2n);

  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    ...renewalInput,expectedDealVersion:2n,precondition:pre("renewal-different-deal-version"),
  })).status,409,"a new key must not hide a changed Deal snapshot version");
  const lateInput={...renewalInput,precondition:pre("renewal-late-signal")};
  const late=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,lateInput);
  assert.equal(late.body.item?.coordination?.recordId,recordId);
  assert.equal(late.body.item?.coordination?.version,1n);
  assert.equal(late.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal(late.body.receipt?.replayed,true);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND plan_id=?",
    planId),1);
  const auditBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",recordId);
  const proof=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:"",receiptIdempotencyKey:lateInput.precondition.idempotencyKey,
  });
  assert.equal(proof.body.confirmedMutation?.resourceVersion,1n);
  assert.equal(proof.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",recordId),auditBefore,
    "mutation recovery is read-only");

  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Record the completed renewal",
    reason:"Customer signed the renewal",precondition:pre("renewal-no-evidence",1n),
  })).status,400,"terminal outcomes require explicit evidence");
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.EXPANDED,nextAction:"Wrong opportunity kind",
    reason:"Wrong kind",evidence:"Must not be accepted",precondition:pre("renewal-wrong-kind",1n),
  })).status,400);

  const updated=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Archive the signed renewal and schedule onboarding",
    reason:"Customer signed the renewal",evidence:"Signed renewal order "+suffix,
    precondition:pre("renewal-update",1n),
  });
  assert.equal(updated.body.item?.coordination?.version,2n);
  assert.equal(updated.body.item?.coordination?.decision,RenewalDecision.RENEWED);
  assert.equal(updated.body.item?.coordination?.evidence,"Signed renewal order "+suffix);
  assert.equal(updated.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal((await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId}))
    .body.currentDeal?.status,DealStatus.WON);
  const originalReplay=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,renewalInput);
  assert.equal(originalReplay.body.item?.coordination?.version,1n,
    "create replay returns the original committed snapshot, not the current head");
  assert.equal(originalReplay.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId}))
    .body.item?.coordination?.version,2n);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.PROCEED,nextAction:"Stale update",
    precondition:pre("renewal-stale-version",1n),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.PROCEED,nextAction:"Reopen terminal decision",
    precondition:pre("renewal-final-decision",2n),
  })).status,409);

  // Typed source versions from the existing Review and Risk owners are
  // referenced, not copied or re-scored by renewal coordination.
  const riskRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.RISK_EVALUATION,sourceId:playbookId+":"+snapshotId,
    sourceVersion:1n,periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+2,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review the current risk playbook evidence",precondition:pre("renewal-risk-source"),
  });
  assert.equal(riskRecord.body.item?.coordination?.sourceKind,RenewalSourceKind.RISK_EVALUATION);
  const reviewRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.CUSTOMER_REVIEW,sourceId:reviewId,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+3,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review customer review commitments",precondition:pre("renewal-review-source"),
  });
  assert.equal(reviewRecord.body.item?.coordination?.sourceKind,RenewalSourceKind.CUSTOMER_REVIEW);
  const churnRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.CHURN,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-churn-signal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+1,ownerIdentity,decision:RenewalDecision.CHURNED,
    nextAction:"Record the retention review and close the churn case",
    reason:"Customer confirmed departure",evidence:"Customer termination notice "+suffix,
    precondition:pre("renewal-churn"),
  });
  assert.equal(churnRecord.body.item?.coordination?.opportunityKind,RenewalOpportunityKind.CHURN);
  assert.equal(churnRecord.body.item?.coordination?.decision,RenewalDecision.CHURNED);

  const queueRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-queue-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-1,periodEndEpochDay:periodEnd-1,
    dueDateEpochDay:renewalDateEpochDays-5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review the upcoming renewal",precondition:pre("renewal-queue"),
  });
  const queue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sort:RenewalQueueSort.DUE_DATE_ASC,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:1,pageToken:""},
  });
  assert.equal(queue.body.canWrite,false);
  assert.equal(queue.body.items[0]?.coordination?.recordId,queueRecord.body.item?.coordination?.recordId,
    "server-side due-date sort/filter must precede pagination");
  assert.ok(queue.body.pageInfo?.nextPageToken);
  assert.ok(queue.body.items[0]?.readiness);
  assert.equal(queue.body.items[0]?.latestHealthSnapshotId,latestSnapshotId);
  assert.notEqual(latestSnapshotId,snapshotId,"the queue must use current health, not the original signal snapshot");
  const nextQueuePage=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sort:RenewalQueueSort.DUE_DATE_ASC,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:1,pageToken:queue.body.pageInfo.nextPageToken},
  });
  assert.equal(nextQueuePage.body.items.length,1);
  assert.notEqual(nextQueuePage.body.items[0]?.coordination?.recordId,
    queue.body.items[0]?.coordination?.recordId);
  const dueRange=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,dueFromEpochDay:renewalDateEpochDays-5,
    dueToEpochDay:renewalDateEpochDays-5,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:25,pageToken:""},
  });
  assert.equal(dueRange.body.items.length,1);
  assert.equal(dueRange.body.items[0]?.coordination?.recordId,
    queueRecord.body.item?.coordination?.recordId);
  const terminalQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,decision:RenewalDecision.RENEWED,
    page:{pageSize:25,pageToken:""},
  });
  assert.ok(terminalQueue.body.items.some(item=>item.coordination?.recordId===recordId));
  const linkableDealId="cs-renewal-update-link-deal-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:linkableDealId,name:"Renewal update link Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("renewal-update-link-deal"),
  });
  const linkableRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-update-link-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+6,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Link the Sales Deal after initial coordination",
    precondition:pre("renewal-update-link-record"),
  });
  const linkableRecordId=linkableRecord.body.item?.coordination?.recordId;
  assert.ok(linkableRecordId);
  const linkedByUpdate=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:linkableRecordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+6,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Sales Deal linked explicitly",
    linkedDealId:linkableDealId,expectedDealVersion:1n,
    precondition:pre("renewal-link-update",1n),
  });
  assert.equal(linkedByUpdate.body.item?.coordination?.version,2n);
  assert.equal(linkedByUpdate.body.item?.coordination?.linkedDealSnapshot?.dealId,linkableDealId);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:queueRecord.body.item?.coordination?.recordId??"",expectedVersion:1n,
    dueDateEpochDay:renewalDateEpochDays-5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject an already linked Deal",linkedDealId:renewalDealId,
    expectedDealVersion:2n,precondition:pre("renewal-update-link-conflict",1n),
  })).status,409);

  const linkedQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,linkFilter:RenewalLinkFilter.LINKED,
    page:{pageSize:25,pageToken:""},
  });
  assert.ok(linkedQueue.body.items.some(item=>item.coordination?.recordId===recordId));
  assert.ok(linkedQueue.body.items.every(item=>item.coordination?.linkedDealSnapshot));
  const ownerFiltered=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,ownerIdentity:"nobody@example.test",
    page:{pageSize:25,pageToken:""},
  });
  assert.equal(ownerFiltered.body.items.length,0);

  const oldSignal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-superseded-old-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-2,periodEndEpochDay:periodEnd-2,
    dueDateEpochDay:renewalDateEpochDays+4,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review superseded signal",precondition:pre("renewal-superseded-old"),
  });
  const oldId=oldSignal.body.item?.coordination?.recordId;
  assert.ok(oldId);
  const newSignal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-superseded-new-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-1,periodEndEpochDay:periodEnd-1,
    dueDateEpochDay:renewalDateEpochDays+5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Use the corrected source signal",supersedesRecordId:oldId,
    precondition:pre("renewal-superseded-new"),
  });
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:oldId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+4,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Must not update superseded record",
    precondition:pre("renewal-superseded-update",1n),
  })).status,409);
  const defaultQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    page:{pageSize:100,pageToken:""},
  });
  assert.ok(!defaultQueue.body.items.some(item=>item.coordination?.recordId===oldId));
  const allHistory=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,includeSuperseded:true,page:{pageSize:100,pageToken:""},
  });
  const oldItem=allHistory.body.items.find(item=>item.coordination?.recordId===oldId);
  assert.equal(oldItem?.supersededByRecordId,newSignal.body.item?.coordination?.recordId);
  const history=await fixtureRpc(dispatch,cs.listRenewalCoordinationHistory,viewer,{
    recordId,page:{pageSize:25,pageToken:""},
  });
  assert.equal(history.body.versions.length,2);
  assert.deepEqual(history.body.versions.map(value=>value.coordination?.version),[2n,1n]);

  // A corrected source may explicitly supersede an active linked coordination
  // and carry forward the same Sales Deal without mutating Sales.
  const transferDealId="cs-renewal-transfer-deal-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:transferDealId,name:"Renewal transfer Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("renewal-transfer-deal"),
  });
  const transferOld=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-old-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+10,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review source correction",linkedDealId:transferDealId,expectedDealVersion:1n,
    precondition:pre("renewal-transfer-old"),
  });
  const transferOldId=transferOld.body.item?.coordination?.recordId;
  assert.ok(transferOldId);
  const transferNew=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-new-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+11,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Use corrected source version",linkedDealId:transferDealId,expectedDealVersion:1n,
    supersedesRecordId:transferOldId,precondition:pre("renewal-transfer-new"),
  });
  assert.equal(transferNew.body.item?.coordination?.linkedDealSnapshot?.dealId,transferDealId);
  const transferRead=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:transferOldId});
  assert.equal(transferRead.body.item?.supersededByRecordId,transferNew.body.item?.coordination?.recordId);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:transferOldId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+10,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Must not update transferred Deal link",
    precondition:pre("renewal-transfer-old-update",1n),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-conflict-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+12,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject active Deal link",linkedDealId:transferDealId,expectedDealVersion:1n,
    precondition:pre("renewal-transfer-conflict"),
  })).status,409);

  const followupTaskId="cs-renewal-followup-"+suffix;
  const followupInput={
    planId,taskId:followupTaskId,subject:"Renewal follow-up "+suffix,
    description:"Follow-up for renewal coordination "+recordId,priority:TaskPriority.NORMAL,
    dueAt:{seconds:BigInt(Math.floor(Date.now()/1000)+86_400),nanos:0},
    precondition:pre("renewal-followup"),
  };
  const followup=await fixtureRpc(dispatch,cs.createFollowUpTask,admin,followupInput);
  assert.equal(followup.body.task?.accountId,customerSuccessAccountId);
  assert.match(followup.body.task?.description??"",new RegExp(recordId));
  assert.equal((await fixtureRpc(dispatch,cs.createFollowUpTask,admin,followupInput))
    .body.receipt?.replayed,true);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId),tasksBefore+1);

  const wrongAccountDeal=await fixtureRpc(dispatch,DealService.method.getDeal,admin,{dealId});
  const wrongAccountLink=await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-wrong-account-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+13,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject another Account Deal",linkedDealId:dealId,
    expectedDealVersion:wrongAccountDeal.body.deal?.version??1n,
    precondition:pre("renewal-wrong-account"),
  });
  assert.equal(wrongAccountLink.status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-stale-deal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+14,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject stale Deal version",linkedDealId:renewalDealId,
    expectedDealVersion:1n,precondition:pre("renewal-stale-deal"),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-conflicting-deal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+15,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject Deal already linked",linkedDealId:renewalDealId,
    expectedDealVersion:2n,precondition:pre("renewal-conflicting-deal"),
  })).status,409);

  const foreignPartyId="cs-foreign-party-"+suffix;
  const foreignAccountId="cs-foreign-account-"+suffix;
  const foreignDealId="cs-foreign-deal-"+suffix;
  const foreignPipelineId="cs-foreign-pipeline-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createPipeline,tenantB,{
    pipelineId:foreignPipelineId,name:"Foreign renewal pipeline "+suffix,
    stages:[{stageId:"lead",name:"Lead",probabilityBasisPoints:1000}],
    precondition:pre("renewal-foreign-pipeline"),
  });
  await fixtureRpc(dispatch,PartyService.method.createParty,tenantB,{
    partyId:foreignPartyId,kind:2,displayName:"Foreign Customer Success "+suffix,
    precondition:pre("renewal-foreign-party"),
  });
  await fixtureRpc(dispatch,AccountService.method.createAccount,tenantB,{
    accountId:foreignAccountId,name:"Foreign Customer Success Account "+suffix,
    primaryPartyId:foreignPartyId,precondition:pre("renewal-foreign-account"),
  });
  const foreignDeal=await fixtureRpc(dispatch,DealService.method.createDeal,tenantB,{
    dealId:foreignDealId,name:"Foreign renewal Deal "+suffix,accountId:foreignAccountId,
    stage:{pipelineId:foreignPipelineId,stageId:"lead"},
    owner:{owner:{case:"assigneeIdentity",value:"native-b@example.test"}},
    precondition:pre("renewal-foreign-deal"),
  });
  assert.equal(foreignDeal.body.deal?.dealId,foreignDealId);
  assert.equal(foreignDeal.body.deal?.accountId,foreignAccountId);
  assert.equal(foreignDeal.body.deal?.version,1n);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-foreign-deal-link-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+16,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject foreign tenant Deal",linkedDealId:foreignDealId,
    expectedDealVersion:1n,precondition:pre("renewal-foreign-deal-link"),
  })).status,404);

  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,viewer,{
    ...renewalInput,sourceId:"cs-viewer-create-"+suffix,precondition:pre("renewal-viewer-create"),
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,viewer,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Viewer must not update",
    reason:"Forbidden",evidence:"Forbidden",precondition:pre("renewal-viewer-update",2n),
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,cs.listRenewalCoordinations,tenantB,{
    accountId:customerSuccessAccountId,
  })).status,404);
  const inactivePlanRejection=await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId:inactivePlanId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-inactive-plan-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+17,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must require an active Success Plan",precondition:pre("renewal-inactive-plan"),
  });
  assert.equal(inactivePlanRejection.status,400);
  assert.equal(inactivePlanRejection.body.code,"failed_precondition");
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND source_id=?",
    "cs-inactive-plan-"+suffix),0,"inactive plan rejection must not persist a renewal");


  // Owner-specific reliability: both mutations reach the real signed workerd
  // dispatcher concurrently against the same expected version and local D1.
  const raceInput={
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-race-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+18,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Concurrent synthetic renewal",precondition:pre("race-create-a"),
  };
  const duplicateInput={...raceInput,precondition:pre("race-create-b")};
  const creates=await Promise.all([
    fixtureRpcRace(dispatch,cs.createRenewalCoordination,admin,raceInput),
    fixtureRpcRace(dispatch,cs.createRenewalCoordination,admin,duplicateInput),
  ]);
  assert.deepEqual(creates.map(result=>result.status),[200,200]);
  const raceId=creates[0].body?.item?.coordination?.recordId;
  assert.ok(raceId);
  assert.equal(creates[1].body?.item?.coordination?.recordId,raceId);
  assert.equal(creates.filter(result=>result.body?.receipt?.replayed===false).length,1);
  const original=creates.find(result=>result.body?.receipt?.replayed===false)?.body?.receipt?.requestId;
  assert.ok(original);
  for(const result of creates){
    assert.equal(result.body?.item?.coordination?.version,1n);
    assert.equal(result.body?.receipt?.originalRequestId,original);
  }
  const state=async()=>({
    head:await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",raceId),
    versions:await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_versions WHERE tenant='tenant-a' AND record_id=? ORDER BY version",raceId),
    receipts:await sql("SELECT key,version,state,original_request_id FROM crm_customer_success_renewal_receipts WHERE tenant='tenant-a' AND resource_id=? ORDER BY key",raceId),
    audits:await sql("SELECT action,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY request_id",raceId),
  });
  const beforeRace=await state();
  assert.equal(beforeRace.head.length,1);
  assert.equal(beforeRace.versions.length,1);
  assert.equal(beforeRace.receipts.length,2);
  assert.equal(beforeRace.audits.length,1);
  const updateRaceInput={
    recordId:raceId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+18,
    ownerIdentity,decision:RenewalDecision.PROCEED,nextAction:"Concurrent decision A",
    precondition:pre("race-update-a",1n),
  };
  const candidates=[updateRaceInput,{...updateRaceInput,nextAction:"Concurrent decision B",precondition:pre("race-update-b",1n)}];
  const outcomes=await Promise.all(candidates.map(input=>fixtureRpcRace(dispatch,cs.updateRenewalCoordination,admin,input)));
  assert.deepEqual(outcomes.map(result=>result.status).sort((a,b)=>a-b),[200,409]);
  const winnerIndex=outcomes.findIndex(result=>result.status===200);
  const winningInput=candidates[winnerIndex];
  const winningResult=outcomes[winnerIndex];
  const losingInput=candidates[1-winnerIndex];
  assert.ok(winningInput && winningResult && losingInput);
  assert.equal(winningResult.body?.item?.coordination?.version,2n);
  assert.equal(winningResult.body?.item?.coordination?.nextAction,winningInput.nextAction);
  const committed=await state();
  assert.equal(committed.head[0]?.version,2);
  assert.equal(committed.versions.length,2);
  assert.equal(committed.receipts.length,3);
  assert.equal(committed.audits.length,2);
  const winningReceipt=committed.receipts.find(row=>row.key===winningInput.precondition.idempotencyKey);
  assert.ok(winningReceipt);
  assert.equal(winningReceipt.state,committed.head[0]?.state);
  assert.equal(winningReceipt.state,committed.versions[1]?.state);
  assert.equal(winningReceipt.original_request_id,winningResult.body?.receipt?.requestId);
  assert.equal(committed.receipts.some(row=>row.key===losingInput.precondition.idempotencyKey),false);
  assert.ok(committed.audits.some(row=>row.request_id===winningReceipt.original_request_id));

  // Inject a late statement failure at receipt insertion, after the history
  // insert in the real D1 trigger. The entire statement must roll back.
  const faultInput={...winningInput,expectedVersion:2n,nextAction:"Must roll back",
    precondition:pre("rollback",2n)};
  await sql("CREATE TRIGGER fixture_renewal_receipt_abort BEFORE INSERT ON crm_customer_success_renewal_receipts "+
    "WHEN NEW.key LIKE 'customer-success-renewal-rollback-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_RENEWAL_RECEIPT_ABORT'); END");
  try {
    const failed=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,faultInput);
    assert.equal(failed.status,503);
    const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(failed.body).details));
    assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
    assert.equal(detail.commitOutcome,2);
    assert.equal(detail.requestId,failed.headers.get("x-request-id"));
    assert.deepEqual(await state(),committed,"record, versions, receipts and audit roll back together");
  } finally {
    await sql("DROP TRIGGER fixture_renewal_receipt_abort");
  }

  // Existing isolated-harness technique: make the receipt table unavailable
  // AFTER a known committed write, then verify uncertainty on replay and
  // read-only recovery. This is not a fault inside the exact write/read window.
  await sql("ALTER TABLE crm_customer_success_renewal_receipts RENAME TO fixture_unavailable_renewal_receipts");
  try {
    const unavailable=await fixtureRpcError(dispatch,cs.getRenewalMutation,viewer,{
      recordId:raceId,receiptIdempotencyKey:winningInput.precondition.idempotencyKey,
    });
    assert.equal(unavailable.status,503);
    const unknown=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,winningInput);
    assert.equal(unknown.status,503);
    const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(unknown.body).details));
    assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
    assert.equal(detail.commitOutcome,2);
    assert.equal(detail.requestId,unknown.headers.get("x-request-id"));
    const readable=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:raceId});
    assert.equal(readable.body.item?.coordination?.version,2n);
  } finally {
    await sql("ALTER TABLE fixture_unavailable_renewal_receipts RENAME TO crm_customer_success_renewal_receipts");
  }
  const recovery=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:raceId,receiptIdempotencyKey:winningInput.precondition.idempotencyKey,
  });
  assert.equal(recovery.body.confirmedMutation?.resourceVersion,2n);
  assert.equal(recovery.body.confirmedMutation?.originalRequestId,winningReceipt.original_request_id);
  const replayWinner=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,winningInput);
  assert.equal(replayWinner.body.receipt?.replayed,true);
  assert.equal(replayWinner.body.item?.coordination?.version,2n);
  assert.deepEqual(await state(),committed,"recovery and replay must not append state or audit");

  // Fail the *first* receipt read of a fresh committed write. SQLite renames
  // the real table in all original triggers/FKs, so the owner statement still
  // commits its complete history, receipt and audit. Only the public lookup
  // name is temporarily a fixture view; before the write the key is absent,
  // afterwards projecting that key's digest raises a genuine D1 read error.
  const postCommitInput={...winningInput,expectedVersion:2n,nextAction:"Fresh commit with unreadable receipt",
    precondition:pre("postcommit",2n)};
  const postKey=postCommitInput.precondition.idempotencyKey;
  let postRequestId:string|null=null;
  await sql("ALTER TABLE crm_customer_success_renewal_receipts RENAME TO fixture_postcommit_renewal_receipts");
  try {
    await sql("CREATE VIEW crm_customer_success_renewal_receipts AS SELECT tenant,key,"+
      "CASE WHEN key LIKE 'customer-success-renewal-postcommit-%' THEN json_extract('invalid json','  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.customer-success.renewal-reliability",record_id:raceId,
    duplicate_create:true,concurrent_cas:true,atomic_receipt_abort:true,unavailable_receipt_recovery:true,postcommit_first_read_fault:true,
    status:"PASS"}));

  const bumped=await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    planId,expectedVersion:2n,name:"Renewal plan revised",
    desiredOutcome:"Retain the customer",ownerIdentity,status:SuccessPlanStatus.ACTIVE,
    renewalDateEpochDays,renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.NONE,
    renewalBlockers:[],renewalNextAction:"Confirm the revised renewal",
    precondition:pre("renewal-plan-version-bump",2n),
  });
  assert.equal(bumped.body.plan?.version,3n);
  const staleItem=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(staleItem.body.item?.planVersionStale,true);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Must reject stale plan",
    reason:"Signed",evidence:"Signed renewal",precondition:pre("renewal-stale-plan",2n),
  })).status,409);

  console.log(JSON.stringify({
    event:"crm.customer-success.renewal-coordination",
    plan_id:planId,record_id:recordId,source_kinds:["health_snapshot","risk_evaluation","customer_review","manual"],
    current_deal_version:2,deal_snapshot_version:1,supersession_record_id:newSignal.body.item?.coordination?.recordId,
    deal_link_transfer_record_id:transferNew.body.item?.coordination?.recordId,
    followup_task_id:followupTaskId,status:"PASS",
  }));
}
) ELSE digest END AS digest,"+
      "resource_kind,resource_id,CASE WHEN key LIKE 'customer-success-renewal-postcommit-%' THEN json_extract('invalid json','
    try {
      assert.deepEqual(await sql("SELECT digest FROM crm_customer_success_renewal_receipts WHERE tenant='tenant-a' AND key=?",postKey),[]);
      const uncertainWrite=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,postCommitInput);
      assert.equal(uncertainWrite.status,503);
      const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(uncertainWrite.body).details));
      assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
      assert.equal(detail.commitOutcome,2);
      postRequestId=uncertainWrite.headers.get("x-request-id");
      assert.ok(postRequestId);
      assert.equal(detail.requestId,postRequestId);
      const actual=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",raceId);
      assert.equal(actual[0]?.version,3);
      assert.equal(actual[0]?.request_id,postRequestId);
      const history=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_versions WHERE tenant='tenant-a' AND record_id=? ORDER BY version",raceId);
      assert.equal(history.length,3);
      assert.deepEqual(history.slice(0,2),committed.versions);
      assert.deepEqual(history[2],actual[0]);
      const physical=await sql("SELECT key,version,state,original_request_id FROM fixture_postcommit_renewal_receipts WHERE tenant='tenant-a' AND resource_id=? ORDER BY key",raceId);
      assert.equal(physical.length,4);
      assert.deepEqual(physical.filter(row=>row.key!==postKey),committed.receipts);
      const exact=physical.find(row=>row.key===postKey);
      assert.equal(exact?.version,3);
      assert.equal(exact?.state,actual[0]?.state);
      assert.equal(exact?.original_request_id,postRequestId);
      const audits=await sql("SELECT action,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY request_id",raceId);
      assert.equal(audits.length,3);
      assert.deepEqual(audits.filter(row=>row.request_id!==postRequestId),committed.audits);
      assert.equal(audits.find(row=>row.request_id===postRequestId)?.action,"customer_success.renewal.update");
      assert.equal((await fixtureRpcError(dispatch,cs.getRenewalMutation,viewer,{
        recordId:raceId,receiptIdempotencyKey:postKey,
      })).status,503);
      const current=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:raceId});
      assert.equal(current.body.item?.coordination?.version,3n);
      assert.equal(current.body.item?.coordination?.nextAction,postCommitInput.nextAction);
    } finally {
      await sql("DROP VIEW crm_customer_success_renewal_receipts");
    }
  } finally {
    await sql("ALTER TABLE fixture_postcommit_renewal_receipts RENAME TO crm_customer_success_renewal_receipts");
  }
  assert.ok(postRequestId);
  const postCommitState=await state();
  const recoveredCommit=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:raceId,receiptIdempotencyKey:postKey,
  });
  assert.equal(recoveredCommit.body.confirmedMutation?.resourceVersion,3n);
  assert.equal(recoveredCommit.body.confirmedMutation?.originalRequestId,postRequestId);
  assert.deepEqual(await state(),postCommitState,"read-only recovery of the fresh uncertain commit must not retry the write");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.customer-success.renewal-reliability",record_id:raceId,
    duplicate_create:true,concurrent_cas:true,atomic_receipt_abort:true,unavailable_receipt_recovery:true,
    status:"PASS"}));

  const bumped=await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    planId,expectedVersion:2n,name:"Renewal plan revised",
    desiredOutcome:"Retain the customer",ownerIdentity,status:SuccessPlanStatus.ACTIVE,
    renewalDateEpochDays,renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.NONE,
    renewalBlockers:[],renewalNextAction:"Confirm the revised renewal",
    precondition:pre("renewal-plan-version-bump",2n),
  });
  assert.equal(bumped.body.plan?.version,3n);
  const staleItem=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(staleItem.body.item?.planVersionStale,true);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Must reject stale plan",
    reason:"Signed",evidence:"Signed renewal",precondition:pre("renewal-stale-plan",2n),
  })).status,409);

  console.log(JSON.stringify({
    event:"crm.customer-success.renewal-coordination",
    plan_id:planId,record_id:recordId,source_kinds:["health_snapshot","risk_evaluation","customer_review","manual"],
    current_deal_version:2,deal_snapshot_version:1,supersession_record_id:newSignal.body.item?.coordination?.recordId,
    deal_link_transfer_record_id:transferNew.body.item?.coordination?.recordId,
    followup_task_id:followupTaskId,status:"PASS",
  }));
}
) ELSE version END AS version,"+
      "state,original_request_id,created_at,actor FROM fixture_postcommit_renewal_receipts");
    try {
      assert.deepEqual(await sql("SELECT digest FROM crm_customer_success_renewal_receipts WHERE tenant='tenant-a' AND key=?",postKey),[]);
      const uncertainWrite=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,postCommitInput);
      assert.equal(uncertainWrite.status,503);
      const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(uncertainWrite.body).details));
      assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
      assert.equal(detail.commitOutcome,2);
      postRequestId=uncertainWrite.headers.get("x-request-id");
      assert.ok(postRequestId);
      assert.equal(detail.requestId,postRequestId);
      const actual=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",raceId);
      assert.equal(actual[0]?.version,3);
      assert.equal(actual[0]?.request_id,postRequestId);
      const history=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_versions WHERE tenant='tenant-a' AND record_id=? ORDER BY version",raceId);
      assert.equal(history.length,3);
      assert.deepEqual(history.slice(0,2),committed.versions);
      assert.deepEqual(history[2],actual[0]);
      const physical=await sql("SELECT key,version,state,original_request_id FROM fixture_postcommit_renewal_receipts WHERE tenant='tenant-a' AND resource_id=? ORDER BY key",raceId);
      assert.equal(physical.length,4);
      assert.deepEqual(physical.filter(row=>row.key!==postKey),committed.receipts);
      const exact=physical.find(row=>row.key===postKey);
      assert.equal(exact?.version,3);
      assert.equal(exact?.state,actual[0]?.state);
      assert.equal(exact?.original_request_id,postRequestId);
      const audits=await sql("SELECT action,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY request_id",raceId);
      assert.equal(audits.length,3);
      assert.deepEqual(audits.filter(row=>row.request_id!==postRequestId),committed.audits);
      assert.equal(audits.find(row=>row.request_id===postRequestId)?.action,"customer_success.renewal.update");
      assert.equal((await fixtureRpcError(dispatch,cs.getRenewalMutation,viewer,{
        recordId:raceId,receiptIdempotencyKey:postKey,
      })).status,503);
      const current=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:raceId});
      assert.equal(current.body.item?.coordination?.version,3n);
      assert.equal(current.body.item?.coordination?.nextAction,postCommitInput.nextAction);
    } finally {
      await sql("DROP VIEW crm_customer_success_renewal_receipts");
    }
  } finally {
    await sql("ALTER TABLE fixture_postcommit_renewal_receipts RENAME TO crm_customer_success_renewal_receipts");
  }
  assert.ok(postRequestId);
  const postCommitState=await state();
  const recoveredCommit=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:raceId,receiptIdempotencyKey:postKey,
  });
  assert.equal(recoveredCommit.body.confirmedMutation?.resourceVersion,3n);
  assert.equal(recoveredCommit.body.confirmedMutation?.originalRequestId,postRequestId);
  assert.deepEqual(await state(),postCommitState,"read-only recovery of the fresh uncertain commit must not retry the write");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.customer-success.renewal-reliability",record_id:raceId,
    duplicate_create:true,concurrent_cas:true,atomic_receipt_abort:true,unavailable_receipt_recovery:true,
    status:"PASS"}));

  const bumped=await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    planId,expectedVersion:2n,name:"Renewal plan revised",
    desiredOutcome:"Retain the customer",ownerIdentity,status:SuccessPlanStatus.ACTIVE,
    renewalDateEpochDays,renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.NONE,
    renewalBlockers:[],renewalNextAction:"Confirm the revised renewal",
    precondition:pre("renewal-plan-version-bump",2n),
  });
  assert.equal(bumped.body.plan?.version,3n);
  const staleItem=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(staleItem.body.item?.planVersionStale,true);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Must reject stale plan",
    reason:"Signed",evidence:"Signed renewal",precondition:pre("renewal-stale-plan",2n),
  })).status,409);

  console.log(JSON.stringify({
    event:"crm.customer-success.renewal-coordination",
    plan_id:planId,record_id:recordId,source_kinds:["health_snapshot","risk_evaluation","customer_review","manual"],
    current_deal_version:2,deal_snapshot_version:1,supersession_record_id:newSignal.body.item?.coordination?.recordId,
    deal_link_transfer_record_id:transferNew.body.item?.coordination?.recordId,
    followup_task_id:followupTaskId,status:"PASS",
  }));
}
