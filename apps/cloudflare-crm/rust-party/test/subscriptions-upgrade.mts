// Actual Wrangler/workerd D1 upgrade, isolated from all remote bindings.
// Test the actual reserved Telegram migration after 0063 on a populated D1.
// A pinned byte-for-byte fixture is test-only until Telegram is integrated;
// when the production migration is present, the test uses it directly.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifySubscriptionsUpgrade(cwd:string,orderEvents:ReadonlyArray<Record<string,unknown>>,contractEvents:ReadonlyArray<Record<string,unknown>>,planEvents:ReadonlyArray<Record<string,unknown>>,subscriptionEvents:ReadonlyArray<Record<string,unknown>>){
  const root=mkdtempSync(join(tmpdir(),"crm-553-d1-"));
  const migrations=join(root,"migrations"),source=join(cwd,"../migrations");
  const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)).sort();
  const prior=names.filter(name=>Number(name.slice(0,4))<=61);
  const target="0063_subscriptions_entitlements.sql";
  const reserved=names.find(name=>name.startsWith("0062_"));
  const lower=reserved??"0062_telegram_communications.sql";
  const lowerSource=reserved?join(source,reserved):join(cwd,"test/fixtures/telegram-0062.sql");
  const lowerBytes=readFileSync(lowerSource);
  const lowerBlob=createHash("sha1").update("blob "+lowerBytes.length+"\0").update(lowerBytes).digest("hex");
  // Reference from #551, 891f3496da0a07cfe374432f85a191733d45cdbc, exact git blob 3d75a791a9b36eac3b31da73a4d40c7e122f2707.
  if(!reserved)assert.equal(lowerBlob,"3d75a791a9b36eac3b31da73a4d40c7e122f2707","pinned migration bytes changed");
  assert.equal(prior.length,61);
  assert.ok(names.includes(target));
  mkdirSync(migrations);
  for(const name of prior)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc"),workerName="crm-subscriptions-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
    workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
      database_id:"00000000-0000-4000-8000-000000000063",migrations_dir:"./migrations"}]}));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:Binding[])=>{
      const stmt=db.prepare(query);const result=await (values.length?stmt.bind(...values):stmt).all();
      assert.equal(result.success,true);return result.results.map(row=>({...row}));
    };
    const field=(row:Record<string,unknown>,name:string):Binding=>{
      const v=row[name];assert.ok(v===null||typeof v==="string"||typeof v==="number",name);return v;
    };
    const append=async(table:string,fields:string[],events:ReadonlyArray<Record<string,unknown>>)=>{
      for(const row of events)await sql("INSERT INTO "+table+"("+fields.join(",")+") VALUES("+fields.map(()=>"?").join(",")+")",...fields.map(name=>field(row,name)));
    };
    const ledger=async()=>(await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name);
    assert.deepEqual(await ledger(),prior);
    await sql("INSERT INTO crm_tenants(id,name) VALUES('tenant-a','Upgrade'),('tenant-b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('native-a@example.test','tenant-a','admin',1),('viewer@upgrade.test','tenant-a','viewer',1),('foreign@upgrade.test','tenant-b','admin',1)");
    assert.ok(orderEvents.length>1&&contractEvents.length>1);
    await append("crm_order_events",["tenant","order_id","version","action","actor","request_id","occurred_at_unix_nanos","quote_id","quote_revision","account_id","quote_snapshot","snapshot","idempotency_key","idempotency_digest"],orderEvents);
    await append("crm_contract_events",["tenant","contract_id","version","order_id","order_version","account_id","quote_id","quote_revision","action","actor","request_id","occurred_at","snapshot","idempotency_key","idempotency_digest"],contractEvents);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_contract_receipts"))[0]?.n,contractEvents.length);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_receipts"))[0]?.n,orderEvents.length);
    const tableNames=async()=>(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name")).map(row=>{
      assert.ok(typeof row.name==="string"&&/^crm_[a-z0-9_]+$/.test(row.name));return row.name;
    });
    const snapshot=async(tables:string[])=>Object.fromEntries(await Promise.all(tables.map(async name=>{
      const rows=await sql("SELECT * FROM "+name);
      return [name,rows.map(row=>JSON.stringify(row)).sort()] as const;
    })));
    const existing=await tableNames(),before=await snapshot(existing);
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target]);
    assert.deepEqual(await snapshot(existing),before);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    const tables=await tableNames();
    assert.equal(tables.length,existing.length+4);
    for(const table of tables.filter(t=>!existing.includes(t)))assert.equal((await sql("SELECT COUNT(*) n FROM "+table))[0]?.n,0);
    assert.equal(planEvents.length,1);
    assert.equal(subscriptionEvents.length,3);
    await append("crm_subscription_plan_revisions",["tenant","plan_id","version","catalog_item_id","catalog_item_version_id","price_book_version_id","snapshot","actor","request_id","occurred_at","idempotency_key","idempotency_digest"],planEvents);
    await append("crm_subscription_events",["tenant","subscription_id","version","contract_id","contract_version","observed_contract_version","account_id","line_index","plan_id","plan_version","period_start","period_end","action","usage_code","usage_unit","usage_amount","usage_reference","snapshot","actor","request_id","occurred_at","idempotency_key","idempotency_digest"],subscriptionEvents);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_subscription_plan_receipts"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_subscription_receipts"))[0]?.n,3);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE action LIKE 'subscriptions.%'"))[0]?.n,4);
    assert.equal((await sql("SELECT CAST(usage_amount AS TEXT) AS amount FROM crm_subscription_events WHERE action='record_usage'"))[0]?.amount,"2");
    const after=await snapshot(tables);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target]);
    assert.deepEqual(await snapshot(tables),after);
    copyFileSync(lowerSource,join(migrations,lower));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target].sort());
    assert.deepEqual(await snapshot(tables),after);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target].sort());
    console.log(JSON.stringify({event:"crm.subscriptions.populated-d1-upgrade",result:"PASS",prior_migrations:prior.length,
      preserved_tables:existing.length,order_events:orderEvents.length,contract_events:contractEvents.length,
      four_new_tables:true,receipt_audit_preserved:true,foreign_key_check:true,reapply:true,
      populated_subscription_events:subscriptionEvents.length,lower_number_ledger:"actual_reserved_migration",lower,lower_git_blob:lowerBlob}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
