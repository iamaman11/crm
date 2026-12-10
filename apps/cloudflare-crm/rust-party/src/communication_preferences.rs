//! Contact preferences are owned by Communications, not a second Consent authority.
use super::{access::Actor, bind, telegram_messages};
use crm_communications::{
    ChannelPreference, ContactPreferences, ContactPurpose, DailyContactLimit, PreferenceDecision,
    PreferenceScope, QuietHours,
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, d1::D1PreparedStatement};

#[derive(Debug)]
pub(super) enum Error {
    Invalid,
    Forbidden,
    Conflict,
    Unconfirmed,
    Storage,
}
type Result<T> = std::result::Result<T, Error>;

fn j(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn opt(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, j)
}
fn db(env: &Env) -> Result<D1Database> {
    env.d1("DB").map_err(|_| Error::Storage)
}
fn stmt(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<D1PreparedStatement> {
    bind(db, sql, values).map_err(|_| Error::Storage)
}
async fn human(db: &D1Database, actor: &Actor, admin: bool) -> Result<()> {
    if actor.identity.starts_with("service:") || (admin && actor.role != "admin") {
        return Err(Error::Forbidden);
    }
    let sql = if admin {
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin'"
    } else {
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1"
    };
    if stmt(db, sql, &[j(&actor.tenant), j(&actor.identity)])?
        .first::<String>(Some("email"))
        .await
        .map_err(|_| Error::Storage)?
        .is_none()
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}
async fn require_party(db: &D1Database, actor: &Actor, party: &str) -> Result<()> {
    crm_module_sdk::RecordId::try_new(party.to_owned()).map_err(|_| Error::Invalid)?;
    if stmt(
        db,
        "SELECT id FROM crm_party_records WHERE tenant=? AND id=?",
        &[j(&actor.tenant), j(party)],
    )?
    .first::<String>(Some("id"))
    .await
    .map_err(|_| Error::Storage)?
    .is_none()
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) enum Channel {
    Telegram,
    Email,
    WebChat,
    Sms,
    Telephony,
}
impl Channel {
    pub fn name(self) -> &'static str {
        match self {
            Self::Telegram => "telegram",
            Self::Email => "email",
            Self::WebChat => "web_chat",
            Self::Sms => "sms",
            Self::Telephony => "telephony",
        }
    }
}
fn preference_name(mode: ChannelPreference) -> &'static str {
    match mode {
        ChannelPreference::NoPreference => "none",
        ChannelPreference::Preferred => "preferred",
        ChannelPreference::Avoid => "avoid",
    }
}
pub(super) fn preference_id(actor: &Actor, party: &str, channel: Channel) -> String {
    telegram_messages::stable_id(
        "contact-preference",
        &[&actor.tenant, party, channel.name()],
    )
}
pub(super) struct QuietInput {
    pub timezone: String,
    pub start: u32,
    pub end: u32,
}
impl QuietInput {
    fn validate(&self) -> Result<()> {
        QuietHours::try_new(
            &self.timezone,
            u16::try_from(self.start).map_err(|_| Error::Invalid)?,
            u16::try_from(self.end).map_err(|_| Error::Invalid)?,
        )
        .map_err(|_| Error::Invalid)?;
        Ok(())
    }
}
pub(super) struct SaveInput {
    pub party: String,
    pub channel: Channel,
    pub mode: ChannelPreference,
    pub include_support: bool,
    pub quiet: Option<QuietInput>,
    pub daily_limit: Option<u32>,
    pub expected: Option<i64>,
}
#[derive(Deserialize)]
pub(super) struct Receipt {
    pub resource_id: String,
    pub original_request_id: String,
    version: String,
    command_digest: String,
}
impl Receipt {
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
    fn check(self, digest: &str) -> Result<Self> {
        if self.command_digest == digest {
            Ok(self)
        } else {
            Err(Error::Conflict)
        }
    }
}
async fn receipt(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    stmt(db, "SELECT r.resource_id,r.original_request_id,r.command_digest,CAST(r.resource_version AS TEXT) version \
       FROM crm_contact_preference_receipts r JOIN crm_users u ON u.tenant_id=r.tenant AND u.email=r.actor_identity \
       WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idem_key=?3 AND u.active=1 AND u.email NOT LIKE 'service:%'",
       &[j(&actor.tenant),j(&actor.identity),j(key)])?.first::<Receipt>(None).await.map_err(|_|Error::Storage)
}
pub(super) async fn recover(env: &Env, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    if !(8..=120).contains(&key.len()) {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human(&db, actor, false).await?;
    receipt(&db, actor, key).await
}
pub(super) async fn save(
    env: &Env,
    actor: &Actor,
    key: &str,
    request_id: &str,
    input: SaveInput,
) -> Result<Receipt> {
    if input
        .expected
        .is_some_and(|version| version <= 0 || version == i64::MAX)
    {
        return Err(Error::Invalid);
    }
    if let Some(quiet) = &input.quiet {
        quiet.validate()?;
    }
    if let Some(limit) = input.daily_limit {
        DailyContactLimit::try_new(limit).map_err(|_| Error::Invalid)?;
    }
    let db = db(env)?;
    human(&db, actor, true).await?;
    require_party(&db, actor, &input.party).await?;
    let id = preference_id(actor, &input.party, input.channel);
    let zone = input.quiet.as_ref().map(|q| q.timezone.as_str());
    let start = input.quiet.as_ref().map(|q| q.start.to_string());
    let end = input.quiet.as_ref().map(|q| q.end.to_string());
    let limit = input.daily_limit.map(|n| n.to_string());
    let support = if input.include_support { "1" } else { "0" };
    let mode = preference_name(input.mode);
    let expected = input.expected.map(|v| v.to_string());
    let digest = telegram_messages::stable_id(
        "contact-preference-command",
        &[
            &id,
            mode,
            support,
            zone.unwrap_or_default(),
            start.as_deref().unwrap_or_default(),
            end.as_deref().unwrap_or_default(),
            limit.as_deref().unwrap_or_default(),
            expected.as_deref().unwrap_or_default(),
        ],
    );
    if let Some(saved) = receipt(&db, actor, key).await? {
        return saved.check(&digest);
    }
    let mut values = vec![
        j(&actor.tenant),
        j(&id),
        j(&input.party),
        j(input.channel.name()),
        j(mode),
        j(support),
        opt(zone),
        opt(start.as_deref()),
        opt(end.as_deref()),
        opt(limit.as_deref()),
        j(&actor.identity),
        j(request_id),
        j(key),
        j(&digest),
    ];
    let write = if let Some(expected) = expected {
        values.push(j(&expected));
        stmt(
            &db,
            "UPDATE crm_contact_preferences SET preference=?5,include_support=CAST(?6 AS INTEGER),timezone=?7,\
            quiet_start=CAST(?8 AS INTEGER),quiet_end=CAST(?9 AS INTEGER),daily_limit=CAST(?10 AS INTEGER),version=version+1,\
            actor_identity=?11,request_id=?12,idem_key=?13,command_digest=?14 WHERE tenant=?1 AND preference_id=?2 \
            AND party_id=?3 AND channel=?4 AND version=CAST(?15 AS INTEGER)",
            &values,
        )?
    } else {
        stmt(
            &db,
            "INSERT INTO crm_contact_preferences(tenant,preference_id,party_id,channel,preference,include_support,timezone,\
            quiet_start,quiet_end,daily_limit,version,actor_identity,request_id,idem_key,command_digest) \
            VALUES(?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),?7,CAST(?8 AS INTEGER),CAST(?9 AS INTEGER),CAST(?10 AS INTEGER),1,?11,?12,?13,?14) \
            ON CONFLICT DO NOTHING",
            &values,
        )?
    };
    let outcome = write.run().await;
    if let Some(saved) = receipt(&db, actor, key)
        .await
        .map_err(|_| Error::Unconfirmed)?
    {
        return saved.check(&digest);
    }
    match outcome {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}
#[derive(Deserialize)]
pub(super) struct Settings {
    preference: String,
    include_support: i32,
    timezone: Option<String>,
    quiet_start: Option<u32>,
    quiet_end: Option<u32>,
    daily_limit: Option<String>,
    version: String,
}
impl Settings {
    pub fn mode(&self) -> Result<ChannelPreference> {
        match self.preference.as_str() {
            "none" => Ok(ChannelPreference::NoPreference),
            "preferred" => Ok(ChannelPreference::Preferred),
            "avoid" => Ok(ChannelPreference::Avoid),
            _ => Err(Error::Storage),
        }
    }
    pub fn include_support(&self) -> Result<bool> {
        match self.include_support {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(Error::Storage),
        }
    }
    pub fn quiet(&self) -> Result<Option<QuietInput>> {
        match (&self.timezone, self.quiet_start, self.quiet_end) {
            (None, None, None) => Ok(None),
            (Some(zone), Some(start), Some(end)) => {
                let value = QuietInput {
                    timezone: zone.clone(),
                    start,
                    end,
                };
                value.validate().map_err(|_| Error::Storage)?;
                Ok(Some(value))
            }
            _ => Err(Error::Storage),
        }
    }
    pub fn daily_limit(&self) -> Result<Option<u32>> {
        self.daily_limit
            .as_ref()
            .map(|v| {
                v.parse::<u32>().map_err(|_| Error::Storage).and_then(|n| {
                    DailyContactLimit::try_new(n)
                        .map(|limit| limit.get())
                        .map_err(|_| Error::Storage)
                })
            })
            .transpose()
    }
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
}
pub(super) async fn get(
    env: &Env,
    actor: &Actor,
    party: &str,
    channel: Channel,
) -> Result<Option<Settings>> {
    let db = db(env)?;
    human(&db, actor, false).await?;
    require_party(&db, actor, party).await?;
    stmt(&db, "SELECT p.preference,p.include_support,p.timezone,p.quiet_start,p.quiet_end,CAST(p.daily_limit AS TEXT) daily_limit,\
       CAST(p.version AS TEXT) version FROM crm_contact_preferences p JOIN crm_users u ON u.tenant_id=p.tenant AND u.email=?4 \
       JOIN crm_party_records a ON a.tenant=p.tenant AND a.id=p.party_id \
       WHERE p.tenant=?1 AND p.party_id=?2 AND p.channel=?3 AND u.active=1 AND u.email NOT LIKE 'service:%'",
       &[j(&actor.tenant),j(party),j(channel.name()),j(&actor.identity)])?.first::<Settings>(None).await.map_err(|_| Error::Storage)
}

#[derive(Debug)]
pub(super) enum SupportError {
    Blocked(&'static str),
    Storage,
}
#[derive(Deserialize)]
struct SupportSettings {
    #[serde(flatten)]
    settings: Settings,
    checked_at: String,
    recent_starts: String,
}
/// Only a verified Party link supplied by the original owner reaches here.
/// Existing support replies remain unchanged unless the customer settings
/// explicitly include them. This is never a substitute for Consent.
pub(super) async fn check_support(
    db: &D1Database,
    tenant: &str,
    party: &str,
    channel: Channel,
) -> std::result::Result<(), SupportError> {
    let row=stmt(db,"SELECT preference,include_support,timezone,quiet_start,quiet_end,CAST(daily_limit AS TEXT) daily_limit,\
        CAST(version AS TEXT) version,CAST(checked_at AS TEXT) checked_at,CAST(recent_starts AS TEXT) recent_starts \
        FROM crm_contact_support_preferences WHERE tenant=? AND party_id=? AND channel=?",
        &[j(tenant),j(party),j(channel.name())]).map_err(|_|SupportError::Storage)?
        .first::<SupportSettings>(None).await.map_err(|_|SupportError::Storage)?;
    evaluate_settings(row, ContactPurpose::InboundSupportReply)
}

pub(super) async fn check_proactive_email(
    db: &D1Database,
    tenant: &str,
    party: &str,
) -> std::result::Result<(), SupportError> {
    let row=stmt(db,"SELECT preference,include_support,timezone,quiet_start,quiet_end,CAST(daily_limit AS TEXT) daily_limit,\n        CAST(version AS TEXT) version,CAST(checked_at AS TEXT) checked_at,CAST(recent_starts AS TEXT) recent_starts FROM crm_proactive_email_preferences WHERE tenant=? AND party_id=?",
        &[j(tenant),j(party)]).map_err(|_|SupportError::Storage)?
        .first::<SupportSettings>(None).await.map_err(|_|SupportError::Storage)?;
    evaluate_settings(row, ContactPurpose::ProactiveContact)
}

fn evaluate_settings(
    row: Option<SupportSettings>,
    purpose: ContactPurpose,
) -> std::result::Result<(), SupportError> {
    let Some(row) = row else {
        return Ok(());
    };
    let quiet_hours = row
        .settings
        .quiet()
        .map_err(|_| SupportError::Storage)?
        .map(|q| {
            QuietHours::try_new(
                &q.timezone,
                u16::try_from(q.start).map_err(|_| SupportError::Storage)?,
                u16::try_from(q.end).map_err(|_| SupportError::Storage)?,
            )
            .map_err(|_| SupportError::Storage)
        })
        .transpose()?;
    let daily_limit = row
        .settings
        .daily_limit()
        .map_err(|_| SupportError::Storage)?
        .map(|limit| DailyContactLimit::try_new(limit).map_err(|_| SupportError::Storage))
        .transpose()?;
    let rules = ContactPreferences {
        channel: row.settings.mode().map_err(|_| SupportError::Storage)?,
        scope: PreferenceScope::IncludeSupportReplies,
        quiet_hours,
        daily_limit,
    };
    let checked_at = row
        .checked_at
        .parse::<i64>()
        .map_err(|_| SupportError::Storage)?;
    let recent_starts = row
        .recent_starts
        .parse::<u64>()
        .map_err(|_| SupportError::Storage)?;
    let count = u32::try_from(recent_starts).unwrap_or(u32::MAX);
    // Evaluate the UTC minute covered by the SQL revision fence. Check both
    // endpoints so a rare sub-minute historical timezone transition cannot
    // admit an effect across a different local quiet-hours state.
    let minute = checked_at.div_euclid(60) * 60;
    for at in [minute, checked_at, minute + 59] {
        let decision = rules
            .evaluate(purpose, at, count)
            .map_err(|_| SupportError::Storage)?;
        match decision {
            PreferenceDecision::Unrestricted => {}
            PreferenceDecision::ChannelAvoided => {
                return Err(SupportError::Blocked(
                    "COMMUNICATIONS_PREFERENCE_CHANNEL_AVOIDED",
                ));
            }
            PreferenceDecision::QuietHours => {
                return Err(SupportError::Blocked(
                    "COMMUNICATIONS_PREFERENCE_QUIET_HOURS",
                ));
            }
            PreferenceDecision::FrequencyLimit => {
                return Err(SupportError::Blocked(
                    "COMMUNICATIONS_PREFERENCE_FREQUENCY_LIMIT",
                ));
            }
        }
    }
    Ok(())
}
