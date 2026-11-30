import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migration0052=readFileSync(new URL("../migrations/0052_sales_quotes.sql",import.meta.url),"utf8");
const migration0053=readFileSync(new URL("../migrations/0053_catalog_configuration.sql",import.meta.url),"utf8");
const migration0054=readFileSync(new URL("../migrations/0054_quote_charges.sql",import.meta.url),"utf8");

function setup(populated=false) {
  const db=new DatabaseSync(":memory:");
  db.exec(\`
    PRAGMA foreign_keys=ON;
    CREATE TABLE crm_tenants(id TEXT PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE crm_sales_deal_records(
      tenant TEXT NOT NULL REFERENCES crm_tenants(id),
      id TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant,id)
    );
    CREATE TABLE crm_catalog_item_versions(
      tenant TEXT NOT NULL,item_id TEXT NOT NULL,version_id TEXT NOT NULL,
      published_at_unix_nanos INTEGER,
      PRIMARY KEY(tenant,item_id,version_id)
    );
    CREATE TABLE crm_audit(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,action TEXT NOT NULL,
      subject_id TEXT NOT NULL,created_at TEXT NOT NULL,request_id TEXT,actor TEXT
    );
    INSERT INTO crm_tenants VALUES('a','A'),('b','B');
    INSERT INTO crm_sales_deal_records VALUES('a','deal','open');
    INSERT INTO crm_catalog_item_versions VALUES('a','item','item-v1',10);
  \`);
  if(populated)db.exec("INSERT INTO crm_audit VALUES('old','a','legacy','old','old','old-request','author')");
  db.exec(migration0052);
  db.exec(migration0053);
  db.exec(migration0054);
  return db;
}

const quoteColumns=[
  "tenant","quote_id","deal_id","version","revision","action","status","author","actor",
  "expires_at_unix_nanos","occurred_at_unix_nanos","snapshot","source_quote_id","source_revision",
  "rejection_reason","acceptance_evidence","idem_key","idem_digest","request_id"
];

function charge(id,kind,amount,extra={}) {
  return {
    charge_id:id,label:kind==="tax"?"Tax":"Fee",kind,amount_minor:String(amount),
    currency_code:"USD",source_kind:"governed_input",source_reference:"policy-v1",
    source_version:1,evidence_ref:"evidence:"+id,rounding_policy:"EXACT_MINOR_UNITS_V1",
    ...extra
  };
}

function configuration(version="config-v1",number=1,options=["option-standard"]) {
  return {
    configuration_id:"config-workstation",configuration_version_id:version,
    configuration_version_number:number,catalog_item_id:"item",
    catalog_item_version_id:"item-v1",family:"Hardware",category:"Workstations",
    selected_option_ids:options,
    selected_bundle_ids:[],
    selected_options:options.map(option=>({
      group_id:"group-core",group_label:"Core",option_id:option,option_label:option
    }))
  };
}

function quoteSnapshot({
  revision=1,tax=8,fee=2,config=configuration(),charges=[charge("tax-1","tax",tax),charge("fee-1","fee",fee)],
  gross=100,discount=0,net=gross-discount+tax+fee
}={}) {
  return JSON.stringify({
    revision,
    calculation:{
      currency_code:"USD",gross_minor:String(gross),discount_minor:String(discount),
      net_minor:String(net),charges_minor:String(tax+fee),tax_minor:String(tax),fee_minor:String(fee),
      lines:[{
        price:{
          catalog_item_id:"item",catalog_item_version_id:"item-v1",configuration:config
        },
        charges
      }]
    }
  });
}

function quoteEvent(version,action,status,extra={}) {
  return {
    tenant:"a",quote_id:"quote",deal_id:"deal",version,revision:1,action,status,
    author:"author",actor:"author",expires_at_unix_nanos:1000,occurred_at_unix_nanos:version*10,
    snapshot:quoteSnapshot(),source_quote_id:null,source_revision:null,rejection_reason:null,
    acceptance_evidence:null,idem_key:"quote-request-"+version,idem_digest:"b".repeat(64),
    request_id:"quote-trace-"+version,...extra
  };
}

function appendQuote(db,row) {
  return db.prepare("INSERT INTO crm_sales_quote_events ("+quoteColumns.join(",")+") VALUES ("+
    quoteColumns.map(()=>"?").join(",")+")").run(...quoteColumns.map(key=>row[key]));
}

function appendConfiguration(db,{tenant="a",version="config-v1",number=1,action="create",snapshot,idem="config-create-01"}={}) {
  return db.prepare(\`INSERT INTO crm_catalog_configuration_events(
    tenant,configuration_id,version_id,version_number,item_id,item_version_id,
    action,snapshot,published_at_unix_nanos,idem_key,idem_digest,request_id,actor,occurred_at_unix_nanos
  ) VALUES(?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?)\`).run(
    "a","config-workstation",version,number,"item","item-v1",action,
    JSON.stringify(snapshot??{
      configuration_id:"config-workstation",version_id:version,version_number:number,
      item_id:"item",item_version_id:"item-v1",family:"Hardware",category:"Workstations",
      option_groups:[],bundles:[],rules:[],created_at_unix_nanos:10,published_at_unix_nanos:action==="publish"?20:null
    }),
    action==="publish"?20:null,idem,"c".repeat(64),"config-trace-"+idem,"author",action==="publish"?20:10
  );
}

test("0053 and 0054 install on clean and populated D1 without losing existing rows",()=>{
  for(const populated of [false,true]){
    const db=setup(populated);
    try{
      assert.equal(db.prepare("SELECT state FROM crm_sales_deal_records").get().state,"open");
      assert.equal(db.prepare("SELECT count(*) n FROM crm_catalog_configuration_events").get().n,0);
      assert.equal(db.prepare("SELECT count(*) n FROM crm_sales_quote_charges").get().n,0);
      assert.equal(db.prepare("SELECT count(*) n FROM crm_audit").get().n,populated?1:0);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    }finally{db.close();}
  }
});

test("Catalog configuration versions are pinned, idempotent, audited and immutable",()=>{
  const db=setup();
  try{
    appendConfiguration(db);
    appendConfiguration(db,{version:"config-v1",number:1,action:"publish",idem:"config-publish-01"});
    appendConfiguration(db,{version:"config-v2",number:2,action:"create",idem:"config-create-02"});
    assert.equal(db.prepare("SELECT count(*) n FROM crm_catalog_configuration_events").get().n,3);
    assert.equal(db.prepare("SELECT count(*) n FROM crm_audit WHERE action LIKE 'catalog.configuration.%'").get().n,3);
    assert.throws(()=>appendConfiguration(db,{version:"config-v3",number:4,idem:"config-create-03"}),/VERSION_CONFLICT/);
    assert.throws(()=>appendConfiguration(db,{version:"config-v2",number:2,action:"publish",idem:"config-publish-02",
      snapshot:{configuration_id:"config-workstation",version_id:"config-v2",version_number:2,item_id:"item",
        item_version_id:"item-v1",family:"Hardware",category:"Workstations",option_groups:[],bundles:[],rules:[],
        created_at_unix_nanos:11,published_at_unix_nanos:21}}),/PUBLISH_SOURCE_MISMATCH/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_configuration_events SET snapshot='{}'"),/IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_catalog_configuration_events"),/RETAINED/);
    assert.throws(()=>appendConfiguration(db,{tenant:"b",version:"tenant-b",number:1,idem:"config-tenant-b"}),/ITEM_VERSION_NOT_PUBLISHED|FOREIGN KEY/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});

test("Quote revisions retain exact configuration and governed charge snapshots",()=>{
  const db=setup();
  try{
    appendQuote(db,quoteEvent(1,"create","draft"));
    const firstCharges=db.prepare("SELECT charge_id,kind,amount_minor_units,source_reference,evidence_ref,rounding_policy FROM crm_sales_quote_charges WHERE quote_version=1 ORDER BY kind").all();
    assert.equal(firstCharges.length,2);
    assert.equal(firstCharges.find(row=>row.kind==="tax").amount_minor_units,8);
    assert.equal(firstCharges.find(row=>row.kind==="fee").amount_minor_units,2);
    const firstConfig=db.prepare("SELECT configuration_version_id,catalog_item_version_id,snapshot FROM crm_sales_quote_configuration_snapshots WHERE quote_version=1").get();
    assert.equal(firstConfig.configuration_version_id,"config-v1");
    assert.equal(firstConfig.catalog_item_version_id,"item-v1");

    appendQuote(db,quoteEvent(2,"revise","draft",{
      revision:2,snapshot:quoteSnapshot({revision:2,tax:9,fee:2,config:configuration("config-v2",2,["option-pro"])})
    }));
    assert.equal(db.prepare("SELECT amount_minor_units FROM crm_sales_quote_charges WHERE quote_version=1 AND kind='tax'").get().amount_minor_units,8);
    assert.equal(db.prepare("SELECT amount_minor_units FROM crm_sales_quote_charges WHERE quote_version=2 AND kind='tax'").get().amount_minor_units,9);
    assert.equal(db.prepare("SELECT configuration_version_id FROM crm_sales_quote_configuration_snapshots WHERE quote_version=2").get().configuration_version_id,"config-v2");
    assert.equal(db.prepare("SELECT count(*) n FROM crm_sales_quote_events").get().n,2);
    assert.throws(()=>db.exec("UPDATE crm_sales_quote_charges SET amount_minor_units=0"),/IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_sales_quote_configuration_snapshots"),/RETAINED/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});

test("Quote charge evidence, integer totals, currency and configuration pins are enforced",()=>{
  const db=setup();
  try{
    const badEvidence=charge("tax-bad","tax",8,{evidence_ref:""});
    assert.throws(()=>appendQuote(db,quoteEvent(1,"create","draft",{
      quote_id:"bad-evidence",idem_key:"bad-evidence-01",snapshot:quoteSnapshot({charges:[badEvidence]})
    })),/SALES_QUOTE_CHARGE_EVIDENCE_INVALID/);

    const badCurrency=charge("tax-eur","tax",8,{currency_code:"EUR"});
    assert.throws(()=>appendQuote(db,quoteEvent(1,"create","draft",{
      quote_id:"bad-currency",idem_key:"bad-currency-01",snapshot:quoteSnapshot({charges:[badCurrency]})
    })),/SALES_QUOTE_CHARGE_EVIDENCE_INVALID/);

    assert.throws(()=>appendQuote(db,quoteEvent(1,"create","draft",{
      quote_id:"bad-total",idem_key:"bad-total-01",
      snapshot:quoteSnapshot({tax:8,fee:2,net:111})
    })),/SALES_QUOTE_NET_TOTAL_MISMATCH/);

    const mismatched=configuration();
    mismatched.catalog_item_version_id="item-v2";
    assert.throws(()=>appendQuote(db,quoteEvent(1,"create","draft",{
      quote_id:"bad-config",idem_key:"bad-config-01",snapshot:quoteSnapshot({config:mismatched})
    })),/SALES_QUOTE_CONFIGURATION_SNAPSHOT_INVALID/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});
