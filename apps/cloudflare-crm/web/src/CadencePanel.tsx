import {useCallback,useState} from "react";
import {CadenceEnrollmentPanel} from "./CadenceEnrollmentPanel";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CadenceActionKind as A,CadenceConditionKind as C,CompositionChannel,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {CadenceDefinitionVersion,CadenceStepInput} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {humanMember} from "./memberCatalog";
import {enumValue} from "./enumFields";

type Step=Pick<CadenceStepInput,"action"|"subject"|"templateId"|"templateVersion"|"delaySeconds"|"condition"|"stageId">&{minimumScore:number|undefined;minimumDealProbabilityBasisPoints:number|undefined;otherwiseStep:number|undefined};
const actions=[A.TASK,A.CALL,A.MEETING,A.EMAIL_INTENT,A.MANUAL,A.WAIT] as const;
const conditionKinds=[C.ALWAYS,C.ACTIVITY_COMPLETED,C.STAGE_EQUALS,C.SCORE_AT_LEAST,C.DEAL_PROBABILITY_AT_LEAST] as const;
const toWire=(s:Step)=>{const {minimumScore,minimumDealProbabilityBasisPoints,otherwiseStep,...rest}=s;return {...rest,...(minimumScore!==undefined?{minimumScore}:{}),...(minimumDealProbabilityBasisPoints!==undefined?{minimumDealProbabilityBasisPoints}:{}),...(otherwiseStep!==undefined?{otherwiseStep}:{})};};
const fresh=():Step=>({action:A.TASK,subject:"",templateId:"",templateVersion:0n,delaySeconds:0,condition:C.ALWAYS,stageId:"",minimumScore:undefined,minimumDealProbabilityBasisPoints:undefined,otherwiseStep:undefined});
const actionLabels:Record<number,string>={[A.TASK]:"Задача",[A.CALL]:"Звонок",[A.MEETING]:"Встреча",[A.EMAIL_INTENT]:"Email — намерение",[A.MANUAL]:"Ручное действие",[A.WAIT]:"Ожидание"};
const conditions:Record<number,string>={[C.ALWAYS]:"Всегда",[C.ACTIVITY_COMPLETED]:"Действие выполнено",[C.STAGE_EQUALS]:"Этап сделки",[C.SCORE_AT_LEAST]:"Ручная оценка участия не ниже",[C.DEAL_PROBABILITY_AT_LEAST]:"Вероятность сделки не ниже"};
function TemplatePreview({id,version}:{id:string;version:bigint}){
  const [open,setOpen]=useState(false);
  const query=useQuery(useCallback((signal:AbortSignal)=>open?api.messageComposition.getMessageTemplateVersion({templateId:id,channel:CompositionChannel.EMAIL,version},{signal}):Promise.resolve(undefined),[open,id,version]));
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Точный шаблон v{String(version)}</summary>
    {open&&<><QueryNotice query={query}/>{query.data?.template&&<>
      <p>{query.data.template.title} · {query.data.template.locale}</p>
      {query.data.template.subject&&<p>Тема: {query.data.template.subject}</p>}
      <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{query.data.template.body}</p>
      {!query.data.template.enabled&&<p>Эта редакция отключена.</p>}
    </>}</>}
  </details>;
}
export function CadencePanel(){
  const [cursor,setCursor]=useState("");
  const [historyId,setHistoryId]=useState("");
  const [participantsId,setParticipantsId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [draft,setDraft]=useState<{id:string;version?:bigint;name:string;purpose:string;steps:Step[]}>();
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.cadences.listCadenceVersions({page:{pageSize:25,pageToken:cursor}},{signal}),[cursor]));
  const history=useQuery(useCallback((signal:AbortSignal)=>historyId?api.cadences.listCadenceVersions({cadenceId:historyId,page:{pageSize:25,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),[historyId,historyCursor]));
  const mutation=useMutation({storageKey:"crm.sales.cadence.pending.v1",lookup:async({resourceId,key},signal)=>(await api.cadences.getCadenceVersion({cadenceId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,refresh:async()=>{await query.reload();await history.reload();}});
  const admin=me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  const edit=(value?:CadenceDefinitionVersion)=>{
    mutation.changed();
    setDraft(value?{id:value.cadenceId,version:value.version,name:value.name,purpose:value.purpose,steps:value.steps.map(s=>({action:s.action,subject:s.subject,templateId:s.templateId,templateVersion:s.templateVersion,delaySeconds:s.delaySeconds,condition:s.condition,stageId:s.stageId,minimumScore:s.minimumScore,minimumDealProbabilityBasisPoints:s.minimumDealProbabilityBasisPoints,otherwiseStep:s.otherwiseStep}))}:{id:newId(),name:"",purpose:"sales.followup",steps:[fresh()]});
  };
  const change=(index:number,patch:Partial<Step>)=>{mutation.changed();setDraft(old=>old?{...old,steps:old.steps.map((s,i)=>i===index?{...s,...patch}:s)}:old);};
  const description=(s:Pick<Step,"action"|"subject"|"templateId"|"delaySeconds"|"condition">)=>actionLabels[s.action]+" · "+(s.subject||s.templateId||"—")+" · "+s.delaySeconds+" сек. · "+conditions[s.condition];
  const blocked=mutation.busy||mutation.pending;
  return <Card title="Сценарии продаж">
    <p>Публикация создаёт неизменяемую редакцию сценария. Старые версии сохраняются. Участники исполняют закреплённую редакцию.</p>
    <QueryNotice query={query}/><QueryNotice query={me}/>
    {admin&&<Button disabled={blocked} onClick={()=>edit()}>Новый сценарий</Button>}
    {draft&&admin&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.cadences.publishCadenceVersion,{
        cadenceId:draft.id,name:draft.name,purpose:draft.purpose,steps:draft.steps.map(toWire),
        precondition:{idempotencyKey:mutation.key,...(draft.version!==undefined?{expectedVersion:draft.version}:{})}
      },draft.id),async()=>{setDraft(undefined);await query.reload();await history.reload();});
    }}>
      <FormGrid>
        <TextField label="Название сценария" value={draft.name} required onChange={e=>{mutation.changed();setDraft({...draft,name:e.target.value});}}/>
        <TextField label="Цель согласия" value={draft.purpose} required onChange={e=>{mutation.changed();setDraft({...draft,purpose:e.target.value});}}/>
      </FormGrid>
      {draft.steps.map((s,i)=><Card title={"Шаг "+(i+1)} key={i}>
        <FormGrid>
          <SelectField label="Действие" value={String(s.action)} onChange={e=>{const action=enumValue(e.target.value,actions,"Действие");change(i,{action,subject:"",templateId:"",templateVersion:action===A.EMAIL_INTENT?1n:0n});}}>
            {Object.entries(actionLabels).map(([v,label])=><option key={v} value={v}>{label}</option>)}
          </SelectField>
          {s.action===A.EMAIL_INTENT?<><TextField label="ID шаблона" value={s.templateId} required onChange={e=>change(i,{templateId:e.target.value})}/><TextField label="Версия шаблона" type="number" min={1} value={String(s.templateVersion)} required onChange={e=>change(i,{templateVersion:BigInt(e.target.value||"0")})}/></>:s.action!==A.WAIT?<TextField label="Название действия" value={s.subject} required onChange={e=>change(i,{subject:e.target.value})}/>:null}
          <TextField label="Задержка, секунды" type="number" min={0} max={31622400} value={String(s.delaySeconds)} required onChange={e=>change(i,{delaySeconds:Number(e.target.value)})}/>
          <SelectField label="Условие" value={String(s.condition)} onChange={e=>change(i,{condition:enumValue(e.target.value,conditionKinds,"Условие"),stageId:"",minimumScore:e.target.value===String(C.SCORE_AT_LEAST)?0:undefined,minimumDealProbabilityBasisPoints:e.target.value===String(C.DEAL_PROBABILITY_AT_LEAST)?0:undefined})}>
            {Object.entries(conditions).map(([v,label])=><option key={v} value={v}>{label}</option>)}
          </SelectField>
          {s.condition===C.STAGE_EQUALS&&<TextField label="ID этапа" value={s.stageId} required onChange={e=>change(i,{stageId:e.target.value})}/>}
          {s.condition===C.SCORE_AT_LEAST&&<TextField label="Минимальная оценка (0–100)" type="number" min={0} max={100} value={String(s.minimumScore??0)} onChange={e=>change(i,{minimumScore:Number(e.target.value)})}/>}
          {s.condition===C.DEAL_PROBABILITY_AT_LEAST&&<TextField label="Минимальная вероятность сделки (%)" type="number" min={0} max={100} step="0.01" value={String((s.minimumDealProbabilityBasisPoints??0)/100)} onChange={e=>change(i,{minimumDealProbabilityBasisPoints:Math.round(Number(e.target.value)*100)})}/>}
          <SelectField label="Если условие не выполнено" value={s.otherwiseStep===undefined?"":String(s.otherwiseStep)} onChange={e=>change(i,{otherwiseStep:e.target.value===""?undefined:Number(e.target.value)})}>
            <option value="">Завершить</option>{draft.steps.map((_,target)=>target>i?<option key={target} value={target}>Шаг {target+1}</option>:null)}
          </SelectField>
        </FormGrid>
        {i===draft.steps.length-1&&i>0&&<Button type="button" variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();setDraft({...draft,steps:draft.steps.slice(0,-1).map(s=>s.otherwiseStep===i?{...s,otherwiseStep:undefined}:s)});}}>Удалить последний шаг</Button>}
      </Card>)}
      <Button type="button" variant="secondary" disabled={blocked||draft.steps.length>=100} onClick={()=>{mutation.changed();setDraft({...draft,steps:[...draft.steps,fresh()]});}}>Добавить шаг</Button>{" "}
      <Button type="submit" disabled={blocked}>Опубликовать версию</Button>{" "}
      <Button type="button" variant="secondary" disabled={blocked} onClick={()=>setDraft(undefined)}>Закрыть редактор</Button>
    </form>}
    {query.data?.definitions.map(v=><Card title={v.name} key={v.cadenceId}>
      <p>Версия {String(v.version)} · {v.purpose}</p><ol>{v.steps.map((s,i)=><li key={i}>{description(s)}{s.action===A.EMAIL_INTENT&&<TemplatePreview id={s.templateId} version={s.templateVersion}/>}</li>)}</ol>
      {admin&&<Button variant="secondary" disabled={blocked} onClick={()=>edit(v)}>Новая редакция</Button>}{" "}
      <Button variant="secondary" onClick={()=>{setHistoryId(v.cadenceId);setHistoryCursor("");}}>История версий</Button>
      {" "}<Button variant="secondary" onClick={()=>setParticipantsId(old=>old===v.cadenceId?"":v.cadenceId)}>{participantsId===v.cadenceId?"Скрыть участников":"Участники"}</Button>
      {participantsId===v.cadenceId&&<CadenceEnrollmentPanel key={v.cadenceId} definition={v}/>}
    </Card>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {historyId&&<Card title="История сценария"><QueryNotice query={history}/>
      {history.data?.definitions.map(v=><section key={String(v.version)}><h3>{v.name} · версия {String(v.version)}</h3><ol>{v.steps.map((s,i)=><li key={i}>{description(s)}{s.action===A.EMAIL_INTENT&&<TemplatePreview id={s.templateId} version={s.templateVersion}/>}</li>)}</ol></section>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>setHistoryId("")}>Закрыть историю</Button>
    </Card>}
    <MutationNotice state={mutation}/>
  </Card>;
}
