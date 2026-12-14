import {useState} from "react";
import {Button,SelectField} from "@ultimate-crm/ui";
import {TaskPriority,TaskStatus} from "@ultimate-crm/client/cloudflare";
import type {Task} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {taskHref} from "./routes";
import {ownerWire,ownerLabel} from "./ownerCatalog";
import {enumValue} from "./enumFields";
import {MAX_BULK_SELECTION,useOwnerBulk} from "./ownerBulk";

export const MAX_WORKDAY_SELECTION=MAX_BULK_SELECTION;
type ActionKind="complete"|"priority"|"assign";
type Action={kind:"complete"}|{kind:"priority";priority:TaskPriority}|{kind:"assign";owner:string};
type OwnerChoice={value:string;label:string;eligible:boolean};

const priorityText:Record<number,string>={[TaskPriority.LOW]:"Низкий",[TaskPriority.NORMAL]:"Обычный",[TaskPriority.HIGH]:"Высокий",[TaskPriority.URGENT]:"Срочный"};
const statusText:Record<"ready"|"unknown"|"committed"|"unchanged"|"rejected",string>={
  ready:"Не отправлена",unknown:"Результат не подтверждён",committed:"Выполнена, подтверждено",
  unchanged:"Без изменений",rejected:"Отклонена",
};


export function useWorkdayBulk(refresh:()=>void,canAdmin:boolean,choices:readonly OwnerChoice[]) {
  return useOwnerBulk<Task,ActionKind,Action>({
    storage:"crm.workday.task-bulk.v2",kinds:["complete","priority","assign"],idOf:task=>task.taskId,refresh,
    validate:(action,selected)=>{
      if(action.kind!=="complete"&&!canAdmin)throw Error("Изменение приоритета и назначения доступно администратору.");
      if(selected.length&&action.kind==="assign"&&!choices.some(choice=>choice.eligible&&choice.value===action.owner))
        throw Error("Выберите действующего ответственного.");
    },
    execute:async(row,action,signal)=>{
      const base={taskId:row.resourceId,precondition:{expectedVersion:BigInt(row.version),idempotencyKey:row.key}};
      const response=action.kind==="complete"
        ?await api.tasks.completeTask(base,{signal})
        :await api.tasks.updateTask({...base,...(action.kind==="priority"
          ?{priority:action.priority}:{owner:ownerWire(action.owner)})},{signal});
      const changed="changed" in response?response.changed:true;
      if(action.kind==="complete"&&changed===false&&!response.receipt&&response.task?.taskId===row.resourceId&&
        response.task.status===TaskStatus.COMPLETED)return {kind:"unchanged"};
      if(changed===true&&response.task?.taskId===row.resourceId&&response.receipt)
        return {kind:"committed",receipt:response.receipt};
      return {kind:"unknown"};
    },
    lookup:async(row,signal)=>(await api.tasks.getTask({taskId:row.resourceId,receiptIdempotencyKey:row.key},{signal})).confirmedMutation
  });
}

export function WorkdayBulkPanel({batch,canAdmin,choices}:{batch:ReturnType<typeof useWorkdayBulk>;
  canAdmin:boolean;choices:readonly OwnerChoice[]}) {
  const unknown=batch.rows.some(row=>row.status==="unknown");
  const [kind,setKind]=useState<ActionKind>("complete");
  const [priority,setPriority]=useState(TaskPriority.NORMAL);
  const [owner,setOwner]=useState("");
  const effectiveKind=canAdmin?kind:"complete";
  const action:Action=effectiveKind==="priority"?{kind:effectiveKind,priority}:
    effectiveKind==="assign"?{kind:effectiveKind,owner}:{kind:"complete"};
  const eligible=choices.filter(choice=>choice.eligible);
  return <section aria-label="Массовое выполнение задач">
    <h2>Массовое выполнение задач</h2>
    <p>Выберите до {MAX_WORKDAY_SELECTION} доступных задач. Каждая изменяется отдельно, с собственной версией и квитанцией.</p>
    {!batch.locked&&<>
      {canAdmin&&<SelectField label="Массовое действие" value={effectiveKind} onChange={event=>{
        const value=event.target.value;
        if(value==="complete"||value==="priority"||value==="assign")setKind(value);
      }}>
        <option value="complete">Выполнить задачи</option>
        <option value="priority">Изменить приоритет</option>
        <option value="assign">Назначить ответственного</option>
      </SelectField>}
      {effectiveKind==="priority"&&<SelectField label="Новый приоритет задач" value={priority}
        onChange={event=>setPriority(enumValue(event.target.value,[TaskPriority.LOW,TaskPriority.NORMAL,TaskPriority.HIGH,TaskPriority.URGENT],"Приоритет задач"))}>
        {[TaskPriority.LOW,TaskPriority.NORMAL,TaskPriority.HIGH,TaskPriority.URGENT].map(value=>
          <option value={value} key={value}>{priorityText[value]}</option>)}
      </SelectField>}
      {effectiveKind==="assign"&&<SelectField label="Новый ответственный задач" value={owner} onChange={event=>setOwner(event.target.value)}>
        <option value="">Выберите сотрудника или команду</option>
        {eligible.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </SelectField>}
      {batch.selected.length>0&&<div aria-label="Предварительный просмотр массового действия" role="region">
        <h3>Выбрано: {batch.selected.length}</h3>
        <ul>{batch.selected.map(task=><li key={task.taskId}>
          <a href={taskHref(task.taskId,task.accountId)}>{task.subject}</a>
          {" · "}версия {task.version.toString()} · {effectiveKind==="complete"?"Открыта → выполнена":
            effectiveKind==="priority"?(priorityText[task.priority]??"Неизвестный приоритет")+" → "+priorityText[priority]:
            ownerLabel(task.owner,choices)+" → "+(eligible.find(choice=>choice.value===owner)?.label??"Выберите ответственного")}
          {" "}<Button type="button" variant="secondary" onClick={()=>batch.change(task,false)}
            >Исключить: {task.subject}</Button>
        </li>)}</ul>
      </div>}
      <p><Button type="button" disabled={!batch.selected.length||
        (effectiveKind==="assign"&&!eligible.some(choice=>choice.value===owner))}
        onClick={()=>batch.start(action)}>{effectiveKind==="complete"?"Выполнить выбранные задачи":
          effectiveKind==="priority"?"Изменить приоритет выбранных задач":"Назначить выбранные задачи"} ({batch.selected.length})</Button></p>
    </>}
    {batch.notice&&<p role="alert">{batch.notice}</p>}
    {batch.unreadable&&<p role="alert">Сохранённые отметки восстановления не читаются. Новая запись заблокирована.</p>}
    {batch.rows.length>0&&<ul aria-label="Результаты по задачам">{batch.rows.map(row=><li key={row.key}>
      <a href={taskHref(row.resourceId,"")}>{row.resourceId}</a> — <strong>{row.action!=="complete"&&row.status==="committed"?"Изменение подтверждено":statusText[row.status]}</strong>
      {row.requestId&&<> · Запрос: {row.requestId}</>}
      {batch.details[row.resourceId]&&<p>{batch.details[row.resourceId]}</p>}
    </li>)}</ul>}
    {unknown&&<p><Button type="button" disabled={batch.busy} onClick={batch.check}>Проверить квитанции</Button>{" "}
      {batch.live&&<Button type="button" variant="secondary" disabled={batch.busy} onClick={batch.retry}>Повторить неподтверждённые операции</Button>}</p>}
    {batch.locked&&<Button type="button" variant="secondary" disabled={batch.busy} onClick={batch.clear}>Закрыть результаты</Button>}
  </section>;
}
