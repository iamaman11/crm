import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import {KnowledgeService,ArticleRevisionStatus as Status} from "../../../../packages/client/gen/crm/knowledge/v2/article_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError,collectFixturePages,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch; sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string; viewer:string; tenantB:string; jwt:(email:string)=>string; base:string; sourceSha:string;
};
export async function verifyKnowledge({dispatch,sql,admin,viewer,tenantB,jwt,base,sourceSha}:Fixture){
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
  assert.deepEqual((await fixtureRpc(dispatch,m.searchArticles,admin,{query:suffix,category:"Help",tag:"product",page:{pageSize:100}})).body.revisions.map(r=>r.revisionId),found.map(r=>r.revisionId));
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
  // Many same-title publications prove bounded stable owner keyset pages,
  // ASCII case folding and literal Unicode (no invented NFC conversion).
  const discoveryTitle="Поиск Café "+suffix;
  const expectedIds:string[]=[];
  for(let i=0;i<16;i++){
    const id=articleId+"-discovery-"+String(i).padStart(2,"0");
    const ref={articleId:id,revisionId:id+"-rev",locale:"ru"};
    expectedIds.push(ref.revisionId);
    await fixtureRpc(dispatch,m.createArticleRevision,admin,{...ref,content:{...content,title:discoveryTitle},expectedPreviousRevision:0n,precondition:pre("discover-create-"+i)});
    await fixtureRpc(dispatch,m.submitArticleReview,admin,{...ref,precondition:pre("discover-submit-"+i,1n)});
    await fixtureRpc(dispatch,m.publishArticleRevision,reviewer,{...ref,precondition:pre("discover-publish-"+i,2n)});
  }
  const auditBefore=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'");
  const receiptsBefore=await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts WHERE tenant='tenant-a'");
  const first=(await fixtureRpc(dispatch,m.searchArticles,viewer,{query:discoveryTitle,page:{pageSize:15}})).body;
  assert.equal(first.revisions.length,15);assert.ok(first.pageInfo?.nextPageToken);
  const all=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,m.searchArticles,viewer,{query:discoveryTitle,page:{pageSize:15,pageToken}});
    return {items:body.revisions,nextPageToken:body.pageInfo?.nextPageToken};
  },15);
  assert.deepEqual(all.map(r=>r.revisionId),expectedIds);
  assert.deepEqual((await fixtureRpc(dispatch,m.searchArticles,admin,{query:discoveryTitle,page:{pageSize:15}})).body,first);
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,tenantB,{query:discoveryTitle})).body.revisions.length,0);
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,viewer,{query:discoveryTitle.replace("Café","café"),page:{pageSize:25}})).body.revisions.length,16);
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,viewer,{query:discoveryTitle.normalize("NFD")})).body.revisions.length,0);
  assert.equal((await fixtureRpc(dispatch,m.searchArticles,viewer,{query:"я".repeat(200)})).body.revisions.length,0);
  for(const char of ["x","я","😀"]){
    assert.equal((await fixtureRpc(dispatch,m.searchArticles,viewer,{query:char.repeat(200)})).body.revisions.length,0);
    assert.equal((await fixtureRpcError(dispatch,m.searchArticles,viewer,{query:char.repeat(201)})).status,400);
  }
  for(const query of ["bad\nquery","bad\u0085query"]){
    assert.equal((await fixtureRpcError(dispatch,m.searchArticles,viewer,{query})).status,400);
  }
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"),auditBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts WHERE tenant='tenant-a'"),receiptsBefore);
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
    // A failed refresh of the same filter must not expose stale publications
    // or masquerade as an empty result. Retry reads the original owner again.
    const catalogRpc="**"+fixtureRpcPath(m.searchArticles);
    const catalogAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'");
    await view.route(catalogRpc,route=>route.abort());
    await view.getByRole("button",{name:"Обновить статьи",exact:true}).click();
    const catalogRetry=view.getByRole("button",{name:"Повторить чтение",exact:true});
    await catalogRetry.waitFor();
    assert.equal(await view.getByRole("heading",{name:title,exact:true}).count(),0);
    assert.equal(await view.getByText("Статьи не найдены.",{exact:true}).count(),0);
    await view.unroute(catalogRpc);await catalogRetry.click();
    await view.getByRole("heading",{name:title,exact:true}).waitFor();
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"),catalogAudit);
    // A cached publication list must not open a now superseded revision,
    // including under an administrator using the publication-only catalog.
    const staleViewer=await v.newPage(),staleAdmin=await a.newPage();
    const previous=await fixtureRpc(dispatch,m.getArticleRevision,admin,en3);
    assert.ok(previous.body.revision);
    for(const stale of [staleViewer,staleAdmin]){
      await stale.goto(base+"/#knowledge");
      await stale.getByLabel("Поиск статей",{exact:true}).fill(content.title);
      await stale.locator("section").filter({has:stale.getByRole("heading",{name:content.title,exact:true})}).getByRole("button",{name:"Открыть статью",exact:true}).waitFor();
    }
    // A real selected publication is remembered by the browser, then loses
    // current-publication visibility when a different signed reviewer publishes
    // the successor. No storage injection or simulated access failure.
    const navigation=await v.newPage(),pinPage=await a.newPage();
    const previousHref="#knowledge?"+new URLSearchParams(en3).toString();
    const previousTitle=content.title;
    const navAudit=()=>sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'");
    const beforeNav=await navAudit();
    for(const nav of [navigation,pinPage]){
      await nav.goto(base+"/#search?"+new URLSearchParams({query:previousTitle,source:"knowledge"}));
      await nav.getByRole("button",{name:"Быстрый переход",exact:true}).click();
      const palette=nav.getByRole("dialog",{name:"Быстрый переход",exact:true});
      const input=palette.getByLabel("Запрос быстрого поиска",{exact:true});
      await input.fill(previousTitle);await input.press("Enter");
      const found=palette.getByRole("region",{name:"Результаты быстрого поиска",exact:true});
      const previousLink=found.getByRole("link",{name:previousTitle,exact:true});
      await expect(previousLink).toHaveAttribute("href",previousHref);
      if(nav===pinPage){
        await found.getByRole("button",{name:"В избранное: "+previousTitle,exact:true}).click();
        await expect(found.getByRole("button",{name:"Убрать из избранного: "+previousTitle,exact:true})).toBeVisible();
      }
      await previousLink.click();
      const originalPanel=nav.getByRole("dialog",{name:previousTitle,exact:true});
      await expect(originalPanel.getByText(content.body,{exact:true})).toBeVisible();
      // The native article dialog makes the shell inert until explicitly closed.
      await originalPanel.getByRole("button",{name:"Закрыть панель",exact:true}).click();
      await expect(originalPanel).toHaveCount(0);
      await nav.getByRole("button",{name:"Быстрый переход",exact:true}).click();
      const popular=palette.getByRole("region",{name:"Популярные в вашем поиске",exact:true});
      const savedRegion=palette.getByRole("region",{name:nav===navigation?"Недавние записи":"Избранное",exact:true});
      await expect(popular.getByRole("link",{name:previousTitle,exact:true})).toHaveAttribute("href",previousHref);
      await expect(savedRegion.getByRole("link",{name:previousTitle,exact:true})).toHaveAttribute("href",previousHref);
    }
    assert.deepEqual(await navAudit(),beforeNav);
    const en4=ids("en",4);
    const successor=await publishNext(en4,3n,"en4");
    assert.equal(successor?.status,Status.PUBLISHED);
    assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,viewer,en3)).status,404);
    assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,admin,en3)).body.revision?.status,Status.RETIRED);
    const afterPublish=await navAudit();
    const nextTitle=content.title+" en4";
    const nextHref="#knowledge?"+new URLSearchParams(en4).toString();
    for(const nav of [navigation,pinPage]){
      const palette=nav.getByRole("dialog",{name:"Быстрый переход",exact:true});
      await palette.getByRole("button",{name:"Обновить сохранённые ссылки",exact:true}).click();
      await expect(palette.getByText(/^Некоторые сохранённые ссылки не подтверждены/)).toBeVisible();
      await expect(palette.getByRole("link",{name:previousTitle,exact:true})).toHaveCount(0);
      await expect(palette.getByRole("link",{name:nextTitle,exact:true})).toHaveCount(0);
      await nav.keyboard.press("Escape");await expect(palette).toHaveCount(0);
      await nav.reload();
      // Wait for the authoritative route read to reject the old coordinate,
      // not merely for the shell to mount before it knows the current revision.
      await expect(nav.getByText("Найденная публикация изменилась. Повторите поиск.",{exact:true})).toBeVisible();
      await expect(nav.getByRole("dialog",{name:previousTitle,exact:true})).toHaveCount(0);
      await nav.getByRole("button",{name:"Быстрый переход",exact:true}).click();
      await expect(palette.getByText(/^Некоторые сохранённые ссылки не подтверждены/)).toBeVisible();
      await expect(palette.getByRole("link",{name:previousTitle,exact:true})).toHaveCount(0);
      const input=palette.getByLabel("Запрос быстрого поиска",{exact:true});
      await input.fill(nextTitle);await input.press("Enter");
      const found=palette.getByRole("region",{name:"Результаты быстрого поиска",exact:true});
      const nextLink=found.getByRole("link",{name:nextTitle,exact:true});
      await expect(nextLink).toHaveAttribute("href",nextHref);
      if(nav===pinPage){
        const pin=found.getByRole("button",{name:"В избранное: "+nextTitle,exact:true});
        await expect(pin).toHaveAttribute("aria-pressed","false");
        await pin.click();
        await expect(found.getByRole("button",{name:"Убрать из избранного: "+nextTitle,exact:true})).toHaveAttribute("aria-pressed","true");
      }
      await nextLink.click();
      const successorPanel=nav.getByRole("dialog",{name:nextTitle,exact:true});
      await expect(successorPanel.getByText(content.body,{exact:true})).toBeVisible();
      await successorPanel.getByRole("button",{name:"Закрыть панель",exact:true}).click();
      await expect(successorPanel).toHaveCount(0);
      await nav.getByRole("button",{name:"Быстрый переход",exact:true}).click();
      const savedRegion=palette.getByRole("region",{name:nav===navigation?"Недавние записи":"Избранное",exact:true});
      await expect(savedRegion.getByRole("link",{name:nextTitle,exact:true})).toHaveAttribute("href",nextHref);
      await expect(palette.getByRole("region",{name:"Популярные в вашем поиске",exact:true}).getByRole("link",{name:nextTitle,exact:true})).toHaveAttribute("href",nextHref);
      await expect(palette.getByRole("link",{name:previousTitle,exact:true})).toHaveCount(0);
      await nav.close();
    }
    assert.deepEqual(await navAudit(),afterPublish);
    console.log(JSON.stringify({event:"crm.browser-w10c-navigation-publication-revocation",result:"PASS",source_sha:sourceSha,real_publication_selection:true,recent_and_popular:true,committed_supersession:true,live_refresh:true,reload:true,no_silent_substitution:true,exact_revision_pin:true,no_read_audit:true}));
    for(const stale of [staleViewer,staleAdmin]){
      await stale.locator("section").filter({has:stale.getByRole("heading",{name:content.title,exact:true})}).getByRole("button",{name:"Открыть статью",exact:true}).click();
      await stale.getByRole("heading",{name:content.title+" en4",exact:true}).waitFor();
      assert.equal(await stale.getByText(content.body,{exact:true}).count(),0);
      await stale.locator("section").filter({has:stale.getByRole("heading",{name:content.title+" en4",exact:true})}).getByRole("button",{name:"Открыть статью",exact:true}).click();
      await stale.getByText(content.body,{exact:true}).waitFor();
      await stale.close();
    }
    const mobile=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:390,height:844},isMobile:true});
    try{
      const discovery=await mobile.newPage();
      await discovery.goto(base+"/#search?"+new URLSearchParams({query:"bad\u0085query",source:"knowledge"}));
      await discovery.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
      await discovery.goto(base+"/#search?"+new URLSearchParams({query:discoveryTitle,source:"knowledge"}));
      const region=discovery.getByRole("region",{name:"Найденные статьи"});
      await region.getByRole("link",{name:discoveryTitle,exact:true}).first().waitFor();
      assert.equal(await region.getByRole("link",{name:discoveryTitle,exact:true}).count(),15);
      const queryField=discovery.getByLabel("Поиск по CRM",{exact:true});
      const submit=discovery.getByRole("button",{name:"Найти",exact:true});
      await queryField.fill("x".repeat(201));
      assert.equal(await submit.isEnabled(),false);
      await queryField.fill("😀".repeat(200));
      assert.equal(await submit.isEnabled(),true);
      await queryField.fill(discoveryTitle);
      assert.equal(await discovery.getByRole("region",{name:"Найденные документы"}).count(),0);
      assert.equal(await region.getByText(content.body,{exact:true}).count(),0);
      const rpcPattern="**"+fixtureRpcPath(m.searchArticles);
      await discovery.route(rpcPattern,route=>route.abort());
      await discovery.getByLabel("Поиск по CRM",{exact:true}).fill("missing-"+suffix);
      await discovery.getByRole("button",{name:"Найти",exact:true}).click();
      const retry=region.getByRole("button",{name:"Повторить чтение",exact:true});
      await retry.waitFor();
      assert.equal(await region.getByText("Статьи не найдены.",{exact:true}).count(),0);
      await discovery.unroute(rpcPattern);await retry.click();
      await region.getByText("Статьи не найдены.",{exact:true}).waitFor();
      await discovery.getByLabel("Поиск по CRM",{exact:true}).fill(discoveryTitle);
      await discovery.getByRole("button",{name:"Найти",exact:true}).click();
      await region.getByRole("link",{name:"Следующая страница статей"}).click();
      await region.getByRole("link",{name:"В начало результатов статей"}).waitFor();
      await region.getByRole("link",{name:discoveryTitle,exact:true}).waitFor();
      assert.equal(await region.getByRole("link",{name:discoveryTitle,exact:true}).count(),1);
      const href=await region.getByRole("link",{name:discoveryTitle,exact:true}).getAttribute("href");assert.ok(href);
      await region.getByRole("link",{name:discoveryTitle,exact:true}).click();
      await discovery.getByText(content.body,{exact:true}).waitFor();
      await discovery.reload();await discovery.getByText(content.body,{exact:true}).waitFor();
      await discovery.goBack();await region.getByRole("link",{name:discoveryTitle,exact:true}).waitFor();
      // Retire exactly the result between discovery and navigation.
      const last=all.at(-1);assert.ok(last);
      await fixtureRpc(dispatch,m.retireArticleRevision,reviewer,{articleId:last.articleId,locale:last.locale,revisionId:last.revisionId,precondition:pre("discover-retire",last.version)});
      await discovery.goto(base+"/"+href);
      await discovery.getByRole("heading",{name:"База знаний",exact:true}).waitFor();
      await discovery.getByRole("button",{name:"Повторить чтение",exact:true}).waitFor();
      assert.equal(await discovery.getByText(content.body,{exact:true}).count(),0);
      const adminStale=await a.newPage();await adminStale.goto(base+"/"+href);
      await adminStale.getByRole("button",{name:"Повторить чтение",exact:true}).waitFor();
      assert.equal(await adminStale.getByText(content.body,{exact:true}).count(),0);
      await adminStale.close();
    }finally{await mobile.close();}
  }finally{await browser.close();}
  const en4=ids("en",4);
  const query={query:content.title+" en4",locale:"en"};
  // The identical signed principal can retrieve the exact published source
  // before revocation. A remembered result is never a new authorization.
  const accessible=(await fixtureRpc(dispatch,m.searchArticles,reviewer,query)).body.revisions;
  assert.ok(accessible.some(item=>item.revisionId===en4.revisionId));
  assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,reviewer,en4)).body.revision?.content?.body,content.body);
  await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{email:reviewerEmail,active:false,precondition:pre("deactivate",1n)});
  const sourceState=()=>sql("SELECT version,status,state FROM crm_knowledge_revisions WHERE tenant=? AND revision_id=?","tenant-a",en4.revisionId);
  const beforeDenied=await sourceState();
  const tenantsBeforeDenied=await sql("SELECT id,name FROM crm_tenants ORDER BY id");
  const auditBeforeDenied=await sql("SELECT COUNT(*) n FROM crm_audit");
  const receiptsBeforeDenied=await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts");
  for(let i=0;i<2;i++){
    assert.equal((await fixtureRpcError(dispatch,m.searchArticles,reviewer,query)).status,401);
    assert.equal((await fixtureRpcError(dispatch,m.getArticleRevision,reviewer,en4)).status,401);
  }
  const denied=await fixtureRpcError(dispatch,m.retireArticleRevision,reviewer,{...en4,precondition:pre("inactive",3n)});
  assert.equal(denied.status,401);
  assert.equal((await fixtureRpc(dispatch,m.getArticleRevision,admin,en4)).body.revision?.status,Status.PUBLISHED);
  assert.deepEqual(await sourceState(),beforeDenied);
  assert.deepEqual(await sql("SELECT id,name FROM crm_tenants ORDER BY id"),tenantsBeforeDenied);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit"),auditBeforeDenied);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_knowledge_receipts"),receiptsBeforeDenied);
  console.log(JSON.stringify({event:"crm.wave11.knowledge-revoked-principal",result:"PASS",source_sha:sourceSha,
    same_signed_principal:true,original_published_revision:true,search_denied:true,direct_read_denied:true,
    mutation_denied:true,no_tenant_allocation:true,no_receipt_or_audit_write:true}));
  console.log(JSON.stringify({event:"crm.search-discovery.knowledge",result:"PASS",source_sha:sourceSha,
    published_only:true,tenant_ab:true,viewer_admin_parity:true,unicode_bounds:true,literal_normalization:true,
    page_sizes:[15,1],no_read_audit_receipt:true,query_failure_retry_empty:true,
    mobile_filter_open_back_reload:true,retired_source_denied:true}));
}
