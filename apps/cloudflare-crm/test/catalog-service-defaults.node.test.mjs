import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// Exact migration on a minimal populated predecessor, not a workerd proof.
const migration=readFileSync(process.env.CATALOG_SERVICE_MIGRATION??new URL('../migrations/0075_catalog_service_defaults.sql',import.meta.url),'utf8');
test('0075 preserves prior Catalog versions and pins immutable service defaults per tenant',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE crm_catalog_item_records(tenant TEXT,id TEXT,current_version_id TEXT,current_version_number INTEGER,published_version_id TEXT,kind TEXT,sku TEXT,name TEXT,description TEXT,category TEXT,family TEXT,unit TEXT,lifecycle TEXT,created_at_unix_nanos INTEGER,state TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_catalog_item_versions(tenant TEXT,item_id TEXT,version_id TEXT,version_number INTEGER,kind TEXT,sku TEXT,name TEXT,description TEXT,category TEXT,family TEXT,unit TEXT,lifecycle TEXT,created_at_unix_nanos INTEGER,published_at_unix_nanos INTEGER,PRIMARY KEY(tenant,item_id,version_id),FOREIGN KEY(tenant,item_id) REFERENCES crm_catalog_item_records(tenant,id));
      CREATE TABLE crm_catalog_receipts(tenant TEXT,key TEXT,state TEXT,PRIMARY KEY(tenant,key));
      CREATE TRIGGER crm_catalog_item_create_version AFTER INSERT ON crm_catalog_item_records BEGIN
        INSERT INTO crm_catalog_item_versions VALUES(NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL);
      END;
      CREATE TRIGGER crm_catalog_item_next_version AFTER UPDATE OF current_version_id ON crm_catalog_item_records WHEN NEW.current_version_id<>OLD.current_version_id BEGIN
        INSERT INTO crm_catalog_item_versions VALUES(NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL);
      END;
      CREATE TRIGGER crm_catalog_item_version_immutable BEFORE UPDATE ON crm_catalog_item_versions WHEN OLD.published_at_unix_nanos IS NOT NULL BEGIN SELECT RAISE(ABORT,'CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE'); END;
      INSERT INTO crm_catalog_item_records VALUES('a','item','v1',1,NULL,'product','SKU','Device','','','','each','active',100,'{"item_id":"item"}');
      UPDATE crm_catalog_item_versions SET published_at_unix_nanos=110;
      UPDATE crm_catalog_item_records SET published_version_id='v1';
      INSERT INTO crm_catalog_receipts VALUES('a','old-key','{"item_id":"item","version_id":"v1"}');`);
    const versions=()=>db.prepare('SELECT * FROM crm_catalog_item_versions ORDER BY tenant,item_id,version_number').all().map(row=>({...row}));
    const receipts=()=>db.prepare('SELECT * FROM crm_catalog_receipts ORDER BY tenant,key').all();
    const oldVersions=versions(),oldReceipts=receipts();db.exec(migration);
    assert.deepEqual(versions(),oldVersions.map(v=>({...v,service_terms:null})));
    assert.deepEqual(receipts(),oldReceipts);
    const warranty=months=>({sla:'inherit',warranty:{defined:{start:'delivery',duration:{calendar_months:months},timezone:'UTC',covered_service_codes:['repair'],excluded_service_codes:[],survives_contract_end:true}}});
    const state=months=>JSON.stringify({item_id:'item',service_terms:warranty(months)});
    const insert=(tenant,version,months)=>db.prepare("INSERT INTO crm_catalog_item_records VALUES(?, 'item',?,1,NULL,'product','SKU','Device','','','','each','active',200,?)").run(tenant,version,state(months));
    const next=(tenant,version,months)=>db.prepare("UPDATE crm_catalog_item_records SET current_version_id=?,current_version_number=current_version_number+1,created_at_unix_nanos=200,state=? WHERE tenant=? AND id='item'").run(version,state(months),tenant);
    const publish=(tenant,version,months)=>{
      db.exec('BEGIN');try{
        db.prepare("UPDATE crm_catalog_item_records SET published_version_id=?,state=? WHERE tenant=? AND id='item'").run(version,state(months),tenant);
        db.prepare("UPDATE crm_catalog_item_versions SET published_at_unix_nanos=250 WHERE tenant=? AND item_id='item' AND version_id=?").run(tenant,version);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    };
    next('a','v2',12);insert('b','v2',36);
    assert.deepEqual(JSON.parse(versions().find(v=>v.tenant==='a'&&v.version_id==='v2').service_terms),warranty(12));
    const before=versions();
    assert.throws(()=>publish('a','v2',99),/CATALOG_SERVICE_TERMS_SOURCE_MISMATCH/);
    assert.throws(()=>db.exec("UPDATE crm_catalog_item_versions SET service_terms='{}',published_at_unix_nanos=250 WHERE tenant='a' AND version_id='v2'"),/CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE/);
    assert.deepEqual(versions(),before);
    publish('a','v2',12);publish('b','v2',36);
    assert.throws(()=>db.exec("UPDATE crm_catalog_item_versions SET service_terms='{}' WHERE tenant='a' AND version_id='v2'"),/CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE/);
    next('a','v3',24);publish('a','v3',24);
    const by=(tenant,version)=>versions().find(v=>v.tenant===tenant&&v.version_id===version);
    assert.equal(by('a','v1').service_terms,null);
    assert.deepEqual(JSON.parse(by('a','v2').service_terms),warranty(12));
    assert.deepEqual(JSON.parse(by('a','v3').service_terms),warranty(24));
    assert.deepEqual(JSON.parse(by('b','v2').service_terms),warranty(36));
    assert.deepEqual(receipts(),oldReceipts);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{db.close();}
});
