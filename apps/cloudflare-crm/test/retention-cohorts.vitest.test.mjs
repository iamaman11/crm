import {test} from "vitest";
import assert from "node:assert/strict";
import {retentionCohorts} from "../web/src/retentionCohorts.ts";
const stamp=d=>({seconds:BigInt(Date.parse(d+"T00:00:00Z")/1000),nanos:0});
const period=(id,end,outcome)=>({subscriptionId:id,periodStart:stamp("2026-01-01"),periodEnd:stamp(end),outcome});
const periods=[period("a","2026-02-01","renewed"),period("b","2026-02-28","terminated"),period("c","2026-02-28","ended_unconfirmed"),period("d","2026-03-01","not_due"),period("e","2026-03-02","unactivated")];
test("groups complete immutable subscription period evidence without inventing unknown outcomes",()=>{
  const evidence={complete:true,periods};
  assert.deepEqual(retentionCohorts(evidence),[
    {month:"2026-02",renewed:1,terminated:1,unconfirmed:1,notDue:0,unactivated:0,unknown:0,rate:50},
    {month:"2026-03",renewed:0,terminated:0,unconfirmed:0,notDue:1,unactivated:1,unknown:0,rate:undefined}
  ]);
  assert.equal(retentionCohorts(evidence,"2026-02-28","2026-02-28")[0].rate,0);
  assert.equal(retentionCohorts({...evidence,complete:false}),undefined);
  assert.equal(retentionCohorts({...evidence,periods:[...periods,periods[0]]}),undefined);
  assert.equal(retentionCohorts({...evidence,periods:[period("f","2026-02-02","future_status"),...periods]})[0].rate,undefined);
});
