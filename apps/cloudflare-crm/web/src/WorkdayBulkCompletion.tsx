import {useEffect,useRef,useState} from "react";
import {Button,SelectField} from "@ultimate-crm/ui";
import {TaskPriority,TaskStatus} from "@ultimate-crm/client/cloudflare";
import type {Task} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {registerNavigationBlocker} from "./navigation";
import {taskHref} from "./routes";
import {ownerWire,ownerLabel} from "./ownerCatalog";
import {enumValue} from "./enumFields";

const STORAGE="crm.workday.task-bulk.v1";
export const MAX_WORKDAY_SELECTION=25;
type Status="ready"|"unknown"|"committed"|"unchanged"|"rejected";
type ActionKind="complete"|"priority"|"assign";
type Action={kind:"complete"}|{kind:"priority";priority:TaskPriority}|{kind:"assign";owner:string};
type OwnerChoice={value:string;label:string;eligible:boolean};
type Row={taskId:string;version:string;key:string;action:ActionKind;status:Status;requestId?:string};
type Restored={rows:Row[];unreadable:boolean};

function restore():Restored {
  try {
    const raw=sessionStorage.getItem(STORAGE);
    if(raw===null)return {rows:[],unreadable:false};
    const value:unknown=JSON.parse(raw);
    if(!Array.isArray(value)||!value.length||value.length>MAX_WORKDAY_SELECTION)
      throw Error("invalid bulk marker");
    const rows:Row[]=[],ids=new Set<string>();
    for(const entry of value as unknown[]){
      if(!entry||typeof entry!=="object"||!("taskId" in entry)||typeof entry.taskId!=="string"||
        !entry.taskId||ids.has(entry.taskId)||!("version" in entry)||typeof entry.version!=="string"||
        !/^[1-9][0-9]{0,18}$/.test(entry.version)||!("key" in entry)||typeof entry.key!=="string"||
        !/^[a-f0-9-]{36}$/i.test(entry.key)||!("action" in entry)||!(entry.action==="complete"||entry.action==="priority"||entry.action==="assign")||!("status" in entry)||
        !(entry.status==="ready"||entry.status==="unknown"||entry.status==="committed"||
          entry.status==="unchanged"||entry.status==="rejected"))
        throw Error("invalid bulk row marker");
      ids.add(entry.taskId);
      rows.push({taskId:entry.taskId,version:entry.version,key:entry.key,action:entry.action,status:entry.status,
        ...("requestId" in entry&&typeof entry.requestId==="string"?{requestId:entry.requestId}:{})});
    }
    return {rows,unreadable:false};
  }catch{return {rows:[],unreadable:true};}
}
const priorityText:Record<number,string>={[TaskPriority.LOW]:"Низкий",[TaskPriority.NORMAL]:"Обычный",[TaskPriority.HIGH]:"Высокий",[TaskPriority.URGENT]:"Срочный"};
const statusText:Record<Status,string>={
  ready:"Не отправлена",unknown:"Результат не подтверждён",committed:"Выполнена, подтверждено",
  unchanged:"Без изменений",rejected:"Отклонена",
};

/** One ordinary owner command per selected Task. No bulk write API, no new
 * authorization or task aggregate. Only receipt coordinates survive reload. */
export function useWorkdayBulk(refresh:()=>void,canAdmin:boolean,choices:readonly OwnerChoice[]) {
  const [restored]=useState(restore);
  const [rows,setRows]=useState(restored.rows);
  const [unreadable,setUnreadable]=useState(restored.unreadable);
  const [selected,setSelected]=useState<Task[]>([]);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [details,setDetails]=useState<Record<string,string>>({});
  const current=useRef(rows),inFlight=useRef(false),live=useRef<Action|null>(null);
  const locked=busy||unreadable||rows.length>0;
  const save=(next:Row[])=>{
    if(next.length)sessionStorage.setItem(STORAGE,JSON.stringify(next));
    else sessionStorage.removeItem(STORAGE);
    current.current=next;setRows(next);
  };
  const change=(task:Task,checked:boolean)=>{
    if(locked)return;
    setSelected(previous=>checked
      ?previous.some(row=>row.taskId===task.taskId)||previous.length>=MAX_WORKDAY_SELECTION?previous:[...previous,task]
      :previous.filter(row=>row.taskId!==task.taskId));
  };
  const patch=(row:Row,status:Status,requestId?:string)=>{
    save(current.current.map(item=>item.key===row.key?{...row,status,...(requestId?{requestId}:{})}:item));
  };
  const detail=(row:Row,text:string)=>setDetails(previous=>({...previous,[row.taskId]:text}));
  const send=async(row:Row,action:Action,retry:boolean)=>{
    if(row.action!==action.kind)throw Error("Тип исходной операции не совпадает.");
    // Durable unknown marker BEFORE sending; a failure to persist prevents a write.
    patch(row,"unknown");
    try{
      const base={taskId:row.taskId,precondition:{expectedVersion:BigInt(row.version),idempotencyKey:row.key}};
      const signal=AbortSignal.timeout(15000);
      const response=action.kind==="complete"
        ?await api.tasks.completeTask(base,{signal})
        :await api.tasks.updateTask({...base,...(action.kind==="priority"
          ?{priority:action.priority}:{owner:ownerWire(action.owner)})},{signal});
      const changed="changed" in response?response.changed:true;
      if(action.kind==="complete"&&changed===false&&!response.receipt&&response.task?.taskId===row.taskId&&
        response.task.status===TaskStatus.COMPLETED){
        if(!retry){patch(row,"unchanged");detail(row,"Задача уже завершена.");}
        else detail(row,"Повтор не изменил запись; требуется квитанция исходной операции.");
      }else if(changed===true&&response.task?.taskId===row.taskId&&response.receipt?.requestId&&
        response.receipt.resourceVersion===BigInt(row.version)+1n){
        patch(row,"committed",response.receipt.originalRequestId||response.receipt.requestId);
        detail(row,response.receipt.replayed?"Сохранено ранее; повторной записи нет.":"Запись подтверждена.");
      }else detail(row,"Ответ не подтверждает точную версию записи.");
    }catch(error){
      const failure=api.decodeError(error);
      detail(row,failure.text);
      // A rejection on a later retry is not proof of the first outcome.
      if(!retry&&failure.outcome!=="unconfirmed")patch(row,"rejected");
    }
  };
  const perform=async(action:()=>Promise<void>)=>{
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setNotice("");
    try{await action();}
    catch(error){setNotice("Не удалось сохранить или проверить состояние группы: "+api.describeError(error));}
    finally{inFlight.current=false;setBusy(false);refresh();}
  };
  const start=(action:Action)=>void perform(async()=>{
    if(locked||!selected.length||selected.length>MAX_WORKDAY_SELECTION)return;
    if(action.kind!=="complete"&&!canAdmin)throw Error("Изменение приоритета и назначения доступно администратору.");
    if(action.kind==="assign"&&!choices.some(choice=>choice.eligible&&choice.value===action.owner))
      throw Error("Выберите действующего ответственного.");
    const existing=restore();
    if(existing.unreadable||existing.rows.length){
      current.current=existing.rows;setRows(existing.rows);setUnreadable(existing.unreadable);return;
    }
    const batch:Row[]=selected.map(task=>({taskId:task.taskId,version:task.version.toString(),key:newId(),action:action.kind,status:"ready"}));
    save(batch);live.current=action;setSelected([]);
    for(const row of batch)await send(row,action,false);
  });
  const check=()=>void perform(async()=>{
    for(const row of current.current.filter(item=>item.status==="unknown")){
      try{
        const result=await api.tasks.getTask({taskId:row.taskId,receiptIdempotencyKey:row.key},
          {signal:AbortSignal.timeout(15000)});
        const proof=result.confirmedMutation;
        if(proof?.requestId&&proof.originalRequestId&&proof.resourceVersion===BigInt(row.version)+1n){
          patch(row,"committed",proof.originalRequestId);detail(row,"Найдена исходная квитанция.");
        }else detail(row,"Квитанция пока не найдена. Это не доказывает откат.");
      }catch(error){detail(row,api.describeError(error));}
    }
  });
  const retry=()=>void perform(async()=>{
    const action=live.current;
    if(!action)return;
    if(action.kind!=="complete"&&!canAdmin)throw Error("Полномочия администратора изменились.");
    for(const row of current.current.filter(item=>item.status==="unknown"))await send(row,action,true);
  });
  const clear=()=>{
    if(inFlight.current)return;
    if((unreadable||current.current.some(row=>row.status==="unknown"||row.status==="ready"))&&
      !window.confirm("Неподтверждённые операции останутся неизвестными, неотправленные не будут выполнены. Закрыть результаты?"))return;
    try{save([]);setUnreadable(false);setDetails({});setNotice("");live.current=null;}
    catch(error){setNotice(api.describeError(error));}
  };
  useEffect(()=>{
    if(!busy)return;
    const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue="";};
    registerNavigationBlocker(()=>false);window.addEventListener("beforeunload",guard);
    return ()=>{registerNavigationBlocker(null);window.removeEventListener("beforeunload",guard);};
  },[busy]);
  return {rows,selected,change,busy,locked,notice,details,unreadable,start,check,retry,clear,live:live.current!==null};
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
      <a href={taskHref(row.taskId,"")}>{row.taskId}</a> — <strong>{row.action!=="complete"&&row.status==="committed"?"Изменение подтверждено":statusText[row.status]}</strong>
      {row.requestId&&<> · Запрос: {row.requestId}</>}
      {batch.details[row.taskId]&&<p>{batch.details[row.taskId]}</p>}
    </li>)}</ul>}
    {unknown&&<p><Button type="button" disabled={batch.busy} onClick={batch.check}>Проверить квитанции</Button>{" "}
      {batch.live&&<Button type="button" variant="secondary" disabled={batch.busy} onClick={batch.retry}>Повторить неподтверждённые операции</Button>}</p>}
    {batch.locked&&<Button type="button" variant="secondary" disabled={batch.busy} onClick={batch.clear}>Закрыть результаты</Button>}
  </section>;
}
