import test from "node:test";
import assert from "node:assert/strict";
import { websiteProfile, savedWebsiteWorkspaceId } from "../src/saved-profile.ts";
import { workspaceObjectName } from "../src/browser-workspaces.ts";
import { filterSavedWebsiteState, initializeSavedWebsiteProfile, persistSavedWebsiteProfile, savedWebsiteSummary, savedWebsiteOperationAllowed } from "../src/browser/saved-profile-state.ts";
import type { BrowserProfileStorageState } from "../src/browser/profile-state.ts";
import type { BrowserContext } from "@cloudflare/playwright";

test("saved profiles have stable origin/name handles shared across authorized controllers", async () => {
  const a = websiteProfile("tester", "https://example.org/login");
  const id = await savedWebsiteWorkspaceId(a);
  assert.equal(await savedWebsiteWorkspaceId(websiteProfile("tester","https://example.org/other")), id);
  assert.notEqual(await savedWebsiteWorkspaceId(websiteProfile("tester","https://example.com/")), id);
  assert.notEqual(await savedWebsiteWorkspaceId(websiteProfile("other","https://example.org/")), id);
  assert.equal(workspaceObjectName("a@example.org",id,true),workspaceObjectName("b@example.org",id,true));
  assert.notEqual(workspaceObjectName("a@example.org",id),workspaceObjectName("b@example.org",id));
  await assert.rejects(savedWebsiteWorkspaceId(a,"a0e9c2a1-4d7b-4b2f-9e31-1d3f5a7c9b01"));
  for (const url of ["http://example.org","https://localhost","https://example.org:8443","https://a:b@example.org"]) assert.throws(()=>websiteProfile("tester",url));
  assert.throws(()=>websiteProfile("incognito","https://example.org"));
});
const raw = {cookies:[
  {domain:"example.org",name:"sid",value:"test-only",secure:true,expires:-1},
  {domain:".example.org",name:"domain",secure:true,expires:-1},
  {domain:"example.org",name:"insecure",secure:false,expires:-1},
  {domain:"example.com",name:"foreign",secure:true,expires:-1}
],origins:[{origin:"https://example.org",localStorage:[]},{origin:"https://example.com",localStorage:[]}]} as unknown as BrowserProfileStorageState;
test("generic storage persists only secure host-only cookies and exact origin",()=>{
  const state=filterSavedWebsiteState(raw,"https://example.org");
  assert.deepEqual(state.cookies.map(c=>c.name),["sid"]);
  assert.deepEqual(state.origins.map(o=>o.origin),["https://example.org"]);
});
test("no state is saved without a real completed current-session handoff; old receipt cannot overwrite",async()=>{
  const map=new Map<string,unknown>();
  const storage={get:async(key:string)=>map.get(key),put:async(key:string,value:unknown)=>{map.set(key,value)}} as unknown as DurableObjectStorage;
  const record=await initializeSavedWebsiteProfile(storage,websiteProfile("tester","https://example.org"));
  const context={pages:()=>[{isClosed:()=>false,url:()=>"https://example.org/"}],storageState:async()=>raw} as unknown as BrowserContext;
  assert.equal(savedWebsiteSummary(record).status,"setup_required");
  assert.equal(savedWebsiteOperationAllowed(record,"click"),false);
  assert.equal(await persistSavedWebsiteProfile(storage,record,context),record);
  map.set("browser_session_id","provider");
  map.set("browser_handoff",{status:"completed",sessionId:"other",handoffId:"h"});
  assert.equal(await persistSavedWebsiteProfile(storage,record,context),record);
  map.set("browser_handoff",{status:"completed",sessionId:"provider",handoffId:"h"});
  const saved=await persistSavedWebsiteProfile(storage,record,context);
  assert.equal(savedWebsiteSummary(saved).status,"saved_unverified");
  assert.equal(savedWebsiteSummary(saved).identityVerified,false);
  assert.equal(savedWebsiteOperationAllowed(saved,"click"),true);
  assert.equal(savedWebsiteOperationAllowed(saved,"execute"),false);
  assert.equal(await persistSavedWebsiteProfile(storage,saved,context),saved);
  await assert.rejects(initializeSavedWebsiteProfile(storage,websiteProfile("tester","https://example.com")));
});

test("completed human authorization can refresh its saved state on close without extending server expiry",async()=>{
  const map=new Map<string,unknown>();
  const storage={get:async(key:string)=>map.get(key),put:async(key:string,value:unknown)=>{map.set(key,value)}} as unknown as DurableObjectStorage;
  const record=await initializeSavedWebsiteProfile(storage,websiteProfile("tester","https://example.org"));
  map.set("browser_session_id","provider");
  map.set("browser_handoff",{status:"completed",sessionId:"provider",handoffId:"human-approved"});
  const context={pages:()=>[{isClosed:()=>false,url:()=>"https://example.org/"}],storageState:async()=>raw} as unknown as BrowserContext;
  const first=await persistSavedWebsiteProfile(storage,record,context);
  assert.ok(first.savedAt);
  assert.equal(first.sessionCookieCount,1);
  assert.equal(first.earliestPersistentCookieExpiryAt,null);
  const unchanged=await persistSavedWebsiteProfile(storage,first,context);
  assert.equal(unchanged,first,"polling the same completed handoff must not rewrite storage");
  const second=await persistSavedWebsiteProfile(storage,first,context,true);
  assert.notEqual(second,first,"explicit Close refreshes the latest storage state");
  assert.ok((second.savedAt ?? 0)>=(first.savedAt ?? 0));
  assert.equal(second.handoffId,"human-approved");
  assert.equal(savedWebsiteSummary(second).status,"saved_unverified");
});
