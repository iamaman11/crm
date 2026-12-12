import {test} from "vitest";
import {CasePriority,CaseStatus,SalesQuotaCadence,SalesScorecardAxis} from "@ultimate-crm/client/cloudflare";
import assert from "node:assert/strict";
import {currencyCatalog,minorUnits,decimalUnits,basisPoints,weightedMoneyText,moneyText,percentText} from "../web/src/money.ts";
import {dateText,calendarDateText,numberText,exactDecimalText} from "../web/src/localeText.ts";
import {inputDate,parseDate} from "../web/src/calendarInput.ts";
import {panelFailureCode} from "../rust-party/test/ui-diagnostics.mts";
import {serviceHref,emptyServiceFilters} from "../web/src/routes.ts";

const currencies=currencyCatalog([
  {currencyCode:"USD",minorUnitExponent:2},
  {currencyCode:"JPY",minorUnitExponent:0},
  {currencyCode:"KWD",minorUnitExponent:3},
  {currencyCode:"CLF",minorUnitExponent:4},
]);
test("money preserves int64 above JavaScript safe integer",()=>{
  const units=9007199254740993n;
  assert.equal(minorUnits("90071992547409.93","USD",currencies),units);
  assert.equal(decimalUnits(units,"USD",currencies),"90071992547409.93");
  assert.equal(minorUnits("92233720368547758.07","USD",currencies),9223372036854775807n);
  assert.throws(()=>minorUnits("92233720368547758.08","USD",currencies),/диапазон/);
});
test("currency exponent controls decimal input without rounding",()=>{
  assert.equal(minorUnits("123","JPY",currencies),123n);
  assert.equal(decimalUnits(123n,"JPY",currencies),"123");
  assert.equal(minorUnits("123.456","KWD",currencies),123456n);
  assert.equal(decimalUnits(123456n,"KWD",currencies),"123.456");
  assert.throws(()=>minorUnits("1.1","JPY",currencies),/знаков/);
  assert.throws(()=>minorUnits("1.001","USD",currencies),/знаков/);
  for(const text of ["1e3","NaN","Infinity","-1","1.2.3"])assert.throws(()=>minorUnits(text,"USD",currencies));
});
test("percent input preserves basis points and rejects overflow",()=>{
  assert.equal(basisPoints("37,45"),3745);
  assert.equal(basisPoints("100"),10000);
  assert.throws(()=>basisPoints("100.01"));
  assert.throws(()=>basisPoints("0.001"));
});

import {enumValue,boundedInt} from "../web/src/enumFields.ts";
import {parseRoute,accountsHref,accountHref,accountCreateHref,partyHref,scopeHref,accountFilterStatus,salesScorecardHref} from "../web/src/routes.ts";

test("HTML enum boundary accepts only declared generated-style values",()=>{
  assert.equal(enumValue("1",[1,2],"status"),1);
  assert.equal(enumValue("2",[1,2],"status"),2);
  for(const raw of ["","0","3","1.0","01","NaN","1e0"])
    assert.throws(()=>enumValue(raw,[1,2],"status"),/Недопустимое значение/);
});
test("bounded numeric input rejects malformed and overflow values",()=>{
  assert.equal(boundedInt("65535",1,65535,"stage"),65535);
  for(const raw of ["","0","65536","-1","1.1","NaN","Infinity","1e2"," 1","1 "])
    assert.throws(()=>boundedInt(raw,1,65535,"stage"),/Некорректное число/);
});
test("typed CRM routes preserve filters and deep links without a second router",()=>{
  const allowed=[1,2]; // Test fixture: production passes generated enum members.
  const route=hash=>parseRoute(hash,allowed);
  const hash=accountsHref({search:"A&B",status:2,cursor:"opaque+cursor"});
  assert.deepEqual(route(hash),{kind:"accounts",search:"A&B",status:2,cursor:"opaque+cursor"});
  assert.deepEqual(route(accountHref("id-123")),{kind:"account",accountId:"id-123"});
  assert.deepEqual(route("#accounts"),{kind:"accounts",search:"",status:null,cursor:""});
  for(const invalid of ["0","3","01","1.0","NaN","1e0","UNSPECIFIED"])
    assert.equal(route("#accounts?status="+invalid).kind,"not-found",invalid);
  assert.equal(accountFilterStatus("2",allowed),2);
  assert.equal(accountFilterStatus("",allowed),null);
  assert.throws(()=>accountFilterStatus("3",allowed),/Недопустимый статус/);
  assert.equal(route("#accounts/%ZZ").kind,"not-found");
  assert.equal(route("#accounts/%2F").kind,"not-found");
  assert.equal(route("#accounts/").kind,"not-found");
  assert.deepEqual(route(scopeHref("contacts","party?1")),{kind:"section",screen:"contacts",partyId:"party?1",accountId:""});
  assert.deepEqual(route(scopeHref("sales","account&2")),{kind:"section",screen:"sales",partyId:"",accountId:"account&2"});
  assert.equal(route("#tasks?accountId=a&accountId=b").kind,"not-found");
  assert.equal(route("#not-a-screen").kind,"not-found");
});

test("Party-to-Account intent is typed, URL-addressable and rejects invalid source parties",()=>{
  const allowed=[1,2];
  const id="87e4c6bf-5885-4591-83d9-0de3ac25a802";
  const source=partyHref(id);
  const creation=accountCreateHref(id);
  assert.equal(source,"#parties?partyId="+id);
  assert.deepEqual(parseRoute(source,allowed),
    {kind:"section",screen:"parties",partyId:id,accountId:""});
  assert.deepEqual(parseRoute(creation,allowed),{kind:"account-create",partyId:id});
  for(const invalid of ["#accounts/new","#accounts/new?partyId=",
    "#accounts/new?partyId=x%2Fy","#accounts/new?partyId=%25ZZ",
    "#accounts/new?partyId=x&partyId=y","#accounts/new?partyId="+("x".repeat(129))])
    assert.equal(parseRoute(invalid,allowed).kind,"not-found",invalid);
});


test("UI panel diagnostics distinguish native desync, guard rejection and timeout",()=>{
  const panel=(desired,nativeOpen)=>({desired,nativeOpen});
  assert.equal(panelFailureCode({panels:[],expected:"closed"}),"CRM_UI_PANEL_NOT_FOUND");
  assert.equal(panelFailureCode({panels:[panel("open",false)],expected:"open"}),"CRM_UI_PANEL_NATIVE_DESYNC");
  assert.equal(panelFailureCode({panels:[panel("open",true)],expected:"closed"}),"CRM_UI_PANEL_TRANSITION_REJECTED");
  assert.equal(panelFailureCode({panels:[panel("closed",false)],expected:"closed"}),"CRM_UI_PANEL_TIMEOUT");
  assert.equal(panelFailureCode({panels:[panel("closed",true)],expected:"closed"}),"CRM_UI_PANEL_NATIVE_DESYNC");
});

test("calendar input preserves date-only wire values and delegates civil validity",()=>{
  assert.equal(parseDate(""),undefined);
  assert.equal(inputDate(undefined),"");
  for(const raw of ["0001-01-01","2024-02-29","9999-12-31"])
    assert.equal(inputDate(parseDate(raw)),raw);
  // Negative domain fixtures must reach the Rust validator, not another calendar.
  for(const raw of ["0000-01-01","2100-02-29","2024-04-31","2024-13-00"])
    assert.equal(inputDate(parseDate(raw)),raw);
  for(const raw of ["2024-2-09","2024-02-9","2024-02-29T00:00:00Z","2024/02/29"," 2024-02-29","10000-01-01"])
    assert.throws(()=>parseDate(raw),/Неверная дата/);
});

test("currency precision is an explicit server projection, never an Intl fallback",()=>{
  assert.equal(minorUnits("1.2345","CLF",currencies),12345n);
  assert.equal(decimalUnits(12345n,"CLF",currencies),"1.2345");
  assert.equal(weightedMoneyText("90071992547409930000","USD",currencies,"en-US"),"90071992547409.930000 USD");
  assert.throws(()=>minorUnits("1.00","ZZZ",currencies),/Неизвестная точность/);
  assert.throws(()=>decimalUnits(1n,"EUR",currencies),/Неизвестная точность/);
  assert.throws(()=>currencyCatalog([]),/не получен/);
  assert.throws(()=>currencyCatalog([{currencyCode:"JPY"}]),/Некорректный/);
  assert.throws(()=>currencyCatalog([{currencyCode:"JPY",minorUnitExponent:0},{currencyCode:"JPY",minorUnitExponent:2}]),/Некорректный/);
});

test("scorecard URL round-trips real generated enum values and rejects ambiguous filters",()=>{
  const filters={axis:SalesScorecardAxis.TEAM,currencyCode:"EUR",pipelineId:"pipeline.enterprise",
    firstDate:{year:2026,month:11,day:1},timeZone:"Europe/Warsaw",cadence:SalesQuotaCadence.MONTHLY,periodCount:2};
  const hash=salesScorecardHref(filters);
  const route=value=>parseRoute(value,[1,2]);
  assert.deepEqual(route(hash),{kind:"section",screen:"team",partyId:"",accountId:"",scorecard:filters});
  for(const suffix of ["&scoreAxis=2","&reportId=other","&unknown=1"])
    assert.equal(route(hash+suffix).kind,"not-found");
  for(const [key,value] of [["scoreAxis","0"],["scoreAxis","99"],["cadence","0"],["count","25"],["currency","eur"],["first","2026-11-1"]]){
    const params=new URLSearchParams(hash.split("?")[1]);params.set(key,value);
    assert.equal(route("#team?"+params.toString()).kind,"not-found",key);
  }
});
test("Service Cases routes preserve focused case and Party/Account scope",()=>{
  const route=hash=>parseRoute(hash,[1,2]);
  const caseId="case-123",partyId="party-123",accountId="account-123";
  assert.equal(serviceHref(),"#service");
  assert.deepEqual(route(serviceHref()),{kind:"section",screen:"service",partyId:"",accountId:"",serviceFilters:emptyServiceFilters});
  assert.equal(serviceHref({caseId}),"#service?caseId="+caseId);
  assert.deepEqual(route(serviceHref({caseId})),
    {kind:"section",screen:"service",partyId:"",accountId:"",caseId,serviceFilters:emptyServiceFilters});
  assert.equal(serviceHref({partyId,accountId}),"#service?partyId="+partyId+"&accountId="+accountId);
  assert.deepEqual(route(serviceHref({partyId,accountId})),
    {kind:"section",screen:"service",partyId,accountId,serviceFilters:emptyServiceFilters});
  const filters={queueId:"queue-1",status:String(CaseStatus.OPEN),priority:String(CasePriority.HIGH),
    teamId:"team-1",assigneeIdentity:"user+support@example.test",cursor:"case-page-25"};
  const selected={caseId,partyId,accountId,...filters};
  const hash=serviceHref(selected);
  assert.deepEqual(route(hash),{kind:"section",screen:"service",caseId,partyId,accountId,serviceFilters:filters});
  assert.equal(serviceHref({...selected,caseId:""}),serviceHref({partyId,accountId,...filters}));
  for(const invalid of [
    "#service?caseId=", "#service?caseId=a&caseId=b", "#service?partyId=a&partyId=b",
    "#service?accountId=a&accountId=b", "#service?caseId=a%2Fb", "#service?unknown=1",
    "#parties?caseId=case-123",hash+"&cursor=other",hash+"&queueId=other",hash+"&teamId=other",
    "#service?status=0","#service?status=01","#service?priority=99","#service?priority=1.0",
    "#service?cursor=","#service?cursor=bad%2Fid","#service?teamId=bad%00id",
    "#service?queueId="+("a".repeat(129)),"#service?assigneeIdentity="+("a".repeat(255)),
    "#service?assigneeIdentity=%20user%40example.test",
  ]) assert.equal(route(invalid).kind,"not-found",invalid);
});


test("locale display never rounds or changes the original money, date or percent",()=>{
  const units=9007199254740993n,value={minorUnits:units,currencyCode:"USD"};
  const instant={seconds:1779193800n,nanos:123456789};
  assert.equal(moneyText(value,currencies,"en-US"),"90071992547409.93 USD");
  assert.equal(moneyText(value,currencies,"pl-PL"),"90071992547409,93 USD");
  assert.equal(moneyText({minorUnits:-1n,currencyCode:"USD"},currencies,"pl-PL"),"-0,01 USD");
  assert.equal(moneyText({minorUnits:123n,currencyCode:"JPY"},currencies,"pl-PL"),"123 JPY");
  assert.equal(weightedMoneyText("90071992547409930000","USD",currencies,"pl-PL"),"90071992547409,930000 USD");
  assert.equal(percentText(3745,"pl-PL"),"37,45");
  assert.equal(percentText(-5,"pl-PL"),"-0,05");
  assert.notEqual(numberText(1234567n,"en-US"),numberText(1234567n,"pl-PL"));
  assert.equal(exactDecimalText("123.45","ar-EG"),"١٢٣٫٤٥");
  assert.equal(exactDecimalText("0."+"0".repeat(254)+"1","pl-PL"),"0,"+"0".repeat(254)+"1");
  assert.notEqual(dateText(instant,"en-US","UTC"),dateText(instant,"pl-PL","UTC"));
  assert.equal(dateText(undefined,"pl-PL"),"—");
  const civil={year:2030,month:5,day:21};
  assert.equal(calendarDateText(civil,"en-US"),"5/21/2030");
  assert.equal(calendarDateText(civil,"pl-PL"),"21.05.2030");
  assert.equal(inputDate(civil),"2030-05-21");
  assert.equal(decimalUnits(units,"USD",currencies),"90071992547409.93");
  assert.equal(minorUnits(decimalUnits(units,"USD",currencies),"USD",currencies),units);
  assert.deepEqual(value,{minorUnits:units,currencyCode:"USD"});
  assert.deepEqual(instant,{seconds:1779193800n,nanos:123456789});
});
