import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {chromium} from "playwright";
import {OrderService} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {ContractService} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {SubscriptionService} from "../../../../packages/client/gen/crm/contracts/v2/subscription_pb.js";
import {DocumentService} from "../../../../packages/client/gen/crm/documents/v2/document_pb.js";
import {CasePriority,CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {CustomerSuccessService} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import type {AccountBusinessOverview} from "../../../../packages/client/gen/crm/customer_360/v2/customer_360_pb.js";
import { AccountTimelineSource, Customer360Service } from "../../../../packages/client/gen/crm/customer_360/v2/customer_360_pb.js";
import { InteractionService } from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import { PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { ContactPointKind, ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { PartyRelationshipService } from "../../../../packages/client/gen/crm/party_relationships/v2/relationship_pb.js";
import { DealService } from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import { TaskService, TaskStatus } from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import { collectFixturePages, fixtureRpc, sendFixtureRpc } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { record, string } from "../../scripts/json-boundary.mts";

type OverviewFixture = {
  dispatch: RpcDispatch;
  sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
  admin: string;
  viewer: string;
  tenantB: string;
  accountId: string;
  partyId: string;
  contactId: string;
  relationshipId: string;
  dealId: string;
  taskId: string;
  otherTaskId: string;
};

export async function verifyAccountOverview({
  dispatch, sql, admin, viewer, tenantB, accountId, partyId, contactId,
  relationshipId, dealId, taskId, otherTaskId,
}: OverviewFixture) {
  const method = Customer360Service.method.getAccountOverview;
  const auditCount = async () => {
    const [row] = await sql("SELECT COUNT(*) AS n FROM crm_audit");
    assert.ok(typeof row?.n === "number");
    return row.n;
  };
  const auditBefore = await auditCount();
  const crossTenant = await sendFixtureRpc(dispatch, method, tenantB, {accountId}, 404);
  assert.equal(record(await crossTenant.json()).code, "not_found");
  const badId = await sendFixtureRpc(dispatch, method, viewer, {accountId: "bad/id"}, 400);
  assert.equal(record(await badId.json()).code, "invalid_argument");
  const missing = await sendFixtureRpc(dispatch, method, viewer, {accountId: "missing-account"}, 404);
  assert.equal(record(await missing.json()).code, "not_found");

  const {body: {overview: card}} = await fixtureRpc(dispatch, method, viewer, {accountId});
  assert.ok(card && card.truncated);
  assert.equal(card.account?.accountId, accountId);
  assert.equal(card.primaryParty?.partyId, partyId);
  assert.equal(card.perCollectionLimit, 100);
  assert.equal(card.truncated.contactPoints, false);
  assert.equal(card.truncated.relationships, false);
  assert.equal(card.truncated.deals, false);
  assert.equal(card.truncated.tasks, false);
  const {body: {party}} = await fixtureRpc(dispatch, PartyService.method.getParty, viewer, {partyId});
  assert.deepEqual(card.primaryParty, party);
  assert.deepEqual(card.contactPoints, await collectFixturePages(async pageToken => {
    const {body} = await fixtureRpc(dispatch, ContactPointService.method.listContactPoints, viewer, {
      partyId, page: {pageSize: 1, pageToken},
    });
    return {items: body.contactPoints, nextPageToken: body.pageInfo?.nextPageToken};
  }));
  assert.deepEqual(card.relationships, await collectFixturePages(async pageToken => {
    const {body} = await fixtureRpc(dispatch, PartyRelationshipService.method.listPartyRelationships, viewer, {
      partyId, page: {pageSize: 1, pageToken},
    });
    return {items: body.relationships, nextPageToken: body.pageInfo?.nextPageToken};
  }));
  const deals = await collectFixturePages(async pageToken => {
    const {body} = await fixtureRpc(dispatch, DealService.method.listDeals, viewer, {
      page: {pageSize: 1, pageToken},
    });
    return {items: body.deals, nextPageToken: body.pageInfo?.nextPageToken};
  });
  assert.deepEqual(card.deals, deals.filter(deal => deal.accountId === accountId));
  assert.deepEqual(card.tasks, await collectFixturePages(async pageToken => {
    const {body} = await fixtureRpc(dispatch, TaskService.method.listTasks, viewer, {
      accountId, page: {pageSize: 1, pageToken},
    });
    return {items: body.tasks, nextPageToken: body.pageInfo?.nextPageToken};
  }));
  assert.ok(card.contactPoints.some(item => item.contactPointId === contactId));
  assert.ok(card.relationships.some(item => item.relationshipId === relationshipId));
  assert.ok(card.deals.some(item => item.dealId === dealId));
  assert.ok(card.tasks.some(item => item.taskId === taskId));
  assert.ok(card.tasks.every(item => item.taskId !== otherTaskId));
  assert.equal(await auditCount(), auditBefore);
  const narrow=(await fixtureRpc(dispatch,method,viewer,{accountId})).body;
  assert.equal(narrow.timeline,undefined);
  assert.equal(narrow.pageInfo,undefined);
  const readTimeline=async(actor:string)=>collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,method,actor,{
      accountId,page:{pageSize:1,pageToken}
    });
    assert.ok(body.timeline);
    assert.ok(body.timeline.events.length<=1);
    return {items:body.timeline.events,nextPageToken:body.pageInfo?.nextPageToken};
  });
  const timeline=await readTimeline(viewer);
  const expected=await sql("SELECT deal_id,deal_version,action,CAST(occurred_at_unix_nanos AS TEXT) AS occurred FROM crm_sales_deal_events e WHERE e.tenant=? AND EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=e.tenant AND d.id=e.deal_id AND d.account_id=?)","tenant-a",accountId);
  assert.ok(expected.length>0);
  assert.equal(timeline.filter(event=>event.source===AccountTimelineSource.DEAL).length,expected.length);
  for(const row of expected){
    const event=timeline.find(event=>event.source===AccountTimelineSource.DEAL&&event.resourceId===row.deal_id&&event.resourceVersion===BigInt(String(row.deal_version)));
    assert.ok(event?.occurredAt);
    assert.equal(event.actionCode,row.action);
    assert.equal(event.occurredAt.seconds*1000000000n+BigInt(event.occurredAt.nanos),BigInt(string(row.occurred)));
  }
  for(const actor of [admin,viewer]){
    const events=actor===viewer?timeline:await readTimeline(actor);
    const interactions=await collectFixturePages(async pageToken=>{
      const {body}=await fixtureRpc(dispatch,InteractionService.method.listInteractions,actor,{
        accountId,dealId:"",page:{pageSize:25,pageToken}
      });
      return {items:body.interactions,nextPageToken:body.pageInfo?.nextPageToken};
    },25);
    assert.deepEqual(events.filter(event=>event.source===AccountTimelineSource.INTERACTION).map(event=>event.resourceId).sort(),
      interactions.map(item=>item.interactionId).sort());
  }
  for(let i=1;i<timeline.length;i++){
    const before=timeline[i-1]?.occurredAt,after=timeline[i]?.occurredAt;
    assert.ok(before&&after);
    assert.ok(before.seconds*1000000000n+BigInt(before.nanos)>=after.seconds*1000000000n+BigInt(after.nanos));
  }
  assert.equal(new Set(timeline.map(event=>event.source+":"+event.resourceId+":"+event.resourceVersion)).size,timeline.length);
  const input={accountId,page:{pageSize:25,pageToken:""}};
  await sendFixtureRpc(dispatch,method,tenantB,input,404);
  await sendFixtureRpc(dispatch,method,viewer,{accountId,page:{pageSize:1,pageToken:"bad"}},400);
  assert.equal(await auditCount(),auditBefore);
  console.log(JSON.stringify({event:"crm.native-w8-customer-timeline",result:"PASS",original_deal_events:true,interaction_visibility:true,chronological:true,keyset:true,tenant_isolation:true,read_only:true}));

  const [linked] = await sql(
    "SELECT task_id FROM crm_sales_link_delivery_records WHERE tenant=? AND deal_id=? " +
    "AND task_id IS NOT NULL ORDER BY task_id LIMIT 1", "tenant-a", dealId,
  );
  const linkedTaskId = string(linked?.task_id);
  const {body: {task: linkedTask}} = await fixtureRpc(dispatch, TaskService.method.getTask, viewer, {taskId: linkedTaskId});
  assert.ok(linkedTask);
  assert.equal(linkedTask.accountId, accountId);
  assert.ok(card.tasks.some(task => task.taskId === linkedTaskId));
  await sendFixtureRpc(dispatch, TaskService.method.getTask, tenantB, {taskId: linkedTaskId}, 404);
  const {body: {task: completed}} = await fixtureRpc(dispatch, TaskService.method.completeTask, admin, {
    taskId: linkedTaskId,
    precondition: {idempotencyKey: "overview-linked-task-complete", expectedVersion: linkedTask.version},
  });
  assert.equal(completed?.accountId, accountId);
  assert.equal(completed?.status, TaskStatus.COMPLETED);

  const boundaryFixtureStarted = performance.now();
  const boundarySeedId = "overview-boundary-000";
  const boundaryContactCount = 101;
  const fixtureRows = boundaryContactCount - card.contactPoints.length;
  assert.equal((await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin, {
    contactPointId: boundarySeedId, partyId, kind: ContactPointKind.EMAIL,
    value: "overview-0@example.org",
    precondition: {idempotencyKey: "overview-contact-000"},
  })).status, 200);
  const paddingCount = fixtureRows - 1;
  if (paddingCount > 0) {
    // Keep one owner-created canonical row, then clone its persisted domain
    // state in this isolated D1 fixture. INSERT still runs the normal receipt
    // and audit trigger; every synthetic row gets distinct identity/provenance.
    await sql(
      "WITH RECURSIVE pad(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM pad WHERE n<CAST(? AS INTEGER)) " +
      "INSERT INTO crm_contact_point_records(tenant,id,party_id,state,version,idem_key,idem_digest,request_id,actor) " +
      "SELECT source.tenant,'overview-boundary-'||printf('%03d',pad.n),source.party_id," +
      "json_set(source.state,'$.contact_point_id','overview-boundary-'||printf('%03d',pad.n)," +
      "'$.normalized_value','overview-'||pad.n||'@example.org','$.display_value','overview-'||pad.n||'@example.org')," +
      "source.version,'overview-contact-'||printf('%03d',pad.n),'fixture-only'," +
      "printf('00000000-0000-4000-9001-%012d',pad.n),source.actor " +
      "FROM pad CROSS JOIN crm_contact_point_records AS source " +
      "WHERE source.tenant='tenant-a' AND source.id=? AND source.party_id=?",
      String(paddingCount), boundarySeedId, partyId,
    );
  }
  const [boundaryProof] = await sql(
    "SELECT COUNT(*) AS total," +
    "COUNT(CASE WHEN id LIKE 'overview-boundary-%' THEN 1 END) AS fixture_rows," +
    "COUNT(DISTINCT CASE WHEN id LIKE 'overview-boundary-%' THEN idem_key END) AS distinct_receipt_keys," +
    "COUNT(DISTINCT CASE WHEN id LIKE 'overview-boundary-%' THEN request_id END) AS distinct_requests " +
    "FROM crm_contact_point_records " +
    "WHERE tenant='tenant-a' AND party_id=?",
    partyId,
  );
  assert.deepEqual(boundaryProof, {total: boundaryContactCount, fixture_rows: fixtureRows,
    distinct_receipt_keys: fixtureRows, distinct_requests: fixtureRows},
    "Customer360 truncation fixture must contain exactly 101 contacts with distinct fixture keys and request IDs");
  const boundaryFixtureElapsedMs = Math.round(performance.now() - boundaryFixtureStarted);
  const boundedAudit = await auditCount();
  const {body: {overview: bounded}} = await fixtureRpc(dispatch, method, viewer, {accountId});
  assert.ok(bounded && bounded.truncated);
  assert.equal(bounded.contactPoints.length, 100);
  assert.equal(bounded.truncated.contactPoints, true);
  assert.equal(bounded.truncated.tasks, false);
  assert.equal(await auditCount(), boundedAudit);
  console.log(JSON.stringify({event: "crm.native-account-overview-v2", result: "PASS",
    owner: "crm.customer360", account_rooted: true, original_owners: true,
    tenant_ab: true, read_only: true, bounded: true, boundary_contacts: boundaryContactCount,
    typed_owner_creates: 1, cloned_fixture_rows: paddingCount, boundary_fixture_elapsed_ms: boundaryFixtureElapsedMs}));
  return {linkedTaskId};
}

export async function verifyOverviewReadParity(
  {dispatch,admin,viewer,tenantB,accountId}: Pick<OverviewFixture, "dispatch" | "admin" | "viewer" | "tenantB" | "accountId">,
) {
  const method = Customer360Service.method.getAccountOverview;
  const {body: fromAdmin} = await fixtureRpc(dispatch, method, admin, {accountId});
  const {body: fromViewer} = await fixtureRpc(dispatch, method, viewer, {accountId});
  assert.ok(fromAdmin.overview && fromViewer.overview);
  assert.deepEqual(fromViewer.overview, fromAdmin.overview, "All Customer360 business fields are visible to viewer");
  await sendFixtureRpc(dispatch, method, tenantB, {accountId}, 404);
  return fromViewer.overview;
}

type BusinessFixture=Pick<OverviewFixture,"dispatch"|"sql"|"admin"|"viewer"|"tenantB"> & {
  commercialAccountId:string;successAccountId:string;documentAccountId:string;emptyAccountId:string;base:string;
};

// A contract's effective-state projection has an explicit per-read as_of.
// Compare all other fields exactly, not two wall-clock timestamps.
function comparableBusiness(business:AccountBusinessOverview){
  return {...business,contracts:business.contracts.map(value=>({...value,asOf:undefined}))};
}
export async function verifyAccountBusinessOverview(f:BusinessFixture){
  const {dispatch,sql,admin,viewer,tenantB,commercialAccountId,successAccountId,documentAccountId,emptyAccountId,base}=f;
  const [account]=await sql("SELECT primary_party FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",commercialAccountId);
  const partyId=string(account?.primary_party);
  // An unrelated active queue may have an unavailable team or routing policy.
  // Create a dedicated team/queue through the real owners for this fixture.
  const identity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  assert.ok(identity);
  const teamId=randomUUID(),queueId=randomUUID();
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{
    teamId,name:"Customer360 fixture "+teamId,description:"Isolated overview boundary",
    roster:{memberEmails:[identity]},precondition:{idempotencyKey:randomUUID()},
  });
  const {body:{queue}}=await fixtureRpc(dispatch,CaseService.method.createQueue,admin,{
    queueId,teamId,name:"Customer360 fixture "+queueId,precondition:{idempotencyKey:randomUUID()},
  });
  assert.equal(queue?.queueId,queueId);
  // Add real owner-created cases to force an account-scoped first-page boundary.
  // Existing commercial fixtures are retained and other owners are not copied.
  for(let i=0;i<11;i++){
    const caseId="overview-business-"+randomUUID();
    await fixtureRpc(dispatch,CaseService.method.createCase,admin,{
      caseId,partyId,accountId:commercialAccountId,queueId,
      subject:"Customer360 boundary "+i,description:"Isolated native fixture",
      priority:CasePriority.NORMAL,precondition:{idempotencyKey:"overview-"+caseId},
    });
  }
  const auditCount=async()=>stringCount((await sql("SELECT COUNT(*) AS n FROM crm_audit"))[0]?.n);
  const auditBefore=await auditCount();
  const method=Customer360Service.method.getAccountOverview;
  const timelineStarted=performance.now();
  const timeline=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,method,viewer,{
      accountId:commercialAccountId,page:{pageSize:5,pageToken}
    });
    assert.ok(body.timeline&&body.pageInfo);
    assert.ok(body.timeline.events.length<=5);
    return {items:body.timeline.events,nextPageToken:body.pageInfo.nextPageToken};
  },5);
  const timelineElapsedMs=Math.round(performance.now()-timelineStarted);
  const expectedCaseEvents=await sql(
    "SELECT e.case_id,e.version,e.kind,CAST(e.occurred_at AS TEXT) AS occurred FROM crm_support_case_events e JOIN crm_support_cases c ON c.tenant=e.tenant AND c.id=e.case_id WHERE c.tenant=? AND c.account_id=?",
    "tenant-a",commercialAccountId
  );
  assert.ok(expectedCaseEvents.length>=11);
  const caseEvents=timeline.filter(event=>event.source===AccountTimelineSource.CASE);
  assert.equal(caseEvents.length,expectedCaseEvents.length);
  for(const row of expectedCaseEvents){
    const event=caseEvents.find(value=>value.resourceId===row.case_id&&value.resourceVersion===BigInt(String(row.version)));
    assert.ok(event?.occurredAt);
    assert.equal(event.actionCode,row.kind);
    assert.equal(event.occurredAt.seconds,BigInt(string(row.occurred)));
    assert.equal(event.occurredAt.nanos,0);
  }
  assert.equal(new Set(timeline.map(event=>event.source+":"+event.resourceId+":"+event.resourceVersion)).size,timeline.length);
  const seen=new Set<string>();
  for(const accountId of new Set([commercialAccountId,successAccountId,documentAccountId,emptyAccountId])){
    const input={accountId,includeBusiness:true};
    const {body:{overview}}=await fixtureRpc(dispatch,method,viewer,input);
    const {body:{overview:adminOverview}}=await fixtureRpc(dispatch,method,admin,input);
    assert.ok(overview?.business?.truncated&&adminOverview?.business);
    const b=overview.business;
    assert.equal(b.perCollectionLimit,10);
    assert.deepEqual(comparableBusiness(b),comparableBusiness(adminOverview.business),"Viewer and Admin business facts must agree");
    assert.equal((await fixtureRpc(dispatch,method,viewer,{accountId})).body.overview?.business,undefined);
    const scope={accountId,page:{pageSize:10,pageToken:""}};
    const {body:orders}=await fixtureRpc(dispatch,OrderService.method.listOrders,viewer,scope);
    const {body:contracts}=await fixtureRpc(dispatch,ContractService.method.listContracts,viewer,scope);
    const {body:subscriptions}=await fixtureRpc(dispatch,SubscriptionService.method.listSubscriptions,viewer,scope);
    const {body:documents}=await fixtureRpc(dispatch,DocumentService.method.listDocuments,viewer,scope);
    const {body:cases}=await fixtureRpc(dispatch,CaseService.method.listCases,viewer,scope);
    const {body:plans}=await fixtureRpc(dispatch,CustomerSuccessService.method.listSuccessPlans,viewer,scope);
    assert.deepEqual(b.orders,orders.orders);
    assert.deepEqual(b.contracts.map(v=>({...v,asOf:undefined})),contracts.contracts.map(v=>({...v,asOf:undefined})));
    assert.deepEqual(b.subscriptions,subscriptions.subscriptions);
    assert.deepEqual(b.documents,documents.documents);
    assert.deepEqual(b.cases,cases.cases);
    assert.deepEqual(b.successPlans,plans.plans);
    assert.deepEqual(
      [b.truncated?.orders,b.truncated?.contracts,b.truncated?.subscriptions,b.truncated?.documents,b.truncated?.cases,b.truncated?.successPlans],
      [orders,contracts,subscriptions,documents,cases,plans].map(v=>!!v.pageInfo?.nextPageToken),
    );
    for(const [name,rows] of Object.entries({
      orders:b.orders,contracts:b.contracts,subscriptions:b.subscriptions,documents:b.documents,cases:b.cases,successPlans:b.successPlans,
    }))if(rows.length)seen.add(name);
    assert.ok(b.orders.every(v=>v.accountId===accountId));
    assert.ok(b.contracts.every(v=>v.source?.accountId===accountId));
    assert.ok(b.subscriptions.every(v=>v.source?.accountId===accountId));
    assert.ok(b.documents.every(v=>v.source?.accountId===accountId));
    assert.ok(b.cases.every(v=>v.accountId===accountId));
    assert.ok(b.successPlans.every(v=>v.accountId===accountId));
    if(accountId===commercialAccountId){
      assert.equal(b.cases.length,10);
      assert.equal(b.truncated?.cases,true);
    }
    await sendFixtureRpc(dispatch,method,tenantB,input,404);
  }
  assert.equal(seen.size,6,"Every commercial/service owner must contribute a populated fixture");
  for(const accountId of new Set([commercialAccountId,successAccountId,emptyAccountId])){
    const orders=await collectFixturePages(async pageToken=>{
      const {body}=await fixtureRpc(dispatch,OrderService.method.listOrders,viewer,{accountId,page:{pageSize:1,pageToken}});
      return {items:body.orders,nextPageToken:body.pageInfo?.nextPageToken};
    });
    const contracts=await collectFixturePages(async pageToken=>{
      const {body}=await fixtureRpc(dispatch,ContractService.method.listContracts,viewer,{accountId,page:{pageSize:1,pageToken}});
      return {items:body.contracts,nextPageToken:body.pageInfo?.nextPageToken};
    });
    assert.deepEqual(orders.map(v=>v.orderId),(await sql("SELECT order_id FROM crm_order_records WHERE tenant=? AND account_id=? ORDER BY order_id","tenant-a",accountId)).map(v=>v.order_id));
    assert.deepEqual(contracts.map(v=>v.contractId),(await sql("SELECT DISTINCT contract_id FROM crm_contract_events WHERE tenant=? AND account_id=? ORDER BY contract_id","tenant-a",accountId)).map(v=>v.contract_id));
  }
  assert.deepEqual((await fixtureRpc(dispatch,OrderService.method.listOrders,tenantB,{accountId:commercialAccountId})).body.orders,[]);
  assert.deepEqual((await fixtureRpc(dispatch,ContractService.method.listContracts,tenantB,{accountId:commercialAccountId})).body.contracts,[]);
  await sendFixtureRpc(dispatch,OrderService.method.listOrders,viewer,{accountId:"bad/id"},400);
  await sendFixtureRpc(dispatch,ContractService.method.listContracts,viewer,{accountId:"bad/id"},400);

  // Populated real browser route, direct record, reload, Back, and owner-scope.
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},timezoneId:"UTC",viewport:{width:390,height:844}});
    try{
      const page=await context.newPage();
      const accountHash="#accounts/"+encodeURIComponent(commercialAccountId);
      await page.goto(base+"/"+accountHash);
      const timelineRegion=page.getByRole("region",{name:"Междоменная история клиента",exact:true});
      await timelineRegion.getByRole("link",{name:/^Обращение /}).first().waitFor();
      await page.reload();
      await timelineRegion.getByRole("link",{name:/^Обращение /}).first().waitFor();
      const orders=page.getByRole("region",{name:"Заказы клиента",exact:true});
      const contracts=page.getByRole("region",{name:"Договоры клиента",exact:true});
      await orders.getByRole("link",{name:"Все заказы клиента",exact:true}).waitFor();
      await contracts.getByRole("link",{name:"Все договоры клиента",exact:true}).waitFor();
      await page.getByRole("region",{name:"Обслуживание клиента",exact:true}).getByText("Показаны первые 10 записей.",{exact:true}).waitFor();
      // A long service principal on an existing Deal/Task must not widen the
      // Account page. Use a DOM-only layout fixture; do not mutate owner data.
      const owner=page.locator("main li span").filter({hasText:"Ответственный:"}).first();
      await owner.waitFor();
      const layout=await owner.evaluate(element=>{
        const original=element.textContent;
        try{
          element.textContent=" · Ответственный: service:"+"a".repeat(80)+".access";
          return {width:document.documentElement.scrollWidth,viewport:window.innerWidth};
        }finally{element.textContent=original;}
      });
      assert.equal(layout.viewport,390);
      assert.ok(layout.width<=layout.viewport,"Long owner identity must wrap inside Customer360: "+JSON.stringify(layout));
      const orderLink=orders.locator("li a").first();
      const orderUrl=await orderLink.getAttribute("href");
      assert.ok(orderUrl);
      const orderId=new URLSearchParams(orderUrl.split("?")[1]).get("orderId");
      assert.ok(orderId);
      await orderLink.click();
      await page.getByRole("heading",{name:"Заказ "+orderId,exact:true}).waitFor();
      await page.reload();
      await page.getByRole("heading",{name:"Заказ "+orderId,exact:true}).waitFor();
      assert.equal(new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("accountId"),commercialAccountId);
      await page.goBack();
      await contracts.getByRole("link",{name:"Все договоры клиента",exact:true}).waitFor();
      const contractLink=contracts.locator("li a").first();
      const contractUrl=await contractLink.getAttribute("href");
      assert.ok(contractUrl);
      const contractId=new URLSearchParams(contractUrl.split("?")[1]).get("contractId");
      assert.ok(contractId);
      await contractLink.click();
      await page.getByRole("heading",{name:"Договор "+contractId,exact:true}).waitFor();
      await page.reload();
      await page.getByRole("heading",{name:"Договор "+contractId,exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Создать договор",exact:true}).count(),0);
      await page.goBack();
      await page.getByRole("region",{name:"Подписки и права на услуги",exact:true}).waitFor();
    }finally{await context.close();}
  }finally{await browser.close();}
  assert.equal(await auditCount(),auditBefore);
  console.log(JSON.stringify({event:"crm.native-account-business-overview",result:"PASS",owner_sections:seen.size,
    account_scope:true,tenant_isolation:true,viewer_parity:true,limit:10,case_truncation:true,
    order_contract_keyset:true,timeline_case_events:caseEvents.length,timeline_elapsed_ms:timelineElapsedMs,timeline_browser_reload:true,mobile_browser_drilldown_reload_back:true,mobile_long_owner_wrap:true,read_only:true}));
}
function stringCount(value:unknown):number{
  assert.equal(typeof value,"number");return value as number;
}
