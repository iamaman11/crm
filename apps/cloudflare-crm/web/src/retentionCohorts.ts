import type {HealthRetentionEvidence} from "@ultimate-crm/client/cloudflare";
type Period=HealthRetentionEvidence["periods"][number];
type Stamp=Period["periodEnd"];
export type RetentionCohort={month:string;renewed:number;terminated:number;unconfirmed:number;notDue:number;unactivated:number;unknown:number;rate:number|undefined};
const stampKey=(v:Stamp)=>v?String(v.seconds)+":"+String(v.nanos):"";
export function retentionDay(v:Stamp):string|undefined{
  if(!v)return undefined;
  const date=new Date(Number(v.seconds)*1000);
  return Number.isFinite(date.valueOf())?date.toISOString().slice(0,10):undefined;
}
export function retentionCohorts(evidence:HealthRetentionEvidence,from="",to=""):RetentionCohort[]|undefined{
  // Only an immutable complete owner evidence vector; never use a list page.
  if(!evidence.complete||(from&&to&&from>to))return undefined;
  const seen=new Set<string>(),groups=new Map<string,RetentionCohort>();
  for(const period of evidence.periods){
    const end=retentionDay(period.periodEnd),start=stampKey(period.periodStart);
    const id=JSON.stringify([period.subscriptionId,start,stampKey(period.periodEnd)]);
    if(!end||!start||!period.subscriptionId||seen.has(id))return undefined;
    seen.add(id);
    if((from&&end<from)||(to&&end>to))continue;
    const month=end.slice(0,7);
    const row=groups.get(month)??{month,renewed:0,terminated:0,unconfirmed:0,notDue:0,unactivated:0,unknown:0,rate:undefined};
    switch(period.outcome){
      case "renewed":row.renewed++;break;
      case "terminated":row.terminated++;break;
      case "ended_unconfirmed":row.unconfirmed++;break;
      case "not_due":row.notDue++;break;
      case "unactivated":row.unactivated++;break;
      default:row.unknown++;
    }
    groups.set(month,row);
  }
  return [...groups.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(row=>({...row,rate:!row.unknown&&row.renewed+row.terminated>0?Math.floor(row.renewed*100/(row.renewed+row.terminated)):undefined}));
}
