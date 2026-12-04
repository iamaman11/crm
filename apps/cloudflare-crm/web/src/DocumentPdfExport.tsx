import {useState} from "react";
import {Button} from "@ultimate-crm/ui";

export function DocumentPdfExport({content,filename,sha256}:{content:Uint8Array;filename:string;sha256:string}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const download=async()=>{
    setBusy(true);setError("");
    try{
      const {downloadDocumentPdf}=await import("./documentPdf");
      await downloadDocumentPdf(content,sha256,filename);
    }catch{setError("Не удалось создать PDF. Оригинал HTML доступен для скачивания.");}
    finally{setBusy(false);}
  };
  return <><Button type="button" variant="secondary" disabled={busy} onClick={()=>void download()}>{busy?"Подготовка PDF…":"Скачать PDF"}</Button>{error&&<p role="alert">{error}</p>}</>;
}
