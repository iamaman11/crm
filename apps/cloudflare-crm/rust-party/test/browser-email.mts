import assert from "node:assert/strict";
import {createCipheriv,createHmac,randomBytes,randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import type {BrowserSql} from "./browser-boundaries.mts";
import {matchesRpcPath} from "./browser-boundaries.mts";
import {EmailInboxService,TelegramInboxService} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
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
    typeof methods.createEmailDraft|typeof methods.revokeEmailGrant|typeof methods.markEmailObservationRead|typeof methods.updateEmailDraft|typeof methods.discardEmailDraft)=>{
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
  // Seed two encrypted, adapter-observed RFC messages for the signed Chromium
  // read path. This is storage evidence only; no provider is contacted.
  const observationDomain="crm-email-observation-v1";
  const observationIndex="crm-email-observation-index-v1";
  const deriveObservationKey=(domain:string)=>createHmac("sha256",Buffer.from("47".repeat(32),"hex"))
    .update([domain,tenantA,accountId,"1"].join("\0")).digest();
  const observationHash=(kind:string,value:string)=>createHmac("sha256",deriveObservationKey(observationIndex))
    .update([kind,value].join("\0")).digest("hex");
  const rootMessageId="<browser-root-"+runId+"@example.test>";
  const childMessageId="<browser-child-"+runId+"@example.test>";
  const rootBody="Browser thread root "+runId;
  const childBody="Browser thread reply "+runId;
  const seedObservation=async(messageId:string,bodyText:string,references:string[],occurredAt:number)=>{
    const sourceId="browser-email-observation-"+randomUUID();
    const key=observationHash("message",messageId);
    const nonce=randomBytes(12);
    const cipher=createCipheriv("aes-256-gcm",deriveObservationKey(observationDomain),nonce);
    cipher.setAAD(Buffer.from([observationDomain,tenantA,accountId,key].join("\0")));
    const payload={message_id:messageId,source_id:sourceId,sender:"sender@example.test",
      recipients:[address],subject:"Browser RFC thread "+runId,body:bodyText,in_reply_to:[],references};
    const bytes=Buffer.concat([cipher.update(JSON.stringify(payload),"utf8"),cipher.final(),cipher.getAuthTag()]);
    await sql("INSERT INTO crm_email_observations(tenant,account_id,message_key,source_key,direction,occurred_at,observed_at,reference_keys,ciphertext,nonce,key_version) "+
      "VALUES(?,?,?,?,'inbound',?,?,?,X'"+bytes.toString("hex")+"',X'"+nonce.toString("hex")+"',1)",
      tenantA,accountId,key,observationHash("source",sourceId),occurredAt,occurredAt,
      JSON.stringify(references.map(id=>observationHash("message",id))));
    return key;
  };
  await seedObservation(rootMessageId,rootBody,[],100);
  await seedObservation(childMessageId,childBody,[rootMessageId],200);
  await navigate(manageHash,"Email");
  const recipient=page.getByRole("combobox",{name:"Получатель права Email",exact:true});
  await expect(recipient).toBeEnabled();
  await recipient.selectOption({value:"actor:native-viewer@example.test"});
  checkpoint("W8A Email grant form ready");
  await save("Выдать право Email",methods.createEmailGrant);
  checkpoint("W8A Email grant RPC and audit confirmed");
  const grantPanel=page.locator('[aria-label="Управление разрешениями Email"]');
  await grantPanel.getByRole("heading",{name:/^Сохранено\./}).waitFor();
  checkpoint("W8A Email grant scoped receipt rendered");
  await expect(grantPanel.getByRole("button",{name:"Отозвать право Email",exact:true})).toBeEnabled();
  checkpoint("W8A Email read grant persisted");
  await navigate(accountHash,"Email");
  await expect(page).toHaveURL(new RegExp("#"+accountHash.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"$"));
  checkpoint("W8A Email account route committed");
  const threadButton=page.getByRole("button",{name:/Browser RFC thread/});
  await expect(threadButton).toContainText("Цепочка · 2 письма");
  await threadButton.click();
  await page.getByText(rootBody,{exact:true}).waitFor();
  await page.getByText(childBody,{exact:true}).waitFor();
  checkpoint("W8A Email Inbox groups exact RFC references and opens complete thread");
  const markResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(methods.markEmailObservationRead))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Отметить прочитанным",exact:true}).first().click();
  await assertMutation(await markResponse,methods.markEmailObservationRead.name);
  await expect(page.getByText("Прочитано мной",{exact:true})).toHaveCount(1);
  await reloadDocument();
  await page.getByText(rootBody,{exact:true}).waitFor();
  await page.getByText(childBody,{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByText(rootBody,{exact:true})).toBeVisible();
  await expect(page.getByText(childBody,{exact:true})).toBeVisible();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),
    "Email thread detail must not overflow on mobile");
  await page.setViewportSize({width:1280,height:720});
  await expect(page.getByText("Прочитано мной",{exact:true})).toHaveCount(1);
  checkpoint("W8A Email full thread and local read state survive reload and mobile layout");
  await page.getByRole("textbox",{name:"Поиск писем",exact:true}).fill(rootBody.toUpperCase());
  await page.getByRole("textbox",{name:"Поиск писем",exact:true}).press("Enter");
  const contentHit=page.getByRole("button",{name:/Browser RFC thread.*Совпадение по содержимому/});
  await expect(contentHit).toHaveCount(1);
  await contentHit.click();
  await page.getByText(rootBody,{exact:true}).waitFor();
  await page.getByText(childBody,{exact:true}).waitFor();
  await page.getByRole("button",{name:"Сбросить",exact:true}).click();
  checkpoint("W8A bounded Email content search opens the original thread");
  await page.getByRole("textbox",{name:"Поиск писем",exact:true}).fill(childMessageId);
  // A new filter may replace an in-flight reset query. The shared useQuery
  // cancels the previous read and never renders its results under the new key.
  const exactResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(methods.listEmailObservations))&&r.request().method()==="POST");
  await page.getByRole("textbox",{name:"Поиск писем",exact:true}).press("Enter");
  assert.equal((await exactResponse).status(),200);
  await expect(page.getByRole("button",{name:/Browser RFC thread.*Точное совпадение по Message-ID/})).toHaveCount(1);
  await page.getByRole("button",{name:"Сбросить",exact:true}).click();
  checkpoint("W8A one search field supports exact Message-ID and ordinary content");
  await navigate(accountHash,"Email");
  await page.getByRole("heading",{name:"Новый черновик Email",exact:true}).waitFor();
  checkpoint("W8A Email draft composer mounted");
  const to=page.getByRole("textbox",{name:"Кому",exact:true});
  const subject=page.getByRole("textbox",{name:"Тема",exact:true});
  const content=page.getByRole("textbox",{name:"Текст письма",exact:true});
  await expect(to).toBeEditable();
  await to.fill("recipient@example.test");
  await expect(to).toHaveValue("recipient@example.test");
  checkpoint("W8A Email recipient selected");
  await subject.fill("Browser email "+runId);
  await expect(subject).toHaveValue("Browser email "+runId);
  await content.fill(body);
  await expect(content).toHaveValue(body);
  await expect(page.getByRole("button",{name:"Сохранить черновик",exact:true})).toBeEnabled();
  checkpoint("W8A Email draft form ready for signed mutation");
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
  await navigate("telegram","Telegram");
  await page.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  await page.getByRole("textbox",{name:"Поиск по каналам",exact:true}).fill(address);
  await page.getByRole("button",{name:"Найти по каналам",exact:true}).click();
  const indexedEmail=page.getByRole("link").filter({hasText:address});
  await expect(indexedEmail).toHaveCount(2);
  const indexedThread=indexedEmail.filter({hasText:"Email — сохранённая цепочка"});
  await expect(indexedThread).toHaveCount(1);
  await indexedThread.click();
  await page.getByText(rootBody,{exact:true}).waitFor();
  await page.getByText(childBody,{exact:true}).waitFor();
  checkpoint("W8A common Inbox opens one exact RFC thread, not each observation");
  await navigate("telegram","Telegram");
  await page.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  await page.getByRole("textbox",{name:"Поиск по каналам",exact:true}).fill(address);
  await page.getByRole("button",{name:"Найти по каналам",exact:true}).click();
  const indexedDraft=page.getByRole("link").filter({hasText:address}).filter({hasText:"Email — локальный черновик, не отправлено"});
  await expect(indexedDraft).toHaveCount(1);
  await indexedDraft.click();
  await page.getByText(body,{exact:true}).waitFor();
  checkpoint("W8A common Inbox search and exact local draft navigation");
  await navigate("telegram","Telegram");
  await page.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  const commonSearch=page.getByRole("region",{name:"Общий поиск Communications",exact:true});
  await expect(commonSearch.getByRole("button",{name:"В начало",exact:true})).toBeEnabled();
  await commonSearch.getByRole("combobox",{name:"Область поиска",exact:true}).selectOption("content");
  await commonSearch.getByRole("textbox",{name:"Поиск по каналам",exact:true}).fill(rootBody);
  const searchRead=async(action:()=>Promise<unknown>)=>{
    const response=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(TelegramInboxService.method.listChannelInbox))&&r.request().method()==="POST");
    await action();
    assert.equal((await response).status(),200);
    await expect(commonSearch.getByRole("button",{name:"В начало",exact:true})).toBeEnabled();
  };
  await searchRead(()=>commonSearch.getByRole("button",{name:"Найти по каналам",exact:true}).click());
  const contentLink=commonSearch.getByRole("link").filter({hasText:address}).filter({hasText:"Email — сохранённая цепочка"});
  const empty=commonSearch.getByText("На этой странице совпадений нет. Продолжите поиск.",{exact:true});
  const done=commonSearch.getByText("На этой странице совпадений нет. Поиск завершён.",{exact:true});
  // The root has timestamp 100, deliberately older than the signed scale
  // fixture. A bounded candidate page can contain zero matching records.
  // Exercise the real continuation, not a fixture retimestamp or a sleep.
  const sourceCount=Number((await sql("SELECT (SELECT count(*) FROM crm_telegram_messages WHERE tenant=?1)+"+
    "(SELECT count(*) FROM crm_telegram_outbox WHERE tenant=?1)+"+
    "(SELECT count(*) FROM crm_email_observations WHERE tenant=?1)+"+
    "(SELECT count(*) FROM crm_email_current_drafts WHERE tenant=?1)+"+
    "(SELECT count(*) FROM crm_web_chat_events WHERE tenant=?1 AND body_ciphertext IS NOT NULL)+"+
    "(SELECT count(*) FROM crm_web_chat_replies WHERE tenant=?1)+"+
    "(SELECT count(*) FROM crm_phone_records r JOIN crm_phone_record_bodies b ON b.tenant=r.tenant AND b.record_id=r.record_id WHERE r.tenant=?1 AND r.channel='sms')+"+
    "(SELECT count(*) FROM crm_sms_replies WHERE tenant=?1) AS n",tenantA))[0]?.n);
  // Upper bound across all eight original candidate kinds, including the
  // newer Web Chat and phone owners. Authorization and dedup only reduce it.
  assert.ok(sourceCount>25);
  let pages=1;
  await expect(contentLink.or(empty).or(done)).toBeVisible();
  while(await empty.isVisible()){
    assert.ok(pages<Math.ceil(sourceCount/25),"content search cursor must advance within the source fixture");
    await searchRead(()=>commonSearch.getByRole("button",{name:"Следующая страница",exact:true}).click());
    pages++;
    await expect(contentLink.or(empty).or(done)).toBeVisible();
  }
  assert.ok(pages>1,"older content hit must cross an empty candidate page");
  await expect(contentLink).toHaveCount(1);
  await expect(contentLink).toHaveAttribute("href",new RegExp("observationId="+observationHash("message",rootMessageId)+"$"));
  await contentLink.click();
  await page.getByText(rootBody,{exact:true}).waitFor();
  await reloadDocument();
  await page.getByText(rootBody,{exact:true}).waitFor();
  checkpoint("W8A common Inbox literal content finds exact older Email message and reload");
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
  assert.deepEqual(receipts.map(row=>row.operation),["account.create","draft.create","grant.create","grant.revoke","observation.read"]);
  checkpoint("W8A Email local account, grant, encrypted draft, mobile, reload, viewer and tenant denial, revoke");
  await navigate(draftHash,"Email");
  await page.getByText(body,{exact:true}).waitFor();
  await page.getByRole("button",{name:"Редактировать черновик",exact:true}).click();
  const updatedBody=body+" — edited";
  await page.getByRole("textbox",{name:"Текст черновика",exact:true}).fill(updatedBody);
  await save("Сохранить изменения черновика",methods.updateEmailDraft);
  await expect(page.getByText(updatedBody,{exact:true})).toBeVisible();
  await reloadDocument();
  await expect(page.getByText(updatedBody,{exact:true})).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole("button",{name:"Удалить черновик",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Удалить черновик",exact:true}).click();
  await page.getByRole("button",{name:"Оставить черновик",exact:true}).click();
  await expect(page.getByText(updatedBody,{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Удалить черновик",exact:true}).click();
  await save("Подтвердить удаление черновика",methods.discardEmailDraft);
  await expect(page.getByText(updatedBody,{exact:true})).toHaveCount(0);
  await expect(page.getByText("Черновиков пока нет.",{exact:true})).toBeVisible();
  await reloadDocument();
  await expect(page.getByText(updatedBody,{exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Вернуться к черновикам",exact:true}).click();
  await expect(page.getByText("Черновиков пока нет.",{exact:true})).toBeVisible();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  await page.setViewportSize({width:1280,height:720});
  await navigate("telegram","Telegram");
  await page.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  await page.getByRole("textbox",{name:"Поиск по каналам",exact:true}).fill(address);
  await page.getByRole("button",{name:"Найти по каналам",exact:true}).click();
  await expect(page.getByRole("link").filter({hasText:address}).filter({hasText:"Email — сохранённая цепочка"})).toHaveCount(1);
  await expect(page.getByRole("link").filter({hasText:address}).filter({hasText:"Email — локальный черновик, не отправлено"})).toHaveCount(0);
  assert.deepEqual(await sql("SELECT operation,resource_version FROM crm_email_all_mutation_receipts WHERE tenant=? AND account_id=? AND operation IN ('draft.update','draft.discard') ORDER BY resource_version",tenantA,accountId),
    [{operation:"draft.update",resource_version:2},{operation:"draft.discard",resource_version:3}]);
  checkpoint("W9D Email local edit and discard, mobile reload, common Inbox removal, signed receipts");
}
