import assert from "node:assert/strict";
import {createCipheriv,createHash,createHmac,randomBytes,randomUUID} from "node:crypto";
import {TelegramAccountService,TelegramInboxService,TelegramAccountMode,TelegramAccountPermission,EmailInboxService,EmailAccountMode} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {ContactPointService,ContactPointKind} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  runScheduled:()=>Promise<void>;admin:string;viewer:string;tenantB:string;partyId:string;caseId:string;
};
const pre=(expectedVersion?:bigint)=>({idempotencyKey:randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});
export async function verifyTelegramCaseIntake({dispatch,sql,runScheduled,admin,viewer,tenantB,partyId,caseId}:Fixture){
  const rpc=TelegramAccountService.method,inbox=TelegramInboxService.method;
  const queueId=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId})).body.case!.queueId;
  const accountId="w10-p378-tg-"+randomUUID(),peer="890123",runtime="service:telegram-runtime",adminIdentity="native-a@example.test";
  const registration={accountId,ownerIdentity:adminIdentity,mode:TelegramAccountMode.SHARED,
    expectedTelegramUserId:890124n,autoCaseQueueId:queueId,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createTelegramAccount,viewer,registration)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.createTelegramAccount,admin,{...registration,autoCaseQueueId:"missing-queue",precondition:pre()})).status,400);
  const created=await fixtureRpc(dispatch,rpc.createTelegramAccount,admin,registration);
  assert.equal(created.body.account?.autoCaseQueueId,queueId);
  assert.equal((await fixtureRpc(dispatch,rpc.createTelegramAccount,admin,registration)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createTelegramAccount,admin,{...registration,autoCaseQueueId:undefined})).status,409);
  // Same provider-free, encrypted observation seam as the existing MTProto native fixture.
  const runtimeName="crm-telegram-v1-"+createHash("sha256").update("crm-telegram-runtime-v1\0tenant-a\0"+accountId).digest("hex");
  await sql("UPDATE crm_telegram_accounts SET status='active',telegram_user_id=890124,session_ref=?,session_key_version=1,version=version+1,updated_at=updated_at+1,updated_by=?,request_id=? WHERE tenant='tenant-a' AND account_id=?",runtimeName+":1",runtime,randomUUID(),accountId);
  const grant=(identity:string)=>fixtureRpc(dispatch,rpc.setAccountGrant,admin,{accountId,subject:{owner:{case:"assigneeIdentity",value:identity}},
    permission:TelegramAccountPermission.READ,precondition:pre()});
  const ownerGrant=(await grant(adminIdentity)).body.grant!;
  await grant("native-viewer@example.test");
  const conversationId="telegram-conversation-"+randomUUID();
  await sql("INSERT INTO crm_telegram_conversations(tenant,conversation_id,account_id,peer_user_id,status,unread_count,version,created_at,updated_at,created_by,updated_by,created_request_id,updated_request_id,last_action) VALUES('tenant-a',?,?,?,'open',0,1,100,100,?,?,?,?,'create')",conversationId,accountId,peer,runtime,runtime,randomUUID(),randomUUID());
  const contactId="p378-tg-contact-"+randomUUID();
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId:contactId,partyId,kind:ContactPointKind.MESSAGING,value:"telegram:"+peer,preferred:false,precondition:pre()});
  await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:telegram-intake','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",randomUUID(),randomUUID(),randomUUID(),contactId);
  const domain="crm-telegram-message-v1";
  const key=createHmac("sha256",Buffer.from("47".repeat(32),"hex")).update([domain,"tenant-a",accountId,"1"].join("\0")).digest();
  async function observe(providerId:number){
    const id="telegram-message-"+randomUUID(),request=randomUUID(),at=(BigInt(Date.now())*1_000_000n).toString();
    const nonce=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,nonce);
    cipher.setAAD(Buffer.from([domain,"tenant-a",accountId,conversationId].join("\0")));
    const encrypted=Buffer.concat([cipher.update("Synthetic P378 Telegram message","utf8"),cipher.final(),cipher.getAuthTag()]);
    await sql("INSERT INTO crm_telegram_messages(tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,state,body_ciphertext,body_nonce,encryption_key_version,occurred_at,recorded_at,version,recorded_by,request_id,intake_contact_version,intake_session_generation,intake_grant_pin) "+
      "VALUES('tenant-a',?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),'inbound','telegram','received',X'"+encrypted.toString("hex")+"',X'"+nonce.toString("hex")+"',1,CAST(? AS INTEGER),CAST(? AS INTEGER),1,?,?,"+
      "(SELECT contact_version FROM crm_telegram_intake_grant_authority WHERE tenant='tenant-a' AND conversation_id=? ORDER BY grant_pin LIMIT 1),(SELECT session_generation FROM crm_telegram_intake_grant_authority WHERE tenant='tenant-a' AND conversation_id=? ORDER BY grant_pin LIMIT 1),(SELECT grant_pin FROM crm_telegram_intake_grant_authority WHERE tenant='tenant-a' AND conversation_id=? ORDER BY grant_pin LIMIT 1))",id,conversationId,String(providerId),peer,at,at,runtime,request,conversationId,conversationId,conversationId);
    return {id,request};
  }
  const unlinked=await observe(1);
  await fixtureRpc(dispatch,inbox.linkConversationToParty,admin,{conversationId,partyId,contactPointId:contactId,precondition:pre(1n)});
  assert.deepEqual(await sql("SELECT intake_contact_version v FROM crm_telegram_messages WHERE tenant='tenant-a' AND message_id=?",unlinked.id),[{v:null}]);
  const incoming=await observe(2);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant='tenant-a' AND source_id=?",accountId),[{n:1}]);
  await runScheduled();await runScheduled();
  const result=(await sql("SELECT id,actor,party_id,queue_id,request_id FROM crm_support_cases WHERE tenant='tenant-a' AND communication_channel='telegram' AND communication_source_id=? AND communication_record_id=?",accountId,incoming.id))[0];
  assert.ok(result?.id);assert.equal(result.actor,runtime);assert.equal(result.party_id,partyId);assert.equal(result.queue_id,queueId);assert.equal(result.request_id,incoming.request);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_events WHERE tenant='tenant-a' AND case_id=?",String(result.id)),[{n:1}]);
  assert.deepEqual(await sql("SELECT version,original_request_id FROM crm_support_receipts WHERE tenant='tenant-a' AND resource_kind='case' AND resource_id=?",String(result.id)),[{version:1,original_request_id:incoming.request}]);
  assert.deepEqual(await sql("SELECT actor,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND action='support.case.create' AND subject_id=?",String(result.id)),[{actor:runtime,request_id:incoming.request}]);
  const list=await fixtureRpc(dispatch,inbox.listMessages,viewer,{conversationId,page:{pageSize:20}});
  const found=list.body.entries.find(e=>e.entry.case==="message"&&e.entry.value.messageId===incoming.id);
  assert.ok(found?.entry.case==="message");assert.equal(found.entry.value.autoCaseId,result.id);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,tenantB,{conversationId,page:{pageSize:20}})).status,403);
  const revoked=await observe(3);
  await fixtureRpc(dispatch,rpc.revokeAccountGrant,admin,{grantId:ownerGrant.grantId,precondition:pre(ownerGrant.version)});
  await runScheduled();await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=? AND communication_record_id IN (?,?)",accountId,unlinked.id,revoked.id),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=?",accountId),[{n:1}]);
  // A fresh grant must never resurrect the observation made under the revoked grant.
  await grant(adminIdentity);
  await runScheduled();await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=? AND communication_record_id=?",accountId,revoked.id),[{n:0}]);
  const fresh=await observe(4);
  await runScheduled();await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=? AND communication_record_id=?",accountId,fresh.id),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=?",accountId),[{n:2}]);
  const beforeEdit=await observe(5);
  const current=(await fixtureRpc(dispatch,rpc.getAccountConnectionStatus,admin,{accountId})).body.account!;
  const disable={accountId,precondition:pre(current.version)};
  assert.equal((await fixtureRpcError(dispatch,rpc.configureAccountIntake,viewer,disable)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.configureAccountIntake,admin,{...disable,autoCaseQueueId:"missing-queue",precondition:pre(current.version)})).status,400);
  const disabled=await fixtureRpc(dispatch,rpc.configureAccountIntake,admin,disable);
  assert.equal(disabled.body.account?.autoCaseQueueId,undefined);
  assert.equal(disabled.body.receipt?.resourceVersion,current.version+1n);
  assert.equal((await fixtureRpc(dispatch,rpc.configureAccountIntake,admin,disable)).body.receipt?.replayed,true);
  const proof=await fixtureRpc(dispatch,rpc.getAccountMutationReceipt,admin,{accountId,receiptIdempotencyKey:disable.precondition.idempotencyKey});
  assert.equal(proof.body.confirmedMutation?.resourceVersion,current.version+1n);
  const duringDisabled=await observe(6);
  await runScheduled();await runScheduled();
  const afterDisable=(await fixtureRpc(dispatch,rpc.getAccountConnectionStatus,admin,{accountId})).body.account!;
  const enabled=await fixtureRpc(dispatch,rpc.configureAccountIntake,admin,{accountId,autoCaseQueueId:queueId,precondition:pre(afterDisable.version)});
  assert.equal(enabled.body.account?.autoCaseQueueId,queueId);
  await runScheduled();await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=? AND communication_record_id IN (?,?)",accountId,beforeEdit.id,duringDisabled.id),[{n:0}]);
  const afterEdit=await observe(7);
  await runScheduled();await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_source_id=? AND communication_record_id=?",accountId,afterEdit.id),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a' AND action='communications.telegram.account.configure_intake' AND subject_id=?",accountId),[{n:2}]);
  // Email uses the actual signed ingress and the same original scheduler/Case owner.
  const email=EmailInboxService.method,emailAccount="p378-email-"+randomUUID(),emailAddress=emailAccount+"@example.test";
  const sender="p378-sender-"+randomUUID()+"@example.test",emailContact="p378-email-contact-"+randomUUID();
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId:emailContact,partyId,kind:ContactPointKind.EMAIL,value:sender,preferred:false,precondition:pre()});
  await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:email-intake','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",randomUUID(),randomUUID(),randomUUID(),emailContact);
  await fixtureRpc(dispatch,email.createEmailAccount,admin,{accountId:emailAccount,ownerIdentity:"native-viewer@example.test",address:emailAddress,mode:EmailAccountMode.SHARED,ingressAdapterIdentity:adminIdentity,autoCaseQueueId:queueId,precondition:pre()});
  const emailInput=()=>({accountId:emailAccount,sourceId:"source-"+randomUUID(),messageId:"<"+randomUUID()+"@example.test>",sender,recipients:[emailAddress],subject:"P378 incoming Email",body:"Private Email fixture",occurredAtUnixNanos:BigInt(Date.now())*1_000_000n,precondition:pre()});
  const unauthenticated=await fixtureRpc(dispatch,email.ingestEmailObservation,admin,emailInput());
  const senderEvidence={authenticatedAddress:sender,contactPointId:emailContact,contactVersion:2n,evidenceRef:"fixture:authenticated-sender"};
  assert.equal((await fixtureRpcError(dispatch,email.ingestEmailObservation,admin,{...emailInput(),senderEvidence:{...senderEvidence,authenticatedAddress:"other@example.test"}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,email.ingestEmailObservation,admin,{...emailInput(),senderEvidence:{...senderEvidence,contactVersion:1n}})).status,400);
  const eligibleInput={...emailInput(),senderEvidence};
  const eligible=await fixtureRpc(dispatch,email.ingestEmailObservation,admin,eligibleInput);
  const replay=await fixtureRpc(dispatch,email.ingestEmailObservation,admin,eligibleInput);
  assert.equal(replay.body.receipt?.replayed,true);
  await runScheduled();await runScheduled();
  const emailCase=(await sql("SELECT id,party_id,queue_id,actor,request_id FROM crm_support_cases WHERE tenant='tenant-a' AND communication_channel='email' AND communication_source_id=? AND communication_record_id=?",emailAccount,eligible.body.observationId))[0];
  assert.ok(emailCase?.id);assert.equal(emailCase.party_id,partyId);assert.equal(emailCase.queue_id,queueId);assert.equal(emailCase.actor,adminIdentity);assert.equal(emailCase.request_id,eligible.body.receipt!.requestId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_channel='email' AND communication_source_id=?",emailAccount),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant='tenant-a' AND communication_record_id=?",unauthenticated.body.observationId),[{n:0}]);
  assert.deepEqual(await sql("SELECT original_request_id FROM crm_support_receipts WHERE tenant='tenant-a' AND resource_kind='case' AND resource_id=?",String(emailCase.id)),[{original_request_id:eligible.body.receipt!.requestId}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a' AND action='support.case.create' AND subject_id=? AND request_id=?",String(emailCase.id),eligible.body.receipt!.requestId),[{n:1}]);
  assert.equal((await fixtureRpcError(dispatch,email.getEmailObservation,tenantB,{accountId:emailAccount,observationId:eligible.body.observationId})).status,403);
  console.log(JSON.stringify({event:"crm.wave10.p378-email-intake",result:"PASS",signed_ingress:true,explicit_sender_evidence:true,header_only_zero_case:true,original_case_owner:true,receipt_audit:true,physical_provider:false}));
  console.log(JSON.stringify({event:"crm.wave10.p378-telegram-intake",result:"PASS",original_support_owner:true,one_case:true,source_correlation:true,grant_revocation_zero_effect:true,regrant_no_resurrection:true,receipt_audit:true,editable_intake:true,configuration_fence:true,no_retroactive_link:true,physical_provider:false}));
}
