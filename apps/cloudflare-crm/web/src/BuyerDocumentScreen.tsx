import {useCallback,useState} from "react";
import {Button,PageHeader} from "@ultimate-crm/ui";
import {SignatureState,SignatureEvidenceOrigin} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {useQuery,QueryNotice} from "./hooks";

export const signatureLabels:Record<number,string>={
  [SignatureState.NOT_REQUESTED]:"Не запрошена",[SignatureState.REQUESTED]:"Запрошена",
  [SignatureState.PENDING]:"Ожидается",[SignatureState.CONFIRMED]:"Подтверждена свидетельством",
  [SignatureState.REJECTED]:"Отклонена",[SignatureState.EXPIRED]:"Истекла",
  [SignatureState.CANCELLED]:"Отменена",[SignatureState.UNKNOWN]:"Результат неизвестен"
};

export function BuyerDocumentScreen({deliveryId,documentVersion}:{deliveryId:string;documentVersion:bigint}){
  const read=useCallback((signal?:AbortSignal)=>api.documents.getBuyerDocument({deliveryId,documentVersion},
    {...(signal?{signal}:{}),headers:{"x-crm-document-delivery":deliveryId}}),[deliveryId,documentVersion]);
  const query=useQuery(read);
  const [downloading,setDownloading]=useState(false);
  const [error,setError]=useState("");
  const download=async()=>{
    setDownloading(true);setError("");
    try{
      const latest=await read();
      if(!latest.artifact)throw Error("Нет доступного оригинала");
      const artifact=latest.artifact;
      const bytes=new Uint8Array(artifact.content);
      const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
      if(digest!==artifact.sha256)throw Error("Хеш оригинала не совпадает");
      const url=URL.createObjectURL(new Blob([bytes],{type:artifact.mediaType}));
      try{const a=document.createElement("a");a.href=url;a.download=artifact.filename;a.click();}
      finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
    }catch{setError("Оригинал недоступен. Обновите страницу для проверки прав.");await query.reload().catch(()=>{});}
    finally{setDownloading(false);}
  };
  const data=query.data;
  return <main aria-label="Документ покупателя">
    <PageHeader title="Коммерческий документ"/>
    <QueryNotice query={query}/>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить</Button>
    {data?.artifact&&!query.stale&&<section>
      <p>{data.artifact.filename} · версия {documentVersion.toString()}</p>
      <p>SHA-256: {data.artifact.sha256}</p>
      <p>Подпись: {signatureLabels[data.signatureState]??"Нет сведений"}</p>
      {data.evidenceOrigin===SignatureEvidenceOrigin.MANUAL&&<p>Источник свидетельства: ручная запись, не проверка провайдера.</p>}
      {data.evidenceOrigin===SignatureEvidenceOrigin.FIXTURE&&<p>Тестовое свидетельство, не реальная подпись.</p>}
      <iframe title="Предпросмотр документа" sandbox="" srcDoc={new TextDecoder().decode(data.artifact.content)} style={{width:"100%",minHeight:"420px",border:0}}/>
      <Button disabled={downloading} onClick={()=>void download()}>Скачать оригинал HTML</Button>
    </section>}
    {error&&<p role="alert">{error}</p>}
  </main>;
}
