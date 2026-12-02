// An isolated workerd D1 with the exact base migrations, then the reserved
// migration on the SAME database. No CRM binding, account or remote resources.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyContractsUpgrade(cwd:string,sourceEvents:ReadonlyArray<Record<string,unknown>>,contractEvent:Record<string,unknown>){
  const root=mkdtempSync(join(tmpdir(),"crm-547-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0059_contracts_lifecycle.sql";
  const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<=57).sort();
  assert.equal(names.length,57);
  mkdirSync(migrations);
  for(const name of names)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc"),workerName="crm-contracts-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
    workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
      database_id:"00000000-0000-4000-8000-000000000059",migrations_dir:"./migrations"}]}));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:Binding[])=>{
      const statement=db.prepare(query);const result=await (values.length?statement.bind(...values):statement).all();
      assert.equal(result.success,true);return result.results.map(row=>({...row}));
    };
    const field=(row:Record<string,unknown>,name:string):Binding=>{
      const value=row[name];assert.ok(value===null||typeof value==="string"||typeof value==="number",name);return value;
    };
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names);
    await sql("INSERT INTO crm_tenants(id,name) VALUES('tenant-a','Upgrade'),('tenant-b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('native-a@example.test','tenant-a','admin',1),('viewer@upgrade.test','tenant-a','viewer',1),('foreign@upgrade.test','tenant-b','admin',1)");
    const orderFields=["tenant","order_id","version","action","actor","request_id","occurred_at_unix_nanos","quote_id","quote_revision","account_id","quote_snapshot","snapshot","idempotency_key","idempotency_digest"];
    assert.ok(sourceEvents.length>1);
    for(const event of sourceEvents)await sql("INSERT INTO crm_order_events("+orderFields.join(",")+") VALUES("+orderFields.map(()=>"?").join(",")+")",...orderFields.map(name=>field(event,name)));
    const tables=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name")).map(row=>row.name);
    const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async name=>{
      assert.ok(typeof name==="string"&&/^crm_[a-z0-9_]+$/.test(name));
      const rows=await sql("SELECT * FROM "+name);
      return [name,rows.map(row=>JSON.stringify(row)).sort()] as const;
    })));
    const before=await snapshot();
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_events"))[0]?.n,sourceEvents.length);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_receipts"))[0]?.n,sourceEvents.length);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE action LIKE 'orders.%'"))[0]?.n,sourceEvents.length);
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...names,target]);
    const contractFields=["tenant","contract_id","version","order_id","order_version","account_id","quote_id","quote_revision","action","actor","request_id","occurred_at","snapshot","idempotency_key","idempotency_digest"];
    await sql("INSERT INTO crm_contract_events("+contractFields.join(",")+") VALUES("+contractFields.map(()=>"?").join(",")+")",...contractFields.map(name=>field(contractEvent,name)));
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_contract_receipts"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE action='contracts.create'"))[0]?.n,1);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.contracts.populated-d1-upgrade",result:"PASS",prior_migrations:names.length,
      preserved_tables:tables.length,order_events:sourceEvents.length,receipt_and_audit:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
