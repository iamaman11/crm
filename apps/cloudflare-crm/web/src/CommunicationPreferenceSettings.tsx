import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {MemberRole,PreferenceChannel as C,PreferenceMode as M,type ContactPreferenceSettings} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {humanMember} from "./memberCatalog";
import {PartyPicker} from "./Pickers";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice} from "./hooks";
import styles from "./TelegramScreen.module.css";

const channels=[
  {id:C.TELEGRAM,label:"Telegram"},{id:C.EMAIL,label:"Email"},
  {id:C.WEB_CHAT,label:"Web Chat"},{id:C.SMS,label:"SMS"},{id:C.TELEPHONY,label:"Телефония"},
] as const;
const modes=[
  {id:M.NO_PREFERENCE,label:"Без предпочтения"},
  {id:M.PREFERRED,label:"Предпочтительный"},
  {id:M.AVOID,label:"Не использовать"},
] as const;
const formatTime=(minute:number)=>String(Math.floor(minute/60)).padStart(2,"0")+":"+String(minute%60).padStart(2,"0");
function readTime(value:string):number|undefined{
  const match=/^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(value);
  return match?Number(match[1])*60+Number(match[2]):undefined;
}
async function recover({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.communicationPreferences.getPreferenceReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function Editor({partyId,channel,id,existing,admin,refresh}:{partyId:string;channel:C;id:string;existing?:ContactPreferenceSettings;admin:boolean;refresh:()=>Promise<unknown>}){
  const [mode,setMode]=useState(existing?.mode??M.NO_PREFERENCE);
  const [support,setSupport]=useState(existing?.includeSupportReplies??false);
  const [quiet,setQuiet]=useState(!!existing?.quietHours);
  const [zone,setZone]=useState(existing?.quietHours?.timezone??"");
  const [start,setStart]=useState(formatTime(existing?.quietHours?.startMinute??22*60));
  const [end,setEnd]=useState(formatTime(existing?.quietHours?.endMinute??8*60));
  const [limit,setLimit]=useState(existing?.dailyLimit?.toString()??"");
  const mutation=useMutation({storageKey:"crm.communication.preference.v1:"+id,readOnlyRecovery:true,lookup:recover,refresh});
  const disabled=!admin||mutation.busy||mutation.pending;
  const startMinute=readTime(start),endMinute=readTime(end);
  const count=limit===""?undefined:Number(limit);
  const validLimit=count===undefined||(Number.isInteger(count)&&count>=1&&count<=4294967295);
  const validQuiet=!quiet||(zone.trim()===zone&&zone.length>0&&zone.length<=128&&startMinute!==undefined&&endMinute!==undefined&&startMinute!==endMinute);
  const changed=()=>{
    mutation.changed();
  };
  return <section className={styles.settingsForm} aria-label="Правила общения с клиентом">
    {!existing&&<p>Индивидуальные настройки ещё не заданы.</p>}
    <label>Предпочтение канала<select aria-label="Предпочтение канала" value={mode} disabled={disabled} onChange={event=>{
      const selected=modes.find(value=>value.id===Number(event.target.value));
      if(selected){setMode(selected.id);changed();}
    }}>{modes.map(value=><option key={value.id} value={value.id}>{value.label}</option>)}</select></label>
    <label><input type="checkbox" checked={support} disabled={disabled} onChange={event=>{setSupport(event.target.checked);changed();}}/> Применять ограничения также к ответам на входящие обращения</label>
    <label><input type="checkbox" checked={quiet} disabled={disabled} onChange={event=>{setQuiet(event.target.checked);changed();}}/> Тихие часы</label>
    {quiet&&<>
      <label>Часовой пояс клиента<input value={zone} placeholder="Europe/Warsaw" maxLength={128} disabled={disabled} onChange={event=>{setZone(event.target.value);changed();}}/></label>
      <label>Начало тихих часов<input type="time" value={start} disabled={disabled} onChange={event=>{setStart(event.target.value);changed();}}/></label>
      <label>Конец тихих часов<input type="time" value={end} disabled={disabled} onChange={event=>{setEnd(event.target.value);changed();}}/></label>
      <p>Период может переходить через полночь. Укажите часовой пояс клиента, а не компьютера сотрудника.</p>
    </>}
    <label>Максимум начатых отправок за последние 24 часа<input type="number" inputMode="numeric" min={1} max={4294967295} step={1} value={limit} placeholder="Без ограничения" disabled={disabled} onChange={event=>{setLimit(event.target.value);changed();}}/></label>
    <p>Предпочтение не выдаёт согласие, не меняет адресата и не перенаправляет переписку. Неподтверждённая попытка отправки тоже учитывается в частоте.</p>
    <p>Без отдельного разрешения применять ограничения к входящим обращениям обычные ответы поддержки не ограничиваются этими настройками.</p>
    {(channel===C.EMAIL||channel===C.TELEPHONY)&&<p>Для этого канала сохраняются настройки. В текущем контуре нет внешней отправки письма или начала звонка.</p>}
    {admin?<Button type="button" disabled={disabled||!validQuiet||!validLimit} onClick={()=>{
      if(disabled||!validQuiet||!validLimit)return;
      const quietHours=quiet&&startMinute!==undefined&&endMinute!==undefined?{timezone:zone,startMinute,endMinute}:undefined;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.communicationPreferences.saveContactPreferences>[0])=>api.communicationPreferences.saveContactPreferences(input),{
        partyId,channel,mode,includeSupportReplies:support,
        ...(quietHours?{quietHours}:{}),...(count===undefined?{}:{dailyLimit:count}),
        precondition:{idempotencyKey:mutation.key,...(existing?{expectedVersion:existing.version}:{})},
      },id),refresh);
    }}>Сохранить правила общения</Button>:<p>Изменять правила может администратор.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}
function SelectedPreferences({partyId,channel}:{partyId:string;channel:C}){
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!!me.data?.active&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email)&&!me.stale&&!me.error;
  const query=useQuery(useCallback((signal:AbortSignal)=>api.communicationPreferences.getContactPreferences({partyId,channel},{signal}),[partyId,channel]));
  const refresh=useCallback(async()=>{await query.reload();},[query.reload]);
  const data=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  return <>
    <QueryNotice query={me}/><QueryNotice query={query}/>
    {data?.preferenceId&&<Editor key={data.preferenceId+":"+(data.settings?.version.toString()??"new")}
      id={data.preferenceId} partyId={partyId} channel={channel} admin={admin} refresh={refresh}
      {...(data.settings?{existing:data.settings}:{})}/>}
  </>;
}
export function CommunicationPreferenceSettings({initialPartyId=""}:{initialPartyId?:string}){
  const [open,setOpen]=useState(false);
  const [partyId,setPartyId]=useState(initialPartyId);
  const [channel,setChannel]=useState<C>(C.TELEGRAM);
  return <section aria-label="Предпочтения коммуникаций">
    <Button type="button" variant="secondary" onClick={()=>setOpen(!open)}>{open?"Закрыть правила общения":"Настройки общения с клиентом"}</Button>
    {open&&<>
      {!initialPartyId&&<PartyPicker label="Клиент для настроек общения" value={partyId} onSelect={setPartyId} required={false}/>}
      {partyId&&<>
        <label>Канал общения<select aria-label="Канал общения" value={channel} onChange={event=>{
          const selected=channels.find(value=>value.id===Number(event.target.value));if(selected)setChannel(selected.id);
        }}>{channels.map(value=><option key={value.id} value={value.id}>{value.label}</option>)}</select></label>
        <SelectedPreferences key={partyId+":"+channel} partyId={partyId} channel={channel}/>
      </>}
      {!partyId&&<p>Выберите клиента, чтобы просмотреть его правила общения.</p>}
    </>}
  </section>;
}
