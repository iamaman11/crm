import {useEffect,useRef,useState} from "react";
import type {MutationReceipt} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {registerNavigationBlocker} from "./navigation";

export const MAX_BULK_SELECTION=25;
type Status="ready"|"unknown"|"committed"|"unchanged"|"rejected";
export type BulkRow<K extends string>={resourceId:string;version:string;key:string;action:K;status:Status;requestId?:string};
type Restored<K extends string>={rows:BulkRow<K>[];unreadable:boolean};

function restore<K extends string>(storage:string,kinds:readonly K[]):Restored<K> {
  try {
    const raw=sessionStorage.getItem(storage);
    if(raw===null)return {rows:[],unreadable:false};
    const value:unknown=JSON.parse(raw);
    if(!Array.isArray(value)||!value.length||value.length>MAX_BULK_SELECTION)
      throw Error("invalid bulk marker");
    const rows:BulkRow<K>[]=[],ids=new Set<string>();
    for(const entry of value as unknown[]){
      if(!entry||typeof entry!=="object"||!("resourceId" in entry)||typeof entry.resourceId!=="string"||
        !entry.resourceId||ids.has(entry.resourceId)||!("version" in entry)||typeof entry.version!=="string"||
        !/^[1-9][0-9]{0,18}$/.test(entry.version)||!("key" in entry)||typeof entry.key!=="string"||
        !/^[a-f0-9-]{36}$/i.test(entry.key)||!("action" in entry)||!kinds.some(kind=>kind===entry.action)||!("status" in entry)||
        !(entry.status==="ready"||entry.status==="unknown"||entry.status==="committed"||
          entry.status==="unchanged"||entry.status==="rejected"))
        throw Error("invalid bulk row marker");
      ids.add(entry.resourceId);
      rows.push({resourceId:entry.resourceId,version:entry.version,key:entry.key,action:kinds.find(kind=>kind===entry.action)!,status:entry.status,
        ...("requestId" in entry&&typeof entry.requestId==="string"?{requestId:entry.requestId}:{})});
    }
    return {rows,unreadable:false};
  }catch{return {rows:[],unreadable:true};}
}

type Proof=Pick<MutationReceipt,"requestId"|"originalRequestId"|"resourceVersion">;
type Outcome={kind:"committed";receipt:MutationReceipt}|{kind:"unchanged"}|{kind:"unknown"};
type Options<T,K extends string,A>={storage:string;kinds:readonly K[];idOf:(resource:T)=>string;
  refresh:()=>void|Promise<void>;
  validate:(action:A,selected:readonly T[])=>void;
  execute:(row:BulkRow<K>,action:A,signal:AbortSignal)=>Promise<Outcome>;
  lookup:(row:BulkRow<K>,signal:AbortSignal)=>Promise<Proof|undefined>};

/** Shared browser orchestration of existing versioned owner commands.
 * No business data or command payload persists in the browser. */
export function useOwnerBulk<T extends {version:bigint},K extends string,A extends {kind:K}>(options:Options<T,K,A>) {
  const {storage,kinds,idOf,refresh,execute,lookup,validate}=options;
  const [restored]=useState(()=>restore(storage,kinds));
  const [rows,setRows]=useState(restored.rows);
  const [unreadable,setUnreadable]=useState(restored.unreadable);
  const [selected,setSelected]=useState<T[]>([]);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [details,setDetails]=useState<Record<string,string>>({});
  const current=useRef(rows),inFlight=useRef(false),live=useRef<A|null>(null);
  const locked=busy||unreadable||rows.length>0;
  const save=(next:BulkRow<K>[])=>{
    if(next.length)sessionStorage.setItem(storage,JSON.stringify(next));
    else sessionStorage.removeItem(storage);
    current.current=next;setRows(next);
  };
  const change=(resource:T,checked:boolean)=>{
    if(locked)return;
    setSelected(previous=>checked
      ?previous.some(row=>idOf(row)===idOf(resource))||previous.length>=MAX_BULK_SELECTION?previous:[...previous,resource]
      :previous.filter(row=>idOf(row)!==idOf(resource)));
  };
  const patch=(row:BulkRow<K>,status:Status,requestId?:string)=>{
    save(current.current.map(item=>item.key===row.key?{...row,status,...(requestId?{requestId}:{})}:item));
  };
  const detail=(row:BulkRow<K>,text:string)=>setDetails(previous=>({...previous,[row.resourceId]:text}));
  const send=async(row:BulkRow<K>,action:A,retry:boolean)=>{
    if(row.action!==action.kind)throw Error("Тип исходной операции не совпадает.");
    // Durable unknown marker BEFORE sending; a failure to persist prevents a write.
    patch(row,"unknown");
    let response:Outcome;
    try{response=await execute(row,action,AbortSignal.timeout(15000));}
    catch(error){
      const failure=api.decodeError(error);
      detail(row,failure.text);
      // A later rejection never proves the first outcome.
      if(!retry&&failure.outcome!=="unconfirmed")patch(row,"rejected");
      return;
    }
    // Storage failure after a successful RPC must leave the durable unknown
    // marker in place, not be classified as a rejected server command.
    {
      if(response.kind==="unchanged"){
        if(!retry){patch(row,"unchanged");detail(row,"Изменений не было.");}
        else detail(row,"Повтор не изменил запись; требуется квитанция исходной операции.");
      }else if(response.kind==="committed"&&response.receipt?.requestId&&
        response.receipt.resourceVersion===BigInt(row.version)+1n){
        patch(row,"committed",response.receipt.originalRequestId||response.receipt.requestId);
        detail(row,response.receipt.replayed?"Сохранено ранее; повторной записи нет.":"Запись подтверждена.");
      }else detail(row,"Ответ не подтверждает точную версию записи.");
    }
  };
  const perform=async(action:()=>Promise<void>)=>{
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setNotice("");
    try{await action();}
    catch(error){setNotice("Не удалось сохранить или проверить состояние группы: "+api.describeError(error));}
    finally{
      try{await refresh();}catch(error){setNotice("Не удалось обновить список: "+api.describeError(error));}
      inFlight.current=false;setBusy(false);
    }
  };
  const start=(action:A)=>void perform(async()=>{
    if(locked||!selected.length||selected.length>MAX_BULK_SELECTION)return;
    validate(action,selected);
    const existing=restore(storage,kinds);
    if(existing.unreadable||existing.rows.length){
      current.current=existing.rows;setRows(existing.rows);setUnreadable(existing.unreadable);return;
    }
    const batch:BulkRow<K>[]=selected.map(resource=>({resourceId:idOf(resource),version:resource.version.toString(),key:newId(),action:action.kind,status:"ready"}));
    save(batch);live.current=action;setSelected([]);
    for(const row of batch)await send(row,action,false);
  });
  const check=()=>void perform(async()=>{
    for(const row of current.current.filter(item=>item.status==="unknown")){
      try{
        const proof=await lookup(row,AbortSignal.timeout(15000));
        if(proof?.requestId&&proof.originalRequestId&&proof.resourceVersion===BigInt(row.version)+1n){
          patch(row,"committed",proof.originalRequestId);detail(row,"Найдена исходная квитанция.");
        }else detail(row,"Квитанция пока не найдена. Это не доказывает откат.");
      }catch(error){detail(row,api.describeError(error));}
    }
  });
  const retry=()=>void perform(async()=>{
    const action=live.current;
    if(!action)return;
    validate(action,[]);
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

