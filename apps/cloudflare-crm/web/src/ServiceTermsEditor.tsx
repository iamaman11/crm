import {useCallback,useState} from "react";
import {Button,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {CasePriority,WarrantyDurationUnit,WarrantyStartKind} from "@ultimate-crm/client/cloudflare";
import type {CommercialServiceTerms,ServiceSlaPolicyReference} from "@ultimate-crm/client/cloudflare";
import {api,dateText,timestamp} from "./api";
import {useQuery,QueryNotice} from "./hooks";

type Mode="inherit"|"none"|"defined";
type Priority="low"|"normal"|"high"|"urgent";
const priorities:ReadonlyArray<{key:Priority;value:CasePriority;label:string}>=[
  {key:"low",value:CasePriority.LOW,label:"Низкий"},
  {key:"normal",value:CasePriority.NORMAL,label:"Обычный"},
  {key:"high",value:CasePriority.HIGH,label:"Высокий"},
  {key:"urgent",value:CasePriority.URGENT,label:"Срочный"},
];
type PolicyRef={policyId:string;version:bigint};
export type ServiceTermsDraft={
  slaMode:Mode;warrantyMode:Mode;policies:Partial<Record<Priority,PolicyRef>>;
  startKind:WarrantyStartKind;fixedStart:string;originalFixedStart:{seconds:bigint;nanos:number}|undefined;durationUnit:WarrantyDurationUnit;
  duration:string;timezone:string;covered:string;excluded:string;survives:boolean;
};
function localDate(value:{seconds:bigint;nanos:number}|undefined){
  if(!value)return "";
  const d=new Date(Number(value.seconds)*1000+value.nanos/1000000);
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
export function serviceDraft(value?:CommercialServiceTerms):ServiceTermsDraft{
  const w=value?.warranty;
  return {slaMode:value?.sla?"defined":value?.slaDisabled?"none":"inherit",
    warrantyMode:w?"defined":value?.warrantyDisabled?"none":"inherit",
    policies:Object.fromEntries(priorities.flatMap(({key})=>{
      const r:ServiceSlaPolicyReference|undefined=value?.sla?.[key];
      return r?[[key,{policyId:r.policyId,version:r.version}]]:[];
    })),
    startKind:w?.startKind??WarrantyStartKind.DELIVERY,
    fixedStart:localDate(w?.fixedStart),originalFixedStart:w?.fixedStart?{seconds:w.fixedStart.seconds,nanos:w.fixedStart.nanos}:undefined,
    durationUnit:w?.durationUnit??WarrantyDurationUnit.CALENDAR_MONTHS,
    duration:w?.duration.toString()??"12",timezone:w?.timezone??"UTC",
    covered:w?.coveredServiceCodes.join("; ")??"",excluded:w?.excludedServiceCodes.join("; ")??"",
    survives:w?.survivesContractEnd??false};
}
const codes=(value:string)=>value.split(";").map(v=>v.trim()).filter(Boolean);
export function serviceReady(value:ServiceTermsDraft){
  const warranty=value.warrantyMode!=="defined"||(/^\d+$/.test(value.duration)&&Number(value.duration)>0
    &&Number(value.duration)<=(value.durationUnit===WarrantyDurationUnit.CALENDAR_DAYS?36500:1200)
    &&!!value.timezone.trim()&&codes(value.covered).length>0
    &&new Set([...codes(value.covered),...codes(value.excluded)]).size===codes(value.covered).length+codes(value.excluded).length
    &&(value.startKind!==WarrantyStartKind.FIXED||!!value.fixedStart));
  return warranty&&(value.slaMode!=="defined"||priorities.every(({key})=>!!value.policies[key]));
}
export function hasServiceCommitment(value:ServiceTermsDraft){return value.slaMode==="defined"||value.warrantyMode==="defined";}
export function serviceInput(value:ServiceTermsDraft){
  if(!serviceReady(value))throw Error("Заполните договорные условия обслуживания");
  const ref=(key:Priority)=>{const p=value.policies[key];if(!p)throw Error("Политика SLA не выбрана");return p;};
  const fixedStart=()=>{const t=value.originalFixedStart&&localDate(value.originalFixedStart)===value.fixedStart?value.originalFixedStart:timestamp(value.fixedStart);if(!t)throw Error("Дата начала гарантии не задана");return t;};
  return {
    slaDisabled:value.slaMode==="none",warrantyDisabled:value.warrantyMode==="none",
    ...(value.slaMode==="defined"?{sla:{low:ref("low"),normal:ref("normal"),high:ref("high"),urgent:ref("urgent")}}:{}),
    ...(value.warrantyMode==="defined"?{warranty:{
      startKind:value.startKind,durationUnit:value.durationUnit,duration:Number(value.duration),
      ...(value.startKind===WarrantyStartKind.FIXED?{fixedStart:fixedStart()}:{}),
      timezone:value.timezone.trim(),coveredServiceCodes:codes(value.covered),excludedServiceCodes:codes(value.excluded),
      survivesContractEnd:value.survives,
    }}:{}),
  };
}
const modes:ReadonlyArray<{value:Mode;label:string}>=[{value:"inherit",label:"Наследовать"},{value:"none",label:"Явно не предоставлять"},{value:"defined",label:"Задать условия"}];
export function ServiceTermsEditor({value,onChange,disabled=false}:{value:ServiceTermsDraft;onChange:(value:ServiceTermsDraft)=>void;disabled?:boolean}){
  const update=(patch:Partial<ServiceTermsDraft>)=>onChange({...value,...patch});
  const [cursor,setCursor]=useState("");
  const policies=useQuery(useCallback((signal:AbortSignal)=>value.slaMode==="defined"?
    api.supportSla.listSlaPolicies({page:{pageSize:100,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [cursor,value.slaMode]));
  const policyKey=(p:PolicyRef|undefined)=>p?JSON.stringify([p.policyId,p.version.toString()]):"";
  return <section aria-label="Условия обслуживания">
    <FormGrid>
      <SelectField label="Договорной SLA" value={value.slaMode} disabled={disabled} onChange={e=>update({slaMode:e.target.value as Mode})}>
        {modes.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}
      </SelectField>
      <SelectField label="Гарантия" value={value.warrantyMode} disabled={disabled} onChange={e=>update({warrantyMode:e.target.value as Mode})}>
        {modes.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}
      </SelectField>
    </FormGrid>
    {value.slaMode==="defined"&&<>
      <QueryNotice query={policies}/>
      <FormGrid>{priorities.map(({key,value:priority,label})=>{
        const chosen=value.policies[key];
        const available=policies.data?.policies.filter(p=>p.contractualOnly&&p.active&&p.priority===priority)??[];
        return <SelectField key={key} label={"SLA: "+label} value={policyKey(chosen)} disabled={disabled} onChange={e=>{
          const p=available.find(p=>policyKey(p)===e.target.value);
          const next={...value.policies};if(p)next[key]={policyId:p.policyId,version:p.version};else delete next[key];update({policies:next});
        }}>
          <option value="">Выберите договорную политику</option>
          {chosen&&!available.some(p=>policyKey(p)===policyKey(chosen))&&<option value={policyKey(chosen)}>{chosen.policyId} · v{chosen.version.toString()} (закреплённая версия)</option>}
          {available.map(p=><option key={policyKey(p)} value={policyKey(p)}>{p.policyId} · v{p.version.toString()} · {p.firstResponseSeconds.toString()} / {p.resolutionSeconds.toString()} с</option>)}
        </SelectField>;
      })}</FormGrid>
      {cursor&&<Button type="button" variant="secondary" disabled={disabled||policies.busy} onClick={()=>setCursor("")}>В начало политик</Button>}
      {policies.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={disabled||policies.busy} onClick={()=>setCursor(policies.data?.pageInfo?.nextPageToken??"")}>Другие политики</Button>}
      <p>Выбираются точные версии договорных политик. Обычная политика очереди задаётся отдельно.</p>
    </>}
    {value.warrantyMode==="defined"&&<FormGrid>
      <SelectField label="Начало гарантии" value={String(value.startKind)} disabled={disabled} onChange={e=>update({startKind:Number(e.target.value) as WarrantyStartKind})}>
        <option value={WarrantyStartKind.DELIVERY}>Поставка</option><option value={WarrantyStartKind.INSTALLATION}>Установка</option>
        <option value={WarrantyStartKind.ACCEPTANCE}>Приёмка</option><option value={WarrantyStartKind.FIXED}>Фиксированная дата</option>
      </SelectField>
      {value.startKind===WarrantyStartKind.FIXED&&<TextField label="Фиксированное начало" type="datetime-local" value={value.fixedStart} disabled={disabled} onChange={e=>update({fixedStart:e.target.value})}/>}
      <SelectField label="Единица гарантийного срока" value={String(value.durationUnit)} disabled={disabled} onChange={e=>update({durationUnit:Number(e.target.value) as WarrantyDurationUnit})}>
        <option value={WarrantyDurationUnit.CALENDAR_MONTHS}>Календарные месяцы</option><option value={WarrantyDurationUnit.CALENDAR_DAYS}>Календарные дни</option>
      </SelectField>
      <TextField label="Срок гарантии" value={value.duration} disabled={disabled} onChange={e=>update({duration:e.target.value})}/>
      <TextField label="Часовой пояс IANA" value={value.timezone} disabled={disabled} onChange={e=>update({timezone:e.target.value})}/>
      <TextField label="Коды покрываемых услуг (через ;)" value={value.covered} disabled={disabled} onChange={e=>update({covered:e.target.value})}/>
      <TextField label="Коды исключений (через ;)" value={value.excluded} disabled={disabled} onChange={e=>update({excluded:e.target.value})}/>
      <SelectField label="После окончания договора" value={String(value.survives)} disabled={disabled} onChange={e=>update({survives:e.target.value==="true"})}>
        <option value="false">Гарантия только при действующем договоре</option><option value="true">Гарантия сохраняется до своего окончания</option>
      </SelectField>
    </FormGrid>}
  </section>;
}
export function ServiceTermsSummary({value}:{value:CommercialServiceTerms|undefined}){
  if(!value)return <p>Условия обслуживания наследуются.</p>;
  return <section><p>SLA: {value.sla?priorities.map(({key,label})=>label+": "+(value.sla?.[key]?.policyId??"—")+" v"+(value.sla?.[key]?.version.toString()??"—")).join("; "):value.slaDisabled?"явно не предоставляется":"наследуется"}</p>
    {value.warranty?<p>Гарантия: {value.warranty.duration} {value.warranty.durationUnit===WarrantyDurationUnit.CALENDAR_MONTHS?"мес.":"дн."} · {value.warranty.timezone} · {value.warranty.startKind===WarrantyStartKind.FIXED?dateText(value.warranty.fixedStart):value.warranty.startKind===WarrantyStartKind.DELIVERY?"от поставки":value.warranty.startKind===WarrantyStartKind.INSTALLATION?"от установки":"от приёмки"} · покрытие {value.warranty.coveredServiceCodes.join(", ")} · исключения {value.warranty.excludedServiceCodes.join(", ")||"—"} · {value.warranty.survivesContractEnd?"сохраняется после окончания договора":"только при действующем договоре"}</p>:<p>Гарантия: {value.warrantyDisabled?"явно не предоставляется":"наследуется"}</p>}
  </section>;
}
