import {useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {ContactPointKind} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {useMutation,prepareMutation,MutationNotice} from "./hooks";
import {PartyPicker,ContactPointPicker,PartyName} from "./Pickers";
import {contactHref} from "./routes";
import {WebChatCaseLink,WebChatReplyComposer} from "./WebChatReplies";
import {PhoneCaseLink,SmsReplyComposer} from "./SmsReplies";

type Props={channel:"webChat"|"phone";threadId:string;version:bigint;participant:string;partyId:string|undefined;contactPointId:string|undefined;caseId:string|undefined;smsAllowed?:boolean;webChatAllowed?:boolean;admin:boolean;refresh:()=>Promise<unknown>};
export function GroupParticipantLink({channel,threadId,version,participant,partyId,contactPointId,caseId,smsAllowed,webChatAllowed,admin,refresh}:Props){
  const [party,setParty]=useState("");
  const [contact,setContact]=useState("");
  const mutation=useMutation({storageKey:"crm.group.link.v1:"+channel+":"+threadId+":"+encodeURIComponent(participant),readOnlyRecovery:true,refresh,
    lookup:async({resourceId,key},signal)=>{
      const result=channel==="webChat"?await api.webChat.getWebChatMutationReceipt({idempotencyKey:key},{signal}):await api.phoneChannels.getPhoneMutationReceipt({idempotencyKey:key},{signal});
      return result.resourceId===resourceId?result.confirmedMutation:undefined;
    }});
  return <section aria-label={"Участник "+participant}>
    <p>Участник: {participant}</p>
    {partyId&&contactPointId?<p><PartyName partyId={partyId}/> · <a href={contactHref(contactPointId,partyId)}>Связанный контакт</a></p>:<>
      <p>Не связан с клиентом CRM.</p>
      {admin&&<details><summary>Связать участника</summary>
        <PartyPicker label="Участник CRM" value={party} onSelect={value=>{setParty(value);setContact("");mutation.changed();}}/>
        <ContactPointPicker key={party} partyId={party} kind={channel==="phone"?ContactPointKind.PHONE:ContactPointKind.MESSAGING} verifiedOnly required onSelect={value=>{setContact(value);mutation.changed();}}/>
        <Button disabled={!party||!contact||mutation.busy||mutation.pending} onClick={()=>{
          void mutation.runIntent(()=>{
            const input={threadId,partyId:party,contactPointId:contact,participantSourceId:participant,precondition:{idempotencyKey:mutation.key,expectedVersion:version}};
            return channel==="webChat"?prepareMutation((value:Parameters<typeof api.webChat.linkWebChatParticipant>[0])=>api.webChat.linkWebChatParticipant(value),input,threadId):
              prepareMutation((value:Parameters<typeof api.phoneChannels.linkPhoneParticipant>[0])=>api.phoneChannels.linkPhoneParticipant(value),input,threadId);
          },refresh);
        }}>Подтвердить связь</Button>
      </details>}
    </>}
    {partyId&&contactPointId&&(channel==="webChat"?<WebChatCaseLink thread={{threadId,version,partyId,...(caseId?{caseId}:{})}} participant={participant} admin={admin} refresh={refresh}/>:
      <PhoneCaseLink thread={{threadId,version,partyId,...(caseId?{caseId}:{})}} participant={participant} admin={admin} refresh={refresh}/>)}
    {smsAllowed!==undefined&&partyId&&contactPointId&&<SmsReplyComposer thread={{threadId,version,canQueueSmsReply:smsAllowed}} participant={participant} refresh={refresh}/>}
    {webChatAllowed!==undefined&&partyId&&contactPointId&&<WebChatReplyComposer thread={{threadId,version,canQueueReply:webChatAllowed}} participant={participant} refresh={refresh}/>}
    <MutationNotice state={mutation}/>
  </section>;
}
