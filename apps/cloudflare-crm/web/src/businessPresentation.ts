// Shared presentation labels and exact-money formatting for original owner records.
import {OrderStatus,ContractState,SubscriptionState,EntitlementStatus,DocumentStatus,CaseStatus,CasePriority,
  SuccessPlanStatus,RenewalStage,RenewalRisk} from "@ultimate-crm/client/cloudflare";
import type {Order,Contract} from "@ultimate-crm/client/cloudflare";
import {moneyText} from "./money";

export function orderStatusLabel(status:OrderStatus):string {
  switch(status){
    case OrderStatus.CONFIRMED:return "Подтверждён";
    case OrderStatus.FULFILLMENT_PENDING:return "Ожидает подтверждения исполнения";
    case OrderStatus.FULFILLED:return "Исполнен";
    case OrderStatus.CANCELLATION_PENDING:return "Ожидает подтверждения отмены";
    case OrderStatus.CANCELLED:return "Отменён";
    default:return "Неизвестный статус";
  }
}

export function orderMoney(calculation:Order["quoteCalculation"],amount:NonNullable<Order["quoteCalculation"]>["netAmount"]):string {
  return calculation?moneyText(amount,new Map([[calculation.currencyCode,calculation.currencyPrecision]])):"—";
}

export function contractStateLabel(state:ContractState):string{
  switch(state){
    case ContractState.DRAFT:return "Черновик";
    case ContractState.SCHEDULED:return "Ожидает вступления в силу";
    case ContractState.ACTIVE:return "Действует";
    case ContractState.EXPIRED:return "Истёк";
    case ContractState.TERMINATED:return "Расторгнут";
    default:return "Неизвестный статус";
  }
}

export function sourceMoney(source:Contract["source"],minor:bigint):string{
  return source?moneyText({minorUnits:minor,currencyCode:source.currencyCode},
    new Map([[source.currencyCode,source.currencyPrecision]])):"—";
}

export const subscriptionStateLabel=(v:SubscriptionState)=>({
  [SubscriptionState.DRAFT]:"Черновик",[SubscriptionState.ACTIVE]:"Активна",
  [SubscriptionState.SUSPENDED]:"Приостановлена",[SubscriptionState.TERMINATED]:"Прекращена",
  [SubscriptionState.UNSPECIFIED]:"Не определено"
}[v]??"Неизвестно");

export const entitlementStatusLabel=(v:EntitlementStatus)=>({
  [EntitlementStatus.AVAILABLE]:"Доступно",[EntitlementStatus.SUBSCRIPTION_INACTIVE]:"Подписка не активна",
  [EntitlementStatus.OUTSIDE_PERIOD]:"Вне периода",[EntitlementStatus.CONTRACT_INELIGIBLE]:"Договор не даёт права",
  [EntitlementStatus.GRANT_MISSING]:"Право отсутствует",[EntitlementStatus.EXHAUSTED]:"Лимит исчерпан",
  [EntitlementStatus.UNSPECIFIED]:"Не определено"
}[v]??"Неизвестно");

export const documentStatusLabels:Partial<Record<DocumentStatus,string>>={
  [DocumentStatus.DRAFT]:"Черновик",[DocumentStatus.ISSUED]:"Выпущен",[DocumentStatus.VOID]:"Аннулирован",[DocumentStatus.CANCELLED]:"Отменён"
};

export const caseStatusLabels:Record<CaseStatus,string>={
  [CaseStatus.UNSPECIFIED]:"—",[CaseStatus.OPEN]:"Открыто",
  [CaseStatus.IN_PROGRESS]:"В работе",[CaseStatus.RESOLVED]:"Решено",
};

export const casePriorityLabels:Record<CasePriority,string>={
  [CasePriority.UNSPECIFIED]:"—",[CasePriority.LOW]:"Низкий",[CasePriority.NORMAL]:"Обычный",
  [CasePriority.HIGH]:"Высокий",[CasePriority.URGENT]:"Срочный",
};

export function epochDayText(value:number|undefined):string {
  return value===undefined?"":new Date(value*86_400_000).toISOString().slice(0,10);
}

export function planStatusLabel(value:SuccessPlanStatus):string {
  switch(value){
    case SuccessPlanStatus.DRAFT:return "Черновик";
    case SuccessPlanStatus.ACTIVE:return "Активен";
    case SuccessPlanStatus.COMPLETED:return "Завершён";
    case SuccessPlanStatus.CANCELLED:return "Отменён";
    default:return "Не задан";
  }
}

export function renewalStageLabel(value:RenewalStage):string {
  switch(value){
    case RenewalStage.PLANNING:return "Планирование";
    case RenewalStage.REVIEW:return "Проверка";
    case RenewalStage.DECISION:return "Решение";
    case RenewalStage.RENEWED:return "Продлено";
    case RenewalStage.NOT_RENEWING:return "Не продлевается";
    default:return "Не задано";
  }
}

export function renewalRiskLabel(value:RenewalRisk):string {
  switch(value){
    case RenewalRisk.NONE:return "Нет известного риска";
    case RenewalRisk.LOW:return "Низкий";
    case RenewalRisk.MEDIUM:return "Средний";
    case RenewalRisk.HIGH:return "Высокий";
    case RenewalRisk.CRITICAL:return "Критический";
    default:return "Не оценён";
  }
}

