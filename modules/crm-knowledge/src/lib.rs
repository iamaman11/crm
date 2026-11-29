//! Authoritative Knowledge revision invariants.
use serde::{Deserialize, Serialize};

pub const MODULE_ID: &str = "crm.knowledge";
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Draft,
    InReview,
    Published,
    Retired,
}
impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::InReview => "in_review",
            Self::Published => "published",
            Self::Retired => "retired",
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Content {
    pub title: String,
    pub summary: String,
    pub body: String,
    pub category: String,
    pub tags: Vec<String>,
    pub source: String,
    pub expires_at: Option<i64>,
}
pub type DomainResult<T> = Result<T, &'static str>;
pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
pub fn valid_locale(value: &str) -> bool {
    let mut parts = value.split('-');
    let Some(language) = parts.next() else {
        return false;
    };
    value.len() <= 35
        && (2..=8).contains(&language.len())
        && language.bytes().all(|b| b.is_ascii_lowercase())
        && parts.all(|p| {
            (1..=8).contains(&p.len())
                && p.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}
impl Content {
    pub fn validate(&self, now: i64) -> DomainResult<()> {
        if self.title.trim().is_empty()
            || self.title.len() > 240
            || self.summary.len() > 2000
            || self.body.trim().is_empty()
            || self.body.len() > 100_000
            || self.category.len() > 120
            || self.source.len() > 2000
            || self.tags.len() > 30
            || self
                .tags
                .iter()
                .any(|t| t.trim().is_empty() || t.len() > 80 || t.trim() != t)
            || self
                .tags
                .iter()
                .enumerate()
                .any(|(i, t)| self.tags[..i].contains(t))
            || self
                .expires_at
                .is_some_and(|t| t <= now || t > 9_000_000_000_000_000)
        {
            return Err("KNOWLEDGE_CONTENT_INVALID");
        }
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revision {
    pub article_id: String,
    pub revision_id: String,
    pub locale: String,
    pub revision_number: i64,
    pub version: i64,
    pub status: Status,
    pub content: Content,
    pub author_identity: String,
    pub reviewer_identity: String,
    pub review_reason: String,
    pub created_at: i64,
    pub published_at: Option<i64>,
    pub retired_at: Option<i64>,
}
#[derive(Clone, Debug, Serialize)]
pub enum Action {
    Edit(Content),
    Submit,
    Reject(String),
    Publish,
    Retire,
}
impl Action {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Edit(_) => "edit",
            Self::Submit => "submit",
            Self::Reject(_) => "reject",
            Self::Publish => "publish",
            Self::Retire => "retire",
        }
    }
}
impl Revision {
    pub fn create(
        article_id: String,
        revision_id: String,
        locale: String,
        previous: i64,
        content: Content,
        actor: &str,
        now: i64,
    ) -> DomainResult<Self> {
        if !valid_id(&article_id)
            || !valid_id(&revision_id)
            || !valid_locale(&locale)
            || actor.is_empty()
            || !(0..i64::MAX).contains(&previous)
        {
            return Err("KNOWLEDGE_REVISION_INVALID");
        }
        content.validate(now)?;
        Ok(Self {
            article_id,
            revision_id,
            locale,
            revision_number: previous + 1,
            version: 1,
            status: Status::Draft,
            content,
            author_identity: actor.into(),
            reviewer_identity: String::new(),
            review_reason: String::new(),
            created_at: now,
            published_at: None,
            retired_at: None,
        })
    }
    pub fn apply(&self, action: Action, actor: &str, now: i64) -> DomainResult<Self> {
        let mut next = self.clone();
        match (self.status, action) {
            (Status::Draft, Action::Edit(content)) if actor == self.author_identity => {
                content.validate(now)?;
                next.content = content;
            }
            (Status::Draft, Action::Submit) if actor == self.author_identity => {
                self.content.validate(now)?;
                next.status = Status::InReview;
                next.reviewer_identity.clear();
                next.review_reason.clear();
            }
            (Status::InReview, Action::Reject(reason)) if actor != self.author_identity => {
                if reason.trim().is_empty() || reason.len() > 2000 {
                    return Err("KNOWLEDGE_REVIEW_REASON_REQUIRED");
                }
                next.status = Status::Draft;
                next.reviewer_identity = actor.into();
                next.review_reason = reason;
            }
            (Status::InReview, Action::Publish) if actor != self.author_identity => {
                self.content.validate(now)?;
                next.status = Status::Published;
                next.reviewer_identity = actor.into();
                next.published_at = Some(now);
            }
            (Status::Published, Action::Retire) => {
                next.status = Status::Retired;
                next.retired_at = Some(now);
            }
            (Status::InReview, Action::Publish | Action::Reject(_)) => {
                return Err("KNOWLEDGE_SELF_REVIEW_DENIED");
            }
            _ => return Err("KNOWLEDGE_TRANSITION_DENIED"),
        }
        next.version = self
            .version
            .checked_add(1)
            .ok_or("KNOWLEDGE_VERSION_OVERFLOW")?;
        Ok(next)
    }
    pub fn visible(&self, now: i64) -> bool {
        self.status == Status::Published && self.content.expires_at.is_none_or(|t| t > now)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn content() -> Content {
        Content {
            title: "Title".into(),
            summary: "Summary".into(),
            body: "Body".into(),
            category: "Help".into(),
            tags: vec!["one".into()],
            source: "Internal".into(),
            expires_at: Some(100),
        }
    }
    fn draft(locale: &str, previous: i64) -> Revision {
        Revision::create(
            "a".into(),
            format!("r-{locale}-{previous}"),
            locale.into(),
            previous,
            content(),
            "author",
            1,
        )
        .unwrap()
    }
    #[test]
    fn review_publication_and_immutable_content() {
        let d = draft("en", 0);
        assert!(d.apply(Action::Publish, "reviewer", 2).is_err());
        let r = d.apply(Action::Submit, "author", 2).unwrap();
        assert!(r.apply(Action::Publish, "author", 3).is_err());
        assert!(
            r.apply(Action::Reject(String::new()), "reviewer", 3)
                .is_err()
        );
        let rejected = r
            .apply(Action::Reject("revise".into()), "reviewer", 3)
            .unwrap();
        assert_eq!(rejected.status, Status::Draft);
        let p = r.apply(Action::Publish, "reviewer", 3).unwrap();
        assert!(p.visible(99));
        assert!(!p.visible(100));
        assert!(p.apply(Action::Edit(content()), "author", 4).is_err());
        let retired = p.apply(Action::Retire, "reviewer", 4).unwrap();
        assert_eq!(retired.content, p.content);
        assert_eq!(retired.published_at, p.published_at);
        assert!(!retired.visible(4));
    }
    #[test]
    fn locale_revision_sequences_and_input() {
        assert_eq!(draft("en", 3).revision_number, 4);
        assert_eq!(draft("ru", 0).revision_number, 1);
        assert!(valid_locale("pt-br"));
        assert!(!valid_locale("EN"));
        assert!(!valid_id("../a"));
    }
}
