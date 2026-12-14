import {useCallback,useState} from "react";
import {useQuery} from "./hooks";

export const boardFieldOptions=[
  {key:"owner",label:"Показывать ответственного"},
  {key:"amount",label:"Показывать сумму и вероятность"},
  {key:"forecast",label:"Показывать прогноз"},
  {key:"account",label:"Показывать клиента"},
  {key:"closeDate",label:"Показывать ожидаемое закрытие"},
] as const;
type Field=typeof boardFieldOptions[number]["key"];
type Fields=Readonly<Record<Field,boolean>>;
const defaults:Fields={owner:true,amount:true,forecast:true,account:true,closeDate:false};
type Preferences={key:string;fields:Fields;error:string};

async function readFields(identity:string|undefined,signal:AbortSignal):Promise<Preferences|undefined>{
  if(!identity)return undefined;
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(identity)));
  signal.throwIfAborted();
  const key="crm.board-card-fields.v1."+Array.from(digest,byte=>byte.toString(16).padStart(2,"0")).join("");
  try{
    const raw=localStorage.getItem(key);
    if(raw===null)return {key,fields:defaults,error:""};
    const value:unknown=JSON.parse(raw);
    if(value!==null&&typeof value==="object"&&
      "owner" in value&&typeof value.owner==="boolean"&&"amount" in value&&typeof value.amount==="boolean"&&
      "forecast" in value&&typeof value.forecast==="boolean"&&"account" in value&&typeof value.account==="boolean"&&
      "closeDate" in value&&typeof value.closeDate==="boolean")
      return {key,fields:{owner:value.owner,amount:value.amount,forecast:value.forecast,account:value.account,closeDate:value.closeDate},error:""};
  }catch{/* Device preference failure never changes owner visibility. */}
  return {key,fields:defaults,error:"Настройки карточек не прочитаны. Показаны стандартные поля."};
}

// The original signed member determines the device preference namespace.
// Only display flags are persisted, never a record, identity or permission.
export function useBoardFields(identity:string|undefined){
  const query=useQuery(useCallback((signal:AbortSignal)=>readFields(identity,signal),[identity]));
  const [override,setOverride]=useState<Preferences>();
  const loaded=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  const current=loaded&&override?.key===loaded.key?override:loaded;
  const fields=current?.fields??defaults;
  const save=(next:Fields)=>{
    if(!current)return;
    try{
      localStorage.setItem(current.key,JSON.stringify(next));
      setOverride({key:current.key,fields:next,error:""});
    }catch{
      setOverride({...current,error:"Настройки карточек не сохранены. Повторите попытку."});
    }
  };
  return {fields,ready:!!current,error:current?.error||query.error,
    change:(field:Field,visible:boolean)=>save({...fields,[field]:visible}),
    reset:()=>save(defaults),retry:()=>{setOverride(undefined);void query.reload().catch(()=>{});}};
}
