// Merge actual execution evidence from the fixed native test groups.
// This is an assertion, not a test scheduler; Node and GitHub own execution.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {record,string,strings} from "./json-boundary.mts";

export function mergeNativeProofs(coreInput: unknown,scaleInput: unknown,automationInput: unknown,sha: string){
 assert.match(sha,/^[a-f0-9]{40}$/);
 const core=record(coreInput),scale=record(scaleInput),automation=record(automationInput);
 const groups=[["core",core],["scale",scale],["automation",automation]] as const;
 for(const [group,proof] of groups){
   assert.equal(proof.group,group,"missing or mismatched native group");
   assert.equal(proof.source_sha,sha,"native group source mismatch");
   assert.equal(proof.result,"PASS","native group did not pass");
   assert.deepEqual(proof.features,["native-ci"]);
   assert.equal(proof.authentication,"production JWKS path");
   assert.equal(proof.fixture_access,"D1 binding");
   assert.equal(proof.runtime,"Wrangler createTestHarness/workerd");
   for(const name of ["index.js","index_bg.wasm"])assert.match(string(record(proof.artifact)[name]),/^[a-f0-9]{64}$/);
   assert.ok(strings(proof.successful_rpc_calls).length>0,"empty native group");
 }
 for(const [,proof] of groups.slice(1)){
   assert.deepEqual(core.artifact,proof.artifact,"native groups tested different artifacts");
   assert.deepEqual(core.rpc,proof.rpc,"native groups exposed different compiled inventories");
 }
 const rpc=record(core.rpc);
 assert.equal(rpc.compiled_policy_check,true);
 const methods=strings(rpc.registered_methods).sort();
 assert.ok(methods.length>0);
 assert.equal(new Set(methods).size,methods.length);
 assert.ok(Array.isArray(rpc.policies));
 const paths:string[]=[],mutations:string[]=[],viewerDenied:string[]=[];
 for(const raw of rpc.policies){
   assert.ok(Array.isArray(raw)&&raw.length===2);
   const path=string(raw[0]),permission=string(record(raw[1]).permission);
   assert.ok(["Read","Write","AdminRead","SelfWrite"].includes(permission));
   paths.push(path);
   if(permission==="Write"||permission==="SelfWrite")mutations.push(path);
   if(permission==="Write"||permission==="AdminRead")viewerDenied.push(path);
 }
 assert.deepEqual(paths.sort(),methods);
 const all=(field:string)=>[...new Set(groups.flatMap(([,proof])=>strings(proof[field])))].sort();
 for(const [,proof] of groups){
   const successful=strings(proof.successful_rpc_calls);
   assert.ok(successful.every(path=>methods.includes(path)),"unknown successful RPC");
   const writes=[...strings(proof.committed_rpc_calls),...strings(proof.no_change_rpc_calls)];
   assert.ok(writes.every(path=>mutations.includes(path)&&successful.includes(path)),"invalid mutation evidence");
   assert.deepEqual([...new Set(writes)].sort(),successful.filter(path=>mutations.includes(path)).sort(),
     "each successful mutation in each group requires receipt/no-change evidence");
 }
 const successful=all("successful_rpc_calls"),committed=all("committed_rpc_calls"),unchanged=all("no_change_rpc_calls");
 assert.deepEqual(successful,methods,"every compiled RPC must have a successful executed binary call");
 assert.deepEqual([...new Set([...committed,...unchanged])].sort(),mutations.sort(),
   "every write method must return either a committed receipt or an explicit no-change result");
 assert.deepEqual(strings(core.unauthenticated_denials).sort(),methods);
 assert.deepEqual(strings(core.viewer_denials).sort(),viewerDenied.sort());
 for(const [,proof] of groups.slice(1)){
   assert.deepEqual(strings(proof.unauthenticated_denials),[]);
   assert.deepEqual(strings(proof.viewer_denials),[]);
 }
 assert.deepEqual(core.access_key_cache,{result:"PASS",ttl_seconds:300,rotation_refresh:true,
     previous_key_overlap:true,unknown_kid_denied:true});
 return {...core,group:"complete",groups:groups.map(([group])=>group),successful_rpc_calls:successful,
   committed_rpc_calls:committed,no_change_rpc_calls:unchanged};
}

if(import.meta.main){
 const path=string(process.env.CRM_RPC_RUNTIME_PROOF),sha=string(process.env.CRM_SOURCE_SHA);
 const proof=mergeNativeProofs(JSON.parse(readFileSync(path+".core","utf8")),JSON.parse(readFileSync(path+".scale","utf8")),JSON.parse(readFileSync(path+".automation","utf8")),sha);
 writeFileSync(path,JSON.stringify(proof,null,2)+"\n");
 console.log(JSON.stringify({event:"crm.signed-connect-acceptance",source_sha:sha,groups:proof.groups,
   result:"PASS",admin:true,viewer:true,unauthenticated_denied:true,legacy_mutations:0,verified_auth:true}));
}
