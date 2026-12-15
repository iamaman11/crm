import {CommunicationPreferencesService,PreferenceChannel as PC,PreferenceMode as PM} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { PrivacyCaseService } from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";
import { AccountService } from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { ConsentAuthorizationService, CommunicationChannel, EvaluationReason } from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {
  EmailAccountMode,
  EmailGrantPermission,
  EmailDraftState,
  EmailInboxService,
  EmailTransportAvailability,
  TelegramAccountMode,
  TelegramAccountPermission,
  TelegramAccountService,
  TelegramInboxService,
  TelegramConversationStatus,
  TelegramMessageStatus,
  TelegramMessageOrigin,
  TelegramMediaKind,
  AttachmentAvailability,
} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import { fixtureRpc, fixtureRpcError } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture = {
  dispatch: RpcDispatch;
  sql: (query: string, ...params: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
  admin: string;
  viewer: string;
  tenantB: string;
  jwt: (email: string) => string;
  runScheduled: () => Promise<void>;
};

const receipt = (value: { requestId: string; resourceVersion: bigint } | undefined, response: { headers: Pick<Headers, "get"> }, version: bigint) => {
  assert.ok(value, "mutation/control receipt is required");
  assert.equal(value.requestId, response.headers.get("x-request-id"));
  assert.equal(value.resourceVersion, version);
};

export async function verifyTelegramAccountRpc({ dispatch, sql, admin, viewer, tenantB, jwt, runScheduled }: Fixture) {
  const rpc = TelegramAccountService.method;
  const ownerEmail = "telegram-owner-" + randomUUID() + "@example.test";
  await sql(
    "INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",
    ownerEmail, "tenant-a", "viewer",
  );
  const owner = jwt(ownerEmail);
  // Local Email has no provider transport or verified sender identity.
  const emailRpc = EmailInboxService.method;
  const emailId = "email-account-" + randomUUID();
  const emailAddress = "Inbox+" + randomUUID() + "@EXAMPLE.TEST";
  const emailKey = randomUUID();
  const emailInput = {
    accountId: emailId, ownerIdentity: ownerEmail, address: emailAddress,
    mode: EmailAccountMode.SHARED, precondition: { idempotencyKey: emailKey },
  };
  const emailCreate = await fixtureRpc(dispatch, emailRpc.createEmailAccount, admin, emailInput);
  assert.equal(emailCreate.status, 200);
  receipt(emailCreate.body.receipt, emailCreate, 1n);
  const emailReplay = await fixtureRpc(dispatch, emailRpc.createEmailAccount, admin, emailInput);
  assert.equal(emailReplay.body.receipt?.replayed, true);
  assert.equal(emailReplay.body.receipt?.originalRequestId, emailCreate.body.receipt?.requestId);
  const emailConflict = await fixtureRpcError(dispatch, emailRpc.createEmailAccount, admin, {
    ...emailInput, address: "different@example.test",
  });
  assert.equal(emailConflict.status, 400);
  const emailEvidence = await fixtureRpc(dispatch, emailRpc.getEmailMutationReceipt, admin, {
    receiptIdempotencyKey: emailKey,
  });
  assert.equal(emailEvidence.body.resourceId, emailId);
  assert.equal(emailEvidence.body.confirmedMutation?.originalRequestId, emailCreate.body.receipt?.requestId);
  const emailPage = { page: { pageSize: 1, pageToken: "" }, search: emailId };
  const emailOwnerList = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, owner, emailPage);
  assert.equal(emailOwnerList.body.accounts.length, 1);
  assert.equal(emailOwnerList.body.accounts[0]?.transport, EmailTransportAvailability.UNAVAILABLE);
  assert.equal(emailOwnerList.body.accounts[0]?.address, emailAddress.replace("EXAMPLE.TEST", "example.test"));
  assert.equal(emailOwnerList.body.accounts[0]?.canReply, true);
  const adminEmailList = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, admin, { ...emailPage, manage: true });
  assert.equal(adminEmailList.body.accounts[0]?.canRead, false, "admin metadata is not message access");
  const noEmailRead = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, viewer, emailPage);
  assert.equal(noEmailRead.body.accounts.length, 0);
  const foreignEmailRead = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, tenantB, emailPage);
  assert.equal(foreignEmailRead.body.accounts.length, 0);
  const viewerManage = await fixtureRpcError(dispatch, emailRpc.listEmailAccounts, viewer, { ...emailPage, manage: true });
  assert.equal(viewerManage.status, 403);
  const emailReader = "email-reader-" + randomUUID() + "@example.test";
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)", emailReader, "tenant-a", "viewer");
  const emailReaderJwt = jwt(emailReader);
  const emailGrantId = "email-grant-" + randomUUID();
  const grantInput = {
    grantId: emailGrantId, accountId: emailId,
    subject: { owner: { case: "assigneeIdentity" as const, value: emailReader } },
    permission: EmailGrantPermission.READ, precondition: { idempotencyKey: randomUUID() },
  };
  const emailGrant = await fixtureRpc(dispatch, emailRpc.createEmailGrant, admin, grantInput);
  receipt(emailGrant.body.receipt, emailGrant, 1n);
  const emailGrantList = await fixtureRpc(dispatch, emailRpc.listEmailGrants, admin, { accountId: emailId });
  assert.equal(emailGrantList.body.grants[0]?.grantId, emailGrantId);
  const readerList = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, emailReaderJwt, emailPage);
  assert.equal(readerList.body.accounts[0]?.canRead, true);
  assert.equal(readerList.body.accounts[0]?.canReply, false);
  const draftId = "email-draft-" + randomUUID();
  const draftKey = randomUUID();
  const draftInput = {
    accountId: emailId, draftId, recipient: "Contact+tag@EXAMPLE.TEST",
    subject: "Unsent local email", body: "private draft content",
    precondition: { idempotencyKey: draftKey },
  };
  const draftCreate = await fixtureRpc(dispatch, emailRpc.createEmailDraft, owner, draftInput);
  receipt(draftCreate.body.receipt, draftCreate, 1n);
  const draftReplay = await fixtureRpc(dispatch, emailRpc.createEmailDraft, owner, draftInput);
  assert.equal(draftReplay.body.receipt?.replayed, true);
  const draftConflict = await fixtureRpcError(dispatch, emailRpc.createEmailDraft, owner, {
    ...draftInput, body: "conflicting body",
  });
  assert.equal(draftConflict.status, 400);
  const draftReceipt = await fixtureRpc(dispatch, emailRpc.getEmailMutationReceipt, owner, {
    receiptIdempotencyKey: draftKey,
  });
  assert.equal(draftReceipt.body.resourceId, draftId);
  assert.equal(draftReceipt.body.confirmedMutation?.originalRequestId, draftCreate.body.receipt?.requestId);
  const draftRead = await fixtureRpc(dispatch, emailRpc.getEmailDraft, emailReaderJwt, {
    accountId: emailId, draftId,
  });
  assert.equal(draftRead.body.draft?.state, EmailDraftState.LOCAL_ONLY);
  assert.equal(draftRead.body.draft?.recipient, "Contact+tag@example.test");
  assert.equal(draftRead.body.draft?.authorIdentity, ownerEmail);
  assert.equal(draftRead.body.body, draftInput.body);
  const readerDraftWrite = await fixtureRpcError(dispatch, emailRpc.createEmailDraft, emailReaderJwt, {
    ...draftInput, draftId: randomUUID(), precondition: { idempotencyKey: randomUUID() },
  });
  assert.equal(readerDraftWrite.status, 403);
  for (const token of [admin, tenantB, viewer]) {
    const deniedDraft = await fixtureRpcError(dispatch, emailRpc.getEmailDraft, token, { accountId: emailId, draftId });
    assert.equal(deniedDraft.status, 403);
  }
  const replyId = "email-draft-" + randomUUID();
  const replyDraft = await fixtureRpc(dispatch, emailRpc.createEmailDraft, owner, {
    ...draftInput, draftId: replyId, parentDraftId: draftId, body: "local continuation",
    precondition: { idempotencyKey: randomUUID() },
  });
  receipt(replyDraft.body.receipt, replyDraft, 1n);
  const firstDraftPage = await fixtureRpc(dispatch, emailRpc.listEmailDrafts, owner, {
    accountId: emailId, threadId: draftId, page: { pageSize: 1 },
  });
  assert.equal(firstDraftPage.body.drafts.length, 1);
  assert.equal(firstDraftPage.body.drafts[0]?.threadId, draftId);
  const nextDraftToken = firstDraftPage.body.pageInfo?.nextPageToken;
  assert.ok(nextDraftToken);
  const secondDraftPage = await fixtureRpc(dispatch, emailRpc.listEmailDrafts, owner, {
    accountId: emailId, threadId: draftId, page: { pageSize: 1, pageToken: nextDraftToken },
  });
  assert.equal(secondDraftPage.body.drafts.length, 1);
  assert.notEqual(firstDraftPage.body.drafts[0]?.draftId, secondDraftPage.body.drafts[0]?.draftId);
  const draftStorage = await sql("SELECT state,hex(ciphertext) AS cipher,thread_id FROM crm_email_drafts WHERE tenant='tenant-a' AND account_id=? ORDER BY draft_id", emailId);
  assert.equal(draftStorage.length, 2);
  assert.ok(draftStorage.every(row => row.state === "local_only" && row.thread_id === draftId));
  assert.ok(draftStorage.every(row => !String(row.cipher).toLowerCase().includes(Buffer.from(draftInput.body).toString("hex"))));
  // Update the same local resource, then discard a separate continuation.
  const update={accountId:emailId,draftId:replyId,recipient:"Contact+tag@example.test",subject:"Edited local continuation",
    body:"Edited local content "+randomUUID(),precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  for(const token of [emailReaderJwt,admin,viewer,tenantB]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.updateEmailDraft,token,update)).status,403);
    assert.equal((await fixtureRpcError(dispatch,emailRpc.discardEmailDraft,token,{accountId:emailId,draftId:replyId,precondition:update.precondition})).status,403);
  }
  const edited=await fixtureRpc(dispatch,emailRpc.updateEmailDraft,owner,update);
  receipt(edited.body.receipt,edited,2n);
  assert.equal((await fixtureRpc(dispatch,emailRpc.updateEmailDraft,owner,update)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.updateEmailDraft,owner,{...update,body:"different"})).status,400);
  const changed=await fixtureRpc(dispatch,emailRpc.getEmailDraft,emailReaderJwt,{accountId:emailId,draftId:replyId});
  assert.equal(changed.body.body,update.body);
  assert.equal(changed.body.draft?.version,2n);
  assert.equal(changed.body.draft?.authorIdentity,ownerEmail);
  assert.equal(changed.body.draft?.threadId,draftId);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.updateEmailDraft,owner,{...update,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}})).status,400);
  const updateReceipt=await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,owner,{receiptIdempotencyKey:update.precondition.idempotencyKey});
  assert.equal(updateReceipt.body.confirmedMutation?.originalRequestId,edited.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,emailReaderJwt,{receiptIdempotencyKey:update.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.createEmailDraft,owner,{...draftInput,draftId:randomUUID(),precondition:{idempotencyKey:update.precondition.idempotencyKey}})).status,400);
  const discard={accountId:emailId,draftId:replyId,precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  await sql("CREATE TRIGGER fixture_email_discard_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.email.draft.discard' BEGIN SELECT RAISE(ABORT,'FIXTURE_EMAIL_DISCARD'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,emailRpc.discardEmailDraft,owner,discard)).status,503);
    assert.equal((await fixtureRpc(dispatch,emailRpc.getEmailDraft,owner,{accountId:emailId,draftId:replyId})).body.draft?.version,2n);
    assert.equal((await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,owner,{receiptIdempotencyKey:discard.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_email_discard_rollback");}
  const discarded=await fixtureRpc(dispatch,emailRpc.discardEmailDraft,owner,discard);
  receipt(discarded.body.receipt,discarded,3n);
  assert.equal((await fixtureRpc(dispatch,emailRpc.discardEmailDraft,owner,discard)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,owner,{receiptIdempotencyKey:discard.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,3n);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailDraft,owner,{accountId:emailId,draftId:replyId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.updateEmailDraft,owner,{...update,precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.createEmailDraft,owner,{...draftInput,draftId:randomUUID(),parentDraftId:replyId,precondition:{idempotencyKey:randomUUID()}})).status,403);
  assert.deepEqual((await fixtureRpc(dispatch,emailRpc.listEmailDrafts,owner,{accountId:emailId,threadId:draftId,page:{pageSize:25}})).body.drafts.map(d=>d.draftId),[draftId]);
  assert.deepEqual(await sql("SELECT version,operation FROM crm_email_draft_revisions WHERE tenant='tenant-a' AND draft_id=? ORDER BY version",replyId),[{version:2,operation:"draft.update"},{version:3,operation:"draft.discard"}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-email-draft-lifecycle",result:"PASS",versioned_edit:true,discard_hidden:true,receipt_recovery:true,rollback:true,physical_send:false}));
  // Seed the encrypted storage boundary only: no authorized Email adapter
  // is present in this fixture or deployed runtime. Prove real owner reads.
  const observationDomain = "crm-email-observation-v1";
  const observationIndex = "crm-email-observation-index-v1";
  const deriveObservationKey = (domain: string) => createHmac("sha256", Buffer.from("47".repeat(32), "hex"))
    .update([domain, "tenant-a", emailId, "1"].join("\0")).digest();
  const observationHash = (kind: string, value: string) => createHmac("sha256", deriveObservationKey(observationIndex))
    .update([kind,value].join("\0")).digest("hex");
  const parentMessageId = "<parent-"+randomUUID()+"@example.test>";
  const childMessageId = "<child-"+randomUUID()+"@example.test>";
  const seedObservation = async (messageId: string, references: string[], at: string,
    body = "Encrypted observation body", subject = "Observed test email") => {
    const sourceId = "test-observation-"+randomUUID();
    const key = observationHash("message",messageId);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm",deriveObservationKey(observationDomain),nonce);
    cipher.setAAD(Buffer.from([observationDomain,"tenant-a",emailId,key].join("\0")));
    const content = {message_id:messageId,source_id:sourceId,sender:"sender@example.test",recipients:["recipient@example.test"],
      subject,body,in_reply_to:[],references,
      ...(references.length?{attachments:[
        {source_reference:"test-part-1",media_type:"Application/PDF",size_bytes:"101"},
        {source_reference:"test-part-2",media_type:"image/png",size_bytes:"9223372036854775808"},
      ]}:{})};
    const bytes=Buffer.concat([cipher.update(JSON.stringify(content),"utf8"),cipher.final(),cipher.getAuthTag()]);
    await sql("INSERT INTO crm_email_observations(tenant,account_id,message_key,source_key,direction,occurred_at,observed_at,reference_keys,ciphertext,nonce,key_version) "+
      "VALUES('tenant-a',?,?,?,'inbound',CAST(? AS INTEGER),CAST(? AS INTEGER),?,X'"+bytes.toString("hex")+"',X'"+nonce.toString("hex")+"',1)",
      emailId,key,observationHash("source",sourceId),at,at,JSON.stringify(references.map(id=>observationHash("message",id))));
    return key;
  };
  const childObservation=await seedObservation(childMessageId,[parentMessageId],"200","Child body");
  const pendingObservation=await fixtureRpc(dispatch,emailRpc.getEmailObservation,emailReaderJwt,{accountId:emailId,observationId:childObservation});
  assert.equal(pendingObservation.body.threadState,3);
  assert.equal(pendingObservation.body.rootMessageId,undefined);
  assert.equal(pendingObservation.body.body,"Child body");
  assert.equal(pendingObservation.body.threadMessages.length,1,
    "a missing RFC ancestor cannot be presented as a complete thread");
  const pendingThreads=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:10},
  });
  assert.equal(pendingThreads.body.threads.length,1);
  assert.equal(pendingThreads.body.threads[0]?.state,3);
  assert.equal(pendingThreads.body.threads[0]?.latestObservation?.rootMessageId,undefined);
  assert.equal(String(pendingThreads.body.threads[0]?.messageCount),"1",
    "a pending reference is a separate one-message thread");
  assert.equal(pendingObservation.body.attachmentMetadataObserved,true);
  assert.deepEqual(pendingObservation.body.attachments.map(item=>[
    item.sourceObservationId,item.mediaType,item.sizeBytes,item.availability,
  ]),[[childObservation,"application/pdf",101n,1],[childObservation,"image/png",9223372036854775808n,2]]);
  assert.ok(pendingObservation.body.attachments.every(item=>/^[a-f0-9]{64}$/.test(item.attachmentId)));
  assert.equal(new Set(pendingObservation.body.attachments.map(item=>item.attachmentId)).size,2);
  const parentObservation=await seedObservation(parentMessageId,[],"100","Parent body");
  const resolvedObservation=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{accountId:emailId,observationId:childObservation});
  assert.equal(resolvedObservation.body.threadState,2);
  assert.equal(resolvedObservation.body.rootMessageId,parentMessageId);
  assert.deepEqual(resolvedObservation.body.threadMessages.map(item=>[
    item.observation?.messageId,item.body,
  ]),[[parentMessageId,"Parent body"],[childMessageId,"Child body"]],
    "thread detail returns all exact-reference messages in chronological order");
  assert.deepEqual(resolvedObservation.body.attachments,pendingObservation.body.attachments);
  assert.equal(resolvedObservation.body.observation?.readByMe,false);
  const markEmailInput={accountId:emailId,observationId:childObservation,
    precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,emailRpc.markEmailObservationRead,tenantB,markEmailInput)).status,403);
  await sql("CREATE TRIGGER fixture_fail_email_read_audit BEFORE INSERT ON crm_audit "+
    "WHEN NEW.action='communications.email.observation.read' BEGIN SELECT RAISE(ABORT,'read audit unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,markEmailInput)).status,503);
    assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_email_read_marks WHERE tenant='tenant-a' AND message_key=?",childObservation))[0]?.n),0);
    assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_email_mutation_receipts WHERE tenant='tenant-a' AND idempotency_key=?",markEmailInput.precondition.idempotencyKey))[0]?.n),0);
  }finally{await sql("DROP TRIGGER fixture_fail_email_read_audit");}
  const markEmail=await fixtureRpc(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,markEmailInput);
  receipt(markEmail.body.receipt,markEmail,1n);
  const markReplayEmail=await fixtureRpc(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,markEmailInput);
  assert.equal(markReplayEmail.body.receipt?.replayed,true);
  assert.equal(markReplayEmail.body.receipt?.originalRequestId,markEmail.body.receipt?.requestId);
  const markEmailProof=await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,emailReaderJwt,
    {receiptIdempotencyKey:markEmailInput.precondition.idempotencyKey});
  assert.equal(markEmailProof.body.resourceId,childObservation);
  assert.equal(markEmailProof.body.confirmedMutation?.originalRequestId,markEmail.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,
    {...markEmailInput,precondition:{idempotencyKey:randomUUID()}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,
    {...markEmailInput,observationId:parentObservation})).status,400);
  const readerMarked=await fixtureRpc(dispatch,emailRpc.getEmailObservation,emailReaderJwt,
    {accountId:emailId,observationId:childObservation});
  assert.equal(readerMarked.body.observation?.readByMe,true);
  assert.deepEqual(readerMarked.body.threadMessages.map(item=>item.observation?.readByMe),[false,true]);
  const ownerUnmarked=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,
    {accountId:emailId,observationId:childObservation});
  assert.equal(ownerUnmarked.body.observation?.readByMe,false);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? AND action='communications.email.observation.read'",childObservation))[0]?.n),1);
  const parentDetails=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{accountId:emailId,observationId:parentObservation});
  assert.equal(parentDetails.body.attachmentMetadataObserved,false);
  assert.deepEqual(parentDetails.body.attachments,[]);
  assert.equal(parentDetails.body.threadMessages.length,2);
  assert.deepEqual(resolvedObservation.body.threadMessages[1]?.attachments,
    pendingObservation.body.attachments,
    "thread detail preserves per-message attachment metadata");
  const resolvedThreads=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:10},
  });
  assert.equal(resolvedThreads.body.threads.length,1);
  assert.equal(resolvedThreads.body.threads[0]?.threadId,observationHash("message",parentMessageId));
  assert.equal(resolvedThreads.body.threads[0]?.state,2);
  assert.equal(String(resolvedThreads.body.threads[0]?.messageCount),"2");
  assert.equal(resolvedThreads.body.threads[0]?.latestObservation?.observationId,childObservation);
  assert.equal(resolvedThreads.body.threads[0]?.latestObservation?.rootMessageId,parentMessageId);
  const viewerThreads=await fixtureRpc(dispatch,emailRpc.listEmailThreads,emailReaderJwt,{
    accountId:emailId,page:{pageSize:10},
  });
  assert.equal(viewerThreads.body.threads.length,1,
    "a mailbox READ grant can list the same authorized thread summary");
  const referenceProjection=await sql(
    "SELECT referenced_message_key,message_key FROM crm_email_observation_references WHERE tenant='tenant-a' AND account_id=?",
    emailId);
  assert.deepEqual(referenceProjection,[{
    referenced_message_key:observationHash("message",parentMessageId),
    message_key:childObservation,
  }],"the immutable reference projection must retain only the mailbox-scoped exact edge");
  await assert.rejects(()=>sql(
    "INSERT INTO crm_email_observation_references(tenant,account_id,referenced_message_key,message_key) VALUES(?,?,?,?)",
    "tenant-a",emailId,observationHash("message","<unseen@example.test>"),childObservation,
  ),"the reference projection cannot invent an edge absent from encrypted source headers");
  await assert.rejects(()=>sql(
    "UPDATE crm_email_observation_references SET referenced_message_key=? WHERE tenant='tenant-a' AND account_id=? AND message_key=?",
    observationHash("message","<tampered@example.test>"),emailId,childObservation,
  ),"the reference projection is immutable");
  await assert.rejects(()=>sql(
    "DELETE FROM crm_email_observation_references WHERE tenant='tenant-a' AND account_id=? AND message_key=?",
    emailId,childObservation,
  ),"the reference projection cannot be deleted independently of its source observation");
  const observedPage=await fixtureRpc(dispatch,emailRpc.listEmailObservations,owner,{accountId:emailId,page:{pageSize:1}});
  assert.equal(observedPage.body.observations[0]?.observationId,childObservation);
  assert.equal(observedPage.body.observations[0]?.rootMessageId,parentMessageId);
  assert.equal(observedPage.body.observations[0]?.threadState,2);
  const observedToken=observedPage.body.pageInfo?.nextPageToken;
  assert.ok(observedToken);
  const observedNext=await fixtureRpc(dispatch,emailRpc.listEmailObservations,owner,{accountId:emailId,page:{pageSize:1,pageToken:observedToken}});
  assert.equal(observedNext.body.observations[0]?.observationId,parentObservation);
  assert.equal(observedNext.body.observations[0]?.rootMessageId,parentMessageId);
  assert.equal(observedNext.body.observations[0]?.threadState,1);
  // A bounded encrypted-content search can return an empty page with a
  // continuation. It must not skip the older matching candidate.
  const contentSearch={accountId:emailId,contentQuery:"PARENT BODY"};
  const emptyContentPage=await fixtureRpc(dispatch,emailRpc.listEmailObservations,emailReaderJwt,{
    ...contentSearch,page:{pageSize:1},
  });
  assert.deepEqual(emptyContentPage.body.observations,[]);
  const contentToken=emptyContentPage.body.pageInfo?.nextPageToken;
  assert.ok(contentToken,"the cursor advances over inspected rows, not matches");
  const contentPage=await fixtureRpc(dispatch,emailRpc.listEmailObservations,emailReaderJwt,{
    ...contentSearch,page:{pageSize:1,pageToken:contentToken},
  });
  assert.deepEqual(contentPage.body.observations.map(item=>item.observationId),[parentObservation]);
  assert.ok(!contentPage.body.pageInfo?.nextPageToken);
  const subjectSearch=await fixtureRpc(dispatch,emailRpc.listEmailObservations,owner,{
    accountId:emailId,contentQuery:"OBSERVED TEST EMAIL",page:{pageSize:10},
  });
  assert.equal(subjectSearch.body.observations.length,2);
  for(const token of [tenantB,admin]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,token,contentSearch)).status,403);
  }
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,owner,{
    ...contentSearch,exactMessageId:childMessageId,
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,owner,{
    ...contentSearch,contentQuery:" ",
  })).status,400);
  const searchObservation={accountId:emailId,exactMessageId:childMessageId};
  const searched=await fixtureRpc(dispatch,emailRpc.listEmailObservations,emailReaderJwt,searchObservation);
  assert.deepEqual(searched.body.observations.map(item=>item.observationId),[childObservation]);
  assert.equal(searched.body.observations[0]?.rootMessageId,parentMessageId);
  assert.ok(!searched.body.pageInfo?.nextPageToken);
  const missing=await fixtureRpc(dispatch,emailRpc.listEmailObservations,owner,{
    ...searchObservation,exactMessageId:childMessageId.toUpperCase(),
  });
  assert.deepEqual(missing.body.observations,[]);
  for(const token of [tenantB,admin]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,token,searchObservation)).status,403);
  }
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,owner,{
    ...searchObservation,exactMessageId:"invalid",
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,owner,{
    ...searchObservation,page:{pageSize:1,pageToken:observedToken},
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,tenantB,{accountId:emailId,observationId:childObservation})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,admin,{accountId:emailId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailThreads,admin,{accountId:emailId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailThreads,tenantB,{accountId:emailId})).status,403);
  const sameSubjectMessageId="<same-subject-"+randomUUID()+"@example.test>";
  const sameSubjectObservation=await seedObservation(sameSubjectMessageId,[],"300","Independent body");
  const sameSubjectDetail=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{
    accountId:emailId,observationId:sameSubjectObservation,
  });
  assert.equal(sameSubjectDetail.body.rootMessageId,sameSubjectMessageId);
  assert.equal(sameSubjectDetail.body.threadMessages.length,1,
    "identical subjects never merge independent RFC roots");
  const firstThreadPage=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:1},
  });
  assert.equal(firstThreadPage.body.threads.length,1);
  assert.equal(firstThreadPage.body.threads[0]?.threadId,observationHash("message",sameSubjectMessageId));
  assert.equal(String(firstThreadPage.body.threads[0]?.messageCount),"1");
  assert.equal(firstThreadPage.body.threads[0]?.latestObservation?.rootMessageId,sameSubjectMessageId);
  const threadPageToken=firstThreadPage.body.pageInfo?.nextPageToken;
  assert.ok(threadPageToken,"thread pagination returns a stable keyset cursor");
  const secondThreadPage=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:1,pageToken:threadPageToken},
  });
  assert.equal(secondThreadPage.body.threads[0]?.threadId,observationHash("message",parentMessageId));
  assert.equal(String(secondThreadPage.body.threads[0]?.messageCount),"2");
  assert.ok(!secondThreadPage.body.pageInfo?.nextPageToken);
  const ambiguousMessageId="<ambiguous-"+randomUUID()+"@example.test>";
  const ambiguousObservation=await seedObservation(ambiguousMessageId,
    [parentMessageId,sameSubjectMessageId],"400","Ambiguous body");
  const ambiguousDetail=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{
    accountId:emailId,observationId:ambiguousObservation,
  });
  assert.equal(ambiguousDetail.body.threadState,4);
  assert.equal(ambiguousDetail.body.rootMessageId,undefined);
  assert.deepEqual(ambiguousDetail.body.threadMessages.map(item=>item.observation?.observationId),
    [ambiguousObservation],"a message with conflicting RFC roots is not auto-merged");
  const parentAfterAmbiguity=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{
    accountId:emailId,observationId:parentObservation,
  });
  assert.deepEqual(parentAfterAmbiguity.body.threadMessages.map(item=>item.observation?.observationId),
    [parentObservation,childObservation],
    "an ambiguous cross-root message cannot contaminate an otherwise resolved thread");
  const allThreads=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:10},
  });
  assert.equal(allThreads.body.threads.length,3);
  const threadById=new Map(allThreads.body.threads.map(thread=>[thread.threadId,thread]));
  assert.equal(String(threadById.get(ambiguousObservation)?.messageCount),"1");
  assert.equal(threadById.get(ambiguousObservation)?.state,4);
  assert.equal(String(threadById.get(observationHash("message",sameSubjectMessageId))?.messageCount),"1");
  assert.equal(String(threadById.get(observationHash("message",parentMessageId))?.messageCount),"2");

  // A reachable cycle is ambiguous even when it also references a real root.
  // The list SQL and the original owner graph must agree on isolation.
  const cycleFirstId="<cycle-first-"+randomUUID()+"@example.test>";
  const cycleSecondId="<cycle-second-"+randomUUID()+"@example.test>";
  const cycleFirst=await seedObservation(cycleFirstId,[cycleSecondId,parentMessageId],"500");
  const cycleSecond=await seedObservation(cycleSecondId,[cycleFirstId],"600");
  const cyclicThreads=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
    accountId:emailId,page:{pageSize:10},
  });
  assert.equal(cyclicThreads.body.threads.length,5);
  for(const observationId of [cycleFirst,cycleSecond]){
    const summary=cyclicThreads.body.threads.find(thread=>thread.threadId===observationId);
    assert.equal(summary?.state,4);
    assert.equal(summary?.messageCount,1n);
    assert.equal(summary?.latestObservation?.rootMessageId,undefined);
    const detail=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{accountId:emailId,observationId});
    assert.equal(detail.body.threadState,4);
    assert.deepEqual(detail.body.threadMessages.map(item=>item.observation?.observationId),[observationId]);
  }
  assert.equal(cyclicThreads.body.threads.find(thread=>thread.threadId===parentObservation)?.messageCount,2n);

  // A local reply preserves the original observed message, never transport success.
  const observedReplyInput = {
    accountId:emailId,draftId:randomUUID(),parentObservationId:childObservation,
    recipient:"sender@example.test",subject:"Local reply",body:"Not transmitted",
    precondition:{idempotencyKey:randomUUID()},
  };
  const observedReply=await fixtureRpc(dispatch,emailRpc.createEmailDraft,owner,observedReplyInput);
  receipt(observedReply.body.receipt,observedReply,1n);
  assert.equal((await fixtureRpc(dispatch,emailRpc.createEmailDraft,owner,observedReplyInput)).body.receipt?.replayed,true);
  const observedReplyDetail=await fixtureRpc(dispatch,emailRpc.getEmailDraft,emailReaderJwt,{accountId:emailId,draftId:observedReplyInput.draftId});
  assert.equal(observedReplyDetail.body.draft?.parentObservationId,childObservation);
  assert.equal(observedReplyDetail.body.draft?.state,EmailDraftState.LOCAL_ONLY);
  assert.equal(observedReplyDetail.body.draft?.authorIdentity,ownerEmail);
  const continuedReplyInput={
    ...observedReplyInput,draftId:randomUUID(),parentObservationId:undefined,parentDraftId:observedReplyInput.draftId,
    precondition:{idempotencyKey:randomUUID()},
  };
  const continuedReply=await fixtureRpc(dispatch,emailRpc.createEmailDraft,owner,continuedReplyInput);
  receipt(continuedReply.body.receipt,continuedReply,1n);
  const continuedReplyDetail=await fixtureRpc(dispatch,emailRpc.getEmailDraft,owner,{accountId:emailId,draftId:continuedReplyInput.draftId});
  assert.equal(continuedReplyDetail.body.draft?.parentObservationId,childObservation);
  assert.equal(continuedReplyDetail.body.draft?.threadId,observedReplyInput.draftId);
  for(const token of [emailReaderJwt,tenantB]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.createEmailDraft,token,{
      ...observedReplyInput,draftId:randomUUID(),precondition:{idempotencyKey:randomUUID()},
    })).status,403);
  }
  for(const bad of [
    {...observedReplyInput,recipient:"wrong@example.test"},
    {...observedReplyInput,parentDraftId:draftId},
    {...observedReplyInput,parentObservationId:"invalid"},
  ]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.createEmailDraft,owner,{
      ...bad,draftId:randomUUID(),precondition:{idempotencyKey:randomUUID()},
    })).status,400);
  }
  assert.equal((await fixtureRpcError(dispatch,emailRpc.createEmailDraft,owner,{
    ...observedReplyInput,parentObservationId:parentObservation,
  })).status,400);
  const replyRows=await sql("SELECT parent_observation_id,state FROM crm_email_drafts WHERE tenant='tenant-a' AND account_id=? AND parent_observation_id=?",emailId,childObservation);
  assert.equal(replyRows.length,2);
  assert.ok(replyRows.every(row=>row.state==="local_only"));
  const revokeEmailInput = {
    accountId: emailId, grantId: emailGrantId,
    precondition: { idempotencyKey: randomUUID(), expectedVersion: 1n },
  };
  const emailRevoke = await fixtureRpc(dispatch, emailRpc.revokeEmailGrant, admin, revokeEmailInput);
  receipt(emailRevoke.body.receipt, emailRevoke, 2n);
  const emailRevokeReplay = await fixtureRpc(dispatch, emailRpc.revokeEmailGrant, admin, revokeEmailInput);
  assert.equal(emailRevokeReplay.body.receipt?.replayed, true);
  const staleRevoke = await fixtureRpcError(dispatch, emailRpc.revokeEmailGrant, admin, {
    ...revokeEmailInput, precondition: { ...revokeEmailInput.precondition, idempotencyKey: randomUUID() },
  });
  assert.equal(staleRevoke.status, 400);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.markEmailObservationRead,emailReaderJwt,markEmailInput)).status,403);
  const revokedMarkReceipt=await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,emailReaderJwt,
    {receiptIdempotencyKey:markEmailInput.precondition.idempotencyKey});
  assert.equal(revokedMarkReceipt.body.confirmedMutation,undefined);
  const revokedEmailRead = await fixtureRpc(dispatch, emailRpc.listEmailAccounts, emailReaderJwt, emailPage);
  assert.equal(revokedEmailRead.body.accounts.length, 0);
  const revokedDraftRead = await fixtureRpcError(dispatch, emailRpc.getEmailDraft, emailReaderJwt, { accountId: emailId, draftId });
  assert.equal(revokedDraftRead.status, 403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,emailReaderJwt,{accountId:emailId,observationId:childObservation})).status,403);
  const remainingAttachmentRead=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{accountId:emailId,observationId:childObservation});
  assert.deepEqual(remainingAttachmentRead.body.attachments,pendingObservation.body.attachments);
  console.log(JSON.stringify({event:"crm.native.email-attachment-link-authority",result:"PASS",revoked_reader_denied:true,owner_still_authorized:true,exact_source:true,physical_file:false}));
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,emailReaderJwt,searchObservation)).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailThreads,emailReaderJwt,{accountId:emailId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.listEmailObservations,emailReaderJwt,contentSearch)).status,403);
  const emailAudit = await sql("SELECT action FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id IN (?,?) ORDER BY action", emailId, emailGrantId);
  assert.deepEqual(emailAudit.map(row => row.action), [
    "communications.email.account.create", "communications.email.grant.create", "communications.email.grant.revoke",
  ]);
  const emailReceipts = await sql("SELECT operation,count(*) AS n FROM crm_email_mutation_receipts WHERE tenant='tenant-a' AND account_id=? GROUP BY operation ORDER BY operation", emailId);
  assert.deepEqual(emailReceipts.map(row=>[row.operation,Number(row.n)]),[
    ["account.create",1],["draft.create",4],["grant.create",1],["grant.revoke",1],["observation.read",1],
  ],"each original mutation, including the read mark, commits exactly one receipt");
  // A local draft can be associated only through explicit manual review and
  // a current exact ContactPoint and optional primary Account.
  const linkedPartyId = "party-email-" + randomUUID();
  const linkedContactId = "contact-email-" + randomUUID();
  const linkedAccountId = "customer-email-" + randomUUID();
  await fixtureRpc(dispatch, PartyService.method.createParty, admin, {
    partyId: linkedPartyId, kind: 2, displayName: "Email reviewed customer",
    precondition: {idempotencyKey: randomUUID()},
  });
  await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin, {
    partyId: linkedPartyId, contactPointId: linkedContactId, kind: 1,
    value: "Contact+tag@example.test", preferred: false, precondition: {idempotencyKey: randomUUID()},
  });
  await fixtureRpc(dispatch, AccountService.method.createAccount, admin, {
    accountId: linkedAccountId, primaryPartyId: linkedPartyId, name: "Email reviewed account",
    precondition: {idempotencyKey: randomUUID()},
  });
  const linkInput = {
    ...draftInput, draftId: "email-draft-" + randomUUID(),
    partyLink: {partyId: linkedPartyId, contactPointId: linkedContactId, customerAccountId: linkedAccountId},
    precondition: {idempotencyKey: randomUUID()},
  };
  assert.equal((await fixtureRpcError(dispatch, emailRpc.createEmailDraft, owner, linkInput)).status,403);
  await fixtureRpc(dispatch, emailRpc.createEmailGrant, admin, {
    accountId: emailId, grantId: "email-grant-" + randomUUID(),
    subject: {owner:{case:"assigneeIdentity",value:"native-a@example.test"}},
    permission: EmailGrantPermission.REPLY, precondition: {idempotencyKey: randomUUID()},
  });
  const wrongLink = await fixtureRpcError(dispatch, emailRpc.createEmailDraft, admin, {
    ...linkInput, recipient: "unrelated@example.test", precondition: {idempotencyKey: randomUUID()},
  });
  assert.equal(wrongLink.status,400);
  const linkedDraft = await fixtureRpc(dispatch, emailRpc.createEmailDraft, admin, linkInput);
  receipt(linkedDraft.body.receipt, linkedDraft, 1n);
  const linkedRead = await fixtureRpc(dispatch, emailRpc.getEmailDraft, owner, {
    accountId: emailId, draftId: linkInput.draftId,
  });
  assert.equal(linkedRead.body.draft?.partyLink?.partyId,linkedPartyId);
  assert.equal(linkedRead.body.draft?.partyLink?.contactPointId,linkedContactId);
  assert.equal(linkedRead.body.draft?.partyLink?.customerAccountId,linkedAccountId);
  const linkedRow = (await sql("SELECT party_id,contact_point_id,contact_point_version,customer_account_id,customer_account_version FROM crm_email_drafts WHERE tenant='tenant-a' AND draft_id=?",linkInput.draftId))[0];
  assert.equal(linkedRow?.party_id,linkedPartyId);
  assert.equal(linkedRow?.customer_account_id,linkedAccountId);
  assert.equal(Number(linkedRow?.contact_point_version),1);
  assert.equal(Number(linkedRow?.customer_account_version),1);
  // Scope discovery uses explicit reviewed Party links, not address similarity
  // or membership of an Email account. The synthetic observation has no
  // implicit Party identity, even when its RFC parent is known.
  const privacyIdentity="communications-privacy-"+randomUUID()+"@example.test";
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",privacyIdentity,"tenant-a","admin");
  const privacyAdmin=jwt(privacyIdentity);
  const privacyPartyId="party-communications-privacy-"+randomUUID();
  const verifiedContactId="contact-communications-verified-"+randomUUID();
  const senderContactId="contact-communications-sender-"+randomUUID();
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId:privacyPartyId,kind:1,displayName:"Communications privacy fixture",
    precondition:{idempotencyKey:randomUUID()},
  });
  for(const [contactPointId,value] of [[verifiedContactId,privacyIdentity],[senderContactId,"sender@example.test"]] as const){
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
      partyId:privacyPartyId,contactPointId,kind:1,value,preferred:false,
      precondition:{idempotencyKey:randomUUID()},
    });
  }
  await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,privacyAdmin,{
    contactPointId:verifiedContactId,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n},
  });
  const privacyCaseId="privacy-communications-"+randomUUID();
  const privacy=PrivacyCaseService.method;
  await fixtureRpc(dispatch,privacy.createPrivacyCase,privacyAdmin,{
    caseId:privacyCaseId,kind:2,precondition:{idempotencyKey:randomUUID()},
  });
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,privacyAdmin,{
    caseId:privacyCaseId,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n},
  });
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,privacyAdmin,{
    caseId:privacyCaseId,partyId:privacyPartyId,contactPointId:verifiedContactId,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n},
  });
  const scope=async()=>await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,privacyAdmin,{caseId:privacyCaseId});
  assert.equal((await scope()).body.resources.filter(row=>row.ownerModuleId==="crm.communications").length,0);
  const privacyDraftId=randomUUID();
  const privacyDraft=await fixtureRpc(dispatch,emailRpc.createEmailDraft,admin,{
    ...observedReplyInput,draftId:privacyDraftId,
    partyLink:{partyId:privacyPartyId,contactPointId:senderContactId},
    precondition:{idempotencyKey:randomUUID()},
  });
  receipt(privacyDraft.body.receipt,privacyDraft,1n);
  const beforePrivacyAudit=Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n);
  const preview=await scope();
  const resources=preview.body.resources.filter(row=>row.ownerModuleId==="crm.communications");
  assert.deepEqual(resources.map(row=>[row.resourceType,row.resourceId,row.resourceVersion]).sort(),[
    ["communications.email_draft",privacyDraftId,1n],
    ["communications.email_observation",childObservation,1n],
  ].sort());
  assert.equal(preview.body.complete,false,"Communications inventory does not finalize cross-owner discovery");
  assert.ok(!resources.some(row=>row.resourceId===parentObservation));
  const repeatedPreview=(await scope()).body;
  assert.ok(preview.body.holdEvaluatedAtUnixNanos>0n);
  assert.ok(repeatedPreview.holdEvaluatedAtUnixNanos>=preview.body.holdEvaluatedAtUnixNanos);
  assert.deepEqual({...repeatedPreview,holdEvaluatedAtUnixNanos:preview.body.holdEvaluatedAtUnixNanos},preview.body);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n),beforePrivacyAudit);
  assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,tenantB,{caseId:privacyCaseId})).status,404);
  await fixtureRpc(dispatch,privacy.cancelPrivacyCase,privacyAdmin,{
    caseId:privacyCaseId,precondition:{idempotencyKey:randomUUID(),expectedVersion:3n},
  });
  const accountId = "telegram-account-" + randomUUID();
  const activeAccountId = "telegram-account-" + randomUUID();
  const create = async (id: string, expectedId: bigint) => {
    const response = await fixtureRpc(dispatch, rpc.createTelegramAccount, admin, {
      accountId: id,
      ownerIdentity: ownerEmail,
      mode: TelegramAccountMode.SHARED,
      expectedTelegramUserId: expectedId,
      precondition: { idempotencyKey: "telegram-create-" + randomUUID() },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.account?.accountId, id);
    assert.equal(response.body.account?.status, 1);
    receipt(response.body.receipt, response, 1n);
    return response.body.account;
  };

  await create(accountId, 12345n);

  // QR start, poll and 2FA are owner-only, one-shot Runtime operations.
  // The native workerd fixture has no Telegram Container credentials, so the
  // correct result is a durable typed RUNNER_UNAVAILABLE outcome, never a fake login.
  const startOperation = randomUUID();
  const start = await fixtureRpc(dispatch, rpc.startOwnerConnection, owner, {
    accountId,
    precondition: { idempotencyKey: startOperation },
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.connectionPhase, 5, "unavailable Runtime must be explicit FAILED, not a fake QR");
  assert.equal(start.body.failureCode, "runner_unavailable");
  receipt(start.body.receipt, start, 1n);
  assert.equal(start.body.receipt?.originalRequestId, startOperation);
  assert.equal(start.body.loginUri, undefined, "no QR credential may be fabricated");

  const poll = await fixtureRpc(dispatch, rpc.pollOwnerConnection, owner, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
  });
  assert.equal(poll.status, 200);
  assert.equal(poll.body.failureCode, "runner_unavailable");
  receipt(poll.body.receipt, poll, 1n);

  const password = await fixtureRpc(dispatch, rpc.completeAccountPassword, owner, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
    password: new TextEncoder().encode("native-fixture-not-a-real-password"),
  });
  assert.equal(password.status, 200);
  assert.equal(password.body.connectionPhase, 5);
  assert.equal(password.body.failureCode, "runner_unavailable");
  receipt(password.body.receipt, password, 1n);
  assert.equal(JSON.stringify(password.body, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value).includes("native-fixture-not-a-real-password"), false);

  const notOwnerStart = await fixtureRpcError(dispatch, rpc.startOwnerConnection, viewer, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
  });
  assert.equal(notOwnerStart.status, 403, "only the account owner can obtain QR");
  const notOwnerPassword = await fixtureRpcError(dispatch, rpc.completeAccountPassword, viewer, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
    password: new TextEncoder().encode("must-not-be-forwarded"),
  });
  assert.equal(notOwnerPassword.status, 403, "only the account owner can submit 2FA");

  const confirm = await fixtureRpc(dispatch, rpc.confirmAccountConnection, owner, {
    accountId,
    precondition: { expectedVersion: 1n, idempotencyKey: "telegram-confirm-" + randomUUID() },
  });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.changed, false, "an unverified Telegram identity must not activate the CRM account");
  assert.equal(confirm.body.receipt, undefined);
  assert.equal(confirm.body.connectionPhase, 5);
  assert.equal(confirm.body.failureCode, "runner_unavailable");

  const ownerStatus = await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, owner, { accountId });
  assert.equal(ownerStatus.status, 200);
  assert.equal(ownerStatus.body.connectionPhase, 5);
  assert.equal(ownerStatus.body.failureCode, "runner_unavailable");

  await create(activeAccountId, 67890n);
  const runtimeName = "crm-telegram-v1-" + createHash("sha256")
    .update("crm-telegram-runtime-v1\0tenant-a\0" + activeAccountId)
    .digest("hex");
  const seedRequest = randomUUID();
  await sql(
    "UPDATE crm_telegram_accounts SET status='active',telegram_user_id=?,session_ref=?,session_key_version=1," +
      "version=version+1,updated_at=updated_at+1,updated_by='service:telegram-runtime',request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=? AND status='pending_qr'",
    "67890", runtimeName + ":1", seedRequest, activeAccountId,
  );
  const activeRow = (await sql(
    "SELECT status,version,session_ref,session_key_version FROM crm_telegram_accounts " +
      "WHERE tenant='tenant-a' AND account_id=?",
    activeAccountId,
  ))[0];
  assert.equal(activeRow?.status, "active");
  assert.equal(activeRow?.version, 2);

  const setGrant = async (permission: TelegramAccountPermission, label: string) => {
    const response = await fixtureRpc(dispatch, rpc.setAccountGrant, admin, {
      accountId: activeAccountId,
      subject: { owner: { case: "assigneeIdentity", value: "native-viewer@example.test" } },
      permission,
      precondition: { idempotencyKey: "telegram-" + label + "-" + randomUUID() },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.grant?.permission, permission);
    assert.ok(response.body.grant, "grant response must contain the persisted grant");
    receipt(response.body.receipt, response, 1n);
    return response.body.grant;
  };

  const readGrant = await setGrant(TelegramAccountPermission.READ, "read");
  const replyGrant = await setGrant(TelegramAccountPermission.REPLY, "reply");
  const visible = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, viewer, { page: { pageSize: 25 } });
  assert.equal(visible.status, 200);
  assert.ok(visible.body.accounts.some(item => item.accountId === activeAccountId));
  const firstPage = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, admin, { page: { pageSize: 1 } });
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.accounts.length, 1);
  const firstAccount = firstPage.body.accounts[0];
  const accountPageToken = firstPage.body.pageInfo?.nextPageToken;
  assert.ok(firstAccount);
  assert.ok(accountPageToken);
  assert.equal(accountPageToken, firstAccount.accountId);
  const secondPage = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, admin, {
    page: { pageSize: 1, pageToken: accountPageToken },
  });
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.body.accounts.length, 1);
  const secondAccount = secondPage.body.accounts[0];
  assert.ok(secondAccount);
  assert.notEqual(secondAccount.accountId, firstAccount.accountId);
  const status = await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId });
  assert.equal(status.status, 200);
  assert.equal(status.body.account?.status, 3, "active account is visible through a live grant");
  assert.equal(status.body.connectionPhase, 4);

  const tenantIsolation = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, tenantB, { page: { pageSize: 25 } });
  assert.equal(tenantIsolation.status, 200);
  assert.equal(tenantIsolation.body.accounts.some(item => item.accountId === activeAccountId), false);

  const inbox = TelegramInboxService.method;
  const conversationId = "telegram-conversation-" + randomUUID();
  const anotherConversation = "telegram-conversation-" + randomUUID();
  const deletedId = "telegram-message-" + randomUUID();
  const runtime = "service:telegram-runtime";
  for (const [id, peer, name] of [
    [conversationId, "801", "Inbox fixture primary"],
    [anotherConversation, "802", "Inbox fixture second native-a@example.test"],
  ] as const) {
    const req = randomUUID();
    await sql("INSERT INTO crm_telegram_conversations " +
      "(tenant,conversation_id,account_id,peer_user_id,peer_display_name,status,unread_count,version," +
      "created_at,updated_at,created_by,updated_by,created_request_id,updated_request_id,last_action) " +
      "VALUES('tenant-a',?,?,?,?,'open',0,1,100,100,?,?,?,?,'create')",
      id,activeAccountId,peer,name,runtime,runtime,req,req);
  }
  await sql("INSERT INTO crm_telegram_messages " +
    "(tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,state," +
    "occurred_at,recorded_at,deleted_at,version,recorded_by,request_id) " +
    "VALUES('tenant-a',?,?,78,801,'inbound','telegram','tombstoned',130,131,132,1,?,?)",
    deletedId,conversationId,runtime,randomUUID());
  const filtered = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,status:TelegramConversationStatus.OPEN,search:"primary",
  });
  assert.equal(filtered.status,200);
  assert.deepEqual(filtered.body.conversations.map(x=>x.conversationId),[conversationId]);
  const firstInboxPage = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,page:{pageSize:1},
  });
  assert.equal(firstInboxPage.status,200);
  const inboxPageToken = firstInboxPage.body.pageInfo?.nextPageToken;
  assert.ok(inboxPageToken);
  const nextInboxPage = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,page:{pageSize:1,pageToken:inboxPageToken},
  });
  assert.equal(nextInboxPage.status,200);
  assert.equal(new Set([...firstInboxPage.body.conversations,...nextInboxPage.body.conversations]
    .map(x=>x.conversationId)).size,2);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.conversation?.conversationId,conversationId);
  const timeline = await fixtureRpc(dispatch,inbox.listMessages,viewer,{conversationId,page:{pageSize:1}});
  assert.equal(timeline.status,200);
  assert.equal(timeline.body.entries.length,1);
  const firstEntry = timeline.body.entries[0];
  assert.ok(firstEntry);
  const tombstone = firstEntry.entry;
  if (tombstone.case !== "message") throw Error("expected tombstone");
  assert.equal(tombstone.value.messageId,deletedId);
  assert.equal(tombstone.value.status,TelegramMessageStatus.TOMBSTONED);
  assert.equal(tombstone.value.bodyText,"");
  for (const token of [admin,owner,tenantB]) {
    const hiddenInbox = await fixtureRpc(dispatch,inbox.listConversations,token,{accountId:activeAccountId});
    assert.equal(hiddenInbox.status,200);
    assert.deepEqual(hiddenInbox.body.conversations,[]);
    assert.equal((await fixtureRpcError(dispatch,inbox.getConversation,token,{conversationId})).status,403);
    assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,token,{conversationId})).status,403);
  }

  // Assignment and linking require admin plus explicit account READ. Test
  // the actual typed handlers, not a direct SQL replacement for the writes.
  const adminGrantKey = "telegram-admin-read-" + randomUUID();
  const adminGrant = await fixtureRpc(dispatch, rpc.setAccountGrant, admin, {
    accountId: activeAccountId,
    subject: { owner: { case: "assigneeIdentity", value: "native-a@example.test" } },
    permission: TelegramAccountPermission.READ,
    precondition: { idempotencyKey: adminGrantKey },
  });
  assert.equal(adminGrant.status, 200);
  assert.ok(adminGrant.body.grant);
  const grantProof = await fixtureRpc(dispatch, rpc.getAccountMutationReceipt, admin, {
    accountId: activeAccountId, receiptIdempotencyKey: adminGrantKey,
  });
  assert.equal(grantProof.status, 200);
  assert.equal(grantProof.body.confirmedMutation?.originalRequestId, adminGrant.headers.get("x-request-id"));
  assert.equal(grantProof.body.confirmedMutation?.resourceVersion, 1n);
  const grantCatalog = await fixtureRpc(dispatch, rpc.listAccountGrants, admin, {
    accountId: activeAccountId, page: { pageSize: 50 },
  });
  assert.equal(grantCatalog.status, 200);
  assert.ok(grantCatalog.body.grants.some(item => item.grantId === adminGrant.body.grant?.grantId));
  assert.ok(grantCatalog.body.grants.some(item => item.grantId === readGrant.grantId));
  assert.ok(grantCatalog.body.grants.some(item => item.grantId === replyGrant.grantId));
  const assignKey = "telegram-assign-" + randomUUID();
  const assignment = await fixtureRpc(dispatch, inbox.assignConversation, admin, {
    conversationId,
    assignment: { operation: { case: "set", value: { owner: {
      case: "assigneeIdentity", value: "native-viewer@example.test",
    } } } },
    precondition: { expectedVersion: 1n, idempotencyKey: assignKey },
  });
  assert.equal(assignment.status, 200);
  receipt(assignment.body.receipt, assignment, 2n);
  assert.equal(assignment.body.conversation?.assignedTo?.owner.case, "assigneeIdentity");
  const assignmentProof = await fixtureRpc(dispatch, inbox.getConversationMutationReceipt, admin, {
    conversationId, receiptIdempotencyKey: assignKey,
  });
  assert.equal(assignmentProof.body.confirmedMutation?.originalRequestId, assignment.headers.get("x-request-id"));

  const partyId = "party-telegram-" + randomUUID();
  const contactPointId = "contact-telegram-" + randomUUID();
  assert.equal((await fixtureRpc(dispatch, PartyService.method.createParty, admin, {
    partyId, kind: 2, displayName: "Telegram typed RPC customer",
    precondition: { idempotencyKey: "telegram-party-" + randomUUID() },
  })).status, 200);
  assert.equal((await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin, {
    partyId, contactPointId, kind: 5, value: "telegram:801", preferred: false,
    precondition: { idempotencyKey: "telegram-contact-" + randomUUID() },
  })).status, 200);
  const linkKey = "telegram-link-" + randomUUID();
  const linked = await fixtureRpc(dispatch, inbox.linkConversationToParty, admin, {
    conversationId, partyId, contactPointId,
    precondition: { expectedVersion: 2n, idempotencyKey: linkKey },
  });
  assert.equal(linked.status, 200);
  receipt(linked.body.receipt, linked, 3n);
  assert.equal(linked.body.conversation?.partyId, partyId);
  assert.equal(linked.body.conversation?.contactPointId, contactPointId);
  const linkProof = await fixtureRpc(dispatch, inbox.getConversationMutationReceipt, admin, {
    conversationId, receiptIdempotencyKey: linkKey,
  });
  assert.equal(linkProof.body.confirmedMutation?.originalRequestId, linked.headers.get("x-request-id"));

  // Common read model: the same admin has explicit account READ in both
  // channels. The two owners' records remain distinct and unsent drafts
  // are not provider observations. Pagination cannot bypass live ACL.
  const beforeIndexAudit = Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n);
  const channelRows = [];
  let channelToken = "";
  do {
    const channelPage = await fixtureRpc(dispatch, inbox.listChannelInbox, admin, {
      page: {pageSize: 1, pageToken: channelToken},
    });
    assert.equal(channelPage.status, 200);
    channelRows.push(...channelPage.body.entries);
    channelToken = channelPage.body.pageInfo?.nextPageToken ?? "";
  } while (channelToken);
  assert.ok(channelRows.some(row=>row.target.case==="telegramConversationId"&&row.target.value===conversationId));
  assert.ok(channelRows.some(row=>row.target.case==="emailDraftId"&&row.target.value===linkInput.draftId));
  assert.ok(channelRows.some(row=>row.target.case==="emailObservationId"&&row.target.value===childObservation));
  assert.ok(!channelRows.some(row=>row.target.case==="emailObservationId"&&row.target.value===parentObservation),
    "the common Inbox must not list two observations from the same resolved RFC thread");
  const parentSearch=await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{search:parentObservation});
  assert.deepEqual(parentSearch.body.entries.map(row=>row.target.value),[childObservation],
    "a search for an older member opens the current representative of its exact thread");
  for(const id of [ambiguousObservation,cycleFirst,cycleSecond]){
    assert.ok(channelRows.some(row=>row.target.case==="emailObservationId"&&row.target.value===id),
      "ambiguous and cyclic observations remain separate in the common Inbox");
  }
  const observationSearch=await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{search:childObservation});
  assert.equal(observationSearch.body.entries.length,1);
  assert.equal(observationSearch.body.entries[0]?.target.case,"emailObservationId");
  assert.equal(observationSearch.body.entries[0]?.target.value,childObservation);
  assert.equal(new Set(channelRows.map(row=>row.target.case+":"+String(row.target.value))).size,channelRows.length);
  const channelParty = await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{partyId:linkedPartyId});
  assert.deepEqual(channelParty.body.entries.map(row=>row.target.value),[linkInput.draftId]);
  const channelSearch = await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{search:"Inbox fixture primary"});
  assert.deepEqual(channelSearch.body.entries.map(row=>row.target.value),[conversationId]);
  // Search text must never occupy the signed actor's SQL binding.
  const identitySearch="native-a@example.test";
  const authorizedIdentitySearch=await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{search:identitySearch});
  assert.ok(authorizedIdentitySearch.body.entries.some(row=>
    row.target.case==="telegramConversationId"&&row.target.value===anotherConversation));
  for(const token of [owner,tenantB]){
    const unauthorizedIdentitySearch=await fixtureRpc(dispatch,inbox.listChannelInbox,token,{search:identitySearch});
    assert.ok(!unauthorizedIdentitySearch.body.entries.some(row=>
      row.target.case==="telegramConversationId"&&row.target.value===anotherConversation),
      "searching for an authorized identity cannot confer its Telegram READ grant");
  }
  const channelForeign = await fixtureRpc(dispatch,inbox.listChannelInbox,tenantB,{search:emailId});
  assert.deepEqual(channelForeign.body.entries,[]);
  const channelRevoked = await fixtureRpc(dispatch,inbox.listChannelInbox,emailReaderJwt,{search:emailId});
  assert.deepEqual(channelRevoked.body.entries,[]);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n),beforeIndexAudit);

  // Representative signed D1 scale: many independent roots plus a deep,
  // reverse-arrival chain. Measure real queries; these are fixture sizes,
  // not application limits. No plaintext index and no sleep.
  const scaleIds=Array.from({length:32},(_,index)=>"<scale-"+index+"-"+randomUUID()+"@example.test>");
  const scaleRoots=Array.from({length:128},(_,index)=>"<root-"+index+"-"+randomUUID()+"@example.test>");
  let scaleLatest="";
  for(let index=scaleIds.length-1;index>=0;index--){
    const id=scaleIds[index];
    assert.ok(id);
    const previous=scaleIds[index-1];
    const key=await seedObservation(id,previous?[previous]:[],String(1000+index),"Scale chain");
    if(index===scaleIds.length-1)scaleLatest=key;
  }
  for(const [index,id] of scaleRoots.entries()){
    await seedObservation(id,[],String(2000+index),"Scale root");
  }
  const scaleAudit=Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n);
  const started=performance.now();
  const scaleThreads=new Set<string>();
  let scaleToken="",scalePages=0;
  do{
    const page=await fixtureRpc(dispatch,emailRpc.listEmailThreads,owner,{
      accountId:emailId,page:{pageSize:25,pageToken:scaleToken},
    });
    for(const thread of page.body.threads){
      assert.ok(!scaleThreads.has(thread.threadId),"thread pagination must not repeat a root");
      scaleThreads.add(thread.threadId);
      if(thread.latestObservation?.observationId===scaleLatest){
        assert.equal(thread.messageCount,32n);
        assert.equal(thread.latestObservation?.rootMessageId,scaleIds[0]);
      }
    }
    const next=page.body.pageInfo?.nextPageToken??"";
    assert.ok(!next||next!==scaleToken,"thread cursor must advance");
    scaleToken=next;
    scalePages++;
  }while(scaleToken);
  assert.equal(scaleThreads.size,134,"five existing threads plus 128 roots and one resolved chain");
  assert.equal(scalePages,6);
  const listElapsed=Math.round(performance.now()-started);
  const detailStarted=performance.now();
  const threadIds:string[]=[];
  let detailToken="",detailPages=0,firstDetailToken="";
  do{
    const scaleDetail=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{
      accountId:emailId,observationId:scaleLatest,page:{pageSize:7,pageToken:detailToken},
    });
    assert.equal(scaleDetail.body.rootMessageId,scaleIds[0]);
    assert.ok(scaleDetail.body.threadMessages.length<=7);
    for(const entry of scaleDetail.body.threadMessages){
      assert.ok(entry.observation?.messageId);
      threadIds.push(entry.observation.messageId);
    }
    const next=scaleDetail.body.pageInfo?.nextPageToken??"";
    assert.ok(!next||next!==detailToken);
    if(!detailToken)firstDetailToken=next;
    detailToken=next;
    detailPages++;
  }while(detailToken);
  assert.deepEqual(threadIds,scaleIds,"thread detail must preserve exact chronological order across pages");
  assert.equal(detailPages,5);
  assert.ok(firstDetailToken);
  for(const page of [{pageSize:101},{pageSize:7,pageToken:"invalid"}]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,owner,{
      accountId:emailId,observationId:scaleLatest,page,
    })).status,400);
  }
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,owner,{
    accountId:emailId,observationId:parentObservation,page:{pageSize:7,pageToken:firstDetailToken},
  })).status,400,"cursor from a different thread must be rejected");
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,tenantB,{
    accountId:emailId,observationId:scaleLatest,page:{pageSize:7,pageToken:firstDetailToken},
  })).status,403);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n),scaleAudit);
  console.log(JSON.stringify({event:"crm.native-communications-email-scale",result:"PASS",
    added_observations:160,chain_messages:32,threads:scaleThreads.size,pages:scalePages,
    list_elapsed_ms:listElapsed,detail_pages:detailPages,detail_elapsed_ms:Math.round(performance.now()-detailStarted)}));

  // Seed a synthetic provider observation using the same account-scoped
  // authenticated encryption as the owner. The D1 trigger issues the permit.
  // No real Telegram credentials or provider acceptance are asserted here.
  const inboundId = "telegram-message-" + randomUUID();
  // Reply permits do not expire after a day, a week, or a month.
  const inboundAt = (BigInt(Date.now()) * 1_000_000n - 30n * 86_400_000_000_000n).toString();
  const domain = "crm-telegram-message-v1";
  const key = createHmac("sha256", Buffer.from("47".repeat(32), "hex"))
    .update([domain, "tenant-a", activeAccountId, "1"].join("\0")).digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from([domain, "tenant-a", activeAccountId, conversationId].join("\0")));
  const encrypted = Buffer.concat([cipher.update("Synthetic Telegram inbound", "utf8"),
    cipher.final(), cipher.getAuthTag()]);
  await sql("INSERT INTO crm_telegram_messages " +
    "(tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,state," +
    "body_ciphertext,body_nonce,encryption_key_version,occurred_at,recorded_at,version,recorded_by,request_id,media_kind,media_source_id,media_type,media_size_bytes) " +
    "VALUES('tenant-a',?,?,79,801,'inbound','telegram','received'," +
    "X'" + encrypted.toString("hex") + "',X'" + nonce.toString("hex") + "',1,CAST(? AS INTEGER),CAST(? AS INTEGER),1,?,?,'document','9223372036854775807','application/pdf',12345)",
    inboundId, conversationId, inboundAt, inboundAt, runtime, randomUUID());
  const mediaTimeline = await fixtureRpc(dispatch, inbox.listMessages, viewer, {conversationId, page:{pageSize:50}});
  const media = mediaTimeline.body.entries.find(({entry}) => entry.case === "message" && entry.value.messageId === inboundId);
  assert.ok(media && media.entry.case === "message");
  assert.equal(media.entry.value.mediaKind, TelegramMediaKind.DOCUMENT);
  assert.equal(media.entry.value.attachment?.sourceMessageId, inboundId);
  assert.equal(media.entry.value.attachment?.providerSourceId, "9223372036854775807");
  assert.equal(media.entry.value.attachment?.mediaType, "application/pdf");
  assert.equal(media.entry.value.attachment?.sizeBytes, 12345n);
  assert.equal(media.entry.value.attachment?.availability, AttachmentAvailability.METADATA_ONLY);
  assert.ok(media.entry.value.attachment?.attachmentId.startsWith("telegram-attachment-"));
  // A copied exact link must re-enter the conversation read policy.
  const attachmentLink={conversationId,exactEntryKey:"message:"+inboundId};
  const linkedMedia=await fixtureRpc(dispatch,inbox.listMessages,viewer,attachmentLink);
  assert.equal(linkedMedia.body.entries.length,1);
  assert.deepEqual(linkedMedia.body.entries[0]?.entry,media.entry);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,tenantB,attachmentLink)).status,403);
  const deniedMedia = await fixtureRpcError(dispatch, inbox.listMessages, tenantB, {conversationId});
  assert.equal(deniedMedia.status, 403);
  assert.equal(media.entry.value.bodyText, "Synthetic Telegram inbound");
  // Project the same inbound observation into the shared inbox, then use
  // the real signed mutation to clear it. A read RPC cannot change the count.
  await sql("UPDATE crm_telegram_conversations SET unread_count=1,last_message_at=CAST(? AS INTEGER)," +
    "last_message_id=?,version=version+1,updated_at=updated_at+1,updated_by=?,updated_request_id=?,last_action='inbound_update' " +
    "WHERE tenant='tenant-a' AND conversation_id=?", inboundAt, inboundId, runtime, randomUUID(), conversationId);
  const unread = await fixtureRpc(dispatch, inbox.getConversation, viewer, { conversationId });
  assert.equal(unread.body.conversation?.unreadCount, 1n);
  const markKey = "telegram-read-" + randomUUID();
  const markInput = { conversationId, precondition: { expectedVersion: 4n, idempotencyKey: markKey } };
  assert.equal((await fixtureRpcError(dispatch, inbox.markConversationRead, tenantB, markInput)).status, 403);
  const marked = await fixtureRpc(dispatch, inbox.markConversationRead, viewer, markInput);
  assert.equal(marked.status, 200);
  receipt(marked.body.receipt, marked, 5n);
  assert.equal(marked.body.conversation?.unreadCount, 0n);
  const markReplay = await fixtureRpc(dispatch, inbox.markConversationRead, viewer, markInput);
  assert.equal(markReplay.body.receipt?.replayed, true);
  assert.equal(markReplay.body.receipt?.resourceVersion, 5n);
  const markProof = await fixtureRpc(dispatch, inbox.getConversationMutationReceipt, viewer, {
    conversationId, receiptIdempotencyKey: markKey,
  });
  assert.equal(markProof.body.confirmedMutation?.originalRequestId, marked.headers.get("x-request-id"));
  assert.equal((await fixtureRpcError(dispatch, inbox.markConversationRead, viewer, {
    conversationId, precondition: { expectedVersion: 5n, idempotencyKey: markKey },
  })).status, 400);
  assert.equal((await fixtureRpcError(dispatch, inbox.markConversationRead, viewer, {
    conversationId, precondition: { expectedVersion: 4n, idempotencyKey: randomUUID() },
  })).status, 400);
  assert.equal((await fixtureRpcError(dispatch, inbox.markConversationRead, viewer, {
    conversationId, precondition: { expectedVersion: 5n, idempotencyKey: randomUUID() },
  })).status, 400);
  assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' " +
    "AND subject_id=? AND action='communications.telegram.conversation.mark_read'", conversationId))[0]?.n), 1);
  assert.equal((await fixtureRpc(dispatch, inbox.getConversation, viewer, { conversationId })).body.conversation?.unreadCount, 0n);
  const canReply = await fixtureRpc(dispatch, inbox.getConversation, viewer, { conversationId });
  assert.equal(canReply.body.canReply, true, "an established 30-day-old dialog remains replyable");
  const replyKey = "telegram-reply-" + randomUUID();
  const replyInput = { conversationId, text: "Synthetic CRM reply",
    precondition: { idempotencyKey: replyKey } };
  const concurrentReplies = await Promise.all([
    fixtureRpc(dispatch, inbox.queueReply, viewer, replyInput),
    fixtureRpc(dispatch, inbox.queueReply, viewer, replyInput),
  ]);
  assert.ok(concurrentReplies.every(result=>result.status===200));
  assert.equal(new Set(concurrentReplies.map(result=>result.headers.get("x-request-id"))).size,2,
    "each signed call must have its own request ID");
  assert.ok(concurrentReplies.every(result=>result.body.receipt?.originalRequestId),
    "both responses must identify the durable original receipt");
  const queued=concurrentReplies.find(result=>result.body.receipt?.replayed===false);
  assert.ok(queued,"exactly one concurrent request commits");
  const duplicate=concurrentReplies.find(result=>result.body.receipt?.replayed===true);
  assert.ok(duplicate,"the other concurrent request recovers the original receipt");
  assert.equal(queued.body.receipt?.originalRequestId,queued.headers.get("x-request-id"));
  assert.equal(duplicate.body.receipt?.originalRequestId,queued.headers.get("x-request-id"));
  assert.equal(duplicate.body.outboxItem?.outboxId,queued.body.outboxItem?.outboxId);
  receipt(queued.body.receipt, queued, 1n);
  const outboxId = queued.body.outboxItem?.outboxId;
  assert.ok(outboxId);
  assert.equal(queued.body.outboxItem?.actorIdentity, "native-viewer@example.test");
  assert.equal(queued.body.outboxItem?.bodyText, replyInput.text);
  assert.equal(queued.body.outboxItem?.dispatchAttempts,0);
  const repeated = await fixtureRpc(dispatch, inbox.queueReply, viewer, replyInput);
  assert.equal(repeated.body.outboxItem?.outboxId, outboxId);
  assert.equal(repeated.body.receipt?.replayed, true);
  const replyProof = await fixtureRpc(dispatch, inbox.getReplyReceipt, viewer, {
    conversationId, receiptIdempotencyKey: replyKey,
  });
  assert.equal(replyProof.body.confirmedMutation?.originalRequestId, queued.headers.get("x-request-id"));
  const outboxRead = await fixtureRpc(dispatch, inbox.listMessages, viewer, {
    conversationId, page: { pageSize: 50 },
  });
  assert.equal(outboxRead.status, 200);
  const projected = outboxRead.body.entries.find(({ entry }) =>
    entry.case === "outboxItem" && entry.value.outboxId === outboxId);
  assert.ok(projected && projected.entry.case === "outboxItem");
  assert.equal(projected.entry.value.bodyText, replyInput.text);
  assert.equal(projected.entry.value.actorIdentity, "native-viewer@example.test");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=? AND state='queued'", outboxId))[0]?.n, 1);
  assert.equal((await fixtureRpcError(dispatch, inbox.queueReply, tenantB, replyInput)).status, 403);
  const contentQuery="SYNTHETIC CRM REPLY";
  const contentHit=await fixtureRpc(dispatch,inbox.listMessages,viewer,{
    conversationId,contentQuery,page:{pageSize:1},
  });
  assert.equal(contentHit.body.entries.length,1);
  assert.equal(contentHit.body.entries[0]?.entry.case,"outboxItem");
  const contentMiss=await fixtureRpc(dispatch,inbox.listMessages,viewer,{
    conversationId,contentQuery:"absent literal %_",page:{pageSize:1},
  });
  assert.deepEqual(contentMiss.body.entries,[]);
  assert.ok(contentMiss.body.pageInfo?.nextPageToken,"empty candidate page still advances");
  const nextMiss=await fixtureRpc(dispatch,inbox.listMessages,viewer,{
    conversationId,contentQuery:"absent literal %_",page:{pageSize:1,pageToken:contentMiss.body.pageInfo?.nextPageToken},
  });
  assert.deepEqual(nextMiss.body.entries,[]);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,tenantB,{conversationId,contentQuery})).status,403);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,viewer,{conversationId,contentQuery:" ".repeat(121)})).status,400);

  // One signed query finds the same literal in three distinct typed sources.
  const globalDraftId="email-draft-"+randomUUID();
  await fixtureRpc(dispatch,emailRpc.createEmailDraft,admin,{
    ...draftInput,draftId:globalDraftId,body:replyInput.text,
    precondition:{idempotencyKey:randomUUID()},
  });
  const globalObservationId=await seedObservation("<global-search-"+randomUUID()+"@example.test>",[],"201",replyInput.text);
  const searchAuditBefore=Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n);
  const collectContent=async(token:string,query:string)=>{
    const entries=[];
    const seen=new Set<string>();
    let pageToken="";
    do{
      const result=await fixtureRpc(dispatch,inbox.listChannelInbox,token,{
        contentQuery:query,page:{pageSize:25,pageToken},
      });
      assert.equal(result.status,200);
      entries.push(...result.body.entries);
      pageToken=result.body.pageInfo?.nextPageToken??"";
      if(pageToken){assert.ok(!seen.has(pageToken));seen.add(pageToken);}
    }while(pageToken);
    return entries;
  };
  const globalHits=await collectContent(admin,contentQuery);
  assert.deepEqual(new Set(globalHits.map(row=>row.telegramEntryKey??row.target.value)),
    new Set(["outbox:"+outboxId,globalDraftId,globalObservationId]));
  assert.equal(globalHits.length,3,"one exact hit per source");
  assert.ok(globalHits.every((item,index)=>index===0||
    (globalHits[index-1]!.sortAt!.seconds*1_000_000_000n+BigInt(globalHits[index-1]!.sortAt!.nanos))>=
    (item.sortAt!.seconds*1_000_000_000n+BigInt(item.sortAt!.nanos))));
  const exactHit=await fixtureRpc(dispatch,inbox.listMessages,admin,{
    conversationId,exactEntryKey:"outbox:"+outboxId,
  });
  assert.equal(exactHit.body.entries.length,1);
  assert.equal(exactHit.body.entries[0]?.entry.case,"outboxItem");
  assert.equal((await fixtureRpc(dispatch,inbox.listMessages,admin,{
    conversationId:anotherConversation,exactEntryKey:"outbox:"+outboxId,
  })).body.entries.length,0);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,tenantB,{
    conversationId,exactEntryKey:"outbox:"+outboxId,
  })).status,403);
  assert.deepEqual((await collectContent(viewer,contentQuery)).map(row=>row.telegramEntryKey),["outbox:"+outboxId]);
  assert.deepEqual(new Set((await collectContent(owner,contentQuery)).map(row=>row.target.value)),
    new Set([globalDraftId,globalObservationId]));
  assert.deepEqual(await collectContent(emailReaderJwt,contentQuery),[]);
  assert.deepEqual(await collectContent(tenantB,contentQuery),[]);
  const missPage=await fixtureRpc(dispatch,inbox.listChannelInbox,admin,{
    contentQuery:"absent literal %_",page:{pageSize:1},
  });
  assert.deepEqual(missPage.body.entries,[]);
  assert.ok(missPage.body.pageInfo?.nextPageToken,"empty content page has continuation");
  assert.equal((await fixtureRpcError(dispatch,inbox.listChannelInbox,admin,{
    search:"metadata",contentQuery,
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,inbox.listChannelInbox,admin,{
    contentQuery,page:{pageSize:25,pageToken:"1:email:"+draftId},
  })).status,400);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n),searchAuditBefore,
    "common search and exact drill-down are read-only");
  console.log(JSON.stringify({event:"crm.native-communications-global-content",result:"PASS",channels:2,
    exact_hits:3,tenant_isolation:true,revoked_email_denied:true,empty_page_continues:true,read_only:true}));

  // A provider observation can precede its exact acceptance receipt.
  // Never attribute an ordinary Telegram message to an employee by inference.
  const observedId = "telegram-message-" + randomUUID();
  await sql("INSERT INTO crm_telegram_messages " +
    "(tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,state," +
    "body_ciphertext,body_nonce,encryption_key_version,occurred_at,recorded_at,version,recorded_by,request_id) " +
    "SELECT tenant,?,conversation_id,80,67890,'outbound','telegram','received'," +
    "body_ciphertext,body_nonce,encryption_key_version,created_at,created_at,1,?,? " +
    "FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",
    observedId, runtime, randomUUID(), outboxId);
  const observed = async () => (await fixtureRpc(dispatch, inbox.listMessages, viewer, {
    conversationId, page: { pageSize: 50 },
  })).body.entries;
  const beforeReceipt = (await observed()).find(({entry}) =>
    entry.case === "message" && entry.value.messageId === observedId);
  assert.ok(beforeReceipt && beforeReceipt.entry.case === "message");
  assert.equal(beforeReceipt.entry.value.origin, TelegramMessageOrigin.TELEGRAM);
  assert.equal(beforeReceipt.entry.value.actorIdentity, undefined);

  // Exercise the real D1 fencing transitions with a synthetic acceptance.
  // This is projection evidence, not actual Telegram delivery.
  const lease = "fixture-" + randomUUID();
  const leaseExpiry = (BigInt(Date.now()) * 1_000_000n + 120_000_000_000n).toString();
  await sql("UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=lease_generation+1," +
    "lease_expires_at=CAST(? AS INTEGER),version=version+1,updated_at=updated_at+1,updated_by=?,request_id=? " +
    "WHERE tenant='tenant-a' AND account_id=?", lease, leaseExpiry, runtime, randomUUID(), activeAccountId);
  await sql("UPDATE crm_telegram_outbox SET state='claimed',lease_generation=lease_generation+1," +
    "lease_expires_at=CAST(? AS INTEGER),session_lease_owner=?,session_lease_generation=1," +
    "version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",
    leaseExpiry, lease, outboxId);
  await sql("UPDATE crm_telegram_outbox SET state='sending',version=version+1,updated_at=updated_at+1 " +
    "WHERE tenant='tenant-a' AND outbox_id=?", outboxId);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",outboxId))[0]?.n),1);
  await sql("UPDATE crm_telegram_outbox SET state='unknown',lease_expires_at=NULL," +
    "error_code='provider_outcome_unknown',version=version+1,updated_at=updated_at+1 " +
    "WHERE tenant='tenant-a' AND outbox_id=?", outboxId);
  const unknownAttempt=(await observed()).find(({entry})=>entry.case==="outboxItem"&&entry.value.outboxId===outboxId);
  assert.ok(unknownAttempt&&unknownAttempt.entry.case==="outboxItem");
  assert.equal(unknownAttempt.entry.value.dispatchAttempts,1);
  assert.equal(unknownAttempt.entry.value.status,6);
  await sql("UPDATE crm_telegram_outbox SET state='accepted_by_telegram',provider_message_id=80," +
    "error_code=NULL,version=version+1,updated_at=updated_at+1 " +
    "WHERE tenant='tenant-a' AND outbox_id=?", outboxId);
  // Separate intent: D1 budget counts SENDING fences, not the read/replay.
  // Synthetic confirmed FloodWait transitions do not claim a provider effect.
  const bounded=await fixtureRpc(dispatch,inbox.queueReply,viewer,{
    conversationId,text:"Bounded fixture reply",precondition:{idempotencyKey:randomUUID()},
  });
  const boundedId=bounded.body.outboxItem?.outboxId;
  assert.ok(boundedId);
  for(let attempt=1;attempt<=5;attempt++){
    await sql("UPDATE crm_telegram_outbox SET state='claimed',lease_generation=lease_generation+1,"+
      "lease_expires_at=CAST(? AS INTEGER),session_lease_owner=?,session_lease_generation=1,retry_after=NULL,"+
      "version=version+1,updated_at=MAX(updated_at+1,COALESCE(retry_after,0)) WHERE tenant='tenant-a' AND outbox_id=?",
      leaseExpiry,lease,boundedId);
    await sql("UPDATE crm_telegram_outbox SET state='sending',version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",boundedId);
    assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",boundedId))[0]?.n),attempt);
    if(attempt<5){
      await sql("UPDATE crm_telegram_outbox SET state='retry_scheduled',lease_expires_at=NULL,error_code='flood_wait',"+
        "retry_after=updated_at+2,version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",boundedId);
    }
  }
  await assert.rejects(()=>sql("UPDATE crm_telegram_outbox SET state='retry_scheduled',lease_expires_at=NULL,error_code='flood_wait',"+
    "retry_after=updated_at+2,version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",boundedId));
  await sql("UPDATE crm_telegram_outbox SET state='unknown',lease_expires_at=NULL,error_code='provider_outcome_unknown',"+
    "version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",boundedId);
  const boundedUnknown=(await observed()).find(({entry})=>entry.case==="outboxItem"&&entry.value.outboxId===boundedId);
  assert.ok(boundedUnknown&&boundedUnknown.entry.case==="outboxItem");
  assert.equal(boundedUnknown.entry.value.dispatchAttempts,5);
  assert.equal(boundedUnknown.entry.value.status,6,"Budget exhaustion is not proof of failure");
  await sql("UPDATE crm_telegram_outbox SET state='failed',error_code='retry_exhausted',"+
    "version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",boundedId);
  const exhausted=(await observed()).find(({entry})=>entry.case==="outboxItem"&&entry.value.outboxId===boundedId);
  assert.ok(exhausted&&exhausted.entry.case==="outboxItem");
  assert.equal(exhausted.entry.value.dispatchAttempts,5);
  assert.equal(exhausted.entry.value.status,7);
  assert.equal(exhausted.entry.value.errorCode,"retry_exhausted");
  const checkInput={conversationId,outboxId:boundedId,precondition:{idempotencyKey:randomUUID(),expectedVersion:exhausted.entry.value.version}};
  const beforeCheckAudit=Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",boundedId))[0]?.n);
  const checked=await fixtureRpc(dispatch,inbox.recheckReplyOutcome,viewer,checkInput);
  assert.equal(checked.body.outboxItem?.status,7);
  assert.equal(checked.body.outboxItem?.version,checkInput.precondition.expectedVersion);
  receipt(checked.body.receipt,checked,checkInput.precondition.expectedVersion);
  const checkReplay=await fixtureRpc(dispatch,inbox.recheckReplyOutcome,viewer,checkInput);
  assert.equal(checkReplay.body.outboxItem?.dispatchAttempts,5);
  assert.equal(checkReplay.body.receipt?.replayed,true);
  assert.equal(checkReplay.body.receipt?.originalRequestId,checked.body.receipt?.requestId);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",boundedId))[0]?.n),beforeCheckAudit+1);
  assert.equal((await fixtureRpcError(dispatch,inbox.recheckReplyOutcome,viewer,{
    ...checkInput,precondition:{...checkInput.precondition,expectedVersion:1n},
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,inbox.recheckReplyOutcome,tenantB,checkInput)).status,403);
  // Queue through signed RPC before revocation, then stop at two distinct
  // durable boundaries. No provider effect is fabricated by these fixtures.
  const revokeRaceIds:string[]=[];
  for(const label of ["queued","claimed","sending"]){
    const raced=await fixtureRpc(dispatch,inbox.queueReply,viewer,{
      conversationId,text:"Grant race "+label,precondition:{idempotencyKey:randomUUID()},
    });
    assert.ok(raced.body.outboxItem?.outboxId);
    const id=raced.body.outboxItem.outboxId;
    revokeRaceIds.push(id);
    if(label!=="queued"){
      await sql("UPDATE crm_telegram_outbox SET state='claimed',lease_generation=lease_generation+1,"+
        "lease_expires_at=CAST(? AS INTEGER),session_lease_owner=?,session_lease_generation=1,"+
        "version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",
        leaseExpiry,lease,id);
    }
    if(label==="sending"){
      await sql("UPDATE crm_telegram_outbox SET state='sending',version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",id);
    }
  }
  await sql("UPDATE crm_telegram_accounts SET lease_owner=NULL,lease_expires_at=NULL," +
    "version=version+1,updated_at=updated_at+1,updated_by=?,request_id=? " +
    "WHERE tenant='tenant-a' AND account_id=?", runtime, randomUUID(), activeAccountId);
  const afterReceipt = await observed();
  const attributed = afterReceipt.find(({entry}) =>
    entry.case === "message" && entry.value.messageId === observedId);
  assert.ok(attributed && attributed.entry.case === "message");
  assert.equal(attributed.entry.value.origin, TelegramMessageOrigin.CRM_REPLY);
  assert.equal(attributed.entry.value.actorIdentity, "native-viewer@example.test");
  assert.equal(attributed.entry.value.status, TelegramMessageStatus.ACCEPTED_BY_TELEGRAM);
  assert.equal(attributed.entry.value.bodyText, replyInput.text);
  assert.equal(afterReceipt.some(({entry}) =>
    entry.case === "outboxItem" && entry.value.outboxId === outboxId), false);
  assert.equal((await sql("SELECT origin FROM crm_telegram_messages WHERE tenant='tenant-a' AND message_id=?",
    observedId))[0]?.origin, "telegram", "late attribution must not rewrite provider observation");
  const mappedContent=await collectContent(viewer,contentQuery);
  assert.deepEqual(mappedContent.map(row=>row.telegramEntryKey),["message:"+observedId],
    "common content search must not duplicate a provider-observed accepted outbox");
  const mappedExact=await fixtureRpc(dispatch,inbox.listMessages,viewer,{
    conversationId,exactEntryKey:"outbox:"+outboxId,
  });
  assert.equal(mappedExact.body.entries.length,1);
  assert.equal(mappedExact.body.entries[0]?.entry.case,"message");
  if(mappedExact.body.entries[0]?.entry.case==="message")
    assert.equal(mappedExact.body.entries[0].entry.value.messageId,observedId);

  // Real signed Consent owner, not a synthetic policy result or provider send.
  // An existing support permit remains usable without marketing consent, but
  // an explicit support suppression blocks a new intent before any effect.
  const consent=ConsentAuthorizationService.method;
  const supportScope={partyId,contactPointId,purpose:"customer_support",channel:CommunicationChannel.MESSAGING};
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,supportScope)).body.reason,
    EvaluationReason.NO_APPLICABLE_GRANT);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,true);
  const preferenceRpc=CommunicationPreferencesService.method;
  const preference=(await fixtureRpc(dispatch,preferenceRpc.saveContactPreferences,admin,{
    partyId,channel:PC.TELEGRAM,mode:PM.AVOID,includeSupportReplies:true,precondition:{idempotencyKey:randomUUID()},
  })).body.receipt;
  assert.ok(preference);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,false);
  assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
    conversationId,text:"Must not queue after contact preference restriction",precondition:{idempotencyKey:randomUUID()},
  })).status,403);
  await fixtureRpc(dispatch,preferenceRpc.saveContactPreferences,admin,{
    partyId,channel:PC.TELEGRAM,mode:PM.NO_PREFERENCE,includeSupportReplies:false,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:preference.resourceVersion},
  });
  // Use the physical revision used by all three pre-transport writes.
  // Privacy is independent of Consent and need not change its row versions.
  const policyRevision=async()=>{
    const row=(await sql("SELECT revision FROM crm_telegram_support_policy_revision WHERE tenant=? AND conversation_id=?","tenant-a",conversationId))[0];
    assert.ok(row);
    assert.equal(typeof row.revision,"string");
    return String(row.revision);
  };
  const privacyBefore=await policyRevision();
  const consentVersions=()=>sql("SELECT id,version FROM crm_consent_records WHERE tenant=? AND party_id=? ORDER BY id","tenant-a",partyId);
  const originalConsentVersions=await consentVersions();
  const privacyRestrictionId="telegram-privacy-"+randomUUID();
  const privacyDeniedKey=randomUUID();
  const privacyOutboxCount=()=>sql("SELECT COUNT(*) n FROM crm_telegram_outbox WHERE tenant=? AND conversation_id=?","tenant-a",conversationId);
  const restriction=await fixtureRpc(dispatch,PrivacyCaseService.method.placeCommunicationRestriction,admin,{
    restrictionId:privacyRestrictionId,partyId,precondition:{idempotencyKey:randomUUID()},
  });
  assert.equal(restriction.body.restriction?.status,"active");
  const privacyBlocked=await policyRevision();
  assert.notEqual(privacyBlocked,privacyBefore);
  assert.deepEqual(await consentVersions(),originalConsentVersions);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,false);
  const beforePrivacyDeniedOutbox=await privacyOutboxCount();
  for(let attempt=0;attempt<2;attempt++){
    assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
      conversationId,text:"Must not queue after privacy restriction",precondition:{idempotencyKey:privacyDeniedKey},
    })).status,403);
  }
  assert.deepEqual(await privacyOutboxCount(),beforePrivacyDeniedOutbox);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_telegram_mutation_receipts WHERE tenant=? AND idempotency_key=?","tenant-a",privacyDeniedKey),[{n:0}]);
  await fixtureRpc(dispatch,PrivacyCaseService.method.releaseCommunicationRestriction,admin,{
    restrictionId:privacyRestrictionId,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n},
  });
  const privacyReleased=await policyRevision();
  assert.notEqual(privacyReleased,privacyBlocked);
  assert.notEqual(privacyReleased,privacyBefore);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,true);
  console.log(JSON.stringify({event:"crm.native-telegram-privacy-revision",result:"PASS",original_privacy_owner:true,stale_policy_invalidated:true,consent_versions_unchanged:true,denied_zero_receipts:true}));
  // The original linked ContactPoint can change without changing the
  // conversation or consent. Reject the old peer link until it is valid again.
  const contactRpc=ContactPointService.method;
  const originalPoint=(await fixtureRpc(dispatch,contactRpc.getContactPoint,admin,{contactPointId})).body.contactPoint;
  assert.ok(originalPoint);
  let currentPoint=originalPoint;
  for(const [value,status] of [["telegram:9876543210",1],["telegram:801",2],["telegram:801",1]] as const){
    const changedPoint=(await fixtureRpc(dispatch,contactRpc.updateContactPoint,admin,{
      contactPointId,value,status,preferred:false,
      precondition:{idempotencyKey:randomUUID(),expectedVersion:currentPoint.version},
    })).body.contactPoint;
    assert.ok(changedPoint);
    currentPoint=changedPoint;
    const valid=value==="telegram:801"&&status===1;
    assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,valid);
    assert.deepEqual(await consentVersions(),originalConsentVersions);
    if(!valid){
      const deniedContactKey=randomUUID(),beforeContactDeny=await privacyOutboxCount();
      assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
        conversationId,text:"Must not queue for invalid linked contact",
        precondition:{idempotencyKey:deniedContactKey},
      })).status,403);
      assert.deepEqual(await privacyOutboxCount(),beforeContactDeny);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_telegram_mutation_receipts WHERE tenant=? AND idempotency_key=?","tenant-a",deniedContactKey),[{n:0}]);
    }
  }
  const expiredPoint=(await fixtureRpc(dispatch,contactRpc.updateContactPoint,admin,{
    contactPointId,value:"telegram:801",status:1,preferred:false,
    validUntil:{operation:{case:"set",value:{seconds:BigInt(Math.floor(Date.now()/1000)-60),nanos:0}}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:currentPoint.version},
  })).body.contactPoint;
  assert.ok(expiredPoint);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,false);
  const expiredKey=randomUUID(),beforeExpired=await privacyOutboxCount();
  assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
    conversationId,text:"Must not queue for expired linked contact",
    precondition:{idempotencyKey:expiredKey},
  })).status,403);
  assert.deepEqual(await privacyOutboxCount(),beforeExpired);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_telegram_mutation_receipts WHERE tenant=? AND idempotency_key=?","tenant-a",expiredKey),[{n:0}]);
  await fixtureRpc(dispatch,contactRpc.updateContactPoint,admin,{
    contactPointId,value:"telegram:801",status:1,preferred:false,
    validUntil:{operation:{case:"clear",value:true}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:expiredPoint.version},
  });
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,true);
  assert.deepEqual(await consentVersions(),originalConsentVersions);
  assert.notEqual(await policyRevision(),privacyReleased);
  console.log(JSON.stringify({event:"crm.native-telegram-contact-revalidation",result:"PASS",original_contact_owner:true,changed_endpoint_denied:true,inactive_denied:true,expired_denied:true,restored_link:true,zero_denied_effects:true}));
  const outboxBeforeDeny=Number((await sql("SELECT count(*) AS n FROM crm_telegram_outbox WHERE tenant='tenant-a' AND conversation_id=?",conversationId))[0]?.n);
  const deniedKey=randomUUID();
  const suppression=await fixtureRpc(dispatch,consent.suppressCommunication,admin,{
    authorizationId:"telegram-support-deny-"+randomUUID(),...supportScope,jurisdiction:"eu",
    precondition:{idempotencyKey:randomUUID()},
  });
  assert.equal(suppression.status,200);
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,supportScope)).body.reason,
    EvaluationReason.ACTIVE_DENY);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.canReply,false);
  assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
    conversationId,text:"Must not queue after support suppression",precondition:{idempotencyKey:deniedKey},
  })).status,403);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_outbox WHERE tenant='tenant-a' AND conversation_id=?",conversationId))[0]?.n),outboxBeforeDeny);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_mutation_receipts WHERE tenant='tenant-a' AND idempotency_key=?",deniedKey))[0]?.n),0);
  // A real queued signed intent predates the Consent suppression. Execute
  // the existing scheduled Worker, not a fixture UPDATE or mocked policy.
  const pendingPolicy=(await sql("SELECT outbox_id,state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND account_id=? "+
    "AND state IN ('queued','claimed','retry_scheduled') ORDER BY created_at,outbox_id LIMIT 1",activeAccountId))[0];
  assert.ok(pendingPolicy?.outbox_id);
  const pendingId=String(pendingPolicy.outbox_id);
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",pendingId))[0]?.n),0);
  await runScheduled();
  const cancelledPolicy=(await sql("SELECT state,error_code FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",pendingId))[0];
  assert.equal(cancelledPolicy?.state,"cancelled","the actual scheduled owner must cancel the already-queued denied reply");
  assert.equal(cancelledPolicy?.error_code,"reply_not_authorized");
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",pendingId))[0]?.n),0);
  assert.equal((await sql("SELECT state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",revokeRaceIds[2]!))[0]?.state,"sending",
    "local denial cannot cancel an already-crossed SENDING fence");
  console.log(JSON.stringify({event:"crm.native-communications-consent-after-queue",result:"PASS",scheduled_owner:true,zero_send_attempts:true,started_preserved:true}));

  const revokeReplyKey="telegram-revoke-reply-"+randomUUID();
  const revokeReply = await fixtureRpc(dispatch, rpc.revokeAccountGrant, admin, {
    grantId: replyGrant.grantId,
    precondition: { expectedVersion: 1n, idempotencyKey: revokeReplyKey },
  });
  assert.equal(revokeReply.status, 200);
  assert.equal(revokeReply.body.grant?.status, 2);
  for(const [index,id] of revokeRaceIds.entries()){
    const state=(await sql("SELECT state,error_code FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",id))[0];
    const attempts=Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",id))[0]?.n);
    if(index<2){
      assert.equal(state?.state,"cancelled");
      assert.equal(state?.error_code,"reply_not_authorized");
      assert.equal(attempts,0,"revocation before SENDING must not create an attempt");
      await assert.rejects(()=>sql("UPDATE crm_telegram_outbox SET state='sending',version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",id));
    }else{
      assert.equal(state?.state,"sending","revocation cannot declare an already-started write cancelled");
      assert.equal(attempts,1);
      await sql("UPDATE crm_telegram_outbox SET state='unknown',lease_expires_at=NULL,error_code='provider_outcome_unknown',version=version+1,updated_at=updated_at+1 WHERE tenant='tenant-a' AND outbox_id=?",id);
    }
  }
  const revokeRaceReplay=await fixtureRpc(dispatch,rpc.revokeAccountGrant,admin,{
    grantId:replyGrant.grantId,
    precondition:{expectedVersion:1n,idempotencyKey:revokeReplyKey},
  });
  assert.equal(revokeRaceReplay.body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,inbox.recheckReplyOutcome,viewer,checkInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,inbox.queueReply,viewer,{
    conversationId,text:"Must not queue after revoke",precondition:{idempotencyKey:randomUUID()},
  })).status,403);
  receipt(revokeReply.body.receipt, revokeReply, 2n);
  assert.equal((await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId })).status, 200,
    "READ remains after REPLY is revoked");

  // Provider deletion must remove the content and all descriptive media
  // metadata together; an attachment cannot remain visible on a tombstone.
  await sql("UPDATE crm_telegram_messages SET state='tombstoned',body_ciphertext=NULL,body_nonce=NULL," +
    "encryption_key_version=NULL,media_kind=NULL,media_source_id=NULL,media_type=NULL,media_size_bytes=NULL," +
    "deleted_at=MAX(occurred_at,recorded_at),version=version+1,updated_by=?,update_request_id=? " +
    "WHERE tenant='tenant-a' AND message_id=?",runtime,randomUUID(),inboundId);
  const afterDelete = await fixtureRpc(dispatch,inbox.listMessages,viewer,{conversationId,page:{pageSize:50}});
  const removedMedia = afterDelete.body.entries.find(({entry})=>entry.case==="message"&&entry.value.messageId===inboundId);
  assert.ok(removedMedia&&removedMedia.entry.case==="message");
  assert.equal(removedMedia.entry.value.status,TelegramMessageStatus.TOMBSTONED);
  assert.equal(removedMedia.entry.value.mediaKind,TelegramMediaKind.UNSPECIFIED);
  assert.equal(removedMedia.entry.value.attachment,undefined);
  const linkedTombstone=(await fixtureRpc(dispatch,inbox.listMessages,viewer,attachmentLink)).body.entries[0]?.entry;
  assert.equal(linkedTombstone?.case,"message");
  assert.equal(linkedTombstone?.case==="message"?linkedTombstone.value.attachment:undefined,undefined);
  assert.equal(removedMedia.entry.value.bodyText,"");
  assert.deepEqual(await collectContent(viewer,"Synthetic Telegram inbound"),[],
    "deleted message text is no longer searchable");
  const revokeRead = await fixtureRpc(dispatch, rpc.revokeAccountGrant, admin, {
    grantId: readGrant.grantId,
    precondition: { expectedVersion: 1n, idempotencyKey: "telegram-revoke-read-" + randomUUID() },
  });
  assert.equal(revokeRead.status, 200);
  assert.equal(revokeRead.body.grant?.status, 2);
  receipt(revokeRead.body.receipt, revokeRead, 2n);
  assert.equal((await fixtureRpcError(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId })).status, 403);
  assert.equal((await fixtureRpcError(dispatch, inbox.listMessages, viewer, { conversationId })).status, 403);
  assert.equal((await fixtureRpcError(dispatch, inbox.listMessages, viewer, { conversationId,contentQuery })).status,403);
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,viewer,attachmentLink)).status,403);
  console.log(JSON.stringify({event:"crm.native.telegram-attachment-link-authority",result:"PASS",exact_source:true,tenant_denial:true,tombstone_no_metadata:true,revoked_reader_denied:true,physical_file:false}));
  assert.equal((await fixtureRpcError(dispatch, inbox.markConversationRead, viewer, markInput)).status, 403);
  assert.equal((await fixtureRpcError(dispatch, inbox.getConversationMutationReceipt, viewer, {
    conversationId, receiptIdempotencyKey: markKey,
  })).status, 403);
  assert.deepEqual(await collectContent(viewer,contentQuery),[],"revoked Telegram READ must hide common content");
  assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,viewer,{
    conversationId,exactEntryKey:"message:"+observedId,
  })).status,403);
  const hidden = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, viewer, { page: { pageSize: 25 } });
  assert.equal(hidden.body.accounts.some(item => item.accountId === activeAccountId), false);

  const disconnect = await fixtureRpc(dispatch, rpc.disconnectAccount, admin, {
    accountId: activeAccountId,
    precondition: { expectedVersion: 4n, idempotencyKey: "telegram-disconnect-" + randomUUID() },
  });
  assert.equal(disconnect.status, 200);
  assert.equal(disconnect.body.account?.status, 6, "local CRM access is fenced before provider logout");
  assert.equal(disconnect.body.localAccessRevoked, true);
  assert.equal(disconnect.body.providerLogoutConfirmed, false,
    "CI must not claim Telegram logout without a running provider");
  receipt(disconnect.body.receipt, disconnect, 5n);

  const finalStatus = await fixtureRpcError(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId });
  assert.equal(finalStatus.status, 403);
  // Exercise the real signed Email ingress, not a SQL-seeded observation.
  const ingressAccount="email-ingress-"+randomUUID();
  const ingressAddress=ingressAccount+"@example.test";
  await fixtureRpc(dispatch,emailRpc.createEmailAccount,admin,{
    accountId:ingressAccount,ownerIdentity:ownerEmail,address:ingressAddress,
    mode:EmailAccountMode.SHARED,ingressAdapterIdentity:"native-a@example.test",
    precondition:{idempotencyKey:randomUUID()},
  });
  const ingest={
    accountId:ingressAccount,sourceId:"source-"+randomUUID(),
    messageId:"<"+randomUUID()+"@example.test>",sender:"sender@example.test",recipients:[ingressAddress],
    subject:"Signed ingress fixture",body:"Encrypted incoming message",
    occurredAtUnixNanos:BigInt(Date.now())*1_000_000n,
    attachmentMetadataObserved:true,attachments:[{sourceReference:"part-1",mediaType:"application/pdf",sizeBytes:12n}],
    precondition:{idempotencyKey:randomUUID()},
  };
  for(const token of [owner,viewer,tenantB]){
    assert.equal((await fixtureRpcError(dispatch,emailRpc.ingestEmailObservation,token,ingest)).status,403);
  }
  assert.equal((await fixtureRpcError(dispatch,emailRpc.ingestEmailObservation,admin,{...ingest,accountId:emailId})).status,403);
  const ingested=await fixtureRpc(dispatch,emailRpc.ingestEmailObservation,admin,ingest);
  receipt(ingested.body.receipt,ingested,1n);
  const repeat=await fixtureRpc(dispatch,emailRpc.ingestEmailObservation,admin,{...ingest,precondition:{idempotencyKey:randomUUID()}});
  assert.equal(repeat.body.observationId,ingested.body.observationId);
  assert.equal(repeat.body.receipt?.originalRequestId,ingested.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.ingestEmailObservation,admin,{...ingest,body:"changed"})).status,400);
  const ingressObservation=await fixtureRpc(dispatch,emailRpc.getEmailObservation,owner,{accountId:ingressAccount,observationId:ingested.body.observationId});
  assert.equal(ingressObservation.body.body,ingest.body);
  assert.equal(ingressObservation.body.attachments[0]?.sizeBytes,12n);
  assert.equal((await fixtureRpcError(dispatch,emailRpc.getEmailObservation,admin,{accountId:ingressAccount,observationId:ingested.body.observationId})).status,403);
  const ingressReceipt=await fixtureRpc(dispatch,emailRpc.getEmailMutationReceipt,admin,{receiptIdempotencyKey:ingest.precondition.idempotencyKey});
  assert.equal(ingressReceipt.body.resourceId,ingested.body.observationId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_email_observations WHERE tenant='tenant-a' AND account_id=?",ingressAccount),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a' AND action='communications.email.observation.ingest' AND subject_id=? AND request_id=?",ingested.body.observationId,ingested.body.receipt!.requestId),[{n:1}]);
  console.log(JSON.stringify({event:"crm.wave10.email-signed-ingress",result:"PASS",provider:false,receipt:true,replay:true,encrypted_observation:true}));
  console.log(JSON.stringify({
    event: "crm.native-g3-telegram-account-rpc",
    result: "PASS",
    account_create: true,
    owner_only_qr_2fa: true,
    stable_operation_ids: true,
    runtime_unavailable_is_typed: true,
    unverified_identity_not_activated: true,
    shared_read_reply_grants: true,
    grant_revocation: true,
    tenant_isolation: true,
    disconnect_fences_local_access: true,
    provider_logout_not_falsely_confirmed: true,
  }));
}
