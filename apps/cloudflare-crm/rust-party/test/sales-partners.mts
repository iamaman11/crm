import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {DealService,PartnerContribution,PartnerDecision} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;jwt:(email:string)=>string;customerAccountId:string;base:string;sourceSha:string;
};
const key=()=>({idempotencyKey:"partner-"+randomUUID()});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});
export async function verifyDealPartners({dispatch,sql,admin,viewer,tenantB,jwt,customerAccountId,base,sourceSha}:Fixture){
  const rpc=DealService.method;
  const partnerDealId="deal-"+randomUUID();
  const createdDeal=await fixtureRpc(dispatch,rpc.createDeal,admin,{
    dealId:partnerDealId,name:"External partner API race test "+randomUUID(),
    accountId:customerAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead",ordinal:1},
    probabilityBasisPoints:1000,precondition:key()
  });
  assert.equal(createdDeal.status,200);
  const deal=createdDeal.body.deal!;
  assert.equal(deal.dealId,partnerDealId);
  const accounts=await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id<>? AND json_extract(state,'$.status')='active' ORDER BY id LIMIT 2","tenant-a",customerAccountId);
  assert.equal(accounts.length,2,"Two existing active partner account fixtures required");
  const register=(partnerAccountId:string,contribution:PartnerContribution)=>({
    registrationId:"partner-"+randomUUID(),dealId:partnerDealId,expectedDealVersion:deal.version,
    partnerAccountId,contribution,sourceReference:"evidence-"+randomUUID(),precondition:key()
  });
  const a=register(String(accounts[0]?.id),PartnerContribution.SOURCE);
  const b=register(String(accounts[1]?.id),PartnerContribution.SOURCE);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,tenantB,a)).status,404);
  assert.equal(deal.accountId,customerAccountId);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,{...a,partnerAccountId:customerAccountId})).status,400);
  const inactive=await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id<>? AND json_extract(state,'$.status')='inactive' ORDER BY id LIMIT 1","tenant-a",customerAccountId);
  assert.equal(inactive.length,1,"Independent inactive partner fixture required");
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,{...a,partnerAccountId:String(inactive[0]?.id)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,a)).status,409,"active account alone is not certified");
  const terms={program:"Reseller",tier:"Gold",certificationReference:"reviewed-certificate",certifiedUntil:ts(Date.now()+3_600_000),source:true,influence:true,active:true};
  const enroll=(accountId:string)=>({accountId,terms,precondition:key()});
  const enrollment=enroll(a.partnerAccountId);
  assert.equal((await fixtureRpcError(dispatch,rpc.setPartnerProgram,viewer,enrollment)).status,403);
  const enrolled=await fixtureRpc(dispatch,rpc.setPartnerProgram,admin,enrollment);
  assert.equal(enrolled.body.program?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.setPartnerProgram,admin,enrollment)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerProgram,tenantB,{accountId:a.partnerAccountId})).status,404);
  await fixtureRpc(dispatch,rpc.setPartnerProgram,admin,enroll(b.partnerAccountId));
  const first=await fixtureRpc(dispatch,rpc.registerDealPartner,admin,a);
  assert.equal(first.body.registration?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.registerDealPartner,admin,a)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,{...a,registrationId:"partner-"+randomUUID(),precondition:key()})).status,409);
  await fixtureRpc(dispatch,rpc.registerDealPartner,admin,b);
  const decide=(registrationId:string,decision:PartnerDecision)=>({registrationId,dealId:partnerDealId,expectedDealVersion:deal.version,
    decision,reason:"Explicit review of source evidence",precondition:{...key(),expectedVersion:1n}});
  const outcomes=await Promise.all([
    fixtureRpcRace(dispatch,rpc.decideDealPartner,admin,decide(a.registrationId,PartnerDecision.ACCEPT)),
    fixtureRpcRace(dispatch,rpc.decideDealPartner,admin,decide(b.registrationId,PartnerDecision.ACCEPT))
  ]);
  assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);
  const loser=outcomes[0]?.status===200?b:a;
  const reject=decide(loser.registrationId,PartnerDecision.REJECT);
  await fixtureRpc(dispatch,rpc.decideDealPartner,admin,reject);
  assert.equal((await fixtureRpc(dispatch,rpc.decideDealPartner,admin,reject)).body.receipt?.replayed,true);
  const influence=register(loser.partnerAccountId,PartnerContribution.INFLUENCE);
  const grantId="partner-grant-"+randomUUID();
  const issue={grantId,dealId:partnerDealId,dealVersion:deal.version,partnerAccountId:loser.partnerAccountId,
    contribution:PartnerContribution.INFLUENCE,subject:"native-viewer@example.test",
    expiresAt:ts(Date.now()+60_000),precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,viewer,issue)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,expiresAt:ts(Date.now()-1000)})).status,400);
  const granted=await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,issue);
  assert.equal(granted.body.grant?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,issue)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,subject:"native-a@example.test"})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.getDealPartnerGrant,viewer,{grantId})).body.grant?.subject,issue.subject);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDealPartnerGrant,tenantB,{grantId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listDealPartnerGrants,viewer,{dealId:partnerDealId,page:{pageSize:10}})).body.grants.length,1);
  const scoped={...influence,grant:{grantId,version:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,scoped)).status,403,"a grant cannot be used by a different signed human");
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,tenantB,scoped)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,contribution:PartnerContribution.SOURCE})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,expectedDealVersion:deal.version+1n})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,grant:{grantId,version:2n}})).status,403);
  const submitted=await fixtureRpc(dispatch,rpc.registerDealPartner,viewer,scoped);
  assert.equal(submitted.body.registration?.registeredBy,issue.subject);
  assert.equal(submitted.body.registration?.grant?.grantId,grantId);
  assert.equal((await fixtureRpc(dispatch,rpc.registerDealPartner,viewer,scoped)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.decideDealPartner,viewer,decide(influence.registrationId,PartnerDecision.ACCEPT))).status,403);
  const revoke={grantId,dealId:partnerDealId,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.revokeDealPartnerGrant,viewer,revoke)).status,403);
  const revoked=await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,revoke);
  assert.equal(revoked.body.grant?.version,2n);
  assert.ok(revoked.body.grant?.revokedAt);
  assert.equal((await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,revoke)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,registrationId:"partner-"+randomUUID(),precondition:key()})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,scoped)).status,403,"revoked capability cannot be replayed as a new authorized invocation");
  assert.equal((await fixtureRpc(dispatch,rpc.getDealPartnerGrant,admin,{grantId,receiptIdempotencyKey:issue.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_partner_grant_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.grant_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.grant_id=?","tenant-a",grantId))[0]?.n,2);
  await fixtureRpc(dispatch,rpc.decideDealPartner,admin,decide(influence.registrationId,PartnerDecision.ACCEPT));
  console.log(JSON.stringify({event:"crm.native.partner-grant",result:"PASS",subject:true,tenant:true,exact_scope:true,revocation:true,replay:true,decision_denied:true}));
  const result=(await fixtureRpc(dispatch,rpc.listDealPartners,viewer,{dealId:partnerDealId,page:{pageSize:10}})).body.registrations;
  assert.equal(result.filter(x=>x.contribution===PartnerContribution.SOURCE&&x.decision===PartnerDecision.ACCEPT).length,1);
  assert.equal(result.filter(x=>x.contribution===PartnerContribution.INFLUENCE&&x.decision===PartnerDecision.ACCEPT).length,1);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDealPartner,tenantB,{registrationId:a.registrationId})).status,404);
  const read=await fixtureRpc(dispatch,rpc.getDealPartner,viewer,{registrationId:a.registrationId,receiptIdempotencyKey:a.precondition.idempotencyKey});
  assert.equal(read.body.confirmedMutation?.resourceVersion,1n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getDeal,viewer,{dealId:partnerDealId})).body.deal,deal);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_partner_registration_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.registration_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.deal_id=?","tenant-a",partnerDealId))[0]?.n,6);
  console.log(JSON.stringify({event:"crm.native.partner-registration",result:"PASS",source_conflict:true,influence_separate:true,replay:true,tenant:true,audit:true}));
  // Both operations use the same D1 commit boundary. A registration that
  // loses to revocation cannot append an event or its audit.
  const winner=loser===a?b:a;
  // Original registration and decision events, not inferred commercial revenue.
  const from=first.body.registration?.registeredAt;
  const accepted=result.find(x=>x.registrationId===influence.registrationId)?.decidedAt;
  assert.ok(from&&accepted);
  const eventNanos=(value:{seconds:bigint;nanos:number})=>value.seconds*1000000000n+BigInt(value.nanos);
  const start=eventNanos(from),end=eventNanos(accepted)+1n;
  const scope={partnerAccountId:loser.partnerAccountId,startUnixNanos:start,endExclusiveUnixNanos:end};
  const auditBefore=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const source=(await fixtureRpc(dispatch,rpc.getPartnerPerformance,admin,{...scope,page:{pageSize:1}})).body;
  assert.equal(source.sourceCount,2n);
  assert.equal(source.sourced?.registered,1n);
  assert.equal(source.sourced?.rejected,1n);
  assert.equal(source.sourced?.accepted,0n);
  assert.equal(source.influenced?.registered,1n);
  assert.equal(source.influenced?.accepted,1n);
  assert.ok(source.pageInfo?.nextPageToken);
  const next=(await fixtureRpc(dispatch,rpc.getPartnerPerformance,viewer,{...scope,page:{pageSize:1,pageToken:source.pageInfo.nextPageToken}})).body;
  assert.deepEqual(next.sourced,source.sourced);
  assert.deepEqual(next.influenced,source.influenced);
  assert.deepEqual([...source.registrations,...next.registrations].map(x=>x.registrationId).sort(),[loser.registrationId,influence.registrationId].sort());
  assert.equal(next.pageInfo?.nextPageToken??"","");
  const winnerResult=(await fixtureRpc(dispatch,rpc.getPartnerPerformance,viewer,{...scope,partnerAccountId:winner.partnerAccountId})).body;
  assert.equal(winnerResult.sourced?.accepted,1n);
  assert.equal(winnerResult.influenced?.accepted,0n);
  const cutoff=(await fixtureRpc(dispatch,rpc.getPartnerPerformance,viewer,{...scope,endExclusiveUnixNanos:eventNanos(accepted)})).body;
  assert.equal(cutoff.influenced?.accepted,0n);
  assert.equal(cutoff.influenced?.registeredPendingAtEnd,1n);
  const decisionOnly=(await fixtureRpc(dispatch,rpc.getPartnerPerformance,viewer,{...scope,startUnixNanos:eventNanos(accepted)})).body;
  assert.equal(decisionOnly.influenced?.accepted,1n);
  assert.equal(decisionOnly.influenced?.registered,0n);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPerformance,tenantB,scope)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPerformance,viewer,{...scope,startUnixNanos:end})).status,400);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),auditBefore);
  console.log(JSON.stringify({event:"crm.wave10.partner-performance",result:"PASS",source_influence_separate:true,period_boundary:true,decision_cohort:true,keyset:true,tenant:true,read_only:true}));
  const raceGrantId="partner-grant-"+randomUUID();
  await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,grantId:raceGrantId,partnerAccountId:winner.partnerAccountId,precondition:key()});
  const raceRegistration={...register(winner.partnerAccountId,PartnerContribution.INFLUENCE),grant:{grantId:raceGrantId,version:1n}};
  const raceRevoke={grantId:raceGrantId,dealId:partnerDealId,precondition:{...key(),expectedVersion:1n}};
  const [submittedRace,revokedRace]=await Promise.all([
    fixtureRpcRace(dispatch,rpc.registerDealPartner,viewer,raceRegistration),
    fixtureRpcRace(dispatch,rpc.revokeDealPartnerGrant,admin,raceRevoke)
  ]);
  assert.equal(revokedRace.status,200);
  assert.ok([200,403,409].includes(submittedRace.status));
  const effect=await sql("SELECT COUNT(*) n FROM crm_sales_partner_registration_events WHERE tenant=? AND registration_id=?","tenant-a",raceRegistration.registrationId);
  assert.equal(effect[0]?.n,submittedRace.status===200?1:0);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...raceRegistration,registrationId:"partner-"+randomUUID(),precondition:key()})).status,403);
  console.log(JSON.stringify({event:"crm.native.partner-grant-revoke-race",result:"PASS",no_post_revoke_effect:true,registration_status:submittedRace.status}));
  const browserDealId="deal-"+randomUUID();
  const browserDealCreated=await fixtureRpc(dispatch,rpc.createDeal,admin,{
    dealId:browserDealId,name:"External partner browser test "+randomUUID(),
    accountId:customerAccountId,stage:deal.stage,amount:deal.amount,precondition:key()
  });
  assert.equal(browserDealCreated.body.deal?.dealId,browserDealId);
  const browser=await chromium.launch({headless:true});
  const browserPartnerSubject="browser-external-partner@example.test";
  let browserPartnerLink="";
  try {
    const adminContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"});
    try {
      const page=await adminContext.newPage();
      const grantsResponse=page.waitForResponse(response=>response.url().endsWith("/crm.sales.v2.DealService/ListDealPartnerGrants"));
      await page.goto(base+"/#sales/"+encodeURIComponent(browserDealId));
      assert.equal((await grantsResponse).headers()["x-crm-source-sha"],sourceSha);
      const panel=page.getByRole("region",{name:"Права регистрации партнёров",exact:true});
      await panel.getByLabel("Организация для права партнёра",{exact:true}).selectOption(winner.partnerAccountId);
      await panel.getByLabel("Получатель права регистрации",{exact:true}).selectOption(issue.subject);
      await panel.getByLabel("Срок действия права партнёра",{exact:true}).fill(new Date(Date.now()+60_000).toISOString().slice(0,23));
      await panel.getByRole("button",{name:"Выдать право регистрации партнёра",exact:true}).click();
      await panel.getByText(/native-viewer@example.test.*Действует/).waitFor();
      await page.reload();
      await panel.getByText(/native-viewer@example.test.*Действует/).waitFor();
      await panel.getByRole("button",{name:"Отозвать право регистрации",exact:true}).click();
      await panel.getByText(/native-viewer@example.test.*Действует/).waitFor({state:"detached"});
      await panel.getByLabel("Организация для права партнёра",{exact:true}).selectOption(winner.partnerAccountId);
      await panel.getByLabel("Внешний партнёр без членства в CRM",{exact:true}).check();
      await panel.getByLabel("Email внешнего партнёра",{exact:true}).fill(browserPartnerSubject);
      await panel.getByLabel("Разрешённый вид вклада",{exact:true}).selectOption(String(PartnerContribution.INFLUENCE));
      await panel.getByLabel("Срок действия права партнёра",{exact:true}).fill(new Date(Date.now()+60_000).toISOString().slice(0,23));
      await panel.getByRole("button",{name:"Выдать право регистрации партнёра",exact:true}).click();
      await panel.getByText(new RegExp(browserPartnerSubject+".*Действует")).waitFor();
      const portalLink=panel.getByRole("link",{name:"Открыть кабинет партнёра",exact:true});
      await portalLink.waitFor();
      browserPartnerLink=await portalLink.getAttribute("href")??"";
      assert.match(browserPartnerLink,/^#partner\/[^/]+\/1$/);
    } finally {await adminContext.close();}
    const viewerContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},timezoneId:"UTC",viewport:{width:390,height:844}});
    try {
      const page=await viewerContext.newPage();
      await page.goto(base+"/#sales/"+encodeURIComponent(browserDealId));
      const panel=page.getByRole("region",{name:"Права регистрации партнёров",exact:true});
      await panel.getByText(/native-viewer@example.test.*Отозвано/).first().waitFor();
      assert.equal(await panel.getByRole("button",{name:"Подать регистрацию по праву",exact:true}).count(),0);
      assert.equal(await panel.getByRole("button",{name:"Выдать право регистрации партнёра",exact:true}).count(),0);
      await page.reload();
      await panel.getByText(/native-viewer@example.test.*Отозвано/).first().waitFor();
      assert.equal(await panel.getByRole("button",{name:"Подать регистрацию по праву",exact:true}).count(),0);
    } finally {await viewerContext.close();}
    const partnerContext=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":jwt(browserPartnerSubject)},
      timezoneId:"UTC",viewport:{width:390,height:844}
    });
    try {
      const page=await partnerContext.newPage();
      const portalResponse=page.waitForResponse(response=>response.url().endsWith("/crm.sales.v2.DealService/GetPartnerPortal"));
      await page.goto(base+"/"+browserPartnerLink);
      assert.equal((await portalResponse).status(),200);
      await page.getByRole("heading",{name:"Кабинет партнёра",exact:true}).waitFor();
      await page.getByLabel("Ссылка или основание участия",{exact:true}).fill("browser external partner source");
      const submitResponse=page.waitForResponse(response=>response.url().endsWith("/crm.sales.v2.DealService/RegisterDealPartner"));
      await page.getByRole("button",{name:"Подать регистрацию",exact:true}).click();
      assert.equal((await submitResponse).status(),200);
      await page.getByText("Заявка отправлена и ожидает решения",{exact:true}).waitFor();
      await page.reload();
      await page.getByText("Заявка отправлена и ожидает решения",{exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Подать регистрацию",exact:true}).count(),0);
      const browserGrantId=decodeURIComponent(browserPartnerLink.split("/")[1]??"");
      await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,{
        grantId:browserGrantId,dealId:browserDealId,precondition:{...key(),expectedVersion:1n}
      });
      const deniedResponse=page.waitForResponse(response=>response.url().endsWith("/crm.sales.v2.DealService/GetPartnerPortal"));
      await page.reload();
      assert.equal((await deniedResponse).status(),403);
      assert.equal(await page.getByRole("button",{name:"Подать регистрацию",exact:true}).count(),0);
      assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE tenant_id=? AND email=?","tenant-a",browserPartnerSubject))[0]?.n,0);
    } finally {await partnerContext.close();}
    const analyticsContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},timezoneId:"UTC",viewport:{width:390,height:844}});
    try{
      const page=await analyticsContext.newPage();
      const audit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
      await page.goto(base+"/#insights");
      const panel=page.getByRole("region",{name:"Эффективность партнёров",exact:true});
      const run=async()=>{
        const select=panel.getByLabel("Партнёр для аналитики",{exact:true});
        await select.locator("option").filter({hasText:/./}).first().waitFor({state:"attached"});
        await select.selectOption(loser.partnerAccountId);
        await panel.getByLabel("Партнёр: начало UTC",{exact:true}).fill(new Date(Number(start/1000000n)).toISOString().slice(0,23));
        await panel.getByLabel("Партнёр: конец UTC (не включительно)",{exact:true}).fill(new Date(Number((end+999999n)/1000000n)).toISOString().slice(0,23));
        const response=page.waitForResponse(r=>r.url().endsWith("/crm.sales.v2.DealService/GetPartnerPerformance"));
        await panel.getByRole("button",{name:"Рассчитать эффективность партнёра",exact:true}).click();
        assert.equal((await response).status(),200);
        const metrics=panel.getByRole("region",{name:"Показатели участия партнёра",exact:true});
        const influenceRow=metrics.getByRole("row").filter({hasText:"Влияние"});
        await influenceRow.waitFor();
        assert.deepEqual(await influenceRow.getByRole("cell").allTextContents(),["1","1","0","0"]);
        const links=panel.getByRole("region",{name:"Источники показателей партнёра",exact:true}).getByRole("link",{name:"Открыть сделку "+partnerDealId,exact:true});
        await links.first().waitFor();
        assert.equal(await links.count(),2);
      };
      await run();
      await page.reload();
      await page.setViewportSize({width:1280,height:720});
      await run();
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),audit);
      console.log(JSON.stringify({event:"crm.browser.partner-performance",result:"PASS",mobile:true,desktop:true,reload_fresh_read:true,viewer:true,read_only:true}));
    }finally{await analyticsContext.close();}
  } finally {await browser.close();}
  console.log(JSON.stringify({event:"crm.browser.partner-grant",result:"PASS",issue:true,revoke:true,reload:true,mobile:true,external_portal:true}));
  // A partner outside crm_users receives only the explicitly granted Deal capability.
  const externalSubject="external-partner@example.test";
  const externalJwt=jwt(externalSubject);
  // Keep the external-recipient scenario independent of the preceding
  // revoke race: if registration wins that race, it has already consumed the
  // same account/contribution on the original Deal.
  const externalDealId="deal-"+randomUUID();
  const externalDealCreated=await fixtureRpc(dispatch,rpc.createDeal,admin,{
    dealId:externalDealId,name:"External partner API test "+randomUUID(),
    accountId:customerAccountId,stage:deal.stage,amount:deal.amount,precondition:key()
  });
  assert.equal(externalDealCreated.body.deal?.dealId,externalDealId);
  const externalDealVersion=externalDealCreated.body.deal?.version;
  assert.ok(externalDealVersion);
  const externalGrantId="partner-grant-"+randomUUID();
  const externalIssue={...issue,grantId:externalGrantId,dealId:externalDealId,
    dealVersion:externalDealVersion,partnerAccountId:winner.partnerAccountId,
    subject:externalSubject,externalRecipient:true,precondition:key()};
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE tenant_id=? AND email=?","tenant-a",externalSubject))[0]?.n,0);
  const externalGrant=await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,externalIssue);
  assert.equal(externalGrant.body.grant?.externalRecipient,true);
  assert.equal(externalGrant.body.grant?.memberVersion,0n);
  assert.equal((await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,externalIssue)).body.receipt?.replayed,true);
  const externalHeader={"x-crm-partner-grant":externalGrantId};
  const portalInput={grantId:externalGrantId,expectedGrantVersion:1n};
  const portal=await fixtureRpc(dispatch,rpc.getPartnerPortal,externalJwt,portalInput,externalHeader);
  assert.equal(portal.body.portal?.dealId,externalDealId);
  assert.equal(portal.body.portal?.partnerAccountId,winner.partnerAccountId);
  assert.equal(portal.body.portal?.canRegister,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPortal,viewer,portalInput,externalHeader)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPortal,externalJwt,{...portalInput,expectedGrantVersion:2n},externalHeader)).status,403);
  const externalRegistration={...register(winner.partnerAccountId,PartnerContribution.INFLUENCE),
    dealId:externalDealId,expectedDealVersion:externalDealVersion,
    grant:{grantId:externalGrantId,version:1n}};
  const externalSubmitted=await fixtureRpc(dispatch,rpc.registerDealPartner,externalJwt,externalRegistration,externalHeader);
  assert.equal(externalSubmitted.body.registration?.registeredBy,externalSubject);
  assert.equal(externalSubmitted.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.registerDealPartner,externalJwt,externalRegistration,externalHeader)).body.receipt?.replayed,true);
  const submittedPortal=await fixtureRpc(dispatch,rpc.getPartnerPortal,externalJwt,portalInput,externalHeader);
  assert.equal(submittedPortal.body.portal?.canRegister,false);
  assert.equal(submittedPortal.body.portal?.registration?.registrationId,externalRegistration.registrationId);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE tenant_id=? AND email=?","tenant-a",externalSubject))[0]?.n,0,
    "External partner access must never create a CRM membership");
  const externalRevoke={grantId:externalGrantId,dealId:externalDealId,precondition:{...key(),expectedVersion:1n}};
  await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,externalRevoke);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPortal,externalJwt,portalInput,externalHeader)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,externalJwt,{
    ...register(winner.partnerAccountId,PartnerContribution.INFLUENCE),
    dealId:externalDealId,expectedDealVersion:externalDealVersion,
    grant:{grantId:externalGrantId,version:1n}
  },externalHeader)).status,403);
  const recovered=await fixtureRpc(dispatch,rpc.getPartnerPortal,externalJwt,{
    ...portalInput,receiptIdempotencyKey:externalRegistration.precondition.idempotencyKey
  },externalHeader);
  assert.equal(recovered.body.confirmedMutation?.resourceVersion,1n);
  assert.equal(recovered.body.portal,undefined,"revoked recovery returns receipt proof only, never the portal projection");
  assert.equal((await fixtureRpcError(dispatch,rpc.getPartnerPortal,externalJwt,{
    ...portalInput,receiptIdempotencyKey:"partner-unrelated-receipt"
  },externalHeader)).status,403);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_partner_registration_events WHERE tenant=? AND registration_id=?",
    "tenant-a",externalRegistration.registrationId))[0]?.n,1);
  console.log(JSON.stringify({event:"crm.native.external-partner-portal",result:"PASS",signed_identity:true,
    exact_grant:true,one_registration:true,no_crm_membership:true,revoke:true,wrong_subject:true,stale_version:true}));

  // A grant issued on one program revision is invalid after suspension,
  // even when the signed principal, account and Deal remain unchanged.
  const expiringGrantId="partner-grant-"+randomUUID();
  await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,grantId:expiringGrantId,partnerAccountId:winner.partnerAccountId,precondition:key()});
  const paused=await fixtureRpc(dispatch,rpc.setPartnerProgram,admin,{
    accountId:winner.partnerAccountId,terms:{...terms,active:false},precondition:{...key(),expectedVersion:1n}
  });
  assert.equal(paused.body.program?.version,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.getDealPartnerGrant,viewer,{grantId:expiringGrantId})).body.grant?.effective,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{
    ...register(winner.partnerAccountId,PartnerContribution.INFLUENCE),grant:{grantId:expiringGrantId,version:1n}
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,grantId:"partner-grant-"+randomUUID(),partnerAccountId:winner.partnerAccountId,precondition:key()})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.getPartnerProgram,viewer,{accountId:winner.partnerAccountId})).body.program?.terms?.active,false);
  console.log(JSON.stringify({event:"crm.native.partner-program",result:"PASS",membership:true,role:true,tenant:true,replay:true,revision_revokes_privilege:true}));
}
