// Workerd D1 populated-upgrade proof for Customer Success renewal coordination.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyCustomerSuccessRenewalUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-cs-renewal-upgrade-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0061_customer_success_renewal_coordination.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")&&
    (name===target||Number(name.slice(0,4))<=57)).sort();
  const index=names.indexOf(target);
  assert.equal(index,57,"0061 proof must use exactly frozen migrations 0001–0057");
  mkdirSync(migrations);
  for(const name of names.slice(0,index))copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc");
  const workerName="crm-customer-success-renewal-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({
    name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:"crm-customer-success-renewal-upgrade-local",
      database_id:"00000000-0000-4000-8000-000000000061",migrations_dir:"./migrations"}],
  }));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:Binding[])=>{
      const statement=db.prepare(query);
      const result=await (values.length?statement.bind(...values):statement).all();
      assert.equal(result.success,true);
      return result.results.map(row=>({...row}));
    };
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index));

    const tenant="t",accountId="account",planId="plan",actor="admin@renewal-upgrade.test";
    const snapshotId="health-1",reviewId="review-1",playbookId="playbook-1";
    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Upgrade'),('foreign','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",actor,tenant,"admin");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('viewer@renewal-upgrade.test','t','viewer',1)");

    const planState={
      plan_id:planId,account_id:accountId,account_version:1,name:"Preserved plan",
      desired_outcome:"Retain the customer",owner_identity:actor,status:"draft",
      renewal_date_epoch_days:20000,renewal_stage:"review",renewal_risk:"none",
      renewal_blockers:[],renewal_next_action:"Confirm the renewal",
      version:1,created_at_unix_nanos:100,updated_at_unix_nanos:100,
    };
    await sql(`INSERT INTO crm_customer_success_plans
      (tenant,id,account_id,account_version,name,desired_outcome,owner_identity,status,
       renewal_date_epoch_days,renewal_stage,renewal_risk,renewal_blockers,renewal_next_action,
       version,state,created_at,updated_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      tenant,planId,accountId,1,planState.name,planState.desired_outcome,actor,"draft",
      20000,"review","none","[]",planState.renewal_next_action,1,JSON.stringify(planState),
      100,100,"cs-upgrade-plan-create","a".repeat(64),"cs-upgrade-plan-create",actor);

    const healthInputs={account:{account_id:accountId,version:1},plan:{plan_id:planId}};
    const healthState={
      snapshot_id:snapshotId,account_id:accountId,plan_id:planId,rubric_version:"cs-health-v1",
      status:"complete",score:80,band:"healthy",healthy_threshold:80,watch_threshold:60,
      version:1,created_at_unix_nanos:150,
    };
    await sql(`INSERT INTO crm_customer_success_health_snapshots
      (tenant,id,account_id,plan_id,rubric_version,status,score,band,healthy_threshold,
       watch_threshold,inputs,state,version,created_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      tenant,snapshotId,accountId,planId,"cs-health-v1","complete",80,"healthy",80,60,
      JSON.stringify(healthInputs),JSON.stringify(healthState),1,150,
      "cs-upgrade-health","b".repeat(64),"cs-upgrade-health",actor);

    const reviewState={review_id:reviewId,account_id:accountId,account_version:1,version:1,summary:"Preserved review"};
    await sql(`INSERT INTO crm_customer_success_review_versions
      (tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,'customer_review',?,?,1,1,?,?,?,?,?,?)`,
      tenant,reviewId,accountId,JSON.stringify(reviewState),160,
      "cs-upgrade-review","c".repeat(64),"cs-upgrade-review",actor);
    const playbookState={
      playbook_id:playbookId,account_id:accountId,account_version:1,version:1,
      approved_by:actor,score_at_or_below:40,
    };
    await sql(`INSERT INTO crm_customer_success_review_versions
      (tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,'risk_playbook',?,?,1,1,?,?,?,?,?,?)`,
      tenant,playbookId,accountId,JSON.stringify(playbookState),170,
      "cs-upgrade-playbook","d".repeat(64),"cs-upgrade-playbook",actor);
    const riskState={
      account_id:accountId,playbook_id:playbookId,playbook_version:1,
      snapshot_id:snapshotId,previous_snapshot_id:null,snapshot_score:80,
      score_at_or_below:40,decision:"below_threshold",task_id:null,
    };
    await sql(`INSERT INTO crm_customer_success_risk_evaluations
      (tenant,account_id,playbook_id,playbook_version,snapshot_id,previous_snapshot_id,
       decision,task_id,task_version,state,idem_key,idem_digest,request_id,actor,occurred_at)
      VALUES(?,?,?,?,?,NULL,'below_threshold',NULL,NULL,?,?,?,?,?,180)`,
      tenant,accountId,playbookId,1,snapshotId,JSON.stringify(riskState),
      "cs-upgrade-risk","e".repeat(64),"cs-upgrade-risk",actor);

    const existingTables=(await sql(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_customer_success_%' ORDER BY name",
    )).map(row=>String(row.name));
    const preservedTables=[...existingTables,"crm_audit"];
    const snapshot=async()=>Object.fromEntries(await Promise.all(preservedTables.map(async table=>
      [table,await sql("SELECT * FROM "+table+" ORDER BY rowid")] as const)));
    const before=await snapshot();
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before,
      "0061 must preserve all existing Customer Success rows, receipts, history and audit");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index+1));

    const activePlanState={...planState,status:"active",version:2,updated_at_unix_nanos:200};
    await sql(`UPDATE crm_customer_success_plans SET status='active',version=2,state=?,updated_at=200,
      idem_key=?,idem_digest=?,request_id=? WHERE tenant=? AND id=?`,
      JSON.stringify(activePlanState),"cs-upgrade-plan-activate","f".repeat(64),
      "cs-upgrade-plan-activate",tenant,planId);

    const insertRecord=async({
      id,kind="renewal",sourceKind="manual",sourceId="manual-source",sourceVersion=1,
      periodStart=19900,periodEnd=19950,dueDate=20000,decision="open",reason=null,evidence=null,
      supersedes=null,owner=actor,planVersion=2,idemKey="cs-renewal-create",requestId="cs-renewal-create",
      commercialPeriod,
    }:{
      id:string;kind?:string;sourceKind?:string;sourceId?:string;sourceVersion?:number;
      periodStart?:number;periodEnd?:number;dueDate?:number;decision?:string;
      reason?:string|null;evidence?:string|null;supersedes?:string|null;owner?:string;
      planVersion?:number;idemKey?:string;requestId?:string;
      commercialPeriod?:{subscription_id:string;subscription_version:number;contract_id:string;
        contract_version:number;contract_revision:number;line_index:number;
        start_unix_nanos:bigint;end_unix_nanos:bigint};
    })=>{
      const state={
        record_id:id,plan_id:planId,account_id:accountId,account_version:1,plan_version:planVersion,
        opportunity_kind:kind,source_kind:sourceKind,source_id:sourceId,source_version:sourceVersion,
        period_start_epoch_day:periodStart,period_end_epoch_day:periodEnd,due_date_epoch_day:dueDate,
        owner_identity:owner,decision,next_action:"Confirm renewal",reason,evidence,
        linked_deal_snapshot:null,supersedes_record_id:supersedes,version:1,
        created_at_unix_nanos:300,updated_at_unix_nanos:300,
      };
      const serialized=JSON.stringify(commercialPeriod?{...state,commercial_period:commercialPeriod}:state,
        (_key,value)=>typeof value==="bigint"?"__nanos__"+value.toString():value)
        .replace(/"__nanos__(\d+)"/g,"$1");
      await sql(`INSERT INTO crm_customer_success_renewal_records
        (tenant,id,plan_id,account_id,account_version,plan_version,opportunity_kind,source_kind,
         source_id,source_version,period_start_epoch_day,period_end_epoch_day,due_date_epoch_day,
         owner_identity,decision,next_action,reason,evidence,linked_deal_id,linked_deal_version,
         linked_deal_status_snapshot,linked_deal_updated_at,supersedes_record_id,version,state,
         created_at,updated_at,idem_key,idem_digest,request_id,actor)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        tenant,id,planId,accountId,1,planVersion,kind,sourceKind,sourceId,sourceVersion,
        periodStart,periodEnd,dueDate,owner,decision,state.next_action,reason,evidence,
        null,null,null,null,supersedes,1,serialized,300,300,idemKey,
        "1".repeat(64),requestId,actor);
      return state;
    };

    const recordId="renewal-"+"a".repeat(64);
    const recordState=await insertRecord({
      id:recordId,sourceKind:"health_snapshot",sourceId:snapshotId,sourceVersion:1,
      idemKey:"cs-renewal-create",requestId:"cs-renewal-create",
    });
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=?",tenant,recordId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_receipts WHERE tenant=? AND resource_id=?",tenant,recordId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_success.renewal.create'",tenant,recordId))[0]?.n,1);

    await sql(`INSERT INTO crm_customer_success_renewal_receipts
      (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id,created_at,actor)
      VALUES(?,?,?,'renewal_coordination',?,1,?,?,400,?)`,
      tenant,"cs-renewal-alias","2".repeat(64),recordId,JSON.stringify(recordState),"cs-renewal-create",actor);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=?",tenant,recordId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_receipts WHERE tenant=? AND resource_id=?",tenant,recordId))[0]?.n,2);

    await insertRecord({id:"renewal-"+"b".repeat(64),kind:"expansion",sourceKind:"customer_review",
      sourceId:reviewId,sourceVersion:1,dueDate:20002,idemKey:"cs-renewal-review",requestId:"cs-renewal-review"});
    await insertRecord({id:"renewal-"+"c".repeat(64),kind:"expansion",sourceKind:"risk_evaluation",
      sourceId:playbookId+":"+snapshotId,sourceVersion:1,dueDate:20003,
      idemKey:"cs-renewal-risk",requestId:"cs-renewal-risk"});
    const oldId="renewal-"+"d".repeat(64);
    await insertRecord({id:oldId,sourceId:"manual-old",idemKey:"cs-renewal-old",requestId:"cs-renewal-old"});
    await insertRecord({id:"renewal-"+"e".repeat(64),sourceId:"manual-new",supersedes:oldId,
      idemKey:"cs-renewal-new",requestId:"cs-renewal-new"});
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_records WHERE tenant=? AND supersedes_record_id=?",tenant,oldId))[0]?.n,1);

    await assert.rejects(()=>insertRecord({id:"renewal-"+"f".repeat(64),sourceKind:"health_snapshot",
      sourceId:snapshotId,sourceVersion:1,idemKey:"cs-renewal-duplicate",requestId:"cs-renewal-duplicate"}),/UNIQUE/);
    await assert.rejects(()=>insertRecord({id:"renewal-"+"1".repeat(64),sourceId:"manual-terminal",decision:"renewed",
      idemKey:"cs-renewal-terminal",requestId:"cs-renewal-terminal"}),/CHECK/);
    await assert.rejects(()=>insertRecord({id:"renewal-"+"2".repeat(64),sourceId:"manual-wrong-kind",decision:"expanded",
      idemKey:"cs-renewal-kind",requestId:"cs-renewal-kind"}),/CHECK/);

    const updateState={...recordState,decision:"proceed",next_action:"Schedule renewal review",
      version:2,updated_at_unix_nanos:500};
    await sql(`UPDATE crm_customer_success_renewal_records SET decision='proceed',next_action=?,
      version=2,state=?,updated_at=500,idem_key=?,idem_digest=?,request_id=?
      WHERE tenant=? AND id=?`,
      updateState.next_action,JSON.stringify(updateState),"cs-renewal-update","3".repeat(64),
      "cs-renewal-update",tenant,recordId);
    assert.deepEqual(await sql("SELECT version,action FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? ORDER BY version",tenant,recordId),
      [{version:1,action:"create"},{version:2,action:"update"}]);
    await assert.rejects(()=>sql("UPDATE crm_customer_success_renewal_versions SET state='{}'"),/HISTORY_IMMUTABLE/);
    await assert.rejects(()=>sql("DELETE FROM crm_customer_success_renewal_receipts"),/RECEIPT_IMMUTABLE/);
    await assert.rejects(()=>sql("DELETE FROM crm_customer_success_renewal_records"),/IMMUTABLE/);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    // Upgrade the populated 0061 ledger, including a supersession, two versions
    // and an alias receipt. 0077 is deliberately independent of other owners'
    // migrations; the full clean D1 runner covers all real migrations.
    const renewalTables=[
      "crm_customer_success_renewal_records","crm_customer_success_renewal_versions",
      "crm_customer_success_renewal_receipts","crm_audit",
    ];
    const renewalSnapshot=async()=>Object.fromEntries(await Promise.all(renewalTables.map(async table=>
      [table,await sql("SELECT * FROM "+table+" ORDER BY rowid")] as const)));
    const priorRenewals=await renewalSnapshot();
    const commercialTarget="0077_customer_success_commercial_period.sql";
    copyFileSync(join(source,commercialTarget),join(migrations,commercialTarget));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await renewalSnapshot(),priorRenewals,
      "0077 must preserve records, versions, original/alias receipts and audit exactly");
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE name LIKE '%_w63'"),[]);

    const DAY=86400000000000n;
    const commercialPeriod={
      subscription_id:"subscription-a",subscription_version:1,contract_id:"contract-a",
      contract_version:1,contract_revision:1,line_index:0,
      start_unix_nanos:19900n*DAY+1n,end_unix_nanos:19950n*DAY+1n,
    };
    const commercialA="renewal-"+"3".repeat(64),commercialB="renewal-"+"4".repeat(64);
    await insertRecord({id:commercialA,sourceKind:"health_snapshot",sourceId:snapshotId,
      commercialPeriod,idemKey:"cs-commercial-a",requestId:"cs-commercial-a"});
    await insertRecord({id:commercialB,sourceKind:"health_snapshot",sourceId:snapshotId,
      commercialPeriod:{...commercialPeriod,subscription_id:"subscription-b",line_index:1},
      idemKey:"cs-commercial-b",requestId:"cs-commercial-b"});
    const countBeforeDuplicate=await renewalSnapshot();
    await assert.rejects(()=>insertRecord({id:"renewal-"+"5".repeat(64),sourceId:"different-signal",
      sourceVersion:7,commercialPeriod:{...commercialPeriod,subscription_version:9},
      idemKey:"cs-commercial-dup",requestId:"cs-commercial-dup"}),/UNIQUE/);
    await assert.rejects(()=>insertRecord({id:"renewal-"+"6".repeat(64),
      commercialPeriod:{...commercialPeriod,end_unix_nanos:commercialPeriod.start_unix_nanos},
      idemKey:"cs-commercial-bad",requestId:"cs-commercial-bad"}),/COMMERCIAL_PERIOD_INVALID/);
    await assert.rejects(()=>insertRecord({id:"renewal-"+"7".repeat(64),sourceKind:"health_snapshot",
      sourceId:snapshotId,sourceVersion:1,idemKey:"cs-manual-dup",requestId:"cs-manual-dup"}),/UNIQUE/);
    assert.deepEqual(await renewalSnapshot(),countBeforeDuplicate);
    await assert.rejects(()=>sql(`UPDATE crm_customer_success_renewal_records
      SET state=json_remove(state,'$.commercial_period') WHERE id=?`,commercialA),/IMMUTABLE|VERSION_CONFLICT/);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.customer-success.commercial-period.populated-d1-upgrade",
      result:"PASS",preserved_tables:renewalTables.length,distinct_subscriptions:2,
      cross_signal_duplicate_rejected:true,foreign_key_check:true}));
    console.log(JSON.stringify({event:"crm.customer-success.renewal.populated-d1-upgrade",
      result:"PASS",prior_migrations:index,preserved_tables:preservedTables.length,
      existing_health_review_risk_data:true,renewal_versions:2,receipts:3,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
