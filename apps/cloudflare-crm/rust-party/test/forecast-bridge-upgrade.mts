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

export async function verifyForecastBridgeUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-574-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0093_wave10_analytics_integration.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")&&(name===target||Number(name.slice(0,4))<=89)).sort();
  const index=names.indexOf(target);
  assert.equal(names[index-1]?.slice(0,4),"0089");
  mkdirSync(migrations);
  for(const name of names.slice(0,index))copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc");
  const workerName="crm-forecast-bridge-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({
    name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:"crm-forecast-bridge-upgrade-local",
      database_id:"00000000-0000-4000-8000-000000000093",migrations_dir:"./migrations"}],
  }));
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
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index));
    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Upgrade'),('b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('admin@upgrade.test','t','admin',1),('viewer@upgrade.test','t','viewer',1),('foreign@upgrade.test','b','admin',1)");
    const actor="admin@upgrade.test";
    const quota={quota_id:"quota",name:"Upgrade quota",scope:"tenant",pipeline_id:null,
      period:{start_date:{year:2026,month:1,day:1},end_date:{year:2026,month:12,day:31},time_zone:"UTC",cadence:"custom",start_unix_nanos:"1767225600000000000",end_exclusive_unix_nanos:"1798761600000000000"},
      currency_code:"EUR",target_minor_units:"1000",published:true,archived:false,revision_reason:"upgrade",revision_at_unix_nanos:"1",version:1};
    await sql("INSERT INTO crm_sales_quota_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor) VALUES('t','quota',?,1,'quota-key-1','digest','quota-request-1',?)",JSON.stringify(quota),actor);
    const revised={...quota,version:2,target_minor_units:"2000"};
    await sql("UPDATE crm_sales_quota_records SET state=?,version=2,idem_key='quota-key-2',request_id='quota-request-2' WHERE tenant='t' AND id='quota'",JSON.stringify(revised));
    const report={report_id:"report",name:"Frozen report",quota,captured_at:"10",captured_by:actor,event_sequence:"0",formula_version:1,
      actuals:{gross:"0",reversals:"0",net:"0",remaining:"1000",attainment:"0",won_count:0,lost_count:0,reversal_count:0,missing_amount_count:0,unknown_history_count:0,unallocated_count:0},
      forecast:{open:"1000",weighted:"5000000",open_coverage:"10000",weighted_coverage:"5000",included_count:1,unallocated_count:0,undated_count:0,omitted_count:0,missing_amount_count:0,other_currency_count:0,buckets:[{category:"commit",count:1,open:"1000",weighted:"5000000"}]},actual_candidate_count:0};
    await sql("INSERT INTO crm_sales_performance_reports VALUES('t','report','quota',1,?,'report-key','digest','report-request',?)",JSON.stringify(report),actor);
    await sql("INSERT INTO crm_sales_performance_forecast_sources VALUES('t','report','deal',?)",JSON.stringify({deal_id:"deal",deal_version:1,pipeline_id:"pipeline",expected_close_date:{year:2026,month:6,day:15},amount:{minor_units:"1000",currency_code:"EUR"},probability_basis_points:5000,probability_source:"manual",category:"commit",credited_actor:null,credited_team:null,credited_territory:null,disposition:"included"}));
    const tables=["crm_tenants","crm_users","crm_sales_quota_records","crm_sales_quota_revisions","crm_sales_quota_receipts","crm_sales_performance_reports","crm_sales_performance_forecast_sources","crm_audit"];
    const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,await sql("SELECT * FROM "+table+" ORDER BY rowid")] as const)));
    const before=await snapshot();
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index+1));
    assert.deepEqual(await sql("SELECT * FROM crm_sales_performance_bridge_context"),[]);
    assert.deepEqual(await sql("SELECT * FROM crm_sales_performance_recipient_revocations"),[]);
    await assert.rejects(sql("INSERT INTO crm_sales_performance_recipient_revocations VALUES(?,?,?,?,?,?,?,?)","t","report","viewer@upgrade.test","legacy shared",actor,"revoke-request","revoke-key","a".repeat(64)));
    const context=JSON.stringify({deal_id:"outside",deal_version:2,pipeline_id:"pipeline",stage_id:"stage",expected_close_date:{year:2027,month:1,day:1},amount:{minor_units:"1000",currency_code:"EUR"},probability_basis_points:5000,probability_source:"manual",category:"commit",credited_actor:null,credited_team:null,credited_territory:null,disposition:"outside_period"});
    await sql("INSERT INTO crm_sales_performance_bridge_context VALUES('t','report','outside',?)",context);
    await assert.rejects(sql("INSERT INTO crm_sales_performance_bridge_context VALUES('b','report','outside',?)",context));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual(await sql("SELECT state FROM crm_sales_performance_bridge_context"),[{state:context}]);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.forecast-bridge.populated-d1-upgrade",result:"PASS",prior_migrations:index,
      preserved_tables:tables.length,old_report_unchanged:true,reapply:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
