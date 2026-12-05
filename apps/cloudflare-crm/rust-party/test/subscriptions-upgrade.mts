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

type DocumentSeed={
  events:ReadonlyArray<Record<string,unknown>>;templates:ReadonlyArray<Record<string,unknown>>;
  orderEvents:ReadonlyArray<Record<string,unknown>>;account:Record<string,unknown>;party:Record<string,unknown>;
};
type UsageSeed={
  events:ReadonlyArray<Record<string,unknown>>;plans:ReadonlyArray<Record<string,unknown>>;
  contracts:ReadonlyArray<Record<string,unknown>>;orders:ReadonlyArray<Record<string,unknown>>;
};
export async function verifySubscriptionsUpgrade(cwd:string,orderEvents:ReadonlyArray<Record<string,unknown>>,contractEvents:ReadonlyArray<Record<string,unknown>>,documentSeed:DocumentSeed,usageSeed:UsageSeed){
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
    // Upgrade the exact accepted F1 migration ledger before the separate
    // lower-number compatibility probe. Preserve existing rule versions,
    // requests, pending run intent, business events, receipts and audit.
    await sql("INSERT INTO crm_activity_automation_rules(tenant,id,version,trigger,trigger_kind,enabled,task_subject,assignee_email,due_after_seconds,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "tenant-a","legacy-f2-rule",1,"interaction_created","deal_created",1,"Legacy follow-up","native-a@example.test",3600,"legacy-f2-rule-key","a".repeat(64),"legacy-f2-rule-request","native-a@example.test");
    await sql("INSERT INTO crm_activity_automation_runs(tenant,rule_id,rule_version,source_event_id,source_type,source_id,source_version,task_id,task_intent,run_request_key,run_request_digest,status,requested_by,original_request_id,created_at_unix_millis) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "tenant-a","legacy-f2-rule",1,"legacy-f2-source-event","deal_created","legacy-f2-source",1,"legacy-f2-task",'{"subject":"Legacy follow-up"}',"legacy-f2-run-key","b".repeat(64),"pending","service:automation","legacy-f2-run-request",Date.now());
    const f2PriorTables=await tableNames();
    const oldColumns=Object.fromEntries(await Promise.all(f2PriorTables.map(async name=>[name,(await sql("PRAGMA table_info("+name+")")).map(row=>{
      assert.ok(typeof row.name==="string"&&/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(row.name));return '"'+row.name+'"';
    }).join(",")] as const)));
    const legacySnapshot=async()=>Object.fromEntries(await Promise.all(f2PriorTables.map(async name=>
      [name,(await sql("SELECT "+oldColumns[name]+" FROM "+name)).map(row=>JSON.stringify(row)).sort()] as const)));
    const f2Before=await legacySnapshot(),f2Target="0064_activity_automation_approvals.sql";
    assert.ok(names.includes(f2Target));
    copyFileSync(join(source,f2Target),join(migrations,f2Target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target,f2Target]);
    assert.deepEqual(await legacySnapshot(),f2Before);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    assert.equal((await sql("SELECT approval_mode FROM crm_activity_automation_rules WHERE tenant=? AND id=?","tenant-a","legacy-f2-rule"))[0]?.approval_mode,"none");
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_approval_gates"))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_approval_decisions"))[0]?.n,0);
    assert.equal((await tableNames()).length,f2PriorTables.length+2);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target,f2Target]);
    assert.deepEqual(await legacySnapshot(),f2Before);
    console.log(JSON.stringify({event:"crm.automation-approvals.populated-d1-upgrade",result:"PASS",prior_migrations:prior.length+1,preserved_tables:f2PriorTables.length,legacy_rule_run_receipts_audit:true,foreign_key_check:true,reapply:true}));
    const afterF2Tables=await tableNames(),afterF2=await snapshot(afterF2Tables);
    const f3Target="0065_commercial_documents.sql";
    assert.ok(names.includes(f3Target));
    copyFileSync(join(source,f3Target),join(migrations,f3Target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target,f2Target,f3Target]);
    assert.deepEqual(await snapshot(afterF2Tables),afterF2);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    const f3Tables=await tableNames();
    assert.equal(f3Tables.length,afterF2Tables.length+3);
    for(const table of f3Tables.filter(t=>!afterF2Tables.includes(t)))assert.equal((await sql("SELECT COUNT(*) n FROM "+table))[0]?.n,0);
    // Seed actual pre-0066 template + atomic receipt/audit; no fabricated document source.
    const legacyTemplate={id:"legacy-document-template",revision:1,kind:"payment_request",title:"Legacy invoice",issuer:{name:"Synthetic supplier",address:"",registration:"",payment_details:"TEST ONLY"},introduction:"",footer:""};
    await sql("INSERT INTO crm_document_templates(tenant,template_id,revision,kind,state,actor,request_id,idem_key,idem_digest,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
      "tenant-a",legacyTemplate.id,1,legacyTemplate.kind,JSON.stringify(legacyTemplate),"native-a@example.test","legacy-document-template-request","legacy-document-template-key","c".repeat(64),Date.now());
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_receipts"))[0]?.n,1);
    const afterF3=await snapshot(f3Tables);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(f3Tables),afterF3);
    assert.deepEqual(await ledger(),[...prior,target,f2Target,f3Target]);
    console.log(JSON.stringify({event:"crm.documents.populated-d1-upgrade",result:"PASS",prior_migrations:prior.length+2,preserved_tables:afterF2Tables.length,three_new_tables:true,foreign_key_check:true,reapply:true}));
    const draftTarget="0066_document_draft_revision.sql";
    assert.ok(names.includes(draftTarget));
    copyFileSync(join(source,draftTarget),join(migrations,draftTarget));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target,f2Target,f3Target,draftTarget]);
    assert.deepEqual(await snapshot(f3Tables),afterF3);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    // Populate the old 0066 schema with a real typed-owner synthetic invoice
    // and its original source. Only its isolated numbering starts at one,
    // because this fixture deliberately does not import unrelated documents.
    assert.ok(documentSeed.events.length>=3&&documentSeed.templates.length>0&&documentSeed.orderEvents.length>0);
    const copyRows=async(table:string,rows:ReadonlyArray<Record<string,unknown>>)=>{
      const fields=Object.keys(rows[0]??{});
      assert.ok(fields.length>0&&fields.every(name=>/^[a-z][a-z0-9_]*$/.test(name)));
      await append(table,fields,rows);
    };
    await copyRows("crm_party_records",[documentSeed.party]);
    await copyRows("crm_account_records",[documentSeed.account]);
    if(documentSeed.orderEvents[0]?.order_id!==orderEvents[0]?.order_id)
      await copyRows("crm_order_events",documentSeed.orderEvents);
    await copyRows("crm_document_templates",documentSeed.templates);
    const legacyNumber="INV-00000001";
    for(const row of documentSeed.events){
      assert.ok(row.status==="draft"||row.status==="issued"||row.status==="void");
      if(row.sequence===null){
        await copyRows("crm_document_events",[row]);
        continue;
      }
      assert.ok(typeof row.state==="string"&&typeof row.number==="string"&&typeof row.sequence==="number");
      const state=JSON.parse(row.state) as {number:string;sequence:number;issued_html:string};
      assert.equal(state.number,row.number);
      assert.ok(typeof state.issued_html==="string"&&state.issued_html.includes(row.number));
      state.issued_html=state.issued_html.replaceAll(row.number,legacyNumber);
      state.number=legacyNumber;state.sequence=1;
      await copyRows("crm_document_events",[{...row,number:legacyNumber,sequence:1,state:JSON.stringify(state)}]);
    }
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_events"))[0]?.n,documentSeed.events.length);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_events WHERE action='issue'"))[0]?.n,1);
    const beforeF31=await snapshot(f3Tables);
    const f31Target="0067_document_draft_cancellation.sql";
    assert.ok(names.includes(f31Target));
    copyFileSync(join(source,f31Target),join(migrations,f31Target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,target,f2Target,f3Target,draftTarget,f31Target]);
    assert.deepEqual(await tableNames(),f3Tables);
    assert.deepEqual(await snapshot(f3Tables),beforeF31);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(f3Tables),beforeF31);
    console.log(JSON.stringify({event:"crm.documents.f31.populated-d1-upgrade",result:"PASS",preserved_tables:f3Tables.length,document_events:documentSeed.events.length,issued_html_receipts_audit_preserved:true,foreign_key_check:true,reapply:true}));
    if(reserved)copyFileSync(join(source,reserved),join(migrations,lower));
    else writeFileSync(join(migrations,lower),"CREATE TABLE local_lower_number_probe(id INTEGER PRIMARY KEY);\n");
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target,f2Target,f3Target,draftTarget,f31Target].sort());
    assert.deepEqual(await snapshot(f3Tables),beforeF31);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await ledger(),[...prior,lower,target,f2Target,f3Target,draftTarget,f31Target].sort());
    console.log(JSON.stringify({event:"crm.subscriptions.populated-d1-upgrade",result:"PASS",prior_migrations:prior.length,
      preserved_tables:existing.length,order_events:orderEvents.length,contract_events:contractEvents.length,
      four_new_tables:true,receipt_audit_preserved:true,foreign_key_check:true,reapply:true,
      lower_number_ledger:reserved?"actual_reserved_migration":"synthetic_ledger_probe_only",lower}));

    // Upgrade the populated F1 ledger to explicit Case usage. Preserve all
    // old snapshots, request keys, receipt identities and audit rows.
    for(const row of usageSeed.orders){
      if(!(await sql("SELECT 1 FROM crm_order_events WHERE tenant=? AND order_id=? AND version=?",field(row,"tenant"),field(row,"order_id"),field(row,"version"))).length)
        await copyRows("crm_order_events",[row]);
    }
    for(const row of usageSeed.contracts){
      if(!(await sql("SELECT 1 FROM crm_contract_events WHERE tenant=? AND contract_id=? AND version=?",field(row,"tenant"),field(row,"contract_id"),field(row,"version"))).length)
        await copyRows("crm_contract_events",[row]);
    }
    await copyRows("crm_subscription_plan_revisions",usageSeed.plans);
    // The supplied old events all observed the same executed contract head;
    // a later termination is intentionally excluded from this old ledger.
    assert.equal(usageSeed.events.length,9);
    await copyRows("crm_subscription_events",usageSeed.events);
    for(const name of names.filter(n=>Number(n.slice(0,4))>=68&&Number(n.slice(0,4))<=69))
      copyFileSync(join(source,name),join(migrations,name));
    await worker.applyD1Migrations("DB");
    const pre0070Tables=await tableNames();
    const stableTables=pre0070Tables.filter(name=>name!=="crm_subscription_events");
    const before0070=await snapshot(stableTables);
    const beforeEvents=await sql("SELECT * FROM crm_subscription_events ORDER BY tenant,subscription_id,version");
    const target0070="0070_service_case_usage.sql";
    assert.ok(names.includes(target0070));
    copyFileSync(join(source,target0070),join(migrations,target0070));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await tableNames(),pre0070Tables);
    assert.deepEqual(await snapshot(stableTables),before0070);
    const afterEvents=await sql("SELECT * FROM crm_subscription_events ORDER BY tenant,subscription_id,version");
    assert.deepEqual(afterEvents.map(({usage_case_id,...row})=>{assert.equal(usage_case_id,null);return row;}),beforeEvents);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    assert.ok((await ledger()).includes(target0070));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(stableTables),before0070);
    assert.deepEqual(await sql("SELECT * FROM crm_subscription_events ORDER BY tenant,subscription_id,version"),afterEvents);
    console.log(JSON.stringify({event:"crm.service.usage.populated-d1-upgrade",result:"PASS",preserved_tables:pre0070Tables.length,legacy_events:beforeEvents.length,receipt_audit_preserved:true,foreign_key_check:true,reapply:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
