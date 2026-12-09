#![forbid(unsafe_code)]

//! Commercial document circulation. Source owners remain authoritative;
//! this owner registers immutable representations, not sales or payment facts.
use base64::Engine as _;
use serde::{Deserialize, Serialize};

pub mod circulation;

pub const CRATE_NAME: &str = "crm-documents";
pub const MODULE_ID: &str = "crm.documents";
pub type DomainResult<T> = Result<T, &'static str>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Proposal,
    Order,
    Contract,
    PaymentRequest,
    FulfillmentAct,
    ContractAddendum,
}
impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Proposal => "proposal",
            Self::Order => "order",
            Self::Contract => "contract",
            Self::PaymentRequest => "payment_request",
            Self::FulfillmentAct => "fulfillment_act",
            Self::ContractAddendum => "contract_addendum",
        }
    }
    pub fn prefix(self) -> &'static str {
        match self {
            Self::Proposal => "QP",
            Self::Order => "OR",
            Self::Contract => "CT",
            Self::PaymentRequest => "INV",
            Self::FulfillmentAct => "ACT",
            Self::ContractAddendum => "ADD",
        }
    }
    pub fn title(self) -> &'static str {
        match self {
            Self::Proposal => "Коммерческое предложение",
            Self::Order => "Заказ",
            Self::Contract => "Договор",
            Self::PaymentRequest => "Счёт на оплату",
            Self::FulfillmentAct => "Акт исполнения заказа",
            Self::ContractAddendum => "Дополнительное соглашение",
        }
    }
    pub fn source_kind(self) -> SourceKind {
        match self {
            Self::Proposal => SourceKind::Quote,
            Self::Order | Self::PaymentRequest | Self::FulfillmentAct => SourceKind::Order,
            Self::Contract | Self::ContractAddendum => SourceKind::Contract,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Quote,
    Order,
    Contract,
}
impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Quote => "quote",
            Self::Order => "order",
            Self::Contract => "contract",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceRef {
    pub kind: SourceKind,
    pub id: String,
    pub version: i64,
    pub account_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartyDetails {
    pub name: String,
    pub address: String,
    pub registration: String,
    pub payment_details: String,
}
impl PartyDetails {
    pub fn validate(&self) -> DomainResult<()> {
        required(&self.name, 512)?;
        bounded(&self.address, 2000)?;
        bounded(&self.registration, 512)?;
        bounded(&self.payment_details, 2000)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Template {
    pub id: String,
    pub revision: i64,
    pub kind: Kind,
    pub title: String,
    pub issuer: PartyDetails,
    pub introduction: String,
    pub footer: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub compact_layout: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub logo_png_base64: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub accent_color: String,
}
fn is_false(value: &bool) -> bool {
    !*value
}
impl Template {
    pub fn validate(&self) -> DomainResult<()> {
        if !valid_id(&self.id) || self.revision < 1 {
            return Err("DOCUMENT_TEMPLATE_INVALID");
        }
        required(&self.title, 240)?;
        self.issuer.validate()?;
        if self.kind == Kind::PaymentRequest {
            required(&self.issuer.payment_details, 2000)?;
        }
        bounded(&self.introduction, 8000)?;
        bounded(&self.footer, 8000)?;
        if !self.accent_color.is_empty()
            && (self.accent_color.len() != 6
                || !self.accent_color.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("DOCUMENT_ACCENT_COLOR_INVALID");
        }
        validate_logo(&self.logo_png_base64)
    }
}

// A small embedded PNG, never a remote URL or executable SVG. The browser
// decodes the image; check the bounded payload and PNG header before storage.
fn validate_logo(value: &str) -> DomainResult<()> {
    if value.is_empty() {
        return Ok(());
    }
    if value.len() > 21848 {
        return Err("DOCUMENT_LOGO_INVALID");
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value)
        .map_err(|_| "DOCUMENT_LOGO_INVALID")?;
    if bytes.len() < 45
        || bytes.len() > 16384
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        || !bytes.ends_with(b"\x00\x00\x00\x00IEND\xaeB`\x82")
    {
        return Err("DOCUMENT_LOGO_INVALID");
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || width > 1024 || height == 0 || height > 512 {
        return Err("DOCUMENT_LOGO_INVALID");
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Line {
    pub name: String,
    pub details: String,
    pub quantity: String,
    pub unit_minor: i64,
    pub gross_minor: i64,
    pub discount_minor: i64,
    pub charges_minor: i64,
    pub total_minor: i64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Facts {
    pub source: SourceRef,
    pub buyer: PartyDetails,
    pub currency: String,
    pub precision: u32,
    pub lines: Vec<Line>,
    pub gross_minor: i64,
    pub discount_minor: i64,
    pub charges_minor: i64,
    pub total_minor: i64,
    pub source_terms: String,
}
impl Facts {
    pub fn validate(&self, kind: Kind) -> DomainResult<()> {
        if self.source.kind != kind.source_kind()
            || !valid_id(&self.source.id)
            || !valid_id(&self.source.account_id)
            || self.source.version < 1
            || self.currency.len() != 3
            || !self.currency.bytes().all(|b| b.is_ascii_uppercase())
            || self.precision > 4
            || self.lines.is_empty()
            || self.lines.len() > 100
        {
            return Err("DOCUMENT_SOURCE_INVALID");
        }
        self.buyer.validate()?;
        bounded(&self.source_terms, 250000)?;
        let mut totals = [0_i128; 4];
        for line in &self.lines {
            required(&line.name, 512)?;
            bounded(&line.details, 32000)?;
            required(&line.quantity, 64)?;
            if line.unit_minor < 0
                || line.gross_minor < 0
                || line.discount_minor < 0
                || line.discount_minor > line.gross_minor
                || line.charges_minor < 0
                || i128::from(line.gross_minor) - i128::from(line.discount_minor)
                    + i128::from(line.charges_minor)
                    != i128::from(line.total_minor)
            {
                return Err("DOCUMENT_SOURCE_MONEY_INVALID");
            }
            for (sum, value) in totals.iter_mut().zip([
                line.gross_minor,
                line.discount_minor,
                line.charges_minor,
                line.total_minor,
            ]) {
                *sum += i128::from(value);
            }
        }
        if totals
            != [
                i128::from(self.gross_minor),
                i128::from(self.discount_minor),
                i128::from(self.charges_minor),
                i128::from(self.total_minor),
            ]
        {
            return Err("DOCUMENT_SOURCE_TOTAL_MISMATCH");
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Draft,
    Issued,
    Void,
    Cancelled,
}
impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Issued => "issued",
            Self::Void => "void",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Document {
    pub id: String,
    pub version: i64,
    pub status: Status,
    pub template: Template,
    pub facts: Facts,
    /// Internal CRM-only note. Never included in the immutable issued artifact.
    pub note: String,
    pub replaces_id: Option<String>,
    pub sequence: Option<i64>,
    pub number: Option<String>,
    pub issued_at_ms: Option<i64>,
    pub void_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    pub issued_html: Option<String>,
}

impl Document {
    pub fn draft(
        id: String,
        template: Template,
        facts: Facts,
        note: String,
        replaces_id: Option<String>,
    ) -> DomainResult<Self> {
        if !valid_id(&id)
            || replaces_id
                .as_ref()
                .is_some_and(|v| !valid_id(v) || v == &id)
        {
            return Err("DOCUMENT_ID_INVALID");
        }
        template.validate()?;
        if template.archived {
            return Err("DOCUMENT_TEMPLATE_ARCHIVED");
        }
        facts.validate(template.kind)?;
        bounded(&note, 8000)?;
        Ok(Self {
            id,
            version: 1,
            status: Status::Draft,
            template,
            facts,
            note,
            replaces_id,
            sequence: None,
            number: None,
            issued_at_ms: None,
            void_reason: None,
            cancel_reason: None,
            issued_html: None,
        })
    }

    fn next_version(&self) -> DomainResult<i64> {
        self.version
            .checked_add(1)
            .ok_or("DOCUMENT_VERSION_OVERFLOW")
    }

    pub fn edit(&self, note: String) -> DomainResult<Self> {
        if self.status != Status::Draft {
            return Err("DOCUMENT_IMMUTABLE");
        }
        bounded(&note, 8000)?;
        let mut next = self.clone();
        next.version = self.next_version()?;
        next.note = note;
        Ok(next)
    }

    pub fn revise(&self, template: Template, facts: Facts, note: String) -> DomainResult<Self> {
        if self.status != Status::Draft {
            return Err("DOCUMENT_IMMUTABLE");
        }
        if template.kind != self.template.kind
            || facts.source.kind != self.facts.source.kind
            || facts.source.id != self.facts.source.id
            || facts.source.account_id != self.facts.source.account_id
            || facts.source.version < self.facts.source.version
        {
            return Err("DOCUMENT_DRAFT_IDENTITY_IMMUTABLE");
        }
        template.validate()?;
        if template.archived {
            return Err("DOCUMENT_TEMPLATE_ARCHIVED");
        }
        facts.validate(template.kind)?;
        let mut next = self.edit(note)?;
        next.template = template;
        next.facts = facts;
        Ok(next)
    }

    pub fn issue(&self, sequence: i64, now_ms: i64) -> DomainResult<Self> {
        if self.status != Status::Draft
            || sequence < 1
            || now_ms <= 0
            || now_ms.checked_mul(1_000_000).is_none()
        {
            return Err("DOCUMENT_ISSUE_DENIED");
        }
        self.template.validate()?;
        if self.template.archived {
            return Err("DOCUMENT_TEMPLATE_ARCHIVED");
        }
        self.facts.validate(self.template.kind)?;
        let mut next = self.clone();
        next.version = self.next_version()?;
        next.status = Status::Issued;
        next.sequence = Some(sequence);
        next.number = Some(format!("{}-{sequence:08}", self.template.kind.prefix()));
        next.issued_at_ms = Some(now_ms);
        next.issued_html = Some(next.render());
        Ok(next)
    }

    pub fn cancel(&self, reason: String) -> DomainResult<Self> {
        if self.status != Status::Draft {
            return Err("DOCUMENT_CANCEL_DENIED");
        }
        required(&reason, 2000)?;
        let mut next = self.clone();
        next.version = self.next_version()?;
        next.status = Status::Cancelled;
        next.cancel_reason = Some(reason);
        Ok(next)
    }

    pub fn void(&self, reason: String) -> DomainResult<Self> {
        if self.status != Status::Issued {
            return Err("DOCUMENT_VOID_DENIED");
        }
        required(&reason, 2000)?;
        let mut next = self.clone();
        next.version = self.next_version()?;
        next.status = Status::Void;
        next.void_reason = Some(reason);
        Ok(next)
    }

    // Render only escaped, bounded text and exact integer amounts. The
    // resulting issued bytes are persisted, never regenerated from live data.
    pub fn render(&self) -> String {
        let t = &self.template;
        let f = &self.facts;
        let mut html = String::from(
            "<!doctype html><html lang=\"ru\"><meta charset=\"utf-8\"><title>Документ CRM</title><style>body{font:14px system-ui,sans-serif;max-width:900px;margin:32px auto;padding:16px;color:#222}table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:8px;text-align:left}p{white-space:pre-wrap;overflow-wrap:anywhere}h1{font-size:24px}@page{size:A4;margin:16mm}thead{display:table-header-group}td{overflow-wrap:anywhere}h1,h2{break-after:avoid-page}@media print{body{margin:0;padding:0;max-width:none}tr{break-inside:avoid-page}}</style><body>",
        );
        if t.compact_layout {
            html.push_str(
                "<style>body{font-size:12px}th,td{padding:4px}h1{font-size:20px}</style>",
            );
        }
        if !t.accent_color.is_empty() {
            html.push_str(&format!(
                "<style>h1,h2{{color:#{}}}</style>",
                escape(&t.accent_color)
            ));
        }
        if !t.logo_png_base64.is_empty() {
            html.push_str(&format!(
                "<img alt=\"Логотип поставщика\" style=\"max-width:180px;max-height:90px;object-fit:contain\" src=\"data:image/png;base64,{}\">",
                escape(&t.logo_png_base64)
            ));
        }
        html.push_str(&format!(
            "<h1>{}</h1><p>{} · {}</p>",
            escape(t.kind.title()),
            escape(&t.title),
            escape(self.number.as_deref().unwrap_or("Черновик"))
        ));
        if let Some(at) = self.issued_at_ms {
            html.push_str(&format!(
                "<p>Дата выпуска (UTC): {}</p>",
                utc_date(at.saturating_mul(1_000_000))
            ));
        }
        if t.kind == Kind::PaymentRequest {
            html.push_str("<p>Счёт на оплату. Не подтверждает оплату и не является налоговой счёт-фактурой.</p>");
        }
        if t.kind == Kind::FulfillmentAct {
            html.push_str("<p>Отражает операторскую запись об исполнении в CRM. Источник и подтверждение указаны оператором и не проверены CRM. Не подтверждает внешнюю проверку, подпись или независимую приёмку покупателем.</p>");
        }
        if t.kind == Kind::ContractAddendum {
            html.push_str("<p>Отражает зарегистрированное изменение условий договора. Суммы приведены из исходного договора; документ не подтверждает подписание соглашения или изменение суммы.</p>");
        }
        for (label, party) in [("Поставщик", &t.issuer), ("Покупатель", &f.buyer)]
        {
            html.push_str(&format!(
                "<h2>{label}</h2><p>{}\n{}\n{}\n{}</p>",
                escape(&party.name),
                escape(&party.address),
                escape(&party.registration),
                escape(&party.payment_details)
            ));
        }
        html.push_str(&format!("<p>{}</p><table><thead><tr><th>Наименование</th><th>Количество</th><th>Цена</th><th>Скидка</th><th>Начисления</th><th>Итого</th></tr></thead><tbody>", escape(&t.introduction)));
        for l in &f.lines {
            html.push_str(&format!("<tr><td>{}<p>{}</p></td><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",escape(&l.name),escape(&l.details),escape(&l.quantity),format_minor(l.unit_minor,f.precision),format_minor(l.discount_minor,f.precision),format_minor(l.charges_minor,f.precision),format_minor(l.total_minor,f.precision)));
        }
        html.push_str(&format!("</tbody></table><h2>Итого: {} {}</h2><p>До скидок: {} · скидки: {} · начисления: {}</p><p>{}</p><p>{}</p><p>Источник: {} · версия {}. Шаблон: {} · редакция {}.</p></body></html>", format_minor(f.total_minor,f.precision),escape(&f.currency),format_minor(f.gross_minor,f.precision),format_minor(f.discount_minor,f.precision),format_minor(f.charges_minor,f.precision),escape(&f.source_terms),escape(&t.footer),escape(&f.source.id),f.source.version,escape(&t.id),t.revision));
        html
    }
}

pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value.len() <= 180
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
pub fn utc_date(unix_nanos: i64) -> String {
    let date = crm_core_contracts::UtcInstant::from_unix_nanos(unix_nanos).utc_date();
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}
fn bounded(value: &str, max: usize) -> DomainResult<()> {
    if value.len() > max
        || value
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err("DOCUMENT_TEXT_INVALID");
    }
    Ok(())
}
fn required(value: &str, max: usize) -> DomainResult<()> {
    bounded(value, max)?;
    if value.trim().is_empty() {
        return Err("DOCUMENT_TEXT_REQUIRED");
    }
    Ok(())
}
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
pub fn format_minor(value: i64, precision: u32) -> String {
    let factor = 10_i128.pow(precision.min(4));
    let magnitude = i128::from(value).abs();
    let sign = if value < 0 { "-" } else { "" };
    if precision == 0 {
        format!("{sign}{magnitude}")
    } else {
        format!(
            "{sign}{}.{:0width$}",
            magnitude / factor,
            magnitude % factor,
            width = precision.min(4) as usize
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn draft() -> Document {
        let party = PartyDetails {
            name: "<script>test</script>".into(),
            address: String::new(),
            registration: String::new(),
            payment_details: "Test bank details".into(),
        };
        Document::draft(
            "doc".into(),
            Template {
                id: "tpl".into(),
                revision: 1,
                kind: Kind::PaymentRequest,
                title: "Invoice".into(),
                issuer: party.clone(),
                introduction: String::new(),
                footer: String::new(),
                archived: false,
                compact_layout: false,
                logo_png_base64: String::new(),
                accent_color: String::new(),
            },
            Facts {
                source: SourceRef {
                    kind: SourceKind::Order,
                    id: "order".into(),
                    version: 2,
                    account_id: "account".into(),
                },
                buyer: party,
                currency: "PLN".into(),
                precision: 2,
                lines: vec![Line {
                    name: "Service".into(),
                    details: "Option A".into(),
                    quantity: "1".into(),
                    unit_minor: 12345,
                    gross_minor: 12345,
                    discount_minor: 345,
                    charges_minor: 100,
                    total_minor: 12100,
                }],
                gross_minor: 12345,
                discount_minor: 345,
                charges_minor: 100,
                total_minor: 12100,
                source_terms: String::new(),
            },
            "note".into(),
            None,
        )
        .unwrap()
    }
    #[test]
    fn issued_content_is_immutable_and_escaped() {
        let d = draft().edit("new note".into()).unwrap();
        let issued = d.issue(7, 1000).unwrap();
        assert_eq!(issued.number.as_deref(), Some("INV-00000007"));
        let html = issued.issued_html.as_ref().unwrap();
        assert!(html.contains("121.00 PLN"));
        assert!(html.contains("Option A"));
        assert!(html.contains("&lt;script&gt;"));
        assert!(!html.contains("<script>"));
        assert!(issued.edit("changed".into()).is_err());
        assert!(issued.issue(8, 2000).is_err());
        let voided = issued.void("correction".into()).unwrap();
        assert_eq!(voided.issued_html, issued.issued_html);
        assert_eq!(voided.number, issued.number);
        assert!(voided.void("again".into()).is_err());
    }
    #[test]
    fn revises_draft_without_changing_identity_or_history() {
        let d = draft();
        let mut facts = d.facts.clone();
        facts.source.version += 1;
        facts.buyer.address = "New address".into();
        let mut template = d.template.clone();
        template.revision += 1;
        let next = d.revise(template, facts, "Updated".into()).unwrap();
        assert_eq!(next.id, d.id);
        assert_eq!(next.version, 2);
        assert_eq!(next.facts.source.version, 3);
        assert_eq!(next.template.revision, 2);
        assert_eq!(d.facts.source.version, 2);
        assert!(
            next.revise(d.template.clone(), d.facts.clone(), String::new())
                .is_err()
        );
        let issued = next.issue(1, 1000).unwrap();
        assert!(
            issued
                .revise(next.template, next.facts, String::new())
                .is_err()
        );
    }
    #[test]
    fn cancelled_draft_is_terminal_and_unnumbered() {
        let d = draft();
        assert!(d.cancel(" ".into()).is_err());
        let cancelled = d.cancel("not required".into()).unwrap();
        assert_eq!(cancelled.status, Status::Cancelled);
        assert_eq!(cancelled.version, 2);
        assert!(cancelled.number.is_none());
        assert!(cancelled.issued_html.is_none());
        assert!(cancelled.issue(1, 1000).is_err());
        assert!(cancelled.edit("changed".into()).is_err());
        assert!(cancelled.void("wrong".into()).is_err());
        assert!(cancelled.cancel("again".into()).is_err());
        assert!(d.issue(1, 1000).unwrap().cancel("wrong".into()).is_err());
    }
    #[test]
    fn branding_is_bounded_and_pinned() {
        let d = draft();
        let mut template = d.template.clone();
        template.logo_png_base64 = "data:image/svg+xml,<svg/>".into();
        assert!(template.validate().is_err());
        let logo = concat!(
            "iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAFklEQVR4nGMU9yph",
            "IAUwkaR6VAORAABR+ADl/Zjm2AAAAABJRU5ErkJggg=="
        );
        template.logo_png_base64 = logo.into();
        template.accent_color = "red;".into();
        assert!(template.validate().is_err());
        template.accent_color = "174a74".into();
        let branded = d
            .revise(template, d.facts.clone(), String::new())
            .unwrap()
            .issue(1, 1000)
            .unwrap();
        let html = branded.issued_html.as_ref().unwrap();
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("color:#174a74"));
        assert_eq!(
            branded.void("correction".into()).unwrap().issued_html,
            branded.issued_html
        );
    }
    #[test]
    fn rejects_wrong_source_and_totals() {
        let mut d = draft();
        d.facts.total_minor += 1;
        assert!(d.issue(1, 1000).is_err());
        d.facts.total_minor -= 1;
        d.facts.source.kind = SourceKind::Quote;
        assert!(d.issue(1, 1000).is_err());
        assert_eq!(format_minor(i64::MAX, 2), "92233720368547758.07");
    }
}
