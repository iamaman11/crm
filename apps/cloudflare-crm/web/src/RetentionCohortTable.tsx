import {ScrollTable} from "@ultimate-crm/ui";
import type {HealthRetentionEvidence} from "@ultimate-crm/client/cloudflare";
import {retentionCohorts} from "./retentionCohorts";
export function RetentionCohortTable({evidence,from="",to=""}:{evidence:HealthRetentionEvidence;from?:string;to?:string}){
  const rows=retentionCohorts(evidence,from,to);
  return <section aria-label="Когорты окончания подписок">
    <h5>Когорты окончания подписок (UTC)</h5>
    <p>Формула источника: {evidence.formulaVersion}. Месяц окончания периода, не месяц приобретения клиента. Доля = продлено / (продлено + прекращено), только известные исходы; не доля всех клиентов, не оплата.</p>
    {!rows?<p role="status">Полный когортный результат недоступен: неполные или противоречивые источники.</p>:rows.length===0?<p>Нет наблюдаемых периодов.</p>:
    <ScrollTable label="Когорты окончания подписок — таблица"><table><thead><tr><th>Месяц</th><th>Продлено</th><th>Прекращено</th><th>Исход неизвестен</th><th>Не наступил срок</th><th>Не активировались</th><th>Не классифицировано</th><th>Доля известных исходов</th></tr></thead><tbody>
    {rows.map(r=><tr key={r.month}><th scope="row">{r.month}</th><td>{r.renewed}</td><td>{r.terminated}</td><td>{r.unconfirmed}</td><td>{r.notDue}</td><td>{r.unactivated}</td><td>{r.unknown}</td><td>{r.rate===undefined?"Не определена":r.rate+"%"}</td></tr>)}
    </tbody></table></ScrollTable>}
  </section>;
}
