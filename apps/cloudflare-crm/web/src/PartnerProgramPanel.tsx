import {useCallback,useState} from "react";
import {Button,TextField} from "@ultimate-crm/ui";
import {api,dateText,timestamp} from "./api";
import {AccountPicker} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

function ProgramEditor({accountId}:{accountId:string}){
  const read=useQuery(useCallback(signal=>api.deals.getPartnerProgram({accountId},{signal}),[accountId]));
  const mutation=useMutation({
    storageKey:"crm.sales.partner-program.pending.v1:"+accountId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getPartnerProgram({accountId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await read.reload();}
  });
  const current=read.data?.program;
  const terms=current?.terms;
  const initialExpiry=terms?.certifiedUntil?new Date(Number(terms.certifiedUntil.seconds)*1000+terms.certifiedUntil.nanos/1e6):undefined;
  const localExpiry=initialExpiry?new Date(initialExpiry.getTime()-initialExpiry.getTimezoneOffset()*60000).toISOString().slice(0,16):"";
  return <>
    <QueryNotice query={read}/>
    {read.data&&<form key={current?.version.toString()??"new"} onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();
      const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const certifiedUntil=timestamp(String(data.get("expiry")??""));
        if(!certifiedUntil)throw Error("Укажите срок сертификации");
        return prepareMutation(api.deals.setPartnerProgram,{
          accountId,terms:{program:String(data.get("program")??"").trim(),tier:String(data.get("tier")??"").trim(),
            certificationReference:String(data.get("certification")??"").trim(),certifiedUntil,
            source:data.has("source"),influence:data.has("influence"),active:data.has("active"),referralPoints:Number(data.get("referralPoints")??0)},
          precondition:{idempotencyKey:mutation.key,...(current?{expectedVersion:current.version}:{})}
        },accountId);
      },async()=>{await read.reload();});
    }}>
      {current&&<p>Версия {current.version.toString()} · {current.actor} · {dateText(current.updatedAt)}</p>}
      <TextField name="program" label="Партнёрская программа" defaultValue={terms?.program??""} required/>
      <TextField name="tier" label="Уровень партнёра" defaultValue={terms?.tier??""} required/>
      <TextField name="certification" label="Основание сертификации" defaultValue={terms?.certificationReference??""} required/>
      <TextField name="expiry" label="Сертификация действует до" type="datetime-local" defaultValue={localExpiry} required/>
      <label><input type="checkbox" name="source" defaultChecked={terms?.source??true}/> Регистрация источника</label>
      <label><input type="checkbox" name="influence" defaultChecked={terms?.influence??true}/> Регистрация влияния</label>
      <label><input type="checkbox" name="active" defaultChecked={terms?.active??true}/> Участие действует</label>
      <TextField name="referralPoints" label="Баллы за выигрыш по принятому источнику (0 — отключено)" type="number" step={1} min={0} max={1000000} defaultValue={String(terms?.referralPoints??0)} required/>
      <p>Внутренние неденежные баллы. Не комиссия и не платёж.</p>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Сохранить участие в программе</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </>;
}

export function PartnerProgramPanel(){
  const [account,setAccount]=useState("");
  return <section aria-label="Партнёрские программы">
    <h4>Партнёрские программы</h4>
    <p>Внутреннее подтверждение сертификации. Изменение версии прекращает ранее выданные права регистрации.</p>
    <AccountPicker label="Организация для программы" value={account} onSelect={setAccount}/>
    {account&&<ProgramEditor key={account} accountId={account}/>}
  </section>;
}
