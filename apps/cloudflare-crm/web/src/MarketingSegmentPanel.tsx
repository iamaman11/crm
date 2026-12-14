import {useCallback,useState} from "react";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {MemberRole,SegmentAccountStatus as S} from "@ultimate-crm/client/cloudflare";
import type {MarketingSegmentVersion} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {AccountPicker,AccountName,PartyName} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {humanMember} from "./memberCatalog";
import {enumValue} from "./enumFields";
import {accountHref} from "./routes";

type Draft={id:string;version?:bigint;name:string;mode:"static"|"dynamic";ids:string[];search:string;status:S};
const initial=():Draft=>({id:newId(),name:"",mode:"dynamic",ids:[],search:"",status:S.ACTIVE});
const allowed=[S.UNSPECIFIED,S.ACTIVE,S.INACTIVE] as const;
function SnapshotMembers({value}:{value:MarketingSegmentVersion}){
  const [open,setOpen]=useState(false);
  const [page,setPage]=useState(0);
  const size=20;
  return <details onToggle={event=>{setOpen(event.currentTarget.open);if(!event.currentTarget.open)setPage(0);}}>
    <summary>Состав и исходные версии</summary>
    {open&&<>
      <ul>{value.members.slice(page*size,(page+1)*size).map(m=><li key={m.accountId}><a href={accountHref(m.accountId)}><AccountName accountId={m.accountId}/></a> · <PartyName partyId={m.partyId}/> · версия клиента {String(m.accountVersion)}</li>)}</ul>
      <p>{value.members.length?String(page*size+1)+"–"+String(Math.min((page+1)*size,value.members.length)):"0"} из {value.members.length}</p>
      <Button type="button" variant="secondary" disabled={page===0} onClick={()=>setPage(v=>v-1)}>Предыдущие</Button>{" "}
      <Button type="button" variant="secondary" disabled={(page+1)*size>=value.members.length} onClick={()=>setPage(v=>v+1)}>Следующие</Button>
    </>}
  </details>;
}
export function MarketingSegmentPanel(){
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState<Draft>();
  const [chosen,setChosen]=useState("");
  const [historyId,setHistoryId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.marketingSegments.listMarketingSegments({page:{pageSize:10,pageToken:cursor}},{signal}),[cursor]));
  const history=useQuery(useCallback((signal:AbortSignal)=>historyId?api.marketingSegments.listMarketingSegments({segmentId:historyId,page:{pageSize:10,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),[historyId,historyCursor]));
  const mutation=useMutation({storageKey:"crm.marketing.segment.pending.v1",lookup:async({resourceId,key},signal)=>(await api.marketingSegments.getMarketingSegment({segmentId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,refresh:async()=>{await query.reload();await history.reload();}});
  const admin=me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  const blocked=mutation.busy||mutation.pending;
  const edit=(v?:MarketingSegmentVersion)=>{
    mutation.changed();setChosen("");
    if(!v){setDraft(initial());return;}
    const source=v.selection?.selection;
    if(source?.case==="staticAccounts")setDraft({id:v.segmentId,version:v.version,name:v.name,mode:"static",ids:source.value.accountIds,search:"",status:S.ACTIVE});
    else if(source?.case==="dynamicAccounts")setDraft({id:v.segmentId,version:v.version,name:v.name,mode:"dynamic",ids:[],search:source.value.search,status:source.value.status});
  };
  const show=(v:MarketingSegmentVersion)=> <><p>Версия {String(v.version)} · {v.members.length} клиентов · {v.selection?.selection.case==="staticAccounts"?"Статический":"Динамический"}</p>
    <p>Снимок: {new Date(Number(v.capturedAtUnixNanos/1000000n)).toLocaleString("ru-RU")}</p>
    <SnapshotMembers key={v.segmentId+":"+String(v.version)} value={v}/></>;
  return <Card title="Маркетинговые сегменты">
    <p>Статические списки сохраняют выбранных клиентов. Динамические снимки пересчитываются по имени и статусу клиента; старые версии сохраняются. Сегмент не является согласием на рассылку.</p>
    <QueryNotice query={query}/><QueryNotice query={me}/>
    {admin&&<Button disabled={blocked} onClick={()=>edit()}>Новый сегмент</Button>}
    {admin&&draft&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.marketingSegments.captureMarketingSegment,{
        segmentId:draft.id,name:draft.name,
        selection:{selection:draft.mode==="static"?{case:"staticAccounts",value:{accountIds:draft.ids}}:{case:"dynamicAccounts",value:{search:draft.search.trim(),status:draft.status}}},
        precondition:{idempotencyKey:mutation.key,...(draft.version!==undefined?{expectedVersion:draft.version}:{})}
      },draft.id),async()=>{setDraft(undefined);await query.reload();await history.reload();});
    }}>
      <FormGrid>
        <TextField label="Название сегмента" value={draft.name} required onChange={e=>setDraft({...draft,name:e.target.value})}/>
        <SelectField label="Тип сегмента" value={draft.mode} onChange={e=>{setChosen("");setDraft({...draft,mode:e.target.value==="static"?"static":"dynamic"});}}>
          <option value="dynamic">Динамический</option><option value="static">Статический</option>
        </SelectField>
        {draft.mode==="dynamic"?<>
          <TextField label="Фильтр по имени или ID клиента" value={draft.search} onChange={e=>setDraft({...draft,search:e.target.value})}/>
          <SelectField label="Статус клиента" value={String(draft.status)} onChange={e=>setDraft({...draft,status:enumValue(e.target.value,allowed,"Статус")})}>
            <option value={S.UNSPECIFIED}>Все</option><option value={S.ACTIVE}>Активные</option><option value={S.INACTIVE}>Неактивные</option>
          </SelectField>
        </>:<><AccountPicker value={chosen} required={false} onSelect={setChosen}/>
          <Button type="button" disabled={blocked||!chosen||draft.ids.includes(chosen)||draft.ids.length>=50} onClick={()=>{mutation.changed();setDraft({...draft,ids:[...draft.ids,chosen]});setChosen("");}}>Добавить клиента</Button>
          <ul>{draft.ids.map(id=><li key={id}><AccountName accountId={id}/>{" "}<Button type="button" variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();setDraft({...draft,ids:draft.ids.filter(x=>x!==id)});}}>Убрать</Button></li>)}</ul>
        </>}
      </FormGrid>
      <p>Лимит одного снимка: 50 вручную выбранных клиентов или 500 динамических совпадений. При превышении операция отклоняется без частичного списка.</p>
      <Button type="submit" disabled={blocked}>Сохранить снимок сегмента</Button>{" "}
      <Button type="button" variant="secondary" disabled={blocked} onClick={()=>setDraft(undefined)}>Закрыть</Button>
    </form>}
    {query.data?.segments.map(v=><Card title={v.name} key={v.segmentId}>{show(v)}
      {admin&&<Button variant="secondary" disabled={blocked} onClick={()=>edit(v)}>Новая редакция / пересчёт</Button>}{" "}
      <Button variant="secondary" onClick={()=>{setHistoryId(v.segmentId);setHistoryCursor("");}}>История снимков</Button>
    </Card>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {historyId&&<Card title="История сегмента"><QueryNotice query={history}/>
      {history.data?.segments.map(v=><section key={String(v.version)}><h3>{v.name}</h3>{show(v)}</section>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>setHistoryId("")}>Закрыть историю</Button>
    </Card>}
    <MutationNotice state={mutation}/>
  </Card>;
}
