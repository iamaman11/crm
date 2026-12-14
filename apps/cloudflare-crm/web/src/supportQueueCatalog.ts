import type {SupportQueue} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";

export async function allQueues(signal:AbortSignal) {
  const queues:SupportQueue[]=[];
  const seen=new Set<string>();
  let next="";
  do {
    const page=await api.support.listQueues({page:{pageSize:100,pageToken:next}},{signal});
    queues.push(...page.queues);
    next=page.pageInfo?.nextPageToken??"";
    if(next&&seen.has(next))throw Error("Повторный курсор очередей");
    if(next)seen.add(next);
  }while(next);
  return queues;
}
