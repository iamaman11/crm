import {useCallback} from "react";
import {SelectField} from "@ultimate-crm/ui";
import type {ActorOrTeamOwner} from "@ultimate-crm/client/cloudflare";
import {api,timestamp} from "./api";
import {allOwners,ownerValue,ownerWire} from "./ownerCatalog";
import {useQuery,QueryNotice} from "./hooks";

export async function allPages<T>(load:(pageToken:string)=>Promise<{rows:T[];next:string}>):Promise<T[]> {
  const result:T[]=[];
  const seen=new Set<string>();
  let next="";
  do {
    const page=await load(next);
    result.push(...page.rows);
    next=page.next;
    if(next&&seen.has(next))throw Error("Повторный курсор");
    if(next)seen.add(next);
  }while(next);
  return result;
}
export function useStaff() {
  const query=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  return query;
}
export function useOwners() {return useQuery(useCallback(allOwners,[]));}
export function OwnerPicker({value,choices,name="owner",optional=false}:{value?:ActorOrTeamOwner|undefined;choices:ReadonlyArray<{value:string;label:string;eligible:boolean}>;name?:string;optional?:boolean}) {
  const chosen=ownerValue(value);
  return <SelectField label="Ответственный" name={name} defaultValue={chosen} required={!optional}>
    <option value="">{optional?"Без изменения":"Выберите сотрудника или команду"}</option>
    {choices.map(c=><option key={c.value} value={c.value} disabled={!c.eligible&&c.value!==chosen}>{c.label}</option>)}
    {chosen&&!choices.some(c=>c.value===chosen)&&<option value={chosen}>{chosen}</option>}
  </SelectField>;
}
export function requiredOwner(value:string) {
  const result=ownerWire(value);
  if(!result)throw Error("Выберите ответственного");
  return result;
}
export function localDateTime(value:{seconds:bigint;nanos:number}|undefined):string {
  if(!value)return "";
  const d=new Date(Number(value.seconds)*1000);
  return new Date(d.getTime()-d.getTimezoneOffset()*60_000).toISOString().slice(0,19);
}
export function dateBounds(day:string) {
  if(!day)return {};
  const d=new Date(day+"T00:00:00");
  const end=new Date(d);end.setDate(end.getDate()+1);
  return {start:timestamp(d.toISOString()),end:timestamp(end.toISOString())};
}
export function signedDay(value:string) {
  const d=new Date(value);
  return new Date(d.getTime()-d.getTimezoneOffset()*60_000).toISOString().slice(0,10);
}
export function numberOrUnknown(value:string) {
  if(!value)return undefined;
  if(!/^\d+$/.test(value))throw Error("Укажите целое неотрицательное число");
  return BigInt(value);
}
export function QueryStaffNotice({query}:{query:ReturnType<typeof useStaff>}) {return <QueryNotice query={query}/>;}
