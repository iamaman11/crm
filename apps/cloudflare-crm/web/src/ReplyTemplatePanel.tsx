import {useCallback,useState} from "react";
import {Button,FormGrid,TextField} from "@ultimate-crm/ui";
import type {CaseReplyTemplate} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";

export function ReplyTemplatePanel({disabled,onSelect}:{disabled:boolean;onSelect:(template:CaseReplyTemplate|undefined)=>void}){
  const [cursor,setCursor]=useState("");
  const [editing,setEditing]=useState<CaseReplyTemplate>();
  const [editor,setEditor]=useState(false);
  const [id,setId]=useState<string>(newId);
  const [name,setName]=useState("");
  const [body,setBody]=useState("");
  const [steps,setSteps]=useState("");
  const [active,setActive]=useState(true);
  const [historyId,setHistoryId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCaseReplyTemplates({page:{pageSize:25,pageToken:cursor}},{signal}),[cursor]));
  const history=useQuery(useCallback((signal:AbortSignal)=>historyId?api.support.listCaseReplyTemplates({templateId:historyId,includeHistory:true,page:{pageSize:25,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),[historyId,historyCursor]));
  const refresh=async()=>{setEditor(false);setEditing(undefined);setCursor("");await Promise.all([query.reload(),history.reload()]);};
  const mutation=useMutation({storageKey:"crm.service.reply-template.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.support.listCaseReplyTemplates({templateId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const busy=disabled||mutation.busy||mutation.pending||query.busy||query.stale;
  const open=(template?:CaseReplyTemplate)=>{
    mutation.changed();setEditing(template);setId(template?.templateId??newId());setName(template?.name??"");setBody(template?.text??"");setSteps(template?.steps.join("\n")??"");setActive(template?.active??true);setEditor(true);
  };
  return <section aria-label="Шаблоны ответов">
    <h4>Шаблоны и шаги решения</h4>
    <p>Шаблон подставляет текст ответа. Отметьте проверенные шаги; при необходимости явно выберите макрос изменения статуса. Без макроса обращение не меняется.</p>
    <QueryNotice query={query}/>
    {query.data?.templates.map(template=><div key={template.templateId}>
      <strong>{template.name}</strong> · v{template.version.toString()} · {template.active?"Действует":"Отключён"}
      {" "}<Button variant="secondary" disabled={busy||!template.active} onClick={()=>onSelect(template)}>Применить шаблон</Button>
      {" "}<Button variant="secondary" disabled={busy} onClick={()=>open(template)}>Изменить шаблон</Button>
      {" "}<Button variant="secondary" disabled={busy} onClick={()=>{setHistoryId(template.templateId);setHistoryCursor("");}}>История версий</Button>
    </div>)}
    {!query.busy&&!query.error&&!query.data?.templates.length&&<p>Шаблонов пока нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <Button variant="secondary" disabled={busy} onClick={()=>open()}>Новый шаблон</Button>
    {editor&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.support.saveCaseReplyTemplate,{
        templateId:id,name,text:body,steps:steps.split("\n").map(value=>value.trim()).filter(Boolean),active,
        precondition:{idempotencyKey:mutation.key,...(editing?{expectedVersion:editing.version}:{})},
      },id),refresh);
    }}>
      <FormGrid>
        <TextField label="Название шаблона" required maxLength={200} value={name} onChange={event=>{mutation.changed();setName(event.target.value);}}/>
        <label>Текст шаблона<textarea required maxLength={16000} value={body} onChange={event=>{mutation.changed();setBody(event.target.value);}}/></label>
        <label>Шаги проверки (по одному на строку, до 20)<textarea maxLength={10000} value={steps} onChange={event=>{mutation.changed();setSteps(event.target.value);}}/></label>
        <label><input type="checkbox" checked={active} onChange={event=>{mutation.changed();setActive(event.target.checked);}}/>Действующий шаблон</label>
      </FormGrid>
      <Button type="submit" disabled={busy||!name.trim()||!body.trim()}>Сохранить шаблон</Button>{" "}
      <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setEditor(false)}>Отмена</Button>
    </form>}
    {historyId&&<section><h5>История шаблона</h5><QueryNotice query={history}/>
      {history.data?.templates.map(template=><details key={template.version.toString()}><summary>{template.name} · v{template.version.toString()} · {dateText(template.occurredAt)} · {template.active?"Действует":"Отключён"}</summary><p>{template.text}</p><ul>{template.steps.map(step=><li key={step}>{step}</li>)}</ul></details>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>setHistoryId("")}>Закрыть историю</Button>
    </section>}
    <MutationNotice state={mutation}/>
  </section>;
}
