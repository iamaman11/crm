import {contractStateLabel,sourceMoney} from "./businessPresentation";
import {useCallback,useEffect,useState} from "react";
import {SubscriptionsPanel} from "./SubscriptionsPanel";
import {ServiceInstancesPanel} from "./ServiceInstancesPanel";
import {ServiceTermsEditor,ServiceTermsSummary,serviceDraft,serviceInput,serviceReady} from "./ServiceTermsEditor";
import {ContractLineTermsEditor} from "./ContractLineTermsEditor";
import {Button,Card,FormGrid,PageHeader,TextField} from "@ultimate-crm/ui";
import {ContractState,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {Contract} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {accountHref,contractsHref,dealHref,documentsHref} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function ContractsScreen({initialAccountId="",initialContractId=""}:{initialAccountId?:string;initialContractId?:string}={}){
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback((signal:AbortSignal)=>
    api.contracts.listContracts({page:{pageSize:50,pageToken:cursor},
      ...(initialAccountId?{accountId:initialAccountId}:{})},{signal}),[initialAccountId,cursor]));
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!initialContractId)return undefined;
    const value=(await api.contracts.getContract({contractId:initialContractId},{signal})).contract;
    if(!value||(initialAccountId&&value.source?.accountId!==initialAccountId))throw Error("Договор не найден у этого клиента");
    return value;
  },[initialAccountId,initialContractId]));
  const membership=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.members.getMyMembership({},{signal})).member,[]));
  const canWrite=membership.data?.active===true&&membership.data.role===MemberRole.ADMIN;
  const [selected,setSelected]=useState<Contract>();
  useEffect(()=>{if(focused.data)setSelected(focused.data);},[focused.data]);
  const [contractId,setContractId]=useState<string>(newId);
  const [orderId,setOrderId]=useState("");
  const [orderVersion,setOrderVersion]=useState("1");
  const [accountId,setAccountId]=useState("");
  const [start,setStart]=useState("");
  const [end,setEnd]=useState("");
  const [terms,setTerms]=useState("");
  const [createService,setCreateService]=useState(()=>serviceDraft());
  const [obligations,setObligations]=useState("");
  const [renewal,setRenewal]=useState("");
  const [renewalEnd,setRenewalEnd]=useState("");
  const [renewalBasis,setRenewalBasis]=useState("");
  const [renewalReason,setRenewalReason]=useState("");
  const [evidence,setEvidence]=useState("");
  const [reason,setReason]=useState("");
  const [termination,setTermination]=useState("");
  const [asOf,setAsOf]=useState("");
  const [historical,setHistorical]=useState<Contract>();
  const [historyCursor,setHistoryCursor]=useState("");
  const history=useQuery(useCallback(async(signal:AbortSignal)=>selected?
    api.contracts.listContractHistory({contractId:selected.contractId,page:{pageSize:50,pageToken:historyCursor}},{signal}):undefined,
    [selected,historyCursor]));
  const refresh=async(id:string)=>{
    setSelected((await api.contracts.getContract({contractId:id})).contract);
    setHistorical(undefined);
    setHistoryCursor("");
    await list.reload();
  };
  const mutation=useMutation({
    storageKey:"crm.contracts.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.contracts.getContract({contractId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refresh(resourceId)
  });
  const busy=mutation.busy||mutation.pending;
  const open=async(id:string)=>{
    try{await refresh(id);setAsOf("");mutation.changed();}
    catch(error){await mutation.reportError(error);}
  };
  const readAsOf=async()=>{
    if(!selected)return;
    try{setHistorical((await api.contracts.getContract({contractId:selected.contractId,asOf:timestamp(asOf)})).contract);}
    catch(error){await mutation.reportError(error);}
  };
  const inputTerms=()=>({effectiveFrom:timestamp(start),expiresAt:timestamp(end),terms,
    obligations:obligations.split(";").map(value=>value.trim()).filter(Boolean),
    ...(renewal.trim()?{renewalReference:renewal}:{}),
  });
  const completeTerms=!!start&&!!end&&!!terms.trim();
  const pre=()=>({idempotencyKey:mutation.key,expectedVersion:selected?.version??0n});
  const visible=historical??selected;
  return <>
    <PageHeader title="Договоры" description="Договор фиксирует точную редакцию заказа и принятого предложения. Даты действия и история условий принадлежат договору."/>
    {initialAccountId&&<p><a href={accountHref(initialAccountId)}>Карточка клиента</a> · <a href={contractsHref("")}>Все договоры</a></p>}
    {initialContractId&&<QueryNotice query={focused}/>}
    {canWrite&&<Card title="Условия договора / поправки">
      <FormGrid>
        <TextField label="Начало действия" type="datetime-local" value={start} onChange={e=>setStart(e.target.value)}/>
        <TextField label="Истечение (не включительно)" type="datetime-local" value={end} onChange={e=>setEnd(e.target.value)}/>
        <TextField label="Условия" value={terms} onChange={e=>setTerms(e.target.value)}/>
        <TextField label="Обязательства (через точку с запятой)" value={obligations} onChange={e=>setObligations(e.target.value)}/>
        <TextField label="Ссылка на продление" value={renewal} onChange={e=>setRenewal(e.target.value)}/>
      </FormGrid>
      <p>Даты вводятся в локальном часовом поясе. Сервер проверяет интервалы и версию.</p>
    </Card>}
    {canWrite&&!initialAccountId&&<Card title="Создать из заказа">
      <FormGrid>
        <TextField label="Contract ID" value={contractId} onChange={e=>setContractId(e.target.value)}/>
        <TextField label="Order ID" value={orderId} onChange={e=>setOrderId(e.target.value)}/>
        <TextField label="Версия заказа" value={orderVersion} onChange={e=>setOrderVersion(e.target.value)}/>
        <TextField label="Account ID" value={accountId} onChange={e=>setAccountId(e.target.value)}/>
      </FormGrid>
      <ServiceTermsEditor value={createService} disabled={busy} onChange={v=>{setCreateService(v);mutation.changed();}}/>
      <Button disabled={busy||!serviceReady(createService)||!completeTerms||!contractId.trim()||!orderId.trim()||!accountId.trim()||!/^\d+$/.test(orderVersion)}
        onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contracts.createContract,{
          contractId,orderId,orderVersion:BigInt(orderVersion),accountId,terms:{...inputTerms(),serviceTerms:{defaults:serviceInput(createService)}},
          precondition:{idempotencyKey:mutation.key}
        },contractId),async()=>{await refresh(contractId);setContractId(newId());setCreateService(serviceDraft());})}>Создать договор</Button>
    </Card>}
    <QueryNotice query={list}/>
    {!list.error&&list.data?.contracts.length===0&&<p>Договоров нет.</p>}
    {!list.error&&list.data?.contracts.map(contract=><Card key={contract.contractId} title={contract.contractId}>
      <p>{contractStateLabel(contract.effectiveState)} · версия {contract.version.toString()}</p>
      <p>Заказ: {contract.source?.orderId} · клиент: {contract.source?.accountId} · сумма: {sourceMoney(contract.source,contract.source?.netMinor??0n)}</p>
      <Button variant="secondary" disabled={busy} onClick={()=>void open(contract.contractId)}>Открыть договор {contract.contractId}</Button>
    </Card>)}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница договоров</Button>}
    {!list.error&&list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница договоров</Button>}
    {visible&&<Card title={"Договор "+visible.contractId}>
      {visible.source&&<p><a href={documentsHref(visible.source.accountId,{kind:"contract",id:visible.contractId})}>Документы договора</a></p>}
      <p>{contractStateLabel(visible.effectiveState)} · версия {visible.version.toString()}</p>
      <p>На дату: {dateText(visible.asOf)} · действующая редакция: {visible.effectiveRevision?.toString()??"—"}</p>
      {visible.source&&<>
        <p>Клиент: <a href={accountHref(visible.source.accountId)}>{visible.source.accountId}</a> · Сделка: <a href={dealHref(visible.source.dealId)}>{visible.source.dealId}</a></p>
        <p>Заказ: {visible.source.orderId} / v{visible.source.orderVersion.toString()} · Quote: {visible.source.quoteId} / редакция {visible.source.quoteRevision.toString()}</p>
        <p>Итого: {sourceMoney(visible.source,visible.source.netMinor)} · сборы: {sourceMoney(visible.source,visible.source.chargesMinor)}</p>
        {visible.source.lines.map((line,index)=><p key={line.catalogItemVersionId+":"+index.toString()}>
          {line.itemName} · {line.quantity} · {sourceMoney(visible.source,line.netMinor)} · Catalog {line.catalogItemVersionId} / Price book {line.priceBookVersionId} / Price Entry {line.priceEntryId}
          {line.promotion&&<> · Промоцена: {line.promotion.sourceReference} · v{line.promotion.sourceVersion.toString()}</>}
        </p>)}
      </>}
      <p>Создан: {dateText(visible.createdAt)} · Обновлён: {dateText(visible.updatedAt)}</p>
      {visible.execution&&<p>Записанное ручное/внешнее подтверждение: {visible.execution.manualOrExternalReference} · {visible.execution.recordedBy} · {dateText(visible.execution.recordedAt)}. Электронная подпись не проверялась.</p>}
      {visible.termination&&<p>Расторжение: {dateText(visible.termination.effectiveAt)} · {visible.termination.reason}</p>}
      {visible.revisions.map(revision=><Card key={revision.version.toString()} title={"Редакция "+revision.version.toString()}>
        <p>{dateText(revision.terms?.effectiveFrom)} — {dateText(revision.terms?.expiresAt)} · {revision.reason}</p>
        <p>{revision.terms?.terms}</p>
        <p>Обязательства: {revision.terms?.obligations.join("; ")||"—"}</p>
        <p>Продление: {revision.terms?.renewalReference||"—"}</p>
        {revision.renewedFromRevision!==undefined&&<p>Записанное продление редакции v{revision.renewedFromRevision.toString()}</p>}
        <ServiceTermsSummary value={revision.terms?.serviceTerms?.defaults}/>
        {revision.terms?.serviceTerms?.lines.map(l=><section key={l.line?.lineIndex}><h4>Позиция {(l.line?.lineIndex??0)+1}</h4>{l.agreedPlan&&<p>Тариф {l.agreedPlan.planId} v{l.agreedPlan.version.toString()}</p>}<ServiceTermsSummary value={l.terms}/></section>)}
      </Card>)}
      <FormGrid>
        <TextField label="Состояние на дату" type="datetime-local" value={asOf} onChange={e=>setAsOf(e.target.value)}/>
      </FormGrid>
      <Button variant="secondary" disabled={busy||!asOf} onClick={()=>void readAsOf()}>Показать на дату</Button>
      {historical&&<Button variant="secondary" onClick={()=>{setHistorical(undefined);setAsOf("");}}>Текущее состояние</Button>}
      {canWrite&&!historical&&selected&&!selected.execution&&<Card title="Записать исполнение">
        <p>Только ссылка на существующее ручное или внешнее подтверждение. Это не проверка электронной подписи.</p>
        <TextField label="Ссылка на подтверждение исполнения" value={evidence} onChange={e=>setEvidence(e.target.value)}/>
        <Button disabled={busy||!evidence.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contracts.executeContract,{
          contractId:selected.contractId,manualOrExternalReference:evidence,precondition:pre()
        },selected.contractId),()=>refresh(selected.contractId))}>Записать исполнение</Button>
      </Card>}
      {canWrite&&!historical&&selected?.execution&&!selected.termination&&selected.effectiveState!==ContractState.EXPIRED&&<Card title="Поправка или расторжение">
        <TextField label="Причина изменения" value={reason} onChange={e=>setReason(e.target.value)}/>
        <Button disabled={busy||!completeTerms||!reason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contracts.amendContract,{
          contractId:selected.contractId,terms:inputTerms(),reason,precondition:pre()
        },selected.contractId),()=>refresh(selected.contractId))}>Сохранить поправку</Button>
        <TextField label="Дата расторжения" type="datetime-local" value={termination} onChange={e=>setTermination(e.target.value)}/>
        <Button disabled={busy||!termination||!reason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contracts.terminateContract,{
          contractId:selected.contractId,effectiveAt:timestamp(termination),reason,precondition:pre()
        },selected.contractId),()=>refresh(selected.contractId))}>Расторгнуть договор</Button>
      </Card>}
      {canWrite&&!historical&&selected?.execution&&!selected.termination&&selected.effectiveState!==ContractState.EXPIRED&&<Card title="Продлить договор">
        <p>Следующий период начинается точно в момент истечения последней редакции: {dateText(selected.revisions.at(-1)?.terms?.expiresAt)}. Условия и коммерческая линия сохраняются. Продление не подтверждает оплату или электронную подпись.</p>
        <FormGrid>
          <TextField label="Окончание нового периода" type="datetime-local" value={renewalEnd} onChange={e=>{setRenewalEnd(e.target.value);mutation.changed();}}/>
          <TextField label="Основание продления" value={renewalBasis} onChange={e=>{setRenewalBasis(e.target.value);mutation.changed();}}/>
          <TextField label="Причина продления" value={renewalReason} onChange={e=>{setRenewalReason(e.target.value);mutation.changed();}}/>
        </FormGrid>
        <Button disabled={busy||!renewalEnd||!renewalBasis.trim()||!renewalReason.trim()} onClick={()=>void mutation.runIntent(()=>{
          const previous=selected.revisions.at(-1);
          if(!previous?.terms?.expiresAt)throw Error("Нет точной предыдущей редакции");
          return prepareMutation(api.contracts.amendContract,{
            contractId:selected.contractId,renewFromRevision:previous.version,
            terms:{effectiveFrom:previous.terms.expiresAt,expiresAt:timestamp(renewalEnd),terms:previous.terms.terms,obligations:previous.terms.obligations,serviceTerms:previous.terms.serviceTerms,renewalReference:renewalBasis.trim()},
            reason:renewalReason.trim(),precondition:pre()
          },selected.contractId);
        },async()=>{await refresh(selected.contractId);setRenewalEnd("");setRenewalBasis("");setRenewalReason("");})}>Записать продление</Button>
      </Card>}
      {canWrite&&!historical&&selected?.execution&&!selected.termination&&selected.effectiveState!==ContractState.EXPIRED&&
        <ContractLineTermsEditor key={selected.contractId+":"+selected.version.toString()} contract={selected} disabled={busy}
          changed={mutation.changed} onSave={(serviceTerms,effectiveFrom,amendReason)=>void mutation.runIntent(()=>{
            const previous=selected.revisions.at(-1)?.terms;
            if(!previous)throw Error("Редакция договора отсутствует");
            return prepareMutation(api.contracts.amendContract,{contractId:selected.contractId,terms:{terms:previous.terms,obligations:previous.obligations,renewalReference:previous.renewalReference,expiresAt:previous.expiresAt,effectiveFrom:timestamp(effectiveFrom),serviceTerms},reason:amendReason,precondition:pre()},selected.contractId);
          },()=>refresh(selected.contractId))}/>}
      <Card title="История операций">
        <QueryNotice query={history}/>
        {history.data?.events.map(event=><p key={event.contract?.version.toString()??event.requestId}>
          v{event.contract?.version.toString()} · {event.action} · {event.actor} · {dateText(event.occurredAt)} · Request: {event.requestId}
        </p>)}
        {historyCursor&&<Button variant="secondary" onClick={()=>setHistoryCursor("")}>Начало истории</Button>}
        {history.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}>Следующая страница истории</Button>}
      </Card>
    </Card>}
    <MutationNotice state={mutation}/>
    {selected&&!historical&&<ServiceInstancesPanel key={selected.contractId} contract={selected} canWrite={canWrite} parentBusy={busy}/>}
    <SubscriptionsPanel canWrite={canWrite} contract={selected} initialAccountId={initialAccountId}/>
  </>;
}
