import assert from "node:assert/strict";
import {expect} from "playwright/test";
import type {Locator, Page, Response} from "playwright";
import {AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {TaskService,TaskPriority} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {SlaService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {string} from "../../scripts/json-boundary.mts";
import type {BrowserSql} from "./browser-boundaries.mts";

type AutomationScenario = {
  adminIdentity:string;nativeCi:boolean;
  page: Page; sql: BrowserSql; tenantA: string; dealId: string; laterCall: string; runId: string;
  navigate: (hash: string, title: string) => Promise<void>;
  reloadDocument: () => Promise<unknown>;
  checkpoint: (label: string) => void;
  assertMutation: (response: Response, method: string, options?: {replay?: boolean}) => Promise<void>;
  runScheduled: (input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string;noRetry:boolean}>;
};
type AutomationMethod = typeof AutomationService.method.putAutomationRule |
  typeof AutomationService.method.saveAutomationDraft | typeof AutomationService.method.publishAutomationDraft |
  typeof AutomationService.method.decideAutomationApproval |
  typeof AutomationService.method.runInteractionAutomation |
  typeof AutomationService.method.cancelAutomationRun | typeof TaskService.method.createTask |
  typeof DealService.method.createDeal | typeof SlaService.method.saveBusinessCalendar |
  typeof MemberService.method.provisionMember | typeof MemberService.method.createTeam;

export async function verifyBrowserAutomation({page,sql,tenantA,dealId,laterCall,runId,navigate,
  reloadDocument,checkpoint,assertMutation,runScheduled,adminIdentity,nativeCi}: AutomationScenario) {
  const mutation=async(button: Locator,method: AutomationMethod,options?: {replay?: boolean})=>{
    const pending=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(method)
      && response.request().method()==="POST");
    await button.click();
    await assertMutation(await pending,method.name,options);
    await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
  };
   // Combined fixtures can place a target outside the first history page. Locate
   // the exact original generated Task through the existing typed search.
   const findRunByTask=async(taskId:string)=>{
     const search=page.getByRole("form",{name:"Поиск запуска",exact:true});
     await search.getByLabel("ID записи, события, задачи или запроса",{exact:true}).fill(taskId);
     await search.getByRole("button",{name:"Найти запуск",exact:true}).click();
   };
   // SK-08A: use the source link, original typed rule editor, and original Task
   // UI. No browser-created source ID or separate task mutation.
   let automationTeamId="";
   if(nativeCi){
     const teamName="Browser automation team "+runId;
     await navigate("team","Команда и распределение работы");
     await page.getByRole("button",{name:"Создать команду",exact:true}).click();
     await page.getByLabel("Название команды",{exact:true}).fill(teamName);
     const form=page.getByRole("form",{name:"Настройка команды"});
     await form.getByLabel("native-viewer@example.test",{exact:true}).check();
     await mutation(form.getByRole("button",{name:"Сохранить команду",exact:true}),MemberService.method.createTeam);
     automationTeamId=string((await sql("SELECT id FROM crm_access_teams WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,teamName))[0]?.id);
     assert.ok(automationTeamId);
   }
   const automationOwner=automationTeamId?"team:"+automationTeamId:"native-viewer@example.test";
   await navigate("sales/"+dealId,"Карточка сделки");
   const automationSource=page.getByRole("region",{name:"История взаимодействий "+dealId})
     .locator("ol li").filter({hasText:laterCall});
   const sourceLink=automationSource.getByRole("link",{name:"Правила для взаимодействия"});
   const sourceHref=await sourceLink.getAttribute("href");
   assert.ok(sourceHref);
   assert.ok(sourceHref.startsWith("#automation?interactionId="));
   const sourceId=string(new URLSearchParams(sourceHref.split("?")[1]).get("interactionId"));
   await sourceLink.click();
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   await expect(page.getByLabel("ID существующего взаимодействия")).toHaveValue(sourceId);
   await reloadDocument();
   await expect(page.getByLabel("ID существующего взаимодействия")).toHaveValue(sourceId);
   const autoTitle="Browser SK08A follow-up "+runId;
   await page.getByLabel("Название новой задачи",{exact:true}).fill(autoTitle);
   await page.getByLabel("Приоритет создаваемой задачи",{exact:true}).selectOption(String(TaskPriority.URGENT));
   await page.getByLabel("Назначить сотруднику или команде",{exact:true}).selectOption(automationOwner);
   await page.getByLabel("Срок после начала создания задачи (секунды; 0 — без срока)",{exact:true}).fill("3600");
   await page.getByLabel("Напоминание после начала создания задачи (секунды; 0 — без напоминания)",{exact:true}).fill("1800");
   await page.getByLabel("Активировать правило",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),AutomationService.method.putAutomationRule);
   const ruleRows=await sql("SELECT id,owner_team_id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,autoTitle);
   assert.equal(ruleRows.length,1);
   const autoRuleId=string(ruleRows[0]?.id);
   assert.equal(ruleRows[0]?.owner_team_id,automationTeamId);
   // Other browser scenarios may publish disabled fixtures in this tenant.
   // Operate on the exact rule confirmed by the original D1 readback.
   const exactRule=page.getByRole("region",{name:"Правило "+autoRuleId,exact:true});
   await expect(exactRule).toHaveCount(1);
   const executeButton=exactRule.getByRole("button",{name:"Выполнить для взаимодействия",exact:true});
   await expect(executeButton).toHaveCount(1);
   const preview=exactRule.getByRole("region",{name:"Симуляция правила",exact:true});
   await preview.getByRole("button",{name:"Симуляция правила",exact:true}).click();
   await expect(preview.getByLabel("Взаимодействие для симуляции")).toHaveValue(sourceId);
   await preview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
   await expect(preview.getByRole("status")).toContainText("Планируется создание задачи (не выполнено)");
   await expect(preview.getByRole("status")).toContainText("Срочный приоритет");
   if(automationTeamId)await expect(preview.getByRole("status")).toContainText("Команда: "+automationTeamId);
   await expect(preview.getByRole("status")).toContainText("Напоминание 1800 сек.");
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?",tenantA,autoRuleId))[0]?.n,0);
   await mutation(executeButton,AutomationService.method.runInteractionAutomation);
   const autoRun=(await sql("SELECT task_id,status,task_request_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND interaction_id=?",tenantA,autoRuleId,sourceId))[0];
   assert.ok(autoRun);
   const autoTaskId=string(autoRun.task_id);
   assert.equal(autoRun.status,"committed");
   if(automationTeamId)assert.equal((await sql("SELECT json_extract(state,'$.owner.team_id') AS owner FROM crm_activity_task_records WHERE tenant=? AND id=?",tenantA,autoTaskId))[0]?.owner,automationTeamId);
   assert.equal((await sql("SELECT json_extract(state,'$.priority') AS priority FROM crm_activity_task_records WHERE tenant=? AND id=?",tenantA,autoTaskId))[0]?.priority,"urgent");
   const reminderProof=(await sql("SELECT CAST(json_extract(state,'$.due_at_unix_nanos') AS TEXT) due,CAST(json_extract(state,'$.reminder_at_unix_nanos') AS TEXT) reminder FROM crm_activity_task_records WHERE tenant=? AND id=?",tenantA,autoTaskId))[0];
   assert.ok(reminderProof);
   assert.equal(BigInt(String(reminderProof.due))-BigInt(String(reminderProof.reminder)),1800_000_000_000n);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,autoTaskId))[0]?.n,1);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",tenantA,autoTaskId))[0]?.n,1);
   await page.getByRole("link",{name:"Открыть созданную задачу",exact:true}).waitFor();
   await mutation(executeButton,AutomationService.method.runInteractionAutomation,{replay:true});
   await page.getByRole("heading",{name:"Задача подтверждена",exact:true}).waitFor();
   await page.getByText("Попыток исполнения: 1 из 5",{exact:true}).waitFor();
   const historyFilter=page.getByRole("region",{name:"История автоматизации"});
   const actionRegion=historyFilter.getByRole("region",{name:"Действия запуска",exact:true});
   await expect(actionRegion).toContainText(autoTaskId);
   await expect(actionRegion).toContainText("Квитанция подтверждена: "+String(autoRun.task_request_id));
   await expect(actionRegion).toContainText("Действие подтверждено");
   await expect(actionRegion.getByRole("link",{name:"Открыть задачу действия",exact:true})).toHaveCount(1);
   const stepHistory=historyFilter.locator("details").filter({has:page.getByText("История шагов и попыток",{exact:true})});
   const stepSummary=stepHistory.getByText("История шагов и попыток",{exact:true});
   await expect(stepSummary).toHaveCount(1);
   await stepSummary.focus();
   await stepSummary.press("Enter");
   await expect(stepHistory.getByText(/Намерение сохранено ·/)).toBeVisible();
   await expect(stepHistory.getByText(/Действие подтверждено ·/)).toBeVisible();
   await stepSummary.press("Enter");
   await expect(stepHistory.getByText(/Действие подтверждено ·/)).not.toBeVisible();
   const proof=await sql("SELECT run_request_digest,requested_by FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?",tenantA,autoTaskId);
   assert.equal(proof.length,1);assert.match(String(proof[0]?.run_request_digest),/^[a-f0-9]{64}$/);
   await historyFilter.getByText("Доказательства исходного запуска",{exact:true}).click();
   await expect(historyFilter.getByText(String(proof[0]?.run_request_digest),{exact:true})).toBeVisible();
   await expect(historyFilter.getByText(String(proof[0]?.requested_by),{exact:true})).toBeVisible();
   const summary=historyFilter.getByRole("region",{name:"Сводка запусков"});
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("1");
   await expect(summary.getByText("Ошибок исполнения в истории",{exact:true}).locator("..").getByRole("definition")).toHaveText("0");
   await expect(summary.getByText("Подтверждено после ошибки",{exact:true}).locator("..").getByRole("definition")).toHaveText("0");
   const completion=await sql("SELECT completed_at_unix_millis-created_at_unix_millis AS elapsed FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?",tenantA,autoTaskId);
   await expect(summary.getByText("Максимальное время до подтверждения (мс)",{exact:true}).locator("..").getByRole("definition")).toHaveText(String(completion[0]?.elapsed));
   await expect(summary.getByText("Самый ранний незавершённый запуск",{exact:true}).locator("..").getByRole("definition")).toHaveText("—");
   const historyErrors=historyFilter.getByLabel("Только с ошибками в истории",{exact:true});
   await historyErrors.check();
   await expect(historyFilter.getByText("Запусков пока нет.",{exact:true})).toBeVisible();
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("0");
   await historyErrors.uncheck();
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   await historyFilter.getByLabel("Статус запуска").selectOption("3");
   await expect(historyFilter.getByText("Запусков пока нет.",{exact:true})).toBeVisible();
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("0");
   await historyFilter.getByLabel("Статус запуска").selectOption("2");
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   await historyFilter.getByLabel("Закреплённая версия правила").fill("2");
   await expect(historyFilter.getByText("Запусков пока нет.",{exact:true})).toBeVisible();
   await historyFilter.getByLabel("Закреплённая версия правила").fill("1");
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   await expect(summary.getByText("Подтверждено",{exact:true}).locator("..").getByRole("definition")).toHaveText("1");
   await historyFilter.getByLabel("Закреплённая версия правила").fill("");
   await historyFilter.getByLabel("Статус запуска").selectOption("0");
   const createdAt=await sql("SELECT created_at_unix_millis FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?",tenantA,autoTaskId);
   const createdDay=new Date(Number(createdAt[0]?.created_at_unix_millis)).toISOString().slice(0,10);
   const followingDay=new Date(Date.parse(createdDay+"T00:00:00Z")+86_400_000).toISOString().slice(0,10);
   const fromDate=historyFilter.getByLabel("Дата создания с (UTC)",{exact:true});
   const beforeDate=historyFilter.getByLabel("Дата создания до, не включая (UTC)",{exact:true});
   await fromDate.fill(createdDay);
   await beforeDate.fill(followingDay);
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("1");
   await fromDate.fill(followingDay);
   await expect(historyFilter.getByText("Выберите обе даты в правильном порядке.",{exact:true})).toBeVisible();
   await fromDate.fill("");
   await beforeDate.fill("");
   const searchRun=historyFilter.getByRole("form",{name:"Поиск запуска"});
   await searchRun.getByLabel("ID записи, события, задачи или запроса").fill(autoTaskId+"-absent");
   await searchRun.getByRole("button",{name:"Найти запуск",exact:true}).click();
   await expect(historyFilter.getByText("Запусков пока нет.",{exact:true})).toBeVisible();
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("0");
   await searchRun.getByLabel("ID записи, события, задачи или запроса").fill(autoTaskId);
   await searchRun.getByRole("button",{name:"Найти запуск",exact:true}).click();
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("1");
   await searchRun.getByRole("button",{name:"Сбросить поиск запуска",exact:true}).click();
   await expect(searchRun.getByLabel("ID записи, события, задачи или запроса")).toHaveValue("");
   checkpoint("W10 automation exact ID, status and pinned version filters");
   assert.equal(await page.getByRole("button",{name:"Отменить исходный запуск",exact:true}).count(),0);
   assert.equal(await page.getByRole("button",{name:"Восстановить исходный запуск",exact:true}).count(),0);
   await page.getByRole("button",{name:"Обновить историю",exact:true}).click();
   await page.getByRole("heading",{name:"Задача подтверждена",exact:true}).waitFor();
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_run_requests WHERE tenant=? AND rule_id=?",tenantA,autoRuleId))[0]?.n,2);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",tenantA,autoTaskId))[0]?.n,1);
   await searchRun.getByLabel("ID записи, события, задачи или запроса").fill(autoTaskId);
   await searchRun.getByRole("button",{name:"Найти запуск",exact:true}).click();
   await fromDate.fill(createdDay);
   await beforeDate.fill(followingDay);
   await historyFilter.getByRole("button",{name:"Сбросить",exact:true}).click();
   await expect(summary.getByRole("heading",{name:"Сводка по всем правилам и фильтрам",exact:true})).toBeVisible();
   await expect(summary.getByText("Всего запусков",{exact:true}).locator("..").getByRole("definition")).toHaveText("1");
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   checkpoint("W10 automation UTC period and cross-rule summary");
   // Reload intentionally resets local history filters. The unfiltered list is
   // bounded to 25 runs in ascending sequence order, not an exact run lookup.
   await reloadDocument();
   const earlierRuns=await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND seq<(SELECT seq FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?)",tenantA,tenantA,autoTaskId);
   console.info(JSON.stringify({event:"crm.browser-automation-history-page",earlierTenantRuns:Number(earlierRuns[0]?.n)}));
   await findRunByTask(autoTaskId);
   await expect(historyFilter.getByText("Правило: "+autoRuleId+" · Версия: 1",{exact:true})).toBeVisible();
   await expect(historyFilter.getByRole("heading",{name:"Задача подтверждена",exact:true})).toBeVisible();
   const autoTaskLink=historyFilter.getByRole("link",{name:"Открыть созданную задачу",exact:true});
   await expect(autoTaskLink).toHaveCount(1);
   await expect(autoTaskLink).toHaveAttribute("href","#tasks?"+new URLSearchParams({accountId:"",taskId:autoTaskId}).toString());
   await autoTaskLink.click();
   await page.getByText(autoTitle,{exact:true}).first().waitFor();
   checkpoint("SK-08A typed Interaction deep link, rule publication, original Task, D1 receipts and reload");

   // DealCreated is also autonomous: publish the rule, create a Deal, unload
   // the CRM document, and only then invoke the actual scheduled Worker.
   await navigate("automation","Автоматизация");
   // W10: compare a changed head with v1, restore through the normal CAS
   // editor, then clone as a new disabled rule. Original receipt stays exact.
   const publishedRule=page.getByRole("region",{name:"Правило "+autoRuleId,exact:true});
   const revisions=publishedRule.getByRole("region",{name:"Версии правила",exact:true});
   await publishedRule.getByRole("button",{name:"Редактировать",exact:true}).click();
   await page.getByLabel("Название новой задачи",{exact:true}).fill(autoTitle+" v2");
   const graph=page.getByRole("region",{name:"Схема процесса"});
   await expect(graph).toContainText(autoTitle+" v2");
   checkpoint("W10 automation rule editor opened and visual candidate visible");
   await graph.getByRole("button",{name:"Добавить ожидание",exact:true}).click();
   await expect(page.getByLabel("Ожидание до выполнения (секунды, 0 — сразу)",{exact:true})).toHaveValue("60");
   await page.getByLabel("Ожидание до выполнения (секунды, 0 — сразу)",{exact:true}).fill("0");
   checkpoint("W10 automation palette adds and removes wait");
   await graph.getByRole("button",{name:"Добавить ветвь условий",exact:true}).click();
   await graph.getByRole("button",{name:"Добавить ветвь условий",exact:true}).click();
   const groupOne=page.getByRole("group",{name:"Группа 1",exact:true});
   const groupTwo=page.getByRole("group",{name:"Группа 2",exact:true});
   await groupOne.getByLabel("Факт",{exact:true}).selectOption({label:"Версия источника"});
   await groupOne.getByLabel("Значение условия").fill("1");
   await groupTwo.getByLabel("Факт",{exact:true}).selectOption({label:"Версия источника"});
   await groupTwo.getByLabel("Значение условия").fill("2");
   await expect(graph.getByRole("list",{name:"Условия ветви 1",exact:true})).toContainText("Версия источника · Равно · 1");
   await graph.getByRole("button",{name:"Копировать ветвь 1",exact:true}).click();
   const groupThree=page.getByRole("group",{name:"Группа 3",exact:true});
   await expect(groupTwo.getByLabel("Значение условия")).toHaveValue("1");
   await expect(groupThree.getByLabel("Значение условия")).toHaveValue("2");
   await groupTwo.getByLabel("Значение условия").fill("3");
   await expect(groupOne.getByLabel("Значение условия")).toHaveValue("1");
   await expect(graph.getByRole("list",{name:"Условия ветви 2",exact:true})).toContainText("Версия источника · Равно · 3");
   await graph.getByRole("button",{name:"Удалить ветвь 2",exact:true}).click();
   await expect(groupThree).toHaveCount(0);
   await expect(groupTwo.getByLabel("Значение условия")).toHaveValue("2");
   await graph.getByRole("button",{name:"Переместить ветвь 2 раньше",exact:true}).click();
   await expect(groupOne.getByLabel("Значение условия")).toHaveValue("2");
   await graph.getByRole("group",{name:"Ветвь ИЛИ 1",exact:true}).dragTo(graph.getByRole("group",{name:"Ветвь ИЛИ 2",exact:true}));
   await expect(groupOne.getByLabel("Значение условия")).toHaveValue("1");
   await expect(groupTwo.getByLabel("Значение условия")).toHaveValue("2");
   checkpoint("W10 condition branch keyboard and pointer reorder");
   const structureBefore=await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId);
   // A representable but invalid business deadline must reach the Rust preview,
   // not be blocked by a second set of domain rules in the editor.
   const reminderField=page.getByLabel("Напоминание после начала создания задачи (секунды; 0 — без напоминания)",{exact:true});
   const originalReminder=await reminderField.inputValue();
   await reminderField.fill("31536001");
   const deniedPreview=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(AutomationService.method.previewAutomationDraft)
     &&response.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить структуру и зависимости",exact:true}).click();
   assert.equal((await deniedPreview).status(),400);
   await expect(page.getByRole("form",{name:"Редактирование правила"}).getByRole("alert")).toBeVisible();
   assert.deepEqual(await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId),structureBefore);
   await reminderField.fill(originalReminder);
   await page.getByRole("button",{name:"Проверить структуру и зависимости",exact:true}).click();
   await expect(page.getByRole("status",{name:"Результат проверки структуры"})).toContainText("Проверено без записи: версия 2");
   await expect(page.getByRole("status",{name:"Результат проверки структуры"})).toContainText(autoTitle+" v2");
   const dependencies=page.getByRole("region",{name:"Зависимости проверенной версии",exact:true});
   await expect(dependencies).toContainText("Activities v2 · создание задачи штатным владельцем");
   assert.deepEqual(await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId),structureBefore);
   await page.getByRole("button",{name:"Подготовить тест черновика",exact:true}).click();
   const draftPreview=page.getByRole("region",{name:"Симуляция черновика"});
   await draftPreview.getByLabel("Взаимодействие для симуляции").fill(sourceId);
   await draftPreview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
   await expect(draftPreview.getByRole("status")).toContainText(autoTitle+" v2");
   const trace=draftPreview.getByRole("region",{name:"Пошаговая трасса симуляции",exact:true});
   await expect(trace).toContainText("Шаг 1 из 4: Источник");
   await trace.getByRole("button",{name:"Следующий шаг",exact:true}).click();
   await expect(trace).toContainText("Версия источника · Равно · 1: Условия выполнены");
   await trace.getByRole("button",{name:"Следующий шаг",exact:true}).click();
   await expect(trace).toContainText("Версия источника · Равно · 2: Условия не выполнены");
   await trace.getByRole("button",{name:"Следующий шаг",exact:true}).click();
   await expect(trace).toContainText("Запланировано создание задачи: "+autoTitle+" v2");
   await expect(trace.getByRole("button",{name:"Следующий шаг",exact:true})).toBeDisabled();
   await trace.getByRole("button",{name:"Предыдущий шаг",exact:true}).click();
   await expect(trace).toContainText("Версия источника · Равно · 2: Условия не выполнены");
   checkpoint("W10 automation draft simulation and exact step-through trace matches candidate");
   await groupOne.getByLabel("Название задачи ветви",{exact:true}).fill("Alternative branch task");
   await groupOne.getByLabel("Приоритет задачи ветви",{exact:true}).selectOption("4");
   await groupOne.getByLabel("Срок задачи ветви (секунды)",{exact:true}).fill("7200");
   await expect(graph.getByRole("group",{name:"Ветвь ИЛИ 1",exact:true})).toContainText("Alternative branch task");
   await page.getByRole("button",{name:"Подготовить тест черновика",exact:true}).click();
   await draftPreview.getByLabel("Взаимодействие для симуляции").fill(sourceId);
   await draftPreview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
   await expect(draftPreview.getByRole("status")).toContainText("Alternative branch task");
   await expect(draftPreview.getByRole("status")).toContainText("7200");
   await draftPreview.getByRole("button",{name:"Добавить пробное действие",exact:true}).click();
   await draftPreview.getByLabel("Ключ действия",{exact:true}).fill("follow-up");
   await draftPreview.getByLabel("Название пробной задачи",{exact:true}).fill("Follow-up graph task");
   await draftPreview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
   await expect(draftPreview.getByRole("region",{name:"План пробного графа",exact:true})).toContainText("Follow-up graph task");
   await draftPreview.getByRole("button",{name:"Удалить пробное действие",exact:true}).click();
   await groupOne.getByLabel("Название задачи ветви",{exact:true}).fill("");
   await groupOne.getByLabel("Приоритет задачи ветви",{exact:true}).selectOption("0");
   await groupOne.getByLabel("Срок задачи ветви (секунды)",{exact:true}).fill("");
   checkpoint("W10 conditional Task action selected in read-only preview");
   // Exercise the new typed Interaction palette on the original real Call.
   await graph.getByRole("button",{name:"Добавить ветвь условий",exact:true}).click();
   await groupThree.getByLabel("Факт",{exact:true}).selectOption({label:"Тип взаимодействия"});
   await groupThree.getByLabel("Значение условия").selectOption("call");
   await expect(graph.getByRole("list",{name:"Условия ветви 3",exact:true})).toContainText("Тип взаимодействия · Равно · call");
   await groupThree.getByLabel("Факт",{exact:true}).selectOption({label:"Направление Telegram"});
   await groupThree.getByLabel("Значение условия").selectOption("inbound");
   await expect(groupThree).toContainText("Для взаимодействия без Telegram направление неизвестно.");
   await groupThree.getByLabel("Сравнение",{exact:true}).selectOption("5");
   await expect(groupThree.getByLabel("Значение условия")).toHaveCount(0);
   await expect(graph.getByRole("list",{name:"Условия ветви 3",exact:true})).toContainText("Направление Telegram · Отсутствует");
   await groupThree.getByLabel("Сравнение",{exact:true}).selectOption("6");
   await expect(graph.getByRole("list",{name:"Условия ветви 3",exact:true})).toContainText("Направление Telegram · Присутствует");
   await graph.getByRole("button",{name:"Удалить ветвь 3",exact:true}).click();
   await expect(groupThree).toHaveCount(0);
   checkpoint("W10 typed Interaction kind and optional Telegram direction palette");
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId))[0]?.version,1);
   await mutation(page.getByRole("button",{name:"Сохранить черновик",exact:true}),AutomationService.method.saveAutomationDraft);
   const draftRegion=page.getByRole("region",{name:"Черновик правила "+autoRuleId,exact:true});
   await expect(draftRegion).toContainText("Черновик: "+autoTitle+" v2");
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId))[0]?.version,1);
   const storedDraft=await sql("SELECT draft_version,base_version FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=?",tenantA,autoRuleId);
   assert.deepEqual(storedDraft.map(row=>[row.draft_version,row.base_version]),[[1,1]]);
   await reloadDocument();
   await expect(draftRegion).toContainText("Черновик: "+autoTitle+" v2");
   const draftCatalog=page.getByRole("region",{name:"Сохранённые черновики",exact:true});
   const draftSearch=draftCatalog.getByLabel("Поиск по ID или названию черновика",{exact:true});
   const draftBase=draftCatalog.getByLabel("Состояние основы черновика",{exact:true});
   await draftSearch.fill(autoTitle+" v2");
   await draftCatalog.getByRole("button",{name:"Найти черновик",exact:true}).click();
   await draftBase.selectOption("1");
   await expect(draftCatalog.locator('section[aria-label^="Черновик правила "]')).toHaveCount(1);
   await expect(draftRegion).toContainText("Основа не изменилась");
   await draftBase.selectOption("2");
   await expect(draftCatalog.getByText("Черновики не найдены",{exact:true})).toBeVisible();
   await expect(draftRegion).toHaveCount(0);
   await draftBase.selectOption("0");
   await draftCatalog.getByRole("button",{name:"Сбросить поиск черновика",exact:true}).click();
   await expect(draftRegion).toBeVisible();
   await draftRegion.getByRole("button",{name:"Открыть черновик",exact:true}).click();
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toHaveValue(autoTitle+" v2");
   await expect(groupOne.getByLabel("Значение условия")).toHaveValue("1");
   await expect(groupTwo.getByLabel("Значение условия")).toHaveValue("2");
   await page.getByLabel("Название новой задачи",{exact:true}).fill(autoTitle+" temporary");
   const savedGraph=page.getByRole("group",{name:"Граф черновика",exact:true});
   await savedGraph.getByRole("button",{name:"Добавить действие черновика",exact:true}).click();
   await savedGraph.getByLabel("Ключ действия",{exact:true}).fill("follow-up");
   await savedGraph.getByLabel("Название пробной задачи",{exact:true}).fill("Saved graph task");
   await savedGraph.getByLabel("Приоритет задачи ветви",{exact:true}).selectOption("4");
   await savedGraph.getByLabel("Срок задачи ветви (секунды)",{exact:true}).fill("7200");
   await savedGraph.getByLabel("Напоминание ветви (секунды; пусто — как в правиле, 0 — отключить)",{exact:true}).fill("3600");
   await mutation(page.getByRole("button",{name:"Сохранить черновик",exact:true}),AutomationService.method.saveAutomationDraft);
   await expect(draftRegion).toContainText("Черновик: "+autoTitle+" temporary");
   const beforeDraftHistory=await sql("SELECT draft_version,base_version,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenantA,autoRuleId);
   assert.deepEqual(beforeDraftHistory.map(row=>[row.draft_version,row.base_version]),[[1,1],[2,1]]);
   const savedGraphState=JSON.parse(String(beforeDraftHistory[1]?.state));
   assert.deepEqual(JSON.parse(savedGraphState.draft_actions_json),[{key:"follow-up",depends_on:["primary"],subject:"Saved graph task",priority:"urgent",due_after_seconds:7200,reminder_after_seconds:3600}]);
   await expect(draftRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true})).toBeEnabled();
   checkpoint("W10 supported two-Task draft is publishable");
   await reloadDocument();
   await draftRegion.getByRole("button",{name:"Открыть черновик",exact:true}).click();
   await expect(savedGraph.getByLabel("Ключ действия",{exact:true})).toHaveValue("follow-up");
   await expect(savedGraph.getByLabel("Название пробной задачи",{exact:true})).toHaveValue("Saved graph task");
   await expect(savedGraph.getByLabel("Приоритет задачи ветви",{exact:true})).toHaveValue("4");
   await expect(savedGraph.getByLabel("Срок задачи ветви (секунды)",{exact:true})).toHaveValue("7200");
   await expect(savedGraph.getByLabel("Напоминание ветви (секунды; пусто — как в правиле, 0 — отключить)",{exact:true})).toHaveValue("3600");
   const actionLinks=page.getByRole("region",{name:"Связи действий",exact:true});
   const followUpLink=actionLinks.getByRole("group",{name:"Действие графа 1",exact:true});
   await expect(followUpLink).toContainText("Saved graph task");
   await expect(followUpLink).toContainText("Напоминание: 3600 сек.");
   await expect(followUpLink.getByRole("list",{name:"Предшественники"})).toContainText("primary");
   checkpoint("W10 saved action priority, deadline, reminder and graph link survive reload");
   // A valid third Task is now publishable; preserve the saved draft history.
   await graph.getByRole("button",{name:"Добавить задачу в схему",exact:true}).click();
   const thirdAction=savedGraph.getByRole("group",{name:"2",exact:true});
   await thirdAction.getByLabel("Ключ действия",{exact:true}).fill("final-review");
   await thirdAction.getByLabel("Название пробной задачи",{exact:true}).fill("Final review task");
   const finalReviewLink=actionLinks.getByRole("group",{name:"Действие графа 2",exact:true});
   await finalReviewLink.getByRole("button",{name:"Удалить связь primary",exact:true}).click();
   await finalReviewLink.getByLabel("Добавить предшественника",{exact:true}).selectOption("follow-up");
   await expect(thirdAction.getByLabel("Зависимости (ключи через запятую)",{exact:true})).toHaveValue("follow-up");
   await finalReviewLink.getByRole("button",{name:"Удалить связь follow-up",exact:true}).click();
   await followUpLink.dragTo(finalReviewLink);
   await expect(thirdAction.getByLabel("Зависимости (ключи через запятую)",{exact:true})).toHaveValue("follow-up");
   await expect(finalReviewLink.getByRole("list",{name:"Предшественники"})).toContainText("follow-up");
   await mutation(page.getByRole("button",{name:"Сохранить черновик",exact:true}),AutomationService.method.saveAutomationDraft);
   await expect(draftRegion).toContainText("Черновик 3 · Основа 1");
   await expect(draftRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true})).toBeEnabled();
   const unsupportedDraftHistory=await sql("SELECT draft_version,base_version,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenantA,autoRuleId);
   assert.deepEqual(unsupportedDraftHistory.slice(0,2),beforeDraftHistory);
   assert.deepEqual(unsupportedDraftHistory.map(row=>[row.draft_version,row.base_version]),[[1,1],[2,1],[3,1]]);
   assert.deepEqual(JSON.parse(JSON.parse(String(unsupportedDraftHistory[2]?.state)).draft_actions_json).map((node:{key:string})=>node.key),["follow-up","final-review"]);
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId))[0]?.version,1);
   assert.deepEqual(JSON.parse(JSON.parse(String(unsupportedDraftHistory[2]?.state)).draft_actions_json).map((node:{depends_on:string[]})=>node.depends_on),[["primary"],["follow-up"]]);
   checkpoint("W10 keyboard and drag graph connection persisted in immutable draft");
   await draftRegion.getByRole("button",{name:"История черновика",exact:true}).click();
   const draftHistory=draftRegion.getByRole("region",{name:"История черновика"});
   await draftHistory.getByLabel("Номер сохранённого черновика",{exact:true}).fill("1");
   await expect(draftHistory).toContainText("Черновик 1 → последний 3");
   await expect(draftHistory).toContainText(autoTitle+" v2 → "+autoTitle+" temporary");
   await expect(draftHistory).toContainText("Saved graph task");
   assert.deepEqual(await sql("SELECT draft_version,base_version,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenantA,autoRuleId),unsupportedDraftHistory);
   await draftHistory.getByRole("button",{name:"Восстановить черновик в редакторе",exact:true}).click();
   await expect(savedGraph.getByLabel("Ключ действия",{exact:true})).toHaveCount(0);
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toHaveValue(autoTitle+" v2");
   await mutation(page.getByRole("button",{name:"Сохранить черновик",exact:true}),AutomationService.method.saveAutomationDraft);
   await expect(draftRegion).toContainText("Черновик: "+autoTitle+" v2");
   const restoredDraftHistory=await sql("SELECT draft_version,base_version,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenantA,autoRuleId);
   assert.deepEqual(restoredDraftHistory.slice(0,3),unsupportedDraftHistory);
   assert.deepEqual(restoredDraftHistory.map(row=>[row.draft_version,row.base_version]),[[1,1],[2,1],[3,1],[4,1]]);
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId))[0]?.version,1);
   checkpoint("W10 immutable draft history comparison and restore as new draft");
   await mutation(draftRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true}),AutomationService.method.publishAutomationDraft);
   assert.deepEqual((await sql("SELECT version,task_subject FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,autoRuleId)).map(row=>[row.version,row.task_subject]),[[2,autoTitle+" v2"]]);
   checkpoint("W10 saved draft publication receipt and D1 head v2");
   await expect(draftRegion).toContainText("Основа изменилась");
   await expect(draftRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true})).toBeDisabled();
   await draftSearch.fill(autoRuleId);
   await draftCatalog.getByRole("button",{name:"Найти черновик",exact:true}).click();
   await draftBase.selectOption("1");
   await expect(draftRegion).toHaveCount(0);
   await expect(draftCatalog.getByText("Черновики не найдены",{exact:true})).toBeVisible();
   await draftBase.selectOption("2");
   await expect(draftRegion).toContainText("Основа изменилась");
   await expect(draftRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true})).toBeDisabled();
   assert.deepEqual(await sql("SELECT draft_version,base_version,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND rule_id=? ORDER BY draft_version",tenantA,autoRuleId),restoredDraftHistory);
   await draftBase.selectOption("0");
   await draftCatalog.getByRole("button",{name:"Сбросить поиск черновика",exact:true}).click();
   checkpoint("W10 stale draft cannot publish twice; catalog search and base-state transitions preserve history");
   await expect(publishedRule.getByRole("heading",{name:autoTitle+" v2",exact:true})).toBeVisible();
   await expect(publishedRule).toContainText("Версия: 2");
   checkpoint("W10 exact published rule v2 readback");
   const compareButton=revisions.getByRole("button",{name:"Сравнить версии",exact:true});
   await expect(compareButton).toHaveCount(1);
   await expect(compareButton).toHaveAttribute("aria-expanded","false");
   checkpoint("W10 unique collapsed revision control for v2");
   await compareButton.click();
   await expect(revisions.getByRole("button",{name:"Скрыть сравнение",exact:true})).toHaveAttribute("aria-expanded","true");
   checkpoint("W10 revision comparison opened");
   await expect(revisions.getByLabel("Номер версии для сравнения")).toHaveValue("1");
   await expect(revisions).toContainText("Версия 1 → текущая 2");
   await expect(revisions).toContainText(autoTitle+" → "+autoTitle+" v2");
   checkpoint("W10 exact immutable v1/v2 comparison");
   await revisions.getByRole("button",{name:"Восстановить в редакторе",exact:true}).click();
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toHaveValue(autoTitle);
   await expect(page.getByLabel("Приоритет создаваемой задачи",{exact:true})).toHaveValue(String(TaskPriority.URGENT));
   await expect(page.getByLabel("Назначить сотруднику или команде",{exact:true})).toHaveValue(automationOwner);
   await expect(page.getByLabel("Напоминание после начала создания задачи (секунды; 0 — без напоминания)",{exact:true})).toHaveValue("1800");
   await mutation(page.getByRole("button",{name:"Сохранить новую версию",exact:true}),AutomationService.method.putAutomationRule);
   await expect(publishedRule.getByRole("heading",{name:autoTitle,exact:true})).toBeVisible();
   await expect(publishedRule).toContainText("Версия: 3");
   checkpoint("W10 original rule restored as v3");
   await revisions.getByRole("button",{name:"Сравнить версии",exact:true}).click();
   await revisions.getByLabel("Номер версии для сравнения").fill("1");
   await expect(revisions).toContainText("Настройки совпадают.");
   checkpoint("W10 exact v1/v3 rollback parity");
   await revisions.getByRole("button",{name:"Клонировать версию",exact:true}).click();
   await expect(page.getByLabel("Активировать правило",{exact:true})).not.toBeChecked();
   await expect(page.getByLabel("Приоритет создаваемой задачи",{exact:true})).toHaveValue(String(TaskPriority.URGENT));
   await expect(page.getByLabel("Назначить сотруднику или команде",{exact:true})).toHaveValue(automationOwner);
   await expect(page.getByLabel("Напоминание после начала создания задачи (секунды; 0 — без напоминания)",{exact:true})).toHaveValue("1800");
   await page.getByText("Повторно использовать действие",{exact:true}).click();
   await page.getByLabel("ID правила-шаблона",{exact:true}).fill(autoRuleId);
   await page.getByLabel("Версия правила-шаблона",{exact:true}).fill("1");
   await page.getByRole("button",{name:"Загрузить действие",exact:true}).click();
   await page.getByRole("button",{name:"Использовать действие",exact:true}).click();
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toBeDisabled();
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toHaveValue(autoTitle);
   await expect(page.getByLabel("Приоритет создаваемой задачи",{exact:true})).toHaveValue(String(TaskPriority.URGENT));
   await expect(page.getByLabel("Назначить сотруднику или команде",{exact:true})).toHaveValue(automationOwner);
   const templateAttempts=page.getByLabel("Число попыток (0 — стандартные 5)",{exact:true});
   const templateBackoff=page.getByLabel("Начальная задержка повтора (секунды, 0 — стандартные 5)",{exact:true});
   await expect(templateAttempts).toBeDisabled();
   await expect(templateBackoff).toBeDisabled();
   await page.getByRole("button",{name:"Отвязать шаблон",exact:true}).click();
   await expect(templateAttempts).toBeEnabled();
   await expect(templateBackoff).toBeEnabled();
   await expect(page.getByLabel("Название новой задачи",{exact:true})).toBeEnabled();
   await page.getByLabel("Название новой задачи",{exact:true}).fill(autoTitle+" clone");
   await page.getByText("Повторно использовать опубликованную группу",{exact:true}).click();
   await page.getByLabel("ID исходного правила",{exact:true}).fill(autoRuleId);
   await page.getByLabel("Версия исходного правила",{exact:true}).fill("2");
   await page.getByRole("button",{name:"Загрузить группы",exact:true}).click();
   await page.getByRole("button",{name:"Использовать группу 1",exact:true}).click();
   await expect(graph.getByRole("group",{name:"Ветвь ИЛИ 1",exact:true})).toContainText(autoRuleId+" · v2 · группа 1");
   await expect(groupOne.getByRole("button",{name:"Отвязать и редактировать",exact:true})).toBeVisible();
   await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),AutomationService.method.putAutomationRule);
   const history=await sql("SELECT version FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? ORDER BY version",tenantA,autoRuleId);
   assert.deepEqual(history.map(row=>row.version),[1,2,3]);
   const clone=await sql("SELECT id,version,enabled,owner_team_id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,autoTitle+" clone");
   assert.equal(clone.length,1);assert.notEqual(clone[0]?.id,autoRuleId);assert.equal(clone[0]?.version,1);assert.equal(clone[0]?.enabled,0);assert.equal(clone[0]?.owner_team_id,automationTeamId);
   const pinRows=await sql("SELECT conditions_json FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,String(clone[0]?.id));
   assert.deepEqual(JSON.parse(String(pinRows[0]?.conditions_json)).any_of[0].source,{rule_id:autoRuleId,version:2,group_number:1});
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,autoTaskId))[0]?.n,1);
   await reloadDocument();
   await expect(page.getByRole("region",{name:"Правила автоматизации"}).getByText(autoTitle+" clone",{exact:true})).toBeVisible();
   const cloneRegion=page.getByRole("region",{name:"Правило "+String(clone[0]?.id),exact:true});
   await cloneRegion.getByRole("button",{name:"Редактировать",exact:true}).click();
   await expect(graph.getByRole("group",{name:"Ветвь ИЛИ 1",exact:true})).toContainText(autoRuleId+" · v2 · группа 1");
   await groupOne.getByRole("button",{name:"Отвязать и редактировать",exact:true}).click();
   await expect(groupOne.getByLabel("Значение условия")).toHaveValue("1");
   await page.getByRole("button",{name:"Отмена",exact:true}).click();
   assert.deepEqual(await sql("SELECT conditions_json FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,String(clone[0]?.id)),pinRows);
   checkpoint("W10 automation immutable revision comparison, CAS restoration, pinned group clone and original receipt preserved");
   // Publish a status-only revision from a real card. The pinned reusable
   // predicate and all non-status fields remain unchanged in D1.
   const cloneId=String(clone[0]?.id);
   const lifecycle=cloneRegion.getByRole("region",{name:"Управление активностью правила"});
   const cloneDefinition=()=>sql("SELECT task_subject,assignee_email,owner_team_id,due_after_seconds,conditions_json,task_priority,reminder_after_seconds FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,cloneId);
   const beforeLifecycle=await cloneDefinition();
   await lifecycle.getByRole("button",{name:"Возобновить правило",exact:true}).click();
   await lifecycle.getByRole("button",{name:"Не изменять активность",exact:true}).click();
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,cloneId))[0]?.version,1);
   await lifecycle.getByRole("button",{name:"Возобновить правило",exact:true}).click();
   await mutation(lifecycle.getByRole("button",{name:"Подтвердить возобновление",exact:true}),AutomationService.method.putAutomationRule);
   await expect(cloneRegion).toContainText("Версия: 2");
   await expect(lifecycle.getByRole("button",{name:"Приостановить правило",exact:true})).toBeVisible();
   assert.deepEqual(await cloneDefinition(),beforeLifecycle);
   await lifecycle.getByRole("button",{name:"Приостановить правило",exact:true}).click();
   await mutation(lifecycle.getByRole("button",{name:"Подтвердить приостановку",exact:true}),AutomationService.method.putAutomationRule);
   await expect(cloneRegion).toContainText("Версия: 3");
   await expect(lifecycle.getByRole("button",{name:"Возобновить правило",exact:true})).toBeVisible();
   assert.deepEqual(await cloneDefinition(),beforeLifecycle);
   const cloneRevisions=await sql("SELECT version,json_extract(state,'$.enabled') AS enabled FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? ORDER BY version",tenantA,cloneId);
   assert.deepEqual(cloneRevisions.map(row=>[row.version,Number(row.enabled)]),[[1,0],[2,1],[3,0]]);
   await reloadDocument();
   await expect(cloneRegion).toContainText("Версия: 3");
   await expect(lifecycle.getByRole("button",{name:"Возобновить правило",exact:true})).toBeVisible();
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,autoTaskId))[0]?.n,1);
   checkpoint("W10 status-only publication suspend/resume CAS immutable versions and pinned definition");
   await lifecycle.getByRole("button",{name:"Вывести правило из эксплуатации",exact:true}).click();
   await lifecycle.getByRole("button",{name:"Не изменять активность",exact:true}).click();
   assert.equal((await sql("SELECT version FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,cloneId))[0]?.version,3);
   await lifecycle.getByRole("button",{name:"Вывести правило из эксплуатации",exact:true}).click();
   await mutation(lifecycle.getByRole("button",{name:"Подтвердить вывод из эксплуатации",exact:true}),AutomationService.method.putAutomationRule);
   await expect(cloneRegion).toContainText("Версия: 4");
   await expect(cloneRegion).toContainText("Выведено из эксплуатации");
   await expect(cloneRegion.getByRole("button",{name:"Редактировать",exact:true})).toHaveCount(0);
   await expect(cloneRegion.getByRole("button",{name:"Возобновить правило",exact:true})).toHaveCount(0);
   assert.deepEqual(await cloneDefinition(),beforeLifecycle);
   assert.deepEqual((await sql("SELECT version,json_extract(state,'$.enabled') AS enabled,COALESCE(json_extract(state,'$.retired'),0) AS retired FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? ORDER BY version",tenantA,cloneId)).map(row=>[row.version,Number(row.enabled),Number(row.retired)]),[[1,0,0],[2,1,0],[3,0,0],[4,0,1]]);
   await reloadDocument();
   await expect(cloneRegion).toContainText("Выведено из эксплуатации");
   const retiredRevisions=cloneRegion.getByRole("region",{name:"Версии правила",exact:true});
   await retiredRevisions.getByRole("button",{name:"Сравнить версии",exact:true}).click();
   await expect(retiredRevisions.getByRole("button",{name:"Клонировать версию",exact:true})).toBeVisible();
   await expect(retiredRevisions.getByRole("button",{name:"Восстановить в редакторе",exact:true})).toHaveCount(0);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,autoTaskId))[0]?.n,1);
   checkpoint("W10 terminal retirement confirmation, immutable revision, reload and clone-only recovery");
   const dealFollowupTitle="Browser Deal-created follow-up "+runId;
   await page.getByLabel("Событие запуска",{exact:true}).selectOption("3");
   await page.getByLabel("Название новой задачи",{exact:true}).fill(dealFollowupTitle);
   await page.getByLabel("Назначить сотруднику или команде",{exact:true})
     .selectOption("native-viewer@example.test");
   await page.getByLabel("Срок после начала создания задачи (секунды; 0 — без срока)",{exact:true}).fill("3600");
   await page.getByLabel("Активировать правило",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),
     AutomationService.method.putAutomationRule);
   // Let the post-mutation rule-list query settle before unmounting this screen;
   // an intentional AbortSignal cancellation must not be mistaken for a 5xx.
   await page.getByRole("region",{name:"Правила автоматизации"})
     .getByText(dealFollowupTitle,{exact:true}).waitFor();
   const dealRuleRow=(await sql(
     "SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",
     tenantA,dealFollowupTitle))[0];
   assert.ok(dealRuleRow);
   const dealRuleId=string(dealRuleRow.id);
   const sourceDeal=(await sql(
     "SELECT account_id,json_extract(state,'$.stage.pipeline_id') AS pipeline_id,"+
     "json_extract(state,'$.stage.stage_id') AS stage_id "+
     "FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,dealId))[0];
   assert.ok(sourceDeal);
   const accountId=string(sourceDeal.account_id);
   const accountName=string((await sql(
     "SELECT json_extract(state,'$.name') AS name FROM crm_account_records WHERE tenant=? AND id=?",
     tenantA,accountId))[0]?.name);
   const createdDealTitle="Browser Deal-created source "+runId;
   await navigate("sales","Сделки");
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(string(sourceDeal.pipeline_id));
   await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
   await page.getByLabel("Название сделки",{exact:true}).fill(createdDealTitle);
   const accountSearch=page.getByLabel("Поиск: Клиент",{exact:true});
   await accountSearch.fill(accountName);
   await accountSearch.press("Enter");
   const accountPicker=page.getByLabel("Клиент",{exact:true});
   await accountPicker.locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
   await accountPicker.selectOption(accountId);
   await page.getByLabel("Этап",{exact:true}).selectOption(string(sourceDeal.stage_id));
   await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),
     DealService.method.createDeal);
   const createdDeal=(await sql(
     "SELECT id,version FROM crm_sales_deal_records WHERE tenant=? AND json_extract(state,'$.name')=?",
     tenantA,createdDealTitle))[0];
   assert.ok(createdDeal);
   const createdDealId=string(createdDeal.id);
   assert.equal(createdDeal.version,1);
   const createdDealEvent=(await sql(
     "SELECT deal_version,action FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND action='created'",
     tenantA,createdDealId))[0];
   assert.ok(createdDealEvent);
   const dealReturnUrl=new URL(page.url());
   dealReturnUrl.hash="#automation";
   await page.goto("about:blank");
   const dealScheduled=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
   assert.equal(dealScheduled.outcome,"ok");
   assert.equal(dealScheduled.noRetry,false);
   await page.goto(dealReturnUrl.toString());
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   const dealSourceLabel="Источник: Сделка создана · ID: "+createdDealId+" · версия: 1";
   const dealRun=(await sql(
     "SELECT task_id,status,source_version FROM crm_activity_automation_runs "+
     "WHERE tenant=? AND rule_id=? AND source_type='deal_created' AND source_id=?",
     tenantA,dealRuleId,createdDealId))[0];
   assert.ok(dealRun);
   assert.equal(dealRun.status,"committed");
   assert.equal(dealRun.source_version,createdDealEvent.deal_version);
   const dealTaskId=string(dealRun.task_id);
   await findRunByTask(dealTaskId);
   await page.getByText(dealSourceLabel,{exact:true}).waitFor();
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     tenantA,dealTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     tenantA,dealTaskId))[0]?.n,1);
   await reloadDocument();
   await findRunByTask(dealTaskId);
   await page.getByText(dealSourceLabel,{exact:true}).waitFor();
   checkpoint("SK-08A.3 DealCreated Cron after browser unload, Task owner, D1 receipt and history reload");

   // SK-08A.3: publish an overdue-Task rule, create the source through the
   // original Deal→Task UI, unload the CRM page, and only then invoke the
   // actual scheduled Worker. History is read after the application reloads.
   await navigate("automation","Автоматизация");
   const overdueTitle="Browser overdue follow-up "+runId;
   await page.getByLabel("Событие запуска",{exact:true}).selectOption("2");
   await page.getByLabel("Порог просрочки (секунды после срока)",{exact:true}).fill("15");
   await page.getByRole("button",{name:"Добавить группу ИЛИ",exact:true}).click();
   const overdueCondition=page.getByRole("group",{name:"Группа 1",exact:true});
   await overdueCondition.getByLabel("Факт",{exact:true}).selectOption({label:"Приоритет исходной задачи"});
   await overdueCondition.getByLabel("Значение условия",{exact:true}).selectOption("normal");
   await expect(page.getByRole("region",{name:"Схема процесса"})).toContainText("Приоритет исходной задачи · Равно · normal");
   await overdueCondition.getByRole("button",{name:"Добавить И",exact:true}).click();
   await overdueCondition.getByLabel("Факт",{exact:true}).nth(1).selectOption({label:"Напоминание исходной задачи настроено"});
   await overdueCondition.getByLabel("Сравнение",{exact:true}).nth(1).selectOption({label:"Ложь"});
   await expect(page.getByRole("region",{name:"Схема процесса"})).toContainText("Напоминание исходной задачи настроено · Ложь");
   await page.getByLabel("Название новой задачи",{exact:true}).fill(overdueTitle);
   await page.getByLabel("Назначить сотруднику или команде",{exact:true})
     .selectOption("native-viewer@example.test");
   await page.getByLabel("Срок после начала создания задачи (секунды; 0 — без срока)",{exact:true}).fill("0");
   await page.getByLabel("Активировать правило",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),
     AutomationService.method.putAutomationRule);
   const overdueRuleRow=(await sql(
     "SELECT id,overdue_grace_seconds FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",
     tenantA,overdueTitle))[0];
   assert.ok(overdueRuleRow);
   assert.equal(overdueRuleRow.overdue_grace_seconds,15);
   const overdueRuleId=string(overdueRuleRow.id);
   // Do not unmount Automation while its post-publication list query is pending.
   await page.getByRole("region",{name:"Правила автоматизации"})
     .getByText(overdueTitle,{exact:true}).waitFor();

   await navigate("sales/"+dealId,"Карточка сделки");
   await page.getByRole("link",{name:"Задачи этой сделки",exact:true}).click();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Новая задача сделки",exact:true}).click();
   const overdueForm=page.getByRole("dialog");
   const sourceTitle="Browser overdue source "+runId;
   await overdueForm.getByLabel("Тема задачи",{exact:true}).fill(sourceTitle);
   await overdueForm.getByLabel("Приоритет",{exact:true}).selectOption(String(TaskPriority.NORMAL));
   // The browser context uses UTC regardless of the Node host timezone.
   const dueInBrowserZone=new Date(Date.now()-120_000).toISOString().slice(0,16);
   await overdueForm.getByLabel("Срок",{exact:true}).fill(dueInBrowserZone);
   await mutation(overdueForm.getByRole("button",{name:"Создать задачу",exact:true}),
     TaskService.method.createTask);
   const sourceRow=(await sql(
     "SELECT id,version,CAST(json_extract(state,'$.due_at_unix_nanos') AS TEXT) due_at_nanos "+
     "FROM crm_activity_task_records WHERE tenant=? AND json_extract(state,'$.subject')=?",
     tenantA,sourceTitle))[0];
   assert.ok(sourceRow);
   const sourceTaskId=string(sourceRow.id);
   assert.equal(sourceRow.version,1);
   assert.equal(sourceRow.due_at_nanos,(BigInt(Date.parse(dueInBrowserZone+"Z"))*1_000_000n).toString());
   await navigate("automation","Автоматизация");
   const overdueCard=page.getByRole("region",{name:"Правило "+overdueRuleId,exact:true});
   const overduePreview=overdueCard.getByRole("region",{name:"Симуляция правила",exact:true});
   await overduePreview.getByRole("button",{name:"Симуляция правила",exact:true}).click();
   await overduePreview.getByLabel("ID задачи",{exact:true}).fill(sourceTaskId);
   await overduePreview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
   await expect(overduePreview.getByRole("status")).toContainText("Планируется создание задачи (не выполнено)");
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?",tenantA,overdueRuleId,sourceTaskId))[0]?.n,0);

   const returnUrl=new URL(page.url());
   returnUrl.hash="#automation";
   await page.goto("about:blank");
   const scheduled=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+60_000)});
   assert.equal(scheduled.outcome,"ok");
   await page.goto(returnUrl.toString());
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   const sourceLabel="Источник: Задача просрочена · ID: "+sourceTaskId+" · версия: 1";
   const overdueRun=(await sql(
     "SELECT task_id,status,source_version FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     tenantA,overdueRuleId,sourceTaskId))[0];
   assert.ok(overdueRun);
   assert.equal(overdueRun.status,"committed");
   assert.equal(overdueRun.source_version,1);
   const generatedTaskId=string(overdueRun.task_id);
   await findRunByTask(generatedTaskId);
   await page.getByText(sourceLabel,{exact:true}).waitFor();
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
     tenantA,generatedTaskId))[0]?.n,1);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",
     tenantA,generatedTaskId))[0]?.n,1);
   await reloadDocument();
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   await findRunByTask(generatedTaskId);
   await page.getByText(sourceLabel,{exact:true}).waitFor();
   await expect(overdueCard.getByText("Порог просрочки (секунды после срока): 15",{exact:true})).toBeVisible();
   checkpoint("SK-08A.3 real Cron after CRM UI unload, pinned overdue threshold, D1 receipt and history reload");

   // A second source is intentionally made to fail at the Task INSERT. The
   // pending run remains cancellable, and a later Cron tick cannot cross it.
   const cancelSourceTitle="Browser overdue cancellation source "+runId;
   await navigate("sales/"+dealId,"Карточка сделки");
   await page.getByRole("link",{name:"Задачи этой сделки",exact:true}).click();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Новая задача сделки",exact:true}).click();
   const cancelForm=page.getByRole("dialog");
   await cancelForm.getByLabel("Тема задачи",{exact:true}).fill(cancelSourceTitle);
   await cancelForm.getByLabel("Приоритет",{exact:true}).selectOption(String(TaskPriority.NORMAL));
   await cancelForm.getByLabel("Срок",{exact:true}).fill(dueInBrowserZone);
   await mutation(cancelForm.getByRole("button",{name:"Создать задачу",exact:true}),
     TaskService.method.createTask);
   const cancelSourceRow=(await sql(
     "SELECT id FROM crm_activity_task_records WHERE tenant=? AND json_extract(state,'$.subject')=?",
     tenantA,cancelSourceTitle))[0];
   assert.ok(cancelSourceRow);
   const cancelSourceId=string(cancelSourceRow.id);
   await sql("CREATE TRIGGER fixture_browser_fail_automation_task BEFORE INSERT ON crm_activity_task_records "+
     "WHEN NEW.id LIKE 'automation-%' BEGIN SELECT RAISE(ABORT,'fixture browser Automation Task blocked'); END;");
   const cancelReturnUrl=new URL(page.url());
   cancelReturnUrl.hash="#automation";
   await page.goto("about:blank");
   try { await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()}); }
   finally { await sql("DROP TRIGGER fixture_browser_fail_automation_task"); }
   const pendingCancellation=(await sql(
     "SELECT task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     tenantA,overdueRuleId,cancelSourceId))[0];
   assert.ok(pendingCancellation,"Original pending overdue run must exist before UI lookup");
   const pendingTaskId=string(pendingCancellation.task_id);
   await page.goto(cancelReturnUrl.toString());
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   await findRunByTask(pendingTaskId);
   await page.getByText("Источник: Задача просрочена · ID: "+cancelSourceId+" · версия: 1",
     {exact:true}).waitFor();
   await page.getByText(/Причина последней попытки:/).waitFor();
   const cancelButton=page.getByRole("button",{name:"Отменить исходный запуск",exact:true});
   await expect(cancelButton).toHaveCount(1);
   await mutation(cancelButton,AutomationService.method.cancelAutomationRun);
   await page.getByText("Запуск отменён",{exact:true}).waitFor();
   await page.goto("about:blank");
   await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
   const cancelledSourceRun=(await sql(
     "SELECT task_id,cancel_request_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_type='task_overdue' AND source_id=?",
     tenantA,overdueRuleId,cancelSourceId))[0];
   assert.ok(cancelledSourceRun?.cancel_request_id);
   assert.equal((await sql(
     "SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
     tenantA,string(cancelledSourceRun.task_id)))[0]?.n,0);
   // Restore the UI after the autonomous Cron tick and verify cancellation
   // remains visible after a fresh document load.
   await page.goto(cancelReturnUrl.toString());
   await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
   await findRunByTask(pendingTaskId);
   await page.getByText("Источник: Задача просрочена · ID: "+cancelSourceId+" · версия: 1",
     {exact:true}).waitFor();
   await page.getByText("Запуск отменён",{exact:true}).waitFor();
   await page.getByRole("button",{name:"Сбросить поиск запуска",exact:true}).click();
   checkpoint("SK-08A.3 operator cancellation fences an autonomous pending Task after browser unload");

   if(nativeCi&&!adminIdentity.startsWith("service:")){
     // Create the actual calendar through the existing Support UI and typed
     // owner, then select its immutable revision in Automation.
     const calendarId="w8-browser-calendar-"+runId;
     await navigate("service","Обращения");
     await page.getByRole("button",{name:"Новый календарь",exact:true}).click();
     await page.getByLabel("ID календаря",{exact:true}).fill(calendarId);
     await page.getByLabel("Часовой пояс IANA",{exact:true}).fill("UTC");
     for(const day of ["Понедельник","Вторник","Среда","Четверг","Пятница","Суббота","Воскресенье"])
       await page.getByLabel(day,{exact:true}).fill("00:00-24:00");
     await mutation(page.getByRole("button",{name:"Сохранить версию календаря",exact:true}),SlaService.method.saveBusinessCalendar);
     await navigate("automation","Автоматизация");
     const approvalTitle="Browser F2 approval "+runId;
     await page.getByLabel("Событие запуска",{exact:true}).selectOption("3");
     await page.getByLabel("Название новой задачи",{exact:true}).fill(approvalTitle);
     await page.getByLabel("Назначить сотруднику или команде",{exact:true}).selectOption("native-viewer@example.test");
     await page.getByLabel("Режим согласования",{exact:true}).selectOption("1");
     await page.getByLabel("Первый согласующий",{exact:true}).selectOption(adminIdentity);
     await page.getByLabel("Ожидание до выполнения (секунды, 0 — сразу)",{exact:true}).fill("120");
     const calendarPicker=page.getByLabel("Рабочий календарь ожидания",{exact:true});
     await calendarPicker.locator("option").filter({hasText:calendarId+" · UTC · v1"}).waitFor({state:"attached"});
     await calendarPicker.selectOption(JSON.stringify([calendarId,"1"]));
     await page.getByRole("button",{name:"Добавить группу ИЛИ",exact:true}).click();
     await page.getByLabel("Факт",{exact:true}).selectOption("3");
     await page.getByLabel("Сравнение",{exact:true}).selectOption("3");
     await page.getByLabel("Значение условия",{exact:true}).fill("1");
     await page.getByLabel("Активировать правило",{exact:true}).check();
     await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),AutomationService.method.putAutomationRule);
     const approvalRuleId=string((await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,approvalTitle))[0]?.id);
     await page.getByRole("region",{name:"Правила автоматизации"}).getByText(approvalTitle,{exact:true}).waitFor();
     await reloadDocument();
     await page.getByText("Ожидание до выполнения: 120 сек. · Рабочий календарь "+calendarId+" · Версия 1",{exact:true}).waitFor();
     assert.equal((await sql("SELECT wait_calendar_id FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenantA,approvalRuleId))[0]?.wait_calendar_id,calendarId);
     const approvalDealTitle="Browser F2 source "+runId;
     await navigate("sales","Сделки");
     await page.getByLabel("Воронка продаж",{exact:true}).selectOption(string(sourceDeal.pipeline_id));
     await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
     await page.getByLabel("Название сделки",{exact:true}).fill(approvalDealTitle);
     await page.getByLabel("Поиск: Клиент",{exact:true}).fill(accountName);
     await page.getByLabel("Поиск: Клиент",{exact:true}).press("Enter");
     await page.getByLabel("Клиент",{exact:true}).locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
     await page.getByLabel("Клиент",{exact:true}).selectOption(accountId);
     await page.getByLabel("Этап",{exact:true}).selectOption(string(sourceDeal.stage_id));
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.createDeal);
     const approvalDealId=string((await sql("SELECT id FROM crm_sales_deal_records WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,approvalDealTitle))[0]?.id);
     await page.goto("about:blank");await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+60_000)});
     const claimed=(await sql("SELECT task_id,condition_outcome,wait_until_unix_millis FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND source_id=?",tenantA,approvalRuleId,approvalDealId))[0];
     assert.ok(claimed);const approvalTaskId=string(claimed.task_id);
     assert.equal(claimed.condition_outcome,"matched");
     const waitUntil=Number(claimed.wait_until_unix_millis);assert.ok(waitUntil>Date.now());
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,approvalTaskId))[0]?.n,0);
     const approvalHistory=page.getByRole("region",{name:"История автоматизации"});
     const approvalRunLabel=approvalHistory.getByText("Правило: "+approvalRuleId+" · Версия: 1",{exact:true});
     const findApprovalRun=async()=>{
       await findRunByTask(approvalTaskId);
       await approvalRunLabel.waitFor();
     };
     await page.goto(dealReturnUrl.toString());
     await findApprovalRun();
     await approvalRunLabel.locator("..").getByRole("button",{name:"Одобрить запуск",exact:true}).waitFor();
     await reloadDocument();
     await findApprovalRun();
     const approvalQueue=approvalHistory.getByLabel("Ожидают моего согласования",{exact:true});
     const pendingQueueResponse=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(AutomationService.method.listAutomationRuns)
       && response.request().method()==="POST");
     await approvalQueue.check();
     assert.equal((await pendingQueueResponse).status(),200);
     await expect(approvalRunLabel.locator("..").getByRole("button",{name:"Одобрить запуск",exact:true})).toBeVisible();
     await approvalQueue.uncheck();
     await navigate("automation?"+new URLSearchParams({ruleId:approvalRuleId,sourceId:approvalDealId,sourceType:String(AutomationTrigger.DEAL_CREATED),ruleVersion:"1"}).toString(),"Автоматизация");
     await expect(page.getByText("Открыт точный исходный запуск.",{exact:false})).toBeVisible();
     await expect(page.getByRole("region",{name:"История автоматизации"}).getByText("Правило: "+approvalRuleId+" · Версия: 1",{exact:true})).toBeVisible();
     await reloadDocument();
     await expect(page.getByRole("button",{name:"Одобрить запуск",exact:true})).toBeVisible();
     await mutation(page.getByRole("button",{name:"Одобрить запуск",exact:true}),AutomationService.method.decideAutomationApproval);
     await expect(page.getByRole("button",{name:"Одобрить запуск",exact:true})).toHaveCount(0);
     await page.getByText("Готово к исполнению",{exact:true}).waitFor();
     await reloadDocument();await page.getByText("Готово к исполнению",{exact:true}).waitFor();
     await page.getByRole("heading",{name:"Ожидает срока",exact:true}).waitFor();
     // Exact-link approval must also disappear from the original filtered queue.
     await page.goto(dealReturnUrl.toString());
     await findApprovalRun();
     await page.getByText("Готово к исполнению",{exact:true}).waitFor();
     const queueResponse=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(AutomationService.method.listAutomationRuns)
       && response.request().method()==="POST");
     await approvalQueue.check();
     assert.equal((await queueResponse).status(),200);
     await expect(page.getByRole("region",{name:"История автоматизации"}).getByText("Правило: "+approvalRuleId+" · Версия: 1",{exact:true})).toHaveCount(0);
     await approvalQueue.uncheck();
     await page.getByText("Готово к исполнению",{exact:true}).waitFor();
     await page.goto("about:blank");
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(waitUntil-1)});
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,approvalTaskId))[0]?.n,0);
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(waitUntil)});
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(waitUntil+1)});
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,approvalTaskId))[0]?.n,1);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activities.automation.approval.approve'",tenantA,approvalTaskId))[0]?.n,1);
     await page.goto(dealReturnUrl.toString());
     await page.getByRole("heading",{name:"Автоматизация",exact:true}).waitFor();
     await findApprovalRun();
     await page.getByText(/Ожидание завершено/).first().waitFor();
     await page.getByText("Рабочий календарь ожидания: "+calendarId+" · Версия 1",{exact:true}).first().waitFor();
     const runDefinition=page.getByText("Правило: "+approvalRuleId+" · Версия: 1",{exact:true}).locator("..");
     await runDefinition.getByRole("button",{name:"Показать версию правила",exact:true}).click();
     const publishedDefinition=runDefinition.getByRole("region",{name:"Закреплённая версия правила"});
     await publishedDefinition.getByRole("heading",{name:"Опубликованная версия 1",exact:true}).waitFor();
     await publishedDefinition.getByText("Название задачи: "+approvalTitle,{exact:true}).waitFor();
     await publishedDefinition.getByText("Календарь: "+calendarId+" · v1",{exact:true}).waitFor();
     await reloadDocument();
     await findApprovalRun();
     await runDefinition.getByRole("button",{name:"Показать версию правила",exact:true}).click();
     await publishedDefinition.getByText("Название задачи: "+approvalTitle,{exact:true}).waitFor();
     await runDefinition.getByText("Результаты проверки условий",{exact:true}).click();
     await runDefinition.getByText("Условие 1: Выполнено",{exact:true}).waitFor();
     checkpoint("W8C immutable predicate evidence after reload");
     checkpoint("W8C immutable published rule inspection after reload");
     checkpoint("W8C typed condition, signed approval, pinned Support calendar, durable independent wait, reload, closed browser Cron and exactly one original Task receipt");
     await navigate("automation","Автоматизация");
     const desktopViewport=page.viewportSize();
     assert.ok(desktopViewport);
     await page.setViewportSize({width:390,height:844});
     const assertMobileLayout=async()=>{
       await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
     };
     const timerTitle="Browser W8 calendar timer "+runId;
     const start=Date.now()+180_000;
     const stamp=new Date(start).toISOString();
     await page.getByLabel("Событие запуска",{exact:true}).selectOption("8");
     await page.getByLabel("Название новой задачи",{exact:true}).fill(timerTitle);
     await page.getByLabel("Назначить сотруднику или команде",{exact:true}).selectOption("native-viewer@example.test");
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).fill(accountName);
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).press("Enter");
     await page.getByLabel("Клиент для расписания",{exact:true}).locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
     await page.getByLabel("Клиент для расписания",{exact:true}).selectOption(accountId);
     await page.getByLabel("Первый срок UTC (ISO, с Z)",{exact:true}).fill(stamp);
     await page.getByLabel("Тип повторения",{exact:true}).selectOption("1");
     await page.getByLabel("Календарный интервал",{exact:true}).fill("1");
     await page.getByLabel("Количество дат",{exact:true}).fill("2");
     await page.getByRole("button",{name:"Добавить группу ИЛИ",exact:true}).click();
     const accountCondition=page.getByLabel("Клиент условия",{exact:true});
     await page.getByLabel("Поиск: Клиент условия",{exact:true}).fill(accountName);
     await page.getByLabel("Поиск: Клиент условия",{exact:true}).press("Enter");
     await accountCondition.locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
     await accountCondition.selectOption(accountId);
     await expect(accountCondition.locator("option:checked")).toHaveText(accountName);
     await expect(page.getByLabel("Клиент для расписания",{exact:true}).locator("option:checked")).toHaveText(accountName);
     await assertMobileLayout();
     const mobileForm=page.getByRole("form",{name:"Новое правило"});
     assert.ok(await mobileForm.evaluate(element=>element.getBoundingClientRect().width<=window.innerWidth+1));
     await page.getByLabel("Активировать правило",{exact:true}).check();
     await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),AutomationService.method.putAutomationRule);
     const timerRuleId=string((await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,timerTitle))[0]?.id);
     const description="Клиент: "+accountId+" · Первый срок UTC: "+stamp+" · Календарь UTC: дни · Интервал 1 · Количество 2";
     await page.getByRole("region",{name:"Правила автоматизации"}).getByText(description,{exact:true}).waitFor();
     await page.goto("about:blank");
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start-1)});
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?",tenantA,timerRuleId))[0]?.n,0);
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start)});
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start)});
     const timerRun=(await sql("SELECT task_id,status,condition_outcome FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?",tenantA,timerRuleId))[0];
     assert.ok(timerRun);assert.equal(timerRun.status,"committed");assert.equal(timerRun.condition_outcome,"matched");
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,string(timerRun.task_id)))[0]?.n,1);
     await page.goto(dealReturnUrl.toString());
     // Combined history is paged by ascending sequence. The newly committed
     // run is not guaranteed to be on the first 25 rows.
     const timerTaskId=string(timerRun.task_id);
     await findRunByTask(timerTaskId);
     const timerDefinition=page.getByRole("region",{name:"История автоматизации"}).getByText("Правило: "+timerRuleId+" · Версия: 1",{exact:true}).locator("..");
     await timerDefinition.getByText("Такт UTC: "+stamp,{exact:true}).waitFor();
     await reloadDocument();
     await findRunByTask(timerTaskId);
     await timerDefinition.getByText("Такт UTC: "+stamp,{exact:true}).waitFor();
     await timerDefinition.getByRole("button",{name:"Показать версию правила",exact:true}).click();
     await timerDefinition.getByRole("region",{name:"Закреплённая версия правила"}).getByText(description,{exact:true}).waitFor();
     await timerDefinition.getByText("Результаты проверки условий",{exact:true}).click();
     await timerDefinition.getByText("Условие 1: Выполнено",{exact:true}).waitFor();
     await assertMobileLayout();
     checkpoint("W8C mobile Automation 390px: named Account destination and condition, published rule, closed UI timer, one receipt and immutable history after reload; no viewport overflow");
     await page.setViewportSize(desktopViewport);
     // Select a real existing Task by name, pin the same owner revision for
     // two actions, and execute the saved graph with the UI closed.
     await navigate("automation","Автоматизация");
     const selectedTitle="Browser selected Task "+runId;
     const selectedStart=Date.now()+180_000;
     const selectedTaskId=string(timerRun.task_id);
     await page.getByLabel("Событие запуска",{exact:true}).selectOption("8");
     await page.getByLabel("Создавать основную задачу",{exact:true}).uncheck();
     await page.getByLabel("Название процесса",{exact:true}).fill(selectedTitle);
     await page.getByLabel("Назначить сотруднику или команде",{exact:true}).selectOption("native-viewer@example.test");
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).fill(accountName);
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).press("Enter");
     await page.getByLabel("Клиент для расписания",{exact:true}).selectOption(accountId);
     await page.getByLabel("Первый срок UTC (ISO, с Z)",{exact:true}).fill(new Date(selectedStart).toISOString());
     const selectedGraph=page.getByRole("group",{name:"Граф черновика",exact:true});
     const addSelected=async(number:string,kind:string,key:string,dependencies:string)=>{
       await selectedGraph.getByRole("button",{name:"Добавить действие черновика",exact:true}).click();
       const node=selectedGraph.getByRole("group",{name:number,exact:true});
       await node.getByLabel("Операция владельца",{exact:true}).selectOption(kind);
       await node.getByLabel("Целевая задача действия",{exact:true}).selectOption("@existing-task");
       await node.getByLabel("Найти открытую задачу",{exact:true}).fill(timerTitle);
       await node.getByLabel("Найти открытую задачу",{exact:true}).press("Enter");
       const picker=node.getByLabel("Существующая задача",{exact:true});
       await picker.locator('option[value="'+selectedTaskId+'"]').waitFor({state:"attached"});
       await picker.selectOption(selectedTaskId);
       await expect(node.getByText("Закреплённая версия задачи: "+timerTitle+" · v1",{exact:true})).toBeVisible();
       await node.getByLabel("Ключ действия",{exact:true}).fill(key);
       await node.getByLabel("Зависимости (ключи через запятую)",{exact:true}).fill(dependencies);
       return node;
     };
     const editNode=await addSelected("1","2","edit","");
     await editNode.getByLabel("Новое название (пусто — не изменять)",{exact:true}).fill(selectedTitle);
     const reminderNode=await addSelected("2","3","remind","edit");
     const actionReminder=reminderNode.getByLabel("Напоминание (секунды от первого допуска)",{exact:true});
     await actionReminder.fill("600");
     const finishNode=await addSelected("3","4","finish","remind");
     const readCurrent=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(TaskService.method.getTask)
       && response.request().method()==="POST");
     await finishNode.getByRole("button",{name:"Проверить актуальную версию задачи",exact:true}).click();
     assert.equal((await readCurrent).status(),200);
     await expect(selectedGraph.getByText("Закреплённая версия задачи: "+timerTitle+" · v1",{exact:true})).toHaveCount(3);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?",tenantA,selectedTaskId))[0]?.n,1);
     await page.getByLabel("Активировать правило",{exact:true}).check();
     // A valid int64 outside the owner's reminder range reaches Rust.
     await actionReminder.fill("31536001");
     const invalidNode=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(AutomationService.method.previewAutomationDraft)
       &&response.request().method()==="POST");
     await page.getByRole("button",{name:"Проверить структуру и зависимости",exact:true}).click();
     assert.equal((await invalidNode).status(),400);
     assert.deepEqual(await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,selectedTitle),[]);
     await actionReminder.fill("600");
     const validNode=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(AutomationService.method.previewAutomationDraft)
       &&response.request().method()==="POST");
     await page.getByRole("button",{name:"Проверить структуру и зависимости",exact:true}).click();
     assert.equal((await validNode).status(),200);
     const selectedDependencies=page.getByRole("region",{name:"Зависимости проверенной версии",exact:true});
     await expect(selectedDependencies).toContainText("Процесс без создания основной задачи");
     await expect(selectedDependencies).not.toContainText("Activities v2 · создание задачи штатным владельцем");
     await expect(selectedDependencies.getByRole("listitem")).toHaveCount(3);
     await expect(selectedDependencies.getByRole("listitem").filter({hasText:"edit · Изменить задачу"})).toContainText(selectedTaskId+" · v1");
     await expect(selectedDependencies.getByRole("listitem").filter({hasText:"remind · Запланировать напоминание"})).toContainText("Зависимости действия: edit");
     await expect(selectedDependencies.getByRole("listitem").filter({hasText:"finish · Завершить задачу"})).toContainText("Зависимости действия: remind");
     assert.deepEqual(await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,selectedTitle),[]);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?",tenantA,selectedTaskId))[0]?.n,1);
     await mutation(page.getByRole("button",{name:"Сохранить черновик",exact:true}),AutomationService.method.saveAutomationDraft);
     const selectedDraft=(await sql("SELECT rule_id,state FROM crm_activity_automation_draft_versions WHERE tenant=? AND json_extract(state,'$.task_subject')=?",tenantA,selectedTitle))[0];
     assert.ok(selectedDraft);
     const selectedRuleId=string(selectedDraft.rule_id);
     const selectedDefinition=JSON.parse(String(selectedDraft.state));
     assert.equal(selectedDefinition.omit_primary_task,1);
     assert.deepEqual(JSON.parse(selectedDefinition.draft_actions_json).map((node:{existing_task:{task_id:string;version:number}})=>node.existing_task),
       [{task_id:selectedTaskId,version:1},{task_id:selectedTaskId,version:1},{task_id:selectedTaskId,version:1}]);
     await reloadDocument();
     const selectedRegion=page.getByRole("region",{name:"Черновик правила "+selectedRuleId,exact:true});
     await selectedRegion.getByRole("button",{name:"Открыть черновик",exact:true}).click();
     await expect(selectedGraph.getByText("Закреплённая версия задачи: "+timerTitle+" · v1",{exact:true})).toHaveCount(3);
     // The draft preview is the original Rust plan: no implicit primary,
     // three sequential owner revisions, no receipts written during preview.
     await page.getByRole("button",{name:"Подготовить тест черновика",exact:true}).click();
     const selectedPreview=page.getByRole("region",{name:"Симуляция черновика",exact:true});
     await selectedPreview.getByLabel("Время наступления (Unix мс)",{exact:true}).fill(String(selectedStart));
     await selectedPreview.getByRole("button",{name:"Проверить без записи",exact:true}).click();
     const planned=selectedPreview.getByRole("region",{name:"План пробного графа",exact:true});
     await expect(planned.getByText("Операция владельца:",{exact:false})).toHaveCount(3);
     await expect(planned.getByText("Целевой ресурс: "+selectedTaskId+" · Версия 1",{exact:false})).toBeVisible();
     await expect(planned.getByText("Целевой ресурс: "+selectedTaskId+" · Версия 2",{exact:false})).toBeVisible();
     await expect(planned.getByText("Целевой ресурс: "+selectedTaskId+" · Версия 3",{exact:false})).toBeVisible();
     const trace=selectedPreview.getByRole("region",{name:"Пошаговая трасса симуляции",exact:true});
     await trace.getByRole("button",{name:"Следующий шаг",exact:true}).click();
     await expect(trace).toContainText("Процесс без создания основной задачи");
     await expect(trace).toContainText("Запланировать напоминание");
     await expect(trace).not.toContainText("Запланировано создание задачи:");
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=?",tenantA,selectedTaskId))[0]?.n,1);
     await page.setViewportSize({width:390,height:844});await assertMobileLayout();
     await page.setViewportSize(desktopViewport);
     await mutation(selectedRegion.getByRole("button",{name:"Опубликовать сохранённый черновик",exact:true}),AutomationService.method.publishAutomationDraft);
     await page.goto("about:blank");
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(selectedStart)});
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(selectedStart)});
     const selectedRun=(await sql("SELECT status,task_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?",tenantA,selectedRuleId))[0];
     assert.ok(selectedRun);assert.equal(selectedRun.status,"committed");
     assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?",tenantA,string(selectedRun.task_id)),[]);
     const selectedOwner=(await sql("SELECT version,json_extract(state,'$.subject') subject,json_extract(state,'$.status') status FROM crm_activity_task_records WHERE tenant=? AND id=?",tenantA,selectedTaskId))[0];
     assert.deepEqual(selectedOwner,{version:4,subject:selectedTitle,status:"completed"});
     const selectedReceipts=await sql("SELECT state FROM crm_activity_task_receipts WHERE tenant=? AND json_extract(state,'$.task_id')=? ORDER BY CAST(json_extract(state,'$.version') AS INTEGER)",tenantA,selectedTaskId);
     const selectedStates=selectedReceipts.map(row=>JSON.parse(String(row.state)));
     assert.deepEqual(selectedStates.map(state=>[state.version,state.status]),[[1,"open"],[2,"open"],[3,"open"],[4,"completed"]]);
     assert.ok(selectedStates[2].reminder_at_unix_nanos>selectedStates[2].updated_at_unix_nanos);
     assert.equal(selectedStates[3].reminder_at_unix_nanos??null,null);
     await page.goto(dealReturnUrl.toString());
     await findRunByTask(string(selectedRun.task_id));
     await page.getByRole("region",{name:"История автоматизации"}).getByText("Правило: "+selectedRuleId+" · Версия: 1",{exact:true}).waitFor();
     checkpoint("W10 existing Task picker, exact shared revision, draft reload, Rust preview, mobile, closed UI edit, reminder and completion with original receipts");
     // The backup is enrolled through the existing signed Access UI, not
     // a synthetic permission row. The same Automation editor is used.
     const backup="browser-escalation-"+runId+"@example.test";
     await navigate("team","Команда и распределение работы");
     await page.getByLabel("Email нового сотрудника",{exact:true}).fill(backup);
     await page.getByLabel("Роль нового сотрудника",{exact:true}).selectOption("2");
     await mutation(page.getByRole("button",{name:"Добавить участника",exact:true}),MemberService.method.provisionMember);
     await page.getByRole("row").filter({hasText:backup}).waitFor();
     assert.equal((await sql("SELECT role FROM crm_users WHERE tenant_id=? AND email=?",tenantA,backup))[0]?.role,"admin");
     await navigate("automation","Автоматизация");
     const escalationTitle="Browser W8 escalation "+runId;
     const escalationStart=Date.now()+180_000;
     await page.getByLabel("Событие запуска",{exact:true}).selectOption("8");
     await page.getByLabel("Название новой задачи",{exact:true}).fill(escalationTitle);
     await page.getByLabel("Назначить сотруднику или команде",{exact:true}).selectOption("native-viewer@example.test");
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).fill(accountName);
     await page.getByLabel("Поиск: Клиент для расписания",{exact:true}).press("Enter");
     await page.getByLabel("Клиент для расписания",{exact:true}).locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
     await page.getByLabel("Клиент для расписания",{exact:true}).selectOption(accountId);
     await page.getByLabel("Первый срок UTC (ISO, с Z)",{exact:true}).fill(new Date(escalationStart).toISOString());
     await page.getByLabel("Режим согласования",{exact:true}).selectOption("1");
     await page.getByLabel("Первый согласующий",{exact:true}).selectOption(adminIdentity);
     await page.getByLabel("Эскалация ожидающего согласования",{exact:true}).selectOption("1");
     await page.getByLabel("Резервный согласующий",{exact:true}).selectOption(backup);
     await page.getByLabel("Эскалация от запуска (секунды)",{exact:true}).fill("5");
     await page.getByLabel("Активировать правило",{exact:true}).check();
     await mutation(page.getByRole("button",{name:"Опубликовать правило",exact:true}),AutomationService.method.putAutomationRule);
     const escalationRuleId=string((await sql("SELECT id FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,escalationTitle))[0]?.id);
     const escalationDescription="Эскалация шага 1 через 5 сек. → "+backup;
     await page.getByRole("region",{name:"Правила автоматизации"}).getByText(escalationDescription,{exact:true}).waitFor();
     await reloadDocument();
     await page.getByRole("region",{name:"Правила автоматизации"}).getByText(escalationDescription,{exact:true}).waitFor();
     await page.goto("about:blank");
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(escalationStart)});
     const escalationRun=(await sql("SELECT a.task_id,g.escalation_due_unix_millis FROM crm_activity_automation_runs a JOIN crm_activity_automation_approval_gates g ON g.tenant=a.tenant AND g.run_seq=a.seq WHERE a.tenant=? AND a.rule_id=?",tenantA,escalationRuleId))[0];
     assert.ok(escalationRun);
     const escalationTaskId=string(escalationRun.task_id);
     const escalationDue=Number(escalationRun.escalation_due_unix_millis);
     await new Promise(resolve=>setTimeout(resolve,Math.max(0,escalationDue-Date.now()+150)));
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
     await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
     const transferred=(await sql("SELECT x.approver,x.at_unix_millis FROM crm_activity_automation_approval_escalations x JOIN crm_activity_automation_runs a ON a.tenant=x.tenant AND a.seq=x.run_seq WHERE a.tenant=? AND a.rule_id=?",tenantA,escalationRuleId));
     assert.equal(transferred.length,1);assert.equal(transferred[0]?.approver,backup);
     assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenantA,escalationTaskId))[0]?.n,0);
     await page.goto(dealReturnUrl.toString());
     await findRunByTask(escalationTaskId);
     const escalationDefinition=page.getByRole("region",{name:"История автоматизации"}).getByText("Правило: "+escalationRuleId+" · Версия: 1",{exact:true}).locator("..");
     await escalationDefinition.getByText(/Эскалация: шаг 1 → .*передано/).waitFor();
     await expect(escalationDefinition.getByRole("button",{name:"Одобрить запуск",exact:true})).toHaveCount(0);
     await reloadDocument();
     await findRunByTask(escalationTaskId);
     await escalationDefinition.getByText(/Эскалация: шаг 1 → .*передано/).waitFor();
     await escalationDefinition.getByRole("button",{name:"Показать версию правила",exact:true}).click();
     await escalationDefinition.getByRole("region",{name:"Закреплённая версия правила"}).getByText(escalationDescription,{exact:true}).waitFor();
     await escalationDefinition.getByText("История шагов и попыток",{exact:true}).click();
     await escalationDefinition.getByText(/Эскалация согласования ·/).waitFor();
     await page.setViewportSize({width:390,height:844});
     await assertMobileLayout();
     await expect(escalationDefinition.getByRole("button",{name:"Одобрить запуск",exact:true})).toHaveCount(0);
     await expect(escalationDefinition.getByText(/Эскалация согласования ·/)).toBeVisible();
     checkpoint("W8C mobile Automation 390px: escalation and immutable step history, old approver fenced; no viewport overflow");
     await page.setViewportSize(desktopViewport);
     checkpoint("W8C browser escalation policy, native closed UI transfer, old approver fenced and immutable history reload");
   }
}
