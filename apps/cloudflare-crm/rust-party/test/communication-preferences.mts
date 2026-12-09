import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {CommunicationPreferencesService,PreferenceChannel as C,PreferenceMode as M} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Options={dispatch:RpcDispatch;sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;partyId:string};
const pre=(expectedVersion?:bigint)=>({idempotencyKey:randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});
export async function verifyCommunicationPreferences({dispatch,sql,admin,viewer,tenantB,knownService,partyId}:Options){
  const rpc=CommunicationPreferencesService.method;
  const get=(actor=admin,channel:C=C.EMAIL)=>fixtureRpc(dispatch,rpc.getContactPreferences,actor,{partyId,channel});
  const input={partyId,channel:C.EMAIL,mode:M.PREFERRED,includeSupportReplies:false,
    quietHours:{timezone:"Europe/Warsaw",startMinute:1320,endMinute:480},dailyLimit:3,precondition:pre()};
  const empty=await get();
  assert.ok(empty.body.preferenceId);
  assert.equal(empty.body.settings,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,viewer,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,knownService,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.getContactPreferences,tenantB,{partyId,channel:C.EMAIL})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.getContactPreferences,knownService,{partyId,channel:C.EMAIL})).status,403);
  for(const invalid of [{...input,mode:M.UNSPECIFIED},{...input,channel:C.UNSPECIFIED},{...input,dailyLimit:0},
    {...input,quietHours:{timezone:"Bad/Timezone",startMinute:1,endMinute:2}},
    {...input,quietHours:{timezone:"UTC",startMinute:1440,endMinute:1}},
    {...input,quietHours:{timezone:"UTC",startMinute:0,endMinute:0}}]){
    assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,admin,invalid)).status,400);
  }
  const created=await fixtureRpc(dispatch,rpc.saveContactPreferences,admin,input);
  assert.equal(created.body.preferenceId,empty.body.preferenceId);
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.saveContactPreferences,admin,input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,admin,{...input,dailyLimit:5})).status,409);
  const saved=(await get(viewer)).body.settings;
  assert.equal(saved?.mode,M.PREFERRED);assert.equal(saved?.dailyLimit,3);
  assert.equal(saved?.quietHours?.timezone,"Europe/Warsaw");
  assert.equal(saved?.quietHours?.startMinute,1320);assert.equal(saved?.quietHours?.endMinute,480);
  assert.equal(saved?.includeSupportReplies,false);
  assert.equal((await get(admin,C.SMS)).body.settings,undefined);
  const receipt=await fixtureRpc(dispatch,rpc.getPreferenceReceipt,admin,{idempotencyKey:input.precondition.idempotencyKey});
  assert.equal(receipt.body.resourceId,created.body.preferenceId);
  assert.equal(receipt.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getPreferenceReceipt,viewer,{idempotencyKey:input.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getPreferenceReceipt,tenantB,{idempotencyKey:input.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPreferenceReceipt,knownService,{idempotencyKey:input.precondition.idempotencyKey})).status,403);

  const update={partyId,channel:C.EMAIL,mode:M.AVOID,includeSupportReplies:true,precondition:pre(1n)};
  await sql("CREATE TRIGGER fixture_preferences_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.preferences.save' BEGIN SELECT RAISE(ABORT,'FIXTURE_PREFERENCES_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,admin,update)).status,503);
    assert.equal((await get()).body.settings?.version,1n);
    assert.equal((await fixtureRpc(dispatch,rpc.getPreferenceReceipt,admin,{idempotencyKey:update.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_preferences_audit_rollback");}
  assert.equal((await fixtureRpc(dispatch,rpc.saveContactPreferences,admin,update)).body.receipt?.resourceVersion,2n);
  assert.equal((await get()).body.settings?.dailyLimit,undefined);
  assert.equal((await get()).body.settings?.quietHours,undefined);
  assert.equal((await get()).body.settings?.includeSupportReplies,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.saveContactPreferences,admin,{...update,precondition:pre(1n)})).status,409);
  const edits=[M.NO_PREFERENCE,M.PREFERRED].map(mode=>({...update,mode,includeSupportReplies:false,precondition:pre(2n)}));
  const race=await Promise.all(edits.map(value=>dispatchFixtureRpc(dispatch,rpc.saveContactPreferences,admin,value)));
  assert.equal(race.filter(row=>row.status===200).length,1);
  assert.ok(race.every(row=>[200,409,503].includes(row.status)));
  assert.equal((await get()).body.settings?.version,3n);
  const snapshot=()=>sql("SELECT (SELECT COUNT(*) FROM crm_contact_preference_receipts) receipts,(SELECT COUNT(*) FROM crm_audit WHERE action='communications.preferences.save') audits");
  const before=await snapshot();
  await get();await get(viewer);await fixtureRpc(dispatch,rpc.getPreferenceReceipt,admin,{idempotencyKey:update.precondition.idempotencyKey});
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-communication-preferences",result:"PASS",tenant_role:true,cas_replay:true,atomic_rollback:true,no_read_mutation:true,physical_send:false}));
}
