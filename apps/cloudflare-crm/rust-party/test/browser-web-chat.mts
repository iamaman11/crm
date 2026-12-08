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
  await expect(page.getByText("Запрошена передача сотруднику",{exact:true})).toBeVisible();
  await expect(page.getByText("Приём сообщений остановлен. История сохранена.",{exact:true})).toBeVisible();
  await expect(page.getByText("Отправка подтверждена источником",{exact:true})).toBeVisible();
  await expect(page.getByText("Источник подтвердил отказ",{exact:true})).toBeVisible();
  await expect(page.getByText("Ответ отменён до отправки",{exact:true})).toHaveCount(2);
  await expect(page.getByRole("link",{name:/Manual Support /})).toBeVisible();
  await expect(page.getByRole("button",{name:"Поставить ответ в очередь",exact:true})).toHaveCount(0);
  const read=WebChatService.method.markWebChatThreadRead;
  const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(read))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Отметить прочитанным",exact:true}).click();
  await assertMutation(await pending,read.name);
  await expect(page.getByText("Нет непрочитанных сообщений",{exact:true})).toBeVisible();
  const caseLink=WebChatService.method.setWebChatCaseLink;
  const linkedCase=await page.getByRole("link",{name:/Manual Support /}).getAttribute("href");
  assert.ok(linkedCase);
  const clearing=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(caseLink))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Убрать связь с обращением",exact:true}).click();
  await assertMutation(await clearing,caseLink.name);
  await expect(page.getByText("Обращение не связано.",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Связать с обращением",exact:true}).click();
  await expect(page.getByRole("option",{name:/Manual Support /})).toBeAttached();
  const value=await page.getByRole("option",{name:/Manual Support /}).getAttribute("value");
  assert.ok(value);
  await page.getByLabel("Обращение клиента",{exact:true}).selectOption(value);
  const relinking=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(caseLink))&&r.request().method()==="POST");
  await page.getByRole("button",{name:"Сохранить связь с обращением",exact:true}).click();
  await assertMutation(await relinking,caseLink.name);
  await expect(page.getByRole("link",{name:/Manual Support /})).toHaveAttribute("href",linkedCase);
  await reloadDocument();
  await expect(page.getByText(webChatFixtureBody,{exact:true})).toBeVisible();
  await expect(page.getByText("Нет непрочитанных сообщений",{exact:true})).toBeVisible();

  await navigate("telegram","Telegram");
  await page.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  await page.getByLabel("Поиск по каналам",{exact:true}).fill(webChatFixtureLabel);
  await page.getByRole("button",{name:"Найти по каналам",exact:true}).click();
  await expect(page.getByRole("link",{name:new RegExp(webChatFixtureLabel+" · Web Chat")})).toHaveCount(2);
  // Exact reply deep-link: no duplicate bubble on the same timeline page.
  await page.goto(base+"/#"+threadHash+"&entry="+encodeURIComponent("reply:w9-reply-confirmed"));
  await expect(page.getByRole("heading",{name:"Найденное сообщение",exact:true})).toBeVisible();
  await expect(page.getByText("W9D confirmed employee reply unique phrase",{exact:true})).toHaveCount(1);
  await expect(page.getByText("Отправка подтверждена источником",{exact:true})).toBeVisible();
  await viewerPage.setViewportSize({width:390,height:844});
  await viewerPage.goto(base+"/#"+threadHash);
  await expect(viewerPage.getByText(webChatFixtureBody,{exact:true})).toBeVisible();
  await expect(viewerPage.getByRole("button",{name:"Назначить сотрудника",exact:true})).toHaveCount(0);
  await viewerPage.reload();
  await expect(viewerPage.getByText("Запрошена передача сотруднику",{exact:true})).toBeVisible();
  await foreignPage.goto(base+"/#"+threadHash);
  await expect(foreignPage.getByText("Диалог недоступен по текущим правам.",{exact:true})).toBeVisible();
  await expect(foreignPage.getByText(webChatFixtureBody,{exact:true})).toHaveCount(0);
  checkpoint("W9D Web Chat signed transcript, common Inbox, read receipt and mobile reload");
}
