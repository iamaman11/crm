import {useCallback,useState} from "react";
import {Button,Card,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import type {Contract} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {QueryNotice,useQuery} from "./hooks";
import {ServiceTermsEditor,serviceDraft,serviceInput,serviceReady} from "./ServiceTermsEditor";
import type {ServiceTermsDraft} from "./ServiceTermsEditor";

type PlanRef={planId:string;version:bigint};
type LineDraft={terms:ServiceTermsDraft;agreedPlan:PlanRef|undefined};
type ServiceInput={defaults:ReturnType<typeof serviceInput>;lines:Array<{
  line:{lineIndex:number;catalogItemId:string;catalogItemVersionId:string;priceBookVersionId:string};
  terms:ReturnType<typeof serviceInput>;agreedPlan?:PlanRef;
}>};
export function ContractLineTermsEditor({contract,disabled,changed,onSave}:{contract:Contract;disabled:boolean;changed:()=>void;onSave:(terms:ServiceInput,effectiveFrom:string,reason:string)=>void}){
  const existing=contract.revisions.at(-1)?.terms?.serviceTerms;
  const [defaults,setDefaults]=useState(()=>serviceDraft(existing?.defaults));
  const [lines,setLines]=useState<Record<number,LineDraft>>(()=>Object.fromEntries((existing?.lines??[]).flatMap(l=>l.line?[[l.line.lineIndex,{terms:serviceDraft(l.terms),agreedPlan:l.agreedPlan?{planId:l.agreedPlan.planId,version:l.agreedPlan.version}:undefined}]]:[])));
  const [effective,setEffective]=useState("");
  const [reason,setReason]=useState("");
  const [index,setIndex]=useState("");
  const [cursor,setCursor]=useState("");
  const source=contract.source?.lines??[];
  const line=index===""?undefined:source[Number(index)];
  const current=index===""?undefined:lines[Number(index)];
  const query=useQuery(useCallback((signal:AbortSignal)=>line?api.subscriptions.listSubscriptionPlans({page:{pageSize:100,pageToken:cursor}},{signal}):Promise.resolve(undefined),[line,cursor]));
  const plans=query.data?.plans.filter(p=>p.catalogItemId===line?.catalogItemId&&p.catalogItemVersionId===line?.catalogItemVersionId&&p.priceBookVersionId===line?.priceBookVersionId)??[];
  const planKey=(p:PlanRef|undefined)=>p?JSON.stringify([p.planId,p.version.toString()]):"";
  const update=(patch:Partial<LineDraft>)=>{if(index==="")return;const i=Number(index);setLines(v=>({...v,[i]:{...(v[i]??{terms:serviceDraft(),agreedPlan:undefined}),...patch}}));changed();};
  const ready=!!effective&&!!reason.trim()&&serviceReady(defaults)&&Object.entries(lines).every(([i,l])=>!!source[Number(i)]&&serviceReady(l.terms));
  return <Card title="Договорные условия обслуживания по позициям">
    <p>Новая редакция действует с указанной даты. Условия существующих обращений и зарегистрированных экземпляров не переписываются.</p>
    <h3>Общие условия договора</h3>
    <ServiceTermsEditor value={defaults} disabled={disabled} onChange={v=>{setDefaults(v);changed();}}/>
    <FormGrid>
      <SelectField label="Позиция для индивидуальных условий" value={index} disabled={disabled} onChange={e=>{setIndex(e.target.value);setCursor("");}}>
        <option value="">Выберите позицию</option>
        {source.map((l,i)=><option key={i} value={String(i)}>{i+1}. {l.itemName}{lines[i]?" (настроена)":""}</option>)}
      </SelectField>
    </FormGrid>
    {line&&<>
      <ServiceTermsEditor key={index} value={current?.terms??serviceDraft()} disabled={disabled} onChange={v=>update({terms:v})}/>
      <SelectField label="Согласованный тариф этой позиции" value={planKey(current?.agreedPlan)} disabled={disabled} onChange={e=>{
        const plan=plans.find(p=>planKey(p)===e.target.value);
        update({agreedPlan:plan?{planId:plan.planId,version:plan.version}:undefined});
      }}>
        <option value="">Без согласованного тарифа</option>
        {current?.agreedPlan&&!plans.some(p=>planKey(p)===planKey(current?.agreedPlan))&&<option value={planKey(current.agreedPlan)}>{current.agreedPlan.planId} v{current.agreedPlan.version.toString()} (закреплённая версия)</option>}
        {plans.map(p=><option key={planKey(p)} value={planKey(p)}>{p.label} · v{p.version.toString()}</option>)}
      </SelectField>
      <QueryNotice query={query}/>
      {cursor&&<Button variant="secondary" type="button" disabled={disabled||query.busy} onClick={()=>setCursor("")}>В начало тарифов</Button>}
      {query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" type="button" disabled={disabled||query.busy} onClick={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}>Другие тарифы</Button>}
      <Button variant="secondary" type="button" disabled={disabled||!current} onClick={()=>{setLines(v=>{const next={...v};delete next[Number(index)];return next;});changed();}}>Убрать индивидуальные условия и тариф позиции</Button>
    </>}
    <FormGrid>
      <TextField label="Начало новой редакции обслуживания" type="datetime-local" value={effective} disabled={disabled} onChange={e=>{setEffective(e.target.value);changed();}}/>
      <TextField label="Причина изменения обслуживания" value={reason} disabled={disabled} onChange={e=>{setReason(e.target.value);changed();}}/>
    </FormGrid>
    <Button disabled={disabled||!ready} onClick={()=>onSave({defaults:serviceInput(defaults),lines:Object.entries(lines).map(([key,l])=>{
      const i=Number(key),line=source[i];if(!line)throw Error("Позиция не найдена");
      return {line:{lineIndex:i,catalogItemId:line.catalogItemId,catalogItemVersionId:line.catalogItemVersionId,priceBookVersionId:line.priceBookVersionId},terms:serviceInput(l.terms),...(l.agreedPlan?{agreedPlan:l.agreedPlan}:{})};
    })},effective,reason)}>Сохранить новую редакцию условий обслуживания</Button>
  </Card>;
}
