import {useCallback,useEffect,useState} from "react";
import {Button,Card,FormGrid,PageHeader,RecordPanel,TextField} from "@ultimate-crm/ui";
import {api,newId,timestamp,dateText} from "./api";
import {MemberRole,ArticleRevisionStatus as Status} from "@ultimate-crm/client/cloudflare";
import type {ArticleRevision} from "@ultimate-crm/client/cloudflare";
import type {KnowledgeSelection} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

const statuses:Partial<Record<Status,string>>={
  [Status.DRAFT]:"Черновик",[Status.IN_REVIEW]:"На ревью",
  [Status.PUBLISHED]:"Опубликована",[Status.RETIRED]:"Архив",
};
const identity=(r:ArticleRevision)=>({articleId:r.articleId,locale:r.locale,revisionId:r.revisionId});
const marker=(r:{articleId:string;locale:string;revisionId:string})=>[r.articleId,r.locale,r.revisionId].join("/");
export function KnowledgeScreen({initialRevision}:{initialRevision?:KnowledgeSelection|undefined}={}) {
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!me.busy&&!me.error&&!me.stale&&me.data?.active===true&&me.data.role===MemberRole.ADMIN;
  const [locale,setLocale]=useState("");
  const [category,setCategory]=useState("");
  const [tag,setTag]=useState("");
  const [search,setSearch]=useState("");
  const [mode,setMode]=useState<"search"|"list"|"history">("search");
  const [cursor,setCursor]=useState("");
  const [article,setArticle]=useState("");
  const [selected,setSelected]=useState<ArticleRevision>();
  const focusedArticleId=initialRevision?.articleId??"",focusedLocale=initialRevision?.locale??"",focusedRevisionId=initialRevision?.revisionId??"";
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!focusedArticleId)return undefined;
    // Current-publication read applies expiry/retirement to admin as well.
    const revision=(await api.knowledge.getArticleRevision({articleId:focusedArticleId,locale:focusedLocale},{signal})).revision;
    return revision?.revisionId===focusedRevisionId?revision:null;
  },[focusedArticleId,focusedLocale,focusedRevisionId]));
  useEffect(()=>{
    if(focused.data)setSelected(focused.data);
  },[focused.data]);
  const [editing,setEditing]=useState<"new"|"edit"|undefined>();
  const [newArticle,setNewArticle]=useState<string>(newId);
  const [newRevision,setNewRevision]=useState(newId);
  const [reason,setReason]=useState("");
  const [draftLocale,setDraftLocale]=useState("ru");
  const head=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(editing!=="new"||!admin||!draftLocale)return 0n;
    let pageToken="",latest=0n;
    const seen=new Set<string>();
    do {
      const page=await api.knowledge.listArticleRevisions({articleId:newArticle,locale:draftLocale,includeHistory:true,page:{pageSize:100,pageToken}},{signal});
      for(const r of page.revisions)if(r.revisionNumber>latest)latest=r.revisionNumber;
      pageToken=page.pageInfo?.nextPageToken??"";
      if(pageToken&&seen.has(pageToken))throw Error("Повторный курсор редакций статьи");
      if(pageToken)seen.add(pageToken);
    }while(pageToken);
    return latest;
  },[editing,admin,newArticle,draftLocale]));
  const list=useQuery(useCallback(async(signal:AbortSignal)=>{
    const page={pageSize:25,pageToken:cursor};
    const result=mode==="search"||!admin?
      await api.knowledge.searchArticles({query:search,locale,category,tag,page},{signal}):
      await api.knowledge.listArticleRevisions({articleId:article,locale,category,tag,includeHistory:mode==="history",page},{signal});
    return {revisions:result.revisions,pageInfo:result.pageInfo};
  },[admin,mode,article,locale,category,tag,search,cursor]));
  const confirmedList=!list.busy&&!list.error&&!list.stale?list.data:undefined;
  const mutation=useMutation({
    storageKey:"crm.knowledge.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      const [articleId="",locale="",revisionId=""]=resourceId.split("/");
      return (await api.knowledge.getArticleRevision({articleId,locale,revisionId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    },
    refresh:async()=>{setSelected(undefined);setEditing(undefined);await list.reload();}
  });
  const busy=mutation.busy||mutation.pending;
  const refresh=async()=>{setSelected(undefined);setEditing(undefined);setReason("");await list.reload();};
  const changeMode=(value:"search"|"list"|"history",id="")=>{
    setMode(value);setArticle(id);setCursor("");setSelected(undefined);setEditing(undefined);mutation.changed();
  };
  const open=async(r:ArticleRevision)=>{
    try {
      const revision=(await api.knowledge.getArticleRevision(mode==="search"||!admin?{articleId:r.articleId,locale:r.locale}:identity(r))).revision;
      if(!revision||revision.revisionId!==r.revisionId){setSelected(undefined);await list.reload();throw Error("Публикация изменилась. Выберите актуальную редакцию.");}
      setSelected(revision);mutation.changed();setReason("");
    }
    catch(error){await mutation.reportError(error);}
  };
  const startNew=(id:string=newId())=>{
    setDraftLocale(id===selected?.articleId?selected.locale:"ru");if(id!==selected?.articleId)setSelected(undefined);setNewArticle(id);setNewRevision(newId());setEditing("new");mutation.changed();
  };
  const author=selected?.authorIdentity===me.data?.email;
  return <>
    <PageHeader title="База знаний" description="Статьи, локализации и проверенные публикации." actions={admin?<Button disabled={busy} onClick={()=>startNew()}>Новая статья</Button>:undefined}/>
    {initialRevision&&<><QueryNotice query={focused}/>{focused.data===null&&!focused.busy&&!focused.error&&<p role="status">Найденная публикация изменилась. Повторите поиск.</p>}</>}
    <FormGrid>
      <TextField label="Локаль" value={locale} onChange={e=>{setLocale(e.target.value);setCursor("");}}/>
      <TextField label="Категория" value={category} onChange={e=>{setCategory(e.target.value);setCursor("");}}/>
      <TextField label="Тег" value={tag} onChange={e=>{setTag(e.target.value);setCursor("");}}/>
      {mode==="search"&&<TextField label="Поиск статей" value={search} onChange={e=>{setSearch(e.target.value);setCursor("");}}/>}
    </FormGrid>
    {admin&&<><Button variant="secondary" disabled={busy} onClick={()=>changeMode("search")}>Публикации</Button>{" "}
      <Button variant="secondary" disabled={busy} onClick={()=>changeMode("list")}>Рабочие версии</Button>{" "}
      <Button variant="secondary" disabled={busy} onClick={()=>changeMode("history")}>История версий</Button></>}
    <QueryNotice query={me}/>
    <Button variant="secondary" disabled={busy||list.busy} onClick={()=>{setSelected(undefined);setEditing(undefined);setReason("");void list.reload().catch(()=>{});}}>Обновить статьи</Button>
    <QueryNotice query={list}/>
    {confirmedList?.revisions.length===0&&<p role="status">Статьи не найдены.</p>}
    {confirmedList?.revisions.map(r=><Card key={r.revisionId} title={r.content?.title??r.revisionId}>
      <p>{r.locale} · редакция {r.revisionNumber.toString()} · {statuses[r.status]}</p>
      <p>{r.content?.summary}</p>
      <Button variant="secondary" disabled={busy||list.busy||!!list.error} onClick={()=>void open(r)}>Открыть статью</Button>
    </Card>)}
    {confirmedList&&<Paging next={confirmedList.pageInfo?.nextPageToken??""} busy={busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmedList.pageInfo?.nextPageToken??"")}/>}
    <RecordPanel open={!!selected&&!editing} title={selected?.content?.title??"Статья"} onClose={()=>{if(!busy)setSelected(undefined);}}>
      {selected&&<>
        <p>{selected.locale} · редакция {selected.revisionNumber.toString()} · {statuses[selected.status]}</p>
        <p>ID редакции: {selected.revisionId}</p>
        <p>{selected.content?.summary}</p>
        <pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{selected.content?.body}</pre>
        <p>Категория: {selected.content?.category} · Теги: {selected.content?.tags.join(", ")}</p>
        <p>Источник: {selected.content?.source}</p>
        <p>Автор: {selected.authorIdentity} · Ревьюер: {selected.reviewerIdentity||"—"}</p>
        <p>Создана: {dateText(selected.createdAt)} · Опубликована: {dateText(selected.publishedAt)} · Истекает: {dateText(selected.content?.expiresAt)}</p>
        {selected.reviewReason&&<p>Причина возврата: {selected.reviewReason}</p>}
        {admin&&<>
          {selected.status===Status.DRAFT&&author&&<>
            <Button disabled={busy} onClick={()=>{setEditing("edit");mutation.changed();}}>Редактировать черновик</Button>{" "}
            <Button disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.knowledge.submitArticleReview,{
              ...identity(selected),precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
            },marker(identity(selected))),refresh)}>На ревью</Button>
          </>}
          {selected.status===Status.IN_REVIEW&&!author&&<>
            <TextField label="Причина возврата" value={reason} onChange={e=>{setReason(e.target.value);mutation.changed();}}/>
            <Button disabled={busy||!reason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.knowledge.rejectArticleReview,{
              ...identity(selected),reason,precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
            },marker(identity(selected))),refresh)}>Вернуть черновик</Button>{" "}
            <Button disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.knowledge.publishArticleRevision,{
              ...identity(selected),precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
            },marker(identity(selected))),refresh)}>Одобрить и опубликовать</Button>
          </>}
          {selected.status===Status.PUBLISHED&&<Button disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.knowledge.retireArticleRevision,{
            ...identity(selected),precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
          },marker(identity(selected))),refresh)}>Снять с публикации</Button>}
          {" "}<Button variant="secondary" disabled={busy} onClick={()=>startNew(selected.articleId)}>Новая редакция / локаль</Button>{" "}
          <Button variant="secondary" disabled={busy} onClick={()=>changeMode("history",selected.articleId)}>История статьи</Button>
        </>}
      </>}
    </RecordPanel>
    <RecordPanel open={!!editing} title={editing==="edit"?"Редактирование":"Новая редакция"} onClose={()=>{if(!busy)setEditing(undefined);}}>
      {editing&&<form key={editing==="edit"?selected?.revisionId:newRevision} onChange={mutation.changed} onSubmit={e=>{
        e.preventDefault();
        const form=new FormData(e.currentTarget);
        const val=(name:string)=>String(form.get(name)??"");
        void mutation.runIntent(()=>{
          const content={title:val("title"),summary:val("summary"),body:val("body"),category:val("category"),
            tags:val("tags").split(",").map(t=>t.trim()).filter(Boolean),source:val("source"),expiresAt:timestamp(val("expiry"))};
          if(editing==="edit"&&selected)return prepareMutation(api.knowledge.updateArticleDraft,{
            ...identity(selected),content,precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
          },marker(identity(selected)));
          if(head.busy||head.error||head.data===undefined)throw Error("Сначала загрузите актуальную историю локали");
          const ids={articleId:newArticle,revisionId:newRevision,locale:val("locale")};
          return prepareMutation(api.knowledge.createArticleRevision,{...ids,content,
            expectedPreviousRevision:head.data??0n,precondition:{idempotencyKey:mutation.key}},marker(ids));
        },async()=>{await refresh();changeMode("list");});
      }}>
        <FormGrid>
          {editing==="new"&&<>
            <TextField label="Локаль редакции" name="locale" required value={draftLocale} onChange={e=>setDraftLocale(e.target.value)}/>
            <QueryNotice query={head}/>
            <p>Следующая редакция: {head.data===undefined?"—":(head.data+1n).toString()}</p>
          </>}
          <TextField label="Название" name="title" required defaultValue={selected?.content?.title??""}/>
          <TextField label="Краткое описание" name="summary" defaultValue={selected?.content?.summary??""}/>
          <label>Текст статьи<textarea name="body" rows={12} required defaultValue={selected?.content?.body??""}/></label>
          <TextField label="Категория статьи" name="category" defaultValue={selected?.content?.category??""}/>
          <TextField label="Теги через запятую" name="tags" defaultValue={selected?.content?.tags.join(", ")??""}/>
          <TextField label="Источник" name="source" defaultValue={selected?.content?.source??""}/>
          <TextField label="Срок действия (ISO 8601, необязательно)" name="expiry" defaultValue={selected?.content?.expiresAt?new Date(Number(selected.content.expiresAt.seconds)*1000+selected.content.expiresAt.nanos/1e6).toISOString():""}/>
        </FormGrid>
        <Button type="submit" disabled={busy||(editing==="new"&&(head.busy||!!head.error||head.data===undefined))}>Сохранить черновик</Button>
      </form>}
    </RecordPanel>
    <MutationNotice state={mutation}/>
  </>;
}
