import {useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import type {Deal,SalesPipeline} from "@ultimate-crm/client/cloudflare";
import {DealStatus,PipelineStageBackwardMode,PipelineStageForwardMode} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {dealHref} from "./routes";
import {MAX_BULK_SELECTION,useOwnerBulk} from "./ownerBulk";

type Move={kind:"move";pipelineId:string;targetStageId:string;ordinal:number;catalogVersion:bigint;reason:string;
  checklists:Readonly<Record<string,readonly string[]>>};
type Stage=SalesPipeline["stages"][number];

function sourceStage(pipeline:SalesPipeline,deal:Deal):Stage|undefined {
  return deal.stage?.pipelineId===pipeline.pipelineId
    ?pipeline.stages.find(stage=>stage.stageId===deal.stage?.stageId):undefined;
}
function allowed(pipeline:SalesPipeline,deal:Deal,target:Stage):boolean {
  const source=sourceStage(pipeline,deal);
  if(pipeline.archived||target.archived||!source||deal.status!==DealStatus.OPEN)return false;
  return target.ordinal>source.ordinal&&(source.rules?.forwardMode!==PipelineStageForwardMode.NEXT_ACTIVE||
    pipeline.stages.find(stage=>!stage.archived&&stage.ordinal>source.ordinal)?.stageId===target.stageId)||
    target.ordinal<source.ordinal&&source.rules?.backwardMode===PipelineStageBackwardMode.WITH_REASON;
}
function needsReason(pipeline:SalesPipeline,deal:Deal,target:Stage):boolean {
  const source=sourceStage(pipeline,deal);
  return !!source&&(target.ordinal<source.ordinal||
    (!!source.rules?.requireSkipReason&&pipeline.stages.some(stage=>!stage.archived&&stage.ordinal>source.ordinal&&stage.ordinal<target.ordinal)));
}

export function useSalesBulk(pipeline:SalesPipeline|undefined,blocked:boolean,refresh:()=>Promise<void>) {
  return useOwnerBulk<Deal,"move",Move>({
    storage:"crm.sales.bulk-stage.v1",kinds:["move"],idOf:deal=>deal.dealId,refresh,
    validate:(action,selected)=>{
      if(blocked)throw Error("Сначала завершите другую операцию со сделкой.");
      if(!selected.length)return; // A retry preserves the original exact command.
      const target=pipeline?.stages.find(stage=>stage.stageId===action.targetStageId);
      if(!pipeline||!target||pipeline.pipelineId!==action.pipelineId||pipeline.version!==action.catalogVersion||
        !selected.every(deal=>allowed(pipeline,deal,target)))throw Error("Проверьте доступный переход для всех выбранных сделок.");
      if(selected.some(deal=>needsReason(pipeline,deal,target))&&!action.reason)throw Error("Укажите причину перехода.");
      for(const deal of selected){
        const items=sourceStage(pipeline,deal)?.rules?.exitChecklist??[];
        if(items.some(item=>!action.checklists[deal.dealId]?.includes(item.itemId)))
          throw Error("Подтвердите обязательные пункты отдельно для каждой сделки.");
      }
    },
    execute:async(row,action,signal)=>{
      const items=action.checklists[row.resourceId]??[];
      const response=await api.deals.advanceStage({
        dealId:row.resourceId,targetStage:{pipelineId:action.pipelineId,stageId:action.targetStageId,ordinal:action.ordinal},
        targetStatus:DealStatus.OPEN,
        precondition:{expectedVersion:BigInt(row.version),idempotencyKey:row.key},
        ...(action.reason?{transitionReasonCode:action.reason}:{}),
        ...(items.length?{exitChecklist:{catalogVersion:action.catalogVersion,completedItemIds:[...items]}}:{})
      },{signal});
      return response.deal?.dealId===row.resourceId&&response.receipt
        ?{kind:"committed",receipt:response.receipt}:{kind:"unknown"};
    },
    lookup:async(row,signal)=>(await api.deals.getDeal({dealId:row.resourceId,receiptIdempotencyKey:row.key},{signal})).confirmedMutation
  });
}
const statusText={ready:"Не отправлена",unknown:"Результат не подтверждён",committed:"Этап изменён, подтверждено",
  unchanged:"Без изменений",rejected:"Отклонена"} as const;

export function SalesBulkPanel({batch,pipeline,blocked}:{batch:ReturnType<typeof useSalesBulk>;pipeline:SalesPipeline|undefined;blocked:boolean}) {
  const [targetId,setTargetId]=useState("");
  const [reason,setReason]=useState("");
  const [checked,setChecked]=useState<Record<string,string[]>>({});
  const available=pipeline&&!pipeline.archived?pipeline.stages.filter(stage=>!stage.archived&&batch.selected.length>0&&
    batch.selected.every(deal=>allowed(pipeline,deal,stage))):[];
  const target=available.find(stage=>stage.stageId===targetId);
  const requiredReason=!!pipeline&&!!target&&batch.selected.some(deal=>needsReason(pipeline,deal,target));
  const allChecked=!!pipeline&&batch.selected.every(deal=>(sourceStage(pipeline,deal)?.rules?.exitChecklist??[])
    .every(item=>checked[deal.dealId]?.includes(item.itemId)));
  const unknown=batch.rows.some(row=>row.status==="unknown");
  if(!pipeline&&!batch.locked&&!batch.selected.length)return null;
  return <section aria-label="Массовое перемещение сделок">
    <h2>Массовое перемещение сделок</h2>
    <p>Выберите до {MAX_BULK_SELECTION} открытых сделок в текущей воронке. Переход каждой проверяется владельцем сделки; закрытия не происходит.</p>
    {!batch.locked&&pipeline&&<>
      {batch.selected.length>0&&<>
        <SelectField label="Общий целевой этап" value={target?.stageId??""} onChange={event=>{setTargetId(event.target.value);setChecked({});}}>
          <option value="">Выберите допустимый этап для всех</option>
          {available.map(stage=><option key={stage.stageId} value={stage.stageId}>{stage.name}</option>)}
        </SelectField>
        {!available.length&&<p>Нет общего допустимого этапа. Исключите несовместимые сделки.</p>}
        <TextField label="Причина массового перехода" value={reason} onChange={event=>setReason(event.target.value)} required={requiredReason}/>
        <section aria-label="Предварительный просмотр перемещения">
          <h3>Выбрано: {batch.selected.length}</h3>
          <ul>{batch.selected.map(deal=><li key={deal.dealId}>
            <a href={dealHref(deal.dealId)}>{deal.name}</a> · версия {deal.version.toString()} ·
            {" "}{sourceStage(pipeline,deal)?.name??"Другой этап"} → {target?.name??"выберите этап"}
            {" "}<Button type="button" variant="secondary" onClick={()=>{batch.change(deal,false);setChecked(old=>{
              const next={...old};delete next[deal.dealId];return next;
            });}}>Исключить: {deal.name}</Button>
            {target&&(sourceStage(pipeline,deal)?.rules?.exitChecklist??[]).map(item=><p key={item.itemId}>
              <label><input type="checkbox" checked={checked[deal.dealId]?.includes(item.itemId)??false}
                onChange={event=>{const on=event.target.checked;setChecked(old=>({...old,[deal.dealId]:on
                  ?[...(old[deal.dealId]??[]),item.itemId]:(old[deal.dealId]??[]).filter(id=>id!==item.itemId)}));}}/>
                {" "}{item.label} — {deal.name}</label></p>)}
          </li>)}</ul>
        </section>
      </>}
      <Button type="button" disabled={blocked||!target||!batch.selected.length||!allChecked||(requiredReason&&!reason.trim())}
        onClick={()=>{if(!target)return;const checklists=Object.fromEntries(batch.selected.map(deal=>[deal.dealId,
          (sourceStage(pipeline,deal)?.rules?.exitChecklist??[]).filter(item=>checked[deal.dealId]?.includes(item.itemId)).map(item=>item.itemId)]));
          batch.start({kind:"move",pipelineId:pipeline.pipelineId,targetStageId:target.stageId,ordinal:target.ordinal,catalogVersion:pipeline.version,reason:reason.trim(),checklists});setChecked({});setReason("");setTargetId("");
        }}>Переместить выбранные сделки ({batch.selected.length})</Button>
    </>}
    {batch.notice&&<p role="alert">{batch.notice}</p>}
    {batch.unreadable&&<p role="alert">Отметки восстановления не читаются. Новая запись заблокирована.</p>}
    {batch.rows.length>0&&<ul aria-label="Результаты перемещения сделок">{batch.rows.map(row=><li key={row.key}>
      <a href={dealHref(row.resourceId)}>{row.resourceId}</a> — <strong>{statusText[row.status]}</strong>
      {row.requestId&&<> · Запрос: {row.requestId}</>}
      {batch.details[row.resourceId]&&<p>{batch.details[row.resourceId]}</p>}
    </li>)}</ul>}
    {unknown&&<p><Button type="button" disabled={blocked||batch.busy} onClick={batch.check}>Проверить квитанции перемещения</Button>{" "}
      {batch.live&&<Button type="button" variant="secondary" disabled={blocked||batch.busy} onClick={batch.retry}>Повторить неподтверждённые переходы</Button>}</p>}
    {batch.locked&&<Button type="button" variant="secondary" disabled={batch.busy} onClick={batch.clear}>Закрыть результаты перемещения</Button>}
  </section>;
}
