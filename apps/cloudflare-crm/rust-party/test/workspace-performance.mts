import assert from "node:assert/strict";
import {chromium,type Locator,type Page} from "playwright";
import {expect} from "playwright/test";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {TaskService,TaskStatus} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {Customer360Service} from "../../../../packages/client/gen/crm/customer_360/v2/customer_360_pb.js";
import {fixtureRpc,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

// Independent expected public URL contract, as in typed-browser.mts.
// Do not load the Vite frontend dependency graph into native Node ESM.
const accountHref=(id:string)=>"#accounts/"+encodeURIComponent(id);
const dealHref=(id:string)=>"#sales/"+encodeURIComponent(id);
const taskHref=(taskId:string,accountId:string)=>"#tasks?"+new URLSearchParams({accountId,taskId});
const route=(path:string,params:Record<string,string>)=>"#"+path+"?"+new URLSearchParams(params);

// Predeclared in W10C #573 before this test ran. These are native CI regression
// bounds, not production network SLOs. Every sample must satisfy its budget.
const BUDGET={rpcPageMs:1500,firstShellMs:10000,renderMs:5000,samples:3,pageSize:25} as const;
type Fixture={dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  base:string;sourceSha:string;viewer:string;accountId:string};
type Timing={scenario:string;sample:number;elapsed_ms:number;budget_ms:number};
const elapsed=(started:number)=>Math.round(performance.now()-started);
async function links(locator:Locator,expected:string[]){
  await expect.poll(()=>locator.evaluateAll(elements=>elements.map(element=>element.getAttribute("href"))),
    {timeout:BUDGET.renderMs,message:"Exact bounded native DOM links"}).toEqual(expected);
}
export async function verifyWorkspacePerformance({dispatch,sql,base,sourceSha,viewer,accountId}:Fixture){
 const sales=DealService.method,task=TaskService.method;
 const pipelineId="pipeline.other",stageId="lead";
 const expectedRows=await sql("SELECT id FROM crm_sales_deal_records WHERE tenant=? "+
   "AND json_extract(state,'$.stage.pipeline_id')=? AND json_extract(state,'$.stage.stage_id')=? ORDER BY id",
   "tenant-a",pipelineId,stageId);
 const expectedIds=expectedRows.map(row=>String(row.id));
 assert.equal(expectedIds.length,1032);
 const audit=()=>sql("SELECT count(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
 const before=await audit();
 const pageTimes:number[]=[],seen=new Set<string>(),actual:string[]=[];
 let pageToken="";
 do{
   const started=performance.now();
   const response=await fixtureRpc(dispatch,sales.listStageDeals,viewer,{
     pipelineId,stageId,page:{pageSize:BUDGET.pageSize,pageToken}});
   const ms=elapsed(started);
   pageTimes.push(ms);
   assert.equal(response.status,200);
   assert.equal(response.body.totalCount,BigInt(expectedIds.length));
   if(ms>BUDGET.rpcPageMs)console.log(JSON.stringify({event:"crm.workspace.performance.rpc-page-budget-failure",source_sha:sourceSha,
     page_ordinal:pageTimes.length,page_size:BUDGET.pageSize,elapsed_ms:ms,budget_ms:BUDGET.rpcPageMs,
     prior_sample_count:pageTimes.length-1,prior_max_ms:pageTimes.length>1?Math.max(...pageTimes.slice(0,-1)):null}));
   assert.ok(ms<=BUDGET.rpcPageMs,"Kanban page exceeded declared RPC budget: "+ms+" ms");
   assert.ok(response.body.deals.length>0&&response.body.deals.length<=BUDGET.pageSize);
   actual.push(...response.body.deals.map(deal=>deal.dealId));
   pageToken=response.body.pageInfo?.nextPageToken??"";
   if(pageToken){assert.ok(!seen.has(pageToken),"Repeated Kanban cursor");seen.add(pageToken);}
   assert.ok(actual.length<=expectedIds.length,"Unexpected page growth");
 }while(pageToken);
 assert.deepEqual(actual,expectedIds,"Every original Deal appears exactly once, in original keyset order");
 assert.equal(new Set(actual).size,expectedIds.length);
 const pipeline=(await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId})).body.pipeline;
 const stage=pipeline?.stages.find(value=>value.stageId===stageId);
 assert.ok(stage);
 const filter="r7-scale-";
 const list=(await fixtureRpc(dispatch,sales.listDeals,viewer,{search:filter,page:{pageSize:25}})).body;
 const search=(await fixtureRpc(dispatch,sales.listDeals,viewer,{search:filter,page:{pageSize:15}})).body;
 assert.equal(list.deals.length,25);assert.equal(search.deals.length,15);
 assert.ok(list.pageInfo?.nextPageToken&&search.pageInfo?.nextPageToken);
 const deal=list.deals[0];assert.ok(deal);
 const timeline=(await fixtureRpc(dispatch,Customer360Service.method.getAccountOverview,viewer,{accountId,page:{pageSize:25}})).body;
 assert.equal(timeline.timeline?.events.length,25);
 assert.ok(timeline.pageInfo?.nextPageToken,"Loaded timeline must have a next page");
 const nextTask=(await fixtureRpc(dispatch,task.listTasks,viewer,{
   status:TaskStatus.OPEN,sortByDue:true,dueFrom:{seconds:0n,nanos:0},page:{pageSize:1}})).body.tasks[0];
 assert.ok(nextTask?.dueAt,"The existing native task fixture has a due date");
 const day=new Date(Number(nextTask.dueAt.seconds)*1000).toISOString().slice(0,10);
 const midnight=BigInt(Date.parse(day+"T00:00:00Z")/1000);
 const tasks=(await fixtureRpc(dispatch,task.listTasks,viewer,{
   status:TaskStatus.OPEN,sortByDue:true,dueFrom:{seconds:midnight,nanos:0},
   dueBefore:{seconds:midnight+86400n,nanos:0},page:{pageSize:12}})).body.tasks;
 assert.ok(tasks.length>0);
 const timings:Timing[]=[];
 const browser=await chromium.launch({headless:true});
 try{
   const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},
     timezoneId:"UTC",locale:"en-US",viewport:{width:1280,height:900}});
   const page=await context.newPage();
   const errors:string[]=[];
   page.on("pageerror",error=>errors.push(error.message));
   const shellStarted=performance.now();
   await page.goto(base+"/#search",{timeout:BUDGET.firstShellMs});
   await page.getByText("Введите название, имя или ID для поиска.",{exact:true}).waitFor({timeout:BUDGET.firstShellMs});
   const shellMs=elapsed(shellStarted);
   assert.ok(shellMs<=BUDGET.firstShellMs,"Native first shell exceeded declared budget: "+shellMs+" ms");
   const navigate=(hash:string)=>page.evaluate(value=>{location.hash=value;},hash);
   const visit=async(scenario:string,sample:number,hash:string,ready:(p:Page)=>Promise<void>)=>{
     const started=performance.now();
     await navigate(hash);await ready(page);
     const ms=elapsed(started);
     timings.push({scenario,sample,elapsed_ms:ms,budget_ms:BUDGET.renderMs});
     console.log(JSON.stringify({event:"crm.workspace.performance.sample",source_sha:sourceSha,...timings[timings.length-1]}));
     assert.ok(ms<=BUDGET.renderMs,scenario+" exceeded declared UI budget: "+ms+" ms");
   };
   for(let sample=1;sample<=BUDGET.samples;sample++){
     await visit("long-deal-list",sample,route("sales",{search:filter}),async p=>{
       const region=p.getByRole("region",{name:"Результаты поиска сделок",exact:true});
       await links(region.getByRole("link",{name:"Полная страница",exact:true}),list.deals.map(value=>dealHref(value.dealId)));
     });
     await visit("loaded-kanban",sample,route("sales",{pipelineId}),async p=>{
       const column=p.getByRole("region",{name:"Kanban — этапы и сделки",exact:true})
         .getByRole("region",{name:"Этап "+stage.name,exact:true});
       await links(column.getByRole("link",{name:"Полная страница",exact:true}),expectedIds.slice(0,BUDGET.pageSize).map(id=>dealHref(id)));
       await expect(column.getByRole("heading",{name:stage.name+" · "+expectedIds.length,exact:true})).toBeVisible({timeout:BUDGET.renderMs});
     });
     await visit("deal-record",sample,dealHref(deal.dealId),async p=>{
       const record=p.getByRole("region",{name:"Подробности сделки "+deal.dealId,exact:true});
       await expect(record.getByRole("heading",{name:deal.name,exact:true})).toBeVisible({timeout:BUDGET.renderMs});
       await expect(record.getByText(/^Сумма:/)).toBeVisible({timeout:BUDGET.renderMs});
     });
     await visit("account-record-and-timeline",sample,accountHref(accountId),async p=>{
       await expect(p.getByText("ID: "+accountId+" · версия",{exact:false}).first()).toBeVisible({timeout:BUDGET.renderMs});
       const history=p.getByRole("region",{name:"Междоменная история клиента",exact:true});
       await expect(history.getByRole("listitem")).toHaveCount(25,{timeout:BUDGET.renderMs});
       await expect(history.getByRole("button",{name:"Более ранние события",exact:true})).toBeVisible({timeout:BUDGET.renderMs});
     });
     await visit("global-search",sample,route("search",{query:filter,source:"sales"}),async p=>{
       const region=p.getByRole("region",{name:"Найденные сделки",exact:true});
       await links(region.getByRole("listitem").getByRole("link"),search.deals.map(value=>dealHref(value.dealId)));
     });
     await visit("workday",sample,route("workday",{date:day}),async p=>{
       const bucket=p.getByRole("region",{name:"На выбранную дату",exact:true});
       await links(bucket.locator('a[href^="#tasks?"]'),tasks.map(value=>taskHref(value.taskId,value.accountId)));
     });
   }
   await navigate(route("sales",{pipelineId}));
   const column=page.getByRole("region",{name:"Kanban — этапы и сделки",exact:true})
     .getByRole("region",{name:"Этап "+stage.name,exact:true});
   const grouping=page.getByLabel("Группировка карточек",{exact:true});
   const firstPage=(await fixtureRpc(dispatch,sales.listStageDeals,viewer,{
     pipelineId,stageId,page:{pageSize:BUDGET.pageSize}})).body;
   const secondPage=(await fixtureRpc(dispatch,sales.listStageDeals,viewer,{
     pipelineId,stageId,page:{pageSize:BUDGET.pageSize,pageToken:firstPage.pageInfo?.nextPageToken??""}})).body;
   type BoardDeal=typeof firstPage.deals[number];
   const expectedGroups=(deals:readonly BoardDeal[],key:(deal:BoardDeal)=>string)=>{
     const groups=new Map<string,string[]>();
     for(const deal of deals){
       const value=key(deal),items=groups.get(value)??[];
       items.push(dealHref(deal.dealId));groups.set(value,items);
     }
     return [...groups.values()].map(items=>items.sort().join("\n")).sort();
   };
   const verifyGroups=async(deals:readonly BoardDeal[],kind:"status"|"owner")=>{
     const status=kind==="status";
     const key=(deal:BoardDeal)=>status?String(deal.status):
       deal.owner?.owner.case?deal.owner.owner.case+":"+deal.owner.owner.value:"";
     await expect.poll(async()=>{
       const groups=column.getByRole("group",{name:status?/^Статус: /:/^Ответственный: /});
       return (await groups.evaluateAll(nodes=>nodes.map(node=>
         [...node.querySelectorAll('a[href]')].filter(a=>a.textContent==="Полная страница")
           .map(a=>a.getAttribute("href")??"").sort().join("\n")))).sort();
     },{timeout:BUDGET.renderMs}).toEqual(expectedGroups(deals,key));
     await expect(column.getByRole("link",{name:"Полная страница",exact:true})).toHaveCount(deals.length);
     await expect(column.getByRole("heading",{name:stage.name+" · "+expectedIds.length,exact:true})).toBeVisible();
   };
   await grouping.selectOption("status");
   await verifyGroups(firstPage.deals,"status");
   await grouping.selectOption("owner");
   await verifyGroups(firstPage.deals,"owner");
   await column.getByRole("button",{name:"Следующие сделки этапа",exact:true}).click();
   await verifyGroups(secondPage.deals,"owner");
   await grouping.selectOption("none");
   await links(column.getByRole("link",{name:"Полная страница",exact:true}),secondPage.deals.map(d=>dealHref(d.dealId)));
   console.log(JSON.stringify({event:"crm.workspace.board-grouping",result:"PASS",source_sha:sourceSha,
     status:true,owner:true,next_page:true,exclusive_partition:true,server_total_unchanged:true}));
   const preferences=page.getByRole("group",{name:"Поля карточек Kanban",exact:true});
   const ownerField=preferences.getByRole("checkbox",{name:"Показывать ответственного",exact:true});
   const dateField=preferences.getByRole("checkbox",{name:"Показывать ожидаемое закрытие",exact:true});
   await expect(ownerField).toBeEnabled();
   await expect(ownerField).toBeChecked();
   await expect(dateField).not.toBeChecked();
   await ownerField.uncheck();
   await dateField.check();
   await expect(column.getByText(/^Ответственный: /)).toHaveCount(0);
   await expect(column.getByText(/^Ожидаемое закрытие: /)).toHaveCount(secondPage.deals.length);
   await page.reload();
   await expect(ownerField).toBeEnabled();
   await expect(ownerField).not.toBeChecked();
   await expect(dateField).toBeChecked();
   await links(column.getByRole("link",{name:"Полная страница",exact:true}),firstPage.deals.map(d=>dealHref(d.dealId)));
   await expect(column.getByText(/^Ответственный: /)).toHaveCount(0);
   await expect(column.getByText(/^Ожидаемое закрытие: /)).toHaveCount(firstPage.deals.length);
   await expect(column.getByRole("button",{name:"Изменить этап",exact:true})).toHaveCount(0);
   await preferences.getByRole("button",{name:"Стандартные поля",exact:true}).click();
   await expect(ownerField).toBeChecked();
   await expect(dateField).not.toBeChecked();
   await expect(column.getByText(/^Ответственный: /)).toHaveCount(firstPage.deals.length);
   console.log(JSON.stringify({event:"crm.workspace.board-card-fields",result:"PASS",source_sha:sourceSha,
     viewer:true,device_reload:true,mandatory_links:true,reset:true}));
   assert.deepEqual(errors,[],"No browser render errors during measured visits");
   assert.deepEqual(await audit(),before,"Performance reads must not write business audit");
   console.log(JSON.stringify({event:"crm.workspace.performance",result:"PASS",source_sha:sourceSha,
     scale_deals:expectedIds.length,complete_stage_pages:pageTimes.length,rpc_page_ms:pageTimes,
     max_rpc_page_ms:Math.max(...pageTimes),first_shell_ms:shellMs,budget:BUDGET,
     samples:timings,stable_order:true,bounded_dom:true,signed_viewer:true,read_only:true,
     native_workerd:true,production_latency_claim:false}));
 }finally{await browser.close();}
}
