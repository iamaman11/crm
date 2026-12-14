import {expect,it} from "vitest";
import {automationHref,automationRunHref,automationRuleHref,quoteReviewHref,customerSuccessHref,scheduledTasksHref,workdayHref,parseRoute} from "../web/src/routes.ts";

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

it("round-trips an exact Quote review selection without granting authority or mixing contexts",()=>{
  const selection={accountId:"account-1",dealId:"deal-1",quoteId:"quote-1",quoteRevision:2n,quoteVersion:5n};
  const route=quoteReviewHref(selection);
  expect(parseRoute(route,[])).toMatchObject({kind:"section",screen:"automation",accountId:selection.accountId,quoteReviewSelection:selection});
  expect(parseRoute(automationRuleHref("rule-1"),[])).toMatchObject({kind:"section",screen:"automation",automationRuleId:"rule-1"});
  for(const hash of [
    route+"&ruleId=other",route+"&quoteId=second",route+"&sourceId=other",route+"&interactionId=other",
    route.replace("quoteVersion=5","quoteVersion=1"),
    route.replace("quoteRevision=2","quoteRevision=0"),
    route.replace("quoteVersion=5","quoteVersion=9223372036854775807"),
    route.replace("quoteId=quote-1","quoteId=%00"),
    route.replace("dealId=deal-1","dealId=.."),
    route.replace("&accountId=account-1","").replace("?accountId=account-1&","?")
  ])expect(parseRoute(hash,[])).toMatchObject({kind:"not-found"});
});
