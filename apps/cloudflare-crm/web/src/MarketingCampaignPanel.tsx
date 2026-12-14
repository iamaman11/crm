import {useCallback,useState} from "react";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CampaignStatus as S,CampaignCohort as H,CampaignLineageKind as L,CampaignAdDesiredStatus as Ad,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {MarketingCampaignVersion,CampaignAdPlan,CampaignAdCreative} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {humanMember} from "./memberCatalog";
import {enumValue} from "./enumFields";
import {PartyName,AccountName} from "./Pickers";
import {CampaignCostPanel} from "./CampaignCostPanel";
import {CampaignAdReconciliationPanel} from "./CampaignAdReconciliationPanel";
import {CampaignLineagePanel} from "./CampaignLineagePanel";
import {CadenceEnrollmentPanel} from "./CadenceEnrollmentPanel";
const states=[S.DRAFT,S.ACTIVE,S.PAUSED,S.COMPLETED] as const;
const stateNames:Record<number,string>={[S.DRAFT]:"Черновик",[S.ACTIVE]:"Активная",[S.PAUSED]:"Пауза",[S.COMPLETED]:"Завершена"};
const cohortNames:Record<number,string>={[H.CONTROL]:"Контроль",[H.TREATMENT]:"Вариант",[H.SUPPRESSED]:"Исключён"};
type CreativeDraft={id:string;version:bigint;title:string;body:string;originalTitle:string;originalBody:string};
type AdDraft={account:string;start:string;end:string;daily:string;status:Ad;creatives:CreativeDraft[];locked:boolean};
const dateValue=(n:bigint)=>{const d=new Date(Number(n/1000000n));return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);};
const freshCreative=():CreativeDraft=>({id:newId(),version:1n,title:"",body:"",originalTitle:"",originalBody:""});
const adDraft=(a:CampaignAdPlan):AdDraft=>({account:a.accountRef,start:dateValue(a.startsAtUnixNanos),end:dateValue(a.endsAtUnixNanos),daily:String(a.dailyLimitMinorUnits),status:a.desiredStatus,locked:true,creatives:a.creatives.map(c=>({id:c.creativeId,version:c.version,title:c.title,body:c.body,originalTitle:c.title,originalBody:c.body}))});
const adWire=(a:AdDraft)=>({accountRef:a.account,startsAtUnixNanos:BigInt(Date.parse(a.start))*1000000n,endsAtUnixNanos:BigInt(Date.parse(a.end))*1000000n,dailyLimitMinorUnits:BigInt(a.daily),desiredStatus:a.status,creatives:a.creatives.map(c=>({creativeId:c.id,version:c.version+(a.locked&&(c.title!==c.originalTitle||c.body!==c.originalBody)?1n:0n),title:c.title,body:c.body}))});
const adStates=[Ad.DRAFT,Ad.ACTIVE,Ad.PAUSED] as const;
const adLabels:Record<number,string>={[Ad.DRAFT]:"Черновик",[Ad.ACTIVE]:"Запрошено включение",[Ad.PAUSED]:"Запрошена пауза"};
type Draft={id:string;version?:bigint;name:string;goal:string;parent:string;segment:string;segmentVersion:string;journey:string;journeyVersion:string;controlJourney:string;controlJourneyVersion:string;status:S;currency:string;minor:string;control:string;variant:string;excluded:string[];ad?:AdDraft};
const initial=():Draft=>({id:newId(),name:"",goal:"",parent:"",segment:"",segmentVersion:"1",journey:"",journeyVersion:"1",controlJourney:"",controlJourneyVersion:"1",status:S.DRAFT,currency:"EUR",minor:"0",control:"1000",variant:"B",excluded:[]});
function fromVersion(v:MarketingCampaignVersion):Draft{
  const d=v.definition;
  if(!d)throw Error("Отсутствует редакция кампании");
  return {id:d.campaignId,version:v.version,name:d.name,goal:d.goal,parent:d.parentId??"",segment:d.segment?.id??"",segmentVersion:String(d.segment?.version??1n),journey:d.journey?.id??"",journeyVersion:String(d.journey?.version??1n),controlJourney:d.controlJourney?.id??"",controlJourneyVersion:String(d.controlJourney?.version??1n),status:d.status,currency:d.ownBudget?.currencyCode??"",minor:String(d.ownBudget?.minorUnits??0n),control:String(d.controlBasisPoints),variant:d.treatmentName,excluded:d.suppressedPartyIds,...(d.adPlan?{ad:adDraft(d.adPlan)}:{})};
}
function Cohorts({v}:{v:MarketingCampaignVersion}){
  const [page,setPage]=useState(0);
  return <section>
    <p>Контроль: {v.members.filter(m=>m.cohort===H.CONTROL).length} · вариант: {v.members.filter(m=>m.cohort===H.TREATMENT).length} · исключено: {v.members.filter(m=>m.cohort===H.SUPPRESSED).length}</p>
    <ul>{v.members.slice(page*20,(page+1)*20).map(m=><li key={m.accountId}><PartyName partyId={m.partyId}/> · <AccountName accountId={m.accountId}/> · v{String(m.accountVersion)} · {cohortNames[m.cohort]}{m.creative&&" · креатив "+m.creative.id+" v"+String(m.creative.version)}</li>)}</ul>
    <Button variant="secondary" disabled={page===0} onClick={()=>setPage(v=>v-1)}>Предыдущие</Button>{" "}
    <Button variant="secondary" disabled={(page+1)*20>=v.members.length} onClick={()=>setPage(v=>v+1)}>Следующие</Button>
  </section>;
}
function AdPlanEditor({plan,disabled,onChange}:{plan:AdDraft;disabled:boolean;onChange:(v:AdDraft)=>void}){
  const patch=(p:Partial<AdDraft>)=>onChange({...plan,...p});
  const edit=(id:string,p:Partial<CreativeDraft>)=>patch({creatives:plan.creatives.map(c=>c.id===id?{...c,...p}:c)});
  return <fieldset disabled={disabled}><FormGrid>
    <TextField label="ID рекламного кабинета" required disabled={plan.locked} value={plan.account} onChange={e=>patch({account:e.target.value})}/>
    <TextField label="Начало" type="datetime-local" required value={plan.start} onChange={e=>patch({start:e.target.value})}/>
    <TextField label="Окончание" type="datetime-local" required value={plan.end} onChange={e=>patch({end:e.target.value})}/>
    <TextField label="Дневной лимит (мин. единицы валюты кампании)" type="number" min={1} required value={plan.daily} onChange={e=>patch({daily:e.target.value})}/>
    <SelectField label="Запрошенный статус" value={String(plan.status)} onChange={e=>patch({status:enumValue(e.target.value,adStates,"Статус")})}>{adStates.map(s=><option key={s} value={s}>{adLabels[s]}</option>)}</SelectField>
  </FormGrid>
  {plan.creatives.map(c=><Card key={c.id} title={"Креатив · v"+String(c.version+(plan.locked&&(c.title!==c.originalTitle||c.body!==c.originalBody)?1n:0n))}>
    <TextField label="Заголовок" value={c.title} required onChange={e=>edit(c.id,{title:e.target.value})}/><label>Текст объявления<textarea required maxLength={2000} value={c.body} onChange={e=>edit(c.id,{body:e.target.value})}/></label>
    {!plan.locked&&plan.creatives.length>1&&<Button type="button" variant="secondary" onClick={()=>patch({creatives:plan.creatives.filter(x=>x.id!==c.id)})}>Удалить</Button>}
  </Card>)}
  {!plan.locked&&plan.creatives.length<4&&<Button type="button" variant="secondary" onClick={()=>patch({creatives:[...plan.creatives,freshCreative()]})}>Добавить вариант</Button>}
  <p>После сохранения идентификаторы вариантов закреплены; редактирование текста создаёт новую версию. Контрольная группа не получает креатив.</p></fieldset>;
}
function AdPlanRead({plan,currency}:{plan:CampaignAdPlan;currency:string}){
  return <section><h3>Реклама · Meta / Instagram</h3><p>Кабинет (введённая ссылка): {plan.accountRef} · {adLabels[plan.desiredStatus]}. Эффективный статус не подтверждён площадкой.</p><p>Период: {new Date(Number(plan.startsAtUnixNanos/1000000n)).toLocaleString("ru-RU")} — {new Date(Number(plan.endsAtUnixNanos/1000000n)).toLocaleString("ru-RU")}. Дневной лимит: {String(plan.dailyLimitMinorUnits)} {currency} (мин. единицы).</p>{plan.creatives.map((c:CampaignAdCreative)=><details key={c.creativeId}><summary>{c.title} · v{String(c.version)}</summary><p>{c.creativeId}</p><p>{c.body}</p></details>)}</section>;
}
function CohortFacts({id,version,cohort,currencies}:{id:string;version:bigint;cohort:H;currencies:string[]}){
  const [open,setOpen]=useState(false);
  const [selection,setSelection]=useState("");
  const kinds=[L.REGISTERED,L.ATTENDED,L.ENROLLED,L.TASK_PREPARED,L.DEAL_WON] as const;
  const currentWon=selection==="current"?{}:selection==="unknown"?{unknownAmountOnly:true}:selection.startsWith("currency:")?{currencyCode:selection.slice(9)}:undefined;
  const kind=currentWon!==undefined?L.DEAL_WON:kinds.find(value=>String(value)===selection);
  const labels:Record<number,string>={[L.REGISTERED]:"Регистрация",[L.ATTENDED]:"Посещение",[L.ENROLLED]:"Зачисление в сценарий",[L.TASK_PREPARED]:"Задача подготовлена",[L.DEAL_WON]:"Связанная сделка выиграна"};
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Исходные факты группы</summary>
    {open&&<>
      <SelectField label="Показатель группы" value={selection} onChange={event=>setSelection(event.target.value)}>
        <option value="">Все факты</option>{kinds.map(value=><option key={value} value={value}>{labels[value]}</option>)}
        <option value="current">Действующие связанные выигрыши</option>
        <option value="unknown">Действующие выигрыши без известной суммы</option>
        {currencies.map(currency=><option key={currency} value={"currency:"+currency}>Действующие выигрыши · {currency}</option>)}
      </SelectField>
      <CampaignLineagePanel key={String(version)+":"+String(cohort)+":"+selection} campaignId={id} campaignVersion={version} cohort={cohort} {...(kind!==undefined?{kind}:{})} {...(currentWon!==undefined?{currentWon}:{})} admin={false}/>
    </>}
  </details>;
}
function CohortSummary({id,version}:{id:string;version:bigint}){
  const q=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.getCampaignCohortSummary({campaignId:id,campaignVersion:version},{signal}),[id,version]));
  return <section><h3>Результаты редакции {String(version)}</h3>
    <p>Уникальные аккаунты по сохранённым фактам именно этой редакции. Выигранные связанные сделки не доказывают влияние рекламы; контрольная группа не получает сценарий.</p>
    <QueryNotice query={q}/><Button variant="secondary" onClick={()=>void q.reload().catch(()=>{})}>Обновить показатели</Button>
    {q.data?.cohorts.map(c=><Card key={c.cohort} title={cohortNames[c.cohort]??"Неизвестная группа"}>
      <p>Аккаунты: {c.accounts} · зарегистрированы: {c.registeredAccounts} · посетили: {c.attendedAccounts} · зачислены: {c.enrolledAccounts} · задачи подготовлены: {c.taskPreparedAccounts} · связанные выигранные сделки: {c.linkedWonAccounts}</p>
      <p>Действующие связанные выигрыши: {c.currentLinkedWonDeals} · сумма неизвестна у {c.currentLinkedWonUnknownAmountDeals}. {c.currentLinkedWonValues.map(value=>String(value.minorUnits)+" "+value.currencyCode).join(" · ")||"Нет известных сумм"}. Мин. единицы валют; не выручка и не причинная атрибуция.</p>
      <CohortFacts id={id} version={version} cohort={c.cohort} currencies={c.currentLinkedWonValues.map(value=>value.currencyCode)}/>
    </Card>)}
  </section>;
}
function CampaignJourney({v}:{v:MarketingCampaignVersion}){
  const d=v.definition;
  const [baseline,setBaseline]=useState(false);
  const control=baseline&&!!d?.controlJourney;
  const journey=control?d?.controlJourney:d?.journey;
  const journeyId=journey?.id??"",journeyVersion=journey?.version;
  const query=useQuery(useCallback((signal:AbortSignal)=>journeyId&&journeyVersion!==undefined?api.cadences.getCadenceVersion({cadenceId:journeyId,version:journeyVersion},{signal}):Promise.resolve(undefined),[journeyId,journeyVersion]));
  if(!d||!journeyId)return null;
  return <section><h3>Сценарий кампании</h3>
    {d.controlJourney&&<SelectField label="Группа A/B" value={control?"A":"B"} onChange={e=>setBaseline(e.target.value==="A")}><option value="A">A — базовый сценарий</option><option value="B">B — {d.treatmentName}</option></SelectField>}
    <QueryNotice query={query}/>{query.data?.definition&&query.data.definition.cadenceId===journeyId&&query.data.definition.version===journeyVersion&&<CadenceEnrollmentPanel key={journeyId+":"+String(journeyVersion)} definition={query.data.definition} campaign={{id:d.campaignId,version:v.version}} {...(d.segment?{audience:{id:d.segment.id,version:d.segment.version,accountIds:v.members.filter(m=>m.cohort===(control?H.CONTROL:H.TREATMENT)).map(m=>m.accountId)}}:{})}/>}</section>;
}
export function MarketingCampaignPanel(){
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState<Draft>();
  const [details,setDetails]=useState("");
  const [historyId,setHistoryId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [audiencePage,setAudiencePage]=useState(0);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listMarketingCampaigns({page:{pageSize:20,pageToken:cursor}},{signal}),[cursor]));
  const segments=useQuery(useCallback((signal:AbortSignal)=>draft?api.marketingSegments.listMarketingSegments({page:{pageSize:100}},{signal}):Promise.resolve(undefined),[!!draft]));
  const cadences=useQuery(useCallback((signal:AbortSignal)=>draft?api.cadences.listCadenceVersions({page:{pageSize:100}},{signal}):Promise.resolve(undefined),[!!draft]));
  const history=useQuery(useCallback((signal:AbortSignal)=>historyId?api.marketingCampaigns.listMarketingCampaigns({campaignId:historyId,page:{pageSize:20,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),[historyId,historyCursor]));
  const segmentId=draft?.segment??"",segmentVersion=draft?.segmentVersion??"";
  const audience=useQuery(useCallback((signal:AbortSignal)=>segmentId&&segmentVersion?api.marketingSegments.getMarketingSegment({segmentId,version:BigInt(segmentVersion)},{signal}):Promise.resolve(undefined),[segmentId,segmentVersion]));
  const mutation=useMutation({storageKey:"crm.marketing.campaign.pending.v1",lookup:async({resourceId,key},signal)=>(await api.marketingCampaigns.getMarketingCampaign({campaignId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,refresh:async()=>{await query.reload();await history.reload();}});
  const admin=me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  const blocked=mutation.busy||mutation.pending;
  const patch=(p:Partial<Draft>)=>{mutation.changed();setDraft(v=>v?{...v,...p}:v);};
  const partyIds=[...new Set(audience.data?.segment?.members.map(m=>m.partyId)??[])];
  return <Card title="Маркетинговые кампании">
    <p>Версии кампании закрепляют снимок аудитории, цель, бюджет и распределение по вариантам. Данные не отправляются наружу. Участники каждой группы могут быть зачислены только в назначенный сценарий. Без сценария A контрольная группа не активируется; исключённые клиенты не активируются никогда.</p>
    <QueryNotice query={query}/><QueryNotice query={me}/>
    {admin&&<Button disabled={blocked} onClick={()=>{mutation.changed();setAudiencePage(0);setDraft(initial());}}>Новая кампания</Button>}
    {admin&&draft&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.marketingCampaigns.publishMarketingCampaign,{
        definition:{campaignId:draft.id,name:draft.name,goal:draft.goal,...(draft.parent?{parentId:draft.parent}:{}),segment:{id:draft.segment,version:BigInt(draft.segmentVersion)},...(draft.journey?{journey:{id:draft.journey,version:BigInt(draft.journeyVersion)}}:{}),...(draft.controlJourney?{controlJourney:{id:draft.controlJourney,version:BigInt(draft.controlJourneyVersion)}}:{}),status:draft.status,ownBudget:{currencyCode:draft.currency,minorUnits:BigInt(draft.minor)},controlBasisPoints:Number(draft.control),treatmentName:draft.variant,suppressedPartyIds:draft.excluded,...(draft.ad?{adPlan:adWire(draft.ad)}:{})},
        precondition:{idempotencyKey:mutation.key,...(draft.version!==undefined?{expectedVersion:draft.version}:{})}
      },draft.id),async()=>{setDraft(undefined);await query.reload();await history.reload();});
    }}>
      <FormGrid>
        <TextField label="Название кампании" value={draft.name} required onChange={e=>patch({name:e.target.value})}/>
        <TextField label="Цель" value={draft.goal} required onChange={e=>patch({goal:e.target.value})}/>
        <TextField label="ID родительской кампании (необязательно)" value={draft.parent} disabled={draft.version!==undefined} onChange={e=>patch({parent:e.target.value})}/>
        <TextField label="ID сегмента" value={draft.segment} required onChange={e=>{setAudiencePage(0);patch({segment:e.target.value,excluded:[]});}}/>
        <TextField label="Версия сегмента" value={draft.segmentVersion} type="number" min={1} required onChange={e=>{setAudiencePage(0);patch({segmentVersion:e.target.value,excluded:[]});}}/>
        <TextField label="ID сценария B (необязательно)" value={draft.journey} disabled={draft.version!==undefined&&!!draft.controlJourney} onChange={e=>patch({journey:e.target.value})}/>
        {draft.journey&&<TextField label="Версия сценария B" type="number" min={1} required value={draft.journeyVersion} disabled={draft.version!==undefined&&!!draft.controlJourney} onChange={e=>patch({journeyVersion:e.target.value})}/>}
        <TextField label="ID базового сценария A (необязательно)" value={draft.controlJourney} disabled={draft.version!==undefined} onChange={e=>patch({controlJourney:e.target.value})}/>
        {draft.controlJourney&&<TextField label="Версия сценария A" type="number" min={1} required value={draft.controlJourneyVersion} disabled={draft.version!==undefined} onChange={e=>patch({controlJourneyVersion:e.target.value})}/>}
        {draft.controlJourney&&<p>Для A/B выберите два разных сценария и долю A от 1 до 9999 базисных пунктов. После публикации сценарии и распределение фиксируются.</p>}
        <SelectField label="Статус" value={String(draft.status)} onChange={e=>patch({status:enumValue(e.target.value,states,"Статус")})}>{states.map(v=><option key={v} value={v}>{stateNames[v]}</option>)}</SelectField>
        <TextField label="Валюта ISO" required value={draft.currency} onChange={e=>patch({currency:e.target.value})}/>
        <TextField label="Бюджет в минимальных единицах" type="number" min={0} step={1} required value={draft.minor} onChange={e=>patch({minor:e.target.value})}/>
        <TextField label="Контрольная группа (100 = 1%)" type="number" min={0} max={10000} required disabled={draft.version!==undefined} value={draft.control} onChange={e=>patch({control:e.target.value})}/>
        <TextField label="Название варианта" required disabled={draft.version!==undefined} value={draft.variant} onChange={e=>patch({variant:e.target.value})}/>
      </FormGrid>
      <QueryNotice query={segments}/><QueryNotice query={cadences}/><QueryNotice query={audience}/>
      <p>Сегменты:</p>
      {segments.data?.segments.slice(0,20).map(v=><Button type="button" key={v.segmentId} variant="secondary" onClick={()=>{setAudiencePage(0);patch({segment:v.segmentId,segmentVersion:String(v.version),excluded:[]});}}>{v.name} v{String(v.version)}</Button>)}
      <p>Сценарии:</p>
      {cadences.data?.definitions.slice(0,20).map(v=><span key={v.cadenceId}>{v.name} v{String(v.version)} <Button type="button" variant="secondary" disabled={draft.version!==undefined&&!!draft.controlJourney} onClick={()=>patch({journey:v.cadenceId,journeyVersion:String(v.version)})}>B</Button>{" "}<Button type="button" variant="secondary" disabled={draft.version!==undefined} onClick={()=>patch({controlJourney:v.cadenceId,controlJourneyVersion:String(v.version)})}>A</Button>{" "}</span>)}
      <details><summary>Исключения из аудитории ({draft.excluded.length})</summary>
        {partyIds.slice(audiencePage*20,(audiencePage+1)*20).map(id=><label key={id}><input type="checkbox" checked={draft.excluded.includes(id)} onChange={e=>patch({excluded:e.target.checked?[...draft.excluded,id]:draft.excluded.filter(x=>x!==id)})}/><PartyName partyId={id}/>{" "}</label>)}
        <Button type="button" variant="secondary" disabled={audiencePage===0} onClick={()=>setAudiencePage(v=>v-1)}>Предыдущие</Button>{" "}
        <Button type="button" variant="secondary" disabled={(audiencePage+1)*20>=partyIds.length} onClick={()=>setAudiencePage(v=>v+1)}>Следующие</Button>
      </details>
      <section><h3>Рекламный план</h3><p>Внутреннее намерение для Meta / Instagram. Нет подключения, расходования денег или подтверждения показа.</p>
      {!draft.ad&&<Button type="button" variant="secondary" disabled={blocked} onClick={()=>patch({ad:{account:"",start:dateValue(BigInt(Date.now())*1000000n),end:"",daily:"",status:Ad.DRAFT,creatives:[freshCreative()],locked:false}})}>Добавить рекламный план</Button>}
      {draft.ad&&<AdPlanEditor plan={draft.ad} disabled={blocked} onChange={ad=>patch({ad})}/>}
      </section>
      <Button type="submit" disabled={blocked}>Сохранить редакцию кампании</Button>{" "}
      <Button type="button" variant="secondary" disabled={blocked} onClick={()=>setDraft(undefined)}>Отмена</Button>
    </form>}
    {query.data?.campaigns.map(v=>{
      const d=v.definition;if(!d)return null;
      return <Card key={d.campaignId} title={d.name}>
        <p>{stateNames[d.status]} · редакция {String(v.version)} · цель: {d.goal}</p>
        <p>ID: {d.campaignId} · сегмент {d.segment?.id} v{String(d.segment?.version)}{d.parentId?" · родитель "+d.parentId:""}</p>
        <p>Собственный бюджет: {String(d.ownBudget?.minorUnits)} {d.ownBudget?.currencyCode} (мин. единицы).</p>
        {admin&&d.status!==S.COMPLETED&&<Button variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();setAudiencePage(0);setDraft(fromVersion(v));}}>Новая редакция</Button>}{" "}
        <Button variant="secondary" onClick={()=>{setHistoryId(d.campaignId);setHistoryCursor("");}}>История</Button>{" "}
        <Button variant="secondary" onClick={()=>setDetails(old=>old===d.campaignId?"":d.campaignId)}>{details===d.campaignId?"Скрыть":"Состав и затраты"}</Button>
        {details===d.campaignId&&<><Cohorts key={String(v.version)} v={v}/><CohortSummary id={d.campaignId} version={v.version}/>{d.adPlan&&<><AdPlanRead plan={d.adPlan} currency={d.ownBudget?.currencyCode??""}/><CampaignAdReconciliationPanel key={d.campaignId+":"+String(v.version)} campaignId={d.campaignId} version={v.version} accountRef={d.adPlan.accountRef} currency={d.ownBudget?.currencyCode??""} admin={admin}/></>}<CampaignCostPanel campaignId={d.campaignId} admin={admin}/><CampaignLineagePanel campaignId={d.campaignId} admin={admin}/><CampaignJourney key={d.campaignId} v={v}/></>}
      </Card>;
    })}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {historyId&&<Card title="История кампании"><QueryNotice query={history}/>
      {history.data?.campaigns.map(v=><section key={String(v.version)}><h3>{v.definition?.name} · v{String(v.version)}</h3><p>{stateNames[v.definition?.status??S.UNSPECIFIED]} · {String(v.definition?.ownBudget?.minorUnits)} {v.definition?.ownBudget?.currencyCode}</p><p>Контроль: {v.members.filter(m=>m.cohort===H.CONTROL).length}, вариант: {v.members.filter(m=>m.cohort===H.TREATMENT).length}, исключено: {v.members.filter(m=>m.cohort===H.SUPPRESSED).length}</p>{v.definition?.adPlan&&<><AdPlanRead plan={v.definition.adPlan} currency={v.definition.ownBudget?.currencyCode??""}/><CampaignAdReconciliationPanel key={v.definition.campaignId+":"+String(v.version)} campaignId={v.definition.campaignId} version={v.version} accountRef={v.definition.adPlan.accountRef} currency={v.definition.ownBudget?.currencyCode??""} admin={false}/></>} {v.definition&&<CohortSummary id={v.definition.campaignId} version={v.version}/>}</section>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>setHistoryId("")}>Закрыть историю</Button>
    </Card>}
    <MutationNotice state={mutation}/>
  </Card>;
}
