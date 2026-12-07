import {PartyExportJobStatus} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";

// Browser transport only: the server owns the exact canonical bytes.
export function downloadCsv(csv:Uint8Array,filename:string,mediaType="text/csv;charset=utf-8") {
  const url=URL.createObjectURL(new Blob([Uint8Array.from(csv)],{type:mediaType}));
  try {
    const link=document.createElement("a");
    link.href=url;link.download=filename;link.click();
  } finally {window.setTimeout(()=>URL.revokeObjectURL(url),0);}
}

export async function sha256Bytes(bytes:Uint8Array):Promise<Uint8Array>{
  const copy=bytes.slice();
  return new Uint8Array(await crypto.subtle.digest("SHA-256",copy.buffer as ArrayBuffer));
}
function hexDigest(bytes:Uint8Array):string {
  return Array.from(bytes,value=>value.toString(16).padStart(2,"0")).join("");
}

export const downloadExportJob=async(jobId:string)=>{
  const job=(await api.dataExport.getPartyExportJob({exportJobId:jobId})).exportJob;
  if(!job||job.status!==PartyExportJobStatus.COMPLETED||job.chunkCount===0)
    throw Error("Задание экспорта ещё не завершено.");
  const chunks:Uint8Array[]=[];
  for(let index=0;index<job.chunkCount;index++){
    const chunk=await api.dataExport.getPartyExportArtifactChunk({exportJobId:jobId,chunkIndex:index});
    if(chunk.chunkIndex!==index||hexDigest(await sha256Bytes(chunk.chunkBytes))!==hexDigest(chunk.chunkSha256))
      throw Error("Контрольная сумма части экспортного файла не совпадает.");
    chunks.push(chunk.chunkBytes);
  }
  const total=chunks.reduce((sum,chunk)=>sum+chunk.length,0);
  if(BigInt(total)!==job.sizeBytes)throw Error("Размер экспортного файла не совпадает со снимком задания.");
  const bytes=new Uint8Array(total);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  if(hexDigest(await sha256Bytes(bytes))!==job.contentSha256Hex)
    throw Error("Контрольная сумма экспортного файла не совпадает со снимком задания.");
  downloadCsv(bytes,"crm-parties-"+job.exportJobId+".csv");
};
