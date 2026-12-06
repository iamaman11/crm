import assert from "node:assert/strict";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import type {BrowserSql} from "./browser-boundaries.mts";
import {matchesRpcPath} from "./browser-boundaries.mts";
import {EmailInboxService} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Options={
  page:Page;viewerPage:Page;foreignPage:Page;base:string;tenantA:string;sql:BrowserSql;
  adminIdentity:string;runId:string;navigate:(hash:string,title:string)=>Promise<unknown>;
  reloadDocument:()=>Promise<unknown>;assertMutation:(response:Response,method:string)=>Promise<unknown>;
  checkpoint:(name:string)=>void;
};

// Signed native browser: local persistence only; no external mail provider is simulated.
export async function verifyBrowserEmail({page,viewerPage,foreignPage,base,tenantA,sql,adminIdentity,runId,
  navigate,reloadDocument,assertMutation,checkpoint}:Options){
  const address="browser-email-"+runId+"@example.test";
  const body="Local browser email "+runId;
  const methods=EmailInboxService.method;
  const save=async(button:string,method:typeof methods.createEmailAccount|typeof methods.createEmailGrant|
    typeof methods.createEmailDraft|typeof methods.revokeEmailGrant)=>{
    const response=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
    await page.getByRole("button",{name:button,exact:true}).click();
    await assertMutation(await response,method.name);
  };
  await navigate("telegram?channel=email&manage=1","Email");
  checkpoint("W8A Email settings route mounted");
  const owner=page.getByRole("combobox",{name:"Владелец Email",exact:true});
  await expect(owner).toBeEnabled();
  await expect(owner.locator("option").filter({hasText:adminIdentity})).toHaveCount(1);
  await page.getByRole("textbox",{name:"Почтовый адрес",exact:true}).fill(address);
  await owner.selectOption({value:adminIdentity});
  await expect(owner).toHaveValue(adminIdentity);
  await expect(page.getByRole("button",{name:"Создать Email-аккаунт",exact:true})).toBeEnabled();
  checkpoint("W8A Email account form ready for signed mutation");
  await save("Создать Email-аккаунт",methods.createEmailAccount);
  const account=(await sql("SELECT account_id FROM crm_email_accounts WHERE tenant=? AND address=?",tenantA,address))[0];
  assert.ok(account?.account_id,"Email account persisted");
  checkpoint("W8A Email account persisted with audit");
  const accountId=String(account.account_id);
  const accountHash="telegram?channel=email&accountId="+encodeURIComponent(accountId);
  const manageHash=accountHash+"&manage=1";
  await navigate(manageHash,"Email");
  const recipient=page.getByRole("combobox",{name:"Получатель права Email",exact:true});
  await expect(recipient).toBeEnabled();
  await recipient.selectOption({value:"actor:native-viewer@example.test"});
  checkpoint("W8A Email grant form ready");
  await save("Выдать право Email",methods.createEmailGrant);
  await page.getByRole("button",{name:"Отозвать право Email",exact:true}).waitFor();
  checkpoint("W8A Email read grant persisted");
  await navigate(accountHash,"Email");
  await page.getByLabel("Кому",{exact:true}).fill("recipient@example.test");
  await page.getByLabel("Тема",{exact:true}).fill("Browser email "+runId);
  await page.getByLabel("Текст письма",{exact:true}).fill(body);
  await save("Сохранить черновик",methods.createEmailDraft);
  const draft=(await sql("SELECT draft_id,state FROM crm_email_drafts WHERE tenant=? AND account_id=?",tenantA,accountId))[0];
  assert.ok(draft?.draft_id,"Email draft persisted");
  assert.equal(draft.state,"local_only");
  checkpoint("W8A Email draft persisted with audit");
  const draftHash=accountHash+"&draftId="+encodeURIComponent(String(draft.draft_id));
  await page.getByText(body,{exact:true}).waitFor();
  await reloadDocument();
  await page.getByText(body,{exact:true}).waitFor();
  await page.getByText("Локальный черновик — не отправлено",{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByText(body,{exact:true})).toBeVisible();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),"Email mobile layout must not overflow");
  await page.setViewportSize({width:1280,height:720});
  checkpoint("W8A Email draft reload and mobile verified");
  const auditCount=async()=>Number((await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]?.n);
  const before=await auditCount();
  await viewerPage.goto(base+"/#"+draftHash);
  await viewerPage.getByText(body,{exact:true}).waitFor();
  await expect(viewerPage.getByRole("button",{name:"Сохранить черновик",exact:true})).toHaveCount(0);
  await foreignPage.goto(base+"/#"+draftHash);
  await foreignPage.getByRole("heading",{name:"Аккаунт недоступен по текущим правам",exact:true}).waitFor();
  await expect(foreignPage.getByText(body,{exact:true})).toHaveCount(0);
  assert.equal(await auditCount(),before,"Email reads must not mutate audit");
  checkpoint("W8A Email viewer and foreign tenant read boundaries");
  await navigate(manageHash,"Email");
  await save("Отозвать право Email",methods.revokeEmailGrant);
  await viewerPage.reload();
  await viewerPage.getByRole("heading",{name:"Аккаунт недоступен по текущим правам",exact:true}).waitFor();
  await expect(viewerPage.getByText(body,{exact:true})).toHaveCount(0);
  const receipts=await sql("SELECT operation FROM crm_email_mutation_receipts WHERE tenant=? AND account_id=? ORDER BY operation",tenantA,accountId);
  assert.deepEqual(receipts.map(row=>row.operation),["account.create","draft.create","grant.create","grant.revoke"]);
  checkpoint("W8A Email local account, grant, encrypted draft, mobile, reload, viewer and tenant denial, revoke");
}
