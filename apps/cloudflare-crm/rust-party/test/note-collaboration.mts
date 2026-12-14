import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import type {Request} from "playwright";
import {fromBinary} from "@bufbuild/protobuf";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {InteractionKind,InteractionService} from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import {collectFixturePages,fixtureRpc,fixtureRpcError,fixtureRpcPath,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={dispatch:RpcDispatch;sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  jwt:(email:string)=>string;admin:string;viewer:string;tenantB:string;otherAccountId:string;base:string;sourceSha:string};
const pre=(expectedVersion?:bigint)=>({idempotencyKey:randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});
export async function verifyNoteCollaboration({dispatch,sql,jwt,admin,viewer,tenantB,otherAccountId,base,sourceSha}:Fixture){
 const members=MemberService.method,interactions=InteractionService.method;
 const email="collaboration-"+randomUUID()+"@example.test",recipient=jwt(email);
 await fixtureRpc(dispatch,members.provisionMember,admin,{email,role:MemberRole.VIEWER,precondition:pre()});
 // The Protobuf account identifier is a string, not a UUID-template type.
 const accountId:string=randomUUID();
 const partyId=randomUUID(),title="Collaboration "+accountId;
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,displayName:title,precondition:pre()});
 await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:title,precondition:pre()});
 const noteText="W10C note "+randomUUID(),replyText="W10C reply "+randomUUID();
 const audit=()=>sql("SELECT id,action,subject_id FROM crm_audit WHERE tenant_id=? ORDER BY id","tenant-a");
 const browser=await chromium.launch({headless:true});
 try{
   const adminContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},viewport:{width:390,height:844}});
   const page=await adminContext.newPage();
   await page.goto(base+"/#accounts/"+accountId);
   const timeline=page.getByRole("region",{name:"История взаимодействий "+accountId,exact:true});
   const form=timeline.getByRole("form",{name:"Записать взаимодействие "+accountId,exact:true});
   await form.getByRole("button",{name:"Упомянуть сотрудника",exact:true}).click();
   await expect(form.getByLabel("Упомянутый сотрудник",{exact:true}).locator("option").filter({hasText:email})).toHaveCount(1);
   await form.getByLabel("Упомянутый сотрудник",{exact:true}).selectOption(email);
   await form.getByLabel("Что произошло",{exact:true}).fill(noteText);
   const created=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(interactions.createInteraction)&&response.status()===200);
   await form.getByRole("button",{name:"Добавить в историю",exact:true}).click();await created;
   const note=timeline.getByRole("listitem").filter({hasText:noteText});
   await expect(note.getByText("Упомянут: "+email,{exact:true})).toBeVisible();
   const roots=await sql("SELECT id FROM crm_activity_interactions WHERE tenant=? AND account_id=? AND json_extract(state,'$.text')=?","tenant-a",accountId,noteText);
   assert.equal(roots.length,1);const rootId=String(roots[0]?.id);assert.ok(rootId);
   await note.getByRole("link",{name:"Открыть обсуждение заметки",exact:true}).click();
   const selected=page.getByRole("region",{name:"Выбранная заметка",exact:true});
   await expect(selected.getByText(noteText,{exact:true})).toBeVisible();
   const thread=page.getByRole("region",{name:"Сообщения обсуждения",exact:true});
   const reply=thread.getByRole("form",{name:"Ответить в обсуждении",exact:true});
   await reply.getByRole("button",{name:"Упомянуть сотрудника",exact:true}).click();
   await expect(reply.getByLabel("Упомянутый сотрудник",{exact:true}).locator("option").filter({hasText:email})).toHaveCount(1);
   await reply.getByLabel("Упомянутый сотрудник",{exact:true}).selectOption(email);
   await reply.getByLabel("Что произошло",{exact:true}).fill(replyText);
   const replied=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(interactions.createInteraction)&&response.status()===200);
   await reply.getByRole("button",{name:"Добавить ответ",exact:true}).click();await replied;
   await expect(thread.getByText(replyText,{exact:true})).toBeVisible();
   const replies=await sql("SELECT id FROM crm_activity_interactions WHERE tenant=? AND account_id=? AND json_extract(state,'$.collaboration.reply_to_id')=?","tenant-a",accountId,rootId);
   assert.equal(replies.length,1);const replyId=String(replies[0]?.id);
   const read=(actor:string,interactionId:string)=>fixtureRpc(dispatch,interactions.getInteraction,actor,{interactionId});
   assert.equal((await read(recipient,replyId)).body.interaction?.collaboration?.replyToId,rootId);
   const input={interactionId:randomUUID(),accountId,dealId:"",kind:InteractionKind.NOTE,text:"W10C typed reply",
     occurredAt:{seconds:BigInt(Math.floor(Date.now()/1000)),nanos:0},collaboration:{replyToId:rootId,mentionedMember:email},precondition:pre()};
   const first=await fixtureRpc(dispatch,interactions.createInteraction,admin,input);
   assert.equal(first.body.receipt?.replayed,false);
   assert.equal((await fixtureRpc(dispatch,interactions.createInteraction,admin,input)).body.receipt?.replayed,true);
   assert.equal((await sql("SELECT count(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",input.interactionId))[0]?.n,1);
   const beforeRejected=await audit();
   const rejected=async(patch:Partial<typeof input>,status:number)=>{
     const result=await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...input,interactionId:randomUUID(),precondition:pre(),...patch});
     assert.equal(result.status,status);
   };
   await rejected({kind:InteractionKind.CALL},400);
   await rejected({accountId:otherAccountId},400);
   await rejected({collaboration:{replyToId:replyId,mentionedMember:email}},400);
   await rejected({collaboration:{replyToId:rootId,mentionedMember:"native-b@example.test"}},400);
   await rejected({collaboration:{replyToId:"missing-root",mentionedMember:email}},404);
   assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,recipient,{...input,interactionId:randomUUID(),precondition:pre()})).status,403);
   const failedId=randomUUID(),failedInput={...input,interactionId:failedId,precondition:pre()};
   await sql("CREATE TRIGGER fixture_fail_note_collaboration BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+failedId+"' BEGIN SELECT RAISE(ABORT,'FIXTURE_NOTE_COLLABORATION_ROLLBACK'); END");
   try{
     assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,failedInput)).status,503);
     assert.equal((await sql("SELECT count(*) n FROM crm_activity_interactions WHERE tenant=? AND id=?","tenant-a",failedId))[0]?.n,0);
     assert.equal((await sql("SELECT count(*) n FROM crm_activity_interaction_receipts WHERE tenant=? AND key=?","tenant-a",failedInput.precondition.idempotencyKey))[0]?.n,0);
     assert.equal((await sql("SELECT count(*) n FROM crm_activity_automation_source_events WHERE tenant=? AND source_id=?","tenant-a",failedId))[0]?.n,0);
   }finally{await sql("DROP TRIGGER fixture_fail_note_collaboration");}
   assert.deepEqual(await audit(),beforeRejected);
   const collect=(actor:string,filter:{accountId:string;threadRootId?:string;recentAcrossAccounts?:boolean;mentionedToMe?:boolean})=>collectFixturePages(async pageToken=>{
     const response=await fixtureRpc(dispatch,interactions.listInteractions,actor,{...filter,page:{pageSize:1,pageToken}});
     return {items:response.body.interactions,nextPageToken:response.body.pageInfo?.nextPageToken};
   });
   const expected=[rootId,replyId,input.interactionId].sort();
   const rootFilter={accountId,threadRootId:rootId};
   const mentionFilter={accountId:"",recentAcrossAccounts:true,mentionedToMe:true};
   assert.deepEqual((await collect(recipient,rootFilter)).map(value=>value.interactionId).sort(),expected);
   assert.deepEqual((await collect(recipient,mentionFilter)).map(value=>value.interactionId).sort(),expected);
   assert.deepEqual(await collect(viewer,mentionFilter),[]);
   assert.deepEqual(await collect(tenantB,mentionFilter),[]);
   assert.equal((await fixtureRpcError(dispatch,interactions.listInteractions,tenantB,rootFilter)).status,404);
   assert.equal((await fixtureRpcError(dispatch,interactions.getInteraction,tenantB,{interactionId:rootId})).status,404);
   const recipientContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":recipient},viewport:{width:390,height:844}});
   const recipientPage=await recipientContext.newPage();
   await recipientPage.goto(base+"/#workday");
   const notifications=recipientPage.getByRole("region",{name:"Личные уведомления",exact:true});
   const open=()=>notifications.getByRole("button",{name:"Открыть уведомления",exact:true}).click();
   await open();
   const mentions=notifications.getByRole("region",{name:"Упоминания в заметках",exact:true});
   const link=mentions.getByRole("link",{name:replyText,exact:true});
   await expect(link).toBeVisible();
   await notifications.getByLabel("Показывать упоминания",{exact:true}).uncheck();
   await expect(mentions).toHaveCount(0);
   let disabledMentionReads=0;
   const observeMention=(request:Request)=>{
     if(request.method()==="POST"&&new URL(request.url()).pathname===fixtureRpcPath(interactions.listInteractions)){
       if(fromBinary(interactions.listInteractions.input,new Uint8Array(request.postDataBuffer()??[])).mentionedToMe)disabledMentionReads++;
     }
   };
   recipientPage.on("request",observeMention);
   await recipientPage.reload();await open();
   await expect(notifications.getByLabel("Показывать упоминания",{exact:true})).not.toBeChecked();
   await expect(mentions).toHaveCount(0);
   await expect(notifications.getByRole("region",{name:"Наступившие напоминания"}).getByText("Нет уведомлений этого вида.",{exact:true})).toBeVisible();
   assert.equal(disabledMentionReads,0);recipientPage.off("request",observeMention);
   await notifications.getByLabel("Показывать упоминания",{exact:true}).check();
   await expect(link).toBeVisible();await link.click();
   const received=recipientPage.getByRole("region",{name:"Выбранная заметка",exact:true});
   const receivedThread=recipientPage.getByRole("region",{name:"Сообщения обсуждения",exact:true});
   await expect(received.getByText(replyText,{exact:true})).toBeVisible();
   await expect(receivedThread.getByText(noteText,{exact:true})).toBeVisible();
   await expect(receivedThread.getByRole("button",{name:"Добавить ответ",exact:true})).toHaveCount(0);
   await recipientPage.reload();await expect(received.getByText(replyText,{exact:true})).toBeVisible();
   assert.deepEqual(await audit(),beforeRejected,"notification, pagination and thread reads must not mutate audit");
   await fixtureRpc(dispatch,members.updateMember,admin,{email,active:false,precondition:pre(1n)});
   const revokedAudit=await audit();
   await recipientPage.getByRole("button",{name:"Обновить обсуждение",exact:true}).click();
   await expect(received).toHaveCount(0);await expect(receivedThread).toHaveCount(0);
   await recipientPage.reload();await expect(received).toHaveCount(0);
   assert.equal((await fixtureRpcError(dispatch,interactions.getInteraction,recipient,{interactionId:rootId})).status,401);
   assert.equal((await fixtureRpcError(dispatch,interactions.listInteractions,recipient,mentionFilter)).status,401);
   await rejected({},400);
   assert.deepEqual(await audit(),revokedAudit);
   assert.equal((await read(admin,rootId)).body.interaction?.text,noteText);
   console.log(JSON.stringify({event:"crm.notes.collaboration",result:"PASS",source_sha:sourceSha,
     native_browser:true,original_note:true,thread_scope:true,mentions:true,preferences_reload:true,
     replay:true,atomic_rollback:true,tenant_isolation:true,revoked_access:true,read_only:true}));
 }finally{await browser.close();}
}
