import {useCallback,useState} from "react";
import {Button,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {AccountFieldKind,AccountFormFieldKind,AccountSectionKind,AccountStatus,TaskStatus} from "@ultimate-crm/client/cloudflare";
import type {Account,AccountFieldValue,AccountOverview,Deal,Party,WorkspaceSettings} from "@ultimate-crm/client/cloudflare";
import {api,field,dateText,newId} from "./api";
import {enumValue} from "./enumFields";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";
import {scopeHref,partyHref,dealHref,taskHref,contactHref,relationshipHref,serviceHref} from "./routes";
import {PartyPicker,PartyName} from "./Pickers";
import {allPipelines,stageName} from "./salesPipelineCatalog";
import {InteractionTimeline} from "./InteractionTimeline";
import {CustomerTimeline} from "./CustomerTimeline";
import {AccountBusinessSections} from "./AccountBusinessSections";
import {telegramHref} from "./routes";
import {allOwners,ownerLabel} from "./ownerCatalog";
import {AccountSalesAssignment} from "./SalesCoverage";
import {accountSections,accountSectionLabel,accountSectionId,accountFormFields} from "./accountLayout";

export function accountStatusLabel(status:AccountStatus):string {
  switch(status) {
    case AccountStatus.ACTIVE:return "Активен";
    case AccountStatus.INACTIVE:return "Неактивен";
    default:return "Неизвестный статус";
  }
}
// One owner-authorized stage catalog read per rendered Account Deal list, not
// a request per Deal and not another Client360 projection. Original typed Deal
// refs and Account ID remain unchanged; if the catalog is missing we preserve
// the stored immutable stage ID rather than claiming a fabricated stage name.
function AccountDeals({deals,choices}:{deals:readonly Deal[];choices:ReadonlyArray<{value:string;label:string}>}) {
  const catalog=useQuery(useCallback(allPipelines,[]));
  const pipelines=catalog.data?.pipelines??[];
  return <>
    <QueryNotice query={catalog}/>
    <ul>{deals.map(deal=>{
      const pipeline=pipelines.find(item=>item.pipelineId===deal.stage?.pipelineId);
      const stage=deal.stage?.stageId?stageName(pipeline,deal.stage.stageId):"неизвестен";
      return <li key={deal.dealId}>
        <a href={dealHref(deal.dealId)}>{deal.name}</a>
        {" · "}{catalog.busy&&!catalog.data?"Этапы загружаются…":
          "Воронка: "+(pipeline?.name??deal.stage?.pipelineId??"неизвестна")+
          " · этап: "+stage}
        <span>{" · Ответственный: "+ownerLabel(deal.owner,choices)}</span>
      </li>;
    })}</ul>
  </>;
}
// Render the original published definitions; only Rust determines which values
// are valid. The browser converts form primitives to generated oneof values.
function accountFieldInputs(data:FormData,workspace:WorkspaceSettings) {
  const definitions=workspace.values?.accountFields??[];
  // A retired schema does not erase historical attributes on an ordinary edit.
  if(!definitions.length)return {};
  const values:Array<{key:string;value:AccountFieldValue["value"]}>=[];
  for(const definition of definitions){
    if(definition.calculation)continue;
    const raw=field(data,"attribute:"+definition.key);
    if(raw==="")continue;
    switch(definition.kind){
      case AccountFieldKind.TEXT:values.push({key:definition.key,value:{case:"text",value:raw}});break;
      case AccountFieldKind.INTEGER:{
        const number=Number(raw);
        if(!Number.isInteger(number)||number< -2147483648||number>2147483647)throw Error("Некорректное целое число: "+definition.label);
        values.push({key:definition.key,value:{case:"integer",value:number}});
        break;
      }
      case AccountFieldKind.BOOLEAN:{
        if(raw!=="true"&&raw!=="false")throw Error("Некорректное логическое значение: "+definition.label);
        values.push({key:definition.key,value:{case:"boolean",value:raw==="true"}});
        break;
      }
      default:throw Error("Неизвестный тип атрибута: "+definition.key);
    }
  }
  return {fields:{workspaceVersion:workspace.version,values}};
}
function AccountFieldEditor({workspace,previous}:{workspace:WorkspaceSettings;previous:Account["fields"]}) {
  const definitions=workspace.values?.accountFields??[];
  return <>
    {previous&&previous.workspaceVersion!==workspace.version&&
      <p>Поля сохранены по версии {previous.workspaceVersion.toString()}. {definitions.length?"При сохранении будет применена текущая версия "+workspace.version.toString()+"; отсутствующие в ней атрибуты не переносятся.":"Опубликованная схема не содержит дополнительных полей; исторические значения сохраняются без изменений."}</p>}
    {definitions.map(definition=>{
      const stored=previous?.values.find(entry=>entry.key===definition.key)?.value;
      const name="attribute:"+definition.key;
      if(definition.calculation)return <p key={definition.key}>{definition.label}: рассчитывается сервером при сохранении{previous?.workspaceVersion===workspace.version&&stored?.case==="integer"?" · "+stored.value:""}</p>;
      switch(definition.kind){
        case AccountFieldKind.TEXT:return <TextField key={definition.key} name={name} label={definition.label} required={definition.required} defaultValue={stored?.case==="text"?stored.value:""}/>;
        case AccountFieldKind.INTEGER:return <TextField key={definition.key} name={name} label={definition.label} type="number" step={1} required={definition.required} defaultValue={stored?.case==="integer"?stored.value:""}/>;
        case AccountFieldKind.BOOLEAN:return <SelectField key={definition.key} name={name} label={definition.label} required={definition.required} defaultValue={stored?.case==="boolean"?String(stored.value):""}>
          <option value="">Не задано</option><option value="true">Да</option><option value="false">Нет</option>
        </SelectField>;
        default:return <p key={definition.key}>Неподдерживаемый тип: {definition.label}</p>;
      }
    })}
  </>;
}
function AccountFieldsRead({fields,workspace}:{fields:Account["fields"];workspace:WorkspaceSettings|undefined}) {
  if(!fields?.values.length)return null;
  return <section aria-label="Дополнительные поля клиента" data-account-fields-version={fields.workspaceVersion.toString()}>
    <h3>Дополнительные поля</h3>
    <p>Версия схемы: {fields.workspaceVersion.toString()}</p>
    <dl>{fields.values.map(entry=>{
      const definition=workspace?.version===fields.workspaceVersion?workspace.values?.accountFields.find(item=>item.key===entry.key):undefined;
      const value=entry.value.case==="boolean"?(entry.value.value?"Да":"Нет"):entry.value.case==="text"||entry.value.case==="integer"?String(entry.value.value):"Не задано";
      return <div key={entry.key}><dt>{definition?.label??entry.key}</dt><dd>{value}</dd></div>;
    })}</dl>
  </section>;
}

/** Both inline and full-page views use precisely the same read-only Customer360 projection. */
export function AccountDetails({accountId,workspace}:{accountId:string;workspace?:WorkspaceSettings|undefined}) {
  const query=useQuery(useCallback((signal:AbortSignal)=>api.overview.getAccountOverview({accountId,includeBusiness:true},{signal}),[accountId]));
  const card:AccountOverview|undefined=query.error?undefined:query.data?.overview;
  const owners=useQuery(useCallback(allOwners,[]));
  const choices=owners.data?.choices??[];
  const order=accountSections(workspace?.values?.accountSections??[]);
  return <div style={{overflowWrap:"anywhere"}}><QueryNotice query={query}/>{!query.error&&card&&<>
    <h3>{card.account?.name}</h3>
    <p>Статус: {card.account?accountStatusLabel(card.account.status):"Неизвестно"}</p>
    <p>ID: {accountId} · версия {card.account?.version.toString()??"—"}</p>
    <p>Основной участник: {card.primaryParty?<a href={partyHref(card.primaryParty.partyId)}>{card.primaryParty.displayName}</a>:"Не указан"}</p>
    <p><a href={serviceHref({...(card.primaryParty?{partyId:card.primaryParty.partyId}:{}),accountId})}>Обращения клиента</a></p>
    <AccountFieldsRead fields={card.account?.fields} workspace={workspace}/>
    <AccountSalesAssignment accountId={accountId}/>
    <div data-account-layout-version={workspace?.version.toString()??"0"} data-account-layout="">
      {order.map(section=>{
        const kind=accountSectionId(section.kind);
        const empty=section.kind===AccountSectionKind.RELATIONS
          ?card.contactPoints.length===0&&card.relationships.length===0&&!card.truncated?.contactPoints&&!card.truncated?.relationships
          :section.kind===AccountSectionKind.WORK&&card.deals.length===0&&card.tasks.length===0&&!card.truncated?.deals&&!card.truncated?.tasks;
        const content=kind==="relations"?<>
    <h3>Контакты</h3><ul>{card.contactPoints.map(p=><li key={p.contactPointId}>
      <a href={contactHref(p.contactPointId,p.partyId)}>{p.displayValue}</a>{p.verified?" · подтверждён":""}</li>)}</ul>
    {card.truncated?.contactPoints&&<p>Показаны первые {card.perCollectionLimit} контактов.</p>}
    {card.primaryParty&&<a href={scopeHref("contacts",card.primaryParty.partyId)}>Все контакты участника</a>}
    <h3>Связи</h3><ul>{card.relationships.map(r=><li key={r.relationshipId}>
      <a href={relationshipHref(r.relationshipId,card.primaryParty?.partyId??r.fromPartyId)}>
        {r.type?.code??"Связь"}</a>: <PartyName partyId={r.fromPartyId}/> → <PartyName partyId={r.toPartyId}/></li>)}</ul>
    {card.truncated?.relationships&&<p>Показаны первые {card.perCollectionLimit} связей.</p>}
    {card.primaryParty&&<a href={scopeHref("relationships",card.primaryParty.partyId)}>Все связи участника</a>}
        </>:kind==="work"?<>
    <QueryNotice query={owners}/>
    <h3>Сделки</h3>{card.deals.length>0&&<AccountDeals deals={card.deals} choices={choices}/>} 
    {card.truncated?.deals&&<p>Показаны первые {card.perCollectionLimit} сделок.</p>}
    <a href={scopeHref("sales",accountId)}>Все сделки клиента</a>
    <h3>Задачи</h3><ul>{card.tasks.map(t=><li key={t.taskId}><a href={taskHref(t.taskId,accountId)}>{t.subject}</a> · {t.status===TaskStatus.COMPLETED?"Выполнена":t.status===TaskStatus.OPEN?"Открыта"+(t.dueAt?" · срок: "+dateText(t.dueAt):""):"Неизвестный статус"}
      <span>{" · Ответственный: "+ownerLabel(t.owner,choices)}</span></li>)}</ul>
    {card.truncated?.tasks&&<p>Показаны первые {card.perCollectionLimit} задач.</p>}
    <a href={scopeHref("tasks",accountId)}>Все задачи клиента</a>
        </>:kind==="commercial"?
          (card.business?<AccountBusinessSections accountId={accountId} business={card.business}/>:<p>Коммерческие данные недоступны.</p>):
          <>
    {card.primaryParty&&<p><a href={telegramHref({partyId:card.primaryParty.partyId})}>Переписка Telegram</a></p>}
    <CustomerTimeline accountId={accountId}/>
    <InteractionTimeline accountId={accountId}/>
          </>;
        return <div key={section.kind} data-account-related-section={kind}>
          {section.collapseWhenEmpty?<details key={workspace?.version.toString()??"0"} open={!empty}>
            <summary>{accountSectionLabel(section.kind)}{empty&&" · Нет записей"}</summary>{content}
          </details>:content}
        </div>;
      })}
    </div>
  </>}</div>;
}
/** A single typed editor, GetAccount and UpdateAccount implementation for every Account projection. */
export function AccountEditor({accountId,onSaved,onCancel,onDirtyChange,workspace}:{
  accountId:string;onSaved:()=>Promise<unknown>;onCancel:()=>void;onDirtyChange:(dirty:boolean)=>void;workspace?:WorkspaceSettings|undefined;
}) {
  const query=useQuery(useCallback((signal:AbortSignal)=>api.accounts.getAccount({accountId},{signal}),[accountId]));
  const mutation=useMutation({
    storageKey:"crm.account.update.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.accounts.getAccount({
      accountId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{onDirtyChange(false);await query.reload();await onSaved();}
  });
  const account:Account|undefined=query.data?.account;
  const fieldsRestricted=query.data?.fieldEditingRestricted??false;
  return <div><QueryNotice query={query}/>
    {account&&<form data-account-form="edit" data-account-form-version={workspace?.version.toString()??"0"} key={account.accountId+":"+account.version.toString()}
      onChange={()=>{mutation.changed();onDirtyChange(true);}}
      onSubmit={event=>{
        event.preventDefault();
        if(!workspace)return;
        const data=new FormData(event.currentTarget);
        void mutation.runIntent(()=>prepareMutation(api.accounts.updateAccount,{
          accountId:account.accountId,name:field(data,"name"),
          status:enumValue(field(data,"status"),[
            AccountStatus.ACTIVE,AccountStatus.INACTIVE
          ],"Статус клиента"),
          ...(!fieldsRestricted?accountFieldInputs(data,workspace):{}),
          precondition:{idempotencyKey:mutation.key,expectedVersion:account.version}
        },account.accountId),async()=>{
          // A committed RPC is no longer a dirty draft, even if the readback is slow.
          // Clear the navigation guard before the first awaited refresh.
          onDirtyChange(false);
          await query.reload();
          await onSaved();
        });
      }}>
      <FormGrid>
        {accountFormFields(workspace?.values?.accountFormFields??[]).filter(f=>f.kind!==AccountFormFieldKind.PRIMARY_PARTY).map(f=><div key={f.kind} data-account-form-field={f.kind}>
          {f.kind===AccountFormFieldKind.NAME?<TextField label="Название клиента" name="name" defaultValue={account.name} required/>:
            <SelectField label="Статус" name="status" defaultValue={account.status}>
              <option value={AccountStatus.ACTIVE}>Активен</option>
              <option value={AccountStatus.INACTIVE}>Неактивен</option>
            </SelectField>}
          {f.guidance&&<p>{f.guidance}</p>}
        </div>)}
        {workspace&&!fieldsRestricted&&<AccountFieldEditor key={workspace.version.toString()} workspace={workspace} previous={account.fields}/>}
        {fieldsRestricted&&<p>Изменение дополнительных полей запрещено действующим ограничением Privacy.</p>}
      </FormGrid>
      {!workspace&&<p>Загрузка опубликованной схемы клиента.</p>}
      <Button type="submit" disabled={!workspace||mutation.busy||mutation.pending}>Сохранить клиента</Button>{" "}
      <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={onCancel}>Отмена</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </div>;
}

/** The only CreateAccount form and command, shared by list and Party-origin creation. */
export function AccountCreator({initialParty,onSaved,onCancel,onDirtyChange,workspace}:{
  initialParty?:Pick<Party,"partyId"|"displayName">;
  workspace?:WorkspaceSettings|undefined;
  onSaved:(accountId:string)=>Promise<unknown>|unknown;
  onCancel:()=>void;
  onDirtyChange?:(dirty:boolean)=>void;
}) {
  const [draftId,setDraftId]=useState(newId);
  const mutation=useMutation({
    storageKey:"crm.account.create.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.accounts.getAccount({
      accountId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async(marker)=>{onDirtyChange?.(false);await onSaved(marker.resourceId);}
  });
  return <>
    <form data-account-form="create" data-account-form-version={workspace?.version.toString()??"0"} key={draftId} onChange={()=>{
      mutation.changed();
      onDirtyChange?.(true);
    }} onSubmit={event=>{
      event.preventDefault();
      if(!workspace)return;
      const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>prepareMutation(api.accounts.createAccount,{
        accountId:draftId,
        name:field(data,"name"),
        primaryPartyId:field(data,"partyId"),
        ...accountFieldInputs(data,workspace),
        precondition:{idempotencyKey:mutation.key}
      },draftId),async()=>{
        // The write is committed: navigation must not treat a successful save as a dirty draft.
        onDirtyChange?.(false);
        await onSaved(draftId);
        setDraftId(newId());
      });
    }}>
      <FormGrid>
        {accountFormFields(workspace?.values?.accountFormFields??[]).filter(f=>f.kind!==AccountFormFieldKind.STATUS).map(f=><div key={f.kind} data-account-form-field={f.kind}>
          {f.kind===AccountFormFieldKind.NAME?<TextField label="Название клиента" name="name" defaultValue={initialParty?.displayName??""} required/>:
            <PartyPicker label="Основной участник" {...(initialParty?{initialParty}:{})}/>}
          {f.guidance&&<p>{f.guidance}</p>}
        </div>)}
        {workspace&&<AccountFieldEditor key={workspace.version.toString()} workspace={workspace} previous={undefined}/>}
      </FormGrid>
      {!workspace&&<p>Загрузка опубликованной схемы клиента.</p>}
      <Button type="submit" disabled={!workspace||mutation.busy||mutation.pending}>Сохранить клиента</Button>{" "}
      <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={onCancel}>Отмена</Button>
    </form>
    <MutationNotice state={mutation}/>
  </>;
}
