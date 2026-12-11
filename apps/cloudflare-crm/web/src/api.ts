import { createCloudflareCrmClient } from "@ultimate-crm/client/cloudflare";
export const api=createCloudflareCrmClient(window.location.origin);
export const newId=()=>crypto.randomUUID();
export function field(data:FormData,name:string):string {
  const value=data.get(name);
  if(typeof value!=="string")throw Error("Поле не заполнено: "+name);
  return value;
}
export function timestamp(value:string) {
  if(!value)return undefined;
  const ms=Date.parse(value);
  if(!Number.isFinite(ms))throw Error("Некорректная дата");
  const seconds=Math.floor(ms/1000);
  return {seconds:BigInt(seconds),nanos:(ms-seconds*1000)*1000000};
}
export const workspaceDisplayTimezones=["","UTC","Europe/Warsaw","Europe/Minsk","Europe/London","America/New_York","America/Los_Angeles","Asia/Dubai","Asia/Singapore"] as const;
let workspaceFormatLocale="ru-RU";
let workspaceDisplayTimezone="";
export function setWorkspaceDisplayTimezone(zone:string) {
  workspaceDisplayTimezone=workspaceDisplayTimezones.some(value=>value===zone)?zone:"";
}
export function setWorkspaceFormatLocale(locale:string) {
  workspaceFormatLocale=["ru-RU","en-GB","pl-PL"].includes(locale)?locale:"ru-RU";
}
export function dateMillisText(value:number,timeZone?:string):string {
  const zone=timeZone??workspaceDisplayTimezone;
  return new Date(value).toLocaleString(workspaceFormatLocale,zone?{timeZone:zone}:undefined);
}
export function dateText(value:{seconds:bigint;nanos:number}|undefined):string {
  if(!value)return "—";
  return dateMillisText(Number(value.seconds)*1000+Math.floor(value.nanos/1000000));
}
