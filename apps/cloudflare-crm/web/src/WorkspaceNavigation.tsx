import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import {Button,RecordPanel,TextField} from "@ultimate-crm/ui";
import {api} from "./api";
import {useQuery,QueryNotice} from "./hooks";
import {navigateTo} from "./navigation";
import {isDiscoveryQuery,searchHref} from "./routes";
import type {Route} from "./routes";
import {decodePreferences,exactRecordKey,navigationLabels,recordKey,rememberRecord,rememberSearchChoice,resolveReferences,routeReference,searchNavigation,NAVIGATION_LIMIT} from "./workspaceNavigationRecords";
import type {NavigationPreferences,NavigationRecord,NavigationResults,NavigationRef} from "./workspaceNavigationRecords";

type ScopedPreferences={scope:string;data:NavigationPreferences};
const emptyResults=():NavigationResults=>({records:[],unconfirmed:0});
const storageKey=(scope:string)=>"crm.navigation.v1."+scope;
// The frozen Access ledger has one globally unique email per member and
// forbids tenant reparenting. The origin already isolates deployments.
// Re-read this server-owned identity before every opening; never use caller
// identity, a browser-provided tenant, or a cached role as authorization.
async function membershipScope(signal:AbortSignal):Promise<string>{
  const member=(await api.members.getMyMembership({},{signal})).member;
  if(!member?.active||!member.email)return "";
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(member.email)));
  signal.throwIfAborted();
  return Array.from(digest,value=>value.toString(16).padStart(2,"0")).join("");
}

export function WorkspaceNavigation({route}:{route:Route}){
  const current=useMemo(()=>routeReference(route),[route]);
  const [enabled,setEnabled]=useState(()=>!!current);
  const [open,setOpen]=useState(false);
  const [term,setTerm]=useState("");
  const [submitted,setSubmitted]=useState("");
  const [stored,setStored]=useState<ScopedPreferences>();
  const [storageError,setStorageError]=useState("");
  const lastVisit=useRef("");
  const membership=useQuery(useCallback((signal:AbortSignal)=>enabled?membershipScope(signal):Promise.resolve(""),[enabled]));
  const scope=!membership.busy&&!membership.error&&!membership.stale?membership.data??"":"";
  useEffect(()=>{if(current)setEnabled(true);},[current]);
  useEffect(()=>{
    if(!scope)return;
    const visit=JSON.stringify([scope,current??null]);
    if(stored?.scope===scope&&lastVisit.current===visit)return;
    lastVisit.current=visit;
    let data:NavigationPreferences;
    if(stored?.scope===scope)data=stored.data;
    else{
      try{data=decodePreferences(localStorage.getItem(storageKey(scope)));setStorageError("");}
      catch{data={recent:[],favorites:[],popular:[]};setStorageError("Навигационные настройки не удалось прочитать.");}
    }
    const recent=current?rememberRecord(data.recent,current):data.recent;
    if(stored?.scope!==scope||recent!==data.recent)
      setStored({scope,data:{...data,recent}});
  },[scope,current,stored]);
  useEffect(()=>{
    if(!scope||stored?.scope!==scope)return;
    try{localStorage.setItem(storageKey(scope),JSON.stringify(stored.data));}
    catch{setStorageError("Настройки не сохранены на этом устройстве.");}
  },[scope,stored]);
  const preferences=stored?.scope===scope?stored.data:undefined;
  const showingSearch=!!submitted&&submitted===term.trim();
  const saved=useQuery(useCallback((signal:AbortSignal)=>open&&scope&&preferences&&!showingSearch?
    resolveReferences([...preferences.recent,...preferences.favorites,...preferences.popular.map(item=>item.ref)],signal):Promise.resolve(emptyResults()),[open,scope,preferences,showingSearch]));
  const query=useQuery(useCallback((signal:AbortSignal)=>open&&scope&&submitted&&submitted===term.trim()?
    searchNavigation(submitted,signal):Promise.resolve(emptyResults()),[open,scope,submitted,term]));
  const show=useCallback(()=>{
    if(document.querySelector("dialog[open]"))return;
    setTerm("");setSubmitted("");setOpen(true);
    if(enabled)void membership.reload().catch(()=>{});
    else setEnabled(true);
  },[enabled,membership.reload]);
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if(event.repeat||event.altKey||event.shiftKey||!(event.ctrlKey||event.metaKey)||event.key.toLowerCase()!=="k"||
        document.querySelector("dialog[open]"))return;
      event.preventDefault();show();
    };
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[show]);
  const openLink=(href:string)=>{if(navigateTo(href))setOpen(false);};
  const pinned=(ref:NavigationRef)=>preferences?.favorites.some(item=>exactRecordKey(item)===exactRecordKey(ref))??false;
  const toggle=(ref:NavigationRef)=>{
    if(!scope||!preferences)return;
    const favorites=pinned(ref)?preferences.favorites.filter(item=>exactRecordKey(item)!==exactRecordKey(ref)):
      rememberRecord(preferences.favorites,ref);
    setStored({scope,data:{...preferences,favorites}});
  };
  const choose=(row:NavigationRecord,fromSearch:boolean)=>{
    if(!navigateTo(row.href))return;
    if(fromSearch&&scope)setStored(previous=>previous?.scope===scope?
      {scope,data:{...previous.data,popular:rememberSearchChoice(previous.data.popular,row.ref)}}:previous);
    setOpen(false);
  };
  const display=(rows:NavigationRecord[],fromSearch=false)=>rows.length===0?<p>Нет доступных записей.</p>:
    <ul>{rows.map(row=><li key={recordKey(row.ref)}>
      <a href={row.href} onClick={event=>{event.preventDefault();choose(row,fromSearch);}}>{row.title}</a>
      {" · "}<small>{navigationLabels[row.ref.kind]}</small>{" "}
      <button type="button" className="crm-button crm-button-secondary"
        aria-label={(pinned(row.ref)?"Убрать из избранного: ":"В избранное: ")+row.title}
        aria-pressed={pinned(row.ref)}
        onClick={()=>toggle(row.ref)} disabled={!pinned(row.ref)&&(preferences?.favorites.length??0)>=NAVIGATION_LIMIT&&!preferences?.favorites.some(item=>recordKey(item)===recordKey(row.ref))}>
        {pinned(row.ref)?"Убрать":"В избранное"}
      </button>
    </li>)}</ul>;
  const confirmed=(!saved.busy&&!saved.error&&!saved.stale)?saved.data?.records??[]:[];
  const byKey=new Map(confirmed.map(row=>[exactRecordKey(row.ref),row]));
  const selectedRows=(refs:NavigationRef[])=>refs.flatMap(ref=>{
    const row=byKey.get(exactRecordKey(ref));return row?[row]:[];
  });
  const valid=isDiscoveryQuery(term);
  return <>
    <button type="button" className="crm-button crm-button-secondary" onClick={show}
      aria-keyshortcuts="Control+k Meta+k">Быстрый переход</button>
    <RecordPanel open={open} title="Быстрый переход" onClose={()=>setOpen(false)}>
      <QueryNotice query={membership}/>
      {!membership.busy&&!membership.error&&!scope&&<p role="status">Нет подтверждённого активного членства.</p>}
      {scope&&preferences&&<>
        <p>Ctrl+K / ⌘K — открыть, Tab и Enter — выбрать запись, Esc — закрыть.</p>
        <form onSubmit={event=>{
          event.preventDefault();
          if(!valid||!term.trim())return;
          if(submitted===term.trim())void query.reload().catch(()=>{});
          else setSubmitted(term.trim());
        }}>
          <TextField autoFocus type="search" label="Запрос быстрого поиска" value={term} maxLength={400}
            onChange={event=>setTerm(event.target.value)} placeholder="Имя, название или ID"/>
          <Button type="submit" disabled={!valid||!term.trim()||!!submitted&&query.busy}>Найти запись</Button>{" "}
          {term&&<Button variant="secondary" onClick={()=>{setTerm("");setSubmitted("");}}>Сбросить</Button>}
        </form>
        {!valid&&<p role="alert">Запрос должен содержать не более 200 символов без управляющих символов.</p>}
        {storageError&&<p role="alert">{storageError}</p>}
        {showingSearch?<section aria-label="Результаты быстрого поиска">
          <h3>Результаты</h3><QueryNotice query={{...query,stale:false}}/>
          {!query.busy&&!query.error&&!query.stale&&query.data&&<>
            {query.data.unconfirmed>0&&<p role="status">Некоторые разделы не ответили; показаны только подтверждённые результаты.</p>}
            {display(query.data.records,true)}
          </>}
          <a href={searchHref(submitted)} onClick={event=>{event.preventDefault();openLink(searchHref(submitted));}}>Все результаты и фильтры</a>
        </section>:<>
          <Button variant="secondary" disabled={saved.busy} onClick={()=>void saved.reload().catch(()=>{})}>Обновить сохранённые ссылки</Button>
          <QueryNotice query={{...saved,stale:false}}/>
          {!saved.busy&&!saved.error&&!saved.stale&&saved.data&&<>
            {saved.data.unconfirmed>0&&<p role="status">Некоторые сохранённые ссылки не подтверждены текущими правами или владельцем и не показаны.</p>}
            <section aria-label="Избранное">
              <h3>Избранное</h3>{display(selectedRows(preferences.favorites))}
              {preferences.favorites.length>0&&<Button variant="secondary" onClick={()=>setStored({scope,data:{...preferences,favorites:[]}})}>Очистить избранное</Button>}
            </section>
            <section aria-label="Недавние записи">
              <h3>Недавние записи</h3>{display(selectedRows(preferences.recent.filter(ref=>!pinned(ref))))}
              {preferences.recent.length>0&&<Button variant="secondary" onClick={()=>setStored({scope,data:{...preferences,recent:[]}})}>Очистить недавние</Button>}
            </section>
            <section aria-label="Популярные в вашем поиске">
              <h3>Популярные в вашем поиске</h3>
              <p>Записи, которые вы чаще выбирали в быстром поиске на этом устройстве.</p>
              {display(selectedRows(preferences.popular.map(item=>item.ref)))}
              {preferences.popular.length>0&&<Button variant="secondary" onClick={()=>setStored({scope,data:{...preferences,popular:[]}})}>Очистить популярные</Button>}
            </section>
            <small>До {NAVIGATION_LIMIT} записей в каждом списке. Настройки сохраняются только в этом браузере для текущей учётной записи; названия и права перечитываются при открытии.</small>
          </>}
        </>}
      </>}
    </RecordPanel>
  </>;
}
