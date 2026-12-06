import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";

const migration=name=>readFileSync(new URL("../migrations/"+name,import.meta.url),"utf8");
const digest="a".repeat(64);

function createItem(db,tenant,id,version,state,key){
  db.prepare(`INSERT INTO crm_catalog_item_records(tenant,id,current_version_id,current_version_number,published_version_id,version,kind,sku,name,description,category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,state,idem_key,idem_digest,request_id,actor)
    VALUES(?,?,?,1,NULL,1,'product',?,'Device','','','','each','active',10,NULL,?,?,?,?,'author')`)
    .run(tenant,id,version,id,state,key,digest,key);
}
function publishItem(db,tenant,id,version,state,key){
  db.prepare("UPDATE crm_catalog_item_records SET version=version+1,published_version_id=?,published_at_unix_nanos=20,state=?,idem_key=?,request_id=? WHERE tenant=? AND id=?")
    .run(version,state,key,key,tenant,id);
}
function createBook(db,tenant,id,version,state,key){
  db.prepare(`INSERT INTO crm_catalog_price_book_records(tenant,id,current_version_id,current_version_number,published_version_id,version,name,search_name,created_at_unix_nanos,published_at_unix_nanos,state,idem_key,idem_digest,request_id,actor)
    VALUES(?,?,?,1,NULL,1,'Standard','standard',10,NULL,?,?,?,?,'author')`)
    .run(tenant,id,version,state,key,digest,key);
}
function addPrice(db,tenant,book,version,item,itemVersion,key){
  db.prepare(`INSERT INTO crm_catalog_price_entries(tenant,id,price_book_id,price_book_version_id,catalog_item_id,catalog_item_version_id,currency_code,unit_amount_minor_units,quantity_min_micros,quantity_max_micros,customer_account_id,segment_id,channel_id,effective_from_unix_nanos,effective_to_unix_nanos,created_at_unix_nanos, state,idem_key,idem_digest,request_id,actor)
    VALUES(?,?,?,?,?,?,'USD',100,1000000,NULL,NULL,NULL,NULL,20,NULL,20,'{}',?,?,?,'author')`)
    .run(tenant,key,book,version,item,itemVersion,key,digest,key);
}
function publishBook(db,tenant,id,version,state,key){
  db.prepare("UPDATE crm_catalog_price_book_records SET version=version+1,published_version_id=?,published_at_unix_nanos=30,state=?,idem_key=?,request_id=? WHERE tenant=? AND id=?")
    .run(version,state,key,key,tenant,id);
}
function legacyQuote(db){
  const snapshot=JSON.stringify({revision:1,calculation:{currency_code:"USD",gross_minor:"100",discount_minor:"0",net_minor:"100",charges_minor:"0",tax_minor:"0",fee_minor:"0",lines:[{price:{catalog_item_id:"old-item",catalog_item_version_id:"old-iv",price_book_id:"old-book",price_book_version_id:"old-bv"},charges:[]}]}});
  const insert=db.prepare(`INSERT INTO crm_sales_quote_events(tenant,quote_id,deal_id,version,revision,action,status,author,actor,expires_at_unix_nanos,occurred_at_unix_nanos,snapshot,source_quote_id,source_revision,rejection_reason,acceptance_evidence,idem_key,idem_digest,request_id)
    VALUES('a','old-quote','old-deal',?,1,?,?,'author',?,1000,?,?,NULL,NULL,NULL,?,?,?,?)`);
  for(const [version,action,status,actor,evidence] of [
    [1,"create","draft","author",null],
    [2,"submit","submitted","author",null],
    [3,"approve","approved","reviewer",null],
    [4,"accept","accepted","author",JSON.stringify({source:"email",evidence_ref:"old-evidence",recorded_by:"author",occurred_at_unix_nanos:40})]
  ])insert.run(version,action,status,actor,version*10,snapshot,evidence,"old-quote-key-"+version,digest,"old-trace-"+version);
}

for(const populated of [false,true])test("0078 immutable Catalog economics "+(populated?"populated":"clean"),()=>{
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE crm_tenants(id TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE crm_account_records(tenant TEXT,id TEXT,state TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_sales_deal_records(tenant TEXT,id TEXT,state TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,action TEXT NOT NULL,subject_id TEXT NOT NULL,created_at TEXT NOT NULL,request_id TEXT,actor TEXT);
      INSERT INTO crm_tenants VALUES('a','A'),('b','B');
      INSERT INTO crm_sales_deal_records VALUES('a','old-deal','{}');`);
    for(const name of ["0046_catalog_price_books.sql","0052_sales_quotes.sql","0053_catalog_configuration.sql","0054_quote_charges.sql","0075_catalog_service_defaults.sql"])db.exec(migration(name));
    if(populated){
      createItem(db,"a","old-item","old-iv","{}","old-item-create");
      publishItem(db,"a","old-item","old-iv","{}","old-item-publish");
      createBook(db,"a","old-book","old-bv","{}","old-book-create");
      addPrice(db,"a","old-book","old-bv","old-item","old-iv","old-price-create");
      publishBook(db,"a","old-book","old-bv","{}","old-book-publish");
      legacyQuote(db);
    }
    const rows=table=>db.prepare("SELECT * FROM "+table+" WHERE tenant=?").all("a");
    const oldQuotes=rows("crm_sales_quote_events"),oldReceipts=rows("crm_catalog_receipts");
    const oldAudit=db.prepare("SELECT * FROM crm_audit WHERE tenant_id='a' ORDER BY rowid").all();
    db.exec(migration("0078_catalog_quote_economics.sql"));
    if(populated){
      assert.equal(rows("crm_catalog_item_versions")[0].cost_schedule,null);
      assert.equal(rows("crm_catalog_price_book_versions")[0].minimum_margin_bps,null);
    }
    const state=JSON.stringify({cost_schedule:{costs:[{currency_code:"USD",unit_amount_minor_units:0,source_reference:"zero-cost",effective_from_unix_nanos:20,effective_to_unix_nanos:null}]}});
    createItem(db,"b","i","v1",state,"new-item-create");
    createBook(db,"b","b","v1",'{"minimum_margin_bps":0}',"new-book-create");
    assert.equal(JSON.parse(db.prepare("SELECT cost_schedule FROM crm_catalog_item_versions WHERE tenant='b'").get().cost_schedule).costs[0].unit_amount_minor_units,0);
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b'").get().minimum_margin_bps,0);
    assert.throws(()=>db.exec("UPDATE crm_catalog_item_versions SET cost_schedule=NULL,published_at_unix_nanos=30 WHERE tenant='b'"),/CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_price_book_versions SET minimum_margin_bps=1,published_at_unix_nanos=30 WHERE tenant='b'"),/CATALOG_PUBLISHED_PRICE_BOOK_VERSION_IMMUTABLE/);
    const beforeFault=db.prepare("SELECT count(*) n FROM crm_catalog_receipts WHERE tenant='b'").get().n;
    assert.throws(()=>publishItem(db,"b","i","v1","{}","new-item-invalid"),/CATALOG_COST_SOURCE_MISMATCH/);
    assert.equal(db.prepare("SELECT count(*) n FROM crm_catalog_receipts WHERE tenant='b'").get().n,beforeFault);
    publishItem(db,"b","i","v1",state,"new-item-publish");
    addPrice(db,"b","b","v1","i","v1","new-price-create");
    assert.throws(()=>publishBook(db,"b","b","v1","{}","new-book-invalid"),/CATALOG_MARGIN_RULE_SOURCE_MISMATCH/);
    publishBook(db,"b","b","v1",'{"minimum_margin_bps":0}',"new-book-publish");
    db.exec(`UPDATE crm_catalog_item_records SET version=version+1,current_version_id='v2',current_version_number=2,state='{"cost_schedule":{"costs":[]}}',idem_key='new-item-next',request_id='new-item-next' WHERE tenant='b';
      UPDATE crm_catalog_price_book_records SET version=version+1,current_version_id='v2',current_version_number=2,state='{"minimum_margin_bps":5000}',idem_key='new-book-next',request_id='new-book-next' WHERE tenant='b'`);
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b' AND version_id='v1'").get().minimum_margin_bps,0);
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b' AND version_id='v2'").get().minimum_margin_bps,5000);
    assert.deepEqual(rows("crm_sales_quote_events"),oldQuotes);
    assert.deepEqual(rows("crm_catalog_receipts"),oldReceipts);
    assert.deepEqual(db.prepare("SELECT * FROM crm_audit WHERE tenant_id='a' ORDER BY rowid").all(),oldAudit);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {db.close();}
});
