import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {WarrantyStartKind,WarrantyDurationUnit} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {CatalogService,CatalogItemKind,CatalogLifecycle} from "../../../../packages/client/gen/crm/catalog/v2/catalog_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {exportCatalogItemProfile,parseCatalogItemProfile,catalogItemImportRequest,exportPriceBookProfile,parsePriceBookProfile,priceBookImportRequests} from "../../../../packages/client/src/cloudflare.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
type Fixture={dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;admin:string;viewer:string;tenantB:string;accountId:string;base:string;sourceSha:string};
const ts=(seconds:bigint)=>({seconds,nanos:0}),key=(s:string)=>"catalog-"+s+"-"+randomUUID();
async function verifyCatalogBrowser(input:{
 base:string;admin:string;viewer:string;sourceSha:string;sku:string;bookName:string;bookVersionId:string;itemId:string;accountId:string;
}) {
 const browser=await chromium.launch({headless:true});
 try {
  const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":input.admin},timezoneId:"UTC"});
  try {
   const page=await context.newPage();
   const itemList=page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems")&&response.request().method()==="POST");
   const bookList=page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListPriceBooks")&&response.request().method()==="POST");
   await page.goto(input.base+"/#catalog");
   await page.getByRole("heading",{name:"Каталог и цены",exact:true}).waitFor({timeout:30000});
   await Promise.all([itemList,bookList]);
   await page.getByRole("button",{name:"Создать и опубликовать",exact:true}).waitFor({state:"visible",timeout:30000});
   await page.getByRole("button",{name:"Создать прайс-лист",exact:true}).waitFor({state:"visible",timeout:30000});
   assert.equal(await page.getByRole("button",{name:"Создать и опубликовать",exact:true}).count(),1,
    "Admin receives Rust's catalog write capability");
   assert.equal(await page.getByRole("button",{name:"Создать прайс-лист",exact:true}).count(),1,
    "Admin receives Rust's Price Book write capability");
   assert.equal(await page.getByRole("heading",{name:"Добавить цену",exact:true}).count(),1);
   await page.getByLabel("Поиск по каталогу",{exact:true}).fill(input.sku);
   const itemCard=page.getByRole("button",{name:new RegExp(input.sku)});
   await itemCard.waitFor({timeout:30000});
   const catalogSection=page.locator("main > section").filter({has:page.getByRole("heading",{name:"Товары и услуги",exact:true})});
   await catalogSection.locator("select").nth(0).selectOption("1");
   await catalogSection.locator("select").nth(1).selectOption("1");
   await itemCard.waitFor({timeout:30000});
   await page.getByLabel("Поиск прайс-листов",{exact:true}).fill(input.bookName);
   await page.getByRole("button",{name:new RegExp(input.bookVersionId)}).waitFor({timeout:30000});
   const resolveSection=page.locator("main > section").filter({has:page.getByRole("heading",{name:"Рассчитать цену",exact:true})});
   const resolveItem=resolveSection.locator("select").nth(0);
   const resolveBookVersion=resolveSection.locator("select").nth(1);
   assert.equal(await resolveBookVersion.inputValue(),"",
    "the UI must not silently choose a default Price Book version");
   assert.equal(await page.getByRole("button",{name:"Рассчитать",exact:true}).isDisabled(),true);
   await itemCard.click();
   const exported=page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/GetCatalogItem")&&response.request().method()==="POST");
   await page.getByRole("button",{name:"Экспорт выбранной версии",exact:true}).click();
   const exportResponse=await exported;
   assert.equal(exportResponse.status(),200);
   assert.equal(exportResponse.headers()["x-crm-source-sha"],input.sourceSha);
   const migrationField=page.getByLabel("Профиль переноса каталога",{exact:true});
   await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>("#catalog-item-profile")?.value.includes('"profileVersion"'));
   assert.equal(await migrationField.count(),1,"The accessible field name remains stable after export");
   const migrationItems=parseCatalogItemProfile(await migrationField.inputValue());
   assert.equal(migrationItems.length,1);
   assert.equal(migrationItems[0]?.itemId,input.itemId);
   assert.equal(migrationItems[0]?.sku,input.sku);
   const bookCard=page.getByRole("button",{name:new RegExp(input.bookVersionId)});
   await bookCard.click();
   const bookExport=page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/GetPriceBook")&&response.request().method()==="POST");
   await page.getByRole("button",{name:"Экспорт прайс-листа",exact:true}).click();
   const exportedBook=await bookExport;
   assert.equal(exportedBook.status(),200);
   assert.equal(exportedBook.headers()["x-crm-source-sha"],input.sourceSha);
   const bookField=page.getByLabel("Профиль переноса прайс-листа",{exact:true});
   await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>("#catalog-price-book-profile")?.value.includes('"priceEntries"'));
   assert.equal(await bookField.count(),1,"The accessible price-book field name remains stable after export");
   const exportedPrices=parsePriceBookProfile(await bookField.inputValue());
   assert.equal(exportedPrices.priceBook?.versionId,input.bookVersionId);
   assert.equal(exportedPrices.priceEntries.length,5);
   await page.getByRole("button",{name:"Создать и опубликовать версию",exact:true}).waitFor({state:"visible",timeout:30000});
   await page.getByRole("button",{name:"Создать новую версию",exact:true}).waitFor({state:"visible",timeout:30000});
   await page.getByRole("button",{name:"Опубликовать выбранную версию",exact:true}).waitFor({state:"visible",timeout:30000});
   assert.equal(await page.getByRole("button",{name:"Добавить цену",exact:true}).count(),1);
   const now=new Date(),pad=(value:number)=>String(value).padStart(2,"0");
   const effectiveAtLocal=now.getFullYear()+"-"+pad(now.getMonth()+1)+"-"+pad(now.getDate())+"T"+pad(now.getHours())+":"+pad(now.getMinutes());
   const runResolve=async()=>{
    await resolveItem.selectOption(input.itemId);
    await resolveBookVersion.selectOption(input.bookVersionId);
    await page.getByLabel("Количество",{exact:true}).fill("1.5");
    await page.getByLabel("Валюта",{exact:true}).fill("USD");
    await page.getByLabel("Момент расчёта",{exact:true}).fill(effectiveAtLocal);
    await page.getByLabel("Account ID (необязательно)",{exact:true}).last().fill(input.accountId);
    await page.getByLabel("Segment ID (необязательно)",{exact:true}).last().fill("enterprise");
    await page.getByLabel("Channel ID (необязательно)",{exact:true}).last().fill("direct");
    const pending=page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ResolvePrice")&&response.request().method()==="POST");
    await page.getByRole("button",{name:"Рассчитать",exact:true}).click();
    const response=await pending;
    assert.equal(response.status(),200);
    assert.equal(response.headers()["x-crm-source-sha"],input.sourceSha);
    await page.getByText("3750 USD",{exact:false}).waitFor({timeout:30000});
   };
   await runResolve();
   await page.reload();
   await page.getByRole("heading",{name:"Каталог и цены",exact:true}).waitFor({timeout:30000});
   await page.getByLabel("Поиск по каталогу",{exact:true}).fill(input.sku);
   await page.getByRole("button",{name:new RegExp(input.sku)}).waitFor({timeout:30000});
   await page.getByLabel("Поиск прайс-листов",{exact:true}).fill(input.bookName);
   await page.getByRole("button",{name:new RegExp(input.bookVersionId)}).waitFor({timeout:30000});
   assert.equal(await resolveBookVersion.inputValue(),"",
    "reload must not restore an implicit Price Book selection");
   await runResolve();
  } finally { await context.close(); }
  const viewerContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":input.viewer},timezoneId:"UTC"});
  try {
   const viewerPage=await viewerContext.newPage();
   const viewerItemList=viewerPage.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems")&&response.request().method()==="POST");
   const viewerBookList=viewerPage.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListPriceBooks")&&response.request().method()==="POST");
   await viewerPage.goto(input.base+"/#catalog");
   await viewerPage.getByRole("heading",{name:"Каталог и цены",exact:true}).waitFor({timeout:30000});
   await Promise.all([viewerItemList,viewerBookList]);
   await viewerPage.getByLabel("Поиск по каталогу",{exact:true}).fill(input.sku);
   const viewerItemCard=viewerPage.getByRole("button",{name:new RegExp(input.sku)});
   await viewerItemCard.waitFor({timeout:30000});
   await viewerItemCard.click();
   await viewerPage.getByLabel("Поиск прайс-листов",{exact:true}).fill(input.bookName);
   const viewerBookCard=viewerPage.getByRole("button",{name:new RegExp(input.bookVersionId)});
   await viewerBookCard.waitFor({timeout:30000});
   await viewerBookCard.click();
   for(const label of [
    "Создать и опубликовать","Создать и опубликовать версию","Опубликовать черновую версию",
    "Создать прайс-лист","Создать новую версию","Опубликовать выбранную версию","Добавить цену","Экспорт выбранной версии","Импорт черновиков","Экспорт прайс-листа","Импорт прайс-листа в черновик","Экспорт конфигурации","Импорт конфигураций в черновики"
   ]){
    assert.equal(await viewerPage.getByRole("button",{name:label,exact:true}).count(),0,
     "Viewer must not see the catalog write action: "+label);
   }
   assert.equal(await viewerPage.getByRole("heading",{name:"Добавить цену",exact:true}).count(),0,
    "Viewer must not see the Price Entry editor");
   const viewerResolveSection=viewerPage.locator("main > section").filter({has:viewerPage.getByRole("heading",{name:"Рассчитать цену",exact:true})});
   const viewerResolveItem=viewerResolveSection.locator("select").nth(0);
   const viewerResolveBookVersion=viewerResolveSection.locator("select").nth(1);
   await viewerResolveItem.selectOption(input.itemId);
   await viewerResolveBookVersion.selectOption(input.bookVersionId);
   await viewerPage.getByLabel("Количество",{exact:true}).fill("1.5");
   await viewerPage.getByLabel("Валюта",{exact:true}).fill("USD");
   const viewerNow=new Date(),viewerPad=(value:number)=>String(value).padStart(2,"0");
   const viewerEffectiveAtLocal=viewerNow.getFullYear()+"-"+viewerPad(viewerNow.getMonth()+1)+"-"+viewerPad(viewerNow.getDate())+"T"+viewerPad(viewerNow.getHours())+":"+viewerPad(viewerNow.getMinutes());
   await viewerPage.getByLabel("Момент расчёта",{exact:true}).fill(viewerEffectiveAtLocal);
   await viewerPage.getByLabel("Account ID (необязательно)",{exact:true}).last().fill(input.accountId);
   await viewerPage.getByLabel("Segment ID (необязательно)",{exact:true}).last().fill("enterprise");
   await viewerPage.getByLabel("Channel ID (необязательно)",{exact:true}).last().fill("direct");
   const viewerResolve=viewerPage.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ResolvePrice")&&response.request().method()==="POST");
   await viewerPage.getByRole("button",{name:"Рассчитать",exact:true}).click();
   const viewerResponse=await viewerResolve;
   assert.equal(viewerResponse.status(),200,"Viewer retains catalog read and price-resolution access");
   assert.equal(viewerResponse.headers()["x-crm-source-sha"],input.sourceSha);
   await viewerPage.getByText("3750 USD",{exact:false}).waitFor({timeout:30000});
   const reloadItemList=viewerPage.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems")&&response.request().method()==="POST");
   const reloadBookList=viewerPage.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListPriceBooks")&&response.request().method()==="POST");
   await viewerPage.reload();
   await Promise.all([reloadItemList,reloadBookList]);
   await viewerPage.getByRole("button",{name:new RegExp(input.sku)}).waitFor({timeout:30000});
   await viewerPage.getByRole("button",{name:new RegExp(input.bookVersionId)}).waitFor({timeout:30000});
   for(const label of ["Создать и опубликовать","Создать прайс-лист","Добавить цену"]){
    assert.equal(await viewerPage.getByRole("button",{name:label,exact:true}).count(),0,
     "Viewer remains read-only after reload: "+label);
   }
  } finally { await viewerContext.close(); }
 } finally { await browser.close(); }
}

export async function verifyCatalogPricebook({dispatch,sql,admin,viewer,tenantB,accountId,base,sourceSha}:Fixture){
 const rpc=CatalogService.method,accounts=AccountService.method,itemId="item-"+randomUUID(),itemV1="item-v1-"+randomUUID();
 const bookId="book-"+randomUUID(),bookV1="book-v1-"+randomUUID(),otherBook="other-book-"+randomUUID(),otherV1="other-v1-"+randomUUID();
 const emptyBook="empty-book-"+randomUUID(),emptyV1="empty-v1-"+randomUUID();
 const nowSeconds=BigInt(Math.floor(Date.now()/1000)),start=ts(nowSeconds-3600n),year=ts(nowSeconds+365n*86400n),current=ts(nowSeconds),futureAt=ts(nowSeconds+400n*86400n);
 const accountCount=Number((await sql("SELECT COUNT(*) AS n FROM crm_account_records WHERE tenant=?","tenant-a"))[0]?.n??0);
 const activeRows=await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id LIKE 'account-aaa-active-%' LIMIT 1","tenant-a");
 const catalogAccountId=String(activeRows[0]?.id??accountId);
 const foreignRows=await sql("SELECT id FROM crm_account_records WHERE tenant=? LIMIT 1","tenant-b");
 const foreignId=String(foreignRows[0]?.id??("foreign-"+randomUUID()));
 const input={itemId,versionId:itemV1,kind:CatalogItemKind.PRODUCT,sku:"CAT-"+randomUUID().slice(0,8),name:"Widget",description:"fixture",category:"hardware",family:"parts",unit:"each",lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("create")}};
 const warranty={startKind:WarrantyStartKind.DELIVERY,durationUnit:WarrantyDurationUnit.CALENDAR_MONTHS,duration:12,timezone:"UTC",coveredServiceCodes:["repair"],excludedServiceCodes:["accidental-damage"],survivesContractEnd:true};
 const standardInput={...input,itemId:"standard-"+randomUUID(),versionId:"standard-v1-"+randomUUID(),sku:"STD-"+randomUUID().slice(0,8),serviceTerms:{warranty},precondition:{idempotencyKey:key("standard")}};
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,viewer,standardInput)).status,403);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{...standardInput,serviceTerms:{warranty:{...warranty,timezone:"Invalid/Zone"}}})).status,400);
 const standard=(await fixtureRpc(dispatch,rpc.createCatalogItem,admin,standardInput)).body.item;
 assert.equal(standard?.serviceTerms?.warranty?.duration,12);
 assert.equal((await fixtureRpc(dispatch,rpc.createCatalogItem,admin,standardInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{...standardInput,serviceTerms:{warranty:{...warranty,duration:24}}})).status,409);
 await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId:standardInput.itemId,versionId:standardInput.versionId,precondition:{idempotencyKey:key("standard-pub"),expectedVersion:1n}});
 const standardV2="standard-v2-"+randomUUID();
 const update={...standardInput,versionId:standardV2,serviceTerms:{warranty:{...warranty,duration:24}},precondition:{idempotencyKey:key("standard-next"),expectedVersion:1n}};
 const newer=(await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,update)).body.item;
 assert.equal(newer?.serviceTerms?.warranty?.duration,24);
 await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId:standardInput.itemId,versionId:standardV2,precondition:{idempotencyKey:key("standard-next-pub"),expectedVersion:2n}});
 const old=await fixtureRpc(dispatch,rpc.getCatalogItem,viewer,{itemId:standardInput.itemId,versionId:standardInput.versionId});
 assert.equal(old.body.item?.serviceTerms?.warranty?.duration,12);
 assert.equal((await fixtureRpc(dispatch,rpc.getCatalogItem,viewer,{itemId:standardInput.itemId})).body.item?.serviceTerms?.warranty?.duration,24);
 assert.deepEqual((await fixtureRpc(dispatch,rpc.getCatalogItem,admin,{itemId:standardInput.itemId,versionId:standardInput.versionId})).body.item,old.body.item);
 assert.equal((await fixtureRpcError(dispatch,rpc.getCatalogItem,tenantB,{itemId:standardInput.itemId,versionId:standardInput.versionId})).status,404);
 const {serviceTerms: _oldTerms,...legacyUpdate}=update;
 void _oldTerms;
 const standardV3="standard-v3-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,{...legacyUpdate,versionId:standardV3,precondition:{idempotencyKey:key("standard-legacy"),expectedVersion:2n}})).body.item?.serviceTerms?.warranty?.duration,24);
 const created=await fixtureRpc(dispatch,rpc.createCatalogItem,admin,input);assert.equal(created.status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.createCatalogItem,admin,input)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{...input,name:"changed"})).status,409);
 const pubKey=key("pub");assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId,versionId:itemV1,precondition:{idempotencyKey:pubKey,expectedVersion:1n}})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId,versionId:itemV1,precondition:{idempotencyKey:pubKey,expectedVersion:1n}})).body.receipt?.replayed,true);
 const duplicateVersion=await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{...input,itemId:"duplicate-"+randomUUID(),versionId:itemV1,sku:"DUP-"+randomUUID().slice(0,8),precondition:{idempotencyKey:key("duplicate-version")}});
 assert.equal(duplicateVersion.status,409,"catalog item version IDs are tenant-unique for exact version lookup");
 const serviceId="service-"+randomUUID(),serviceV1="service-v1-"+randomUUID();
 const service=await fixtureRpc(dispatch,rpc.createCatalogItem,admin,{itemId:serviceId,versionId:serviceV1,kind:CatalogItemKind.SERVICE,sku:"SVC-"+randomUUID().slice(0,8),name:"Consulting",description:"fixture",category:"professional",family:"delivery",unit:"hour",lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("service")}});
 assert.equal(service.status,200);assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId:serviceId,versionId:serviceV1,precondition:{idempotencyKey:key("service-pub"),expectedVersion:1n}})).status,200);
  const serviceSku=service.body.item?.sku;assert.ok(serviceSku,"service SKU is returned by CreateCatalogItem");
 const bookCreateKey=key("book");
 const bookCreateInput={priceBookId:bookId,versionId:bookV1,name:"Standard",precondition:{idempotencyKey:bookCreateKey}};
 const bookCreated=await fixtureRpc(dispatch,rpc.createPriceBook,admin,bookCreateInput);
 assert.equal(bookCreated.status,200);
 const bookReplay=await fixtureRpc(dispatch,rpc.createPriceBook,admin,bookCreateInput);
 assert.equal(bookReplay.body.receipt?.replayed,true,"server-owned creation time does not change the Price Book idempotency digest");
 const add=(v:{id:string;amount:bigint;currency?:string;min:string;max?:string;from:ReturnType<typeof ts>;to?:ReturnType<typeof ts>;account?:string;segment?:string;channel?:string;book?:string;bookVersion?:string;item?:string;itemVersion?:string;expectedVersion?:bigint;idemKey?:string})=>
  fixtureRpc(dispatch,rpc.addPriceEntry,admin,{priceEntryId:v.id,priceBookId:v.book??bookId,priceBookVersionId:v.bookVersion??bookV1,catalogItemId:v.item??itemId,catalogItemVersionId:v.itemVersion??itemV1,unitAmount:{minorUnits:v.amount,currencyCode:v.currency??"USD"},quantityMin:v.min,...(v.max?{quantityMax:v.max}:{}),effectiveFrom:v.from,...(v.to?{effectiveTo:v.to}:{}),...(v.account?{customerAccountId:v.account}:{}),...(v.segment?{segmentId:v.segment}:{}),...(v.channel?{channelId:v.channel}:{}),precondition:{idempotencyKey:v.idemKey??key("entry"),expectedVersion:v.expectedVersion??1n}});
 const lowInput={id:"low-"+randomUUID(),amount:1000n,min:"1",max:"5",from:start,to:year,idemKey:key("low")};
 const low=await add(lowInput);
 const lowReplay=await add(lowInput);assert.equal(lowReplay.body.receipt?.replayed,true);
 const lowChanged=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:lowInput.id,priceBookId:bookId,priceBookVersionId:bookV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:1100n,currencyCode:"USD"},quantityMin:"1",quantityMax:"5",effectiveFrom:start,effectiveTo:year,precondition:{idempotencyKey:lowInput.idemKey,expectedVersion:1n}});
 assert.equal(lowChanged.status,409);
 const high=await add({id:"high-"+randomUUID(),amount:800n,min:"5",from:start,to:year});
 const enterprise=await add({id:"enterprise-"+randomUUID(),amount:2500n,min:"1",from:start,to:year,account:catalogAccountId,segment:"enterprise",channel:"direct"});
 const future=await add({id:"future-"+randomUUID(),amount:3000n,min:"1",from:year,account:catalogAccountId,segment:"enterprise",channel:"direct"});
 const euro=await add({id:"euro-"+randomUUID(),amount:3000n,currency:"EUR",min:"1",from:start,to:year,account:catalogAccountId,segment:"partner",channel:"reseller"});
 for(const r of [low,high,enterprise,future,euro])assert.equal(r.status,200);
 const staleEntryVersion=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{
  priceEntryId:"stale-entry-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,
  catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"USD"},
  quantityMin:"1",effectiveFrom:start,precondition:{idempotencyKey:key("stale-entry"),expectedVersion:2n}
 });
 assert.equal(staleEntryVersion.status,409,"price entry creation must compare-and-swap the selected draft Price Book version");
 assert.equal((await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:"overlap-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:900n,currencyCode:"USD"},quantityMin:"4",quantityMax:"6",effectiveFrom:current,effectiveTo:ts(nowSeconds+200n),precondition:{idempotencyKey:key("overlap"),expectedVersion:1n}})).status,409);
 assert.equal((await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:"bad-currency-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"XXX"},quantityMin:"1",effectiveFrom:start,precondition:{idempotencyKey:key("bad-currency"),expectedVersion:1n}})).status,400);
 assert.equal((await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:"negative-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:-1n,currencyCode:"USD"},quantityMin:"1",effectiveFrom:start,precondition:{idempotencyKey:key("negative"),expectedVersion:1n}})).status,400);
 const unknownAccount=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{
  priceEntryId:"unknown-account-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,
  catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"USD"},
  quantityMin:"1",effectiveFrom:start,customerAccountId:"missing-account-"+randomUUID(),
  precondition:{idempotencyKey:key("unknown-account"),expectedVersion:1n}
 });
 assert.equal(unknownAccount.status,404);
 const foreign=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:"foreign-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"USD"},quantityMin:"1",effectiveFrom:start,customerAccountId:foreignId,precondition:{idempotencyKey:key("foreign"),expectedVersion:1n}});
 assert.equal(foreign.status,404);
 const duplicateBookVersion=await fixtureRpcError(dispatch,rpc.createPriceBook,admin,{priceBookId:"book-version-collision-"+randomUUID(),versionId:bookV1,name:"Collision",precondition:{idempotencyKey:key("book-version-collision")}});
 assert.equal(duplicateBookVersion.status,409,"Price Book version IDs are tenant-unique");
 const bookPub=key("book-pub");assert.equal((await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:bookId,versionId:bookV1,precondition:{idempotencyKey:bookPub,expectedVersion:1n}})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:bookId,versionId:bookV1,precondition:{idempotencyKey:bookPub,expectedVersion:1n}})).body.receipt?.replayed,true);
 const latePublishedBookWrite=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{
  priceEntryId:"late-entry-"+randomUUID(),priceBookId:bookId,priceBookVersionId:bookV1,
  catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"USD"},
  quantityMin:"1",effectiveFrom:current,precondition:{idempotencyKey:key("late-entry"),expectedVersion:1n}
 });
 assert.equal(latePublishedBookWrite.status,409,"published Price Book versions reject new entries");
 const viewerBook=await fixtureRpc(dispatch,rpc.getPriceBook,viewer,{priceBookId:bookId,versionId:bookV1});
 const adminBook=await fixtureRpc(dispatch,rpc.getPriceBook,admin,{priceBookId:bookId,versionId:bookV1});
 assert.deepEqual(viewerBook.body.priceBook,adminBook.body.priceBook);
 assert.equal(viewerBook.body.priceBook?.versionId,bookV1);
 const priceExport={priceBookId:bookId,versionId:bookV1,page:{pageSize:2,pageToken:""}};
 assert.equal((await fixtureRpcError(dispatch,rpc.getPriceBook,viewer,priceExport)).status,403);
 assert.equal((await fixtureRpcError(dispatch,rpc.getPriceBook,admin,{...priceExport,versionId:undefined})).status,400);
 assert.equal((await fixtureRpcError(dispatch,rpc.getPriceBook,tenantB,priceExport)).status,404);
 const firstExport=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,priceExport)).body;
 assert.equal(firstExport.priceEntries.length,2);
 assert.ok(firstExport.pageInfo?.nextPageToken);
 const secondExport=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,{...priceExport,page:{pageSize:2,pageToken:firstExport.pageInfo.nextPageToken}})).body;
 assert.equal(secondExport.priceEntries.length,2);
 assert.ok(secondExport.pageInfo?.nextPageToken);
 const lastExport=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,{...priceExport,page:{pageSize:2,pageToken:secondExport.pageInfo.nextPageToken}})).body;
 assert.equal(lastExport.priceEntries.length,1);
 assert.equal(lastExport.pageInfo?.nextPageToken,"");
 const allPriceEntries=[...firstExport.priceEntries,...secondExport.priceEntries,...lastExport.priceEntries];
 assert.equal(new Set(allPriceEntries.map(entry=>entry.priceEntryId)).size,5);
 assert.ok(firstExport.priceBook);
 const bookTransfer=parsePriceBookProfile(exportPriceBookProfile(firstExport.priceBook,allPriceEntries));
 assert.deepEqual(bookTransfer.priceEntries,allPriceEntries);
 const sameBook=await priceBookImportRequests(bookTransfer);
 assert.equal((await fixtureRpcError(dispatch,rpc.createPriceBook,admin,sameBook.book)).status,409);
 assert.equal((await fixtureRpc(dispatch,rpc.createPriceBook,admin,{priceBookId:emptyBook,versionId:emptyV1,name:"Empty",precondition:{idempotencyKey:key("empty-book")}})).status,200);
 assert.equal((await fixtureRpcError(dispatch,rpc.publishPriceBook,admin,{priceBookId:emptyBook,versionId:emptyV1,precondition:{idempotencyKey:key("empty-publish"),expectedVersion:1n}})).status,409);
 assert.equal((await fixtureRpc(dispatch,rpc.getPriceBook,admin,{priceBookId:emptyBook,versionId:emptyV1})).body.priceBook?.publishedAt,undefined);
 const resolve=(q:string,at:ReturnType<typeof ts>,o:{currency?:string;account?:string;segment?:string;channel?:string;book?:string;bookVersion?:string;itemVersion?:string}={})=>
  fixtureRpc(dispatch,rpc.resolvePrice,admin,{priceBookId:o.book??bookId,priceBookVersionId:o.bookVersion??bookV1,catalogItemVersionId:o.itemVersion??itemV1,quantity:q,currencyCode:o.currency??"USD",effectiveAt:at,...(o.account?{customerAccountId:o.account}:{}),...(o.segment?{segmentId:o.segment}:{}),...(o.channel?{channelId:o.channel}:{})});
 const exact=await resolve("1.5",current,{account:catalogAccountId,segment:"enterprise",channel:"direct"});
 assert.equal(exact.status,200);assert.equal(exact.body.price?.unitAmount?.minorUnits,2500n);assert.equal(exact.body.price?.totalAmount?.minorUnits,3750n);assert.equal(exact.body.price?.unit,"each");
 const viewerExact=await fixtureRpc(dispatch,rpc.resolvePrice,viewer,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1.5",currencyCode:"USD",effectiveAt:current,customerAccountId:catalogAccountId,segmentId:"enterprise",channelId:"direct"});
 assert.deepEqual(viewerExact.body.price,exact.body.price,"Admin and Viewer receive the same resolved business price");
 const atBoundary=await resolve("1.5",year,{account:catalogAccountId,segment:"enterprise",channel:"direct"});
 assert.equal(atBoundary.body.price?.priceEntryId,future.body.priceEntry?.priceEntryId,
  "effective intervals are half-open and the next interval wins exactly at its start");
 assert.equal((await resolve("1.5",futureAt,{account:catalogAccountId,segment:"enterprise",channel:"direct"})).body.price?.priceEntryId,future.body.priceEntry?.priceEntryId);
 const partner=await resolve("1.5",current,{currency:"EUR",account:catalogAccountId,segment:"partner",channel:"reseller"});
 assert.equal(partner.body.price?.totalAmount?.minorUnits,4500n);assert.equal(partner.body.price?.totalAmount?.currencyCode,"EUR");
 assert.equal((await resolve("1.5",current)).body.price?.totalAmount?.minorUnits,1500n);
 assert.equal((await resolve("5",current)).body.price?.priceEntryId,high.body.priceEntry?.priceEntryId);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:"missing-item-version",quantity:"1",currencyCode:"USD",effectiveAt:current})).status,404);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:"missing-book-version",catalogItemVersionId:itemV1,quantity:"1",currencyCode:"USD",effectiveAt:current})).status,404);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1e2",currencyCode:"USD",effectiveAt:current})).status,400);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1",currencyCode:"EUR",effectiveAt:current})).status,404);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1",currencyCode:"USD",effectiveAt:current,customerAccountId:catalogAccountId,segmentId:"other",channelId:"direct"})).status,404);
 await verifyCatalogBrowser({base,admin,viewer,sourceSha,sku:input.sku,bookName:"Standard",bookVersionId:bookV1,itemId,accountId:catalogAccountId});
 const account=await fixtureRpc(dispatch,accounts.getAccount,admin,{accountId:catalogAccountId});assert.equal(account.status,200);
 const version=account.body.account?.version;assert.ok(version);assert.equal(account.body.account?.status,1);
 const inactive=await fixtureRpc(dispatch,accounts.updateAccount,admin,{accountId:catalogAccountId,name:account.body.account?.name,status:2,precondition:{expectedVersion:version,idempotencyKey:key("account-inactive")}});
 assert.equal(inactive.status,200);
 const inactivePrice=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{priceEntryId:"inactive-"+randomUUID(),priceBookId:emptyBook,priceBookVersionId:emptyV1,catalogItemId:itemId,catalogItemVersionId:itemV1,unitAmount:{minorUnits:100n,currencyCode:"USD"},quantityMin:"1",effectiveFrom:start,customerAccountId:catalogAccountId,precondition:{idempotencyKey:key("inactive"),expectedVersion:1n}});
 assert.equal(inactivePrice.status,409);
 const inactiveResolve=await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1",currencyCode:"USD",effectiveAt:current,customerAccountId:catalogAccountId,segmentId:"enterprise",channelId:"direct"});
 assert.equal(inactiveResolve.status,409,"inactive customer Accounts are pricing conflicts");
 const active=await fixtureRpc(dispatch,accounts.updateAccount,admin,{accountId:catalogAccountId,name:account.body.account?.name,status:1,precondition:{expectedVersion:version+1n,idempotencyKey:key("account-reactivate")}});
 assert.equal(active.status,200);
 const itemV2="item-v2-"+randomUUID();
  const itemUpdateInput={itemId,versionId:itemV2,kind:CatalogItemKind.PRODUCT,sku:input.sku,name:"Widget v2",description:input.description,category:input.category,family:input.family,unit:input.unit,lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("update"),expectedVersion:1n}};
  const itemUpdate=await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,itemUpdateInput);assert.equal(itemUpdate.status,200);
  const itemUpdateReplay=await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,itemUpdateInput);
  assert.equal(itemUpdateReplay.body.receipt?.replayed,true,"an exact item version update retry replays the original version");
  assert.equal(itemUpdateReplay.body.item?.versionId,itemV2);
 const unpublishedItemPrice=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{
  priceEntryId:"unpublished-item-entry-"+randomUUID(),priceBookId:emptyBook,priceBookVersionId:emptyV1,
  catalogItemId:itemId,catalogItemVersionId:itemV2,unitAmount:{minorUnits:100n,currencyCode:"USD"},
  quantityMin:"1",effectiveFrom:current,precondition:{idempotencyKey:key("unpublished-item"),expectedVersion:1n}
 });
 assert.equal(unpublishedItemPrice.status,409,"unpublished exact item versions cannot receive prices");
 const secondItemDraft=await fixtureRpcError(dispatch,rpc.updateCatalogItem,admin,{itemId,versionId:"item-v2-extra-"+randomUUID(),kind:CatalogItemKind.PRODUCT,sku:input.sku,name:"second draft",description:input.description,category:input.category,family:input.family,unit:input.unit,lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("second-item-draft"),expectedVersion:2n}});
 assert.equal(secondItemDraft.status,409,"a second item draft cannot be created before the current draft is published");

 assert.equal((await fixtureRpcError(dispatch,rpc.updateCatalogItem,admin,{itemId,versionId:"stale-"+randomUUID(),kind:CatalogItemKind.PRODUCT,sku:input.sku,name:"stale",description:input.description,category:input.category,family:input.family,unit:input.unit,lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("stale"),expectedVersion:1n}})).status,409);
 assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId,versionId:itemV2,precondition:{idempotencyKey:key("pub-v2"),expectedVersion:2n}})).status,200);
 const filtered=await fixtureRpc(dispatch,rpc.listCatalogItems,viewer,{page:{pageSize:100,pageToken:""},search:input.sku,kind:CatalogItemKind.PRODUCT,lifecycle:CatalogLifecycle.ACTIVE});
 assert.equal(filtered.status,200);assert.ok(filtered.body.items?.some(x=>x.versionId===itemV2));
 const serviceV2="service-v2-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,{itemId:serviceId,versionId:serviceV2,kind:CatalogItemKind.SERVICE,sku:serviceSku,name:"Consulting v2",description:"fixture",category:"professional",family:"delivery",unit:"hour",lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("svc-v2"),expectedVersion:1n}})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId:serviceId,versionId:serviceV2,precondition:{idempotencyKey:key("svc-pub-v2"),expectedVersion:2n}})).status,200);
 const bookV2="book-v2-"+randomUUID();
  const bookVersionInput={priceBookId:bookId,versionId:bookV2,name:"Standard v2",precondition:{idempotencyKey:key("book-v2"),expectedVersion:1n}};
  const bookVersionCreated=await fixtureRpc(dispatch,rpc.createPriceBookVersion,admin,bookVersionInput);assert.equal(bookVersionCreated.status,200);
  const bookVersionReplay=await fixtureRpc(dispatch,rpc.createPriceBookVersion,admin,bookVersionInput);
  assert.equal(bookVersionReplay.body.receipt?.replayed,true,"an exact Price Book version creation retry replays the original version");
  assert.equal(bookVersionReplay.body.priceBook?.versionId,bookV2);
 const secondBookDraft=await fixtureRpcError(dispatch,rpc.createPriceBookVersion,admin,{priceBookId:bookId,versionId:"book-v2-extra-"+randomUUID(),name:"second draft",precondition:{idempotencyKey:key("second-book-draft"),expectedVersion:2n}});
 assert.equal(secondBookDraft.status,409,"a second Price Book draft cannot be created before the current draft is published");

 assert.equal((await fixtureRpcError(dispatch,rpc.createPriceBookVersion,admin,{priceBookId:bookId,versionId:"stale-book-v2-"+randomUUID(),name:"stale",precondition:{idempotencyKey:key("stale-book"),expectedVersion:1n}})).status,409);
 assert.equal((await fixtureRpc(dispatch,rpc.createPriceBook,admin,{priceBookId:otherBook,versionId:otherV1,name:"Strategic",precondition:{idempotencyKey:key("other-book")}})).status,200);
 assert.equal((await add({id:"v2-price-"+randomUUID(),book:bookId,bookVersion:bookV2,itemVersion:itemV2,amount:3500n,min:"1",from:start,expectedVersion:2n})).status,200);
 assert.equal((await add({id:"other-old-"+randomUUID(),book:otherBook,bookVersion:otherV1,itemVersion:itemV1,amount:4000n,min:"1",from:start})).status,200);
 assert.equal((await add({id:"other-item-"+randomUUID(),book:otherBook,bookVersion:otherV1,itemVersion:itemV2,amount:5000n,min:"1",from:start})).status,200);
 assert.equal((await add({id:"other-service-"+randomUUID(),book:otherBook,bookVersion:otherV1,item:serviceId,itemVersion:serviceV2,amount:12000n,min:"1",from:start})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:bookId,versionId:bookV2,precondition:{idempotencyKey:key("pub-book-v2"),expectedVersion:2n}})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:otherBook,versionId:otherV1,precondition:{idempotencyKey:key("pub-other"),expectedVersion:1n}})).status,200);
 assert.equal((await resolve("1",current,{book:otherBook,bookVersion:otherV1,itemVersion:itemV1})).body.price?.totalAmount?.minorUnits,4000n);
 assert.equal((await resolve("1",current,{book:otherBook,bookVersion:otherV1,itemVersion:itemV2})).body.price?.totalAmount?.minorUnits,5000n);
 const servicePrice=await resolve("1",current,{book:otherBook,bookVersion:otherV1,itemVersion:serviceV2});
 assert.equal(servicePrice.body.price?.unit,"hour");assert.equal(servicePrice.body.price?.totalAmount?.minorUnits,12000n);
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:otherBook,priceBookVersionId:bookV2,catalogItemVersionId:itemV2,quantity:"1",currencyCode:"USD",effectiveAt:current})).status,404);
 const retired="retired-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,rpc.updateCatalogItem,admin,{itemId,versionId:retired,kind:CatalogItemKind.PRODUCT,sku:input.sku,name:"Retired",description:input.description,category:input.category,family:input.family,unit:input.unit,lifecycle:CatalogLifecycle.RETIRED,precondition:{idempotencyKey:key("retire"),expectedVersion:2n}})).status,200);
 assert.equal((await fixtureRpc(dispatch,rpc.publishCatalogItem,admin,{itemId,versionId:retired,precondition:{idempotencyKey:key("retire-pub"),expectedVersion:3n}})).status,200);
 const retiredEntry=await fixtureRpcError(dispatch,rpc.addPriceEntry,admin,{
  priceEntryId:"retired-item-entry-"+randomUUID(),priceBookId:emptyBook,priceBookVersionId:emptyV1,
  catalogItemId:itemId,catalogItemVersionId:retired,unitAmount:{minorUnits:100n,currencyCode:"USD"},
  quantityMin:"1",effectiveFrom:current,precondition:{idempotencyKey:key("retired-entry"),expectedVersion:1n}
 });
 assert.equal(retiredEntry.status,409,"retired current items cannot receive new Price Entries");
 assert.equal((await fixtureRpcError(dispatch,rpc.resolvePrice,admin,{priceBookId:bookId,priceBookVersionId:bookV1,catalogItemVersionId:itemV1,quantity:"1",currencyCode:"USD",effectiveAt:current})).status,409,"a retired current item cannot be selected for new pricing");
 const view=await fixtureRpc(dispatch,rpc.getCatalogItem,viewer,{itemId,versionId:itemV1}),adminView=await fixtureRpc(dispatch,rpc.getCatalogItem,admin,{itemId,versionId:itemV1});
 assert.deepEqual(view.body.item,adminView.body.item);assert.equal(view.body.item?.name,input.name);
 const viewerItems=await fixtureRpc(dispatch,rpc.listCatalogItems,viewer,{page:{pageSize:1,pageToken:""}});
 const adminItems=await fixtureRpc(dispatch,rpc.listCatalogItems,admin,{page:{pageSize:1,pageToken:""}});
 assert.equal(viewerItems.body.canWrite,false,"Rust must report no Catalog write capability for Viewer");
 assert.equal(adminItems.body.canWrite,true,"Rust must report Catalog write capability for Admin");
 assert.ok(viewerItems.body.pageInfo?.nextPageToken);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,viewer,{...input,itemId:"viewer-"+randomUUID(),versionId:"viewer-v1-"+randomUUID(),precondition:{idempotencyKey:key("viewer")}})).status,403);
 assert.equal((await fixtureRpcError(dispatch,rpc.createPriceBook,viewer,{
  priceBookId:"viewer-book-"+randomUUID(),versionId:"viewer-book-v1-"+randomUUID(),name:"Viewer denied",
  precondition:{idempotencyKey:key("viewer-book")}
 })).status,403,"Viewer cannot create Price Books through the server policy");
 const viewerBooks=await fixtureRpc(dispatch,rpc.listPriceBooks,viewer,{page:{pageSize:100,pageToken:""}});
 const adminBooks=await fixtureRpc(dispatch,rpc.listPriceBooks,admin,{page:{pageSize:100,pageToken:""}});
 assert.equal(viewerBooks.body.canWrite,false,"Rust must report no Price Book write capability for Viewer");
 assert.equal(adminBooks.body.canWrite,true,"Rust must report Price Book write capability for Admin");
 assert.deepEqual(viewerBooks.body.priceBooks,adminBooks.body.priceBooks);
 assert.ok(viewerBooks.body.priceBooks?.some(x=>x.versionId===bookV1));
 assert.ok(viewerBooks.body.priceBooks?.some(x=>x.versionId===bookV2));
 assert.ok(viewerBooks.body.priceBooks?.some(x=>x.versionId===otherV1));
 const firstBookPage=await fixtureRpc(dispatch,rpc.listPriceBooks,viewer,{page:{pageSize:1,pageToken:""}});
 assert.ok(firstBookPage.body.pageInfo?.nextPageToken,"Price Book versions must be paginated");
 const bookAdminHistory=await fixtureRpc(dispatch,rpc.getPriceBook,admin,{priceBookId:bookId,versionId:bookV1});
 assert.deepEqual(bookAdminHistory.body.priceBook,viewerBook.body.priceBook);
 assert.deepEqual((await fixtureRpc(dispatch,rpc.listCatalogItems,tenantB,{page:{pageSize:100,pageToken:""}})).body.items,[]);
 assert.deepEqual((await fixtureRpc(dispatch,rpc.listPriceBooks,tenantB,{page:{pageSize:100,pageToken:""}})).body.priceBooks,[]);
 assert.equal((await fixtureRpcError(dispatch,rpc.getCatalogItem,tenantB,{itemId})).status,404);
 const rollbackId="catalog-rollback-"+randomUUID();
 await sql("CREATE TRIGGER fixture_fail_catalog_audit BEFORE INSERT ON crm_audit WHEN NEW.action='catalog.item.create' AND NEW.subject_id='"+rollbackId+"' BEGIN SELECT RAISE(ABORT,'fixture_catalog_audit_failure'); END");
 try {
  const failed=await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{itemId:rollbackId,versionId:"rollback-v1-"+randomUUID(),kind:CatalogItemKind.PRODUCT,sku:"ROLL-"+randomUUID().slice(0,8),name:"Rollback probe",description:"",category:"",family:"",unit:"each",lifecycle:CatalogLifecycle.ACTIVE,precondition:{idempotencyKey:key("rollback")}});
  assert.equal(failed.status,503,"audit failure is reported as an unconfirmed transaction");
  assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_item_records WHERE tenant=? AND id=?","tenant-a",rollbackId))[0]?.n??0),0);
  assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_receipts WHERE tenant=? AND resource_id=?","tenant-a",rollbackId))[0]?.n??0),0);
  assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",rollbackId))[0]?.n??0),0);
 } finally { await sql("DROP TRIGGER fixture_fail_catalog_audit"); }
 const counts=await sql("SELECT (SELECT COUNT(*) FROM crm_catalog_item_versions WHERE tenant=?) AS iv,(SELECT COUNT(*) FROM crm_catalog_price_book_versions WHERE tenant=?) AS bv,(SELECT COUNT(*) FROM crm_catalog_price_entries WHERE tenant=?) AS pe,(SELECT COUNT(*) FROM crm_catalog_receipts WHERE tenant=?) AS rc","tenant-a","tenant-a","tenant-a","tenant-a");
 // Three standard-terms versions and five committed mutations were added
 // above. Replays, rejected requests and the rollback probe must add none.
 const standardVersions=await sql("SELECT version_id,version_number,service_terms FROM crm_catalog_item_versions WHERE tenant=? AND item_id=? ORDER BY version_number","tenant-a",standardInput.itemId);
 assert.deepEqual(standardVersions.map(v=>v.version_id),[standardInput.versionId,standardV2,standardV3]);
 assert.deepEqual(standardVersions.map(v=>Number(v.version_number)),[1,2,3]);
 assert.deepEqual(standardVersions.map(v=>JSON.parse(String(v.service_terms)).warranty.defined.duration.calendar_months),[12,24,24]);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_receipts WHERE tenant=? AND resource_id=?","tenant-a",standardInput.itemId))[0]?.n),5);
 const standardAudit=await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",standardInput.itemId);
 assert.deepEqual(standardAudit.map(r=>String(r.action)).sort(),["catalog.item.create","catalog.item.publish","catalog.item.publish","catalog.item.update","catalog.item.update"].sort());
 assert.equal(Number(counts[0]?.iv),5+3);assert.equal(Number(counts[0]?.bv),4);assert.equal(Number(counts[0]?.pe),9);assert.equal(Number(counts[0]?.rc),26+5);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_account_records WHERE tenant=?","tenant-a"))[0]?.n??0),accountCount);
 assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name='crm_catalog_account_records'"),[]);
 const audit=await sql("SELECT action,actor FROM crm_audit WHERE tenant_id=? AND subject_id IN (?,?,?)","tenant-a",itemId,bookId,String(low.body.priceEntry?.priceEntryId??""));
 assert.ok(audit.some(r=>r.action==="catalog.item.create"&&r.actor==="native-a@example.test"));
 assert.ok(audit.some(r=>r.action==="catalog.price_book.create"&&r.actor==="native-a@example.test"));
 assert.ok(audit.some(r=>r.action==="catalog.price_entry.create"&&r.actor==="native-a@example.test"));
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND action LIKE 'catalog.%'","tenant-a"))[0]?.n??0),26+5);
 const source=(await fixtureRpc(dispatch,rpc.getCatalogItem,admin,{itemId:standardInput.itemId,versionId:standardInput.versionId})).body.item;
 assert.ok(source);
 const portable=exportCatalogItemProfile([source]);
 const imported=parseCatalogItemProfile(portable);
 assert.deepEqual(imported,[source],"portable profile retains exact version, timestamps and service terms");
 assert.throws(()=>parseCatalogItemProfile(exportCatalogItemProfile([source,source])));
 const command=await catalogItemImportRequest(imported[0]!);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,viewer,command)).status,403);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,command)).status,409,"same-tenant import cannot replace existing item");
 const target={...source,itemId:"migration-"+randomUUID(),versionId:"migration-"+randomUUID(),sku:"MIG-"+randomUUID().slice(0,8)};
 const profile=exportCatalogItemProfile([target]);
 const create=await catalogItemImportRequest(parseCatalogItemProfile(profile)[0]!);
 const saved=(await fixtureRpc(dispatch,rpc.createCatalogItem,admin,create)).body;
 assert.equal(saved.item?.versionNumber,1n);
 assert.equal(saved.item?.publishedAt,undefined);
 assert.deepEqual(saved.item?.serviceTerms,source.serviceTerms);
 const again=await catalogItemImportRequest(parseCatalogItemProfile(profile)[0]!);
 const retry=(await fixtureRpc(dispatch,rpc.createCatalogItem,admin,again)).body;
 assert.equal(retry.receipt?.replayed,true);
 assert.equal(retry.receipt?.originalRequestId,saved.receipt?.originalRequestId);
 assert.equal((await fixtureRpcError(dispatch,rpc.createCatalogItem,admin,{...again,name:"different"})).status,409);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_item_versions WHERE tenant=? AND item_id=?","tenant-a",target.itemId))[0]?.n),1);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_receipts WHERE tenant=? AND resource_id=?","tenant-a",target.itemId))[0]?.n),1);
 assert.equal((await fixtureRpcError(dispatch,rpc.getCatalogItem,tenantB,{itemId:target.itemId})).status,404);
 const historical=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,{priceBookId:otherBook,versionId:otherV1,page:{pageSize:100}})).body;
 assert.ok(historical.priceBook);
 const serviceEntry=historical.priceEntries.find(entry=>entry.catalogItemId===serviceId);
 assert.ok(serviceEntry);
 const targetBook={...historical.priceBook,priceBookId:"book-transfer-"+randomUUID(),versionId:"book-transfer-v-"+randomUUID()};
 const targetPrice={...serviceEntry,priceEntryId:"entry-transfer-"+randomUUID(),priceBookId:targetBook.priceBookId,priceBookVersionId:targetBook.versionId};
 const targetProfile=parsePriceBookProfile(exportPriceBookProfile(targetBook,[targetPrice]));
 const commands=await priceBookImportRequests(targetProfile);
 // Browser performs the first durable import; the native RPC verifies the
 // same exact receipt without creating another Book or Price Entry.
 const browser=await chromium.launch({headless:true});
 try {
  const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"});
  try {
   const page=await context.newPage();
   await page.goto(base+"/#catalog");
   const itemProfileField=page.getByLabel("Профиль переноса каталога",{exact:true});
   await itemProfileField.waitFor();
   await itemProfileField.fill(profile);
   const itemReplay=page.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/CreateCatalogItem")&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Импорт черновиков",exact:true}).click();
   const itemResponse=await itemReplay;
   assert.equal(itemResponse.status(),200);
   assert.equal(itemResponse.headers()["x-crm-source-sha"],sourceSha);
   await page.getByText(target.sku+" · повтор квитанции",{exact:false}).waitFor();
   await page.getByLabel("Профиль переноса прайс-листа",{exact:true}).fill(exportPriceBookProfile(targetBook,[targetPrice]));
   const bookWrite=page.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/CreatePriceBook")&&r.request().method()==="POST");
   const entryWrite=page.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/AddPriceEntry")&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Импорт прайс-листа в черновик",exact:true}).click();
   for(const response of await Promise.all([bookWrite,entryWrite])){
    assert.equal(response.status(),200);
    assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
   }
   await page.getByText(targetPrice.priceEntryId+" · цена добавлена",{exact:false}).waitFor();
  } finally {await context.close();}
 } finally {await browser.close();}
 const importedBook=(await fixtureRpc(dispatch,rpc.createPriceBook,admin,commands.book)).body;
 assert.equal(importedBook.receipt?.replayed,true);
 assert.equal(importedBook.priceBook?.publishedAt,undefined);
 const importedEntry=(await fixtureRpc(dispatch,rpc.addPriceEntry,admin,commands.entries[0]!)).body;
 assert.equal(importedEntry.receipt?.replayed,true);
 assert.deepEqual(importedEntry.priceEntry,targetPrice);
 assert.equal((await fixtureRpc(dispatch,rpc.createPriceBook,admin,commands.book)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,rpc.addPriceEntry,admin,commands.entries[0]!)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,rpc.getPriceBook,admin,{priceBookId:targetBook.priceBookId,versionId:targetBook.versionId,page:{pageSize:10}})).status,400);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_price_entries WHERE tenant=? AND price_book_id=?","tenant-a",targetBook.priceBookId))[0]?.n),1);

 // Use a full page plus a tail; all writes use the original signed owner.
 // Distinct half-open quantity tiers preserve the non-overlap invariant.
 const scaleBook={...historical.priceBook,priceBookId:"book-scale-"+randomUUID(),versionId:"book-scale-v-"+randomUUID()};
 const scaleEntries=Array.from({length:101},(_,index)=>({...serviceEntry,
   priceEntryId:"scale-price-"+String(index).padStart(3,"0")+"-"+randomUUID(),
   priceBookId:scaleBook.priceBookId,priceBookVersionId:scaleBook.versionId,
   quantityMin:String(index+1),quantityMax:String(index+2)
 }));
 const scaleCommands=await priceBookImportRequests(parsePriceBookProfile(exportPriceBookProfile(scaleBook,scaleEntries)));
 const started=performance.now();
 await fixtureRpc(dispatch,rpc.createPriceBook,admin,scaleCommands.book);
 for(const request of scaleCommands.entries)await fixtureRpc(dispatch,rpc.addPriceEntry,admin,request);
 const writeMs=Math.round(performance.now()-started);
 const replayStart=performance.now();
 assert.equal((await fixtureRpc(dispatch,rpc.createPriceBook,admin,scaleCommands.book)).body.receipt?.replayed,true);
 for(const request of scaleCommands.entries)
   assert.equal((await fixtureRpc(dispatch,rpc.addPriceEntry,admin,request)).body.receipt?.replayed,true);
 const replayMs=Math.round(performance.now()-replayStart);
 await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:scaleBook.priceBookId,versionId:scaleBook.versionId,
   precondition:{idempotencyKey:key("scale-publish"),expectedVersion:1n}});
 const exportStart=performance.now();
 const pageInput={priceBookId:scaleBook.priceBookId,versionId:scaleBook.versionId,page:{pageSize:100,pageToken:""}};
 const full=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,pageInput)).body;
 assert.equal(full.priceEntries.length,100);
 assert.ok(full.pageInfo?.nextPageToken);
 const tail=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,{...pageInput,page:{pageSize:100,pageToken:full.pageInfo.nextPageToken}})).body;
 assert.equal(tail.priceEntries.length,1);
 assert.equal(tail.pageInfo?.nextPageToken,"");
 assert.ok(full.priceBook);
 const exported=parsePriceBookProfile(exportPriceBookProfile(full.priceBook,[...full.priceEntries,...tail.priceEntries]));
 assert.deepEqual(exported.priceEntries,scaleEntries);
 assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_catalog_price_entries WHERE tenant=? AND price_book_id=?","tenant-a",scaleBook.priceBookId))[0]?.n),101);
 console.log(JSON.stringify({event:"crm.catalog.portability.scale",result:"PASS",source_sha:sourceSha,entries:101,page_size:100,
   pages:2,write_ms:writeMs,replay_ms:replayMs,export_ms:Math.round(performance.now()-exportStart),exact_roundtrip:true,no_duplicates:true}));

 // Actual transfer between separate signed tenants, retaining exact resource
 // references while deliberately starting a new target draft history.
 const serviceSource=(await fixtureRpc(dispatch,rpc.getCatalogItem,admin,{itemId:serviceId,versionId:serviceV2})).body.item;
 assert.ok(serviceSource?.publishedAt);
 const serviceCommand=await catalogItemImportRequest(parseCatalogItemProfile(exportCatalogItemProfile([serviceSource]))[0]!);
 assert.equal((await fixtureRpcError(dispatch,rpc.getCatalogItem,tenantB,{itemId:serviceId})).status,404);
 const foreignService=await fixtureRpc(dispatch,rpc.createCatalogItem,tenantB,serviceCommand);
 assert.equal(foreignService.body.item?.versionNumber,1n);
 assert.equal(foreignService.body.item?.publishedAt,undefined);
 assert.equal(foreignService.body.item?.versionId,serviceV2);
 assert.equal((await fixtureRpc(dispatch,rpc.createCatalogItem,tenantB,serviceCommand)).body.receipt?.replayed,true);
 await fixtureRpc(dispatch,rpc.publishCatalogItem,tenantB,{itemId:serviceId,versionId:serviceV2,precondition:{idempotencyKey:key("foreign-service-publish"),expectedVersion:1n}});
 await fixtureRpc(dispatch,rpc.publishPriceBook,admin,{priceBookId:targetBook.priceBookId,versionId:targetBook.versionId,precondition:{idempotencyKey:key("transfer-source-publish"),expectedVersion:1n}});
 const exactBook=(await fixtureRpc(dispatch,rpc.getPriceBook,admin,{priceBookId:targetBook.priceBookId,versionId:targetBook.versionId,page:{pageSize:100}})).body;
 assert.ok(exactBook.priceBook?.publishedAt);
 assert.equal(exactBook.priceEntries.length,1);
 const foreignCommands=await priceBookImportRequests(parsePriceBookProfile(exportPriceBookProfile(exactBook.priceBook,exactBook.priceEntries)));
 assert.equal((await fixtureRpcError(dispatch,rpc.getPriceBook,tenantB,{priceBookId:targetBook.priceBookId})).status,404);
 await fixtureRpc(dispatch,rpc.createPriceBook,tenantB,foreignCommands.book);
 for(const command of foreignCommands.entries)await fixtureRpc(dispatch,rpc.addPriceEntry,tenantB,command);
 assert.equal((await fixtureRpc(dispatch,rpc.createPriceBook,tenantB,foreignCommands.book)).body.receipt?.replayed,true);
 for(const command of foreignCommands.entries)assert.equal((await fixtureRpc(dispatch,rpc.addPriceEntry,tenantB,command)).body.receipt?.replayed,true);
 await fixtureRpc(dispatch,rpc.publishPriceBook,tenantB,{priceBookId:targetBook.priceBookId,versionId:targetBook.versionId,precondition:{idempotencyKey:key("foreign-book-publish"),expectedVersion:1n}});
 const foreignBook=(await fixtureRpc(dispatch,rpc.getPriceBook,tenantB,{priceBookId:targetBook.priceBookId,versionId:targetBook.versionId,page:{pageSize:100}})).body;
 assert.deepEqual(foreignBook.priceEntries,exactBook.priceEntries);
 const exactResolve={priceBookId:targetBook.priceBookId,priceBookVersionId:targetBook.versionId,catalogItemVersionId:serviceV2,quantity:"1",currencyCode:"USD",effectiveAt:current};
 const originalPrice=(await fixtureRpc(dispatch,rpc.resolvePrice,admin,exactResolve)).body.price;
 const foreignPrice=(await fixtureRpc(dispatch,rpc.resolvePrice,tenantB,exactResolve)).body.price;
 assert.ok(originalPrice);
 assert.ok(foreignPrice);
 assert.equal(serviceSource.versionNumber,2n);
 // A target draft starts an independent revision history. Keep every typed
 // price field equal and check the owner explanation for the local revision.
 const sourceRevisionText=`item ${serviceId} version 2;`;
 const targetRevisionText=`item ${serviceId} version 1;`;
 assert.ok(originalPrice.matchExplanation.includes(sourceRevisionText));
 assert.ok(foreignPrice.matchExplanation.includes(targetRevisionText));
 assert.deepEqual(foreignPrice,{...originalPrice,
   matchExplanation:originalPrice.matchExplanation.replace(sourceRevisionText,targetRevisionText)});
 const publishedTarget=(await fixtureRpc(dispatch,rpc.getCatalogItem,tenantB,{itemId:serviceId,versionId:serviceV2})).body.item;
 assert.ok(publishedTarget?.publishedAt);
 assert.equal(publishedTarget.versionNumber,1n);
 assert.equal(publishedTarget.versionId,serviceSource.versionId);
 assert.deepEqual((await fixtureRpc(dispatch,rpc.getCatalogItem,admin,{itemId:serviceId,versionId:serviceV2})).body.item,serviceSource);
 console.log(JSON.stringify({event:"crm.catalog.portability.cross-tenant",result:"PASS",source_sha:sourceSha,exact_item_version:true,exact_price:true,independent_tenant:true,replay:true,explicit_publish:true}));
}

