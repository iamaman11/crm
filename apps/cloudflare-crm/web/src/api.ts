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
let workspaceFormatLocale="ru-RU";
export function setWorkspaceFormatLocale(locale:string) {
  workspaceFormatLocale=["ru-RU","en-GB","pl-PL"].includes(locale)?locale:"ru-RU";
}
export function dateMillisText(value:number,timeZone?:string):string {
  return new Date(value).toLocaleString(workspaceFormatLocale,timeZone?{timeZone}:undefined);
}
export function dateText(value:{seconds:bigint;nanos:number}|undefined):string {
  if(!value)return "—";
  return dateMillisText(Number(value.seconds)*1000+Math.floor(value.nanos/1000000));
}
