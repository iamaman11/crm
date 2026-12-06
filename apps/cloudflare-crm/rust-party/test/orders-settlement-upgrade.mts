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

type CommercialUpgradeSeed={
  party:Record<string,unknown>;account:Record<string,unknown>;
  pipeline:Record<string,unknown>;deal:Record<string,unknown>;catalogItem:Record<string,unknown>;
};

export async function verifyOrderSettlementUpgrade(cwd:string,sourceEvents:ReadonlyArray<Record<string,unknown>>,evidenceEvents:ReadonlyArray<Record<string,unknown>>,commercial:CommercialUpgradeSeed){
  const root=mkdtempSync(join(tmpdir(),"crm-556-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0079_order_settlement_evidence.sql";
  const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<=77).sort();
  assert.equal(names.length,76);
  mkdirSync(migrations);
  for(const name of names)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc"),workerName="crm-order-settlement-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
    workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
      database_id:"00000000-0000-4000-8000-000000000079",migrations_dir:"./migrations"}]}));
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
    assert.equal(sourceEvents.length,5);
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
    const fields=["tenant","order_id","version","order_version","action","source","source_reference","actor","request_id","idempotency_key","digest","state","event"];
    assert.equal(evidenceEvents.length,10);
    for(const event of evidenceEvents)await sql("INSERT INTO crm_order_settlement_events("+fields.join(",")+") VALUES("+fields.map(()=>"?").join(",")+")",...fields.map(name=>field(event,name)));
    assert.deepEqual(await sql("SELECT * FROM crm_order_settlement_events ORDER BY version"),evidenceEvents);
    const after=await snapshot();
    for(const name of ["crm_order_records","crm_order_events","crm_order_receipts"])assert.deepEqual(after[name],before[name],name);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id"))[0]?.n,10);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.order-settlement.populated-d1-upgrade",result:"PASS",prior_migrations:names.length,
      preserved_tables:tables.length,order_events:sourceEvents.length,evidence_events:evidenceEvents.length,receipt_and_audit:true,foreign_key_check:true}));

    // Continue on the same populated database to the exact frozen pre-W8D
    // schema. Seed existing owner records through their legacy D1 triggers.
    const commercialTarget="0085_sales_commercial_grants.sql";
    const preceding=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<85).sort();
    for(const name of preceding.filter(name=>![...names,target].includes(name)))
      copyFileSync(join(source,name),join(migrations,name));
    await worker.applyD1Migrations("DB");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),preceding);
    const insertLegacy=async(table:string,row:Record<string,unknown>)=>{
      assert.match(table,/^crm_[a-z0-9_]+$/);
      const columns=(await sql("PRAGMA table_info("+table+")")).map(value=>String(value.name))
        .filter(name=>Object.hasOwn(row,name));
      assert.ok(columns.length>0&&columns.every(name=>/^[a-z0-9_]+$/.test(name)));
      await sql("INSERT INTO "+table+"("+columns.join(",")+") VALUES("+columns.map(()=>"?").join(",")+")",
        ...columns.map(name=>field(row,name)));
    };
    await insertLegacy("crm_party_records",commercial.party);
    await insertLegacy("crm_account_records",commercial.account);
    await insertLegacy("crm_sales_pipeline_records",commercial.pipeline);
    await insertLegacy("crm_sales_deal_records",commercial.deal);
    await insertLegacy("crm_catalog_item_records",commercial.catalogItem);
    const legacyTables=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name")).map(row=>String(row.name));
    const legacyColumns=await Promise.all(legacyTables.map(async name=>{
      assert.match(name,/^crm_[a-z0-9_]+$/);
      const columns=(await sql("PRAGMA table_info("+name+")")).map(row=>String(row.name));
      assert.ok(columns.every(column=>/^[a-z0-9_]+$/.test(column)));
      return {name,columns};
    }));
    const legacySnapshot=async()=>Object.fromEntries(await Promise.all(legacyColumns.map(async({name,columns})=>
      [name,(await sql("SELECT "+columns.map(column=>'"'+column+'"').join(",")+" FROM "+name)).map(row=>JSON.stringify(row)).sort()] as const)));
    const legacyBefore=await legacySnapshot();
    for(const name of ["crm_sales_deal_records","crm_sales_deal_events","crm_sales_deal_receipts",
      "crm_sales_pipeline_records","crm_sales_pipeline_receipts","crm_catalog_item_versions",
      "crm_order_events","crm_order_settlement_events","crm_audit"])
      assert.ok((legacyBefore[name]?.length??0)>0,"Expected populated legacy table "+name);
    copyFileSync(join(source,commercialTarget),join(migrations,commercialTarget));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await legacySnapshot(),legacyBefore,"0085 must not rewrite old state, receipts or audit");
    assert.deepEqual(await sql("SELECT last_migration FROM crm_sales_pipeline_records"),[{last_migration:"[]"}]);
    assert.deepEqual(await sql("SELECT last_stage_checklist FROM crm_sales_deal_records"),[{last_stage_checklist:null}]);
    assert.deepEqual(await sql("SELECT close_classification,previous_pipeline_id,previous_catalog_version,completed_exit_checklist FROM crm_sales_deal_events"),
      [{close_classification:null,previous_pipeline_id:null,previous_catalog_version:null,completed_exit_checklist:null}]);
    const newTables=["crm_sales_quote_grant_events","crm_order_return_intent_events","crm_sales_partner_registration_events",
      "crm_sales_partner_grant_events","crm_sales_partner_program_events"];
    for(const name of newTables)assert.equal((await sql("SELECT COUNT(*) n FROM "+name))[0]?.n,0);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...preceding,commercialTarget]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await legacySnapshot(),legacyBefore);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.wave8-commercial.populated-d1-upgrade",result:"PASS",prior_migrations:preceding.length,
      preserved_tables:legacyTables.length,legacy_deal:true,legacy_catalog:true,legacy_settlement:true,receipts_audit:true,
      unknown_classification_preserved:true,new_tables:newTables.length,reapply:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
