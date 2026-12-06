import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';

const migration=readFileSync(new URL('../migrations/0078_catalog_quote_economics.sql',import.meta.url),'utf8');

for(const populated of [false,true])test('0078 immutable Catalog economics '+(populated?'populated':'clean'),()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE crm_catalog_item_records(tenant TEXT,id TEXT,current_version_id TEXT,current_version_number INTEGER,published_version_id TEXT,kind TEXT,sku TEXT,name TEXT,description TEXT,category TEXT,family TEXT,unit TEXT,lifecycle TEXT,created_at_unix_nanos INTEGER,state TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_catalog_item_versions(tenant TEXT,item_id TEXT,version_id TEXT,version_number INTEGER,kind TEXT,sku TEXT,name TEXT,description TEXT,category TEXT,family TEXT,unit TEXT,lifecycle TEXT,created_at_unix_nanos INTEGER,published_at_unix_nanos INTEGER,service_terms TEXT,PRIMARY KEY(tenant,item_id,version_id),FOREIGN KEY(tenant,item_id) REFERENCES crm_catalog_item_records(tenant,id));
      CREATE TABLE crm_catalog_price_book_records(tenant TEXT,id TEXT,current_version_id TEXT,current_version_number INTEGER,published_version_id TEXT,name TEXT,created_at_unix_nanos INTEGER,state TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_catalog_price_book_versions(tenant TEXT,price_book_id TEXT,version_id TEXT,version_number INTEGER,name TEXT,created_at_unix_nanos INTEGER,published_at_unix_nanos INTEGER,PRIMARY KEY(tenant,price_book_id,version_id),FOREIGN KEY(tenant,price_book_id) REFERENCES crm_catalog_price_book_records(tenant,id));
      CREATE TABLE crm_sales_quote_events(tenant TEXT,quote_id TEXT,version INTEGER,snapshot TEXT,PRIMARY KEY(tenant,quote_id,version));
      CREATE TABLE crm_catalog_receipts(tenant TEXT,key TEXT,state TEXT,PRIMARY KEY(tenant,key));
      CREATE TRIGGER crm_catalog_item_create_version AFTER INSERT ON crm_catalog_item_records BEGIN SELECT 1; END;
      CREATE TRIGGER crm_catalog_item_next_version AFTER UPDATE OF current_version_id ON crm_catalog_item_records BEGIN SELECT 1; END;
      CREATE TRIGGER crm_catalog_item_version_immutable BEFORE UPDATE ON crm_catalog_item_versions BEGIN SELECT 1; END;
      CREATE TRIGGER crm_catalog_price_book_create_version AFTER INSERT ON crm_catalog_price_book_records BEGIN SELECT 1; END;
      CREATE TRIGGER crm_catalog_price_book_next_version AFTER UPDATE OF current_version_id ON crm_catalog_price_book_records BEGIN SELECT 1; END;
      CREATE TRIGGER crm_catalog_price_book_version_immutable BEFORE UPDATE ON crm_catalog_price_book_versions BEGIN SELECT 1; END;`);
    if(populated)db.exec(`INSERT INTO crm_catalog_item_records VALUES('a','i','old',1,'old','product','SKU','Device','','','','each','active',10,'{}');
      INSERT INTO crm_catalog_item_versions VALUES('a','i','old',1,'product','SKU','Device','','','','each','active',10,20,NULL);
      INSERT INTO crm_catalog_price_book_records VALUES('a','b','old',1,'old','Standard',10,'{}');
      INSERT INTO crm_catalog_price_book_versions VALUES('a','b','old',1,'Standard',10,20);
      INSERT INTO crm_sales_quote_events VALUES('a','old-quote',1,'{"calculation":{"net_minor":"100"}}');
      INSERT INTO crm_catalog_receipts VALUES('a','old-key','{"version_id":"old"}');`);
    const rows=table=>db.prepare('SELECT * FROM '+table).all();
    const oldQuotes=rows('crm_sales_quote_events'),oldReceipts=rows('crm_catalog_receipts');
    db.exec(migration);
    if(populated){
      assert.equal(rows('crm_catalog_item_versions')[0].cost_schedule,null);
      assert.equal(rows('crm_catalog_price_book_versions')[0].minimum_margin_bps,null);
    }
    const state=JSON.stringify({cost_schedule:{costs:[{currency_code:'USD',unit_amount_minor_units:0,source_reference:'zero-cost',effective_from_unix_nanos:20,effective_to_unix_nanos:null}]}});
    db.prepare("INSERT INTO crm_catalog_item_records VALUES('b','i','v1',1,NULL,'product','SKU','Device','','','','each','active',10,?)").run(state);
    db.exec("INSERT INTO crm_catalog_price_book_records VALUES('b','b','v1',1,NULL,'Standard',10,'{\"minimum_margin_bps\":0}')");
    assert.equal(JSON.parse(db.prepare("SELECT cost_schedule FROM crm_catalog_item_versions WHERE tenant='b'").get().cost_schedule).costs[0].unit_amount_minor_units,0);
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b'").get().minimum_margin_bps,0);
    assert.throws(()=>db.exec("UPDATE crm_catalog_item_versions SET cost_schedule=NULL,published_at_unix_nanos=30 WHERE tenant='b'"),/CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_price_book_versions SET minimum_margin_bps=1,published_at_unix_nanos=30 WHERE tenant='b'"),/CATALOG_PUBLISHED_PRICE_BOOK_VERSION_IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_item_records SET state='{}',published_version_id='v1' WHERE tenant='b'"),/CATALOG_COST_SOURCE_MISMATCH/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_price_book_records SET state='{}',published_version_id='v1' WHERE tenant='b'"),/CATALOG_MARGIN_RULE_SOURCE_MISMATCH/);
    db.exec("UPDATE crm_catalog_item_records SET published_version_id='v1' WHERE tenant='b'; UPDATE crm_catalog_item_versions SET published_at_unix_nanos=30 WHERE tenant='b'; UPDATE crm_catalog_price_book_records SET published_version_id='v1' WHERE tenant='b'; UPDATE crm_catalog_price_book_versions SET published_at_unix_nanos=30 WHERE tenant='b'");
    db.exec("UPDATE crm_catalog_item_records SET current_version_id='v2',current_version_number=2,state='{\"cost_schedule\":{\"costs\":[]}}' WHERE tenant='b'; UPDATE crm_catalog_price_book_records SET current_version_id='v2',current_version_number=2,state='{\"minimum_margin_bps\":5000}' WHERE tenant='b'");
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b' AND version_id='v1'").get().minimum_margin_bps,0);
    assert.equal(db.prepare("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant='b' AND version_id='v2'").get().minimum_margin_bps,5000);
    assert.deepEqual(rows('crm_sales_quote_events'),oldQuotes);
    assert.deepEqual(rows('crm_catalog_receipts'),oldReceipts);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally {db.close();}
});
