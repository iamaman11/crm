// Actual Wrangler/workerd D1 upgrade, isolated from all remote bindings.
// Test the name-based ledger with the reserved lower number in a temporary
// directory. When the real 0062 is present, exercise it instead of the probe.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifySubscriptionsUpgrade(cwd:string,orderEvents:ReadonlyArray<Record<string,unknown>>,contractEvents:ReadonlyArray<Record<string,unknown>>){
  const root=mkdtempSync(join(tmpdir(),"crm-553-d1-"));
  const migrations=join(root,"migrations"),source=join(cwd,"../migrations");
  const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)).sort();
  const prior=names.filter(name=>Number(name.slice(0,4))<=61);
  const target="0063_subscriptions_entitlements.sql";
  const reserved=names.find(name=>name.startsWith("0062_"));
  const lower=reserved??"0062_local_ledger_probe.sql";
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
    const after=await snapshot(tables);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target]);
    assert.deepEqual(await snapshot(tables),after);
    if(reserved)copyFileSync(join(source,reserved),join(migrations,lower));
    else writeFileSync(join(migrations,lower),"CREATE TABLE local_lower_number_probe(id INTEGER PRIMARY KEY);\n");
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target].sort());
    assert.deepEqual(await snapshot(tables),after);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target].sort());
    console.log(JSON.stringify({event:"crm.subscriptions.populated-d1-upgrade",result:"PASS",prior_migrations:prior.length,
      preserved_tables:existing.length,order_events:orderEvents.length,contract_events:contractEvents.length,
      four_new_tables:true,receipt_audit_preserved:true,foreign_key_check:true,reapply:true,
      lower_number_ledger:reserved?"actual_reserved_migration":"synthetic_ledger_probe_only",lower}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
