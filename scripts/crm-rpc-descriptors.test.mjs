import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {descriptorMethods,validateBindings,validateRuntime,targetMethods,MethodOptions_IdempotencyLevel} from "./crm-rpc-descriptors.mjs";
const descriptor=process.env.CRM_PROTO_DESCRIPTOR_FILE;
const source=process.env.CRM_MODULE_COVERAGE_REPORT;
if(!descriptor||!source)throw Error("compiled Buf descriptor and module report required");
const available=descriptorMethods(readFileSync(descriptor));
const actual=JSON.parse(readFileSync(source,"utf8"));
test("canonical RPC owner bindings derive wire types from Buf descriptors",()=>{
 assert.ok(validateBindings(actual,available).size>0);
});
const path="/crm.parties.v3.PartyService/GetParty";
function fixture(){
 const report=structuredClone(actual);
 const bindings=validateBindings(report,available);
 const methods=targetMethods(available);
 const writes=methods.filter(p=>available.get(p).idempotency===MethodOptions_IdempotencyLevel.IDEMPOTENT);
 const evidence={source_sha:report.source_sha,result:"PASS",features:["native-ci"],
  committed_rpc_calls:[...writes],no_change_rpc_calls:[],unauthenticated_denials:[...methods],viewer_denials:[...writes],
  successful_rpc_calls:[...methods],rpc:{compiled_policy_check:true,
   method_owners:Object.fromEntries(methods.map(p=>[p,bindings.get(p).module_id])),
   registered_methods:[...methods],
   policies:methods.map(p=>[p,{permission:writes.includes(p)?"Write":"Read"}])}};
 return {report,evidence};
}
const verify=({report,evidence},methods=available)=>
 validateRuntime(report.source_sha,methods,validateBindings(report,methods),evidence);
function reject(name,mutate,pattern){
 test(name,()=>{
  const input=fixture();mutate(input);
  assert.throws(()=>verify(input),pattern);
 });
}
test("idempotent no-change RPC outcomes are explicit and need no fake mutation receipt",()=>{
 const input=fixture();
 const path=input.evidence.committed_rpc_calls.pop();
 input.evidence.no_change_rpc_calls.push(path);
 assert.doesNotThrow(()=>verify(input));
});
test("one idempotent method can prove both committed and unchanged outcomes",()=>{
 const input=fixture();
 const method=input.evidence.committed_rpc_calls[0];
 input.evidence.no_change_rpc_calls.push(method);
 assert.doesNotThrow(()=>verify(input));
 input.evidence.no_change_rpc_calls.push(method);
 assert.throws(()=>verify(input),/duplicate /);
});
test("synthetic evidence fixture exercises the validator, not the Worker",()=>{
 assert.deepEqual(verify(fixture()).registered,targetMethods(available));
});
test("SelfWrite requires idempotent Protobuf and authenticated coverage without broad viewer role denial",()=>{
 const input=fixture();
 const method="/crm.consents.v2.ConsentAuthorizationService/GrantVerifiedEmailConsent";
 const policy=input.evidence.rpc.policies.find(([path])=>path===method);
 assert.ok(policy);
 policy[1].permission="SelfWrite";
 input.evidence.viewer_denials=input.evidence.viewer_denials.filter(path=>path!==method);
 assert.doesNotThrow(()=>verify(input));
});
reject("missing executed evidence fails",r=>{r.evidence=null;},/executed workerd evidence required/);
reject("stale evidence fails",r=>{r.evidence.source_sha="0".repeat(40);},/stale runtime evidence/);
reject("missing policy fails",r=>{r.evidence.rpc.policies=[];},/permission denial coverage|missing or invalid compiled policy/);
reject("unregistered policy fails",r=>{
 r.evidence.rpc.policies.push(["/crm.missing.v1.Service/Method",{permission:"Read"}]);
},/policy without registered RPC/);
test("receipt coverage identifies missing, unexpected and duplicate calls with their manifest owners",()=>{
 const input=fixture();
 const receipts=input.evidence.committed_rpc_calls;
 const missing=receipts.pop();
 const duplicate=receipts[0];
 receipts.push(path,duplicate,duplicate);
 const owners=input.evidence.rpc.method_owners;
 assert.throws(()=>verify(input),{message:"CRM_RPC_DESCRIPTOR_VIOLATION: "+
  "typed write outcome coverage vs idempotent Buf methods: "+
  "missing "+missing+" (owner: "+owners[missing]+"); "+
  "unexpected "+path+" (owner: crm.parties); "+
  "duplicate "+duplicate+" (owner: "+owners[duplicate]+")"});
});
reject("absent receipt evidence identifies the evidence category",r=>{
 delete r.evidence.committed_rpc_calls;
},/typed write outcome coverage vs idempotent Buf methods: expected an array of RPC paths/);
reject("missing successful call fails",r=>{r.evidence.successful_rpc_calls=[];},/missing successful executed call/);
reject("manual request type cannot override Buf",r=>{
 r.report.modules.find(m=>m.module_id==="crm.parties").rpc_bindings.find(b=>b.path===path).request="wrong";
},/input\/output types must come from Buf descriptors/);
reject("missing exact owner binding fails",r=>{
 const m=r.report.modules.find(m=>m.module_id==="crm.parties");
 m.rpc_bindings=m.rpc_bindings.filter(b=>b.path!==path);
},/absent from canonical module.yaml binding/);
reject("swapping Party and Account bindings between linked modules fails",r=>{
 const party=r.report.modules.find(m=>m.module_id==="crm.parties").rpc_bindings.find(b=>b.path===path);
 const account=r.report.modules.find(m=>m.module_id==="crm.customer-accounts").rpc_bindings.find(b=>b.path.endsWith("/GetAccount")&&b.path.includes(".v2."));
 [party.path,account.path]=[account.path,party.path];
},/registered by crm\..+, declared by crm\./);
reject("unlinked owner fails",r=>{
 r.report.modules.find(m=>m.module_id==="crm.parties").linked=false;
},/owner is not linked/);
test("router mismatch identifies a missing registration and an unexpected RPC without a known owner",()=>{
 const input=fixture();
 const methods=input.evidence.rpc.registered_methods;
 const extra="/crm.unknown.v2.Service/Extra";
 methods[methods.indexOf(path)]=extra;
 assert.throws(()=>verify(input),{message:"CRM_RPC_DESCRIPTOR_VIOLATION: "+
  "compiled router registration vs active Buf descriptors: missing "+path+
  " (owner: crm.parties); unexpected "+extra});
});
reject("duplicate registration names the method and owner",r=>{r.evidence.rpc.registered_methods.push(path);},
 /duplicate \/crm\.parties\.v3\.PartyService\/GetParty \(owner: crm\.parties\)/);
reject("missing method fails even if policy and calls omit it",r=>{
 r.evidence.rpc.registered_methods=r.evidence.rpc.registered_methods.filter(p=>p!==path);
 r.evidence.rpc.policies=r.evidence.rpc.policies.filter(([p])=>p!==path);
 r.evidence.successful_rpc_calls=r.evidence.successful_rpc_calls.filter(p=>p!==path);
},/compiled router registration vs active Buf descriptors: missing/);

reject("read method cannot acquire a mutation policy",r=>{r.evidence.rpc.policies.find(([p])=>p===path)[1].permission="Write";},/permission denial coverage|policy effect differs from Protobuf/);
reject("missing unauthenticated scenario fails",r=>{r.evidence.unauthenticated_denials.pop();},/authentication denial coverage/);
reject("missing denied mutation scenario fails",r=>{r.evidence.viewer_denials.pop();},/permission denial coverage/);
test("future v4 and v10 RPCs must enter the required scope without a registry edit",()=>{
 for(const version of [4,10]){
  const extended=new Map(available);
  const future="/crm.parties.v"+version+".PartyService/GetParty";
  extended.set(future,{...available.get(path),file:"crm/parties/v"+version+"/party.proto",
    package:"crm.parties.v"+version});
  assert.ok(targetMethods(extended).includes(future));
  const input=fixture();
  assert.throws(()=>validateBindings(input.report,extended),/active RPC absent from canonical module.yaml binding/);
  input.report.modules.find(module=>module.module_id==="crm.parties").rpc_bindings.push({path:future});
  assert.throws(()=>verify(input,extended),{message:"CRM_RPC_DESCRIPTOR_VIOLATION: "+
   "compiled router registration vs active Buf descriptors: missing "+future+" (owner: crm.parties)"});
 }
});
