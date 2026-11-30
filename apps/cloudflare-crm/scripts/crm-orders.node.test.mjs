import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";

const migration=readFileSync(new URL("../migrations/0055_orders_lifecycle.sql",import.meta.url),"utf8");
function setup(populated=false){
  const db=new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE crm_tenants(id TEXT PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE crm_account_records(tenant TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(tenant,id),
      FOREIGN KEY(tenant) REFERENCES crm_tenants(id));
    CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,action TEXT NOT NULL,
      subject_id TEXT NOT NULL,created_at TEXT NOT NULL,request_id TEXT,actor TEXT);
    INSERT INTO crm_tenants VALUES('a','A'),('b','B');
    INSERT INTO crm_account_records VALUES('a','account-1');
  `);
  if(populated)db.exec("INSERT INTO crm_audit VALUES('existing-audit','a','sales.deal.create','deal-1','2026-01-01','existing-request','seller@example.test')");
  db.exec(migration);
  return db;
}
const columns=["tenant","order_id","version","action","actor","request_id","occurred_at_unix_nanos",
  "quote_id","quote_revision","account_id","quote_snapshot","snapshot","idempotency_key","idempotency_digest"];
function snapshot(version,status="confirmed",accountId="account-1",orderId="order-1"){
  return JSON.stringify({order_id:orderId,account_id:accountId,version,status,created_at_unix_nanos:100,
    updated_at_unix_nanos:version===1?100:200,
    quote:{status:"accepted",quote:{quote_id:"quote-1",revision:1}}});
}
function insert(db,{version=1,orderId="order-1",action=version===1?"create":"change",
  key="orders-key-0001",quoteId="quote-1",accountId="account-1",state,
  occurred=version===1?100:200}={}){
  const rowState=state??snapshot(version,"confirmed",accountId,orderId);
  const values=["a",orderId,version,action,"admin@example.test","request-"+version,occurred,
    quoteId,1,accountId,JSON.stringify({status:"accepted",quote:{quote_id:quoteId,revision:1}}),
    rowState,key,String(version).padStart(64,"0")];
  return db.prepare("INSERT INTO crm_order_events("+columns.join(",")+") VALUES ("+
    columns.map(()=>"?").join(",")+")").run(...values);
}
test("0055 supports clean install and preserves populated tenant/account/audit state",()=>{
  for(const populated of [false,true]){
    const db=setup(populated);
    try{
      assert.equal(db.prepare("SELECT count(*) AS n FROM crm_tenants").get().n,2);
      assert.equal(db.prepare("SELECT count(*) AS n FROM crm_account_records WHERE tenant='a'").get().n,1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM crm_audit").get().n,populated?1:0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM crm_order_records").get().n,0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM crm_order_events").get().n,0);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    }finally{db.close();}
  }
});
test("0055 creates tenant-scoped Orders head, immutable events and receipts",()=>{
  const db=setup();
  try{
    assert.throws(()=>db.exec("INSERT INTO crm_order_records(tenant,order_id,version,status,quote_id,quote_revision,account_id,quote_snapshot,snapshot,created_at_unix_nanos,updated_at_unix_nanos) VALUES('a','forged',1,'confirmed','quote-forged',1,NULL,'{}','{}',1,1)"),/ORDERS_RECORD_INSERT_REQUIRES_EVENT/);
    insert(db);
    const head=db.prepare("SELECT version,status,quote_id,quote_revision,account_id FROM crm_order_records WHERE tenant='a' AND order_id='order-1'").get();
    assert.deepEqual({...head},{version:1,status:"confirmed",quote_id:"quote-1",quote_revision:1,account_id:"account-1"});
    assert.throws(()=>db.exec("INSERT INTO crm_order_receipts(tenant,key,order_id,version,digest,state,request_id,original_request_id,created_at) VALUES('a','forged-key','forged-order',1,'"+'0'.repeat(64)+"','{}','forged-request','forged-request','now')"),/ORDERS_RECEIPT_INSERT_REQUIRES_EVENT/);
    const receipt=db.prepare("SELECT order_id,version,request_id,original_request_id FROM crm_order_receipts WHERE tenant='a' AND key='orders-key-0001'").get();
    assert.deepEqual({...receipt},{order_id:"order-1",version:1,request_id:"request-1",original_request_id:"request-1"});
    assert.equal(db.prepare("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='a' AND subject_id='order-1'").get().n,1);
    insert(db,{version:2,key:"orders-key-0002",state:snapshot(2)});
    assert.equal(db.prepare("SELECT version FROM crm_order_records WHERE tenant='a' AND order_id='order-1'").get().version,2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM crm_order_events WHERE tenant='a' AND order_id='order-1'").get().n,2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM crm_order_receipts WHERE tenant='a' AND order_id='order-1'").get().n,2);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});
test("CAS, account identity pinning, quote uniqueness and append-only retention are enforced",()=>{
  const db=setup();
  try{
    insert(db);
    assert.throws(()=>insert(db,{version:3,key:"orders-key-0003",state:snapshot(3)}),/ORDERS_VERSION_CONFLICT|ORDERS_EVENT_SEQUENCE_CONFLICT/);
    assert.throws(()=>insert(db,{version:2,key:"orders-key-bad-account",accountId:"account-from-b"}),/ORDERS_EVENT_SEQUENCE_CONFLICT/);
    assert.throws(()=>insert(db,{version:1,orderId:"order-duplicate",key:"orders-key-0004"}),/UNIQUE/);
    assert.throws(()=>db.exec("UPDATE crm_order_events SET action='cancel' WHERE order_id='order-1'"),/ORDERS_EVENT_IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_order_events WHERE order_id='order-1'"),/ORDERS_EVENT_IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_order_receipts SET state='{}' WHERE key='orders-key-0001'"),/ORDERS_RECEIPT_IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_order_receipts WHERE key='orders-key-0001'"),/ORDERS_RECEIPT_RETAINED/);
    assert.throws(()=>db.exec("DELETE FROM crm_order_records WHERE order_id='order-1'"),/ORDERS_RECORD_RETAINED/);
    assert.deepEqual(db.prepare("SELECT order_id FROM crm_order_records WHERE tenant='b'").all(),[]);
  }finally{db.close();}
});
