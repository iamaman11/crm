//! Reusable text and literal recipient preview for human composition.
//! No executable expressions or send.
use super::{access::Actor, bind, telegram_messages};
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
fn number(value: i64) -> JsValue {
    j(&value.to_string())
}
fn optional(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, j)
}
fn db(env: &Env) -> Result<D1Database> {
    env.d1("DB").map_err(|_| Error::Storage)
}
fn statement(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<D1PreparedStatement> {
    bind(db, sql, values).map_err(|_| Error::Storage)
}
fn id(value: &str) -> Result<()> {
    if value.trim() != value
        || value.contains('/')
        || value.contains(':')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(Error::Invalid);
    }
    crm_module_sdk::RecordId::try_new(value.to_owned()).map_err(|_| Error::Invalid)?;
    Ok(())
}
async fn human_admin(db: &D1Database, actor: &Actor) -> Result<()> {
    if actor.role != "admin" || actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    if statement(
        db,
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
        &[j(&actor.tenant), j(&actor.identity)],
    )?
    .first::<String>(Some("email"))
    .await
    .map_err(|_| Error::Storage)?
    .is_none()
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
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
    statement(db,"SELECT r.resource_id,r.original_request_id,r.command_digest,CAST(r.resource_version AS TEXT) version \
       FROM crm_message_composition_receipts r JOIN crm_users u ON u.tenant_id=r.tenant AND u.email=r.actor_identity \
       WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idem_key=?3 AND u.active=1 AND u.email NOT LIKE 'service:%'",
       &[j(&actor.tenant),j(&actor.identity),j(key)])?.first::<Receipt>(None).await.map_err(|_|Error::Storage)
}
pub(super) async fn recover(env: &Env, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    if !(8..=120).contains(&key.len()) {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human(&db, actor).await?;
    receipt(&db, actor, key).await
}
async fn commit(
    db: &D1Database,
    op: &Mutation<'_>,
    digest: &str,
    stmt: D1PreparedStatement,
) -> Result<Receipt> {
    if let Some(saved) = receipt(db, op.actor, op.key).await? {
        return saved.check(digest);
    }
    let outcome = stmt.run().await;
    if let Some(saved) = receipt(db, op.actor, op.key)
        .await
        .map_err(|_| Error::Unconfirmed)?
    {
        return saved.check(digest);
    }
    match outcome {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}
fn digest(fields: &[&str]) -> String {
    telegram_messages::stable_id("message-composition-command", fields)
}

async fn human(db: &D1Database, actor: &Actor) -> Result<()> {
    if actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    if statement(
        db,
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1",
        &[j(&actor.tenant), j(&actor.identity)],
    )?
    .first::<String>(Some("email"))
    .await
    .map_err(|_| Error::Storage)?
    .is_none()
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Channel {
    Telegram,
    Email,
    WebChat,
    Sms,
}
impl Channel {
    pub fn name(self) -> &'static str {
        match self {
            Self::Telegram => "telegram",
            Self::Email => "email",
            Self::WebChat => "web_chat",
            Self::Sms => "sms",
        }
    }
    fn limit(self) -> usize {
        match self {
            Self::Telegram => 4096,
            Self::Email => 65536,
            Self::WebChat => 16000,
            Self::Sms => 1600,
        }
    }
}
fn locale(value: &str) -> Result<()> {
    // Canonical language[-Script][-REGION] subset of BCP 47, explicit
    // locale selection; no inferred language or silent fallback.
    let mut parts = value.split('-');
    let language = parts.next().unwrap_or_default();
    if !(2..=3).contains(&language.len()) || !language.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err(Error::Invalid);
    }
    let mut script = false;
    let mut region = false;
    for part in parts {
        if !script
            && !region
            && part.len() == 4
            && part.as_bytes()[0].is_ascii_uppercase()
            && part.as_bytes()[1..].iter().all(u8::is_ascii_lowercase)
        {
            script = true;
        } else if !region
            && ((part.len() == 2 && part.bytes().all(|b| b.is_ascii_uppercase()))
                || (part.len() == 3 && part.bytes().all(|b| b.is_ascii_digit())))
        {
            region = true;
        } else {
            return Err(Error::Invalid);
        }
    }
    Ok(())
}
fn valid_text(text: &str, limit: usize, allow_empty: bool) -> bool {
    (allow_empty || !text.trim().is_empty())
        && text.chars().count() <= limit
        && text.len() <= 65536
        && !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
}
pub(super) struct TemplateInput {
    pub template_id: String,
    pub channel: Channel,
    pub locale: String,
    pub title: String,
    pub subject: Option<String>,
    pub body: String,
    pub enabled: bool,
    pub expected: Option<i64>,
}
pub(super) async fn save_template(
    env: &Env,
    op: &Mutation<'_>,
    input: TemplateInput,
) -> Result<Receipt> {
    id(&input.template_id)?;
    locale(&input.locale)?;
    if input.title.trim() != input.title
        || !valid_text(&input.title, 120, false)
        || input.title.chars().any(char::is_control)
        || !valid_text(&input.body, input.channel.limit(), false)
        || input.subject.as_ref().is_some_and(|s| {
            input.channel != Channel::Email || s.len() > 998 || s.chars().any(char::is_control)
        })
        || input.expected.is_some_and(|v| v <= 0 || v == i64::MAX)
    {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let hash = digest(&[
        "template",
        &input.template_id,
        input.channel.name(),
        &input.locale,
        &input.title,
        if input.subject.is_some() {
            "subject"
        } else {
            "absent"
        },
        input.subject.as_deref().unwrap_or_default(),
        &input.body,
        if input.enabled { "enabled" } else { "disabled" },
        &input.expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    let enabled = if input.enabled { "1" } else { "0" };
    let values = [
        j(&op.actor.tenant),
        j(&input.template_id),
        j(input.channel.name()),
        j(&input.locale),
        j(&input.title),
        optional(input.subject.as_deref()),
        j(&input.body),
        j(enabled),
        j(&op.actor.identity),
        j(op.request_id),
        j(op.key),
        j(&hash),
    ];
    let stmt = if let Some(expected) = input.expected {
        let mut params = values.to_vec();
        params.push(number(expected));
        statement(
            &db,
            "UPDATE crm_message_templates SET title=?5,subject=?6,body=?7,enabled=CAST(?8 AS INTEGER),version=version+1,\
            actor_identity=?9,request_id=?10,idem_key=?11,command_digest=?12 WHERE tenant=?1 AND template_id=?2 \
            AND channel=?3 AND locale=?4 AND version=CAST(?13 AS INTEGER)",
            &params,
        )?
    } else {
        statement(
            &db,
            "INSERT INTO crm_message_templates(tenant,template_id,channel,locale,title,subject,body,enabled,version,actor_identity,request_id,idem_key,command_digest) \
            VALUES(?1,?2,?3,?4,?5,?6,?7,CAST(?8 AS INTEGER),1,?9,?10,?11,?12) ON CONFLICT DO NOTHING",
            &values,
        )?
    };
    commit(&db, op, &hash, stmt).await
}
#[derive(Deserialize)]
pub(super) struct Template {
    pub template_id: String,
    pub locale: String,
    pub title: String,
    pub subject: Option<String>,
    pub body: String,
    enabled: i64,
    version: String,
}
impl Template {
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
}
/// Read an exact retained edition. No reconstruction of overwritten text.
pub(super) async fn template_revision(
    db: &D1Database,
    tenant: &str,
    template_id: &str,
    channel: Channel,
    version: i64,
    include_disabled: bool,
) -> Result<Option<Template>> {
    id(template_id)?;
    if version <= 0 {
        return Err(Error::Invalid);
    }
    statement(db,"SELECT v.template_id,v.locale,v.title,v.subject,v.body,v.enabled,CAST(v.version AS TEXT) version FROM crm_message_template_versions v JOIN crm_message_templates t ON t.tenant=v.tenant AND t.template_id=v.template_id WHERE v.tenant=? AND v.template_id=? AND v.channel=? AND v.version=CAST(? AS INTEGER) AND ((v.enabled=1 AND t.enabled=1) OR ?=1)",
        &[j(tenant),j(template_id),j(channel.name()),number(version),JsValue::from_f64(if include_disabled {1.0} else {0.0})])?
        .first::<Template>(None).await.map_err(|_|Error::Storage)
}
pub(super) async fn get_template_revision(
    env: &Env,
    actor: &Actor,
    template_id: &str,
    channel: Channel,
    version: i64,
    preview: bool,
) -> Result<Option<Template>> {
    let db = db(env)?;
    human(&db, actor).await?;
    if actor.role == "admin" {
        human_admin(&db, actor).await?;
    }
    template_revision(
        &db,
        &actor.tenant,
        template_id,
        channel,
        version,
        actor.role == "admin" && !preview,
    )
    .await
}

const RECIPIENT_TOKEN: &str = "{{recipient_name|";

// One pass: neither an authored fallback nor the Party name is evaluated.
fn render_recipient(text: &str, name: Option<&str>) -> (String, bool) {
    let mut result = String::new();
    let mut rest = text;
    let mut used = false;
    while let Some((before, token)) = rest.split_once(RECIPIENT_TOKEN) {
        let Some((fallback, after)) = token.split_once("}}") else {
            break;
        };
        result.push_str(before);
        result.push_str(name.unwrap_or(fallback));
        used |= name.is_some();
        rest = after;
    }
    result.push_str(rest);
    (result, used)
}

pub(super) struct Preview {
    pub subject: Option<String>,
    pub body: String,
    pub recipient_name_used: bool,
}

pub(super) async fn preview_template(
    env: &Env,
    actor: &Actor,
    channel: Channel,
    template: &Template,
    party_id: &str,
) -> Result<Preview> {
    let db = db(env)?;
    human(&db, actor).await?;
    let name = if party_id.is_empty() {
        None
    } else {
        id(party_id)?;
        if let Some(party) = super::parties::stored(&db, &actor.tenant, party_id)
            .await
            .map_err(|_| Error::Storage)?
        {
            if super::parties::privacy_minimized(&db, &actor.tenant, party_id)
                .await
                .map_err(|_| Error::Storage)?
            {
                None
            } else {
                Some(party.display_name().to_owned())
            }
        } else {
            None
        }
    };
    let name = name
        .as_deref()
        .filter(|value| !value.trim().is_empty() && !value.chars().any(char::is_control));
    let (body, body_used) = render_recipient(&template.body, name);
    let (subject, subject_used) = template.subject.as_deref().map_or((None, false), |text| {
        let (rendered, used) = render_recipient(text, name);
        (Some(rendered), used)
    });
    if !valid_text(&body, channel.limit(), false)
        || subject
            .as_ref()
            .is_some_and(|s| s.len() > 998 || s.chars().any(char::is_control))
    {
        return Err(Error::Invalid);
    }
    Ok(Preview {
        subject,
        body,
        recipient_name_used: body_used || subject_used,
    })
}

pub(super) struct Page<T> {
    pub items: Vec<T>,
    pub next: String,
}
pub(super) async fn list_templates(
    env: &Env,
    actor: &Actor,
    channel: Channel,
    language: &str,
    include_disabled: bool,
    cursor: &str,
    size: u32,
) -> Result<Page<Template>> {
    locale(language)?;
    if !(1..=100).contains(&size) {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human(&db, actor).await?;
    if include_disabled {
        human_admin(&db, actor).await?;
    }
    let scope = telegram_messages::stable_id(
        "template-page",
        &[
            &actor.tenant,
            &actor.identity,
            channel.name(),
            language,
            if include_disabled { "all" } else { "active" },
        ],
    );
    let after = if cursor.is_empty() {
        ""
    } else {
        let (prefix, key) = cursor.split_once(':').ok_or(Error::Invalid)?;
        if prefix != scope {
            return Err(Error::Invalid);
        }
        id(key)?;
        key
    };
    let mut items=statement(&db,"SELECT t.template_id,t.locale,t.title,t.subject,t.body,t.enabled,CAST(t.version AS TEXT) version \
        FROM crm_message_templates t JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=?2 AND u.active=1 AND u.email NOT LIKE 'service:%' \
        WHERE t.tenant=?1 AND t.channel=?3 AND t.locale=?4 AND t.template_id>?5 AND (t.enabled=1 OR (?6=1 AND u.role='admin')) \
        ORDER BY t.template_id LIMIT ?7",&[j(&actor.tenant),j(&actor.identity),j(channel.name()),j(language),j(after),
        JsValue::from_f64(if include_disabled{1.0}else{0.0}),JsValue::from_f64(f64::from(size+1))])?.all().await.map_err(|_|Error::Storage)?
        .results::<Template>().map_err(|_|Error::Storage)?;
    let next = if items.len() > size as usize {
        items.truncate(size as usize);
        format!(
            "{scope}:{}",
            items.last().ok_or(Error::Storage)?.template_id
        )
    } else {
        String::new()
    };
    Ok(Page { items, next })
}
pub(super) fn signature_id(actor: &Actor, channel: Channel, language: &str) -> String {
    telegram_messages::stable_id(
        "signature",
        &[&actor.tenant, &actor.identity, channel.name(), language],
    )
}
pub(super) async fn set_signature(
    env: &Env,
    op: &Mutation<'_>,
    channel: Channel,
    language: &str,
    body: &str,
    enabled: bool,
    expected: Option<i64>,
) -> Result<Receipt> {
    locale(language)?;
    if !valid_text(body, 1000, !enabled) || expected.is_some_and(|v| v <= 0 || v == i64::MAX) {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human(&db, op.actor).await?;
    let key = signature_id(op.actor, channel, language);
    let hash = digest(&[
        "signature",
        &key,
        body,
        if enabled { "enabled" } else { "disabled" },
        &expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    let values = [
        j(&op.actor.tenant),
        j(&key),
        j(&op.actor.identity),
        j(channel.name()),
        j(language),
        j(body),
        j(if enabled { "1" } else { "0" }),
        j(op.request_id),
        j(op.key),
        j(&hash),
    ];
    let stmt = if let Some(expected) = expected {
        let mut params = values.to_vec();
        params.push(number(expected));
        statement(
            &db,
            "UPDATE crm_employee_signatures SET body=?6,enabled=CAST(?7 AS INTEGER),version=version+1,actor_identity=?3,\
            request_id=?8,idem_key=?9,command_digest=?10 WHERE tenant=?1 AND signature_id=?2 AND employee_identity=?3 AND channel=?4 AND locale=?5 AND version=CAST(?11 AS INTEGER)",
            &params,
        )?
    } else {
        statement(
            &db,
            "INSERT INTO crm_employee_signatures(tenant,signature_id,employee_identity,channel,locale,body,enabled,version,actor_identity,request_id,idem_key,command_digest) \
            VALUES(?1,?2,?3,?4,?5,?6,CAST(?7 AS INTEGER),1,?3,?8,?9,?10) ON CONFLICT DO NOTHING",
            &values,
        )?
    };
    commit(&db, op, &hash, stmt).await
}
#[derive(Deserialize)]
pub(super) struct Signature {
    pub body: String,
    enabled: i64,
    version: String,
}
impl Signature {
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
}
pub(super) async fn get_signature(
    env: &Env,
    actor: &Actor,
    channel: Channel,
    language: &str,
) -> Result<Option<Signature>> {
    locale(language)?;
    let db = db(env)?;
    human(&db, actor).await?;
    statement(&db,"SELECT s.body,s.enabled,CAST(s.version AS TEXT) version FROM crm_employee_signatures s \
        JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.employee_identity AND u.active=1 AND u.email NOT LIKE 'service:%' \
        WHERE s.tenant=?1 AND s.employee_identity=?2 AND s.channel=?3 AND s.locale=?4",
        &[j(&actor.tenant),j(&actor.identity),j(channel.name()),j(language)])?.first::<Signature>(None).await.map_err(|_|Error::Storage)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recipient_preview_is_literal_and_has_explicit_fallback() {
        let text = "Hello {{recipient_name|friend}} / {{recipient_name|guest}}";
        assert_eq!(
            render_recipient(text, None),
            ("Hello friend / guest".into(), false)
        );
        assert_eq!(
            render_recipient(text, Some("Ada")),
            ("Hello Ada / Ada".into(), true)
        );
        assert_eq!(
            render_recipient(
                "{{recipient_name|friend}}",
                Some("{{recipient_name|not evaluated}}")
            ),
            ("{{recipient_name|not evaluated}}".into(), true)
        );
        assert_eq!(
            render_recipient("x {{unknown}} {{recipient_name|unfinished", None),
            ("x {{unknown}} {{recipient_name|unfinished".into(), false)
        );
    }
    #[test]
    fn canonical_locale_and_text() {
        for value in ["ru", "en-US", "pl-PL", "zh-Hant-TW", "es-419"] {
            assert!(locale(value).is_ok());
        }
        for value in [
            "",
            "RU",
            "en_us",
            "en-us",
            "en-US-Latn",
            "en-US-US",
            "en-",
            "en-1234",
        ] {
            assert!(locale(value).is_err());
        }
        assert!(valid_text("Hello\nworld", 20, false));
        assert!(!valid_text("  ", 20, false));
        assert!(!valid_text("a\0b", 20, false));
        assert!(!valid_text(&"a".repeat(1601), 1600, false));
    }
}
