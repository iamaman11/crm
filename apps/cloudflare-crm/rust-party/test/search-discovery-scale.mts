// Native scale proof: one canonical seed per kind, disposable padding through
// the SAME D1 constraints/triggers; every measured search uses signed Connect.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import type {TestHarness} from "wrangler";
import {KnowledgeService,ArticleRevisionStatus} from "../../../../packages/client/gen/crm/knowledge/v2/article_pb.js";
import {DocumentService,DocumentKind,DocumentSourceKind,DocumentStatus} from "../../../../packages/client/gen/crm/documents/v2/document_pb.js";
import {OrderService,OrderStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {fixtureRpc} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch; sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  testHarness:TestHarness; admin:string; viewer:string; tenantB:string; reviewer:string;reviewerEmail:string;
  sourceSha:string; orderId:string; accountId:string;
};
const pageSize=15,padding=2048,matching=31;
type Reading={ids:string[];next:string};
type Measurement={request_id:string;elapsed_ms:number;response_bytes:number;returned_rows:number};
async function measured(dispatch:RpcDispatch, read:(dispatch:RpcDispatch)=>Promise<Reading>){
  let bytes=-1,requestId="";
  const begin=performance.now();
  const result=await read(async(path,options)=>{
    const response=await dispatch(path,options);
    requestId=response.headers.get("x-request-id")??"";
    return {status:response.status,headers:response.headers,json:()=>response.json(),
      arrayBuffer:async()=>{const value=await response.arrayBuffer();bytes=value.byteLength;return value;}};
  });
  assert.ok(requestId&&bytes>=0,"signed Connect response and actual wire byte length required");
  assert.ok(result.ids.length<=pageSize);
  return {result,metric:{request_id:requestId,elapsed_ms:Math.round(performance.now()-begin),
    response_bytes:bytes,returned_rows:result.ids.length} satisfies Measurement};
}
type Read=(dispatch:RpcDispatch,identity:string,query:string,cursor:string)=>Promise<Reading>;
async function sample(dispatch:RpcDispatch,read:Read,identity:string,query:string){
  const first=await measured(dispatch,d=>read(d,identity,query,""));
  assert.equal(first.result.ids.length,15);assert.ok(first.result.next);
  const second=await measured(dispatch,d=>read(d,identity,query,first.result.next));
  assert.equal(second.result.ids.length,15);assert.ok(second.result.next);
  const third=await measured(dispatch,d=>read(d,identity,query,second.result.next));
  assert.equal(third.result.ids.length,1);assert.equal(third.result.next,"");
  const miss=await measured(dispatch,d=>read(d,identity,query+"-absent",""));
  assert.deepEqual(miss.result,{ids:[],next:""});
  const ids=[...first.result.ids,...second.result.ids,...third.result.ids];
  assert.equal(new Set(ids).size,matching);assert.deepEqual(ids,[...ids].sort());
  return {ids,pages:[first,second,third,miss]};
}

export async function verifySearchDiscoveryScale(f:Fixture){
  const {dispatch,sql,admin,viewer,tenantB,reviewer,reviewerEmail}=f;
  const km=KnowledgeService.method,dm=DocumentService.method;
  const unique=randomUUID(),hit="Wave7 discovery hit "+unique,pad="Wave7 discovery padding "+unique;
  const key=(label:string)=>({idempotencyKey:"w7-scale-"+label+"-"+unique});
  const pre=(label:string,expectedVersion:bigint)=>({...key(label),expectedVersion});
  const kseed=async(prefix:string,title:string)=>{
    const ref={articleId:prefix+"0000",revisionId:prefix+"0000-rev",locale:"ru"};
    const content={title,summary:"Synthetic scale summary",body:"Synthetic scale content ".repeat(100),
      category:"Wave7 scale",tags:["synthetic"],source:"Native fixture"};
    const created=await fixtureRpc(dispatch,km.createArticleRevision,admin,{...ref,content,expectedPreviousRevision:0n,precondition:key(prefix)});
    assert.equal(created.body.revision?.status,ArticleRevisionStatus.DRAFT);
    await fixtureRpc(dispatch,km.submitArticleReview,admin,{...ref,precondition:pre(prefix+"submit",1n)});
    const published=await fixtureRpc(dispatch,km.publishArticleRevision,reviewer,{...ref,precondition:pre(prefix+"publish",2n)});
    assert.equal(published.body.revision?.status,ArticleRevisionStatus.PUBLISHED);
    return {prefix,revisionId:ref.revisionId,draftKey:key(prefix).idempotencyKey};
  };
  const kHit=await kseed("w7-scale-k-z-hit-",hit),kPad=await kseed("w7-scale-k-a-pad-",pad);
  // Clone the original typed draft receipt. Native D1 must accept every
  // create/submit/publish transition and produce its own immutable audit/receipt.
  const cloneKnowledge=async(seed:typeof kHit,count:number)=>{
    for(let start=1;start<=count;start+=256){
      const last=Math.min(count,start+255);
      await sql("WITH RECURSIVE seq(i) AS (SELECT ? UNION ALL SELECT i+1 FROM seq WHERE i<?), ids(id) AS (SELECT ?||printf('%04d',i) FROM seq) "+
        "INSERT INTO crm_knowledge_revisions(tenant,article_id,revision_id,locale,revision_number,version,status,state,actor,action,idem_key,idem_digest,request_id) "+
        "SELECT r.tenant,ids.id,ids.id||'-rev',json_extract(r.state,'$.locale'),1,1,'draft',"+
        "json_set(r.state,'$.article_id',ids.id,'$.revision_id',ids.id||'-rev'),json_extract(r.state,'$.author_identity'),'create',"+
        "ids.id||'-create',lower(hex(randomblob(32))),lower(hex(randomblob(16))) FROM ids CROSS JOIN crm_knowledge_receipts r WHERE r.tenant='tenant-a' AND r.key=?",
        start,last,seed.prefix,seed.draftKey);
      const from=seed.prefix+String(start).padStart(4,"0")+"-rev",to=seed.prefix+String(last).padStart(4,"0")+"-rev";
      await sql("UPDATE crm_knowledge_revisions SET status='in_review',version=2,state=json_set(state,'$.status','in_review','$.version',2),"+
        "action='submit',idem_key=revision_id||'-submit',idem_digest=lower(hex(randomblob(32))),request_id=lower(hex(randomblob(16))) "+
        "WHERE tenant='tenant-a' AND revision_id BETWEEN ? AND ? AND status='draft'",from,to);
      await sql("UPDATE crm_knowledge_revisions SET status='published',version=3,state=json_set(state,'$.status','published','$.version',3,'$.reviewer_identity',?, "+
        "'$.published_at',(SELECT json_extract(s.state,'$.published_at') FROM crm_knowledge_revisions s WHERE s.tenant='tenant-a' AND s.revision_id=?)), "+
        "actor=?,action='publish',idem_key=revision_id||'-publish',idem_digest=lower(hex(randomblob(32))),request_id=lower(hex(randomblob(16))) "+
        "WHERE tenant='tenant-a' AND revision_id BETWEEN ? AND ? AND status='in_review'",reviewerEmail,seed.revisionId,reviewerEmail,from,to);
    }
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_knowledge_revisions WHERE tenant='tenant-a' AND revision_id LIKE ? AND status='published'",seed.prefix+"%"))[0]?.n,count+1);
  };
  // Actual current source and original typed template/document owner generate
  // the two canonical draft snapshots. Clones remain drafts, never issue money.
  const order=(await fixtureRpc(dispatch,OrderService.method.getOrder,viewer,{orderId:f.orderId})).body.order;
  assert.ok(order&&(order.status===OrderStatus.CONFIRMED||order.status===OrderStatus.FULFILLED));
  const dseed=async(prefix:string,title:string)=>{
    const templateId=prefix+"template";
    await fixtureRpc(dispatch,dm.publishDocumentTemplate,admin,{template:{templateId,revision:1n,kind:DocumentKind.PAYMENT_REQUEST,
      title,issuer:{name:"Synthetic scale supplier",paymentDetails:"TEST ONLY — not payable"}},precondition:key(prefix+"template")});
    const documentId=prefix+"0000";
    const response=await fixtureRpc(dispatch,dm.createDocument,admin,{documentId,templateId,templateRevision:1n,
      source:{kind:DocumentSourceKind.ORDER,sourceId:f.orderId,sourceVersion:order.version,accountId:f.accountId},
      note:"Synthetic scale note",precondition:key(prefix)});
    assert.equal(response.body.document?.status,DocumentStatus.DRAFT);
    return {prefix,documentId};
  };
  const dHit=await dseed("w7-scale-d-z-hit-",hit),dPad=await dseed("w7-scale-d-a-pad-",pad);
  const cloneDocuments=async(seed:typeof dHit,count:number)=>{
    for(let start=1;start<=count;start+=256){
      const last=Math.min(count,start+255);
      await sql("WITH RECURSIVE seq(i) AS (SELECT ? UNION ALL SELECT i+1 FROM seq WHERE i<?), ids(id) AS (SELECT ?||printf('%04d',i) FROM seq) "+
        "INSERT INTO crm_document_events(tenant,document_id,version,kind,status,account_id,source_id,source_version,template_id,template_revision,action,sequence,number,replaces_id,state,actor,request_id,idem_key,idem_digest,created_at_ms) "+
        "SELECT e.tenant,ids.id,e.version,e.kind,e.status,e.account_id,e.source_id,e.source_version,e.template_id,e.template_revision,e.action,e.sequence,e.number,e.replaces_id,"+
        "json_set(e.state,'$.id',ids.id),e.actor,lower(hex(randomblob(16))),ids.id||'-create',lower(hex(randomblob(32))),e.created_at_ms "+
        "FROM ids CROSS JOIN crm_document_events e WHERE e.tenant='tenant-a' AND e.document_id=? AND e.version=1",
        start,last,seed.prefix,seed.documentId);
    }
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_heads WHERE tenant='tenant-a' AND document_id LIKE ? AND status='draft'",seed.prefix+"%"))[0]?.n,count+1);
  };
  await cloneKnowledge(kHit,matching-1);
  await cloneDocuments(dHit,matching-1);
  const readK:Read=async(d,identity,query,cursor)=>{
    const {body}=await fixtureRpc(d,km.searchArticles,identity,{query,page:{pageSize,pageToken:cursor}});
    return {ids:body.revisions.map(r=>r.revisionId),next:body.pageInfo?.nextPageToken??""};
  };
  const readD:Read=async(d,identity,query,cursor)=>{
    const {body}=await fixtureRpc(d,dm.listDocuments,identity,{discoveryQuery:query,page:{pageSize,pageToken:cursor}});
    return {ids:body.documents.map(r=>r.documentId),next:body.pageInfo?.nextPageToken??""};
  };
  const beforeK=await sample(dispatch,readK,viewer,hit),beforeD=await sample(dispatch,readD,viewer,hit);
  const started=performance.now();
  await cloneKnowledge(kPad,padding);await cloneDocuments(dPad,padding);
  const fixtureMs=Math.round(performance.now()-started);
  const snapshot=async()=>({
    audit:await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"),
    knowledge:await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts WHERE tenant='tenant-a'"),
    documents:await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant='tenant-a'"),
  });
  const stateBefore=await snapshot();
  const afterK=await sample(dispatch,readK,viewer,hit),afterD=await sample(dispatch,readD,viewer,hit);
  for(const [before,after,read,prefix,suffix] of [
    [beforeK,afterK,readK,kHit.prefix,"-rev"],[beforeD,afterD,readD,dHit.prefix,""],
  ] as const){
    const expected=Array.from({length:matching},(_,i)=>prefix+String(i).padStart(4,"0")+suffix);
    assert.deepEqual(after.ids,expected);assert.deepEqual(before.ids,expected);
    assert.deepEqual(after.pages.map(p=>p.result),before.pages.map(p=>p.result));
    assert.deepEqual(after.pages.map(p=>p.metric.response_bytes),before.pages.map(p=>p.metric.response_bytes));
    assert.deepEqual(await read(dispatch,admin,hit,""),after.pages[0]?.result);
    assert.deepEqual(await read(dispatch,tenantB,hit,""),{ids:[],next:""});
  }
  assert.deepEqual(await snapshot(),stateBefore,"search must not write audit or receipts");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  // Wrangler's pinned native harness captures the actual Rust runtime events;
  // correlate by signed request id, not by a second SQL query or approximation.
  const events=new Map<string,Record<string,unknown>>();
  for(const log of f.testHarness.getLogs()){
    if(!log.message.includes('"event":"crm.native.search.read"'))continue;
    const value:unknown=JSON.parse(log.message);
    if(value&&typeof value==="object"&&"request_id" in value&&typeof value.request_id==="string"){
      events.set(value.request_id,{...value});
    }
  }
  const metrics=(sampled:typeof beforeK,operation:string)=>sampled.pages.map(({metric})=>{
    const event=events.get(metric.request_id);
    assert.ok(event,"missing actual D1 search metadata for "+operation+" "+metric.request_id);
    assert.equal(event.operation,operation);assert.equal(event.page_size,pageSize);
    const fetched=event.fetched_rows,rows=event.d1_rows_read,duration=event.d1_duration_ms;
    assert.ok(typeof fetched==="number"&&fetched>=metric.returned_rows&&fetched<=pageSize+1);
    assert.ok(typeof rows==="number"&&Number.isFinite(rows)&&rows>=0,"D1 rows_read unavailable");
    assert.ok(typeof duration==="number"&&Number.isFinite(duration)&&duration>=0,"D1 duration unavailable");
    return {...metric,d1_fetched_rows:fetched,d1_rows_read:rows,d1_duration_ms:duration};
  });
  console.log(JSON.stringify({event:"crm.search-discovery.scale",result:"PASS",source_sha:f.sourceSha,
    fixture_ms:fixtureMs,padding_per_owner:padding+1,matching_per_owner:matching,page_size:pageSize,
    page_order:["first","second","last","miss"],bounded_wire_bytes:true,filter_before_limit:true,
    stable_keyset:true,tenant_ab:true,viewer_admin_parity:true,read_only:true,original_d1:true,
    knowledge:{baseline:metrics(beforeK,"SearchArticles"),loaded:metrics(afterK,"SearchArticles")},
    documents:{baseline:metrics(beforeD,"ListDocuments"),loaded:metrics(afterD,"ListDocuments")}}));
}
