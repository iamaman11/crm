import {expect,it} from "vitest";
import {automationHref,automationRunHref,customerSuccessHref,scheduledTasksHref,workdayHref,parseRoute} from "../web/src/routes.ts";

it("deep-links the original Interaction to the existing typed automation projection",()=>{
  const id="interaction-typed-123";
  expect(automationHref(id)).toBe("#automation?interactionId="+id);
  expect(parseRoute(automationHref(id),[])).toMatchObject({
    kind:"section",screen:"automation",interactionId:id,accountId:""
  });
  expect(parseRoute("#automation",[])).toMatchObject({
    kind:"section",screen:"automation",accountId:""
  });
});

it("rejects ambiguous, unbounded and invented automation URL parameters",()=>{
  const rejected=[
    "#automation?interactionId=first&interactionId=second",
    "#automation?unknown=anything",
    "#automation?interactionId="+encodeURIComponent("../another"),
    "#automation?interactionId="+encodeURIComponent("slash\\path"),
    "#automation?interactionId="+encodeURIComponent("percent%name"),
    "#automation?interactionId="+("a".repeat(181)),
  ];
  for(const hash of rejected){
    expect(parseRoute(hash,[])).toMatchObject({kind:"not-found"});
  }
});

it("preselects the original schedule account without accepting a mixed event context",()=>{
  const id="account-project-123";
  expect(scheduledTasksHref(id)).toBe("#automation?accountId="+id);
  expect(parseRoute(scheduledTasksHref(id),[])).toMatchObject({kind:"section",screen:"automation",accountId:id});
  for(const hash of ["#automation?accountId=", "#automation?accountId=a&accountId=b",
    "#automation?accountId=a&interactionId=b", "#automation?accountId="+encodeURIComponent("../outside")]){
    expect(parseRoute(hash,[])).toMatchObject({kind:"not-found"});
  }
});

it("preserves exact supervisor source selections and rejects mixed or malformed scopes",()=>{
  const run={ruleId:"rule-123",sourceType:5,sourceId:"case:change:2",ruleVersion:7n};
  expect(parseRoute(automationRunHref(run),[])).toMatchObject({kind:"section",screen:"automation",automationSelection:run});
  expect(parseRoute(customerSuccessHref("account-1","renewal-2"),[])).toMatchObject({kind:"section",screen:"customer-success",accountId:"account-1",renewalId:"renewal-2"});
  expect(parseRoute(workdayHref("",false,"team-1",true),[])).toMatchObject({kind:"workday",teamId:"team-1",exceptions:true});
  for(const hash of [
    automationRunHref(run)+"&interactionId=other",automationRunHref(run)+"&sourceType=5",
    automationRunHref({...run,sourceType:0}),automationRunHref({...run,ruleVersion:0n}),
    automationRunHref({...run,ruleVersion:9223372036854775808n}),
    "#customer-success?renewalId=renewal-2","#customer-success?accountId=a&renewalId=b&renewalId=c",
    "#workday?view=exceptions&scope=mine","#workday?view=exceptions&view=exceptions"
  ]) expect(parseRoute(hash,[])).toMatchObject({kind:"not-found"});
});
