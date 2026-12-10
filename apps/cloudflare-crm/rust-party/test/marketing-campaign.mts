import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MarketingCampaignService,CampaignStatus as S,CampaignCohort as H} from "../../../../packages/client/gen/crm/sales/v2/marketing_campaign_pb.js";
import {MarketingSegmentService} from "../../../../packages/client/gen/crm/sales/v2/marketing_segment_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyMarketingCampaign({dispatch,sql,admin,viewer,tenantB,sourceSha}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;sourceSha:string;
}){
  const rpc=MarketingCampaignService.method,key=()=>({idempotencyKey:randomUUID()}),prefix="campaign-"+randomUUID();
  const accounts=[];
  for(const suffix of ["a","b"]){
    const partyId=prefix+"-party-"+suffix,accountId=prefix+"-account-"+suffix;
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:prefix+" "+suffix,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:prefix+" "+suffix,precondition:key()});
    accounts.push({partyId,accountId});
  }
  const a=accounts[0]!,b=accounts[1]!,segmentId=prefix+"-segment";
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{segmentId,name:"Campaign audience",selection:{selection:{case:"staticAccounts",value:{accountIds:[a.accountId,b.accountId]}}},precondition:key()});
  const campaignId=prefix+"-root",childId=prefix+"-child";
  const first={definition:{campaignId,name:"Root",goal:"Qualified account",segment:{id:segmentId,version:1n},status:S.ACTIVE,ownBudget:{currencyCode:"EUR",minorUnits:9007199254740993n},controlBasisPoints:10000,treatmentName:"B",suppressedPartyIds:[a.partyId]},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,viewer,first)).status,403);
  const saved=await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,first);
  assert.equal(saved.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,first)).body.receipt?.replayed,true);
  const initial=(await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId})).body.campaign;
  assert.equal(initial?.definition?.ownBudget?.minorUnits,9007199254740993n);
  assert.deepEqual(initial?.members.map(m=>[m.partyId,m.cohort]),[[a.partyId,H.SUPPRESSED],[b.partyId,H.CONTROL]]);
  const child={definition:{...first.definition,campaignId:childId,parentId:campaignId,name:"Child",ownBudget:{currencyCode:"EUR",minorUnits:10n},controlBasisPoints:0},precondition:key()};
  await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,child);
  const revision={definition:{...first.definition,status:S.PAUSED},precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.publishMarketingCampaign,admin,revision)).body.receipt?.resourceVersion,2n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId})).body.campaign?.members,initial?.members);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId,version:1n})).body.campaign,initial);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishMarketingCampaign,admin,{...revision,precondition:{...key(),expectedVersion:1n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getMarketingCampaign,tenantB,{campaignId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.getMarketingCampaign,viewer,{campaignId,receiptIdempotencyKey:first.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  const list=(await fixtureRpc(dispatch,rpc.listMarketingCampaigns,viewer,{campaignId,page:{pageSize:1}})).body;
  assert.equal(list.campaigns[0]?.version,1n);assert.ok(list.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listMarketingCampaigns,viewer,{campaignId,page:{pageSize:1,pageToken:list.pageInfo.nextPageToken}})).body.campaigns[0]?.version,2n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=?","tenant-a",campaignId),[{n:2}]);
  console.log(JSON.stringify({event:"crm.native.marketing-campaign",result:"PASS",source_sha:sourceSha,immutable:true,cohort:true,suppression:true,exact_money:true,hierarchy:true,role_tenant:true}));
}
