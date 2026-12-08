import {useCallback} from "react";
import {Button,PageHeader} from "@ultimate-crm/ui";
import {api,dateText} from "./api";
import {useQuery,QueryNotice} from "./hooks";

export function BuyerQuoteScreen({grantId,grantVersion}:{grantId:string;grantVersion:bigint}){
  const quote=useQuery(useCallback(signal=>api.quotes.getBuyerQuote({
    grantId,expectedGrantVersion:grantVersion
  },{signal,headers:{"x-crm-buyer-grant":grantId}}),[grantId,grantVersion]));
  const value=quote.data?.quote;
  const amount=(money:{minorUnits:bigint;currencyCode:string}|undefined)=>{
    if(!money||!value)return "—";
    const scale=10n**BigInt(value.currencyPrecision);
    const minor=money.minorUnits;
    const sign=minor<0n?"−":"";
    const absolute=minor<0n?-minor:minor;
    const fraction=value.currencyPrecision?"."+(absolute%scale).toString().padStart(value.currencyPrecision,"0"):"";
    return sign+(absolute/scale).toString()+fraction+" "+money.currencyCode;
  };
  return <main aria-label="Предложение покупателю">
    <PageHeader title="Коммерческое предложение"/>
    <QueryNotice query={quote}/>
    <Button variant="secondary" disabled={quote.busy} onClick={()=>void quote.reload().catch(()=>{})}>Обновить</Button>
    {value&&!quote.stale&&<section>
      <p>Редакция {value.quoteRevision.toString()} · действует до {dateText(value.expiresAt)}</p>
      {value.lines.map((line,index)=><article key={index}>
        <h3>{line.name}</h3>
        <p>{line.quantity} {line.unit} · {amount(line.unitAmount)} · скидка {amount(line.discountAmount)}</p>
        {line.options.map((option,i)=><p key={i}>{option}</p>)}
        {line.charges.map((charge,i)=><p key={i}>{charge.label}: {amount(charge.amount)}</p>)}
        <p>Итого по позиции: {amount(line.totalAmount)}</p>
      </article>)}
      <h2>Итого: {amount(value.totalAmount)}</h2>
      <p>{value.taxesIncluded?"Налоги включены":"Налоги не включены"} · скидка {amount(value.discountAmount)}</p>
    </section>}
  </main>;
}
