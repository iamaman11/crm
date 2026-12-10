//! Typed Campaign definition and membership.
use super::*;
use crate::marketing_campaigns as owner;
use crm_sales::campaign::{Budget,CampaignCohort,CampaignDefinition,CampaignStatus,CampaignVersion,EditionRef};
use proto::crm::sales::v2 as wire;
type Outcome<T>=std::result::Result<T,ConnectError>;
pub(super) struct MarketingCampaignV2Service{pub env:Arc<Env>,pub actor:access::Actor,pub request_id:String}
impl OwnedService for MarketingCampaignV2Service{const OWNER:&'static str=crm_sales::MODULE_ID;}
impl MarketingCampaignV2Service{
    fn db(&self)->Outcome<D1Database>{self.env.d1("DB").map_err(|_|ConnectError::unavailable("SALES_CAMPAIGN_STORAGE_UNAVAILABLE"))}
}
fn invalid()->ConnectError{ConnectError::invalid_argument("SALES_CAMPAIGN_INPUT_INVALID")}
fn edition(v:&wire::CampaignEditionRef)->EditionRef{EditionRef{id:v.id.clone(),version:v.version}}
fn edition_wire(v:EditionRef)->wire::CampaignEditionRef{wire::CampaignEditionRef{id:v.id,version:v.version,..Default::default()}}
fn definition(v:wire::CampaignDefinition)->Outcome<CampaignDefinition>{
    use wire::CampaignStatus as S;
    let status=if v.status==S::CAMPAIGN_STATUS_DRAFT{CampaignStatus::Draft}else if v.status==S::CAMPAIGN_STATUS_ACTIVE{CampaignStatus::Active}else if v.status==S::CAMPAIGN_STATUS_PAUSED{CampaignStatus::Paused}else if v.status==S::CAMPAIGN_STATUS_COMPLETED{CampaignStatus::Completed}else{return Err(invalid());};
    let segment=edition(v.segment.as_option().ok_or_else(invalid)?);
    let journey=v.journey.as_option().map(edition);
    let money=v.own_budget.as_option().ok_or_else(invalid)?;
    let budget=Budget{currency:money.currency_code.clone(),minor_units:money.minor_units};
    Ok(CampaignDefinition{campaign_id:v.campaign_id,name:v.name,goal:v.goal,parent_id:v.parent_id,segment,journey,status,budget,control_bps:v.control_basis_points,variant_name:v.treatment_name,suppressed_party_ids:v.suppressed_party_ids})
}
fn projection(v:CampaignVersion)->wire::MarketingCampaignVersion{
    use wire::{CampaignStatus as S,CampaignCohort as C};
    let d=v.definition;
    let definition=wire::CampaignDefinition{campaign_id:d.campaign_id,name:d.name,goal:d.goal,parent_id:d.parent_id,segment:Some(edition_wire(d.segment)).into(),journey:d.journey.map(edition_wire).into(),
        status:match d.status{CampaignStatus::Draft=>S::CAMPAIGN_STATUS_DRAFT,CampaignStatus::Active=>S::CAMPAIGN_STATUS_ACTIVE,CampaignStatus::Paused=>S::CAMPAIGN_STATUS_PAUSED,CampaignStatus::Completed=>S::CAMPAIGN_STATUS_COMPLETED}.into(),
        own_budget:Some(core_v2::ExactMoney{currency_code:d.budget.currency,minor_units:d.budget.minor_units,..Default::default()}).into(),control_basis_points:d.control_bps,treatment_name:d.variant_name,suppressed_party_ids:d.suppressed_party_ids,..Default::default()};
    wire::MarketingCampaignVersion{definition:Some(definition).into(),version:v.version,members:v.members.into_iter().map(|m|wire::CampaignMember{account_id:m.source.account_id,account_version:m.source.account_version,party_id:m.source.party_id,
        cohort:match m.cohort{CampaignCohort::Control=>C::CAMPAIGN_COHORT_CONTROL,CampaignCohort::Treatment=>C::CAMPAIGN_COHORT_TREATMENT,CampaignCohort::Suppressed=>C::CAMPAIGN_COHORT_SUPPRESSED}.into(),..Default::default()}).collect(),..Default::default()}
}
impl wire::MarketingCampaignService for MarketingCampaignV2Service{
    #[worker::send]
    async fn publish_marketing_campaign(&self,_ctx:RequestContext,req:ServiceRequest<'_,wire::PublishMarketingCampaignRequest>)->ServiceResult<wire::PublishMarketingCampaignResponse>{
        let input=req.to_owned_message();let pre=input.precondition.as_option();
        let (key,expected)=wire_precondition(pre,pre.and_then(|p|p.expected_version).is_none())?;
        let d=definition(input.definition.as_option().cloned().ok_or_else(invalid)?)?;
        let saved=owner::publish(&self.db()?,owner::Mutation{actor:&self.actor,key:&key,request_id:&self.request_id},expected,d).await?;
        RpcResponse::ok(wire::PublishMarketingCampaignResponse{receipt:Some(core_v2::MutationReceipt{request_id:self.request_id.clone(),resource_version:saved.resource_version()?,replayed:saved.request_id!=self.request_id,original_request_id:Some(saved.request_id),..Default::default()}).into(),..Default::default()})
    }
    #[worker::send]
    async fn get_marketing_campaign(&self,_ctx:RequestContext,req:ServiceRequest<'_,wire::GetMarketingCampaignRequest>)->ServiceResult<wire::GetMarketingCampaignResponse>{
        let input=req.to_owned_message();let db=self.db()?;
        let v=owner::get(&db,&self.actor.tenant,&input.campaign_id,input.version).await?.ok_or_else(||ConnectError::not_found("SALES_CAMPAIGN_NOT_FOUND"))?;
        let mut evidence=None;
        if let Some(key)=input.receipt_idempotency_key && let Some(s)=owner::receipt(&db,&self.actor.tenant,&key).await? && s.campaign_id==input.campaign_id{
            evidence=Some(core_v2::MutationCommitEvidence{request_id:self.request_id.clone(),resource_version:s.resource_version()?,original_request_id:s.request_id,..Default::default()});
        }
        RpcResponse::ok(wire::GetMarketingCampaignResponse{campaign:Some(projection(v)).into(),confirmed_mutation:evidence.into(),..Default::default()})
    }
    #[worker::send]
    async fn list_marketing_campaigns(&self,_ctx:RequestContext,req:ServiceRequest<'_,wire::ListMarketingCampaignsRequest>)->ServiceResult<wire::ListMarketingCampaignsResponse>{
        let input=req.to_owned_message();let (cursor,size)=input.page.as_option().map_or(("",25),|p|(p.page_token.as_str(),if p.page_size==0{25}else{p.page_size}));
        let (v,next)=owner::list(&self.db()?,&self.actor.tenant,input.campaign_id.as_deref(),cursor,size).await?;
        RpcResponse::ok(wire::ListMarketingCampaignsResponse{campaigns:v.into_iter().map(projection).collect(),page_info:Some(core_v2::PageInfo{next_page_token:next,..Default::default()}).into(),..Default::default()})
    }
}
