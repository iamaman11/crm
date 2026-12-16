import assert from "node:assert/strict";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import type {BrowserSql} from "./browser-boundaries.mts";
import {matchesRpcPath} from "./browser-boundaries.mts";
import {WebChatService} from "../../../../packages/client/gen/crm/communications/v2/web_chat_pb.js";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {webChatFixtureSource,webChatFixtureLabel,webChatFixtureBody} from "./web-chat.mts";

type Options={
  page:Page;viewerPage:Page;foreignPage:Page;base:string;tenantA:string;sql:BrowserSql;
  navigate:(hash:string,title:string)=>Promise<unknown>;reloadDocument:()=>Promise<unknown>;
  assertMutation:(response:Response,method:string)=>Promise<unknown>;checkpoint:(name:string)=>void;
};

export async function verifyBrowserWebChat({page,viewerPage,foreignPage,base,tenantA,sql,navigate,reloadDocument,assertMutation,checkpoint}:Options){
  const sourceHash="telegram?channel=web-chat&source="+encodeURIComponent(webChatFixtureSource);
  const stored=(await sql("SELECT thread_id FROM crm_web_chat_threads WHERE tenant=? AND source_id=? AND provider_thread_id='thread-1'",tenantA,webChatFixtureSource))[0];
  assert.ok(stored?.thread_id);
  const threadHash=sourceHash+"&thread="+encodeURIComponent(String(stored.thread_id));
  await navigate(sourceHash,"Web Chat");
  await expect(page.getByRole("link",{name:/Посетитель visitor-1/})).toBeVisible();
  await page.getByRole("link",{name:/Посетитель visitor-1/}).click();
  await expect(page.getByRole("heading",{name:"Переписка Web Chat",exact:true})).toBeVisible();
  await expect(page.getByText(webChatFixtureBody,{exact:true})).toBeVisible();
  await expect(page.getByText("Вложение · application/pdf",{exact:true})).toBeVisible();
  await expect(page.getByText("Вложение · image/png",{exact:true})).toBeVisible();
  await expect(page.getByText("Вложение · audio/ogg",{exact:true})).toBeVisible();
  await expect(page.getByText("Только сведения источника — файл недоступен",{exact:true})).toHaveCount(3);
  await expect(page.getByText("Запрошена передача сотруднику",{exact:true})).toBeVisible();
  await expect(page.getByText("Приём сообщений остановлен. История сохранена.",{exact:true})).toBeVisible();
  await expect(page.getByText("Отправка подтверждена источником",{exact:true})).toBeVisible();
  // Wave 10 adds the linked-recipient rejection and the old anonymous
  // reply cancelled after the recipient link changed. All seven original
  // owner reply outcomes must be rendered, not just the Wave 9 subset.
  await expect(page.getByText("Источник подтвердил отказ",{exact:true})).toHaveCount(2);
  await expect(page.getByText("Ответ отменён до отправки",{exact:true})).toHaveCount(4);
  await expect(page.getByText("New linked support reply",{exact:true})).toBeVisible();
  await expect(page.getByText("Original anonymous support reply",{exact:true})).toBeVisible();
  await expect(page.getByRole("link",{name:/Manual Support /})).toBeVisible();
  await expect(page.getByRole("button",{name:"Поставить ответ в очередь",exact:true})).toHaveCount(0);
  checkpoint("W9D Web Chat transcript, attachments and all reply outcomes");
  const read=WebChatService.method.markWebChatThreadRead;
  const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(read))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Отметить прочитанным",exact:true}).click();
  await assertMutation(await pending,read.name);
  await expect(page.getByText("Нет непрочитанных сообщений",{exact:true})).toBeVisible();
  checkpoint("W9D Web Chat individual read receipt");
  const caseLink=WebChatService.method.setWebChatCaseLink;
  const linkedCase=await page.getByRole("link",{name:/Manual Support /}).getAttribute("href");
  assert.ok(linkedCase);
  const originalCaseId=new URL(linkedCase,base).hash.split("?")[1];
  const caseId=new URLSearchParams(originalCaseId).get("caseId");
  assert.ok(caseId);
  const accountLinks=page.getByRole("region",{name:"Связанные карточки клиентов",exact:true});
  const accounts=await sql("SELECT a.id,json_extract(a.state,'$.name') AS name,json_extract(a.state,'$.status') AS status FROM crm_account_records a WHERE a.tenant=? AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') p WHERE json_extract(p.value,'$.party_id')=(SELECT party_id FROM crm_support_cases WHERE tenant=? AND subject LIKE 'Manual Support %' AND id=?))",tenantA,tenantA,caseId);
  assert.ok(accounts.length>=2,"fixture must include multiple explicit account associations");
  assert.ok(accounts.some(account=>account.status==="inactive"));
  checkpoint("W9D Web Chat independent Account fixture resolved");
  for(const account of accounts)
    await expect(accountLinks.locator('a[href="#accounts/'+encodeURIComponent(String(account.id))+'"]')).toHaveText(String(account.name));
  await expect(accountLinks.getByRole("link")).toHaveCount(accounts.length);
  for(const account of accounts.filter(item=>item.status==="inactive"))
    await expect(accountLinks.locator("li").filter({has:page.locator('a[href="#accounts/'+encodeURIComponent(String(account.id))+'"]')})).toContainText("Неактивен");
  checkpoint("W9D Web Chat original Account associations, no inferred account");
  const clearing=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(caseLink))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Убрать связь с обращением",exact:true}).click();
  await assertMutation(await clearing,caseLink.name);
  await expect(page.getByText("Обращение не связано.",{exact:true})).toBeVisible();
  checkpoint("W9D Web Chat Case unlink confirmed");
  await page.getByRole("button",{name:"Связать с обращением",exact:true}).click();
  // The surrounding region has the same accessible name; target the actual
  // combobox. Restore the exact previous owner record, not a subject match.
  const picker=page.getByRole("combobox",{name:"Обращение клиента",exact:true});
  await picker.selectOption({value:caseId});
  await expect(picker).toHaveValue(caseId);
  await expect(picker.locator("option:checked")).toHaveText(/Manual Support /);
  checkpoint("W9D Web Chat exact Case selected in owner picker");
  const relinking=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(caseLink))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Сохранить связь с обращением",exact:true}).click();
  await assertMutation(await relinking,caseLink.name);
  await expect(page.getByRole("link",{name:/Manual Support /})).toHaveAttribute("href",linkedCase);
  await reloadDocument();
  await expect(page.getByText(webChatFixtureBody,{exact:true})).toBeVisible();
  await expect(page.getByText("Вложение · image/png",{exact:true})).toBeVisible();
  await expect(page.getByText("Нет непрочитанных сообщений",{exact:true})).toBeVisible();

  checkpoint("W9D Web Chat Case unlink/relink and reload");
  await page.getByRole("button",{name:"К общему Inbox",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Общий Inbox",exact:true})).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading",{name:"Общий Inbox",exact:true})).toBeVisible();
  await page.getByLabel("Поиск по каналам",{exact:true}).fill(webChatFixtureLabel);
  await page.getByRole("button",{name:"Найти по каналам",exact:true}).click();
  await expect(page.getByRole("link",{name:new RegExp(webChatFixtureLabel+" · Web Chat")})).toHaveCount(2);
  checkpoint("W9D Web Chat common Inbox search");
  // Exact reply deep-link: no duplicate bubble on the same timeline page.
  await page.goto(base+"/#"+threadHash+"&entry="+encodeURIComponent("reply:w9-reply-confirmed"));
  await expect(page.getByRole("heading",{name:"Найденное сообщение",exact:true})).toBeVisible();
  await expect(page.getByText("W9D confirmed employee reply unique phrase",{exact:true})).toHaveCount(1);
  await expect(page.getByText("Отправка подтверждена источником",{exact:true})).toBeVisible();
  checkpoint("W9D Web Chat exact reply deep-link");
  await viewerPage.setViewportSize({width:390,height:844});
  await viewerPage.goto(base+"/#"+threadHash);
  await expect(viewerPage.getByText(webChatFixtureBody,{exact:true})).toBeVisible();
  await expect(viewerPage.getByText("Вложение · image/png",{exact:true})).toBeVisible();
  await expect(viewerPage.getByRole("button",{name:"Назначить сотрудника",exact:true})).toHaveCount(0);
  await viewerPage.reload();
  await expect(viewerPage.getByText("Запрошена передача сотруднику",{exact:true})).toBeVisible();
  await expect(viewerPage.getByRole("region",{name:"Связанные карточки клиентов",exact:true}).getByRole("link")).toHaveCount(accounts.length);
  await foreignPage.goto(base+"/#"+threadHash);
  await expect(foreignPage.getByText("Диалог недоступен по текущим правам.",{exact:true})).toBeVisible();
  await expect(foreignPage.getByText(webChatFixtureBody,{exact:true})).toHaveCount(0);
  await expect(foreignPage.getByRole("region",{name:"Связанные карточки клиентов",exact:true})).toHaveCount(0);
  await expect(foreignPage.getByText("Вложение · image/png",{exact:true})).toHaveCount(0);
  checkpoint("W9D Web Chat signed transcript, common Inbox, read receipt and mobile reload");
}
