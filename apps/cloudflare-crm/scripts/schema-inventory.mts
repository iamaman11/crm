// Derive the release schema from the canonical migrations with SQLite itself.
// No maintained table list, SQL parser, generated file, or runtime dependency.
import {createHash} from "node:crypto";
import {readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import assert from "node:assert/strict";
import {string} from "./json-boundary.mts";

export const crmSchemaInventorySql="SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name LIKE 'crm_%' ORDER BY type,name";

export function canonicalCrmSchema(migrationDir: string){
  const canonical=new DatabaseSync(":memory:");
  try{
    for(const name of readdirSync(migrationDir).filter(name=>name.endsWith(".sql")).sort())
      canonical.exec(readFileSync(join(migrationDir,name),"utf8"));
    return canonical.prepare(crmSchemaInventorySql).all().map(row=>({...row}));
  }finally{canonical.close();}
}

export function crmTableSetDigest(schema: readonly Record<string,unknown>[]): string{
  const names=schema.filter(row=>row.type==="table"&&string(row.name).startsWith("crm_"))
    .map(row=>string(row.name)).sort();
  assert.ok(names.includes("crm_tenants")&&names.every(name=>/^crm_[a-z0-9_]+$/.test(name)));
  assert.equal(new Set(names).size,names.length);
  return createHash("sha256").update(names.join("\n"),"utf8").digest("hex");
}
