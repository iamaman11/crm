//! Original Sales campaign editions, pinned to retained source versions.
use super::{access::Actor,bind,marketing_segments,now_nanos,sales_cadences};
use connectrpc::ConnectError;
use crm_sales::campaign::{Budget,CampaignDefinition,CampaignVersion};
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;
type Result<T>=std::result::Result<T,ConnectError>;
fn storage()->ConnectError{ConnectError::unavailable("SALES_CAMPAIGN_STORAGE_UNAVAILABLE")}
fn invalid()->ConnectError{ConnectError::invalid_argument("SALES_CAMPAIGN_INPUT_INVALID")}
fn conflict()->ConnectError{ConnectError::aborted("SALES_CAMPAIGN_VERSION_CONFLICT")}
fn missing()->ConnectError{ConnectError::not_found("SALES_CAMPAIGN_NOT_FOUND")}
fn j(v:&str)->JsValue{JsValue::from_str(v)}
fn n(v:i64)->JsValue{j(&v.to_string())}
fn opt(v:Option<&str>)->JsValue{v.map_or(JsValue::NULL,j)}
fn id(v:&str)->Result<()>{
    crm_module_sdk::RecordId::try_new(v).map_err(|_|invalid())?;
    if v!=v.trim()||v.contains(['/','\\','%',':'])||v.chars().any(char::is_control){return Err(invalid());}Ok(())
}
fn hash<T:Serialize>(v:&T)->Result<String>{Ok(format!("{:x}",Sha256::digest(serde_json::to_vec(v).map_err(|_|invalid())?)))}
pub(super) struct Mutation<'a>{pub actor:&'a Actor,pub key:&'a str,pub request_id:&'a str}
fn admin(actor:&Actor)->Result<()>{
    if actor.role!="admin"||actor.identity.starts_with("service:"){return Err(ConnectError::permission_denied("SALES_CAMPAIGN_WRITE_REQUIRED"));}Ok(())
}
#[derive(Deserialize)]
pub(super) struct Saved{pub campaign_id:String,pub version:String,pub request_id:String,command_digest:String}
impl Saved{
    pub fn resource_version(&self)->Result<i64>{self.version.parse().map_err(|_|storage())}
    fn check(self,d:&str)->Result<Self>{if self.command_digest==d{Ok(self)}else{Err(conflict())}}
}
pub(super) async fn receipt(db:&D1Database,tenant:&str,key:&str)->Result<Option<Saved>>{
    bind(db,"SELECT campaign_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_sales_marketing_campaigns WHERE tenant=? AND idem_key=?",&[j(tenant),j(key)]).map_err(|_|storage())?.first::<Saved>(None).await.map_err(|_|storage())
}
#[derive(Deserialize)]
struct Row{state:String}
impl Row{
    fn decode(self)->Result<CampaignVersion>{let v:CampaignVersion=serde_json::from_str(&self.state).map_err(|_|storage())?;v.validate().map_err(|_|storage())?;Ok(v)}
}
pub(super) async fn get(db:&D1Database,tenant:&str,campaign_id:&str,version:Option<i64>)->Result<Option<CampaignVersion>>{
    id(campaign_id)?;if version.is_some_and(|v|v<=0){return Err(invalid());}
    bind(db,"SELECT state FROM crm_sales_marketing_campaigns WHERE tenant=?1 AND campaign_id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1",&[j(tenant),j(campaign_id),version.map_or(JsValue::NULL,n)]).map_err(|_|storage())?.first::<Row>(None).await.map_err(|_|storage())?.map(Row::decode).transpose()
}
pub(super) async fn publish(db:&D1Database,op:Mutation<'_>,expected:Option<i64>,definition:CampaignDefinition)->Result<Saved>{
    admin(op.actor)?;
    let definition=definition.canonical().map_err(|e|ConnectError::invalid_argument(e.code))?;
    id(&definition.campaign_id)?;
    let tenant=&op.actor.tenant;let d=hash(&(&op.actor.identity,expected,&definition))?;
    if let Some(saved)=receipt(db,tenant,op.key).await?{return saved.check(&d);}
    let old=get(db,tenant,&definition.campaign_id,None).await?;
    if old.as_ref().map(|v|v.version)!=expected{return Err(conflict());}
    if let Some(parent)=&definition.parent_id && get(db,tenant,parent,None).await?.is_none(){return Err(missing());}
    let segment=marketing_segments::get(db,tenant,&definition.segment.id,Some(definition.segment.version)).await?.ok_or_else(missing)?;
    if let Some(journey)=&definition.journey && sales_cadences::get(db,tenant,&journey.id,Some(journey.version)).await?.is_none(){return Err(missing());}
    let value=CampaignVersion::publish(definition,old.as_ref(),expected,&segment).map_err(|e|ConnectError::invalid_argument(e.code))?;
    let state=serde_json::to_string(&value).map_err(|_|storage())?;let v=&value.definition;
    let write=bind(db,"INSERT INTO crm_sales_marketing_campaigns(tenant,campaign_id,version,parent_id,segment_id,segment_version,journey_id,journey_version,state,budget_currency,budget_minor,actor_identity,request_id,idem_key,command_digest) SELECT ?,?,CAST(? AS INTEGER),?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,?,CAST(? AS INTEGER),?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=?),0)=CAST(? AS INTEGER)",
        &[j(tenant),j(&v.campaign_id),n(value.version),opt(v.parent_id.as_deref()),j(&v.segment.id),n(v.segment.version),opt(v.journey.as_ref().map(|r|r.id.as_str())),v.journey.as_ref().map_or(JsValue::NULL,|r|n(r.version)),j(&state),j(&v.budget.currency),n(v.budget.minor_units),j(&op.actor.identity),j(op.request_id),j(op.key),j(&d),j(tenant),j(&v.campaign_id),n(expected.unwrap_or(0))]).map_err(|_|storage())?.run().await;
    if let Some(saved)=receipt(db,tenant,op.key).await?{return saved.check(&d);}
    if write.is_ok(){Err(conflict())}else{Err(ConnectError::unavailable("SALES_CAMPAIGN_PUBLISH_UNCONFIRMED"))}
}
pub(super) async fn list(db:&D1Database,tenant:&str,campaign:Option<&str>,cursor:&str,size:u32)->Result<(Vec<CampaignVersion>,String)>{
    if !(1..=100).contains(&size)||cursor.len()>180{return Err(invalid());}
    let (sql,values)=if let Some(campaign)=campaign{
        id(campaign)?;let after=if cursor.is_empty(){0}else{cursor.parse::<i64>().map_err(|_|invalid())?};
        if after<0{return Err(invalid());}
        ("SELECT state FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT ?",vec![j(tenant),j(campaign),n(after),JsValue::from_f64(f64::from(size+1))])
    }else{
        ("SELECT state FROM crm_sales_marketing_campaign_current WHERE tenant=? AND campaign_id>? ORDER BY campaign_id LIMIT ?",vec![j(tenant),j(cursor),JsValue::from_f64(f64::from(size+1))])
    };
    let mut values=bind(db,sql,&values).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<Row>().map_err(|_|storage())?.into_iter().map(Row::decode).collect::<Result<Vec<_>>>()?;
    let more=values.len()>size as usize;values.truncate(size as usize);
    let next=if more{values.last().map(|v|if campaign.is_some(){v.version.to_string()}else{v.definition.campaign_id.clone()}).unwrap_or_default()}else{String::new()};
    Ok((values,next))
}

#[derive(Serialize)]
pub(super) struct CostInput {
    pub campaign_id: String,
    pub source_system: String,
    pub source_record_id: String,
    pub amount: Budget,
    pub observed_at: i64,
}
#[derive(Deserialize)]
pub(super) struct Cost {
    pub campaign_id: String,
    pub campaign_version: String,
    pub source_system: String,
    pub source_record_id: String,
    pub currency: String,
    pub minor_units: String,
    pub observed_at: String,
    pub actor_identity: String,
    pub request_id: String,
    idem_key: String,
    command_digest: String,
}
const COST: &str = "campaign_id,CAST(campaign_version AS TEXT) campaign_version,source_system,source_record_id,currency,CAST(minor_units AS TEXT) minor_units,CAST(observed_at AS TEXT) observed_at,actor_identity,request_id,idem_key,command_digest";
impl Cost {
    pub fn amount(&self) -> Result<i64> {
        self.minor_units.parse().map_err(|_| storage())
    }
    pub fn observed_at(&self) -> Result<i64> {
        self.observed_at.parse().map_err(|_| storage())
    }
    pub fn campaign_version(&self) -> Result<i64> {
        self.campaign_version.parse().map_err(|_| storage())
    }
    pub fn confirms(&self, key: &str) -> bool {
        self.idem_key == key
    }
    fn check(self, d: &str) -> Result<Self> {
        if self.command_digest == d { Ok(self) } else { Err(conflict()) }
    }
}
pub(super) async fn get_cost(db:&D1Database,tenant:&str,source:&str,record:&str)->Result<Cost>{
    id(source)?;id(record)?;
    bind(db,&format!("SELECT {COST} FROM crm_sales_campaign_costs WHERE tenant=? AND source_system=? AND source_record_id=?"),&[j(tenant),j(source),j(record)]).map_err(|_|storage())?.first::<Cost>(None).await.map_err(|_|storage())?.ok_or_else(missing)
}
async fn cost_receipt(db:&D1Database,tenant:&str,key:&str)->Result<Option<Cost>>{
    bind(db,&format!("SELECT {COST} FROM crm_sales_campaign_costs WHERE tenant=? AND idem_key=?"),&[j(tenant),j(key)]).map_err(|_|storage())?.first::<Cost>(None).await.map_err(|_|storage())
}
pub(super) async fn record_cost(db:&D1Database,op:Mutation<'_>,input:CostInput)->Result<Cost>{
    admin(op.actor)?;
    for v in [&input.campaign_id,&input.source_system,&input.source_record_id]{id(v)?;}
    if input.observed_at<=0||input.observed_at>now_nanos(){return Err(invalid());}
    input.amount.validate().map_err(|e|ConnectError::invalid_argument(e.code))?;
    let tenant=&op.actor.tenant;
    let d=hash(&(&op.actor.identity,&input))?;
    if let Some(saved)=cost_receipt(db,tenant,op.key).await?{return saved.check(&d);}
    let campaign=get(db,tenant,&input.campaign_id,None).await?.ok_or_else(missing)?;
    let write=bind(db,"INSERT INTO crm_sales_campaign_costs(tenant,campaign_id,campaign_version,source_system,source_record_id,currency,minor_units,observed_at,actor_identity,request_id,idem_key,command_digest) VALUES(?,?,CAST(? AS INTEGER),?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,?,?) ON CONFLICT DO NOTHING",
        &[j(tenant),j(&input.campaign_id),n(campaign.version),j(&input.source_system),j(&input.source_record_id),j(&input.amount.currency),n(input.amount.minor_units),n(input.observed_at),j(&op.actor.identity),j(op.request_id),j(op.key),j(&d)]).map_err(|_|storage())?.run().await;
    if let Some(saved)=cost_receipt(db,tenant,op.key).await?{return saved.check(&d);}
    if write.is_ok(){Err(conflict())}else{Err(ConnectError::unavailable("SALES_CAMPAIGN_COST_UNCONFIRMED"))}
}
pub(super) async fn list_costs(db:&D1Database,tenant:&str,campaign:&str,cursor:&str,size:u32)->Result<(Vec<Cost>,String)>{
    id(campaign)?;
    if !(1..=100).contains(&size)||cursor.len()>370{return Err(invalid());}
    let (source,record)=if cursor.is_empty(){("","")}else{cursor.split_once(':').ok_or_else(invalid)?};
    if !cursor.is_empty(){id(source)?;id(record)?;}
    let mut values=bind(db,&format!("SELECT {COST} FROM crm_sales_campaign_costs WHERE tenant=?1 AND campaign_id=?2 AND (source_system>?3 OR (source_system=?3 AND source_record_id>?4)) ORDER BY source_system,source_record_id LIMIT ?5"),&[j(tenant),j(campaign),j(source),j(record),JsValue::from_f64(f64::from(size+1))]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<Cost>().map_err(|_|storage())?;
    let more=values.len()>size as usize;values.truncate(size as usize);
    let next=if more{values.last().map(|v|format!("{}:{}",v.source_system,v.source_record_id)).unwrap_or_default()}else{String::new()};
    Ok((values,next))
}
#[derive(Deserialize)]
pub(super) struct Total {
    pub currency_code:String,
    pub planned_minor_units:String,
    pub observed_minor_units:Option<String>,
    pub campaigns_with_budget:u32,
    pub campaigns_with_observation:u32,
    pub campaign_count:u32,
}
pub(super) async fn totals(db:&D1Database,tenant:&str,campaign:&str)->Result<Vec<Total>>{
    id(campaign)?;
    // Aggregate distinct descendant IDs and current budgets before joining
    // cost facts: never multiply a budget by its number of recorded costs.
    let values=bind(db,"WITH RECURSIVE tree(id) AS (SELECT campaign_id FROM crm_sales_marketing_campaign_current WHERE tenant=?1 AND campaign_id=?2 UNION SELECT c.campaign_id FROM crm_sales_marketing_campaign_current c JOIN tree t ON c.parent_id=t.id WHERE c.tenant=?1), plans AS (SELECT c.budget_currency currency,SUM(c.budget_minor) amount,COUNT(*) n FROM crm_sales_marketing_campaign_current c JOIN tree t ON t.id=c.campaign_id WHERE c.tenant=?1 GROUP BY c.budget_currency), actuals AS (SELECT c.currency,SUM(c.minor_units) amount,COUNT(DISTINCT c.campaign_id) n FROM crm_sales_campaign_costs c JOIN tree t ON t.id=c.campaign_id WHERE c.tenant=?1 GROUP BY c.currency), currencies AS (SELECT currency FROM plans UNION SELECT currency FROM actuals) SELECT k.currency currency_code,CAST(COALESCE(p.amount,0) AS TEXT) planned_minor_units,CAST(a.amount AS TEXT) observed_minor_units,COALESCE(p.n,0) campaigns_with_budget,COALESCE(a.n,0) campaigns_with_observation,(SELECT COUNT(*) FROM tree) campaign_count FROM currencies k LEFT JOIN plans p ON p.currency=k.currency LEFT JOIN actuals a ON a.currency=k.currency ORDER BY k.currency",&[j(tenant),j(campaign)]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<Total>().map_err(|_|storage())?;
    if values.is_empty(){return Err(missing());}
    Ok(values)
}
