import assert from "node:assert/strict";
import {test} from "node:test";
import {mergeNativeProofs} from "../scripts/merge-native-proof.mts";
const sha="a".repeat(40);
const rpc={compiled_policy_check:true,registered_methods:["read","write"],policies:[["read",{permission:"Read"}],["write",{permission:"Write"}]]};
const common={source_sha:sha,result:"PASS",features:["native-ci"],rpc,
 artifact:{"index.js":"b".repeat(64),"index_bg.wasm":"c".repeat(64)},
 authentication:"production JWKS path",fixture_access:"D1 binding",runtime:"Wrangler createTestHarness/workerd"};
const core={...common,group:"core",successful_rpc_calls:["read"],committed_rpc_calls:[],no_change_rpc_calls:[],
 unauthenticated_denials:["read","write"],viewer_denials:["write"],
 access_key_cache:{result:"PASS",ttl_seconds:300,rotation_refresh:true,previous_key_overlap:true,unknown_kid_denied:true}};
const scale={...common,group:"scale",successful_rpc_calls:["write"],committed_rpc_calls:["write"],no_change_rpc_calls:[],
 unauthenticated_denials:[],viewer_denials:[]};
test("native group proof merges actual RPC and receipt sets only on the same SHA/artifact",()=>{
 const proof=mergeNativeProofs(core,scale,sha);
 assert.deepEqual(proof.successful_rpc_calls,["read","write"]);
 assert.deepEqual(proof.committed_rpc_calls,["write"]);
 assert.deepEqual(proof.groups,["core","scale"]);
});
test("native proof fails closed on missing, failed, empty, stale, mixed-artifact or incomplete groups",()=>{
 for(const candidate of [undefined, {...scale,group:"core"},{...scale,result:"FAIL"},
   {...scale,source_sha:"d".repeat(40)},{...scale,features:["native"]},
   {...scale,artifact:{...scale.artifact,"index.js":"d".repeat(64)}},
   {...scale,rpc:{...rpc,registered_methods:["read"]}},
   {...scale,successful_rpc_calls:[],committed_rpc_calls:[]},
   {...scale,successful_rpc_calls:["read"],committed_rpc_calls:[]},
   {...scale,committed_rpc_calls:[]}]){
   assert.throws(()=>mergeNativeProofs(core,candidate,sha));
 }
 assert.throws(()=>mergeNativeProofs({...core,viewer_denials:[]},scale,sha));
});
