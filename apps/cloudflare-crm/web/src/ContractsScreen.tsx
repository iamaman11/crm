import {useCallback,useState} from "react";
import {SubscriptionsPanel} from "./SubscriptionsPanel";
import {Button,Card,FormGrid,PageHeader,TextField} from "@ultimate-crm/ui";
import {ContractState,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {Contract} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {moneyText} from "./money";
import {accountHref,dealHref,documentsHref} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

function stateLabel(state:ContractState):string{
  switch(state){
    case ContractState.DRAFT:return "Черновик";
    case ContractState.SCHEDULED:return "Ожидает вступления в силу";
    case ContractState.ACTIVE:return "Действует";
    case ContractState.EXPIRED:return "Истёк";
    case ContractState.TERMINATED:return "Расторгнут";
    default:return "Неизвестный статус";
  }
}
function sourceMoney(source:Contract["source"],minor:bigint):string{
  return source?moneyText({minorUnits:minor,currencyCode:source.currencyCode},
    new Map([[source.currencyCode,source.currencyPrecision]])):"—";
}
export function ContractsScreen(){
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback(async(signal:AbortSignal)=>
    api.contracts.listContracts({page:{pageSize:50,pageToken:cursor}},{signal}),[cursor]));
  const membership=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.members.getMyMembership({},{signal})).member,[]));
  const canWrite=membership.data?.active===true&&membership.data.role===MemberRole.ADMIN;
  const [selected,setSelected]=useState<Contract>();
  const [contractId,setContractId]=useState<string>(newId);
  const [orderId,setOrderId]=useState("");
  const [orderVersion,setOrderVersion]=useState("1");
  const [accountId,setAccountId]=useState("");
  const [start,setStart]=useState("");
  const [end,setEnd]=useState("");
  const [terms,setTerms]=useState("");
  const [obligations,setObligations]=useState("");
  const [renewal,setRenewal]=useState("");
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
    {canWrite&&<Card title="Создать из заказа">
      <FormGrid>
        <TextField label="Contract ID" value={contractId} onChange={e=>setContractId(e.target.value)}/>
        <TextField label="Order ID" value={orderId} onChange={e=>setOrderId(e.target.value)}/>
        <TextField label="Версия заказа" value={orderVersion} onChange={e=>setOrderVersion(e.target.value)}/>
        <TextField label="Account ID" value={accountId} onChange={e=>setAccountId(e.target.value)}/>
      </FormGrid>
      <Button disabled={busy||!completeTerms||!contractId.trim()||!orderId.trim()||!accountId.trim()||!/^\d+$/.test(orderVersion)}
        onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contracts.createContract,{
          contractId,orderId,orderVersion:BigInt(orderVersion),accountId,terms:inputTerms(),
          precondition:{idempotencyKey:mutation.key}
        },contractId),async()=>{await refresh(contractId);setContractId(newId());})}>Создать договор</Button>
    </Card>}
    <QueryNotice query={list}/>
    {list.data?.contracts.map(contract=><Card key={contract.contractId} title={contract.contractId}>
      <p>{stateLabel(contract.effectiveState)} · версия {contract.version.toString()}</p>
      <p>Заказ: {contract.source?.orderId} · клиент: {contract.source?.accountId} · сумма: {sourceMoney(contract.source,contract.source?.netMinor??0n)}</p>
      <Button variant="secondary" disabled={busy} onClick={()=>void open(contract.contractId)}>Открыть договор {contract.contractId}</Button>
    </Card>)}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница договоров</Button>}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница договоров</Button>}
    {visible&&<Card title={"Договор "+visible.contractId}>
      {visible.source&&<p><a href={documentsHref(visible.source.accountId,{kind:"contract",id:visible.contractId})}>Документы договора</a></p>}
      <p>{stateLabel(visible.effectiveState)} · версия {visible.version.toString()}</p>
      <p>На дату: {dateText(visible.asOf)} · действующая редакция: {visible.effectiveRevision?.toString()??"—"}</p>
      {visible.source&&<>
        <p>Клиент: <a href={accountHref(visible.source.accountId)}>{visible.source.accountId}</a> · Сделка: <a href={dealHref(visible.source.dealId)}>{visible.source.dealId}</a></p>
        <p>Заказ: {visible.source.orderId} / v{visible.source.orderVersion.toString()} · Quote: {visible.source.quoteId} / редакция {visible.source.quoteRevision.toString()}</p>
        <p>Итого: {sourceMoney(visible.source,visible.source.netMinor)} · сборы: {sourceMoney(visible.source,visible.source.chargesMinor)}</p>
        {visible.source.lines.map((line,index)=><p key={line.catalogItemVersionId+":"+index.toString()}>
          {line.itemName} · {line.quantity} · {sourceMoney(visible.source,line.netMinor)} · Catalog {line.catalogItemVersionId} / Price book {line.priceBookVersionId}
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
    <SubscriptionsPanel canWrite={canWrite} contract={selected}/>
  </>;
}
