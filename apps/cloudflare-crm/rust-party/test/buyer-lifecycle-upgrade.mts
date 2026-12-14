// Apply 0086 over a populated, exact pre-0086 D1 and prove W8 owner history is untouched.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

type Seed={
  tenant:Record<string,unknown>;
  quoteUser:Record<string,unknown>;
  parties:ReadonlyArray<Record<string,unknown>>;
  accounts:ReadonlyArray<Record<string,unknown>>;
  deal:Record<string,unknown>;
  pipeline:Record<string,unknown>;
  quoteGrantId:string;
  quoteGrantEvents:ReadonlyArray<Record<string,unknown>>;
  partnerGrantId:string;
  partnerGrantEvents:ReadonlyArray<Record<string,unknown>>;
  orderEvents:ReadonlyArray<Record<string,unknown>>;
  settlementEvents:ReadonlyArray<Record<string,unknown>>;
  returnIntentEvents:ReadonlyArray<Record<string,unknown>>;
  documentTemplates:ReadonlyArray<Record<string,unknown>>;
  documentEvents:ReadonlyArray<Record<string,unknown>>;
};

export async function verifyBuyerLifecycleUpgrade(cwd:string,seed:Seed){
  const root=mkdtempSync(join(tmpdir(),"crm-buyer-lifecycle-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0086_buyer_lifecycle.sql";
  const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<=85).sort();
  assert.ok(names.length>=80);
  assert.equal(names.at(-1),"0085_sales_commercial_grants.sql");
  mkdirSync(migrations);
  for(const name of names)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc"),workerName="crm-buyer-lifecycle-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
    workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
      database_id:"00000000-0000-4000-8000-000000000086",migrations_dir:"./migrations"}]}));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:Binding[])=>{
      const statement=db.prepare(query);const result=await (values.length?statement.bind(...values):statement).all();
      assert.equal(result.success,true,query);return result.results.map(row=>({...row}));
    };
    const field=(row:Record<string,unknown>,name:string):Binding=>{
      const value=row[name];
      assert.ok(value===null||typeof value==="string"||typeof value==="number"||typeof value==="bigint",name);
      return typeof value==="bigint"?value.toString():value as Binding;
    };
    const insert=async(table:string,row:Record<string,unknown>)=>{
      assert.match(table,/^crm_[a-z0-9_]+$/);
      const columns=(await sql("PRAGMA table_info("+table+")")).map(value=>String(value.name))
        .filter(name=>Object.hasOwn(row,name));
      assert.ok(columns.length>0,"No compatible columns for "+table);
      await sql("INSERT INTO "+table+"("+columns.join(",")+") VALUES("+columns.map(()=>"?").join(",")+")",
        ...columns.map(name=>field(row,name)));
    };
    const insertAll=async(table:string,rows:ReadonlyArray<Record<string,unknown>>)=>{
      for(const row of rows)await insert(table,row);
    };
    const suspended:Array<{name:string;definition:string}>=[];
    const suspend=async(name:string)=>{
      assert.match(name,/^[a-z0-9_]+$/);
      const rows=await sql("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",name);
      assert.equal(rows.length,1,"Expected exact pre-0086 trigger "+name);
      const definition=String(rows[0]?.sql??"");
      assert.ok(definition.startsWith("CREATE TRIGGER "+name));
      await sql("DROP TRIGGER "+name);
      suspended.push({name,definition});
    };
    const restore=async()=>{
      for(const item of [...suspended].reverse())await sql(item.definition);
      suspended.length=0;
    };

    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names);
    assert.ok(seed.quoteGrantEvents.length>0&&seed.partnerGrantEvents.length>0);
    assert.ok(seed.orderEvents.length>0&&seed.settlementEvents.length>0&&seed.returnIntentEvents.length>0);
    assert.ok(seed.documentTemplates.length>0&&seed.documentEvents.length>0);

    // Keep the original receipt/audit after-triggers active. Only suspend
    // pre-0086 guards while loading already-validated historical owner rows;
    // restore their exact SQL before the actual migration is applied.
    for(const name of [
      "crm_sales_quote_grant_guard",
      "crm_sales_partner_grant_guard",
      "crm_sales_partner_grant_program_guard",
      "crm_order_event_guard",
      "crm_order_settlement_insert_guard",
      "crm_order_refund_evidence_link_guard",
      "crm_order_return_intent_guard",
      "crm_document_template_guard",
      "crm_document_event_guard"
    ])await suspend(name);

    try{
      await insert("crm_tenants",seed.tenant);
      await insert("crm_users",seed.quoteUser);
      await insertAll("crm_party_records",seed.parties);
      await insertAll("crm_account_records",seed.accounts);
      // The legacy Deal's exact pipeline/stage catalog is part of its pre-0086
      // source state. Restore that catalog before the existing create guard sees the Deal.
      await insert("crm_sales_pipeline_records",seed.pipeline);
      await insert("crm_sales_deal_records",seed.deal);
      await insertAll("crm_sales_quote_grant_events",seed.quoteGrantEvents);
      await insertAll("crm_sales_partner_grant_events",seed.partnerGrantEvents);
      // The order event owner recreates the authoritative order head and
      // receipt for every historical version using its unchanged AFTER triggers.
      await insertAll("crm_order_events",seed.orderEvents);
      await insertAll("crm_order_settlement_events",seed.settlementEvents);
      await insertAll("crm_order_return_intent_events",seed.returnIntentEvents);
      await insertAll("crm_document_templates",seed.documentTemplates);
      await insertAll("crm_document_events",seed.documentEvents);
    }finally{
      await restore();
    }

    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_sales_quote_grant_events"))[0]?.n),seed.quoteGrantEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_sales_partner_grant_events"))[0]?.n),seed.partnerGrantEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_order_events"))[0]?.n),seed.orderEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_order_receipts"))[0]?.n),seed.orderEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_order_settlement_events"))[0]?.n),seed.settlementEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_order_return_intent_events"))[0]?.n),seed.returnIntentEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_document_templates"))[0]?.n),seed.documentTemplates.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_document_events"))[0]?.n),seed.documentEvents.length);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_document_receipts"))[0]?.n),
      seed.documentTemplates.length+seed.documentEvents.length);

    const legacyTables=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name"))
      .map(row=>String(row.name));
    const snapshot=async()=>Object.fromEntries(await Promise.all(legacyTables.map(async name=>{
      assert.match(name,/^crm_[a-z0-9_]+$/);
      return [name,(await sql("SELECT * FROM "+name)).map(row=>JSON.stringify(row,(_key,item)=>typeof item==="bigint"?item.toString():item)).sort()] as const;
    })));
    const before=await snapshot();

    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...names,target]);
    assert.deepEqual(await snapshot(),before,"0086 must preserve every populated pre-existing CRM table, receipt and audit row");
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_sales_buyer_authority WHERE grant_id=?",seed.quoteGrantId))[0]?.n),1,
      "A still-active W8 member grant remains visible through the new buyer authority view");
    for(const name of ["crm_sales_buyer_declines","crm_document_artifact_policy_events","crm_document_delivery_events","crm_order_financial_reconciliation_events"])
      assert.equal(Number((await sql("SELECT COUNT(*) n FROM "+name))[0]?.n),0);
    for(const name of ["crm_sales_quote_grant_guard","crm_sales_partner_grant_guard"])
      assert.equal((await sql("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name=?",name))[0]?.n,1);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);

    await worker.applyD1Migrations("DB");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...names,target]);
    assert.deepEqual(await snapshot(),before,"Reapplying the migration must be a no-op");
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.buyer-lifecycle.populated-d1-upgrade",result:"PASS",prior_migrations:names.length,
      quote_grants:seed.quoteGrantEvents.length,partner_grants:seed.partnerGrantEvents.length,
      order_events:seed.orderEvents.length,settlement_events:seed.settlementEvents.length,
      return_intents:seed.returnIntentEvents.length,document_templates:seed.documentTemplates.length,
      document_events:seed.documentEvents.length,receipts_and_audit:true,reapply:true,foreign_key_check:true}));

    // W10B: extend this already-populated original-owner upgrade fixture
    // through the complete frozen W9 ledger, then apply only reserved 0091.
    const frozenNames=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<=89).sort();
    assert.equal(frozenNames.length,87,"exact frozen W9 migration count");
    assert.ok(frozenNames.at(-1)?.startsWith("0089_"));
    for(const name of frozenNames.filter(name=>![...names,target].includes(name)))
      copyFileSync(join(source,name),join(migrations,name));
    await worker.applyD1Migrations("DB");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),frozenNames);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);

    // Reproduce two pre-0091 template revisions through the original SQL
    // guards and receipt/audit triggers, without inventing overwritten text.
    const tenant=String(seed.tenant.id),actor="w10b-upgrade-admin@example.test",templateId="w10b-upgrade-template";
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?, 'admin',1)",actor,tenant);
    await sql(`INSERT INTO crm_message_templates(tenant,template_id,channel,locale,title,subject,body,enabled,version,actor_identity,request_id,idem_key,command_digest)
      VALUES(?,?,'email','pl-PL','Historical','Subject v1','Body v1',1,1,?,?,?,?)`,tenant,templateId,actor,
      "w10b-template-v1","w10b-template-v1","1".repeat(64));
    await sql(`UPDATE crm_message_templates SET title='Current',subject='Subject v2',body='Body v2',version=2,
      actor_identity=?,request_id=?,idem_key=?,command_digest=? WHERE tenant=? AND template_id=? AND version=1`,
      actor,"w10b-template-v2","w10b-template-v2","2".repeat(64),tenant,templateId);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_message_composition_receipts WHERE tenant=?",tenant))[0]?.n,2);
    const pre091Tables=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name")).map(row=>String(row.name));
    // SQLite quote() preserves exact integer and text values (including
    // nanosecond timestamps) before crossing D1's JS-number boundary.
    const exactSnapshot=async()=>Object.fromEntries(await Promise.all(pre091Tables.map(async name=>{
      assert.match(name,/^crm_[a-z0-9_]+$/);
      const columns=(await sql("PRAGMA table_info("+name+")")).map(row=>String(row.name));
      const projection=columns.map(column=>{
        assert.match(column,/^[a-zA-Z0-9_]+$/);
        return 'quote("'+column+'") AS "'+column+'"';
      }).join(",");
      return [name,(await sql("SELECT "+projection+" FROM "+name)).map(row=>JSON.stringify(row)).sort()] as const;
    })));
    const prior091=await exactSnapshot();
    const growthMigration="0091_wave10_sales_growth.sql";
    copyFileSync(join(source,growthMigration),join(migrations,growthMigration));
    await worker.applyD1Migrations("DB");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...frozenNames,growthMigration]);
    assert.deepEqual(await exactSnapshot(),prior091,"0091 must preserve every original owner table, receipt and audit exactly");
    const versionRows=()=>sql("SELECT version,title,subject,body,enabled,request_id FROM crm_message_template_versions WHERE tenant=? AND template_id=? ORDER BY version",tenant,templateId);
    const migrated=[{version:2,title:"Current",subject:"Subject v2",body:"Body v2",enabled:1,request_id:"w10b-template-v2"}];
    assert.deepEqual(await versionRows(),migrated,"Only the real current pre-0091 template can be backfilled");
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await exactSnapshot(),prior091);
    assert.deepEqual(await versionRows(),migrated);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...frozenNames,growthMigration]);

    await sql(`UPDATE crm_message_templates SET title='Next',subject='Subject v3',body='Body v3',version=3,
      actor_identity=?,request_id=?,idem_key=?,command_digest=? WHERE tenant=? AND template_id=? AND version=2`,
      actor,"w10b-template-v3","w10b-template-v3","3".repeat(64),tenant,templateId);
    const retained=[...migrated,{version:3,title:"Next",subject:"Subject v3",body:"Body v3",enabled:1,request_id:"w10b-template-v3"}];
    assert.deepEqual(await versionRows(),retained);
    assert.deepEqual(await sql("SELECT version FROM crm_message_template_available_versions WHERE tenant=? AND template_id=? ORDER BY version",tenant,templateId),[{version:2},{version:3}]);
    await assert.rejects(()=>sql("UPDATE crm_message_template_versions SET body='rewritten' WHERE tenant=? AND template_id=? AND version=2",tenant,templateId),/IMMUTABLE/);
    await assert.rejects(()=>sql("DELETE FROM crm_message_template_versions WHERE tenant=? AND template_id=? AND version=2",tenant,templateId),/RETAINED/);
    await sql(`UPDATE crm_message_templates SET enabled=0,version=4,actor_identity=?,request_id=?,idem_key=?,command_digest=?
      WHERE tenant=? AND template_id=? AND version=3`,actor,"w10b-template-v4","w10b-template-v4","4".repeat(64),tenant,templateId);
    assert.deepEqual(await sql("SELECT version FROM crm_message_template_available_versions WHERE tenant=? AND template_id=?",tenant,templateId),[]);
    assert.deepEqual((await versionRows()).slice(0,2),retained);
    assert.equal((await versionRows()).length,3);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.wave10.sales-growth.populated-d1-upgrade",result:"PASS",prior_migrations:frozenNames.length,
      preserved_tables:pre091Tables.length,exact_sql_values:true,commercial_history:true,receipt_audit:true,backfill_current_only:true,
      template_revisions:true,disabled_template_fence:true,immutable:true,reapply:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
