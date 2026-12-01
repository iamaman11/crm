import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {KnowledgeService,ArticleRevisionStatus as Status} from "../../../../packages/client/gen/crm/knowledge/v2/article_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError,collectFixturePages} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch; sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string; viewer:string; tenantB:string; jwt:(email:string)=>string; base:string;
};
export async function verifyKnowledge({dispatch,sql,admin,viewer,tenantB,jwt,base}:Fixture){
  const m=KnowledgeService.method;
  const suffix=randomUUID(),articleId="knowledge-"+suffix;
  const reviewerEmail="knowledge-reviewer-"+suffix+"@example.test";
  const pre=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"knowledge-"+label+"-"+suffix,
    ...(expectedVersion===undefined?{}:{expectedVersion})});
  await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,{email:reviewerEmail,role:2,precondition:pre("reviewer")});
  const reviewer=jwt(reviewerEmail);
  const content={title:"Knowledge "+suffix,summary:"Summary",body:"Plain <script>not executed</script>",category:"Help",tags:["product"],source:"Internal"};
  const ids=(locale:string,rev:number)=>({articleId,locale,revisionId:articleId+"-"+locale+"-"+rev});
  const en1=ids("en",1),ru1=ids("ru",1),en2=ids("en",2);
  const create={...en1,content,expectedPreviousRevision:0n,precondition:pre("en1")};
  const created=await fixtureRpc(dispatch,m.createArticleRevision,admin,create);
  assert.equal(created.body.revision?.revisionNumber,1n);
  assert.equal((await fixtureRpc(dispatch,m.createArticleRevision,admin,create)).body.receipt?.originalRequestId,created.body.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,m.createArticleRevision,admin,{...create,content:{...content,title:"Different"}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,m.createArticleRevision,viewer,{...create,precondition:pre("viewer")})).status,403);
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,en1)).status,404);
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,tenantB,en1)).status,404);
  const edit={...en1,content:{...content,summary:"Edited summary"},precondition:pre("edit",1n)};
  await fixtureRpc(dispatch,m.updateArticleDraft,admin,edit);
  assert.equal((await fixtureRpcError(dispatch,m.updateArticleDraft,admin,{...edit,precondition:pre("stale",1n)})).status,409);
  await fixtureRpc(dispatch,m.submitArticleReview,admin,{...en1,precondition:pre("submit",2n)});
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,en1)).status,404);
  assert.equal((await fixtureRpcError(dispatch,m.publishArticleRevision,admin,{...en1,precondition:pre("self",3n)})).status,403);
  assert.equal((await fixtureRpcError(dispatch,m.rejectArticleReview,reviewer,{...en1,reason:"",precondition:pre("empty",3n)})).status,400);
  await fixtureRpc(dispatch,m.rejectArticleReview,reviewer,{...en1,reason:"Clarify",precondition:pre("reject",3n)});
  await fixtureRpc(dispatch,m.submitArticleReview,admin,{...en1,precondition:pre("resubmit",4n)});
  const publish={...en1,precondition:pre("publish",5n)};
  const published=(await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,publish)).body.revision;
  assert.equal(published?.status,Status.PUBLISHED);
  assert.deepEqual((await fixtureRpc(dispatch,m.getArticleRevision,viewer,en1)).body.revision,published);
  assert.equal((await fixtureRpcError(dispatch,m.updateArticleDraft,admin,{...en1,content,precondition:pre("immutable",6n)})).status,400);
  const publishNext=async (r:ReturnType<typeof ids>,previous:bigint,label:string)=>{
    await fixtureRpc(dispatch,m.createArticleRevision,admin,{...r,content:{...content,title:content.title+" "+label},expectedPreviousRevision:previous,precondition:pre(label+"-create")});
    await fixtureRpc(dispatch,m.submitArticleReview,admin,{...r,precondition:pre(label+"-submit",1n)});
    return (await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,{...r,precondition:pre(label+"-publish",2n)})).body.revision;
  };
  const ru=await publishNext(ru1,0n,"ru1");
  const en=await publishNext(en2,1n,"en2");
  assert.equal(en?.revisionNumber,2n);assert.equal(ru?.revisionNumber,1n);
  const old=(await fixtureRpc(dispatch,m.getArticleRevision,admin,en1)).body.revision;
  assert.equal(old?.status,Status.RETIRED);assert.deepEqual(old?.content,published?.content);
  assert.deepEqual(old?.publishedAt,published?.publishedAt);
  assert.deepEqual((await fixtureRpc(dispatch,m.getArticleRevision,viewer,{articleId,locale:"ru"})).body.revision,ru);
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,en1)).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,publish)).body.revision,published);
  const found=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,m.searchArticles,viewer,{query:suffix,category:"Help",tag:"product",page:{pageSize:1,pageToken}});
    return {items:body.revisions,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.deepEqual(found.map(r=>r.revisionId).sort(),[en2.revisionId,ru1.revisionId].sort());
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,tenantB,{query:suffix})).body.revisions.length,0);
  assert.equal((await fixtureRpcError(dispatch,m.listArticleRevisions,viewer,{articleId,includeHistory:true})).status,403);
  const history=(await fixtureRpc(dispatch,m.listArticleRevisions,admin,{articleId,includeHistory:true})).body.revisions;
  assert.equal(history.length,3);
  // Abort the final audit insert: the entire publication (including retiring
  // the previous current revision) must roll back.
  const en3=ids("en",3);
  await fixtureRpc(dispatch,m.createArticleRevision,admin,{...en3,content,expectedPreviousRevision:2n,precondition:pre("en3-create")});
  await fixtureRpc(dispatch,m.submitArticleReview,admin,{...en3,precondition:pre("en3-submit",1n)});
  const before=await sql("SELECT revision_id,status,version,state FROM crm_knowledge_revisions WHERE article_id=? ORDER BY revision_id",articleId);
  const count=await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts WHERE tenant='tenant-a'");
  await sql("CREATE TRIGGER knowledge_test_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='knowledge.article.publish' BEGIN SELECT RAISE(ABORT,'TEST_ROLLBACK'); END");
  const en3Publish={...en3,precondition:pre("en3-publish",2n)};
  try {assert.equal((await fixtureRpcError(dispatch,m.publishArticleRevision,reviewer,en3Publish)).status,503);}
  finally {await sql("DROP TRIGGER knowledge_test_rollback");}
  assert.deepEqual(await sql("SELECT revision_id,status,version,state FROM crm_knowledge_revisions WHERE article_id=? ORDER BY revision_id",articleId),before);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts WHERE tenant='tenant-a'"),count);
  await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,en3Publish);
  assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,admin,{...en3,receiptIdempotencyKey:en3Publish.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,3n);
  const rows=await sql("SELECT status,COUNT(*) n FROM crm_knowledge_revisions WHERE article_id=? GROUP BY status",articleId);
  assert.ok(rows.some(r=>r.status==="published"&&Number(r.n)===2));
  assert.equal((await sql("PRAGMA foreign_key_check")).length,0);
  const retired=await fixtureRpc(dispatch,m.retireArticleRevision,reviewer,{...ru1,precondition:pre("retire-ru",3n)});
  assert.equal(retired.body.revision?.status,Status.RETIRED);
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,ru1)).status,404);
  const expired=ids("fr",1);
  const expiry=Math.floor(Date.now()/1000)+4;
  await fixtureRpc(dispatch,m.createArticleRevision,admin,{...expired,content:{...content,expiresAt:{seconds:BigInt(expiry),nanos:0}},expectedPreviousRevision:0n,precondition:pre("exp-create")});
  await fixtureRpc(dispatch,m.submitArticleReview,admin,{...expired,precondition:pre("exp-submit",1n)});
  await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,{...expired,precondition:pre("exp-publish",2n)});
  // Wait for the actual recorded expiry; no fabricated clock or direct edit.
  await new Promise<void>(resolve=>setTimeout(resolve,Math.max(0,expiry*1000-Date.now()+100)));
  assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,expired)).status,404);
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,viewer,{query:suffix,locale:"fr"})).body.revisions.length,0);
  assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,admin,expired)).body.revision?.status,Status.PUBLISHED);
  const audits=await sql("SELECT action,subject_id,actor,request_id FROM crm_audit WHERE subject_id LIKE ? ORDER BY rowid",articleId+"%");
  assert.ok(audits.some(a=>a.action==="knowledge.article.publish"&&a.actor===reviewerEmail&&a.subject_id===en3.revisionId));
  assert.ok(audits.some(a=>a.action==="knowledge.article.supersede"&&a.subject_id===en2.revisionId));
  const browser=await chromium.launch({headless:true});
  try {
    const a=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin}});
    const r=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":reviewer}});
    const v=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer}});
    const page=await a.newPage();await page.goto(base+"/#knowledge");
    const title="Browser Knowledge "+suffix;
    await page.getByRole("heading",{name:"База знаний",exact:true}).waitFor();
    await page.getByRole("button",{name:"Новая статья",exact:true}).click();
    await page.getByLabel("Название",{exact:true}).fill(title);
    await page.getByLabel("Текст статьи",{exact:true}).fill("<script>not executable</script>");
    await page.getByLabel("Категория статьи",{exact:true}).fill(suffix);
    await page.getByRole("button",{name:"Сохранить черновик",exact:true}).click();
    // The mutation refreshes the current query, then switches to working
    // revisions. Changing a filter before that refresh settles aborts it.
    await page.getByRole("heading",{name:/^Сохранено/}).waitFor();
    await page.getByLabel("Категория",{exact:true}).fill(suffix);
    const card=page.locator("section").filter({has:page.getByRole("heading",{name:title,exact:true})});
    await card.getByRole("button",{name:"Открыть статью"}).click();
    await page.getByRole("button",{name:"На ревью",exact:true}).click();
    await page.getByRole("heading",{name:/^Сохранено/}).waitFor();
    const review=await r.newPage();await review.goto(base+"/#knowledge");
    await review.getByRole("button",{name:"Рабочие версии",exact:true}).click();
    await review.getByLabel("Категория",{exact:true}).fill(suffix);
    const reviewCard=review.locator("section").filter({has:review.getByRole("heading",{name:title,exact:true})});
    await reviewCard.getByRole("button",{name:"Открыть статью"}).click();
    await review.getByRole("button",{name:"Одобрить и опубликовать",exact:true}).click();
    await review.getByRole("heading",{name:/^Сохранено/}).waitFor();
    await review.getByRole("button",{name:"Публикации",exact:true}).click();
    const view=await v.newPage();await view.goto(base+"/#knowledge");
    await view.getByLabel("Поиск статей",{exact:true}).fill(title);
    const visible=view.locator("section").filter({has:view.getByRole("heading",{name:title,exact:true})});
    await visible.getByRole("button",{name:"Открыть статью"}).click();
    await view.getByText("<script>not executable</script>",{exact:true}).waitFor();
    await view.reload();await view.getByLabel("Поиск статей",{exact:true}).fill(title);
    await view.getByRole("heading",{name:title,exact:true}).waitFor();
    assert.equal(await view.getByRole("button",{name:"Новая статья",exact:true}).count(),0);
  }finally{await browser.close();}
  await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{email:reviewerEmail,active:false,precondition:pre("deactivate",1n)});
  const denied=await fixtureRpcError(dispatch,m.retireArticleRevision,reviewer,{...en3,precondition:pre("inactive",3n)});
  assert.ok([401,403,404].includes(denied.status));
  assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,admin,en3)).body.revision?.status,Status.PUBLISHED);
}
