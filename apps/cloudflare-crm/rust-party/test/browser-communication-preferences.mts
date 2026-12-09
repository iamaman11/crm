import assert from "node:assert/strict";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import type {BrowserSql} from "./browser-boundaries.mts";
import {matchesRpcPath} from "./browser-boundaries.mts";
import {CommunicationPreferencesService,PreferenceChannel as C,PreferenceMode as M} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Options={
  page:Page;viewerPage:Page;foreignPage:Page;base:string;tenantA:string;partyId:string;sql:BrowserSql;
  navigate:(hash:string,title:string)=>Promise<unknown>;reloadDocument:()=>Promise<unknown>;
  assertMutation:(response:Response,method:string)=>Promise<unknown>;checkpoint:(name:string)=>void;
};
export async function verifyBrowserCommunicationPreferences({page,viewerPage,foreignPage,base,tenantA,partyId,sql,navigate,reloadDocument,assertMutation,checkpoint}:Options){
  // Separate browser-created Party and telephony preference: no outbound
  // effects and no changes to the earlier SMS/Web Chat fixture decisions.
  const hash="telegram?partyId="+encodeURIComponent(partyId);
  const rpc=CommunicationPreferencesService.method;
  const rows=()=>sql("SELECT preference,include_support,timezone,quiet_start,quiet_end,daily_limit,version FROM crm_contact_preferences WHERE tenant=? AND party_id=? AND channel='telephony'",tenantA,partyId);
  const editor=(p:Page)=>p.getByRole("region",{name:"Правила общения с клиентом",exact:true});
  const open=async(p:Page,alreadyInbox=false)=>{
    if(!alreadyInbox)await p.getByRole("button",{name:"Общий Inbox",exact:true}).click();
    await expect(p.getByRole("heading",{name:"Общий Inbox",exact:true})).toBeVisible();
    const params=new URLSearchParams(new URL(p.url()).hash.split("?")[1]);
    assert.equal(params.get("channel"),"inbox");
    assert.equal(params.get("partyId"),partyId);
    await p.getByRole("button",{name:"Настройки общения с клиентом",exact:true}).click();
    const channel=p.getByRole("combobox",{name:"Канал общения",exact:true});
    await expect(channel).toHaveValue(String(C.TELEGRAM));
    await expect(editor(p)).toBeVisible();
    const selected=p.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(rpc.getContactPreferences)));
    await channel.selectOption({value:String(C.TELEPHONY)});
    await expect(channel).toHaveValue(String(C.TELEPHONY));
    await expect(editor(p)).toBeVisible();
    assert.equal((await selected).status(),200);
  };
  const save=()=>editor(page).getByRole("button",{name:"Сохранить правила общения",exact:true});
  const persist=async()=>{
    const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(rpc.saveContactPreferences))&&r.request().method()==="POST");
    await save().click();
    await assertMutation(await pending,rpc.saveContactPreferences.name);
  };
  const check=async(p:Page,mode:M,limit:string,support:boolean)=>{
    const region=editor(p);
    await expect(region.getByRole("combobox",{name:"Предпочтение канала",exact:true})).toHaveValue(String(mode));
    await expect(region.getByLabel("Максимум начатых отправок за последние 24 часа",{exact:true})).toHaveValue(limit);
    await expect(region.getByLabel("Тихие часы",{exact:true})).toBeChecked();
    await expect(region.getByLabel("Часовой пояс клиента",{exact:true})).toHaveValue("Europe/Warsaw");
    await expect(region.getByLabel("Начало тихих часов",{exact:true})).toHaveValue("22:30");
    await expect(region.getByLabel("Конец тихих часов",{exact:true})).toHaveValue("07:15");
    await expect(region.getByRole("checkbox",{name:"Применять ограничения также к ответам на входящие обращения",exact:true})).toBeChecked({checked:support});
  };
  assert.deepEqual(await rows(),[]);
  await navigate(hash,"Telegram");
  await open(page);
  checkpoint("W9D communication preferences exact channel selected and editor mounted");
  await expect(save()).toBeEnabled();
  const region=editor(page);
  await region.getByRole("combobox",{name:"Предпочтение канала",exact:true}).selectOption(String(M.PREFERRED));
  await region.getByLabel("Тихие часы",{exact:true}).check();
  await expect(save()).toBeDisabled();
  await region.getByLabel("Часовой пояс клиента",{exact:true}).fill("Europe/Warsaw");
  await region.getByLabel("Начало тихих часов",{exact:true}).fill("22:30");
  await region.getByLabel("Конец тихих часов",{exact:true}).fill("07:15");
  await region.getByLabel("Максимум начатых отправок за последние 24 часа",{exact:true}).fill("4");
  await expect(save()).toBeEnabled();
  checkpoint("W9D communication preferences overnight window and frequency form ready");
  await persist();
  await expect.poll(rows).toEqual([{preference:"preferred",include_support:0,timezone:"Europe/Warsaw",quiet_start:1350,quiet_end:435,daily_limit:4,version:1}]);
  await expect(region).toBeVisible();
  await expect(region.getByText("Индивидуальные настройки ещё не заданы.",{exact:true})).toHaveCount(0);
  checkpoint("W9D communication preferences first signed save and persisted state");
  await reloadDocument();
  await open(page,true);
  await check(page,M.PREFERRED,"4",false);
  checkpoint("W9D communication preferences desktop create and reload");
  await expect(save()).toBeEnabled();
  await region.getByRole("combobox",{name:"Предпочтение канала",exact:true}).selectOption(String(M.AVOID));
  await region.getByRole("checkbox",{name:"Применять ограничения также к ответам на входящие обращения",exact:true}).check();
  await region.getByLabel("Максимум начатых отправок за последние 24 часа",{exact:true}).fill("2");
  await persist();
  await expect.poll(rows).toEqual([{preference:"avoid",include_support:1,timezone:"Europe/Warsaw",quiet_start:1350,quiet_end:435,daily_limit:2,version:2}]);
  await reloadDocument();
  await open(page,true);
  await check(page,M.AVOID,"2",true);
  const audits=()=>sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND action='communications.preferences.save' AND subject_id=(SELECT preference_id FROM crm_contact_preferences WHERE tenant=? AND party_id=? AND channel='telephony')",tenantA,tenantA,partyId);
  assert.deepEqual(await audits(),[{n:2}]);
  await viewerPage.setViewportSize({width:390,height:844});
  await viewerPage.goto(base+"/#"+hash);
  await open(viewerPage);
  await check(viewerPage,M.AVOID,"2",true);
  await expect(editor(viewerPage).getByRole("combobox",{name:"Предпочтение канала",exact:true})).toBeDisabled();
  await expect(editor(viewerPage).getByRole("button",{name:"Сохранить правила общения",exact:true})).toHaveCount(0);
  await viewerPage.reload();
  await open(viewerPage,true);
  await check(viewerPage,M.AVOID,"2",true);
  await foreignPage.goto(base+"/#"+hash);
  await foreignPage.getByRole("button",{name:"Общий Inbox",exact:true}).click();
  const denied=foreignPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(rpc.getContactPreferences))&&r.request().method()==="POST");
  await foreignPage.getByRole("button",{name:"Настройки общения с клиентом",exact:true}).click();
  // Wait for the first (Telegram) read of the foreign Party before checking
  // the explicitly chosen telephony channel, so responses cannot be confused.
  assert.equal((await denied).status(),403);
  const deniedTelephony=foreignPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(rpc.getContactPreferences))&&r.request().method()==="POST");
  await foreignPage.getByRole("combobox",{name:"Канал общения",exact:true}).selectOption(String(C.TELEPHONY));
  assert.equal((await deniedTelephony).status(),403);
  await expect(editor(foreignPage)).toHaveCount(0);
  assert.deepEqual(await audits(),[{n:2}]);
  checkpoint("W9D communication preferences edit, mobile read-only, tenant denial, no read audit");
}
