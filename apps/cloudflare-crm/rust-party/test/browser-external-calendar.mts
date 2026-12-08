import assert from "node:assert/strict";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import type {BrowserSql} from "./browser-boundaries.mts";
import {matchesRpcPath} from "./browser-boundaries.mts";
import {ExternalCalendarService} from "../../../../packages/client/gen/crm/communications/v2/external_calendar_pb.js";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {calendarFixtureLabel,calendarFixtureSource} from "./external-calendar.mts";

type Options={
  page:Page;viewerPage:Page;foreignPage:Page;base:string;tenantA:string;sql:BrowserSql;
  navigate:(hash:string,title:string)=>Promise<unknown>;reloadDocument:()=>Promise<unknown>;
  assertMutation:(response:Response,method:string)=>Promise<unknown>;checkpoint:(name:string)=>void;
};

export async function verifyBrowserExternalCalendar({page,viewerPage,foreignPage,base,tenantA,sql,navigate,reloadDocument,assertMutation,checkpoint}:Options){
  const sourceHash="external-calendar?source="+encodeURIComponent(calendarFixtureSource);
  const eventHash=sourceHash+"&event=external-event-1";
  await navigate(sourceHash,"Внешний календарь");
  await expect(page.getByRole("link",{name:new RegExp(calendarFixtureLabel)})).toBeVisible();
  await page.getByRole("link",{name:/Отменённое событие · external-event-1/}).click();
  await expect(page.getByRole("heading",{name:"История наблюдений",exact:true})).toBeVisible();
  await expect(page.getByText("Конфликт — требуется сверка",{exact:true})).toHaveCount(2);
  await expect(page.getByText(/Europe\/Warsaw \(UTC\+02:00\)/).first()).toBeVisible();
  await expect(page.getByText(/Europe\/Warsaw \(UTC\+01:00\)/).first()).toBeVisible();
  await reloadDocument();
  await expect(page.getByRole("heading",{name:"История наблюдений",exact:true})).toBeVisible();
  await expect(page.getByText("Конфликт — требуется сверка",{exact:true})).toHaveCount(2);

  // Existing signed service mapping can be controlled from the native UI.
  await page.getByRole("button",{name:"Настройки источников",exact:true}).click();
  const control=page.getByRole("button",{name:"Разрешить приём наблюдений",exact:true});
  const method=ExternalCalendarService.method.setExternalCalendarSourceEnabled;
  const response=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
  await control.click();
  await assertMutation(await response,method.name);
  await expect(page.getByRole("button",{name:"Остановить приём наблюдений",exact:true})).toBeVisible();
  assert.deepEqual(await sql("SELECT enabled,version FROM crm_external_calendar_sources WHERE tenant=? AND source_id=?",tenantA,calendarFixtureSource),[{enabled:1,version:3}]);

  await viewerPage.setViewportSize({width:390,height:844});
  await viewerPage.goto(base+"/#"+eventHash);
  await expect(viewerPage.getByRole("heading",{name:"История наблюдений",exact:true})).toBeVisible();
  await expect(viewerPage.getByText("Конфликт — требуется сверка",{exact:true})).toHaveCount(2);
  await expect(viewerPage.getByRole("button",{name:"Настройки источников",exact:true})).toHaveCount(0);
  await viewerPage.reload();
  await expect(viewerPage.getByRole("heading",{name:"История наблюдений",exact:true})).toBeVisible();
  await foreignPage.goto(base+"/#"+eventHash);
  await expect(foreignPage.getByText("Нет подтверждённых наблюдений источника.",{exact:true})).toBeVisible();
  await expect(foreignPage.getByText("Конфликт — требуется сверка",{exact:true})).toHaveCount(0);
  checkpoint("W9D external calendar signed source control, revision history, DST, mobile reload and tenant isolation");
}
