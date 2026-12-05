import {ServiceTermsEditor,ServiceTermsSummary,serviceDraft,serviceInput,serviceReady,hasServiceCommitment} from "./ServiceTermsEditor";
import {subscriptionStateLabel,entitlementStatusLabel} from "./businessPresentation";
import {useCallback,useState} from "react";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {SubscriptionState,SubscriptionTransition} from "@ultimate-crm/client/cloudflare";
import type {Contract,Subscription,SubscriptionPlanRevision,CheckEntitlementResponse} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

const positive=(v:string)=>/^\d+$/.test(v)&&BigInt(v)>0n;
function period(start:string,end:string){
  const from=timestamp(start),to=timestamp(end);
  if(!from||!to||Date.parse(start)>=Date.parse(end))throw Error("Некорректный период подписки");
  return {start:from,end:to};
}

export function SubscriptionsPanel({canWrite,contract,initialAccountId=""}:{canWrite:boolean;contract:Contract|undefined;initialAccountId?:string}){
  const [planCursor,setPlanCursor]=useState("");
  const [subCursor,setSubCursor]=useState("");
  const [account,setAccount]=useState(initialAccountId);
  const [scope,setScope]=useState("");
  const [selectedPlan,setSelectedPlan]=useState<SubscriptionPlanRevision>();
  const [selected,setSelected]=useState<Subscription>();
  const [historyCursor,setHistoryCursor]=useState("");
  const plans=useQuery(useCallback((signal:AbortSignal)=>api.subscriptions.listSubscriptionPlans({page:{pageSize:25,pageToken:planCursor}},{signal}),[planCursor]));
  const subs=useQuery(useCallback((signal:AbortSignal)=>api.subscriptions.listSubscriptions({
    ...(account.trim()?{accountId:account.trim()}:{}),...(scope.trim()?{contractId:scope.trim()}:{}),
    page:{pageSize:25,pageToken:subCursor}
  },{signal}),[account,scope,subCursor]));
  const history=useQuery(useCallback((signal:AbortSignal)=>selected?
    api.subscriptions.listSubscriptionHistory({subscriptionId:selected.subscriptionId,page:{pageSize:25,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),
  [selected,historyCursor]));
  const [planId,setPlanId]=useState<string>(newId);
  const [label,setLabel]=useState("");
  const [item,setItem]=useState("");
  const [itemVersion,setItemVersion]=useState("");
  const [bookVersion,setBookVersion]=useState("");
  const [service,setService]=useState(()=>serviceDraft());
  const [grants,setGrants]=useState<Array<{code:string;unit:string;limit:string}>>([{code:"support",unit:"ticket",limit:"10"}]);
  const [subscriptionId,setSubscriptionId]=useState<string>(newId);
  const [contractId,setContractId]=useState("");
  const [contractVersion,setContractVersion]=useState("");
  const [lineIndex,setLineIndex]=useState("0");
  const [start,setStart]=useState("");
  const [end,setEnd]=useState("");
  const [grant,setGrant]=useState("support");
  const [amount,setAmount]=useState("1");
  const [reference,setReference]=useState("");
  const [asOf,setAsOf]=useState("");
  const [decision,setDecision]=useState<CheckEntitlementResponse>();
  const [historical,setHistorical]=useState<Subscription>();
  const [readBusy,setReadBusy]=useState(false);
  const [readError,setReadError]=useState("");
  const setPlanForm=(p:SubscriptionPlanRevision)=>{
    setSelectedPlan(p);setPlanId(p.planId);setLabel(p.label);setItem(p.catalogItemId);
    setItemVersion(p.catalogItemVersionId);setBookVersion(p.priceBookVersionId);
    setGrants(p.grants.map(g=>({code:g.code,unit:g.unit,limit:g.limit.toString()})));setService(serviceDraft(p.serviceTerms));
  };
  const refreshPlan=async(id:string)=>{
    const p=(await api.subscriptions.getSubscriptionPlan({planId:id})).plan;
    if(!p)throw Error("Тариф отсутствует в ответе");
    setPlanForm(p);await plans.reload();
  };
  const refreshSub=async(id:string)=>{
    const s=(await api.subscriptions.getSubscription({subscriptionId:id})).subscription;
    if(!s)throw Error("Подписка отсутствует в ответе");
    setSelected(s);setHistorical(undefined);setDecision(undefined);setHistoryCursor("");await subs.reload();
  };
  // Separate exact receipt namespaces are routed through the existing
  // recovery marker. Never persist plan fields, usage or request payload.
  const mutation=useMutation({
    storageKey:"crm.subscriptions.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      if(resourceId.startsWith("plan:"))return (await api.subscriptions.getSubscriptionPlan({planId:resourceId.slice(5),receiptIdempotencyKey:key},{signal})).confirmedMutation;
      if(resourceId.startsWith("sub:"))return (await api.subscriptions.getSubscription({subscriptionId:resourceId.slice(4),receiptIdempotencyKey:key},{signal})).confirmedMutation;
      throw Error("Неизвестный тип подтверждения");
    },
    refresh:({resourceId})=>resourceId.startsWith("plan:")?refreshPlan(resourceId.slice(5)):refreshSub(resourceId.slice(4))
  });
  const busy=mutation.busy||mutation.pending;
  const read=async(action:()=>Promise<unknown>)=>{
    setReadBusy(true);setReadError("");
    try{await action();}catch(e){setReadError(api.describeError(e));}
    finally{setReadBusy(false);}
  };
  const resetPlan=()=>{
    setSelectedPlan(undefined);setPlanId(newId());setLabel("");setItem("");setItemVersion("");setBookVersion("");
    setGrants([{code:"support",unit:"ticket",limit:"10"}]);setService(serviceDraft());mutation.changed();
  };
  const pickContract=()=>{
    if(!contract?.source)return;
    const source=contract.source.lines[Number(lineIndex)];
    if(!source)return;
    setContractId(contract.contractId);setContractVersion(contract.version.toString());
    setItem(source.catalogItemId);setItemVersion(source.catalogItemVersionId);setBookVersion(source.priceBookVersionId);
    setSelectedPlan(undefined);setPlanId(newId());setLabel(source.itemName);setService(serviceDraft());mutation.changed();
  };
  const planReady=!!planId.trim()&&!!label.trim()&&!!item.trim()&&!!itemVersion.trim()&&!!bookVersion.trim()
    &&(grants.length>0||hasServiceCommitment(service))&&serviceReady(service)&&grants.every(g=>g.code.trim()&&g.unit.trim()&&positive(g.limit));
  const pre=()=>({idempotencyKey:mutation.key,expectedVersion:selected?.version??0n});
  const visible=historical??selected;
  return <Card title="Подписки и права на обслуживание">
    <p>Права явно задаются тарифом и привязываются к точной строке принятого заказа. Остатки услуг не являются оплатой или подтверждением оказания услуги.</p>
    <Card title="Тарифы">
      <QueryNotice query={plans}/>
      {plans.data?.plans.map(p=><p key={p.planId}>{p.label} · {p.planId} · v{p.version.toString()} <Button variant="secondary" disabled={busy||readBusy} onClick={()=>void read(()=>refreshPlan(p.planId))}>Выбрать тариф {p.planId}</Button></p>)}
      <Paging next={plans.data?.pageInfo?.nextPageToken??""} busy={plans.busy||busy} onFirst={()=>setPlanCursor("")} onNext={()=>setPlanCursor(plans.data?.pageInfo?.nextPageToken??"")}/>
      {selectedPlan&&<p>Выбран: {selectedPlan.label} · {selectedPlan.planId} · v{selectedPlan.version.toString()} · {selectedPlan.grants.map(g=>g.code+" "+g.limit.toString()+" "+g.unit).join("; ")}</p>}
      {selectedPlan&&<ServiceTermsSummary value={selectedPlan.serviceTerms}/>}
      {canWrite&&<>
        <Button variant="secondary" disabled={busy} onClick={resetPlan}>Новый тариф</Button>
        <FormGrid>
          <TextField label="ID тарифа" value={planId} disabled={busy||!!selectedPlan} onChange={e=>setPlanId(e.target.value)}/>
          <TextField label="Название тарифа" value={label} disabled={busy} onChange={e=>setLabel(e.target.value)}/>
          <TextField label="Catalog item ID" value={item} disabled={busy} onChange={e=>setItem(e.target.value)}/>
          <TextField label="Catalog item version" value={itemVersion} disabled={busy} onChange={e=>setItemVersion(e.target.value)}/>
          <TextField label="Price book version" value={bookVersion} disabled={busy} onChange={e=>setBookVersion(e.target.value)}/>
        </FormGrid>
        {grants.map((g,i)=><FormGrid key={i}>
          <TextField label={"Код права "+(i+1)} value={g.code} disabled={busy} onChange={e=>setGrants(rows=>rows.map((r,j)=>i===j?{...r,code:e.target.value}:r))}/>
          <TextField label={"Единица "+(i+1)} value={g.unit} disabled={busy} onChange={e=>setGrants(rows=>rows.map((r,j)=>i===j?{...r,unit:e.target.value}:r))}/>
          <TextField label={"Лимит "+(i+1)} value={g.limit} disabled={busy} onChange={e=>setGrants(rows=>rows.map((r,j)=>i===j?{...r,limit:e.target.value}:r))}/>
          <Button variant="secondary" disabled={busy} onClick={()=>setGrants(rows=>rows.filter((_,j)=>i!==j))}>Удалить право {i+1}</Button>
        </FormGrid>)}
        <Button variant="secondary" disabled={busy||grants.length>=100} onClick={()=>setGrants(rows=>[...rows,{code:"",unit:"",limit:"1"}])}>Добавить право</Button>
        <h3>Условия обслуживания тарифа</h3>
        <ServiceTermsEditor value={service} onChange={v=>{setService(v);mutation.changed();}} disabled={busy}/>
        <p>Тариф без количественных прав допустим, если содержит SLA или гарантию.</p>
        <Button disabled={busy||!planReady} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.subscriptions.publishSubscriptionPlan,{
          plan:{planId,version:(selectedPlan?.version??0n)+1n,label,catalogItemId:item,catalogItemVersionId:itemVersion,priceBookVersionId:bookVersion,
            grants:grants.map(g=>({code:g.code,unit:g.unit,limit:BigInt(g.limit)})),serviceTerms:serviceInput(service)},
          precondition:{idempotencyKey:mutation.key,...(selectedPlan?{expectedVersion:selectedPlan.version}:{})}
        },"plan:"+planId),()=>refreshPlan(planId))}>Опубликовать версию тарифа</Button>
      </>}
    </Card>
    {canWrite&&<Card title="Создание и период подписки">
      {contract?.source&&<><SelectField label="Строка выбранного договора" value={lineIndex} onChange={e=>setLineIndex(e.target.value)}>
        {contract.source.lines.map((l,i)=><option key={i} value={i.toString()}>{l.itemName} · {l.catalogItemVersionId}</option>)}
      </SelectField><Button variant="secondary" disabled={busy} onClick={pickContract}>Взять условия выбранного договора</Button></>}
      <FormGrid>
        <TextField label="ID подписки" value={subscriptionId} onChange={e=>setSubscriptionId(e.target.value)}/>
        <TextField label="Договор подписки" value={contractId} onChange={e=>setContractId(e.target.value)}/>
        <TextField label="Версия договора подписки" value={contractVersion} onChange={e=>setContractVersion(e.target.value)}/>
        <TextField label="Индекс строки заказа" value={lineIndex} onChange={e=>setLineIndex(e.target.value)}/>
        <TextField label="Начало периода" type="datetime-local" value={start} onChange={e=>setStart(e.target.value)}/>
        <TextField label="Конец периода (не включительно)" type="datetime-local" value={end} onChange={e=>setEnd(e.target.value)}/>
      </FormGrid>
      <p>Для смены условий и продления выберите точную версию тарифа и укажите актуальную версию договора.</p>
      <Button disabled={busy||!selectedPlan||!subscriptionId.trim()||!contractId.trim()||!positive(contractVersion)||!/^\d+$/.test(lineIndex)||!start||!end}
        onClick={()=>void mutation.runIntent(()=>{
          if(!selectedPlan)throw Error("Выберите тариф");
          return prepareMutation(api.subscriptions.createSubscription,{
            subscriptionId,contractId,contractVersion:BigInt(contractVersion),planId:selectedPlan.planId,planVersion:selectedPlan.version,lineIndex:Number(lineIndex),period:period(start,end),precondition:{idempotencyKey:mutation.key}
          },"sub:"+subscriptionId);
        },async()=>{await refreshSub(subscriptionId);setSubscriptionId(newId());})}>Создать подписку</Button>
    </Card>}
    <Card title="Список подписок">
      <FormGrid>
        <TextField label="Фильтр по клиенту" value={account} onChange={e=>{setAccount(e.target.value);setSubCursor("");}}/>
        <TextField label="Фильтр по договору" value={scope} onChange={e=>{setScope(e.target.value);setSubCursor("");}}/>
      </FormGrid>
      <QueryNotice query={subs}/>
      {subs.data?.subscriptions.map(s=><p key={s.subscriptionId}>{s.subscriptionId} · {subscriptionStateLabel(s.state)} · {s.plan?.label} <Button variant="secondary" disabled={busy||readBusy} onClick={()=>void read(()=>refreshSub(s.subscriptionId))}>Открыть подписку {s.subscriptionId}</Button></p>)}
      <Paging next={subs.data?.pageInfo?.nextPageToken??""} busy={subs.busy||busy} onFirst={()=>setSubCursor("")} onNext={()=>setSubCursor(subs.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {visible&&<Card title={"Подписка "+visible.subscriptionId}>
      <p>{subscriptionStateLabel(visible.state)} · v{visible.version.toString()} · {dateText(visible.period?.start)} — {dateText(visible.period?.end)}</p>
      <p>Договор {visible.source?.contractId} / v{visible.source?.contractVersion.toString()} · клиент {visible.source?.accountId} · тариф {visible.plan?.label} / v{visible.plan?.version.toString()}</p>
      {visible.plan?.grants.map(g=><p key={g.code}>{g.code}: использовано {visible.balances.find(b=>b.grantCode===g.code)?.used.toString()??"0"} из {g.limit.toString()} {g.unit}</p>)}
      <FormGrid>
        <TextField label="Код проверяемого права" value={grant} onChange={e=>{setGrant(e.target.value);setDecision(undefined);}}/>
        <TextField label="Состояние на дату (необязательно)" type="datetime-local" value={asOf} onChange={e=>{setAsOf(e.target.value);setDecision(undefined);}}/>
      </FormGrid>
      <Button variant="secondary" disabled={readBusy||busy||!grant.trim()} onClick={()=>void read(async()=>{
        const at=timestamp(asOf);setDecision(await api.subscriptions.checkEntitlement({subscriptionId:visible.subscriptionId,grantCode:grant,...(at?{asOf:at}:{})}));
      })}>Проверить право</Button>
      <Button variant="secondary" disabled={readBusy||busy||!asOf} onClick={()=>void read(async()=>{
        const at=timestamp(asOf);if(!at)throw Error("Укажите дату");
        setHistorical((await api.subscriptions.getSubscription({subscriptionId:visible.subscriptionId,asOf:at})).subscription);
      })}>Открыть историческую версию</Button>
      {historical&&<Button variant="secondary" onClick={()=>setHistorical(undefined)}>Вернуться к текущей версии</Button>}
      {decision&&<p>{entitlementStatusLabel(decision.status)} · остаток {decision.remaining?.toString()??"—"} · {dateText(decision.asOf)}</p>}
      {canWrite&&!historical&&selected&&<>
        {([
          [SubscriptionTransition.ACTIVATE,"Активировать подписку",selected.state===SubscriptionState.DRAFT],
          [SubscriptionTransition.SUSPEND,"Приостановить подписку",selected.state===SubscriptionState.ACTIVE],
          [SubscriptionTransition.RESUME,"Возобновить подписку",selected.state===SubscriptionState.SUSPENDED],
          [SubscriptionTransition.TERMINATE,"Прекратить подписку",selected.state!==SubscriptionState.TERMINATED]
        ] as const).filter(([, ,show])=>show).map(([transition,title])=><Button key={transition} disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.subscriptions.transitionSubscription,{
          subscriptionId:selected.subscriptionId,transition,precondition:pre()
        },"sub:"+selected.subscriptionId),()=>refreshSub(selected.subscriptionId))}>{title}</Button>)}
        <Button disabled={busy||!selectedPlan||!positive(contractVersion)||selected.state===SubscriptionState.TERMINATED} onClick={()=>void mutation.runIntent(()=>{
          if(!selectedPlan)throw Error("Выберите тариф");
          return prepareMutation(api.subscriptions.changeSubscriptionPlan,{subscriptionId:selected.subscriptionId,contractVersion:BigInt(contractVersion),planId:selectedPlan.planId,planVersion:selectedPlan.version,precondition:pre()},"sub:"+selected.subscriptionId);
        },()=>refreshSub(selected.subscriptionId))}>Изменить тариф</Button>
        <Button disabled={busy||!selectedPlan||!positive(contractVersion)||!start||!end||selected.state===SubscriptionState.TERMINATED} onClick={()=>void mutation.runIntent(()=>{
          if(!selectedPlan)throw Error("Выберите тариф");
          return prepareMutation(api.subscriptions.renewSubscriptionPeriod,{subscriptionId:selected.subscriptionId,contractVersion:BigInt(contractVersion),planId:selectedPlan.planId,planVersion:selectedPlan.version,period:period(start,end),precondition:pre()},"sub:"+selected.subscriptionId);
        },()=>refreshSub(selected.subscriptionId))}>Продлить период</Button>
        <FormGrid>
          <TextField label="Количество использованных единиц" value={amount} onChange={e=>setAmount(e.target.value)}/>
          <TextField label="Уникальная ссылка использования" value={reference} onChange={e=>setReference(e.target.value)}/>
        </FormGrid>
        <Button disabled={busy||selected.state!==SubscriptionState.ACTIVE||!grant.trim()||!positive(amount)||!reference.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.subscriptions.recordSubscriptionUsage,{
          subscriptionId:selected.subscriptionId,grantCode:grant,amount:BigInt(amount),sourceReference:reference,precondition:pre()
        },"sub:"+selected.subscriptionId),async()=>{await refreshSub(selected.subscriptionId);setReference("");})}>Записать использование</Button>
      </>}
      <Card title="История подписки">
        <QueryNotice query={history}/>
        {history.data?.events.map(event=><p key={event.requestId}>v{event.subscription?.version.toString()} · {event.action} · {event.actor} · {dateText(event.occurredAt)} · {event.usage&&event.usage.grantCode+" "+event.usage.amount.toString()+" "+event.usage.sourceReference}{event.usage?.caseId&&<> · <a href={"#service?caseId="+encodeURIComponent(event.usage.caseId)}>Обращение</a></>} · Request: {event.requestId}</p>)}
        <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy||busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
    </Card>}
    {readError&&<p role="alert">{readError}</p>}
    <MutationNotice state={mutation}/>
  </Card>;
}
