import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MessageCompositionService,CompositionChannel as C} from "../../../../packages/client/gen/crm/communications/v2/message_composition_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const smsTemplateBody="W9D browser isolated reply";
export const smsSignatureBody="W9D SMS signature";
type Fixture={dispatch:RpcDispatch;sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string};
const pre=(expectedVersion?:bigint)=>({idempotencyKey:randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});

export async function verifyMessageComposition({dispatch,sql,admin,viewer,tenantB,knownService,unknownService}:Fixture){
  const rpc=MessageCompositionService.method;
  const template={templateId:"w9-sms-template",channel:C.SMS,locale:"ru",title:"W9D support SMS",body:smsTemplateBody,enabled:true,precondition:pre()};
  const list=(channel:C,locale:string,actor=viewer,includeDisabled=false)=>fixtureRpc(dispatch,rpc.listMessageTemplates,actor,{channel,locale,includeDisabled,page:{pageSize:25}});
  assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,viewer,template)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,knownService,template)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,unknownService,template)).status,401);
  for(const invalid of [{...template,locale:"RU"},{...template,locale:"en_us"},{...template,channel:C.UNSPECIFIED},
    {...template,body:""},{...template,body:"x".repeat(1601)},{...template,subject:"Not SMS"},{...template,title:" "}]){
    assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,admin,invalid)).status,400);
  }
  const created=await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,template);
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,template)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,admin,{...template,body:"changed"})).status,409);
  const receipt=await fixtureRpc(dispatch,rpc.getCompositionReceipt,admin,{idempotencyKey:template.precondition.idempotencyKey});
  assert.equal(receipt.body.resourceId,template.templateId);
  assert.equal(receipt.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getCompositionReceipt,viewer,{idempotencyKey:template.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getCompositionReceipt,tenantB,{idempotencyKey:template.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCompositionReceipt,knownService,{idempotencyKey:template.precondition.idempotencyKey})).status,403);
  assert.equal((await list(C.SMS,"ru")).body.templates[0]?.body,smsTemplateBody);
  assert.equal((await list(C.SMS,"en-US")).body.templates.length,0);
  assert.equal((await list(C.EMAIL,"ru")).body.templates.length,0);
  assert.equal((await list(C.SMS,"ru",tenantB)).body.templates.length,0);
  assert.equal((await fixtureRpcError(dispatch,rpc.listMessageTemplates,viewer,{channel:C.SMS,locale:"ru",includeDisabled:true,page:{pageSize:25}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.listMessageTemplates,knownService,{channel:C.SMS,locale:"ru",page:{pageSize:25}})).status,403);
  for(const channel of [C.TELEGRAM,C.EMAIL,C.WEB_CHAT]){
    const input={...template,templateId:"w9-composition-"+channel,channel,locale:"pl-PL",title:"Polski",body:"Dzień dobry",
      ...(channel===C.EMAIL?{subject:"Temat"}:{}),precondition:pre()};
    await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,input);
    const row=(await list(channel,"pl-PL")).body.templates[0];
    assert.equal(row?.body,input.body);
    assert.equal(row?.subject,channel===C.EMAIL?"Temat":undefined);
    assert.equal((await list(channel,"pl")).body.templates.length,0);
  }
  const disabled={...template,enabled:false,precondition:pre(1n)};
  await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,disabled);
  assert.equal((await list(C.SMS,"ru")).body.templates.length,0);
  assert.equal((await list(C.SMS,"ru",admin,true)).body.templates[0]?.enabled,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,admin,{...template,precondition:pre(1n)})).status,409);
  const rollback={...template,enabled:true,precondition:pre(2n)};
  await sql("CREATE TRIGGER fixture_composition_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.composition.template' BEGIN SELECT RAISE(ABORT,'FIXTURE_COMPOSITION_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.saveMessageTemplate,admin,rollback)).status,503);
    assert.equal((await list(C.SMS,"ru",admin,true)).body.templates[0]?.version,2n);
    assert.equal((await fixtureRpc(dispatch,rpc.getCompositionReceipt,admin,{idempotencyKey:rollback.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_composition_audit_rollback");}
  assert.equal((await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,rollback)).body.receipt?.resourceVersion,3n);
  const edits=["W9D edit A","W9D edit B"].map(body=>({...template,body,precondition:pre(3n)}));
  const race=await Promise.all(edits.map(input=>dispatchFixtureRpc(dispatch,rpc.saveMessageTemplate,admin,input)));
  assert.equal(race.filter(row=>row.status===200).length,1);
  assert.ok(race.every(row=>[200,409,503].includes(row.status)));
  assert.equal((await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,{...template,precondition:pre(4n)})).body.receipt?.resourceVersion,5n);
  // A second disabled template exercises administrative pagination without
  // creating a second active SMS picker row for the browser fixture.
  await fixtureRpc(dispatch,rpc.saveMessageTemplate,admin,{...template,templateId:"w9-sms-template-disabled",enabled:false,precondition:pre()});
  const firstPage=await fixtureRpc(dispatch,rpc.listMessageTemplates,admin,{channel:C.SMS,locale:"ru",includeDisabled:true,page:{pageSize:1}});
  assert.ok(firstPage.body.pageInfo?.nextPageToken);
  const token=firstPage.body.pageInfo.nextPageToken;
  assert.equal((await fixtureRpc(dispatch,rpc.listMessageTemplates,admin,{channel:C.SMS,locale:"ru",includeDisabled:true,page:{pageSize:1,pageToken:token}})).body.templates.length,1);
  assert.equal((await fixtureRpcError(dispatch,rpc.listMessageTemplates,admin,{channel:C.EMAIL,locale:"ru",includeDisabled:true,page:{pageSize:1,pageToken:token}})).status,400);

  const getSig=(actor=viewer,channel=C.SMS,locale="ru")=>fixtureRpc(dispatch,rpc.getMySignature,actor,{channel,locale});
  const empty=await getSig();assert.ok(empty.body.signatureId);assert.equal(empty.body.signature,undefined);
  const signature={channel:C.SMS,locale:"ru",body:smsSignatureBody,enabled:true,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,rpc.setMySignature,knownService,signature)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setMySignature,viewer,{...signature,body:""})).status,400);
  const saved=await fixtureRpc(dispatch,rpc.setMySignature,viewer,signature);
  assert.equal(saved.body.signatureId,empty.body.signatureId);
  assert.equal(saved.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.setMySignature,viewer,signature)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.setMySignature,viewer,{...signature,body:"Different"})).status,409);
  assert.equal((await getSig()).body.signature?.body,smsSignatureBody);
  assert.equal((await getSig(admin)).body.signature,undefined);
  assert.equal((await getSig(tenantB)).body.signature,undefined);
  assert.equal((await getSig(viewer,C.EMAIL)).body.signature,undefined);
  assert.equal((await getSig(viewer,C.SMS,"pl-PL")).body.signature,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.getMySignature,knownService,{channel:C.SMS,locale:"ru"})).status,403);
  const signatureReceipt=await fixtureRpc(dispatch,rpc.getCompositionReceipt,viewer,{idempotencyKey:signature.precondition.idempotencyKey});
  assert.equal(signatureReceipt.body.resourceId,saved.body.signatureId);
  assert.equal((await fixtureRpc(dispatch,rpc.getCompositionReceipt,admin,{idempotencyKey:signature.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  await fixtureRpc(dispatch,rpc.setMySignature,admin,{...signature,body:"Admin signature",precondition:pre()});
  assert.equal((await getSig(admin)).body.signature?.body,"Admin signature");
  assert.equal((await getSig()).body.signature?.body,smsSignatureBody);
  await fixtureRpc(dispatch,rpc.setMySignature,viewer,{...signature,body:"",enabled:false,precondition:pre(1n)});
  assert.equal((await getSig()).body.signature?.enabled,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.setMySignature,viewer,{...signature,precondition:pre(1n)})).status,409);
  await fixtureRpc(dispatch,rpc.setMySignature,viewer,{...signature,precondition:pre(2n)});
  const snapshot=async()=>sql("SELECT (SELECT COUNT(*) FROM crm_message_composition_receipts) receipts,(SELECT COUNT(*) FROM crm_audit WHERE action LIKE 'communications.composition.%') audits,(SELECT COUNT(*) FROM crm_sms_replies) replies");
  const before=await snapshot();
  await getSig();await list(C.SMS,"ru");await fixtureRpc(dispatch,rpc.getCompositionReceipt,viewer,{idempotencyKey:signature.precondition.idempotencyKey});
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-message-composition",result:"PASS",four_channels:true,exact_locale:true,personal_signature:true,role_tenant:true,version_conflict:true,atomic_rollback:true,read_no_mutation:true,physical_send:false}));
}
