import {useCallback,useState} from "react";
import {AccountStatus} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {AccountPageName} from "./Pickers";
import {useQuery,QueryNotice,Paging} from "./hooks";

// Read only the original Account owner's explicit associations. Multiple
// associations are legitimate; never infer a unique account from a name,
// contact, provider account ID or the first returned row.
export function PartyAccountLinks({partyId}:{partyId:string}){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.accounts.listAccounts({
    partyId,page:{pageSize:25,pageToken:cursor},search:"",
  },{signal}),[partyId,cursor]));
  const data=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  const next=data?.pageInfo?.nextPageToken??"";
  return <section aria-label="Связанные карточки клиентов">
    <p>Карточки клиентов, связанные с подтверждённым участником:</p>
    <QueryNotice query={query}/>
    {data&&data.accounts.length===0&&<p>Связанных карточек клиентов нет.</p>}
    {data&&data.accounts.length>0&&<ul>{data.accounts.map(account=><li key={account.accountId}>
      <AccountPageName accountId={account.accountId} name={account.name}/>
      {account.status===AccountStatus.INACTIVE?" · Неактивен":""}
    </li>)}</ul>}
    {(cursor||next)&&<Paging next={next} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(next)}/>}
  </section>;
}
