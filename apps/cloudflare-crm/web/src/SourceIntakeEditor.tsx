import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {allQueues} from "./supportQueueCatalog";
import {QueryNotice,useQuery} from "./hooks";

export function SourceIntakeEditor({queueId,locked,onChange,onSave}:{
  queueId:string|undefined;locked:boolean;onChange:()=>void;onSave:(queue:string)=>void
}){
  const [selected,setSelected]=useState(queueId??"");
  const queues=useQuery(useCallback(allQueues,[]));
  const active=queues.data?.filter(item=>item.active)??[];
  const valid=!selected||active.some(item=>item.queueId===selected);
  const unavailable=queues.busy||queues.stale||!!queues.error;
  return <section aria-label="Настройка автоматического создания обращений">
    <QueryNotice query={queues}/>
    <label>Очередь Support<select value={selected} disabled={locked||unavailable}
      onChange={event=>{setSelected(event.target.value);onChange();}}>
      <option value="">Не создавать автоматически</option>
      {queueId&&!active.some(item=>item.queueId===queueId)&&<option value={queueId} disabled>Текущая очередь: {queueId}</option>}
      {active.map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
    </select></label>
    <Button variant="secondary" disabled={locked||unavailable||!valid||selected===(queueId??"")}
      onClick={()=>onSave(selected)}>Сохранить настройку обращений</Button>
    <p>Новая настройка применяется к новым событиям. Уже созданные обращения сохраняются.</p>
  </section>;
}
