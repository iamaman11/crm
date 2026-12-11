import {useCallback,useEffect,useState} from "react";
import type {FormEvent} from "react";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {AppointmentStatus,WorkStatus,PartOutcome,MemberRole,CatalogItemKind} from "@ultimate-crm/client/cloudflare";
import type {Appointment,WorkOrder,ResourceProfile,SkillRequirement,SupportSkill} from "@ultimate-crm/client/cloudflare";
import {api,field,newId,dateText} from "./api";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {AccountPicker,AccountName} from "./Pickers";
import {allMembers,humanMember} from "./memberCatalog";
import {allPages,dateBounds,useStaff,numberOrUnknown} from "./projectFields";
import {boundedInt} from "./enumFields";
import {readWindow,WindowFields} from "./AppointmentWindowFields";
import {fieldWorkHref,serviceHref,ordersHref,contractsHref} from "./routes";
import type {FieldSelection} from "./routes";
import {navigateTo} from "./navigation";

const defaultSelection:FieldSelection={tab:"orders",accountId:"",day:"",mine:false,workOrderId:"",appointmentId:""};
type Mutation=ReturnType<typeof useMutation>;
type AppointmentQuery=ReturnType<typeof useQuery<Appointment|undefined>>;
type WorkQuery=ReturnType<typeof useQuery<WorkOrder|undefined>>;
type WorkAction=NonNullable<Extract<Parameters<typeof api.fieldWork.performWorkOrder>[0],{$typeName?:never}>["action"]>;
const dataOf=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();return new FormData(e.currentTarget);};
const workStatus=(s:WorkStatus)=>({[WorkStatus.READY]:"Готов к назначению",[WorkStatus.IN_PROGRESS]:"В работе",
  [WorkStatus.COMPLETED]:"Выполнен",[WorkStatus.CANCELLED]:"Отменён",[WorkStatus.UNSPECIFIED]:"Не определён"})[s];
const appointmentStatus=(s:AppointmentStatus)=>({[AppointmentStatus.RESERVED]:"Зарезервировано",[AppointmentStatus.CANCELLED]:"Отменено",
  [AppointmentStatus.FINISHED]:"Завершено",[AppointmentStatus.UNSPECIFIED]:"Не определено"})[s];
const partStatus=(s:PartOutcome)=>({[PartOutcome.UNKNOWN]:"Результат списания неизвестен",[PartOutcome.CONFIRMED]:"Подтверждён",
  [PartOutcome.REJECTED]:"Отклонён",[PartOutcome.UNSPECIFIED]:"Не определён"})[s];
const currentWindow=(a:Appointment)=>a.reservation?.window;
const windowText=(a:Appointment)=>{const w=currentWindow(a);return w?dateText(w.start)+" — "+dateText(w.end)+" · "+w.timezone:"Нет окна";};
async function loadProfiles(signal:AbortSignal){
  return allPages(async(pageToken)=>{
    const r=await api.fieldWork.listResourceProfiles({page:{pageSize:100,pageToken}},{signal});
    return {rows:r.profiles,next:r.pageInfo?.nextPageToken??""};
  });
}
async function loadSkills(signal:AbortSignal){
  return allPages(async(pageToken)=>{
    const r=await api.supportRouting.listSupportSkills({includeInactive:false,page:{pageSize:100,pageToken}},{signal});
    return {rows:r.skills,next:r.pageInfo?.nextPageToken??""};
  });
}
async function loadProducts(signal:AbortSignal){
  return allPages(async(pageToken)=>{
    const r=await api.catalog.listCatalogItems({kind:CatalogItemKind.PRODUCT,search:"",page:{pageSize:100,pageToken}},{signal});
    return {rows:r.items.filter(i=>!!i.publishedAt),next:r.pageInfo?.nextPageToken??""};
  });
}
function selectedSkills(data:FormData,skills:readonly SupportSkill[]) {
  return data.getAll("skills").map(id=>{
    const skill=skills.find(s=>s.skillId===String(id)&&s.active);
    if(!skill)throw Error("Навык недоступен");
    return {skillId:skill.skillId,skillVersion:skill.version};
  });
}
function SkillPicker({skills,selected=[]}:{skills:readonly SupportSkill[];selected?:readonly SkillRequirement[]}) {
  return <SelectField label="Необходимые навыки" name="skills" multiple defaultValue={selected.map(s=>s.skillId)}>
    {skills.filter(s=>s.active).map(s=><option key={s.skillId} value={s.skillId}>{s.name} · v{s.version.toString()}</option>)}
  </SelectField>;
}
function ConnectionNotice({mutation}:{mutation:Mutation}) {
  const [online,setOnline]=useState(navigator.onLine);
  useEffect(()=>{
    const update=()=>setOnline(navigator.onLine);
    window.addEventListener("online",update);window.addEventListener("offline",update);
    return ()=>{window.removeEventListener("online",update);window.removeEventListener("offline",update);};
  },[]);
  return <><p role="status">{online?"Сеть доступна.":"Нет сети. Операция в открытой вкладке может ожидать подтверждения; повтор использует исходный ключ."}
    {" "}При конфликте обновите наряд и перейдите к сверке квитанции без новой записи. После перезагрузки доступна проверка квитанции, не автономное завершение наряда.</p>
    <MutationNotice state={mutation}/></>;
}
export function FieldWorkScreen({selection=defaultSelection}:{selection?:FieldSelection}) {
  const staff=useStaff();const admin=staff.data?.active===true&&staff.data.role===MemberRole.ADMIN;
  const profiles=useQuery(useCallback(loadProfiles,[]));const skills=useQuery(useCallback(loadSkills,[]));
  const [cursor,setCursor]=useState("");const [creating,setCreating]=useState(false);
  const orderList=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(selection.tab!=="orders"||selection.workOrderId)return undefined;
    return api.fieldWork.listWorkOrders({assignedToMe:selection.mine,page:{pageSize:25,pageToken:cursor},
      ...(selection.accountId?{accountId:selection.accountId}:{})},{signal});
  },[selection.tab,selection.workOrderId,selection.mine,selection.accountId,cursor]));
  const schedule=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(selection.tab!=="schedule"||selection.appointmentId)return undefined;
    const b=dateBounds(selection.day);
    return api.fieldWork.listAppointments({assignedToMe:selection.mine,page:{pageSize:25,pageToken:cursor},
      ...(selection.accountId?{accountId:selection.accountId}:{}),...(b.end?{startsBefore:b.end}:{}),...(b.start?{endsAfter:b.start}:{})},{signal});
  },[selection.tab,selection.appointmentId,selection.mine,selection.accountId,selection.day,cursor]));
  const order=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selection.workOrderId)return undefined;
    return (await api.fieldWork.getWorkOrder({workOrderId:selection.workOrderId},{signal})).workOrder;
  },[selection.workOrderId]));
  const appointment=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selection.appointmentId)return undefined;
    return (await api.fieldWork.getAppointment({appointmentId:selection.appointmentId},{signal})).appointment;
  },[selection.appointmentId]));
  // The screen owns both related reads so live completion and receipt-only
  // recovery refresh exactly the same authoritative projection.
  const activeAppointment=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selection.workOrderId)return undefined;
    const result=await api.fieldWork.listAppointments({workOrderId:selection.workOrderId,status:AppointmentStatus.RESERVED,page:{pageSize:2,pageToken:""}},{signal});
    if(result.appointments.length>1||result.pageInfo?.nextPageToken)throw Error("Не подтверждено единственное действующее назначение.");
    return result.appointments[0];
  },[selection.workOrderId]));
  const linkedWorkId=appointment.data?.workOrderId;
  const linkedWork=useQuery(useCallback(async(signal:AbortSignal)=>linkedWorkId?
    (await api.fieldWork.getWorkOrder({workOrderId:linkedWorkId},{signal})).workOrder:undefined,[linkedWorkId]));
  const refresh=async()=>{await Promise.all([orderList.reload(),schedule.reload(),order.reload(),appointment.reload(),profiles.reload(),activeAppointment.reload(),linkedWork.reload()]);};
  const mutation=useMutation({storageKey:"crm.field-work.pending.v1",allowLiveReceiptReview:true,lookup:async({resourceId,key},signal)=>{
    const [kind="",id=""]=resourceId.split("/");
    if(kind==="order")return (await api.fieldWork.getWorkOrder({workOrderId:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    if(kind==="appointment")return (await api.fieldWork.getAppointment({appointmentId:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    if(kind==="profile")return (await api.fieldWork.getResourceProfile({memberIdentity:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    return undefined;
  },refresh});
  const busy=mutation.busy||mutation.pending;
  const confirmedOrders=!orderList.busy&&!orderList.error&&!orderList.stale?orderList.data:undefined;
  const confirmedSchedule=!schedule.busy&&!schedule.error&&!schedule.stale?schedule.data:undefined;
  const change=(patch:Partial<FieldSelection>)=>{if(navigateTo(fieldWorkHref({...selection,...patch})))setCursor("");};
  const done=async()=>{setCreating(false);await refresh();};
  const staffIdentity=staff.data?.active&&humanMember(staff.data.email)?staff.data.email:"";
  return <>
    <PageHeader title="Выездные работы" description="Наряды, календарь и ресурсы. Один заказ-наряд и одно действующее назначение."/>
    <p><a href={fieldWorkHref({...selection,tab:"orders",workOrderId:"",appointmentId:""})}>Наряды</a>{" · "}
      <a href={fieldWorkHref({...selection,tab:"schedule",workOrderId:"",appointmentId:""})}>Календарь</a>{" · "}
      <a href={fieldWorkHref({...selection,tab:"resources",workOrderId:"",appointmentId:""})}>Ресурсы</a></p>
    <QueryNotice query={staff}/><QueryNotice query={profiles}/><QueryNotice query={skills}/><ConnectionNotice mutation={mutation}/>
    {selection.workOrderId?<><p><a href={fieldWorkHref({...selection,workOrderId:""})}>К нарядам</a></p><QueryNotice query={order}/>
      {order.data&&<WorkDetail work={order.data} appointments={activeAppointment} current={!order.busy&&!order.error} admin={admin&&!profiles.busy&&!profiles.error&&!skills.busy&&!skills.error} identity={staffIdentity} profiles={profiles.data??[]} skills={skills.data??[]} mutation={mutation} refresh={refresh}/>}</>:
      selection.appointmentId?<><p><a href={fieldWorkHref({...selection,appointmentId:""})}>К календарю</a></p><QueryNotice query={appointment}/>
        {appointment.data&&<AppointmentDetail appointment={appointment.data} work={linkedWork} current={!appointment.busy&&!appointment.error} admin={admin&&!profiles.busy&&!profiles.error&&!skills.busy&&!skills.error} profiles={profiles.data??[]} skills={skills.data??[]} mutation={mutation} refresh={refresh}/>}</>:
      selection.tab==="resources"?<Resources admin={admin} profiles={profiles.data??[]} mutation={mutation} refresh={refresh}/>:
      <>
        <AccountPicker label="Клиент: фильтр" required={false} value={selection.accountId} onSelect={accountId=>change({accountId})}/>
        <label><input type="checkbox" checked={selection.mine} onChange={e=>change({mine:e.target.checked})}/> Только мои по подписанной сессии</label>
        {selection.tab==="orders"?<>
          {admin&&<Button disabled={busy} onClick={()=>{setCreating(!creating);mutation.changed();}}>Создать наряд</Button>}
          {admin&&creating&&<CreateWorkOrder initialAccount={selection.accountId} skills={skills.data??[]} mutation={mutation} refresh={done}/>}
          <Button variant="secondary" disabled={busy||orderList.busy} onClick={()=>void orderList.reload().catch(()=>{})}>Обновить наряды</Button>
          <QueryNotice query={orderList}/>
          {confirmedOrders?.workOrders.length===0&&<p>Нет нарядов.</p>}
          {confirmedOrders?.workOrders.map(w=><Card key={w.workOrderId} title={w.title}><p>{workStatus(w.status)} · {w.territory} · {w.checklist.filter(c=>c.completed).length}/{w.checklist.length} шагов</p>
            {w.source&&<p>Клиент: <AccountName accountId={w.source.accountId}/></p>}
            <a href={fieldWorkHref({...selection,workOrderId:w.workOrderId})}>Открыть наряд</a></Card>)}
          {confirmedOrders&&<Paging busy={busy} next={confirmedOrders.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmedOrders.pageInfo?.nextPageToken??"")}/> }
        </>:<>
          <TextField label="Дата календаря" type="date" value={selection.day} onChange={e=>change({day:e.target.value})}/>
          {admin&&<Button disabled={busy} onClick={()=>{setCreating(!creating);mutation.changed();}}>Новая встреча</Button>}
          {admin&&creating&&<AppointmentEditor profiles={profiles.data??[]} skills={skills.data??[]} initialAccount={selection.accountId} mutation={mutation} refresh={done}/>}
          <Button variant="secondary" disabled={busy||schedule.busy} onClick={()=>void schedule.reload().catch(()=>{})}>Обновить календарь</Button>
          <QueryNotice query={schedule}/>
          {confirmedSchedule?.appointments.length===0&&<p>Нет встреч и выездов на выбранную дату.</p>}
          {[...(confirmedSchedule?.appointments??[])].sort((a,b)=>Number((currentWindow(a)?.start?.seconds??0n)-(currentWindow(b)?.start?.seconds??0n))).map(a=><AppointmentCard key={a.appointmentId} appointment={a}/>)}
          {confirmedSchedule&&<Paging busy={busy} next={confirmedSchedule.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmedSchedule.pageInfo?.nextPageToken??"")}/> }
        </>}
      </>}
  </>;
}
/** The Support screen reads Field Work through its existing case-scoped owner RPC. */
export function CaseWorkOrders({caseId}:{caseId:string}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.fieldWork.listWorkOrders({
    caseId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[caseId,cursor]));
  const confirmed=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  return <section aria-label="Связанные выездные наряды">
    <h3>Связанные выездные наряды</h3>
    <QueryNotice query={query}/>
    {confirmed?.workOrders.map(work=><div key={work.workOrderId}>
      <p><a href={fieldWorkHref({tab:"orders",workOrderId:work.workOrderId})}>{work.title}</a> · {workStatus(work.status)} · v{work.version.toString()}</p>
      {work.result&&<><p>Результат: {work.result.summary}</p><p>Источник: {work.result.evidenceReference} · {dateText(work.result.completedAt)}</p></>}
    </div>)}
    {confirmed?.workOrders.length===0&&<p>Связанных нарядов нет.</p>}
    {confirmed&&<Paging busy={false} next={confirmed.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmed.pageInfo?.nextPageToken??"")}/> }
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить связанные наряды</Button>
  </section>;
}
function AppointmentCard({appointment:a}:{appointment:Appointment}) {
  return <Card title={a.title}><p>{appointmentStatus(a.status)} · {windowText(a)} · {a.reservation?.memberIdentity}</p>
    <p>Клиент: <AccountName accountId={a.accountId}/> · территория {a.reservation?.territory||"—"}</p>
    <a href={fieldWorkHref({tab:"schedule",appointmentId:a.appointmentId})}>Открыть назначение</a>
    {a.workOrderId&&<> · <a href={fieldWorkHref({workOrderId:a.workOrderId})}>Наряд</a></>}</Card>;
}
function Resources({admin,profiles,mutation,refresh}:{admin:boolean;profiles:ResourceProfile[];mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const members=useQuery(useCallback(allMembers,[]));const [selected,setSelected]=useState("");
  const profile=profiles.find(p=>p.memberIdentity===selected);
  const busy=mutation.busy||mutation.pending;
  return <Card title="Доступность сотрудников"><QueryNotice query={members}/>
    {profiles.length===0&&<p>Профили ресурсов не настроены.</p>}
    {profiles.map(p=><section key={p.memberIdentity}><h3>{p.memberIdentity}</h3>
      <p>{p.active?"Активен":"Отключён"} · версия {p.version.toString()} · территории {p.territories.join(", ")||"—"} · ёмкость {p.capacityMinutes} минут на окно</p>
      <ul>{p.availability.map((w,i)=><li key={i}>{dateText(w.start)} — {dateText(w.end)} · {w.timezone}</li>)}</ul>
    </section>)}
    {admin&&<><SelectField label="Настроить сотрудника" value={selected} disabled={busy} onChange={e=>{setSelected(e.target.value);mutation.changed();}}>
      <option value="">Выберите сотрудника</option>{members.data?.filter(m=>m.active&&humanMember(m.email)).map(m=><option value={m.email} key={m.email}>{m.email}</option>)}</SelectField>
      {selected&&<ProfileEditor key={selected+"/"+(profile?.version.toString()??"0")} member={selected} profile={profile} mutation={mutation} refresh={refresh}/>}</>}
  </Card>;
}
function ProfileEditor({member,profile,mutation,refresh}:{member:string;profile:ResourceProfile|undefined;mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const [windows,setWindows]=useState<Array<{id:string;value:ResourceProfile["availability"][number]|undefined}>>(()=>profile?.availability.map((value,i)=>({id:String(i),value}))??[]);
  const busy=mutation.busy||mutation.pending;
  return <form onChange={mutation.changed} onSubmit={e=>{const data=dataOf(e);void mutation.runIntent(()=>prepareMutation(api.fieldWork.saveResourceProfile,{
    memberIdentity:member,active:data.has("active"),territories:field(data,"territories").split("\n").map(v=>v.trim()).filter(Boolean),
    availability:windows.map(w=>readWindow(data,w.id+"/")),capacityMinutes:boundedInt(field(data,"capacity"),1,44640,"Ёмкость"),
    precondition:{idempotencyKey:mutation.key,...(profile?{expectedVersion:profile.version}:{})}
  },"profile/"+member),refresh);}}>
    <fieldset disabled={busy}><label><input type="checkbox" name="active" defaultChecked={profile?.active??true}/> Активный ресурс</label>
      <label>Территории, по одной на строку<textarea name="territories" defaultValue={profile?.territories.join("\n")??""}/></label>
      <TextField label="Ёмкость, минут на окно" name="capacity" type="number" min="1" max="44640" defaultValue={profile?.capacityMinutes??480} required/>
      {windows.map(w=><section key={w.id}><WindowFields prefix={w.id+"/"} initial={w.value}/>
        <Button type="button" variant="secondary" onClick={()=>{setWindows(windows.filter(v=>v.id!==w.id));mutation.changed();}}>Удалить окно</Button></section>)}
      <Button type="button" variant="secondary" onClick={()=>{setWindows([...windows,{id:newId(),value:undefined}]);mutation.changed();}}>Добавить доступное окно</Button>
      <Button type="submit">Сохранить профиль</Button>
    </fieldset></form>;
}
function CreateWorkOrder({initialAccount,skills,mutation,refresh}:{initialAccount:string;skills:SupportSkill[];mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const [account,setAccount]=useState(initialAccount);const [contract,setContract]=useState("");const [draft]=useState(newId);
  const [title,setTitle]=useState("");const [territory,setTerritory]=useState("");
  const info=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!account)return undefined;
    const [a,cases,orders,contracts]=await Promise.all([
      api.accounts.getAccount({accountId:account},{signal}),
      allPages(async(pageToken)=>{const r=await api.support.listCases({accountId:account,page:{pageSize:100,pageToken}},{signal});return {rows:r.cases,next:r.pageInfo?.nextPageToken??""};}),
      allPages(async(pageToken)=>{const r=await api.orders.listOrders({accountId:account,page:{pageSize:100,pageToken}},{signal});return {rows:r.orders,next:r.pageInfo?.nextPageToken??""};}),
      allPages(async(pageToken)=>{const r=await api.contracts.listContracts({accountId:account,page:{pageSize:100,pageToken}},{signal});return {rows:r.contracts,next:r.pageInfo?.nextPageToken??""};})
    ]);
    return {account:a.account,cases,orders,contracts};
  },[account]));
  const instances=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!contract)return [];
    return allPages(async(pageToken)=>{const r=await api.contracts.listServiceInstances({contractId:contract,page:{pageSize:100,pageToken}},{signal});
      return {rows:r.instances,next:r.pageInfo?.nextPageToken??""};});
  },[contract]));
  const products=useQuery(useCallback(loadProducts,[]));const busy=mutation.busy||mutation.pending;
  return <Card title="Новый выездной наряд"><form onChange={mutation.changed} onSubmit={e=>{
    const data=dataOf(e);void mutation.runIntent(()=>{
      const a=info.data?.account;if(!a||a.accountId!==account)throw Error("Выберите клиента");
      const c=info.data?.cases.find(v=>v.caseId===field(data,"case")),o=info.data?.orders.find(v=>v.orderId===field(data,"order"));
      const i=instances.data?.find(v=>v.instanceId===field(data,"instance")),product=products.data?.find(v=>v.versionId===field(data,"product"));
      return prepareMutation(api.fieldWork.createWorkOrder,{workOrderId:draft,source:{accountId:a.accountId,accountVersion:a.version,
        ...(c?{supportCase:{sourceId:c.caseId,version:c.version}}:{}),...(o?{order:{sourceId:o.orderId,version:o.version}}:{}),
        ...(i?{serviceInstance:{sourceId:i.instanceId,version:i.version}}:{}),...(product?{productRevisionId:product.versionId}:{})},
        title:field(data,"title"),instructions:field(data,"instructions"),territory:field(data,"territory"),
        requiredSkills:selectedSkills(data,skills),checklist:field(data,"checks").split("\n").map(v=>v.trim()).filter(Boolean).map(title=>({itemId:newId(),title,completed:false})),
        precondition:{idempotencyKey:mutation.key}},"order/"+draft);
    },refresh);
  }}><fieldset disabled={busy}><AccountPicker value={account} onSelect={v=>{setAccount(v);setContract("");mutation.changed();}}/>
    <QueryNotice query={info}/><QueryNotice query={instances}/><QueryNotice query={products}/>
    <FormGrid key={account}>
      <SelectField label="Исходное обращение" name="case"><option value="">Не выбрано</option>{info.data?.cases.map(c=><option key={c.caseId} value={c.caseId}>{c.subject}</option>)}</SelectField>
      <SelectField label="Исходный заказ" name="order"><option value="">Не выбрано</option>{info.data?.orders.map(o=><option key={o.orderId} value={o.orderId}>{o.customerReference||o.orderId} · v{o.version.toString()}</option>)}</SelectField>
      <SelectField label="Договор для выбора сервисного экземпляра" value={contract} onChange={e=>setContract(e.target.value)}><option value="">Не выбрано</option>{info.data?.contracts.map(c=><option value={c.contractId} key={c.contractId}>{c.contractId}</option>)}</SelectField>
      <SelectField label="Сервисный экземпляр" name="instance" key={contract}><option value="">Не выбрано</option>{instances.data?.map(i=><option key={i.instanceId} value={i.instanceId}>{i.serial||i.instanceId} · v{i.version.toString()}</option>)}</SelectField>
      <SelectField label="Версия продукта" name="product"><option value="">Не выбрано</option>{products.data?.map(p=><option key={p.versionId} value={p.versionId}>{p.name} · {p.sku} · v{p.versionNumber.toString()}</option>)}</SelectField>
      <TextField label="Название наряда" name="title" required maxLength={240} value={title} onChange={e=>setTitle(e.target.value)}/>
      <label>Инструкции<textarea name="instructions" maxLength={4000}/></label>
      <TextField label="Территория" name="territory" required maxLength={120} value={territory} onChange={e=>setTerritory(e.target.value)}/>
      <SkillPicker skills={skills}/><label>Шаги выполнения, по строке<textarea name="checks"/></label>
    </FormGrid>{(!title.trim()||!territory.trim())&&<p>Заполните название наряда и территорию для назначения ресурса.</p>}
    <Button type="submit" disabled={!info.data?.account||info.busy||instances.busy||!title.trim()||!territory.trim()}>Создать наряд</Button></fieldset>
  </form></Card>;
}
function AppointmentEditor({profiles,skills,initialAccount="",work,appointment,mutation,refresh}:{profiles:ResourceProfile[];skills:SupportSkill[];initialAccount?:string;work?:WorkOrder|undefined;appointment?:Appointment|undefined;mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const [draft]=useState(newId);const [account,setAccount]=useState(appointment?.accountId??work?.source?.accountId??initialAccount);
  const [member,setMember]=useState(appointment?.reservation?.memberIdentity??"");
  const profile=profiles.find(p=>p.memberIdentity===member&&p.active);
  const busy=mutation.busy||mutation.pending;
  return <Card title={appointment?"Перенести назначение":work?"Назначить выезд":"Новая встреча"}><form onChange={mutation.changed} onSubmit={e=>{
    const data=dataOf(e);void mutation.runIntent(()=>{
      if(!profile)throw Error("Выберите активный ресурс");
      const reservation={memberIdentity:profile.memberIdentity,profileVersion:profile.version,
        territory:work?.territory??field(data,"territory"),skills:work?.requiredSkills??selectedSkills(data,skills),window:readWindow(data,"window/")};
      if(appointment)return prepareMutation(api.fieldWork.changeAppointment,{appointmentId:appointment.appointmentId,
        change:{case:"move",value:reservation},precondition:{idempotencyKey:mutation.key,expectedVersion:appointment.version}},"appointment/"+appointment.appointmentId);
      return prepareMutation(api.fieldWork.reserveAppointment,{appointmentId:draft,title:work?.title??field(data,"title"),
        accountId:account,...(work?{workOrderId:work.workOrderId}:{}),reservation,precondition:{idempotencyKey:mutation.key}},"appointment/"+draft);
    },refresh);
  }}><fieldset disabled={busy}>
    {!work&&!appointment&&<><AccountPicker value={account} onSelect={setAccount}/><TextField name="title" label="Название встречи" required/></>}
    <SelectField label="Сотрудник / техник" value={member} required onChange={e=>{setMember(e.target.value);mutation.changed();}}><option value="">Выберите ресурс</option>
      {profiles.filter(p=>p.active).map(p=><option key={p.memberIdentity} value={p.memberIdentity}>{p.memberIdentity} · {p.territories.join(", ")} · {p.capacityMinutes} мин.</option>)}</SelectField>
    {profile&&<ul>{profile.availability.map((w,i)=><li key={i}>Доступен {dateText(w.start)} — {dateText(w.end)} · {w.timezone}</li>)}</ul>}
    {work?<p>Требуемая территория: {work.territory}; навыки: {work.requiredSkills.map(s=>skills.find(k=>k.skillId===s.skillId&&k.version===s.skillVersion)?.name??s.skillId).join(", ")||"не требуются"}</p>:<>
      <SelectField key={member} label="Территория" name="territory" defaultValue={appointment?.reservation?.territory??""}><option value="">Без ограничения</option>{profile?.territories.map(t=><option key={t} value={t}>{t}</option>)}</SelectField>
      <SkillPicker skills={skills} selected={appointment?.reservation?.skills??[]}/></>}
    <WindowFields prefix="window/" initial={appointment?.reservation?.window}/>
    <Button type="submit" disabled={!profile||!account}>{appointment?"Перенести":"Зарезервировать"}</Button>
  </fieldset></form></Card>;
}
function AppointmentDetail({appointment:a,work,current,admin,profiles,skills,mutation,refresh}:{appointment:Appointment;work:WorkQuery;current:boolean;admin:boolean;profiles:ResourceProfile[];skills:SupportSkill[];mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const [cursor,setCursor]=useState("");
  const history=useQuery(useCallback((signal:AbortSignal)=>api.fieldWork.listAppointmentHistory({appointmentId:a.appointmentId,page:{pageSize:25,pageToken:cursor}},{signal}),[a.appointmentId,a.version,cursor]));
  const busy=mutation.busy||mutation.pending;
  const writable=current&&admin&&(!a.workOrderId||!work.busy&&!work.error&&!!work.data);
  const finish=(status:AppointmentStatus)=>void mutation.runIntent(()=>prepareMutation(api.fieldWork.changeAppointment,{appointmentId:a.appointmentId,
    change:{case:"finish",value:status},precondition:{idempotencyKey:mutation.key,expectedVersion:a.version}},"appointment/"+a.appointmentId),refresh);
  return <><AppointmentCard appointment={a}/><QueryNotice query={work}/>
    {writable&&a.status===AppointmentStatus.RESERVED&&(!a.workOrderId||work.data?.status===WorkStatus.READY)&&<>
      <AppointmentEditor key={a.version.toString()} profiles={profiles} skills={skills} work={work.data} appointment={a} mutation={mutation} refresh={refresh}/>
      <Button disabled={busy} onClick={()=>finish(AppointmentStatus.CANCELLED)}>Отменить назначение</Button></>}
    {writable&&a.status===AppointmentStatus.RESERVED&&(!a.workOrderId||work.data?.status===WorkStatus.COMPLETED)&&
      <Button disabled={busy} onClick={()=>finish(AppointmentStatus.FINISHED)}>Закрыть назначение</Button>}
    <Card title="История назначений"><QueryNotice query={history}/>
      {history.data?.appointments.map(v=><p key={v.version.toString()}>v{v.version.toString()} · {appointmentStatus(v.status)} · {v.reservation?.memberIdentity} · {windowText(v)}</p>)}
      <Paging busy={history.busy} next={history.data?.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(history.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
  </>;
}
function WorkDetail({work:w,appointments,current,admin,identity,profiles,skills,mutation,refresh}:{work:WorkOrder;appointments:AppointmentQuery;current:boolean;admin:boolean;identity:string;profiles:ResourceProfile[];skills:SupportSkill[];mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const [cursor,setCursor]=useState("");const [partId,setPartId]=useState(newId);
  const [partProduct,setPartProduct]=useState("");
  const history=useQuery(useCallback((signal:AbortSignal)=>api.fieldWork.listWorkOrderHistory({workOrderId:w.workOrderId,page:{pageSize:25,pageToken:cursor}},{signal}),[w.workOrderId,w.version,cursor]));
  const products=useQuery(useCallback(loadProducts,[]));
  const assignmentConfirmed=!appointments.busy&&!appointments.error&&!appointments.stale;
  const appointment=assignmentConfirmed?appointments.data:undefined;
  const canWork=current&&assignmentConfirmed&&!!identity&&appointment?.reservation?.memberIdentity===identity&&w.status!==WorkStatus.CANCELLED&&w.status!==WorkStatus.COMPLETED;
  const busy=mutation.busy||mutation.pending;
  const submit=(make:()=>WorkAction,personal=true,after?:()=>void)=>void mutation.runIntent(()=>prepareMutation(api.fieldWork.performWorkOrder,{
    workOrderId:w.workOrderId,action:make(),precondition:{expectedVersion:w.version,idempotencyKey:mutation.key},
    ...(personal&&appointment?{expectedAppointmentVersion:appointment.version}:{})
  },"order/"+w.workOrderId),async()=>{after?.();await refresh();});
  const source=w.source;
  return <><Card title={w.title}><p>{workStatus(w.status)} · v{w.version.toString()} · территория {w.territory}</p><p>{w.instructions}</p>
    {source&&<><p>Клиент: <AccountName accountId={source.accountId}/> · исходная версия {source.accountVersion.toString()}</p>
      {source.supportCase&&<p><a href={serviceHref({caseId:source.supportCase.sourceId,accountId:source.accountId})}>Исходное обращение</a> · v{source.supportCase.version.toString()}</p>}
      {source.order&&<p><a href={ordersHref(source.accountId,source.order.sourceId)}>Исходный заказ</a> · v{source.order.version.toString()}</p>}
      {source.serviceInstance&&<p><a href={contractsHref(source.accountId)}>Сервисный экземпляр клиента</a> · {source.serviceInstance.sourceId} v{source.serviceInstance.version.toString()}</p>}
      {source.productRevisionId&&<p><a href="#catalog">Продукт в каталоге</a> · {products.data?.find(p=>p.versionId===source.productRevisionId)?.name??source.productRevisionId}</p>}</>}
    <p>Навыки: {w.requiredSkills.map(s=>(skills.find(k=>k.skillId===s.skillId)?.name??s.skillId)+" v"+s.skillVersion.toString()).join(", ")||"не требуются"}</p>
  </Card>
  <Card title="Диспетчеризация"><QueryNotice query={{...appointments,stale:false}}/>
    <Button variant="secondary" disabled={mutation.busy||appointments.busy} onClick={()=>void refresh().catch(()=>{})}>Обновить назначение и наряд</Button>
    {appointment?<AppointmentCard appointment={appointment}/>:assignmentConfirmed&&<p>Нет действующего назначения.</p>}
    {current&&admin&&w.status===WorkStatus.READY&&assignmentConfirmed&&!appointment&&<>
      <AppointmentEditor profiles={profiles} skills={skills} work={w} mutation={mutation} refresh={refresh}/>
      <Button disabled={busy} onClick={()=>submit(()=>({case:"cancel",value:true}),false)}>Отменить наряд</Button>
    </>}
    {canWork&&w.status===WorkStatus.READY&&<Button disabled={busy} onClick={()=>submit(()=>({case:"start",value:true}))}>Начать выполнение</Button>}
  </Card>
  <Card title="Выполнение"><p>Только подписанный назначенный техник может выполнять шаги. Назначение подтверждается сервером.</p>
    {w.checklist.length===0&&<p>Проверочные шаги не заданы.</p>}
    {w.checklist.map(c=><p key={c.itemId}><label><input type="checkbox" checked={c.completed} disabled={!canWork||busy||w.status!==WorkStatus.IN_PROGRESS}
      onChange={e=>submit(()=>({case:"check",value:{itemId:c.itemId,completed:e.target.checked}}))}/>{c.title}</label></p>)}
    {canWork&&w.status===WorkStatus.IN_PROGRESS&&<form onChange={mutation.changed} onSubmit={e=>{const data=dataOf(e);submit(()=>({case:"complete",value:{summary:field(data,"summary"),evidenceReference:field(data,"evidence")}}));}}>
      <fieldset disabled={busy||w.checklist.some(c=>!c.completed)}><label>Результат<textarea name="summary" required maxLength={4000}/></label>
        <TextField label="Ссылка / номер подтверждающего отчёта" name="evidence" required maxLength={240}/>
        <Button type="submit">Завершить наряд</Button></fieldset></form>}
    {w.result&&<><h3>Подтверждённый результат</h3><p>{w.result.summary}</p><p>Источник: {w.result.evidenceReference} · {w.result.completedBy} · {dateText(w.result.completedAt)}</p>
      <p><a href={fieldWorkHref({tab:"schedule",appointmentId:w.result.appointmentId})}>Назначение результата</a> · версия {w.result.appointmentVersion.toString()}</p></>}
  </Card>
  <Card title="Запчасти и материалы"><QueryNotice query={products}/>
    <p>Запрос не означает фактическое списание. Внешний склад не подключён к этой операции.</p>
    {w.parts.map(p=><section key={p.partRequestId}><p>{products.data?.find(v=>v.versionId===p.catalogRevisionId)?.name??p.catalogRevisionId} · {p.quantityCoefficient.toString()} × 10^-{p.quantityScale} {p.unit} · {partStatus(p.outcome)}</p>
      {p.rejectionReason&&<p>Причина: {p.rejectionReason}</p>}
      {current&&admin&&p.outcome===PartOutcome.UNKNOWN&&<form onChange={mutation.changed} onSubmit={e=>{const data=dataOf(e);submit(()=>({case:"rejectPart",value:{partRequestId:p.partRequestId,reason:field(data,"reason")}}),false);}}>
        <fieldset disabled={busy}><TextField label="Причина внутреннего отказа" name="reason" required/><Button type="submit">Отклонить запрос</Button></fieldset></form>}
    </section>)}
    {canWork&&w.status===WorkStatus.IN_PROGRESS&&<form key={partId} onChange={mutation.changed} onSubmit={e=>{
      const data=dataOf(e);submit(()=>{
        const product=products.data?.find(p=>p.versionId===partProduct),coefficient=numberOrUnknown(field(data,"coefficient"));
        if(!product||coefficient===undefined||coefficient<=0n)throw Error("Выберите продукт и положительное количество");
        return {case:"requestPart",value:{partRequestId:partId,catalogRevisionId:product.versionId,quantityCoefficient:coefficient,
          quantityScale:boundedInt(field(data,"scale"),0,9,"Десятичные знаки"),unit:product.unit,outcome:PartOutcome.UNKNOWN}};
      },true,()=>{setPartId(newId());setPartProduct("");});
    }}><fieldset disabled={busy}><SelectField label="Материал из каталога" value={partProduct} required onChange={e=>setPartProduct(e.target.value)}><option value="">Выберите</option>{products.data?.map(p=><option key={p.versionId} value={p.versionId}>{p.name} · {p.unit}</option>)}</SelectField>
      <TextField label="Количество: целое значение" name="coefficient" inputMode="numeric" required/>
      <TextField label="Десятичные знаки (125 и 2 = 1,25)" name="scale" type="number" min="0" max="9" defaultValue="0" required/>
      <Button type="submit">Запросить материал</Button></fieldset></form>}
  </Card>
  <Card title="История наряда"><QueryNotice query={history}/>
    {history.data?.workOrders.map(v=><p key={v.version.toString()}>v{v.version.toString()} · {workStatus(v.status)} · шаги {v.checklist.filter(c=>c.completed).length}/{v.checklist.length} · запросы материалов {v.parts.length}</p>)}
    <Paging busy={history.busy} next={history.data?.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(history.data?.pageInfo?.nextPageToken??"")}/>
  </Card>
  </>;
}
