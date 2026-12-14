//! Scope-specific project and field-work rules. Tasks, customer records and
//! Support skills remain references to their original owners.
use serde::{Deserialize, Serialize};

pub mod field_work;
pub mod grant;
pub mod operational_case;
pub mod portfolio;
pub mod project;
pub mod scheduling;

pub const MODULE_ID: &str = "crm.projects";
pub type DomainResult<T> = Result<T, &'static str>;

pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        && value != "."
        && value != ".."
}

pub fn label(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

pub fn identity(value: &str) -> bool {
    label(value, 254)
        && value.trim() == value
        && value.contains('@')
        && !value.starts_with("service:")
        && !value.contains('/')
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum Owner {
    Member(String),
    Team(String),
}

impl Owner {
    pub fn validate(&self) -> DomainResult<()> {
        let valid = match self {
            Self::Member(value) => identity(value),
            Self::Team(value) => valid_id(value),
        };
        if !valid {
            return Err("PROJECTS_OWNER_INVALID");
        }
        Ok(())
    }
}

pub fn next_version(current: i64) -> DomainResult<i64> {
    current
        .checked_add(1)
        .filter(|v| *v <= 9_000_000_000_000_000)
        .ok_or("PROJECTS_VERSION_EXHAUSTED")
}

pub fn instant(value: i64) -> bool {
    (0..=253_402_300_799).contains(&value)
}
