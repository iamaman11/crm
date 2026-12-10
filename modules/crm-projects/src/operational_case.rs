//! Governed intake fields on the original project work template.
use crate::{DomainResult, label, valid_id};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const MAX_FIELDS: usize = 12;
const MAX_TEXT_BYTES: usize = 240;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldKind {
    Text,
    Flag,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Field {
    pub id: String,
    pub label: String,
    pub kind: FieldKind,
    pub required: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Value {
    Text(String),
    Flag(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldValue {
    pub field_id: String,
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationalCase {
    pub type_id: String,
    pub type_version: i64,
    pub title: String,
    pub fields: Vec<Field>,
    pub values: Vec<FieldValue>,
}

pub fn validate_fields(fields: &[Field]) -> DomainResult<()> {
    let mut ids = BTreeSet::new();
    if fields.len() > MAX_FIELDS
        || fields
            .iter()
            .any(|f| !valid_id(&f.id) || !label(&f.label, 120) || !ids.insert(&f.id))
    {
        return Err("PROJECTS_CASE_FIELDS_INVALID");
    }
    Ok(())
}

pub fn validate_values(fields: &[Field], values: &[FieldValue]) -> DomainResult<()> {
    validate_fields(fields)?;
    if values.len() > fields.len() {
        return Err("PROJECTS_CASE_VALUE_INVALID");
    }
    let mut ids = BTreeSet::new();
    for entry in values {
        let field = fields
            .iter()
            .find(|f| f.id == entry.field_id)
            .ok_or("PROJECTS_CASE_VALUE_INVALID")?;
        let valid = match (&field.kind, &entry.value) {
            (FieldKind::Text, Value::Text(value)) => label(value, MAX_TEXT_BYTES),
            (FieldKind::Flag, Value::Flag(_)) => true,
            _ => false,
        };
        if !ids.insert(&entry.field_id) || !valid {
            return Err("PROJECTS_CASE_VALUE_INVALID");
        }
    }
    if fields.iter().any(|f| f.required && !ids.contains(&f.id)) {
        return Err("PROJECTS_CASE_FIELD_REQUIRED");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_required_and_unique_values() {
        let fields = vec![Field {
            id: "approved".into(),
            label: "Approved".into(),
            kind: FieldKind::Flag,
            required: true,
        }];
        let value = FieldValue {
            field_id: "approved".into(),
            value: Value::Flag(false),
        };
        assert_eq!(
            validate_values(&fields, &[]),
            Err("PROJECTS_CASE_FIELD_REQUIRED")
        );
        assert!(validate_values(&fields, std::slice::from_ref(&value)).is_ok());
        assert!(validate_values(&fields, &[value.clone(), value]).is_err());
        assert!(
            validate_values(
                &fields,
                &[FieldValue {
                    field_id: "approved".into(),
                    value: Value::Text("false".into()),
                }],
            )
            .is_err()
        );
    }
}
