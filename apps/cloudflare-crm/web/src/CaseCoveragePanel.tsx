import {useCallback,useState} from "react";
import {Button,Card,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {EntitlementStatus} from "@ultimate-crm/client/cloudflare";
import type {Case} from "@ultimate-crm/client/cloudflare";
import {api,dateText,timestamp} from "./api";
import {contractStateLabel,entitlementStatusLabel,subscriptionStateLabel} from "./businessPresentation";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";

export function CaseCoveragePanel({record,canWrite,parentLocked}:{
  record:Case;canWrite:boolean;parentLocked:boolean;
}){
  const accountId=record.accountId??"";
  const scope=record.commercialScope;
  const matchesScope=useCallback((source:{contractId:string;lineIndex:number}|undefined)=>!scope||!!source&&source.contractId===scope.contractId&&source.lineIndex===scope.line?.lineIndex,[scope]);
  const [contractCursor,setContractCursor]=useState("");
  const [subCursor,setSubCursor]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [subscriptionId,setSubscriptionId]=useState("");
  const [grant,setGrant]=useState("");
  const [amount,setAmount]=useState("1");
  const [asOf,setAsOf]=useState("");
  // Undefined is current mode; an empty string is an unsubmitted historical draft.
  const [historicalAt,setHistoricalAt]=useState<string>();
  const resetHistorical=()=>{setAsOf("");setHistoricalAt(undefined);};
  const contracts=useQuery(useCallback((signal:AbortSignal)=>accountId?
    api.contracts.listContracts({accountId,page:{pageSize:10,pageToken:contractCursor}},{signal}):Promise.resolve(undefined),
  [accountId,contractCursor]));
  const subs=useQuery(useCallback((signal:AbortSignal)=>accountId?
    api.subscriptions.listSubscriptions({accountId,page:{pageSize:10,pageToken:subCursor}},{signal}):Promise.resolve(undefined),
  [accountId,subCursor]));
  const selected=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId||!subscriptionId)return undefined;
    const value=(await api.subscriptions.getSubscription({subscriptionId},{signal})).subscription;
    if(!value||value.source?.accountId!==accountId||!matchesScope(value.source))throw Error("Подписка не соответствует клиенту и позиции обращения");
    return value;
  },[accountId,subscriptionId,matchesScope]));
  const coverage=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId||!subscriptionId||!grant)return undefined;
    const decision=await api.subscriptions.checkEntitlement({subscriptionId,grantCode:grant},{signal});
    const source=decision.subscription?.source;
    if(decision.subscription?.subscriptionId!==subscriptionId||!source||source.accountId!==accountId||!matchesScope(source))throw Error("Право не соответствует клиенту и позиции обращения");
    return decision;
  },[accountId,subscriptionId,grant,matchesScope]));
  const historical=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId||!subscriptionId||!grant||!historicalAt)return undefined;
    const at=timestamp(historicalAt);
    if(!at)throw Error("Укажите дату и время");
    const result=await api.subscriptions.checkEntitlement({subscriptionId,grantCode:grant,asOf:at},{signal});
    const snapshot=result.subscription;
    if(snapshot?.subscriptionId!==subscriptionId||snapshot.source?.accountId!==accountId||!matchesScope(snapshot.source)||
      result.asOf?.seconds!==at.seconds||result.asOf.nanos!==at.nanos)
      throw Error("Историческое право не соответствует выбранной подписке, позиции или дате");
    return result;
  },[accountId,subscriptionId,grant,historicalAt,matchesScope]));
  const history=useQuery(useCallback((signal:AbortSignal)=>accountId?
    api.subscriptions.listSubscriptionHistory({caseId:record.caseId,page:{pageSize:25,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),
  [accountId,record.caseId,historyCursor]));
  const refresh=async(id:string)=>{
    const value=(await api.subscriptions.getSubscription({subscriptionId:id})).subscription;
    if(!value||value.source?.accountId!==accountId||!matchesScope(value.source))throw Error("Подписка не соответствует клиенту и позиции обращения");
    if(subscriptionId!==id){
      resetHistorical();setSubscriptionId(id);setGrant(value.plan?.grants[0]?.code??"");
      await Promise.all([subs.reload(),history.reload()]);
      return;
    }
    await Promise.all([subs.reload(),selected.reload(),coverage.reload(),history.reload()]);
  };
  const mutation=useMutation({
    storageKey:"crm.service.usage.pending.v1."+record.caseId,
    lookup:async({resourceId,key},signal)=>(await api.subscriptions.getSubscription({
      subscriptionId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:({resourceId})=>refresh(resourceId),
  });
  const busy=parentLocked||mutation.busy||mutation.pending;
  const decision=coverage.data;
  const past=!historical.busy&&!historical.stale&&!historical.error?historical.data:undefined;
  const snapshot=decision?.subscription;
  const alreadyRecorded=history.data?.events.some(e=>e.usage?.grantCode===grant)===true;
  const positive=/^\d+$/.test(amount)&&BigInt(amount)>0n;
  const ready=historicalAt===undefined&&!!snapshot&&decision?.status===EntitlementStatus.AVAILABLE&&positive
    &&selected.data?.version===snapshot.version
    &&decision.remaining!==undefined&&BigInt(amount)<=decision.remaining
    &&!coverage.stale&&!coverage.busy&&!coverage.error&&!selected.stale&&!selected.busy&&!selected.error
    &&!history.stale&&!history.busy&&!history.error&&!alreadyRecorded;
  return <Card title="Договоры и права на обслуживание">
    <p>Приём и обработка обращения не требуют платной подписки. При выбранной договорной позиции применяется её согласованный SLA; иначе используется обычная политика очереди. Право на услугу проверяется отдельно.</p>
    {!accountId?<p>У обращения нет связанного клиента. Договорное право и использование не определены.</p>:<>
      <h4>Договоры клиента</h4>
      <QueryNotice query={contracts}/>
      {contracts.data?.contracts.map(c=><p key={c.contractId} style={{overflowWrap:"anywhere"}}>
        <a href={"#contracts?accountId="+encodeURIComponent(accountId)+"&contractId="+encodeURIComponent(c.contractId)}>
          {c.source?.lines[0]?.itemName||c.contractId}</a> · {contractStateLabel(c.effectiveState)} · v{c.version.toString()} · {dateText(c.asOf)}
      </p>)}
      {!contracts.busy&&!contracts.error&&contracts.data?.contracts.length===0&&<p>Договоров нет.</p>}
      <Paging next={contracts.data?.pageInfo?.nextPageToken??""} busy={contracts.busy}
        onFirst={()=>setContractCursor("")} onNext={()=>setContractCursor(contracts.data?.pageInfo?.nextPageToken??"")}/>
      <h4>Подписки клиента</h4>
      <QueryNotice query={subs}/>
      {subs.data?.subscriptions.filter(s=>matchesScope(s.source)).map(s=><p key={s.subscriptionId} style={{overflowWrap:"anywhere"}}>
        {s.plan?.label??s.subscriptionId} · {subscriptionStateLabel(s.state)} · v{s.version.toString()} · {dateText(s.period?.start)} — {dateText(s.period?.end)}{" "}
        <Button variant="secondary" disabled={busy||subs.stale} onClick={()=>{
          mutation.changed();if(subscriptionId!==s.subscriptionId||grant!==(s.plan?.grants[0]?.code??""))resetHistorical();
          setSubscriptionId(s.subscriptionId);setGrant(s.plan?.grants[0]?.code??"");setHistoryCursor("");setAmount("1");
        }}>Проверить подписку {s.subscriptionId}</Button>
      </p>)}
      {!subs.busy&&!subs.error&&subs.data?.subscriptions.length===0&&<p>Подписок нет. Обычная обработка обращения доступна.</p>}
      <Paging next={subs.data?.pageInfo?.nextPageToken??""} busy={subs.busy||busy}
        onFirst={()=>setSubCursor("")} onNext={()=>setSubCursor(subs.data?.pageInfo?.nextPageToken??"")}/>
        <h4>Использование по этому обращению</h4>
        <QueryNotice query={history}/>
        {history.data?.events.map(e=><p key={e.requestId} style={{overflowWrap:"anywhere"}}>
          {e.usage?.grantCode}: {e.usage?.amount.toString()} {e.usage?.unit} · v{e.subscription?.version.toString()} · {dateText(e.occurredAt)} · {e.actor} · Запрос {e.requestId}
          {e.subscription&&<><br/>Подписка: {e.subscription.plan?.label} · {e.subscription.subscriptionId}</>}
        </p>)}
        {!history.busy&&!history.error&&history.data?.events.length===0&&<p>Использование по обращению не записано.</p>}
        <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy||busy}
          onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      {subscriptionId&&<>
        <QueryNotice query={selected}/><QueryNotice query={coverage}/>
        {selected.data&&<FormGrid>
          <SelectField label="Право на услугу" value={grant} disabled={busy} onChange={e=>{mutation.changed();resetHistorical();setGrant(e.target.value);}}>
            {selected.data.plan?.grants.map(g=><option key={g.code} value={g.code}>{g.code} · {g.unit}</option>)}
          </SelectField>
        </FormGrid>}
        <Button variant="secondary" disabled={busy||coverage.busy||selected.busy||!grant} onClick={()=>void Promise.all([selected.reload(),coverage.reload(),history.reload()]).catch(()=>{})}>Обновить право на услугу</Button>
        {decision&&snapshot&&<>
          <p>Право: {entitlementStatusLabel(decision.status)} · остаток {decision.remaining?.toString()??"—"} · на {dateText(decision.asOf)}</p>
          <p>Тариф {snapshot.plan?.label} / v{snapshot.plan?.version.toString()} · подписка v{snapshot.version.toString()}</p>
          {snapshot.source&&<p><a href={"#contracts?accountId="+encodeURIComponent(accountId)+"&contractId="+encodeURIComponent(snapshot.source.contractId)}>Договор</a> · проверена версия {decision.observedContractVersion?.toString()??"—"} · источник подписки v{snapshot.source.contractVersion.toString()}</p>}
        </>}
        <div role="region" aria-label="Право на выбранную дату">
          <h4>Право на выбранную дату</h4>
          <p>Историческая проверка только для чтения. Дата и время указываются в часовом поясе браузера. Для записи использования требуется текущее право.</p>
          <TextField label="Дата и время проверки права" type="datetime-local" step="0.001" value={asOf}
            disabled={busy} onChange={e=>{setAsOf(e.target.value);setHistoricalAt("");}}/>
          <Button variant="secondary" disabled={busy||!asOf||!grant} onClick={()=>setHistoricalAt(asOf)}>Проверить право на дату</Button>{" "}
          {historicalAt!==undefined&&<Button variant="secondary" disabled={busy||coverage.busy||selected.busy||history.busy}
            onClick={()=>void Promise.all([selected.reload(),coverage.reload(),history.reload()]).then(resetHistorical).catch(()=>{})}>Вернуться к текущему праву</Button>}
          {historicalAt&&<QueryNotice query={{...historical,stale:false}}/>}
          {past?.subscription&&<>
            <p>Историческое право: {entitlementStatusLabel(past.status)} · остаток {past.remaining?.toString()??"—"} · на {dateText(past.asOf)}</p>
            <p>Исторический тариф {past.subscription.plan?.label} / v{past.subscription.plan?.version.toString()} · подписка v{past.subscription.version.toString()}</p>
            <p>Период: {dateText(past.subscription.period?.start)} — {dateText(past.subscription.period?.end)} · проверена версия договора {past.observedContractVersion?.toString()??"—"}</p>
          </>}
        </div>
        {canWrite&&<>
          <p>Записывайте только фактически оказанную услугу. Для одного обращения и кода права допускается одна запись использования.</p>
          <TextField label="Фактически использовано единиц" value={amount} onChange={e=>{mutation.changed();setAmount(e.target.value);}}/>
          <Button disabled={busy||!ready} onClick={()=>void mutation.runIntent(()=>{
            if(!snapshot||!ready)throw Error("Сначала проверьте действующее право");
            return prepareMutation(api.subscriptions.recordSubscriptionUsage,{
              subscriptionId:snapshot.subscriptionId,grantCode:grant,amount:BigInt(amount),
              sourceReference:record.caseId,caseId:record.caseId,
              precondition:{idempotencyKey:mutation.key,expectedVersion:snapshot.version},
            },snapshot.subscriptionId);
          },()=>refresh(subscriptionId))}>Записать использование по обращению</Button>
        </>}
      </>}
    </>}
    <MutationNotice state={mutation}/>
  </Card>;
}
