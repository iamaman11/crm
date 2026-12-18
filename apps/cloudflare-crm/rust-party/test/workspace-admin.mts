import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {create,fromJsonString,toJsonString} from "@bufbuild/protobuf";
import {AccountService,AccountStatus} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {AutomationMigrationProfileSchema,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {AccountCalculationOperation,AccountFieldKind,AccountFormFieldKind,AccountSectionKind,AdministrativeAuditScope,CompiledPermission,MemberService,WorkspaceMigrationProfileSchema} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {formatRpcFailure} from "../../scripts/rpc-error-response.mts";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {InteractionService} from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import {TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import type {HarnessScenario} from "./native-harness.mts";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {PrivacyCaseKind,PrivacyCaseService} from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";
import {approveOwnPrivacyPlan} from "./privacy-subject.mts";

type Fixture={dispatch:RpcDispatch;sql:(query:string,...params:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;jwt:(email:string)=>string;openRecoveryTarget:HarnessScenario["openRecoveryTarget"]};
export async function verifyWorkspaceAdmin({dispatch,sql,admin,viewer,tenantB,jwt,openRecoveryTarget}:Fixture) {
  const service=MemberService.method;
  const suffix=randomUUID();
  const defaultValues={workspaceName:"CRM",formatLocale:"ru-RU",homeSection:"accounts",navigationProfile:"standard"};
  const values={workspaceName:"Workspace "+suffix,formatLocale:"pl-PL",homeSection:"service",navigationProfile:"service",displayTimezone:"Europe/Warsaw",automationHistoryView:"pending",accountSections:[{kind:AccountSectionKind.COMMERCIAL},{kind:AccountSectionKind.WORK,collapseWhenEmpty:true},{kind:AccountSectionKind.RELATIONS},{kind:AccountSectionKind.TIMELINE}],accountFormFields:[{kind:AccountFormFieldKind.STATUS,guidance:"Check status"},{kind:AccountFormFieldKind.PRIMARY_PARTY,guidance:"Choose party"},{kind:AccountFormFieldKind.NAME,guidance:"Use full name"}],accountListViews:[{key:"active",name:"Active customers",search:"Example",status:AccountStatus.ACTIVE},{key:"inactive",name:"Inactive customers",search:"",status:AccountStatus.INACTIVE}],accountFields:[{key:"segment",label:"Segment",kind:AccountFieldKind.TEXT,required:true,textMaxLength:40,subjectDisclosable:true},{key:"score",label:"Score",kind:AccountFieldKind.INTEGER,required:false,integerMin:-5,integerMax:100},{key:"priority",label:"Priority",kind:AccountFieldKind.BOOLEAN,required:false},{key:"double_score",label:"Double score",kind:AccountFieldKind.INTEGER,required:false,integerMin:-10,integerMax:200,calculation:{operation:AccountCalculationOperation.ADD,leftKey:"score",rightKey:"score"}}]};
  const snapshots=()=>sql("SELECT version,workspace_name,format_locale,home_section,navigation_profile,display_timezone,automation_history_view,account_sections,account_list_views,account_fields,account_form_fields,idem_key,request_id FROM crm_access_workspace_versions WHERE tenant=? ORDER BY version","tenant-a");
  const audit=()=>sql("SELECT request_id FROM crm_audit WHERE tenant_id=? AND action='access.workspace.publish' ORDER BY created_at,request_id","tenant-a");
  const original=await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{});
  assert.equal(original.status,200);assert.equal(original.body.settings?.version,0n);
  assert.equal(original.body.settings?.values?.workspaceName,"CRM");
  const before=await snapshots(),beforeAudit=await audit();
  const preview=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values});
  assert.equal(preview.status,200,formatRpcFailure(preview));
  assert.match(preview.body.candidateContentDigest,/^[0-9a-f]{64}$/);
  assert.equal(preview.body.current?.contentDigest,original.body.settings?.contentDigest);
  assert.equal(preview.body.brandingChanged,true);assert.equal(preview.body.dateFormatChanged,true);assert.equal(preview.body.homeChanged,true);assert.equal(preview.body.navigationChanged,true);assert.equal(preview.body.displayTimezoneChanged,true);assert.equal(preview.body.automationHistoryViewChanged,true);
  assert.equal(preview.body.accountRecordLayoutChanged,true);
  assert.equal(preview.body.accountListViewChanged,true);
  assert.equal(preview.body.accountFieldsChanged,true);
  assert.equal(preview.body.accountFormChanged,true);
  assert.deepEqual(preview.body.candidate?.accountFormFields.map(f=>({kind:f.kind,guidance:f.guidance})),values.accountFormFields);
  assert.deepEqual(preview.body.candidate?.accountFields.map(f=>f.key),["segment","score","priority","double_score"]);
  assert.deepEqual(preview.body.candidate?.accountListViews.map(v=>({key:v.key,name:v.name,search:v.search,status:v.status})),values.accountListViews);
  assert.deepEqual(preview.body.candidate?.accountSections.map(v=>v.kind),values.accountSections.map(v=>v.kind));
  assert.equal(preview.body.candidate?.accountSections[1]?.collapseWhenEmpty,true);
  assert.deepEqual(await snapshots(),before);assert.deepEqual(await audit(),beforeAudit);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,viewer,{baseVersion:0n,values})).status,403);
  const put={values,precondition:{idempotencyKey:"workspace-v1-"+suffix}};
  const digest=preview.body.candidateContentDigest;
  const verified=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values,expectedContentDigest:digest});
  assert.equal(verified.status,200,formatRpcFailure(verified));
  assert.equal(verified.body.candidateContentDigest,digest);
  const tampered={...values,workspaceName:"Tampered "+suffix};
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:tampered,expectedContentDigest:digest})).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:tampered,expectedContentDigest:digest})).status,400);
  assert.deepEqual(await snapshots(),before);assert.deepEqual(await audit(),beforeAudit);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,viewer,put)).status,403);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{
    ...put,values:{...values,formatLocale:"invalid"},precondition:{idempotencyKey:"workspace-invalid-"+suffix}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:0n,values:{...values,navigationProfile:"untrusted"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:0n,values:{...values,homeSection:"admin-studio"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:0n,values:{...values,displayTimezone:"Invalid/Zone"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{
    ...put,values:{...values,displayTimezone:"Invalid/Zone"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:0n,values:{...values,automationHistoryView:"arbitrary"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{
    ...put,values:{...values,automationHistoryView:"arbitrary"}
  })).status,400);
  for(const sections of [
    [{kind:AccountSectionKind.WORK}],
    [values.accountSections[0]!,...values.accountSections.slice(0,3)],
    [{kind:99 as AccountSectionKind},...values.accountSections.slice(1)],
    [{kind:AccountSectionKind.COMMERCIAL,collapseWhenEmpty:true},...values.accountSections.slice(1)]
  ]){
    const invalid={...values,accountSections:sections};
    assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:invalid})).status,400);
    assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:invalid})).status,400);
  }
  for(const fields of [
    values.accountFormFields.slice(0,2),
    [values.accountFormFields[0]!,...values.accountFormFields.slice(0,2)],
    [{kind:99 as AccountFormFieldKind,guidance:""},...values.accountFormFields.slice(1)],
    [{...values.accountFormFields[0]!,guidance:"x".repeat(201)},...values.accountFormFields.slice(1)],
    [{...values.accountFormFields[0]!,guidance:" invalid"},...values.accountFormFields.slice(1)]
  ]){
    const invalid={...values,accountFormFields:fields};
    assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:invalid})).status,400);
    assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:invalid})).status,400);
  }
  const firstView=values.accountListViews[0]!;
  for(const views of [
    [{...firstView,name:""}],
    [{...firstView,search:" untrimmed"}],
    [{...firstView,status:99 as AccountStatus}],
    [{...firstView,name:"x".repeat(81)}],
    [{...firstView,search:"x".repeat(201)}],
    [{...firstView,key:"BAD"}],
    [firstView,{...firstView,name:"Other"}],
    [firstView,{...firstView,key:"other",name:"active CUSTOMERS"}],
    Array.from({length:33},(_,i)=>({...firstView,key:"view_"+i,name:"View "+i}))
  ]){
    const invalid={...values,accountListViews:views};
    assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:invalid})).status,400);
    assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:invalid})).status,400);
  }
  const reordered=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:{...values,accountListViews:[...values.accountListViews].reverse()}});
  assert.equal(reordered.status,200,formatRpcFailure(reordered));
  assert.deepEqual(reordered.body.candidate?.accountListViews.map(v=>v.key),["inactive","active"]);
  for(const fields of [
    [{key:"BAD",label:"Bad",kind:AccountFieldKind.TEXT}],
    [{key:"a",label:"Same",kind:AccountFieldKind.TEXT},{key:"a",label:"Other",kind:AccountFieldKind.BOOLEAN}],
    [{key:"a",label:"Same",kind:AccountFieldKind.TEXT},{key:"b",label:"same",kind:AccountFieldKind.BOOLEAN}],
    [{key:"a",label:"Bad",kind:99 as AccountFieldKind}],
    [{key:"a",label:"Bad",kind:AccountFieldKind.TEXT,textMaxLength:241}],
    [{key:"a",label:"Bad",kind:AccountFieldKind.INTEGER,integerMin:5,integerMax:4}],
    [{key:"a",label:"Bad",kind:AccountFieldKind.BOOLEAN,textMaxLength:2}],
    [{key:"a",label:"A",kind:AccountFieldKind.INTEGER,calculation:{operation:AccountCalculationOperation.ADD,leftKey:"a",rightKey:"a"}}],
    [{key:"a",label:"A",kind:AccountFieldKind.INTEGER,calculation:{operation:AccountCalculationOperation.ADD,leftKey:"foreign",rightKey:"foreign"}}],
    Array.from({length:33},(_,i)=>({key:"field_"+i,label:"Field "+i,kind:AccountFieldKind.TEXT}))
  ]){
    const invalid={...values,accountFields:fields};
    assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:invalid})).status,400);
    assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:invalid})).status,400);
  }
  const activityLayout=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:0n,values:{...values,accountSections:[...values.accountSections].reverse()}
  });
  assert.equal(activityLayout.body.candidate?.accountSections[0]?.kind,AccountSectionKind.TIMELINE);
  assert.equal(activityLayout.body.accountRecordLayoutChanged,true);
  for(const view of ["committed","no_action","unknown_admissions","reconcile","stopped"]){
    const checked=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values:{...values,automationHistoryView:view}});
    assert.equal(checked.status,200,formatRpcFailure(checked));
    assert.equal(checked.body.candidate?.automationHistoryView,view);
    assert.equal(checked.body.automationHistoryViewChanged,true);
  }
  assert.deepEqual(await snapshots(),before);assert.deepEqual(await audit(),beforeAudit);
  const saved=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,{...put,expectedContentDigest:digest});
  assert.equal(saved.status,200,formatRpcFailure(saved));
  assert.equal(saved.body.settings?.version,1n);
  assert.equal(saved.body.settings?.contentDigest,digest);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.contentDigest,digest);
  assert.equal(saved.body.settings?.values?.displayTimezone,"Europe/Warsaw");
  assert.equal(saved.body.settings?.values?.automationHistoryView,"pending");
  assert.deepEqual(saved.body.settings?.values?.accountSections.map(v=>v.kind),values.accountSections.map(v=>v.kind));
  const viewerView=(await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.values;
  assert.deepEqual(viewerView?.accountListViews.map(v=>({key:v.key,name:v.name,search:v.search,status:v.status})),values.accountListViews);
  assert.equal(viewerView?.accountFields.length,4);
  assert.deepEqual(viewerView?.accountFormFields.map(f=>({kind:f.kind,guidance:f.guidance})),values.accountFormFields);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.accountFormFields.length,0);
  assert.equal(viewerView?.accountFields[0]?.textMaxLength,40);
  assert.equal(viewerView?.accountFields[0]?.subjectDisclosable,true);
  assert.equal(viewerView?.accountFields[1]?.subjectDisclosable,false);
  assert.equal(viewerView?.accountFields[1]?.integerMin,-5);
  assert.equal(viewerView?.accountFields[2]?.kind,AccountFieldKind.BOOLEAN);
  assert.equal(viewerView?.accountFields[3]?.calculation?.operation,AccountCalculationOperation.ADD);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.accountFields.length,0);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.accountListViews.length,0);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.values?.accountSections[0]?.kind,AccountSectionKind.COMMERCIAL);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.accountSections.length,0);
  assert.equal(saved.body.settings?.values?.navigationProfile,"service");assert.equal(saved.body.settings?.values?.homeSection,"service");
  assert.equal((await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,put)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{...put,values:defaultValues})).status,409);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.values?.workspaceName,values.workspaceName);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.version,0n);
  assert.equal((await fixtureRpcError(dispatch,service.getWorkspaceSettings,tenantB,{version:1n})).status,404);
  const evidence=await fixtureRpc(dispatch,service.getWorkspaceSettings,admin,{receiptIdempotencyKey:put.precondition.idempotencyKey});
  assert.equal(evidence.body.confirmedMutation?.resourceVersion,1n);
  assert.equal(evidence.body.confirmedMutation?.originalRequestId,saved.body.receipt?.originalRequestId);
  const v1=await snapshots();assert.equal(v1.length,1);assert.equal(v1[0]?.display_timezone,"Europe/Warsaw");assert.equal(v1[0]?.automation_history_view,"pending");assert.equal(JSON.parse(String(v1[0]?.account_sections))[0]?.kind,"commercial");
  assert.equal((await audit()).length,beforeAudit.length+1);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:0n,values})).status,409);
  // Original Account owner persists the published schema, not Admin Studio.
  const account=AccountService.method;
  const partyId="workspace-fields-party-"+suffix;
  const partyCreated=await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.PERSON,displayName:"Workspace attributes "+suffix,precondition:{idempotencyKey:"create-"+partyId}});
  assert.equal(partyCreated.status,200,formatRpcFailure(partyCreated));
  const fieldAccountId="workspace-fields-"+suffix;
  const fieldValues={workspaceVersion:1n,values:[
    {key:"segment",value:{case:"text" as const,value:"Enterprise"}},
    {key:"score",value:{case:"integer" as const,value:0}},
    {key:"priority",value:{case:"boolean" as const,value:false}}
  ]};
  const fieldCreate={accountId:fieldAccountId,name:"Workspace fields "+suffix,primaryPartyId:partyId,fields:fieldValues,
    precondition:{idempotencyKey:"workspace-fields-create-"+suffix}};
  const fieldSnapshot=()=>sql("SELECT (SELECT state FROM crm_account_records WHERE tenant=? AND id=?) AS state,(SELECT COUNT(*) FROM crm_account_receipts WHERE tenant=? AND json_extract(state,'$.account_id')=?) AS receipts,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action LIKE 'accounts.%') AS audits","tenant-a",fieldAccountId,"tenant-a",fieldAccountId,"tenant-a",fieldAccountId);
  const absent=await fieldSnapshot();
  assert.equal((await fixtureRpcError(dispatch,account.createAccount,admin,{accountId:fieldAccountId,name:fieldCreate.name,primaryPartyId:partyId,precondition:fieldCreate.precondition})).status,400);
  assert.equal((await fixtureRpcError(dispatch,account.createAccount,viewer,fieldCreate)).status,403);
  assert.equal((await fixtureRpcError(dispatch,account.createAccount,admin,{...fieldCreate,fields:{...fieldValues,workspaceVersion:99n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,account.createAccount,admin,{...fieldCreate,fields:{...fieldValues,values:fieldValues.values.slice(1)}})).status,400);
  assert.deepEqual(await fieldSnapshot(),absent);
  const fieldCreated=await fixtureRpc(dispatch,account.createAccount,admin,fieldCreate);
  assert.equal(fieldCreated.status,200,formatRpcFailure(fieldCreated));
  assert.equal(fieldCreated.body.account?.fields?.workspaceVersion,1n);
  assert.deepEqual(fieldCreated.body.account?.fields?.values.map(v=>[v.key,v.value.case,v.value.value]),[
    ["double_score","integer",0],["priority","boolean",false],["score","integer",0],["segment","text","Enterprise"]
  ]);
  assert.equal(fieldCreated.body.receipt?.resourceVersion,1n);
  const originalFieldRead=await fixtureRpc(dispatch,account.getAccount,viewer,{accountId:fieldAccountId});
  assert.deepEqual(originalFieldRead.body.account?.fields,fieldCreated.body.account?.fields);
  const fieldList=await fixtureRpc(dispatch,account.listAccounts,viewer,{search:fieldAccountId,page:{pageSize:10}});
  assert.equal(fieldList.body.accounts.length,1);
  assert.deepEqual(fieldList.body.accounts[0]?.fields,fieldCreated.body.account?.fields);
  assert.equal((await fixtureRpcError(dispatch,account.getAccount,tenantB,{accountId:fieldAccountId})).status,404);
  const fieldBefore=await fieldSnapshot();
  const fieldUpdate={accountId:fieldAccountId,name:fieldCreate.name,status:AccountStatus.ACTIVE,
    fields:{...fieldValues,values:[...fieldValues.values.filter(v=>v.key!=="score"),{key:"score",value:{case:"integer" as const,value:100}}]},
    precondition:{idempotencyKey:"workspace-fields-update-"+suffix,expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{...fieldUpdate,fields:{...fieldValues,values:[...fieldValues.values.filter(v=>v.key!=="score"),{key:"score",value:{case:"integer" as const,value:101}}]}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{...fieldUpdate,fields:{...fieldValues,values:[...fieldValues.values.filter(v=>v.key!=="score"),{key:"score",value:{case:"boolean" as const,value:false}}]}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,viewer,fieldUpdate)).status,403);
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{...fieldUpdate,fields:{...fieldUpdate.fields,values:[...fieldUpdate.fields.values,{key:"double_score",value:{case:"integer" as const,value:1}}]}})).status,400);
  assert.deepEqual(await fieldSnapshot(),fieldBefore);
  const fieldUpdated=await fixtureRpc(dispatch,account.updateAccount,admin,fieldUpdate);
  assert.equal(fieldUpdated.status,200,formatRpcFailure(fieldUpdated));
  assert.equal(fieldUpdated.body.receipt?.resourceVersion,2n);
  assert.equal(fieldUpdated.body.account?.fields?.values.find(v=>v.key==="score")?.value.value,100);
  assert.equal(fieldUpdated.body.account?.fields?.values.find(v=>v.key==="double_score")?.value.value,200);
  const fieldAfter=await fieldSnapshot();
  assert.equal(fieldAfter[0]?.receipts,2);
  assert.equal(fieldAfter[0]?.audits,2);
  assert.equal((await fixtureRpc(dispatch,account.updateAccount,admin,fieldUpdate)).body.receipt?.replayed,true);
  assert.deepEqual(await fieldSnapshot(),fieldAfter);
  // Same actual published schema, independent signed subject. Exercise original
  // Privacy plan and erasure, not a fixture UPDATE pretending to erase data.
  const privacyParty="workspace-fields-private-party-"+suffix;
  const privateContact="workspace-fields-private-contact-"+suffix;
  const privateAccount="workspace-fields-private-account-"+suffix;
  const secret="Private field "+suffix.slice(0,20);
  assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId:privacyParty,kind:PartyKind.PERSON,displayName:"Attribute subject",precondition:{idempotencyKey:"create-"+privacyParty}
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
    contactPointId:privateContact,partyId:privacyParty,kind:1,value:"native-a@example.test",preferred:false,
    precondition:{idempotencyKey:"create-"+privateContact}
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{
    contactPointId:privateContact,precondition:{expectedVersion:1n,idempotencyKey:"verify-"+privateContact}
  })).status,200);
  const privateInput={...fieldCreate,accountId:privateAccount,primaryPartyId:privacyParty,
    name:"Private attribute account",fields:{...fieldValues,values:fieldValues.values.map(v=>v.key==="segment"?{key:"segment",value:{case:"text" as const,value:secret}}:v)},
    precondition:{idempotencyKey:"create-"+privateAccount}};
  const privateCreated=await fixtureRpc(dispatch,account.createAccount,admin,privateInput);
  assert.equal(privateCreated.status,200,formatRpcFailure(privateCreated));
  const privateUpdate={accountId:privateAccount,name:privateInput.name,status:AccountStatus.ACTIVE,
    fields:{...privateInput.fields,values:privateInput.fields.values.map(v=>v.key==="score"?{key:"score",value:{case:"integer" as const,value:25}}:v)},
    precondition:{expectedVersion:1n,idempotencyKey:"update-"+privateAccount}};
  const privateUpdated=await fixtureRpc(dispatch,account.updateAccount,admin,privateUpdate);
  assert.equal(privateUpdated.status,200,formatRpcFailure(privateUpdated));
  const privateSnapshot=()=>sql("SELECT state,version FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",privateAccount);
  const privateReceipts=()=>sql("SELECT key,state,original_request_id FROM crm_account_receipts WHERE tenant=? AND json_extract(state,'$.account_id')=? ORDER BY key","tenant-a",privateAccount);
  // The original public Account create command has one primary Party.
  // Seed the shared topology only in this test fixture; all subsequent
  // Privacy decisions, receipts and denied writes use the signed owner RPC.
  const sharedAccount="workspace-fields-shared-"+suffix;
  const sharedInput={...fieldCreate,accountId:sharedAccount,name:"Shared attribute account",
    precondition:{idempotencyKey:"create-"+sharedAccount}};
  const sharedCreated=await fixtureRpc(dispatch,account.createAccount,admin,sharedInput);
  assert.equal(sharedCreated.status,200,formatRpcFailure(sharedCreated));
  await sql("UPDATE crm_account_records SET state=json_set(json_insert(state,'$.party_associations[#]',json_object('party_id',?,'role','member')),'$.version',version+1),version=version+1,idem_key=?,idem_digest=?,request_id=? WHERE tenant=? AND id=? AND version=1",
    privacyParty,"shared-topology-"+suffix,"fixture-shared-"+suffix,"fixture-shared-"+suffix,"tenant-a",sharedAccount);
  const sharedSnapshot=()=>sql("SELECT state,version FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",sharedAccount);
  const beforeShared=await sharedSnapshot();
  assert.equal(beforeShared[0]?.version,2);
  assert.equal((await fixtureRpc(dispatch,account.getAccount,viewer,{accountId:sharedAccount})).body.account?.parties.length,2);
  const beforePrivacy=await privateSnapshot(),beforePrivacyReceipts=await privateReceipts();
  assert.equal(beforePrivacyReceipts.length,2);
  assert.ok(beforePrivacyReceipts.every(r=>String(r.state).includes(secret)));
  const privacy=PrivacyCaseService.method;
  const accessCase=await approveOwnPrivacyPlan(dispatch,admin,PrivacyCaseKind.ACCESS,privacyParty,privateContact);
  const selection={caseId:accessCase.caseId,disclosureBundle:{expectedCaseVersion:7n,planDigest:accessCase.planDigest}};
  const approvedBundle=await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,selection);
  assert.equal(approvedBundle.status,200,formatRpcFailure(approvedBundle));
  const privateDisclosure=approvedBundle.body.disclosureBundle?.accountAssociations.find(a=>a.accountId===privateAccount);
  const sharedDisclosure=approvedBundle.body.disclosureBundle?.accountAssociations.find(a=>a.accountId===sharedAccount);
  assert.equal(privateDisclosure?.subjectFields?.workspaceVersion,1n);
  assert.deepEqual(privateDisclosure?.subjectFields?.values.map(v=>[v.key,v.value.case,v.value.value]),[["segment","text",secret]]);
  assert.ok(sharedDisclosure);
  assert.equal(sharedDisclosure.subjectFields,undefined);
  assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,selection)).status,403);
  const privacyExport=await fixtureRpc(dispatch,privacy.savePrivacyExport,admin,{
    caseId:accessCase.caseId,planDigest:accessCase.planDigest,precondition:{expectedVersion:7n,idempotencyKey:"export-"+accessCase.caseId}
  });
  assert.equal(privacyExport.status,200,formatRpcFailure(privacyExport));
  assert.equal((await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,{
    caseId:accessCase.caseId,planDigest:accessCase.planDigest,acceptPartial:true,
    precondition:{expectedVersion:7n,idempotencyKey:"finish-"+accessCase.caseId}
  })).status,200);
  const erase=await approveOwnPrivacyPlan(dispatch,admin,PrivacyCaseKind.ERASURE,privacyParty,privateContact);
  const eraseReview=await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:erase.caseId});
  assert.ok(eraseReview.body.exportErasureTargets.some(item=>item.fileId===privacyExport.body.fileId));
  for(const item of eraseReview.body.exportErasureTargets){
    assert.equal((await fixtureRpc(dispatch,privacy.eraseApprovedPrivacyExport,admin,{
      caseId:erase.caseId,fileId:item.fileId,planDigest:erase.planDigest,
      precondition:{expectedVersion:7n,idempotencyKey:"erase-file-"+item.fileId}
    })).status,200);
  }
  console.log(JSON.stringify({event:"crm.wave10.account-fields-disclosure",result:"PASS",approved_scope:true,exact_original_schema:true,classified_only:true,shared_excluded:true,viewer_denied:true,original_export_erased:true}));
  const finish={caseId:erase.caseId,planDigest:erase.planDigest,acceptPartial:true,
    precondition:{expectedVersion:7n,idempotencyKey:"finish-"+erase.caseId}};
  await sql("CREATE TRIGGER fixture_fail_account_field_erasure BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+erase.caseId+"' AND NEW.action='customer_privacy.case.finish' BEGIN SELECT RAISE(ABORT,'fixture atomic account field erasure'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).body.code,"unavailable");
    assert.deepEqual(await privateSnapshot(),beforePrivacy);
    assert.deepEqual(await privateReceipts(),beforePrivacyReceipts);
  }finally{await sql("DROP TRIGGER fixture_fail_account_field_erasure");}
  const erased=await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish);
  assert.equal(erased.status,200,formatRpcFailure(erased));
  assert.ok(erased.body.completion);
  assert.equal(erased.body.completion.partyMinimized,true);
  assert.ok(!erased.body.completion.unresolved.some(item=>item.resourceId===privateAccount));
  assert.deepEqual(await sharedSnapshot(),beforeShared);
  const sharedRead=await fixtureRpc(dispatch,account.getAccount,viewer,{accountId:sharedAccount});
  assert.equal(sharedRead.body.fieldEditingRestricted,true);
  assert.deepEqual(sharedRead.body.account?.fields,sharedCreated.body.account?.fields);
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{
    accountId:sharedAccount,name:sharedInput.name,status:AccountStatus.ACTIVE,
    fields:fieldUpdate.fields,precondition:{expectedVersion:2n,idempotencyKey:"shared-denied-"+suffix}
  })).status,409);
  assert.deepEqual(await sharedSnapshot(),beforeShared);
  const privateRead=await fixtureRpc(dispatch,account.getAccount,viewer,{
    accountId:privateAccount,receiptIdempotencyKey:privateInput.precondition.idempotencyKey});
  assert.equal(privateRead.body.account?.version,3n);
  assert.equal(privateRead.body.account?.fields,undefined);
  assert.equal(privateRead.body.fieldEditingRestricted,true);
  assert.equal(privateRead.body.confirmedMutation?.resourceVersion,1n);
  assert.equal((await privateReceipts()).length,3);
  assert.ok((await privateReceipts()).every(r=>!String(r.state).includes(secret)&&!Object.hasOwn(JSON.parse(String(r.state)),"fields")));
  for(const [oldKey,original] of [[privateInput.precondition.idempotencyKey,privateCreated],[privateUpdate.precondition.idempotencyKey,privateUpdated]] as const){
    const row=(await privateReceipts()).find(r=>r.key===oldKey);
    assert.equal(row?.original_request_id,original.body.receipt?.requestId);
  }
  const oldCreate=await fixtureRpc(dispatch,account.createAccount,admin,privateInput);
  const oldUpdate=await fixtureRpc(dispatch,account.updateAccount,admin,privateUpdate);
  assert.equal(oldCreate.body.receipt?.replayed,true);
  assert.equal(oldUpdate.body.receipt?.replayed,true);
  assert.equal(oldCreate.body.account?.version,1n);
  assert.equal(oldUpdate.body.account?.version,2n);
  assert.equal(oldCreate.body.account?.fields,undefined);
  assert.equal(oldUpdate.body.account?.fields,undefined);
  const minimized=await privateSnapshot(),minimizedReceipts=await privateReceipts();
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{
    ...privateUpdate,name:privateRead.body.account?.name??"",precondition:{expectedVersion:3n,idempotencyKey:"resurrect-"+privateAccount}
  })).status,409);
  assert.deepEqual(await privateSnapshot(),minimized);
  assert.deepEqual(await privateReceipts(),minimizedReceipts);
  console.log(JSON.stringify({event:"crm.wave10.account-fields-privacy",result:"PASS",signed_approved_erasure:true,atomic_rollback:true,current_fields_removed:true,historical_receipts_removed:true,original_provenance:true,replay_redacted:true,field_replacement_denied:true,shared_fixture_preserved:true,shared_field_replacement_denied:true}));
  // Fault before audit must roll back both publication and original receipt.
  const failed={values:defaultValues,precondition:{idempotencyKey:"workspace-fault-"+suffix,expectedVersion:1n}};
  await sql("CREATE TRIGGER fixture_fail_workspace_audit BEFORE INSERT ON crm_audit WHEN NEW.action='access.workspace.publish' BEGIN SELECT RAISE(ABORT,'fixture workspace audit unavailable'); END");
  try{
    assert.ok((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,failed)).status>=400);
    assert.deepEqual(await snapshots(),v1);
    assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,admin,{
      receiptIdempotencyKey:failed.precondition.idempotencyKey
    })).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_fail_workspace_audit");}
  const restore={values:defaultValues,precondition:{idempotencyKey:"workspace-restore-"+suffix,expectedVersion:1n}};
  const restored=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,restore);
  assert.equal(restored.status,200,formatRpcFailure(restored));assert.equal(restored.body.settings?.version,2n);
  assert.deepEqual((await snapshots()).slice(0,1),v1);
  assert.equal(restored.body.settings?.values?.navigationProfile,"standard");
  assert.equal(restored.body.settings?.values?.displayTimezone,"");
  assert.equal(restored.body.settings?.values?.automationHistoryView,"");
  assert.equal(restored.body.settings?.values?.accountSections.length,0);
  assert.equal(restored.body.settings?.contentDigest,original.body.settings?.contentDigest);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.contentDigest,digest);
  assert.equal(restored.body.settings?.values?.accountListViews.length,0);
  assert.equal(restored.body.settings?.values?.accountFields.length,0);
  assert.deepEqual((await fixtureRpc(dispatch,account.getAccount,viewer,{accountId:fieldAccountId})).body.account?.fields,fieldUpdated.body.account?.fields);
  assert.equal((await fixtureRpcError(dispatch,account.updateAccount,admin,{...fieldUpdate,precondition:{idempotencyKey:"workspace-fields-stale-"+suffix,expectedVersion:2n}})).status,409);
  assert.deepEqual(await fieldSnapshot(),fieldAfter);
  const retiredEdit=await fixtureRpc(dispatch,account.updateAccount,admin,{
    accountId:fieldAccountId,name:fieldCreate.name,status:AccountStatus.INACTIVE,
    precondition:{expectedVersion:2n,idempotencyKey:"workspace-fields-retired-edit-"+suffix}
  });
  assert.equal(retiredEdit.status,200,formatRpcFailure(retiredEdit));
  assert.equal(retiredEdit.body.account?.version,3n);
  assert.deepEqual(retiredEdit.body.account?.fields,fieldUpdated.body.account?.fields);
  console.log(JSON.stringify({event:"crm.wave10.account-fields",result:"PASS",original_owner:true,exact_schema:true,typed_values:true,field_only_version:true,receipt_replay:true,stale_schema_denied:true,historical_read:true,retired_schema_edit_preserves_fields:true,tenant_role:true,calculation_recomputed:true,calculation_spoof_denied:true}));
  assert.equal(restored.body.settings?.values?.accountFormFields.length,0);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.accountFormFields[0]?.kind,AccountFormFieldKind.STATUS);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.accountFields.length,4);
  assert.deepEqual((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.accountListViews.map(v=>v.key),["active","inactive"]);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.accountSections[0]?.kind,AccountSectionKind.COMMERCIAL);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.automationHistoryView,"pending");
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.automationHistoryView,"");
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.displayTimezone,"Europe/Warsaw");
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.displayTimezone,"");
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,admin,{
    ...restore,precondition:{idempotencyKey:"workspace-stale-"+suffix,expectedVersion:1n}
  })).status,409);
  assert.equal((await snapshots()).length,2);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:1n})).body.settings?.values?.workspaceName,values.workspaceName);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.values?.workspaceName,"CRM");
  assert.equal((await audit()).length,beforeAudit.length+2);
  const beforeList=await snapshots(),beforeListAudit=await audit();
  const firstPage=await fixtureRpc(dispatch,service.listWorkspaceSettings,viewer,{pageSize:1});
  assert.equal(firstPage.status,200,formatRpcFailure(firstPage));
  assert.deepEqual(firstPage.body.settings.map(item=>item.version),[2n]);
  assert.equal(firstPage.body.nextBeforeVersion,2n);
  const third=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,{
    values:{...values,automationHistoryView:"reconcile"},precondition:{idempotencyKey:"workspace-v3-"+suffix,expectedVersion:2n}
  });
  assert.equal(third.status,200,formatRpcFailure(third));
  assert.equal(third.body.settings?.values?.automationHistoryView,"reconcile");
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{})).body.settings?.values?.automationHistoryView,"reconcile");
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,tenantB,{})).body.settings?.values?.automationHistoryView,"");
  const afterThird=await snapshots(),afterThirdAudit=await audit();
  assert.deepEqual(afterThird.slice(0,2),beforeList);
  assert.equal(afterThirdAudit.length,beforeListAudit.length+1);
  const secondPage=await fixtureRpc(dispatch,service.listWorkspaceSettings,viewer,{
    pageSize:1,beforeVersion:firstPage.body.nextBeforeVersion
  });
  assert.equal(secondPage.status,200,formatRpcFailure(secondPage));
  assert.deepEqual(secondPage.body.settings.map(item=>item.version),[1n]);
  assert.equal(secondPage.body.nextBeforeVersion,undefined);
  assert.deepEqual((await fixtureRpc(dispatch,service.listWorkspaceSettings,viewer,{})).body.settings.map(item=>item.version),[3n,2n,1n]);
  assert.deepEqual((await fixtureRpc(dispatch,service.listWorkspaceSettings,tenantB,{})).body.settings,[]);
  assert.equal((await fixtureRpcError(dispatch,service.listWorkspaceSettings,viewer,{pageSize:101})).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.listWorkspaceSettings,viewer,{beforeVersion:0n})).status,400);
  assert.deepEqual(await snapshots(),afterThird);assert.deepEqual(await audit(),afterThirdAudit);
  // Restore defaults for independent later scenarios.
  const final=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,{
    values:defaultValues,precondition:{idempotencyKey:"workspace-v4-"+suffix,expectedVersion:3n}
  });
  assert.equal(final.status,200,formatRpcFailure(final));
  const beforeAuditRead=await audit();
  const compiled=await fixtureRpc(dispatch,service.listCompiledOperations,admin,{
    service:"crm.access.v2.MemberService",page:{pageSize:100}
  });
  assert.equal(compiled.status,200,formatRpcFailure(compiled));
  assert.equal(compiled.body.operations.find(row=>row.method==="GetWorkspaceSettings")?.permission,CompiledPermission.READ);
  assert.equal(compiled.body.operations.find(row=>row.method==="PublishWorkspaceSettings")?.permission,CompiledPermission.WRITE);
  assert.equal(compiled.body.operations.find(row=>row.method==="ListCompiledOperations")?.permission,CompiledPermission.ADMIN_READ);
  assert.ok(compiled.body.services.includes("crm.activities.v2.TaskService"));
  const filter={service:"crm.activities.v2.TaskService",permission:CompiledPermission.SELF_WRITE,page:{pageSize:1}};
  const firstOp=await fixtureRpc(dispatch,service.listCompiledOperations,admin,filter);
  assert.equal(firstOp.status,200,formatRpcFailure(firstOp));assert.equal(firstOp.body.operations.length,1);
  assert.ok(firstOp.body.pageInfo?.nextPageToken);
  const secondOp=await fixtureRpc(dispatch,service.listCompiledOperations,admin,{
    ...filter,page:{pageSize:1,pageToken:firstOp.body.pageInfo?.nextPageToken}
  });
  assert.equal(secondOp.status,200,formatRpcFailure(secondOp));
  assert.notEqual(secondOp.body.operations[0]?.method,firstOp.body.operations[0]?.method);
  assert.equal(secondOp.body.operations[0]?.permission,CompiledPermission.SELF_WRITE);
  assert.equal((await fixtureRpcError(dispatch,service.listCompiledOperations,viewer,{})).status,403);
  assert.equal((await fixtureRpcError(dispatch,service.listCompiledOperations,admin,{service:"unknown"})).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.listCompiledOperations,admin,{service:"crm.access.v2.MemberService",page:{pageToken:firstOp.body.pageInfo?.nextPageToken}})).status,400);
  assert.deepEqual(await audit(),beforeAuditRead);
  const publicationId=final.body.settings?.publicationRequestId;
  assert.ok(publicationId);
  const byRequest=await fixtureRpc(dispatch,service.listAdministrativeAudit,admin,{
    scope:AdministrativeAuditScope.ACCESS,operationId:publicationId
  });
  assert.equal(byRequest.status,200,formatRpcFailure(byRequest));
  assert.equal(byRequest.body.events.length,1);
  assert.equal(byRequest.body.events[0]?.requestId,publicationId);
  const auditId=byRequest.body.events[0]?.auditId;
  assert.ok(auditId);
  // A real committed publication must survive ordinary D1 tampering. This
  // is local schema protection, not an external immutable storage claim.
  const committedAudit=await sql("SELECT rowid,* FROM crm_audit WHERE tenant_id=? AND id=?","tenant-a",auditId);
  assert.equal(committedAudit.length,1);
  await assert.rejects(sql("UPDATE crm_audit SET actor='forged' WHERE tenant_id=? AND id=?","tenant-a",auditId),/CRM_AUDIT_APPEND_ONLY/);
  await assert.rejects(sql("DELETE FROM crm_audit WHERE tenant_id=? AND id=?","tenant-a",auditId),/CRM_AUDIT_APPEND_ONLY/);
  await assert.rejects(sql("INSERT OR REPLACE INTO crm_audit(id,tenant_id,action,subject_id,created_at) VALUES(?,?,'forged','subject','now')",auditId,"tenant-a"),/CRM_AUDIT_APPEND_ONLY/);
  assert.deepEqual(await sql("SELECT rowid,* FROM crm_audit WHERE tenant_id=? AND id=?","tenant-a",auditId),committedAudit);
  assert.deepEqual((await fixtureRpc(dispatch,service.listAdministrativeAudit,admin,{operationId:auditId})).body.events,byRequest.body.events);
  console.log(JSON.stringify({event:"crm.wave11.audit-append-only",result:"PASS",original_publication:true,
    update_denied:true,delete_denied:true,replace_denied:true,original_readback:true,external_worm:false}));
  assert.deepEqual((await fixtureRpc(dispatch,service.listAdministrativeAudit,admin,{
    scope:AdministrativeAuditScope.AUTOMATION,operationId:publicationId
  })).body.events,[]);
  const foreignSearch=await fixtureRpcRace(dispatch,service.listAdministrativeAudit,tenantB,{operationId:auditId});
  assert.ok(foreignSearch.status===200||foreignSearch.status===403);
  if(foreignSearch.status===200)assert.deepEqual(foreignSearch.body?.events,[]);
  assert.equal((await fixtureRpcError(dispatch,service.listAdministrativeAudit,admin,{operationId:"x".repeat(201)})).status,400);
  const firstAudit=await fixtureRpc(dispatch,service.listAdministrativeAudit,admin,{
    scope:AdministrativeAuditScope.ACCESS,page:{pageSize:1}
  });
  assert.equal(firstAudit.status,200,formatRpcFailure(firstAudit));
  assert.equal(firstAudit.body.events.length,1);
  const cursor=firstAudit.body.pageInfo?.nextPageToken;
  assert.ok(cursor);
  const secondAudit=await fixtureRpc(dispatch,service.listAdministrativeAudit,admin,{
    scope:AdministrativeAuditScope.ACCESS,page:{pageSize:1,pageToken:cursor}
  });
  assert.equal(secondAudit.status,200,formatRpcFailure(secondAudit));
  assert.notEqual(secondAudit.body.events[0]?.auditId,firstAudit.body.events[0]?.auditId);
  assert.ok(secondAudit.body.events.every(row=>row.action.startsWith("access.")));
  assert.equal((await fixtureRpcError(dispatch,service.listAdministrativeAudit,viewer,{})).status,403);
  const foreign=await fixtureRpcError(dispatch,service.listAdministrativeAudit,tenantB,{
    scope:AdministrativeAuditScope.ACCESS,page:{pageSize:1,pageToken:cursor}
  });
  assert.ok(foreign.status===400||foreign.status===403);
  assert.equal((await fixtureRpcError(dispatch,service.listAdministrativeAudit,admin,{page:{pageSize:101}})).status,400);
  assert.deepEqual(await audit(),beforeAuditRead);
  // Actual typed values are persisted in the original rule owner; configuration
  // changes do not rewrite published rules or prevent disabling them.
  const schema={...defaultValues,processTextField:"Process code",processNumberField:"Estimated minutes",processNumberMin:0,processNumberMax:120,processTextMaxLength:6};
  const schemaPreview=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:4n,values:schema});
  assert.equal(schemaPreview.status,200,formatRpcFailure(schemaPreview));
  assert.equal(schemaPreview.body.processFieldsChanged,true);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:4n,values:{...schema,processNumberField:"Process code"}
  })).status,400);
  for(const values of [{...schema,processNumberMin:121},{...schema,processNumberMax:1000001},{...schema,processNumberField:""},{...schema,processTextMaxLength:0},{...schema,processTextMaxLength:241},{...schema,processTextField:""}]){
    assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:4n,values})).status,400);
  }
  const schemaSaved=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,{
    values:schema,precondition:{idempotencyKey:"workspace-process-schema-"+suffix,expectedVersion:4n}
  });
  assert.equal(schemaSaved.status,200,formatRpcFailure(schemaSaved));
  assert.equal(schemaSaved.body.settings?.version,5n);
  assert.equal(schemaSaved.body.settings?.values?.processNumberMin,0);
  assert.equal(schemaSaved.body.settings?.values?.processNumberMax,120);
  assert.equal(schemaSaved.body.settings?.values?.processTextMaxLength,6);
  const auto=AutomationService.method,ruleId="w10-metadata-"+suffix;
  const candidate={ruleId,trigger:AutomationTrigger.INTERACTION_CREATED,enabled:true,
    taskSubject:"Process metadata fixture",assigneeEmail:"native-a@example.test"};
  const metadata={workspaceVersion:5n,textLabel:schema.processTextField,textValue:"OPS-42",
    numberLabel:schema.processNumberField,numberValue:0n};
  const rows=()=>sql("SELECT version,state FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? ORDER BY version","tenant-a",ruleId);
  const metadataBefore=await rows();
  for(const processMetadata of [undefined,{...metadata,textValue:""},{...metadata,textValue:"1234567"},{...metadata,numberValue:-1n},
    {...metadata,numberValue:1000001n},{...metadata,numberValue:121n},{...metadata,workspaceVersion:4n},{...metadata,textLabel:"Unknown"}]){
    const invalid={...candidate,...(processMetadata?{processMetadata}:{})};
    assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,admin,{baseVersion:0n,candidate:invalid})).status,400);
    assert.equal((await fixtureRpcError(dispatch,auto.putAutomationRule,admin,{
      ...invalid,precondition:{idempotencyKey:"invalid-metadata-"+suffix}
    })).status,400);
  }
  assert.deepEqual(await rows(),metadataBefore);
  const valid={...candidate,processMetadata:metadata};
  const checked=await fixtureRpc(dispatch,auto.previewAutomationDraft,admin,{baseVersion:0n,candidate:valid});
  assert.equal(checked.status,200,formatRpcFailure(checked));
  assert.equal(checked.body.candidate?.processMetadata?.numberValue,0n);
  const upper=await fixtureRpc(dispatch,auto.previewAutomationDraft,admin,{baseVersion:0n,candidate:{...valid,processMetadata:{...metadata,numberValue:120n}}});
  assert.equal(upper.status,200,formatRpcFailure(upper));
  assert.deepEqual(await rows(),metadataBefore);
  const request={...valid,precondition:{idempotencyKey:"process-metadata-rule-"+suffix}};
  assert.equal((await fixtureRpcError(dispatch,auto.putAutomationRule,viewer,request)).status,403);
  const savedRule=await fixtureRpc(dispatch,auto.putAutomationRule,admin,request);
  assert.equal(savedRule.status,200,formatRpcFailure(savedRule));
  assert.equal(savedRule.body.rule?.processMetadata?.textValue,"OPS-42");
  assert.equal(savedRule.body.rule?.processMetadata?.numberValue,0n);
  assert.equal((await fixtureRpc(dispatch,auto.putAutomationRule,admin,request)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,auto.getAutomationRule,tenantB,{ruleId})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,auto.getAutomationRule,viewer,{ruleId})).body.rule,savedRule.body.rule);
  const physical=await rows();assert.equal(physical.length,1);
  assert.equal(JSON.parse(JSON.parse(String(physical[0]?.state)).process_metadata_json).number_value,0);
  const compatible=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:5n,values:schema});
  assert.equal(compatible.status,200,formatRpcFailure(compatible));
  assert.ok(!compatible.body.incompatibleActiveRules.some(rule=>rule.ruleId===ruleId));
  const impact=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:5n,values:{...schema,processNumberMin:1}
  });
  assert.equal(impact.status,200,formatRpcFailure(impact));
  assert.ok(impact.body.incompatibleActiveRuleCount>=1n);
  assert.deepEqual(impact.body.incompatibleActiveRules.find(rule=>rule.ruleId===ruleId),{
    $typeName:"crm.access.v2.WorkspaceProcessRuleImpact",ruleId,ruleVersion:1n,
    textLabelMismatch:false,numberLabelMismatch:false,numberRangeMismatch:true,textLengthMismatch:false
  });
  // Inspect all impacted definitions, not only the first bounded page.
  // A second actual rule uses the same valid schema and an independent key.
  const secondRuleId="w10-metadata-page-"+suffix;
  const secondRule={...valid,ruleId:secondRuleId};
  await fixtureRpc(dispatch,auto.putAutomationRule,admin,{
    ...secondRule,precondition:{idempotencyKey:"metadata-page-create-"+suffix}
  });
  const pageInput={baseVersion:5n,values:{...schema,processNumberMin:1},impactPageSize:1};
  const pageBefore=await snapshots(),pageAuditBefore=await audit();
  const activeBefore=await sql("SELECT id,version,process_metadata_json FROM crm_activity_automation_rules WHERE tenant=? ORDER BY id","tenant-a");
  const expectedImpact=await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND enabled=1 AND (COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.text_label'),'')<>? OR COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.number_label'),'')<>? OR COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.number_value') NOT BETWEEN 1 AND 120,0)) ORDER BY id","tenant-a",schema.processTextField,schema.processNumberField);
  const seen:string[]=[];
  let afterRuleId="";
  for(let index=0;index<=expectedImpact.length;index++){
    const page=(await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{...pageInput,impactAfterRuleId:afterRuleId})).body;
    assert.equal(page.incompatibleActiveRuleCount,BigInt(expectedImpact.length));
    assert.ok(page.incompatibleActiveRules.length<=1);
    seen.push(...page.incompatibleActiveRules.map(rule=>rule.ruleId));
    if(!page.nextImpactAfterRuleId)break;
    assert.equal(page.nextImpactAfterRuleId,page.incompatibleActiveRules[0]?.ruleId);
    assert.ok(page.nextImpactAfterRuleId!==afterRuleId);
    afterRuleId=page.nextImpactAfterRuleId;
  }
  assert.deepEqual(seen,expectedImpact.map(row=>String(row.id)));
  assert.ok(seen.includes(ruleId)&&seen.includes(secondRuleId));
  const emptyPage=(await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{...pageInput,impactAfterRuleId:seen[seen.length-1]!})).body;
  assert.equal(emptyPage.incompatibleActiveRuleCount,BigInt(seen.length));
  assert.deepEqual(emptyPage.incompatibleActiveRules,[]);
  assert.equal(emptyPage.nextImpactAfterRuleId,"");
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,admin,{...pageInput,impactPageSize:26})).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.previewWorkspaceSettings,viewer,pageInput)).status,403);
  assert.deepEqual(await snapshots(),pageBefore);assert.deepEqual(await audit(),pageAuditBefore);
  assert.deepEqual(await sql("SELECT id,version,process_metadata_json FROM crm_activity_automation_rules WHERE tenant=? ORDER BY id","tenant-a"),activeBefore);
  await fixtureRpc(dispatch,auto.putAutomationRule,admin,{
    ...secondRule,enabled:false,precondition:{idempotencyKey:"metadata-page-disable-"+suffix,expectedVersion:1n}
  });
  console.log(JSON.stringify({event:"crm.native-w10-workspace-impact-pages",result:"PASS",complete_coverage:true,exact_total_on_empty_page:true,no_writes:true,viewer_denial:true}));
  const textImpact=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:5n,values:{...schema,processTextMaxLength:5}
  });
  assert.equal(textImpact.status,200,formatRpcFailure(textImpact));
  assert.equal(textImpact.body.incompatibleActiveRules.find(rule=>rule.ruleId===ruleId)?.textLengthMismatch,true);
  const unicodeBoundary=await fixtureRpc(dispatch,auto.previewAutomationDraft,admin,{
    baseVersion:1n,candidate:{...valid,processMetadata:{...metadata,textValue:"ą😀ż😀ą😀"}}
  });
  assert.equal(unicodeBoundary.status,200,formatRpcFailure(unicodeBoundary));
  const renamed=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{
    baseVersion:5n,values:{...schema,processTextField:"New code",processNumberField:"New estimate"}
  });
  assert.equal(renamed.status,200,formatRpcFailure(renamed));
  const renamedRule=renamed.body.incompatibleActiveRules.find(rule=>rule.ruleId===ruleId);
  assert.ok(renamedRule?.textLabelMismatch&&renamedRule.numberLabelMismatch);
  assert.equal(renamedRule.numberRangeMismatch,false);
  assert.deepEqual(await rows(),physical);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,admin,{})).body.settings?.version,5n);
  const schemaRestore=await fixtureRpc(dispatch,service.publishWorkspaceSettings,admin,{
    values:{...schema,processNumberMin:1,processTextMaxLength:5},precondition:{idempotencyKey:"workspace-process-restore-"+suffix,expectedVersion:5n}
  });
  assert.equal(schemaRestore.status,200,formatRpcFailure(schemaRestore));
  assert.equal(schemaRestore.body.settings?.version,6n);
  assert.equal(schemaRestore.body.settings?.values?.processNumberMin,1);
  assert.equal(schemaRestore.body.settings?.values?.processTextMaxLength,5);
  assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,admin,{
    baseVersion:1n,candidate:{...valid,processMetadata:{...metadata,numberValue:1n}}
  })).status,400);
  const validCurrent=await fixtureRpc(dispatch,auto.previewAutomationDraft,admin,{
    baseVersion:1n,candidate:{...valid,processMetadata:{...metadata,workspaceVersion:6n,textValue:"OPS42",numberValue:1n}}
  });
  assert.equal(validCurrent.status,200,formatRpcFailure(validCurrent));
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:5n})).body.settings?.values?.processNumberMin,0);
  assert.deepEqual(await rows(),physical);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,viewer,{version:5n})).body.settings?.values?.processTextField,schema.processTextField);
  assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,admin,{baseVersion:1n,candidate:valid})).status,400);
  assert.equal((await fixtureRpcError(dispatch,auto.putAutomationRule,admin,{
    ...valid,precondition:{idempotencyKey:"stale-schema-"+suffix,expectedVersion:1n}
  })).status,400);
  const disabled=await fixtureRpc(dispatch,auto.putAutomationRule,admin,{
    ...valid,enabled:false,precondition:{idempotencyKey:"disable-metadata-"+suffix,expectedVersion:1n}
  });
  assert.equal(disabled.status,200,formatRpcFailure(disabled));
  assert.equal(disabled.body.rule?.processMetadata?.textValue,"OPS-42");
  assert.deepEqual((await rows()).slice(0,1),physical);
  assert.deepEqual((await fixtureRpc(dispatch,auto.getAutomationRule,viewer,{ruleId,version:1n})).body.rule,savedRule.body.rule);
  const disabledImpact=await fixtureRpc(dispatch,service.previewWorkspaceSettings,admin,{baseVersion:6n,values:{...schema,processNumberMin:1}});
  assert.equal(disabledImpact.status,200,formatRpcFailure(disabledImpact));
  assert.ok(!disabledImpact.body.incompatibleActiveRules.some(rule=>rule.ruleId===ruleId));
  console.log(JSON.stringify({event:"crm.native-w10-process-metadata",result:"PASS",typed_values:true,zero_integer:true,configured_bounds:true,current_range_revalidation:true,invalid_no_write:true,immutable_schema:true,tenant_isolation:true,viewer_denial:true,disable_old_schema:true}));
  // Independent destination tenant with its own signed administrator and
  // publication head. Both tenants are in this isolated workerd fixture;
  // this is not physical promotion between deployed environments.
  const source=(await fixtureRpc(dispatch,service.getWorkspaceSettings,admin,{version:1n})).body.settings;
  assert.ok(source?.values);
  assert.equal(source.contentDigest,digest);
  const packageText=toJsonString(WorkspaceMigrationProfileSchema,create(WorkspaceMigrationProfileSchema,{
    profileVersion:1,values:source.values,contentDigest:source.contentDigest
  }));
  const profile=fromJsonString(WorkspaceMigrationProfileSchema,packageText);
  assert.ok(profile.values);
  const targetTenant="w10-promotion-"+suffix,targetEmail=targetTenant+"@example.test";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",targetTenant,"Isolated workspace promotion");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",targetEmail,targetTenant,"admin");
  const target=jwt(targetEmail);
  const targetRows=()=>sql("SELECT version,actor,request_id,idem_digest FROM crm_access_workspace_versions WHERE tenant=? ORDER BY version",targetTenant);
  const targetAudit=()=>sql("SELECT request_id,actor FROM crm_audit WHERE tenant_id=? AND action='access.workspace.publish' ORDER BY created_at,request_id",targetTenant);
  const sourceBefore=await snapshots(),sourceAuditBefore=await audit();
  const seed=await fixtureRpc(dispatch,service.publishWorkspaceSettings,target,{
    values:{...defaultValues,workspaceName:"Destination baseline"},precondition:{idempotencyKey:"promotion-target-seed-"+suffix}
  });
  assert.equal(seed.status,200,formatRpcFailure(seed));
  assert.equal(seed.body.settings?.version,1n);
  assert.notEqual(seed.body.settings?.contentDigest,profile.contentDigest);
  const targetBefore=await targetRows(),targetAuditBefore=await targetAudit();
  const promotion={baseVersion:1n,values:profile.values,expectedContentDigest:profile.contentDigest};
  const promotionPreview=await fixtureRpc(dispatch,service.previewWorkspaceSettings,target,promotion);
  assert.equal(promotionPreview.status,200,formatRpcFailure(promotionPreview));
  assert.equal(promotionPreview.body.candidateContentDigest,source.contentDigest);
  assert.equal(promotionPreview.body.current?.contentDigest,seed.body.settings?.contentDigest);
  assert.deepEqual(await targetRows(),targetBefore);
  assert.deepEqual(await targetAudit(),targetAuditBefore);
  const promote={values:profile.values,expectedContentDigest:profile.contentDigest,
    precondition:{idempotencyKey:"promotion-exact-"+suffix,expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,target,{
    ...promote,values:{...profile.values,workspaceName:"Altered package"}
  })).status,400);
  assert.equal((await fixtureRpcError(dispatch,service.publishWorkspaceSettings,target,{
    ...promote,precondition:{...promote.precondition,expectedVersion:2n}
  })).status,409);
  assert.deepEqual(await targetRows(),targetBefore);
  assert.deepEqual(await targetAudit(),targetAuditBefore);
  const promoted=await fixtureRpc(dispatch,service.publishWorkspaceSettings,target,promote);
  assert.equal(promoted.status,200,formatRpcFailure(promoted));
  assert.equal(promoted.body.settings?.version,2n);
  assert.equal(promoted.body.settings?.contentDigest,source.contentDigest);
  assert.equal(promoted.body.settings?.publishedBy,targetEmail);
  const targetRead=(await fixtureRpc(dispatch,service.getWorkspaceSettings,target,{})).body.settings;
  assert.deepEqual(targetRead,promoted.body.settings);
  assert.deepEqual(targetRead?.values,source.values);
  assert.equal((await fixtureRpc(dispatch,service.publishWorkspaceSettings,target,promote)).body.receipt?.replayed,true);
  assert.equal((await targetRows()).length,targetBefore.length+1);
  assert.deepEqual((await targetRows()).slice(0,1),targetBefore);
  assert.equal((await targetAudit()).length,targetAuditBefore.length+1);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,target,{receiptIdempotencyKey:promote.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,promoted.body.receipt?.originalRequestId);
  assert.equal((await fixtureRpc(dispatch,service.getWorkspaceSettings,admin,{receiptIdempotencyKey:promote.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.deepEqual(await snapshots(),sourceBefore);
  assert.deepEqual(await audit(),sourceAuditBefore);
  console.log(JSON.stringify({event:"crm.native-w10-workspace-profile-target",result:"PASS",typed_package_roundtrip:true,signed_destination_admin:true,distinct_target_version:true,exact_digest:true,preview_no_effect:true,tampering_denied:true,cas_denied:true,receipt_replay:true,source_unchanged:true,physical_environment:false}));
  // P269: promote an actual active source rule, not just its JSON codec.
  // Stable team IDs are resolved in each tenant by the original Access owner.
  const destinationTenant="w10-rule-destination-"+suffix,destinationEmail=destinationTenant+"@example.test";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",destinationTenant,"Isolated rule promotion");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",destinationEmail,destinationTenant,"admin");
  const destination=jwt(destinationEmail);
  const promotionTeam="w10-rule-team-"+suffix,promotionRule="w10-rule-promotion-"+suffix;
  const sourceTeam=await fixtureRpc(dispatch,service.createTeam,target,{
    teamId:promotionTeam,name:"Promotion team",roster:{memberEmails:[targetEmail]},
    precondition:{idempotencyKey:"promotion-source-team-"+suffix}
  });
  assert.equal(sourceTeam.status,200,formatRpcFailure(sourceTeam));
  const sourceRulePublication=await fixtureRpc(dispatch,auto.putAutomationRule,target,{
    ruleId:promotionRule,trigger:AutomationTrigger.INTERACTION_CREATED,enabled:true,
    taskSubject:"Verified process "+suffix,ownerTeamId:promotionTeam,dueAfterSeconds:600n,
    reminderAfterSeconds:60n,retryAttemptLimit:2n,retryDelaySeconds:3n,
    precondition:{idempotencyKey:"promotion-source-rule-"+suffix}
  });
  assert.equal(sourceRulePublication.status,200,formatRpcFailure(sourceRulePublication));
  const sourceRule=(await fixtureRpc(dispatch,auto.getAutomationRule,target,{ruleId:promotionRule,version:1n})).body.rule;
  assert.ok(sourceRule?.enabled);
  const rulePackage=fromJsonString(AutomationMigrationProfileSchema,toJsonString(AutomationMigrationProfileSchema,
    create(AutomationMigrationProfileSchema,{profileVersion:1,sourceRule})));
  assert.ok(rulePackage.sourceRule);
  const exported=rulePackage.sourceRule;
  assert.match(exported.definitionDigest,/^[0-9a-f]{64}$/);
  const ruleCandidate={ruleId:exported.ruleId,trigger:exported.trigger,enabled:exported.enabled,
    taskSubject:exported.taskSubject,taskPriority:exported.taskPriority,ownerTeamId:exported.ownerTeamId,
    dueAfterSeconds:exported.dueAfterSeconds,reminderAfterSeconds:exported.reminderAfterSeconds,
    retryAttemptLimit:exported.retryAttemptLimit,retryDelaySeconds:exported.retryDelaySeconds};
  const rulePreview={candidate:ruleCandidate,baseVersion:0n,expectedDefinitionDigest:exported.definitionDigest};
  const ruleSnapshot=(tenant:string)=>sql("SELECT id,version,enabled,owner_team_id FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenant,promotionRule);
  const draftSnapshot=(tenant:string)=>sql("SELECT draft_version,state,request_id FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenant,promotionRule);
  const ruleAudit=(tenant:string)=>sql("SELECT id,action,request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY id",tenant,promotionRule);
  const originalRule=await ruleSnapshot(targetTenant),originalRuleAudit=await ruleAudit(targetTenant);
  assert.deepEqual(await ruleSnapshot(destinationTenant),[]);
  assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,destination,rulePreview)).status,400);
  assert.deepEqual(await draftSnapshot(destinationTenant),[]);
  assert.deepEqual(await ruleAudit(destinationTenant),[]);
  const destinationTeam=await fixtureRpc(dispatch,service.createTeam,destination,{
    teamId:promotionTeam,name:"Promotion team",roster:{memberEmails:[destinationEmail]},
    precondition:{idempotencyKey:"promotion-destination-team-"+suffix}
  });
  assert.equal(destinationTeam.status,200,formatRpcFailure(destinationTeam));
  const exactPreview=await fixtureRpc(dispatch,auto.previewAutomationDraft,destination,rulePreview);
  assert.equal(exactPreview.status,200,formatRpcFailure(exactPreview));
  assert.equal(exactPreview.body.candidate?.definitionDigest,exported.definitionDigest);
  const alteredRule={...ruleCandidate,taskSubject:"Altered definition "+suffix};
  assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,destination,{...rulePreview,candidate:alteredRule})).status,400);
  assert.equal((await fixtureRpcError(dispatch,auto.previewAutomationDraft,destination,{...rulePreview,baseVersion:1n})).status,409);
  assert.deepEqual(await ruleSnapshot(destinationTenant),[]);
  assert.deepEqual(await draftSnapshot(destinationTenant),[]);
  assert.deepEqual(await ruleAudit(destinationTenant),[]);
  const saveRule={...rulePreview,precondition:{idempotencyKey:"promotion-rule-draft-"+suffix}};
  const destinationDraft=await fixtureRpc(dispatch,auto.saveAutomationDraft,destination,saveRule);
  assert.equal(destinationDraft.status,200,formatRpcFailure(destinationDraft));
  assert.equal(destinationDraft.body.draft?.candidate?.definitionDigest,exported.definitionDigest);
  assert.equal(destinationDraft.body.draft?.draftVersion,1n);
  assert.equal((await fixtureRpc(dispatch,auto.saveAutomationDraft,destination,saveRule)).body.receipt?.replayed,true);
  assert.deepEqual(await ruleSnapshot(destinationTenant),[]);
  const publishRule={ruleId:promotionRule,draftVersion:1n,expectedDefinitionDigest:exported.definitionDigest,
    precondition:{idempotencyKey:"promotion-destination-rule-"+suffix}};
  const beforeRulePublish=await ruleAudit(destinationTenant);
  assert.equal((await fixtureRpcError(dispatch,auto.publishAutomationDraft,destination,{
    ...publishRule,expectedDefinitionDigest:"0".repeat(64)
  })).status,400);
  assert.deepEqual(await ruleSnapshot(destinationTenant),[]);
  assert.deepEqual(await ruleAudit(destinationTenant),beforeRulePublish);
  const destinationRule=await fixtureRpc(dispatch,auto.publishAutomationDraft,destination,publishRule);
  assert.equal(destinationRule.status,200,formatRpcFailure(destinationRule));
  assert.equal(destinationRule.body.rule?.definitionDigest,exported.definitionDigest);
  assert.equal(destinationRule.body.rule?.enabled,true);
  assert.equal(destinationRule.body.rule?.ownerTeamId,promotionTeam);
  assert.equal(destinationRule.body.rule?.version,1n);
  assert.ok(destinationRule.body.receipt);
  assert.equal((await fixtureRpc(dispatch,auto.publishAutomationDraft,destination,publishRule)).body.receipt?.replayed,true);
  assert.deepEqual((await fixtureRpc(dispatch,auto.getAutomationRule,destination,{ruleId:promotionRule})).body.rule,destinationRule.body.rule);
  assert.equal((await ruleSnapshot(destinationTenant)).length,1);
  assert.equal((await draftSnapshot(destinationTenant)).length,1);
  const afterRulePublish=await ruleAudit(destinationTenant);
  assert.equal(afterRulePublish.length,beforeRulePublish.length+1);
  assert.equal(afterRulePublish.find(row=>row.request_id===destinationRule.body.receipt?.requestId)?.actor,destinationEmail);
  assert.deepEqual(await ruleSnapshot(targetTenant),originalRule);
  assert.deepEqual(await ruleAudit(targetTenant),originalRuleAudit);
  assert.deepEqual((await fixtureRpc(dispatch,auto.getAutomationRule,target,{ruleId:promotionRule})).body.rule,sourceRule);
  assert.equal((await fixtureRpcError(dispatch,auto.getAutomationRule,admin,{ruleId:promotionRule})).status,404);
  console.log(JSON.stringify({event:"crm.native-w10-rule-profile-target",result:"PASS",exact_digest:true,missing_dependency_denied:true,destination_team:true,preview_no_effect:true,tampering_denied:true,cas_denied:true,draft_receipt_replay:true,active_publication:true,publication_receipt_replay:true,source_unchanged:true,physical_environment:false}));
  // W11D: identical typed packages promoted to another local Worker/D1,
  // not merely another tenant on the same connection. No marketplace runtime.
  const isolated=await openRecoveryTarget();
  try{
    const tenant="wave11d-promotion-"+suffix, email=tenant+"@example.test", token=jwt(email);
    const pre=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"wave11d-promotion-"+label+"-"+suffix,
      ...(expectedVersion===undefined?{}:{expectedVersion})});
    const rpc=isolated.rpcFetch, q=isolated.sql;
    await q("INSERT INTO crm_tenants(id,name) VALUES(?,?)",tenant,"Independent promotion environment");
    await q("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",email,tenant,"admin");
    const writes=()=>q("SELECT id,action,request_id,actor FROM crm_audit WHERE tenant_id=? ORDER BY id",tenant);
    const before=await writes();
    const settingsPreview={baseVersion:0n,values:profile.values,expectedContentDigest:profile.contentDigest};
    assert.equal((await fixtureRpc(rpc,service.previewWorkspaceSettings,token,settingsPreview)).body.candidateContentDigest,source.contentDigest);
    assert.deepEqual(await writes(),before);
    const settingsPut={values:profile.values,expectedContentDigest:profile.contentDigest,precondition:pre("settings")};
    const settings=(await fixtureRpc(rpc,service.publishWorkspaceSettings,token,settingsPut)).body;
    assert.equal(settings.settings?.contentDigest,source.contentDigest);
    assert.equal(settings.settings?.version,1n);
    assert.deepEqual(settings.settings?.values,source.values);
    assert.ok(settings.receipt);
    assert.equal((await fixtureRpc(rpc,service.publishWorkspaceSettings,token,settingsPut)).body.receipt?.replayed,true);
    const noDependency=await writes();
    assert.equal((await fixtureRpcError(rpc,auto.previewAutomationDraft,token,rulePreview)).status,400);
    assert.deepEqual(await writes(),noDependency);
    await fixtureRpc(rpc,service.createTeam,token,{teamId:promotionTeam,name:"Independent team",
      roster:{memberEmails:[email]},precondition:pre("team")});
    const beforeDraft=await writes();
    assert.equal((await fixtureRpc(rpc,auto.previewAutomationDraft,token,rulePreview)).body.candidate?.definitionDigest,exported.definitionDigest);
    assert.equal((await fixtureRpcError(rpc,auto.previewAutomationDraft,token,{...rulePreview,candidate:alteredRule})).status,400);
    assert.deepEqual(await writes(),beforeDraft);
    const draft=(await fixtureRpc(rpc,auto.saveAutomationDraft,token,{...rulePreview,precondition:pre("draft")})).body;
    assert.equal(draft.draft?.draftVersion,1n);
    assert.equal(draft.draft?.candidate?.definitionDigest,exported.definitionDigest);
    const publication={ruleId:promotionRule,draftVersion:1n,expectedDefinitionDigest:exported.definitionDigest,precondition:pre("publish")};
    const published=(await fixtureRpc(rpc,auto.publishAutomationDraft,token,publication)).body;
    assert.equal(published.rule?.definitionDigest,exported.definitionDigest);
    assert.equal(published.rule?.version,1n);
    assert.ok(published.receipt);
    const replayPublication=(await fixtureRpc(rpc,auto.publishAutomationDraft,token,publication)).body.receipt;
    assert.equal(replayPublication?.replayed,true);
    assert.equal(replayPublication?.originalRequestId,published.receipt.originalRequestId??published.receipt.requestId);
    // Execute the promoted rule through original Interaction/Task owners.
    const customer="w11d-promotion-party-"+suffix, accountId="w11d-promotion-account-"+suffix;
    await fixtureRpc(rpc,PartyService.method.createParty,token,{partyId:customer,kind:PartyKind.ORGANIZATION,
      displayName:"Independent customer",precondition:pre("party")});
    const createdAccount=(await fixtureRpc(rpc,AccountService.method.createAccount,token,{
      accountId,primaryPartyId:customer,name:"Independent account",fields:fieldValues,precondition:pre("account")
    })).body.account;
    assert.equal(createdAccount?.fields?.workspaceVersion,1n);
    assert.equal(createdAccount?.fields?.values.find(v=>v.key==="double_score")?.value.value,0);
    const newRun=async(label:string)=>{
      const interactionId="w11d-promotion-"+label+"-"+suffix;
      await fixtureRpc(rpc,InteractionService.method.createInteraction,token,{interactionId,accountId,kind:1,
        text:"Independent execution "+label,occurredAt:{seconds:1780000000n,nanos:0},precondition:pre("source-"+label)});
      return {ruleId:promotionRule,interactionId,expectedRuleVersion:1n,precondition:pre("run-"+label)};
    };
    const first=await newRun("first");
    const executed=(await fixtureRpc(rpc,auto.runInteractionAutomation,token,first)).body;
    assert.equal(executed.run?.status,2);
    assert.ok(executed.run?.taskId);
    const taskId=executed.run.taskId;
    const originalTask=(await fixtureRpc(rpc,TaskService.method.getTask,token,{taskId})).body.task;
    assert.equal(originalTask?.ownerTeamId,promotionTeam);
    assert.equal(originalTask?.accountId,accountId);
    assert.equal(originalTask?.subject,exported.taskSubject);
    const pausedValues={...profile.values,automationPaused:true};
    const paused=(await fixtureRpc(rpc,service.publishWorkspaceSettings,token,{values:pausedValues,precondition:pre("pause",1n)})).body.settings;
    assert.equal(paused?.values?.automationPaused,true);
    const second=await newRun("second");
    const beforeDenied=await writes();
    assert.equal((await fixtureRpcError(rpc,auto.runInteractionAutomation,token,second)).status,400);
    assert.deepEqual(await writes(),beforeDenied);
    assert.deepEqual(await q("SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?",tenant,promotionRule,second.interactionId),[]);
    assert.equal((await fixtureRpc(rpc,auto.runInteractionAutomation,token,first)).body.receipt?.replayed,true);
    assert.deepEqual((await fixtureRpc(rpc,TaskService.method.getTask,token,{taskId})).body.task,originalTask);
    const resumed=(await fixtureRpc(rpc,service.publishWorkspaceSettings,token,{values:profile.values,
      expectedContentDigest:profile.contentDigest,precondition:pre("resume",2n)})).body.settings;
    assert.equal(resumed?.contentDigest,source.contentDigest);
    assert.equal(resumed?.version,3n);
    assert.equal((await fixtureRpc(rpc,service.getWorkspaceSettings,token,{version:2n})).body.settings?.values?.automationPaused,true);
    const afterResume=(await fixtureRpc(rpc,auto.runInteractionAutomation,token,second)).body;
    assert.equal(afterResume.run?.status,2);
    assert.notEqual(afterResume.run?.taskId,taskId);
    assert.equal((await q("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=?",tenant))[0]?.n,2);
    assert.equal((await q("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=?",tenant))[0]?.n,2);
    assert.deepEqual(await q("PRAGMA foreign_key_check"),[]);
    assert.deepEqual(await snapshots(),sourceBefore);
    assert.deepEqual(await audit(),sourceAuditBefore);
    assert.deepEqual(await ruleSnapshot(targetTenant),originalRule);
    assert.deepEqual(await ruleAudit(targetTenant),originalRuleAudit);
    console.log(JSON.stringify({event:"crm.wave11.independent-profile-promotion",result:"PASS",
      exact_workspace_digest:true,exact_rule_digest:true,missing_dependency_denied:true,tampering_denied:true,
      original_owner_effect:true,pause_denial:true,original_receipt_preserved:true,resume_effect:true,
      source_unchanged:true,independent_local_d1:true,remote_environment:false,third_party_wasm:false}));
  }finally{await isolated.close();}
  console.log(JSON.stringify({event:"crm.native-w10-workspace",result:"PASS",preview_no_effects:true,tenant_isolation:true,immutable_restore:true,receipt_replay:true,viewer_denial:true,stable_history_pagination:true,account_sections:true,invalid_layout_denied:true}));
}
