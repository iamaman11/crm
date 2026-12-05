import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migration = name => readFileSync(new URL("../migrations/"+name,import.meta.url),"utf8");
const digest = "a".repeat(64);
const plan = {plan_id:"plan",version:1,label:"Support",catalog_item_id:"item",
  catalog_item_version_id:"item-v1",price_book_version_id:"price-v1",
  grants:[{code:"support",unit:"ticket",limit:10}]};

function setup() {
  const db=new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE crm_tenants(id TEXT PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,action TEXT NOT NULL,
      subject_id TEXT NOT NULL,created_at TEXT NOT NULL,request_id TEXT,actor TEXT);
    INSERT INTO crm_tenants VALUES('a','A'),('b','B');`);
  db.exec(migration("0059_contracts_lifecycle.sql"));
  const source={order_id:"order",version:1,account_id:"account",status:"confirmed",
    quote:{status:"accepted",quote:{quote_id:"quote",revision:1}}};
  const contract={contract_id:"contract",version:1,source,execution:null,termination:null,
    revisions:[{version:1,terms:{effective_from:10,expires_at:100}}]};
  const appendContract=(v,action,snapshot)=>db.prepare(
    "INSERT INTO crm_contract_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run("a","contract",v,"order",1,"account","quote",1,action,"admin",
    "contract-trace-"+v,v,JSON.stringify(snapshot),"contract-key-"+v,digest);
  appendContract(1,"create",contract);
  appendContract(2,"execute",{...contract,version:2,execution:{recorded_at:2}});
  const before=db.prepare("SELECT * FROM crm_contract_events ORDER BY version").all();
  db.exec(migration("0063_subscriptions_entitlements.sql"));
  assert.deepEqual(db.prepare("SELECT * FROM crm_contract_events ORDER BY version").all(),before);
  db.prepare("INSERT INTO crm_subscription_plan_revisions (tenant,plan_id,version,catalog_item_id,catalog_item_version_id,price_book_version_id,snapshot,actor,request_id,occurred_at,idempotency_key,idempotency_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("a","plan",1,"item","item-v1","price-v1",JSON.stringify(plan),"admin","plan-trace",3,"plan-key-1",digest);
  return {db,appendContract,contract};
}

const source={contract_id:"contract",contract_version:2,contract_revision:1,account_id:"account",
  order_id:"order",order_version:1,quote_id:"quote",quote_revision:1,line_index:0,
  catalog_item_id:"item",catalog_item_version_id:"item-v1",price_book_version_id:"price-v1"};
function snapshot(version,state,balances={},extra={}) {
  return {subscription_id:"sub",version,source,plan,period:{start:10,end:20},state,balances,
    created_at:10,updated_at:10+version-1,...extra};
}
function append(db,v,action,state,balances={},options={}) {
  const value=snapshot(v,state,balances,options.snapshot);
  const u=options.usage;
  return db.prepare(`INSERT INTO crm_subscription_events
    (tenant,subscription_id,version,contract_id,contract_version,observed_contract_version,
      account_id,line_index,plan_id,plan_version,period_start,period_end,action,
      usage_code,usage_unit,usage_amount,usage_reference,snapshot,actor,request_id,occurred_at,
      idempotency_key,idempotency_digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      options.tenant??"a",value.subscription_id,v,"contract",2,options.observed??2,
      "account",0,"plan",1,10,20,action,u?"support":null,u?"ticket":null,u?.amount??null,u?.ref??null,
      JSON.stringify(value),"admin","trace-"+v,value.updated_at,options.key??"subscription-key-"+v,digest);
}
const count=(db,table)=>db.prepare("SELECT COUNT(*) n FROM "+table).get().n;
const balance=n=>({support:{unit:"ticket",used:n}});
function active(db) {
  append(db,1,"create","draft");
  append(db,2,"activate","active");
}
test("subscription ledger preserves prior data and exact immutable receipts",()=>{
  const {db}=setup();
  try {
    active(db);
    append(db,3,"record_usage","active",balance(6),{usage:{amount:6,ref:"case-1"}});
    append(db,4,"record_usage","active",balance(10),{usage:{amount:4,ref:"case-2"}});
    const old=db.prepare("SELECT version,state,original_request_id FROM crm_subscription_receipts WHERE key=?").get("subscription-key-3");
    assert.equal(old.version,3);
    assert.equal(JSON.parse(old.state).balances.support.used,6);
    assert.equal(old.original_request_id,"trace-3");
    assert.equal(count(db,"crm_subscription_events"),4);
    assert.equal(count(db,"crm_subscription_receipts"),4);
    assert.equal(count(db,"crm_subscription_plan_receipts"),1);
    assert.equal(count(db,"crm_audit"),7);
    assert.throws(()=>db.exec("UPDATE crm_subscription_events SET version=8"),/IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_subscription_receipts"),/IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_subscription_plan_revisions SET version=9"),/IMMUTABLE/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {db.close();}
});
test("reject overdraw, stale version, duplicate source, duplicate key and foreign tenant without effects",()=>{
  const {db}=setup();
  try {
    active(db);
    append(db,3,"record_usage","active",balance(6),{usage:{amount:6,ref:"case-1"}});
    const before=count(db,"crm_audit");
    assert.throws(()=>append(db,4,"record_usage","active",balance(11),{usage:{amount:5,ref:"case-2"}}),/USAGE_INVALID/);
    assert.throws(()=>append(db,3,"record_usage","active",balance(7),{usage:{amount:1,ref:"case-3"}}),/VERSION_CONFLICT/);
    assert.throws(()=>append(db,4,"record_usage","active",balance(7),{usage:{amount:1,ref:"case-1"}}),/UNIQUE/);
    assert.throws(()=>append(db,4,"record_usage","active",balance(7),{usage:{amount:1,ref:"case-3"},key:"subscription-key-3"}),/UNIQUE/);
    assert.throws(()=>append(db,1,"create","draft",{},{tenant:"b"}),/CONTRACT_VERSION_CONFLICT/);
    assert.throws(()=>append(db,1,"create","draft",{},{snapshot:{subscription_id:"second"},key:"second-key-1"}),/UNIQUE/);
    assert.equal(count(db,"crm_audit"),before);
    assert.equal(count(db,"crm_subscription_events"),3);
    assert.equal(count(db,"crm_subscription_receipts"),3);
  } finally {db.close();}
});
test("contract head fence and audit rollback prevent partially confirmed usage",()=>{
  const {db,appendContract,contract}=setup();
  try {
    active(db);
    appendContract(3,"amend",{...contract,version:3,execution:{recorded_at:2}});
    assert.throws(()=>append(db,3,"record_usage","active",balance(1),{usage:{amount:1,ref:"case-1"}}),/CONTRACT_VERSION_CONFLICT/);
    const before=count(db,"crm_audit");
    db.exec("CREATE TRIGGER fail_usage_audit BEFORE INSERT ON crm_audit WHEN NEW.action='subscriptions.record_usage' BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    assert.throws(()=>append(db,3,"record_usage","active",balance(1),{observed:3,usage:{amount:1,ref:"case-1"}}),/injected failure/);
    assert.equal(count(db,"crm_subscription_events"),2);
    assert.equal(count(db,"crm_subscription_receipts"),2);
    assert.equal(count(db,"crm_audit"),before);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {db.close();}
});

test("0070 preserves populated F1 history and protects explicit Case usage",()=>{
  const {db}=setup();
  try{
    active(db);
    append(db,3,"record_usage","active",balance(2),{usage:{amount:2,ref:"historic-reference"}});
    const before=db.prepare("SELECT * FROM crm_subscription_events ORDER BY version").all();
    const receipts=db.prepare("SELECT * FROM crm_subscription_receipts ORDER BY version").all();
    const audit=db.prepare("SELECT * FROM crm_audit ORDER BY id").all();
    db.exec(migration("0070_service_case_usage.sql"));
    const after=db.prepare("SELECT * FROM crm_subscription_events ORDER BY version").all();
    assert.deepEqual(after.map(({usage_case_id,...row})=>{assert.equal(usage_case_id,null);return row;}),before.map(row=>({...row})));
    assert.deepEqual(db.prepare("SELECT * FROM crm_subscription_receipts ORDER BY version").all(),receipts);
    assert.deepEqual(db.prepare("SELECT * FROM crm_audit ORDER BY id").all(),audit);
    // Verify the exact unique key independently of other aggregate fences.
    assert.deepEqual(db.prepare("PRAGMA index_info(idx_crm_subscription_case_grant)").all().map(row=>row.name),
      ["tenant","usage_case_id","usage_code"]);
    const value=snapshot(4,"active",balance(3));
    const insert=db.prepare(`INSERT INTO crm_subscription_events
      (tenant,subscription_id,version,contract_id,contract_version,observed_contract_version,
       account_id,line_index,plan_id,plan_version,period_start,period_end,action,
       usage_code,usage_unit,usage_amount,usage_reference,usage_case_id,snapshot,actor,request_id,
       occurred_at,idempotency_key,idempotency_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const args=["a","sub",4,"contract",2,2,"account",0,"plan",1,10,20,"record_usage","support","ticket",1,
      "case-actual","case-actual",JSON.stringify(value),"admin","trace-4",13,"subscription-key-4",digest];
    assert.throws(()=>insert.run(...args.map((v,i)=>i===17?"wrong-case":v)),/CHECK/);
    insert.run(...args);
    assert.equal(count(db,"crm_subscription_receipts"),4);
    assert.equal(count(db,"crm_audit"),7);
    // A second independent subscription lineage cannot record the same grant
    // for the same Case even though its own usage reference is unused.
    const second=(v,state,balances={})=>snapshot(v,state,balances,{
      subscription_id:"second",source:{...source,line_index:1}
    });
    for(const [v,action,state] of [[1,"create","draft"],[2,"activate","active"]]){
      const row=second(v,state);
      insert.run("a","second",v,"contract",2,2,"account",1,"plan",1,10,20,action,
        null,null,null,null,null,JSON.stringify(row),"admin","second-trace-"+v,row.updated_at,"second-key-"+v,digest);
    }
    const duplicate=second(3,"active",balance(1));
    const beforeDuplicate=count(db,"crm_audit");
    assert.throws(()=>insert.run("a","second",3,"contract",2,2,"account",1,"plan",1,10,20,"record_usage",
      "support","ticket",1,"case-actual","case-actual",JSON.stringify(duplicate),"admin","second-trace-3",duplicate.updated_at,"second-key-3",digest),/UNIQUE/);
    assert.equal(count(db,"crm_audit"),beforeDuplicate);
    assert.equal(count(db,"crm_subscription_receipts"),6);
    assert.throws(()=>db.exec("UPDATE crm_subscription_events SET usage_case_id=NULL"),/IMMUTABLE/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});

test("0074 preserves populated plan and usage history and permits genuine service-only plans",()=>{
  const {db}=setup();
  try{
    active(db);
    append(db,3,"record_usage","active",balance(2),{usage:{amount:2,ref:"existing-service"}});
    const tables=["crm_subscription_plan_revisions","crm_subscription_plan_receipts","crm_subscription_events","crm_subscription_receipts","crm_audit","crm_contract_events"];
    const read=()=>Object.fromEntries(tables.map(table=>[table,db.prepare("SELECT * FROM "+table+" ORDER BY rowid").all()]));
    const before=read();
    db.exec(migration("0074_service_only_plans.sql"));
    assert.deepEqual(read(),before);
    const insert=db.prepare("INSERT INTO crm_subscription_plan_revisions (tenant,plan_id,version,catalog_item_id,catalog_item_version_id,price_book_version_id,snapshot,actor,request_id,occurred_at,idempotency_key,idempotency_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
    const save=(id,grants,serviceTerms,version=1)=>{
      const value={...plan,plan_id:id,version,grants,...(serviceTerms?{service_terms:serviceTerms}:{})};
      insert.run("a",id,version,value.catalog_item_id,value.catalog_item_version_id,value.price_book_version_id,JSON.stringify(value),"admin","plan-"+id+"-"+version,30,"plan-key-"+id+"-"+version,digest);
    };
    const reference={policy_id:"premium",version:1};
    save("service-sla",[],{sla:{defined:{low:reference,normal:reference,high:reference,urgent:reference}},warranty:"inherit"});
    save("warranty",[],{sla:"inherit",warranty:{defined:{start:"delivery",duration:{calendar_months:12},timezone:"UTC",covered_service_codes:["repair"],excluded_service_codes:[],survives_contract_end:true}}});
    save("plan",plan.grants,undefined,2);
    const committed=read();
    assert.throws(()=>save("empty",[],undefined),/SNAPSHOT_INVALID/);
    assert.throws(()=>save("declined",[],{sla:"none",warranty:"inherit"}),/SNAPSHOT_INVALID/);
    assert.throws(()=>save("duplicate",plan.grants.concat(plan.grants),undefined),/SNAPSHOT_INVALID/);
    assert.throws(()=>save("zero",[{code:"support",unit:"ticket",limit:0}],undefined),/SNAPSHOT_INVALID/);
    assert.throws(()=>save("oversize",Array.from({length:101},(_,i)=>({code:"x"+i,unit:"ticket",limit:1})),undefined),/SNAPSHOT_INVALID/);
    assert.deepEqual(read(),committed);
    assert.equal(count(db,"crm_subscription_plan_revisions"),4);
    assert.equal(count(db,"crm_subscription_plan_receipts"),4);
    assert.deepEqual(db.prepare("SELECT * FROM crm_subscription_events ORDER BY rowid").all(),before.crm_subscription_events);
    assert.deepEqual(db.prepare("SELECT * FROM crm_subscription_receipts ORDER BY rowid").all(),before.crm_subscription_receipts);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});
