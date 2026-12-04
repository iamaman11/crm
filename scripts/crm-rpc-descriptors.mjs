// Protobuf and ownership are parsed by their standard decoders.
// Runtime evidence is produced only by the completed signed workerd suite.
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {resolve,dirname} from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const requireClient=createRequire(resolve(root,"packages/client/package.json"));
const {fromBinary}=requireClient("@bufbuild/protobuf");
const {FileDescriptorSetSchema,MethodOptions_IdempotencyLevel}=requireClient("@bufbuild/protobuf/wkt");
export {MethodOptions_IdempotencyLevel};
const fail=message=>{throw Error("CRM_RPC_DESCRIPTOR_VIOLATION: "+message);};
export function descriptorMethods(bytes){
 const set=fromBinary(FileDescriptorSetSchema,bytes);
 const methods=new Map();
 for(const file of set.file)for(const service of file.service)for(const method of service.method){
  const path="/"+file.package+"."+service.name+"/"+method.name;
  if(methods.has(path))fail("duplicate method descriptor "+path);
  methods.set(path,{file:file.name,package:file.package,
   request:method.inputType.replace(/^\./,""),response:method.outputType.replace(/^\./,""),
   idempotency:method.options?.idempotencyLevel});
 }
 return methods;
}
export function validateBindings(report,available){
 const bound=new Map();
 for(const module of report.modules)for(const binding of module.rpc_bindings){
  if(bound.has(binding.path))fail("duplicate canonical RPC ownership "+binding.path);
  const descriptor=available.get(binding.path);
  if(!descriptor)fail("canonical RPC absent from Buf descriptor "+binding.path);
  if("request" in binding||"response" in binding)
   fail("RPC input/output types must come from Buf descriptors "+binding.path);
  bound.set(binding.path,{...binding,request:descriptor.request,response:descriptor.response,
   module_id:module.module_id,linked:module.linked});
 }
 for(const path of targetMethods(available)){
  const binding=bound.get(path);
  if(!binding)fail("active RPC absent from canonical module.yaml binding "+path);
  if(!binding.linked)fail("RPC owner is not linked into Worker "+path);
 }
 return bound;
}
// Select the Cloudflare generation of contracts from compiled file descriptors.
// Historical v1 and superseded Party v2 remain available to other consumers.
// Later versions automatically enter the required scope; omission cannot pass.
const activeVersions=JSON.parse(readFileSync(resolve(root,"apps/cloudflare-crm/active-proto-versions.json"),"utf8"));
export function isActiveProtoFile(name){
 const file=/^crm\/([^/]+)\/v([1-9][0-9]*)\/[^/]+\.proto$/.exec(name);
 return !!file&&Number(file[2])>=(activeVersions.domain_minimums[file[1]]??activeVersions.minimum_version);
}
export function targetMethods(available){
 return [...available].filter(([,definition])=>isActiveProtoFile(definition.file))
  .map(([path])=>path).sort();
}

function requireMatchingPaths(label,actual,expected,bound,additional=[]){
 const seen=new Set();
 const duplicates=new Set();
 // Separate outcome categories may legitimately cover the same method.
 // Duplicates within any category are still invalid evidence.
 for(const group of [actual,additional]){
  if(!Array.isArray(group))fail(label+": expected an array of RPC paths");
  const category=new Set();
  for(const path of group){
   if(typeof path!=="string")fail(label+": expected a string RPC path");
   if(category.has(path))duplicates.add(path);
   category.add(path);
   seen.add(path);
  }
 }
 const required=new Set(expected);
 const differences=[];
 for(const [kind,paths] of [
  ["missing",required.difference(seen)],
  ["unexpected",seen.difference(required)],
  ["duplicate",duplicates],
 ]){
  for(const path of [...paths].sort()){
   const owner=bound.get(path)?.module_id;
   differences.push(kind+" "+path+(owner?" (owner: "+owner+")":""));
  }
 }
 if(differences.length)fail(label+": "+differences.join("; "));
}

export function validateRuntime(sourceSha,available,bound,evidence){
 if(evidence?.result!=="PASS")
  fail("executed workerd evidence required");
 if(evidence.source_sha!==sourceSha)fail("stale runtime evidence");
 if(JSON.stringify(evidence.features)!==JSON.stringify(["native-ci"]))
  fail("native-ci feature evidence required");
 const rpc=evidence.rpc;
 if(rpc?.compiled_policy_check!==true)fail("compiled policy check failed");
 const expected=targetMethods(available);
 requireMatchingPaths("compiled router registration vs active Buf descriptors",
  rpc.registered_methods,expected,bound);
 const registered=new Set(rpc.registered_methods);
 if(!registered.size)fail("empty registered methods");
 const policies=new Map(rpc.policies);
 if(policies.size!==rpc.policies.length)fail("duplicate compiled policy");
 const success=new Set(evidence.successful_rpc_calls);
 for(const path of registered){
  if(!available.has(path))fail("registered RPC absent from Buf descriptor "+path);
  if(!bound.has(path))fail("registered RPC absent from canonical module.yaml binding "+path);
  if(!bound.get(path).linked)fail("RPC owner is not linked into Worker "+path);
  const declaredOwner=bound.get(path).module_id;
  const compiledOwner=rpc.method_owners?.[path];
  if(compiledOwner!==declaredOwner)
   fail(path+" registered by "+compiledOwner+", declared by "+declaredOwner);
  const rule=policies.get(path);
  if(!rule||!["Read","AdminRead","Write","SelfWrite"].includes(rule.permission))fail("missing or invalid compiled policy "+path);
  const definition=available.get(path);
  {
   const expected=["Write","SelfWrite"].includes(rule.permission)
    ?MethodOptions_IdempotencyLevel.IDEMPOTENT:MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS;
   if(definition.idempotency!==expected)fail("compiled policy effect differs from Protobuf "+path);
  }
  if(!success.has(path))fail("registered RPC missing successful executed call "+path);
 }
 for(const path of policies.keys())if(!registered.has(path))fail("policy without registered RPC "+path);
 for(const path of success)if(!registered.has(path))fail("executed RPC without registration "+path);
 const committed=evidence.committed_rpc_calls;
 const unchanged=evidence.no_change_rpc_calls;
 if(!Array.isArray(committed))fail("typed write outcome coverage vs idempotent Buf methods: expected an array of RPC paths");
 if(!Array.isArray(unchanged))fail("typed no-change coverage vs idempotent Buf methods: expected an array of RPC paths");
 requireMatchingPaths("typed write outcome coverage vs idempotent Buf methods",
  committed,expected.filter(path=>
   available.get(path).idempotency===MethodOptions_IdempotencyLevel.IDEMPOTENT),bound,unchanged);
 requireMatchingPaths("authentication denial coverage vs registered methods",
  evidence.unauthenticated_denials,registered,bound);
 requireMatchingPaths("permission denial coverage vs compiled Write/AdminRead policy",
  evidence.viewer_denials,[...policies].filter(([,rule])=>
   rule.permission==="Write"||rule.permission==="AdminRead").map(([path])=>path),bound);
 requireMatchingPaths("compiled ownership vs registered methods",
  Object.keys(rpc.method_owners),registered,bound);
 return {registered:[...registered].sort()};
}
export function run(){
 const descriptor=process.argv[2],reportFile=process.env.CRM_MODULE_COVERAGE_REPORT;
 if(!descriptor||!reportFile)fail("Buf descriptor and module report required");
 const available=descriptorMethods(readFileSync(descriptor));
 const report=JSON.parse(readFileSync(reportFile,"utf8"));
 if(report?.schema_version!==2)fail("generated module report schema must be 2");
 const sha=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
 if(report.source_sha!==sha)fail("stale module inventory");
 const bound=validateBindings(report,available);
 const required=process.argv.includes("--require-runtime");
 const proofFile=process.env.CRM_RPC_RUNTIME_PROOF;
 if(required&&!proofFile)fail("executed workerd evidence required");
 const runtime=required
  ?validateRuntime(sha,available,bound,JSON.parse(readFileSync(proofFile,"utf8")))
  :null;
 console.log(JSON.stringify({event:"crm.protobuf-descriptor-coverage",result:"PASS",
  scope:runtime?"compiled router/policy and successful workerd calls":"manifest/descriptor signatures only",
  runtime_evidence:runtime?"EXECUTED":"NOT_EXECUTED",
  canonical_bindings:bound.size,total_schema_methods:available.size,...runtime}));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))run();
