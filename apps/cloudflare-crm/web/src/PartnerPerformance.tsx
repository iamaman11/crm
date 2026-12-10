import {useCallback,useState} from "react";
import {Button,Card,FormGrid,ScrollTable,TextField} from "@ultimate-crm/ui";
import {PartnerContribution,PartnerDecision} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {QueryNotice,useQuery} from "./hooks";
import {AccountPicker} from "./Pickers";
import {accountHref,dealHref} from "./routes";

const stamp=(ms:number)=>new Date(ms).toISOString().slice(0,23);
const ms=(value:string)=>Date.parse(value+"Z");
const nanos=(value:string)=>BigInt(ms(value))*1000000n;
type Scope={partnerAccountId:string;start:string;end:string};
export function PartnerPerformance(){
  const [draft,setDraft]=useState<Scope>(()=>({partnerAccountId:"",start:stamp(Date.now()-30*86400000),end:stamp(Date.now())}));
  const [scope,setScope]=useState<Scope>();
  const [cursor,setCursor]=useState("");
  const valid=!!draft.partnerAccountId&&Number.isFinite(ms(draft.start))&&Number.isFinite(ms(draft.end))&&ms(draft.start)<ms(draft.end)&&ms(draft.end)<=Date.now()&&ms(draft.end)-ms(draft.start)<=366*86400000;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope)return undefined;
    return api.deals.getPartnerPerformance({partnerAccountId:scope.partnerAccountId,startUnixNanos:nanos(scope.start),endExclusiveUnixNanos:nanos(scope.end),page:{pageSize:25,pageToken:cursor}},{signal});
  },[scope,cursor]));
  const result=!query.stale&&!query.busy&&!query.error?query.data:undefined;
  return <section aria-label="Эффективность партнёров"><Card title="Эффективность партнёров">
    <p>Регистрации и решения учитываются отдельно по времени события; источник и влияние не смешиваются. Это показатели участия, а не подтверждённая выручка.</p>
    <form onSubmit={event=>{event.preventDefault();if(valid){setCursor("");setScope({...draft});}}}>
      <AccountPicker label="Партнёр для аналитики" value={draft.partnerAccountId} onSelect={partnerAccountId=>setDraft(old=>({...old,partnerAccountId}))}/>
      <FormGrid><TextField label="Партнёр: начало UTC" type="datetime-local" step="0.001" value={draft.start} onChange={event=>setDraft(old=>({...old,start:event.target.value}))}/>
      <TextField label="Партнёр: конец UTC (не включительно)" type="datetime-local" step="0.001" value={draft.end} onChange={event=>setDraft(old=>({...old,end:event.target.value}))}/></FormGrid>
      <Button type="submit" disabled={!valid||query.busy}>Рассчитать эффективность партнёра</Button>
    </form>
    <QueryNotice query={query}/>
    {scope&&result&&<>
      <p><a href={accountHref(result.partnerAccountId)}>Карточка партнёра</a> · {scope.start} — {scope.end} UTC · формула v{result.formulaVersion} · источников {result.sourceCount.toString()} (лимит {result.sourceLimit})</p>
      <ScrollTable label="Показатели участия партнёра"><table><thead><tr><th scope="col">Участие</th><th scope="col">Регистраций</th><th scope="col">Принято</th><th scope="col">Отклонено</th><th scope="col">Из зарегистрированных ожидают решения на конец</th></tr></thead><tbody>
      {[{label:"Источник",value:result.sourced},{label:"Влияние",value:result.influenced}].map(({label,value})=><tr key={label}><th scope="row">{label}</th><td>{value?.registered.toString()??"—"}</td><td>{value?.accepted.toString()??"—"}</td><td>{value?.rejected.toString()??"—"}</td><td>{value?.registeredPendingAtEnd.toString()??"—"}</td></tr>)}
      </tbody></table></ScrollTable>
      <ScrollTable label="Источники показателей партнёра"><table><thead><tr><th scope="col">Сделка</th><th scope="col">Регистрация / версия</th><th scope="col">Участие</th><th scope="col">Зарегистрировано</th><th scope="col">Решение на конец</th><th scope="col">Дата решения</th></tr></thead><tbody>
        {result.registrations.map(row=><tr key={row.registrationId}><th scope="row"><a href={dealHref(row.dealId)}>Открыть сделку {row.dealId}</a></th><td>{row.registrationId} / {row.version.toString()}</td><td>{row.contribution===PartnerContribution.SOURCE?"Источник":"Влияние"}</td><td>{dateText(row.registeredAt)}</td><td>{row.decision===PartnerDecision.ACCEPT?"Принято":row.decision===PartnerDecision.REJECT?"Отклонено":"Ожидает"}</td><td>{dateText(row.decidedAt)}</td></tr>)}
      </tbody></table>{result.registrations.length===0&&<p>Нет событий в периоде.</p>}</ScrollTable>
      {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница источников партнёра</Button>}
      {result.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(result.pageInfo?.nextPageToken??"")}>Следующая страница источников партнёра</Button>}
    </>}
  </Card></section>;
}
