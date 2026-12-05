import type {ReactNode} from "react";
import type {AccountOverview,CommercialDocument} from "@ultimate-crm/client/cloudflare";
import {DocumentSourceKind} from "@ultimate-crm/client/cloudflare";
import {dateText} from "./api";
import {moneyText} from "./money";
import {ordersHref,contractsHref,documentsHref,serviceHref,customerSuccessHref} from "./routes";
import {orderStatusLabel,orderMoney} from "./OrdersScreen";
import {contractStateLabel,sourceMoney} from "./ContractsScreen";
import {subscriptionStateLabel} from "./SubscriptionsPanel";
import {statusNames as documentStatusLabels} from "./DocumentsScreen";
import {statusLabels as caseStatusLabels,priorityLabels as casePriorityLabels} from "./ServiceScreen";
import {epochDayText,planStatusLabel,renewalRiskLabel,renewalStageLabel} from "./CustomerSuccessScreen";

type Business=NonNullable<AccountOverview["business"]>;

function Section({title,count,truncated,limit,href,link,children}:{
  title:string;count:number;truncated:boolean;limit:number;href:string;link:string;children:ReactNode;
}){
  return <section aria-label={title}>
    <h3>{title}</h3>
    {count===0?<p>Нет записей.</p>:<ul>{children}</ul>}
    {truncated&&<p>Показаны первые {limit} записей.</p>}
    <a href={href}>{link}</a>
  </section>;
}
function documentHref(accountId:string,document:CommercialDocument):string{
  const source=document.source;
  if(!source)return documentsHref(accountId);
  switch(source.kind){
    case DocumentSourceKind.QUOTE:return documentsHref(accountId,{kind:"quote",id:source.sourceId});
    case DocumentSourceKind.ORDER:return documentsHref(accountId,{kind:"order",id:source.sourceId});
    case DocumentSourceKind.CONTRACT:return documentsHref(accountId,{kind:"contract",id:source.sourceId});
    default:return documentsHref(accountId);
  }
}

/** Presentation of authoritative, account-scoped owner records. No client-side business calculations. */
export function AccountBusinessSections({accountId,business}:{accountId:string;business:Business}){
  const limit=business.perCollectionLimit,truncated=business.truncated;
  return <>
    <Section title="Заказы клиента" count={business.orders.length} truncated={truncated?.orders===true} limit={limit}
      href={ordersHref(accountId)} link="Все заказы клиента">
      {business.orders.map(o=><li key={o.orderId}>
        <a href={ordersHref(accountId,o.orderId)}>{o.customerReference||o.quoteCalculation?.lines[0]?.itemName||"Заказ"}</a>
        {" · "+orderStatusLabel(o.status)+" · "+orderMoney(o.quoteCalculation,o.quoteCalculation?.netAmount)}
        {" · версия "+o.version.toString()+" · "+dateText(o.updatedAt)}
      </li>)}
    </Section>
    <Section title="Договоры клиента" count={business.contracts.length} truncated={truncated?.contracts===true} limit={limit}
      href={contractsHref(accountId)} link="Все договоры клиента">
      {business.contracts.map(c=><li key={c.contractId}>
        <a href={contractsHref(accountId,c.contractId)}>{c.source?.lines[0]?.itemName||"Договор"}</a>
        {" · "+contractStateLabel(c.effectiveState)+" · "+sourceMoney(c.source,c.source?.netMinor??0n)}
        {" · версия "+c.version.toString()+" · состояние на "+dateText(c.asOf)}
      </li>)}
    </Section>
    <Section title="Подписки и права на услуги" count={business.subscriptions.length} truncated={truncated?.subscriptions===true} limit={limit}
      href={contractsHref(accountId)} link="Все подписки и проверка прав">
      {business.subscriptions.map(s=><li key={s.subscriptionId}>
        <a href={contractsHref(accountId,s.source?.contractId??"")}>{s.plan?.label||"Подписка"}</a>
        {" · "+subscriptionStateLabel(s.state)+" · версия "+s.version.toString()}
        <p>Период: {dateText(s.period?.start)} — {dateText(s.period?.end)}</p>
        {s.plan?.grants.map(g=><p key={g.code}>
          {g.code} · договорный лимит {g.limit.toString()} {g.unit}
          {" · записанное использование: "+(s.balances.find(b=>b.grantCode===g.code)?.used.toString()??"—")}
        </p>)}
        <p>Действующее право на услугу проверяется в подписке.</p>
      </li>)}
    </Section>
    <Section title="Документы клиента" count={business.documents.length} truncated={truncated?.documents===true} limit={limit}
      href={documentsHref(accountId)} link="Документы клиента">
      {business.documents.map(d=><li key={d.documentId}>
        <a href={documentHref(accountId,d)}>{d.number||d.template?.title||"Документ"}</a>
        {" · "+(documentStatusLabels[d.status]??"Неизвестный статус")+" · "+
          moneyText({minorUnits:d.totalMinor,currencyCode:d.currency},new Map([[d.currency,d.precision]]))}
        {" · версия "+d.version.toString()}
      </li>)}
    </Section>
    <Section title="Обслуживание клиента" count={business.cases.length} truncated={truncated?.cases===true} limit={limit}
      href={serviceHref({accountId})} link="Все обращения и SLA клиента">
      {business.cases.map(c=><li key={c.caseId}>
        <a href={serviceHref({accountId,caseId:c.caseId})}>{c.subject}</a>
        {" · "+(caseStatusLabels[c.status]??"Неизвестный статус")+" · "+(casePriorityLabels[c.priority]??"—")}
        {" · "+dateText(c.updatedAt)}
      </li>)}
    </Section>
    <Section title="Сопровождение и продления" count={business.successPlans.length} truncated={truncated?.successPlans===true} limit={limit}
      href={customerSuccessHref(accountId)} link="Планы сопровождения и очередь продлений">
      {business.successPlans.map(p=><li key={p.planId}>
        <a href={customerSuccessHref(accountId)}>{p.name}</a>
        {" · "+planStatusLabel(p.status)+" · версия "+p.version.toString()}
        <p>Продление: {epochDayText(p.renewalDateEpochDays)||"Дата не назначена"} · {renewalStageLabel(p.renewalStage)} · риск: {renewalRiskLabel(p.renewalRisk)}</p>
        {p.renewalNextAction&&<p>Следующее действие: {p.renewalNextAction}</p>}
      </li>)}
    </Section>
  </>;
}
