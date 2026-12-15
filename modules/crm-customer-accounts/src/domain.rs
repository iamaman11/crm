use crm_module_sdk::{ErrorCategory, FieldName, FieldViolation, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

// Shared typed definitions: Access owns their publication; Accounts owns record values.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AccountFieldKind {
    Text,
    Integer,
    Boolean,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccountField {
    pub key: String,
    pub label: String,
    pub kind: AccountFieldKind,
    pub required: bool,
    pub text_max_length: Option<i32>,
    pub integer_min: Option<i32>,
    pub integer_max: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calculation: Option<AccountFieldCalculation>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub subject_disclosable: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AccountCalculationOperation {
    Add,
    Subtract,
    Multiply,
    DivideExact,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccountFieldCalculation {
    pub operation: AccountCalculationOperation,
    pub left_key: String,
    pub right_key: String,
}

pub fn valid_account_metadata_key(key: &str) -> bool {
    key.len() <= 48
        && key.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

pub fn validate_account_fields(fields: &[AccountField]) -> Result<(), &'static str> {
    validated_calculation_order(fields).map(|_| ())
}

fn validated_calculation_order(
    fields: &[AccountField],
) -> Result<Vec<&AccountField>, &'static str> {
    if fields.len() > 32 {
        return Err("ACCESS_ACCOUNT_FIELD_LIMIT");
    }
    let mut keys = std::collections::BTreeSet::new();
    let mut labels = std::collections::BTreeSet::new();
    for field in fields {
        if !valid_account_metadata_key(&field.key)
            || field.label.is_empty()
            || field.label.trim() != field.label
            || field.label.chars().count() > 80
            || field.label.chars().any(char::is_control)
        {
            return Err("ACCESS_ACCOUNT_FIELD_INVALID");
        }
        if !keys.insert(field.key.as_str()) || !labels.insert(field.label.to_lowercase()) {
            return Err("ACCESS_ACCOUNT_FIELD_DUPLICATE");
        }
        let valid = match field.kind {
            AccountFieldKind::Text => {
                field.integer_min.is_none()
                    && field.integer_max.is_none()
                    && field.text_max_length.is_none_or(|v| (1..=240).contains(&v))
            }
            AccountFieldKind::Integer => {
                field.text_max_length.is_none()
                    && field.integer_min.unwrap_or(i32::MIN)
                        <= field.integer_max.unwrap_or(i32::MAX)
            }
            AccountFieldKind::Boolean => {
                field.text_max_length.is_none()
                    && field.integer_min.is_none()
                    && field.integer_max.is_none()
            }
        };
        if !valid {
            return Err("ACCESS_ACCOUNT_FIELD_CONSTRAINT_INVALID");
        }
        if let Some(calculation) = &field.calculation
            && (field.kind != AccountFieldKind::Integer
                || [&calculation.left_key, &calculation.right_key]
                    .into_iter()
                    .any(|key| {
                        !fields.iter().any(|source| {
                            &source.key == key && source.kind == AccountFieldKind::Integer
                        })
                    }))
        {
            return Err("ACCESS_ACCOUNT_CALCULATION_SOURCE_INVALID");
        }
        // A derived value must not reveal an operand classified as internal.
        if field.subject_disclosable
            && let Some(formula) = &field.calculation
            && [&formula.left_key, &formula.right_key]
                .into_iter()
                .any(|key| {
                    !fields
                        .iter()
                        .any(|source| &source.key == key && source.subject_disclosable)
                })
        {
            return Err("ACCESS_ACCOUNT_DISCLOSURE_CLASSIFICATION_INVALID");
        }
    }
    // A maximum of 32 definitions, no arbitrary code or unbounded iteration.
    // Publication order is presentation only, not calculation execution order.
    let mut available: BTreeSet<&str> = fields
        .iter()
        .filter(|field| field.calculation.is_none())
        .map(|field| field.key.as_str())
        .collect();
    let mut order = Vec::new();
    while available.len() < fields.len() {
        let next = fields
            .iter()
            .filter(|field| !available.contains(field.key.as_str()))
            .find(|field| {
                field.calculation.as_ref().is_some_and(|formula| {
                    available.contains(formula.left_key.as_str())
                        && available.contains(formula.right_key.as_str())
                })
            })
            .ok_or("ACCESS_ACCOUNT_CALCULATION_CYCLE")?;
        available.insert(next.key.as_str());
        order.push(next);
    }
    Ok(order)
}

/// Explicit values distinguish false and zero from an absent optional field.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum AccountFieldValue {
    Text(String),
    Integer(i32),
    Boolean(bool),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccountFieldEntry {
    pub key: String,
    pub value: AccountFieldValue,
}

/// Validate a complete replacement against the exact published definitions.
/// The caller must pin the publication version at the Account commit boundary.
/// Canonical key order makes the result independent of request ordering.
pub fn validate_account_field_values(
    fields: &[AccountField],
    mut values: Vec<AccountFieldEntry>,
) -> Result<Vec<AccountFieldEntry>, &'static str> {
    let order = validated_calculation_order(fields)?;
    if values.len() > fields.len() {
        return Err("CUSTOMER_ACCOUNTS_FIELD_COUNT_INVALID");
    }
    let mut keys = BTreeSet::new();
    for entry in &values {
        if !keys.insert(entry.key.as_str()) {
            return Err("CUSTOMER_ACCOUNTS_FIELD_DUPLICATE");
        }
        let field = fields
            .iter()
            .find(|field| field.key == entry.key)
            .ok_or("CUSTOMER_ACCOUNTS_FIELD_UNKNOWN")?;
        if field.calculation.is_some() {
            return Err("CUSTOMER_ACCOUNTS_CALCULATED_FIELD_READ_ONLY");
        }
        let valid = match (&entry.value, field.kind) {
            (AccountFieldValue::Text(value), AccountFieldKind::Text) => {
                (!field.required || !value.is_empty())
                    && value.trim() == value
                    && !value.chars().any(char::is_control)
                    && value.chars().count() <= field.text_max_length.unwrap_or(240) as usize
            }
            (AccountFieldValue::Integer(value), AccountFieldKind::Integer) => {
                (field.integer_min.unwrap_or(i32::MIN)..=field.integer_max.unwrap_or(i32::MAX))
                    .contains(value)
            }
            (AccountFieldValue::Boolean(_), AccountFieldKind::Boolean) => true,
            _ => false,
        };
        if !valid {
            return Err("CUSTOMER_ACCOUNTS_FIELD_VALUE_INVALID");
        }
    }
    for field in order {
        let formula = field
            .calculation
            .as_ref()
            .ok_or("ACCESS_ACCOUNT_CALCULATION_SOURCE_INVALID")?;
        let integer = |key: &str| {
            values.iter().find_map(|entry| {
                if entry.key == key
                    && let AccountFieldValue::Integer(value) = &entry.value
                {
                    return Some(*value);
                }
                None
            })
        };
        let (Some(left), Some(right)) = (integer(&formula.left_key), integer(&formula.right_key))
        else {
            // Missing optional input is not a fabricated zero.
            if field.required {
                return Err("CUSTOMER_ACCOUNTS_CALCULATION_INPUT_REQUIRED");
            }
            continue;
        };
        let result = match formula.operation {
            AccountCalculationOperation::Add => left.checked_add(right),
            AccountCalculationOperation::Subtract => left.checked_sub(right),
            AccountCalculationOperation::Multiply => left.checked_mul(right),
            AccountCalculationOperation::DivideExact => left
                .checked_rem(right)
                .filter(|remainder| *remainder == 0)
                .and_then(|_| left.checked_div(right)),
        }
        .ok_or("CUSTOMER_ACCOUNTS_CALCULATION_ARITHMETIC_INVALID")?;
        if !(field.integer_min.unwrap_or(i32::MIN)..=field.integer_max.unwrap_or(i32::MAX))
            .contains(&result)
        {
            return Err("CUSTOMER_ACCOUNTS_CALCULATION_RANGE_INVALID");
        }
        values.push(AccountFieldEntry {
            key: field.key.clone(),
            value: AccountFieldValue::Integer(result),
        });
    }
    if fields
        .iter()
        .any(|field| field.required && !values.iter().any(|entry| entry.key == field.key))
    {
        return Err("CUSTOMER_ACCOUNTS_FIELD_REQUIRED");
    }
    values.sort_by(|left, right| left.key.cmp(&right.key));
    Ok(values)
}

/// Values are owned by the Account and retain the publication used for validation.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccountFieldState {
    workspace_version: i64,
    values: Vec<AccountFieldEntry>,
}

impl AccountFieldState {
    pub fn from_publication(
        workspace_version: i64,
        fields: &[AccountField],
        values: Vec<AccountFieldEntry>,
    ) -> Result<Self, SdkError> {
        if workspace_version <= 0 {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_FIELD_SCHEMA_INVALID",
                "account.fields",
                "Account fields require a published workspace version.",
            ));
        }
        let values = validate_account_field_values(fields, values)
            .map_err(|code| invalid(code, "account.fields", "Account field validation failed."))?;
        Ok(Self {
            workspace_version,
            values,
        })
    }

    pub const fn workspace_version(&self) -> i64 {
        self.workspace_version
    }

    pub fn values(&self) -> &[AccountFieldEntry] {
        &self.values
    }

    /// The caller supplies the immutable publication matching workspace_version.
    /// This does not grant disclosure: Privacy also requires an approved case,
    /// exact Account version and exclusive current/historical subject topology.
    pub fn subject_disclosure_keys(
        &self,
        fields: &[AccountField],
    ) -> Result<BTreeSet<String>, &'static str> {
        validate_account_fields(fields)?;
        self.values
            .iter()
            .try_fold(BTreeSet::new(), |mut keys, entry| {
                let definition = fields
                    .iter()
                    .find(|field| field.key == entry.key)
                    .ok_or("CUSTOMER_ACCOUNTS_FIELD_SCHEMA_MISSING")?;
                if definition.subject_disclosable {
                    keys.insert(entry.key.clone());
                }
                Ok(keys)
            })
    }

    // Historical records must remain readable after a new schema is published.
    // Validate the persisted shape without substituting the current definition.
    fn validate_stored(&self) -> Result<(), SdkError> {
        let valid = self.workspace_version > 0
            && self.values.len() <= 32
            && self.values.windows(2).all(|pair| pair[0].key < pair[1].key)
            && self.values.iter().all(|entry| {
                valid_account_metadata_key(&entry.key)
                    && match &entry.value {
                        AccountFieldValue::Text(value) => {
                            value.trim() == value
                                && value.chars().count() <= 240
                                && !value.chars().any(char::is_control)
                        }
                        AccountFieldValue::Integer(_) | AccountFieldValue::Boolean(_) => true,
                    }
            });
        if !valid {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_PERSISTED_FIELDS_INVALID",
                "account.fields",
                "Invalid persisted Account fields.",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod account_field_tests {
    use super::*;

    fn field(key: &str, kind: AccountFieldKind, required: bool) -> AccountField {
        AccountField {
            key: key.to_owned(),
            label: key.to_owned(),
            kind,
            required,
            text_max_length: None,
            integer_min: None,
            integer_max: None,
            calculation: None,
            subject_disclosable: false,
        }
    }

    fn entry(key: &str, value: AccountFieldValue) -> AccountFieldEntry {
        AccountFieldEntry {
            key: key.to_owned(),
            value,
        }
    }

    #[test]
    fn published_fields_accept_boundaries_and_keep_false_and_zero() {
        let mut number = field("number", AccountFieldKind::Integer, true);
        number.integer_min = Some(0);
        number.integer_max = Some(2);
        let mut text = field("text", AccountFieldKind::Text, false);
        text.text_max_length = Some(2);
        let schema = [
            number,
            text,
            field("enabled", AccountFieldKind::Boolean, true),
        ];
        let values = vec![
            entry("text", AccountFieldValue::Text("ąб".into())),
            entry("number", AccountFieldValue::Integer(0)),
            entry("enabled", AccountFieldValue::Boolean(false)),
        ];
        let checked = validate_account_field_values(&schema, values.clone()).unwrap();
        assert_eq!(
            checked,
            vec![values[2].clone(), values[1].clone(), values[0].clone()]
        );
        let mut upper = values;
        upper[1].value = AccountFieldValue::Integer(2);
        assert!(validate_account_field_values(&schema, upper).is_ok());
    }

    #[test]
    fn rejects_missing_duplicate_unknown_wrong_kind_and_out_of_range_values() {
        let mut number = field("number", AccountFieldKind::Integer, true);
        number.integer_min = Some(0);
        number.integer_max = Some(2);
        let schema = [number, field("other", AccountFieldKind::Boolean, false)];
        assert_eq!(
            validate_account_field_values(&schema, vec![]),
            Err("CUSTOMER_ACCOUNTS_FIELD_REQUIRED")
        );
        let valid = entry("number", AccountFieldValue::Integer(1));
        assert_eq!(
            validate_account_field_values(&schema, vec![valid.clone(), valid]),
            Err("CUSTOMER_ACCOUNTS_FIELD_DUPLICATE")
        );
        assert_eq!(
            validate_account_field_values(
                &schema,
                vec![entry("foreign", AccountFieldValue::Integer(1))]
            ),
            Err("CUSTOMER_ACCOUNTS_FIELD_UNKNOWN")
        );
        for value in [
            AccountFieldValue::Integer(-1),
            AccountFieldValue::Integer(3),
            AccountFieldValue::Boolean(false),
            AccountFieldValue::Text("1".into()),
        ] {
            assert_eq!(
                validate_account_field_values(&schema, vec![entry("number", value)]),
                Err("CUSTOMER_ACCOUNTS_FIELD_VALUE_INVALID")
            );
        }
    }

    #[test]
    fn subject_disclosure_requires_classified_sources_and_exact_definitions() {
        let mut a = field("a", AccountFieldKind::Integer, true);
        let b = field("b", AccountFieldKind::Integer, true);
        a.subject_disclosable = true;
        let mut sum = field("sum", AccountFieldKind::Integer, false);
        sum.calculation = Some(AccountFieldCalculation {
            operation: AccountCalculationOperation::Add,
            left_key: "a".into(),
            right_key: "b".into(),
        });
        let mut schema = [a, b, sum];
        let state = AccountFieldState::from_publication(
            7,
            &schema,
            vec![
                entry("a", AccountFieldValue::Integer(3)),
                entry("b", AccountFieldValue::Integer(2)),
            ],
        )
        .unwrap();
        assert_eq!(
            state.subject_disclosure_keys(&schema).unwrap(),
            BTreeSet::from(["a".to_owned()])
        );
        schema[2].subject_disclosable = true;
        assert_eq!(
            validate_account_fields(&schema),
            Err("ACCESS_ACCOUNT_DISCLOSURE_CLASSIFICATION_INVALID")
        );
        assert!(state.subject_disclosure_keys(&schema[..1]).is_err());
    }

    #[test]
    fn calculates_in_dependency_order_and_rejects_spoofing() {
        let mut total = field("total", AccountFieldKind::Integer, true);
        total.calculation = Some(AccountFieldCalculation {
            operation: AccountCalculationOperation::Multiply,
            left_key: "sum".into(),
            right_key: "a".into(),
        });
        let mut sum = field("sum", AccountFieldKind::Integer, true);
        sum.calculation = Some(AccountFieldCalculation {
            operation: AccountCalculationOperation::Add,
            left_key: "a".into(),
            right_key: "b".into(),
        });
        let schema = [
            total,
            sum,
            field("b", AccountFieldKind::Integer, true),
            field("a", AccountFieldKind::Integer, true),
        ];
        let inputs = vec![
            entry("a", AccountFieldValue::Integer(3)),
            entry("b", AccountFieldValue::Integer(2)),
        ];
        let checked = validate_account_field_values(&schema, inputs.clone()).unwrap();
        assert_eq!(checked[2], entry("sum", AccountFieldValue::Integer(5)));
        assert_eq!(checked[3], entry("total", AccountFieldValue::Integer(15)));
        let mut forged = inputs;
        forged.push(entry("total", AccountFieldValue::Integer(0)));
        assert_eq!(
            validate_account_field_values(&schema, forged),
            Err("CUSTOMER_ACCOUNTS_CALCULATED_FIELD_READ_ONLY")
        );
        let mut cycle = schema;
        cycle[1].calculation.as_mut().unwrap().left_key = "total".into();
        assert_eq!(
            validate_account_fields(&cycle),
            Err("ACCESS_ACCOUNT_CALCULATION_CYCLE")
        );
    }

    #[test]
    fn rejects_calculation_overflow_range_and_non_exact_division() {
        let mut result = field("result", AccountFieldKind::Integer, false);
        result.calculation = Some(AccountFieldCalculation {
            operation: AccountCalculationOperation::Add,
            left_key: "a".into(),
            right_key: "b".into(),
        });
        let mut schema = [
            result,
            field("a", AccountFieldKind::Integer, false),
            field("b", AccountFieldKind::Integer, false),
        ];
        let values = |a, b| {
            vec![
                entry("a", AccountFieldValue::Integer(a)),
                entry("b", AccountFieldValue::Integer(b)),
            ]
        };
        assert_eq!(
            validate_account_field_values(&schema, values(i32::MAX, 1)),
            Err("CUSTOMER_ACCOUNTS_CALCULATION_ARITHMETIC_INVALID")
        );
        assert!(
            validate_account_field_values(&schema, vec![])
                .unwrap()
                .is_empty()
        );
        schema[0].required = true;
        assert_eq!(
            validate_account_field_values(&schema, vec![]),
            Err("CUSTOMER_ACCOUNTS_CALCULATION_INPUT_REQUIRED")
        );
        schema[0].integer_max = Some(3);
        assert_eq!(
            validate_account_field_values(&schema, values(2, 2)),
            Err("CUSTOMER_ACCOUNTS_CALCULATION_RANGE_INVALID")
        );
        schema[0].calculation.as_mut().unwrap().operation =
            AccountCalculationOperation::DivideExact;
        for (a, b) in [(3, 2), (1, 0), (i32::MIN, -1)] {
            assert_eq!(
                validate_account_field_values(&schema, values(a, b)),
                Err("CUSTOMER_ACCOUNTS_CALCULATION_ARITHMETIC_INVALID")
            );
        }
        assert!(validate_account_field_values(&schema, values(6, 2)).is_ok());
    }

    #[test]
    fn rejects_invalid_schema_and_required_empty_or_oversized_text() {
        let mut definition = field("text", AccountFieldKind::Text, true);
        definition.text_max_length = Some(2);
        for value in ["", "abc", " a", "a\n"] {
            assert_eq!(
                validate_account_field_values(
                    &[definition.clone()],
                    vec![entry("text", AccountFieldValue::Text(value.into()))],
                ),
                Err("CUSTOMER_ACCOUNTS_FIELD_VALUE_INVALID")
            );
        }
        definition.text_max_length = Some(0);
        assert_eq!(
            validate_account_field_values(&[definition], vec![]),
            Err("ACCESS_ACCOUNT_FIELD_CONSTRAINT_INVALID")
        );
    }
}

const MAX_ACCOUNT_NAME_BYTES: usize = 240;
const MAX_PARTY_ASSOCIATIONS: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AccountId(RecordId);

impl AccountId {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        RecordId::try_new(value).map(Self).map_err(|error| {
            invalid(
                "CUSTOMER_ACCOUNTS_ACCOUNT_ID_INVALID",
                "account.account_id",
                error.to_string(),
            )
        })
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PartyReference(RecordId);

impl PartyReference {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        RecordId::try_new(value).map(Self).map_err(|error| {
            invalid(
                "CUSTOMER_ACCOUNTS_PARTY_REFERENCE_INVALID",
                "account.party_associations.party_id",
                error.to_string(),
            )
        })
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AccountPartyRole {
    Primary,
    Member,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AccountPartyAssociation {
    party: PartyReference,
    role: AccountPartyRole,
}

impl AccountPartyAssociation {
    pub fn new(party: PartyReference, role: AccountPartyRole) -> Self {
        Self { party, role }
    }

    pub fn party(&self) -> &PartyReference {
        &self.party
    }

    pub const fn role(&self) -> AccountPartyRole {
        self.role
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountStatus {
    Active,
    Inactive,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    account_id: AccountId,
    name: String,
    status: AccountStatus,
    party_associations: Vec<AccountPartyAssociation>,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
    fields: Option<AccountFieldState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountSnapshot {
    pub account_id: AccountId,
    pub name: String,
    pub status: AccountStatus,
    pub party_associations: Vec<AccountPartyAssociation>,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
    pub version: i64,
    pub fields: Option<AccountFieldState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateAccount {
    pub account_id: AccountId,
    pub name: String,
    pub party_associations: Vec<AccountPartyAssociation>,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateAccount {
    pub expected_version: i64,
    pub name: String,
    pub status: AccountStatus,
    pub party_associations: Vec<AccountPartyAssociation>,
    pub occurred_at_unix_nanos: i64,
}

impl Account {
    pub fn create(command: CreateAccount) -> Result<Self, SdkError> {
        let name = normalize_name(&command.name)?;
        let party_associations = normalize_associations(command.party_associations)?;
        validate_timestamp(
            "account.occurred_at_unix_nanos",
            command.occurred_at_unix_nanos,
        )?;

        Ok(Self {
            account_id: command.account_id,
            name,
            status: AccountStatus::Active,
            party_associations,
            created_at_unix_nanos: command.occurred_at_unix_nanos,
            updated_at_unix_nanos: command.occurred_at_unix_nanos,
            version: 1,
            fields: None,
        })
    }

    pub fn create_with_fields(
        command: CreateAccount,
        workspace_version: i64,
        definitions: &[AccountField],
        values: Vec<AccountFieldEntry>,
    ) -> Result<Self, SdkError> {
        let fields = AccountFieldState::from_publication(workspace_version, definitions, values)?;
        let mut account = Self::create(command)?;
        account.fields = Some(fields);
        Ok(account)
    }

    pub fn rehydrate(snapshot: AccountSnapshot) -> Result<Self, SdkError> {
        let name = normalize_name(&snapshot.name)?;
        let party_associations = normalize_associations(snapshot.party_associations)?;
        validate_timestamp(
            "account.created_at_unix_nanos",
            snapshot.created_at_unix_nanos,
        )?;
        validate_timestamp(
            "account.updated_at_unix_nanos",
            snapshot.updated_at_unix_nanos,
        )?;
        if snapshot.updated_at_unix_nanos < snapshot.created_at_unix_nanos {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_PERSISTED_TIME_INVALID",
                "account.updated_at_unix_nanos",
                "updated time cannot precede created time",
            ));
        }
        if snapshot.version <= 0 {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_PERSISTED_VERSION_INVALID",
                "account.version",
                "persisted Account version must be positive",
            ));
        }

        if let Some(fields) = &snapshot.fields {
            fields.validate_stored()?;
        }

        Ok(Self {
            account_id: snapshot.account_id,
            name,
            status: snapshot.status,
            party_associations,
            created_at_unix_nanos: snapshot.created_at_unix_nanos,
            updated_at_unix_nanos: snapshot.updated_at_unix_nanos,
            version: snapshot.version,
            fields: snapshot.fields,
        })
    }

    pub fn apply_update(&mut self, command: UpdateAccount) -> Result<(), SdkError> {
        self.apply_update_state(command, self.fields.clone())
    }

    pub fn apply_update_with_fields(
        &mut self,
        command: UpdateAccount,
        workspace_version: i64,
        definitions: &[AccountField],
        values: Vec<AccountFieldEntry>,
    ) -> Result<(), SdkError> {
        self.require_version(command.expected_version)?;
        let fields = AccountFieldState::from_publication(workspace_version, definitions, values)?;
        self.apply_update_state(command, Some(fields))
    }

    /// The original Privacy owner invokes this only for an authorized,
    /// subject-exclusive minimization, never for ordinary editing.
    pub fn apply_minimization(&mut self, command: UpdateAccount) -> Result<(), SdkError> {
        self.apply_update_state(command, None)
    }

    fn apply_update_state(
        &mut self,
        command: UpdateAccount,
        fields: Option<AccountFieldState>,
    ) -> Result<(), SdkError> {
        self.require_version(command.expected_version)?;
        self.require_monotonic_time(command.occurred_at_unix_nanos)?;
        let name = normalize_name(&command.name)?;
        let party_associations = normalize_associations(command.party_associations)?;
        if name == self.name
            && command.status == self.status
            && party_associations == self.party_associations
            && fields == self.fields
        {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_UPDATE_EMPTY",
                "account",
                "Account update must change name, lifecycle status, Party associations, or fields",
            ));
        }

        let version = self.version.checked_add(1).ok_or_else(|| {
            conflict(
                "CUSTOMER_ACCOUNTS_VERSION_EXHAUSTED",
                "Account version cannot be advanced further.",
            )
        })?;
        self.name = name;
        self.status = command.status;
        self.party_associations = party_associations;
        self.fields = fields;
        self.updated_at_unix_nanos = command.occurred_at_unix_nanos;
        self.version = version;
        Ok(())
    }

    pub fn snapshot(&self) -> AccountSnapshot {
        AccountSnapshot {
            account_id: self.account_id.clone(),
            name: self.name.clone(),
            status: self.status,
            party_associations: self.party_associations.clone(),
            created_at_unix_nanos: self.created_at_unix_nanos,
            updated_at_unix_nanos: self.updated_at_unix_nanos,
            version: self.version,
            fields: self.fields.clone(),
        }
    }

    pub fn fields(&self) -> Option<&AccountFieldState> {
        self.fields.as_ref()
    }

    pub fn account_id(&self) -> &AccountId {
        &self.account_id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn status(&self) -> AccountStatus {
        self.status
    }

    pub fn party_associations(&self) -> &[AccountPartyAssociation] {
        &self.party_associations
    }

    pub const fn created_at_unix_nanos(&self) -> i64 {
        self.created_at_unix_nanos
    }

    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }

    pub const fn version(&self) -> i64 {
        self.version
    }

    fn require_version(&self, expected_version: i64) -> Result<(), SdkError> {
        if expected_version != self.version {
            return Err(conflict(
                "CUSTOMER_ACCOUNTS_VERSION_CONFLICT",
                format!(
                    "expected Account version {expected_version}, found {}",
                    self.version
                ),
            ));
        }
        Ok(())
    }

    fn require_monotonic_time(&self, occurred_at_unix_nanos: i64) -> Result<(), SdkError> {
        validate_timestamp("account.occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if occurred_at_unix_nanos < self.updated_at_unix_nanos {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_TIME_REGRESSION",
                "account.occurred_at_unix_nanos",
                "Account mutation time cannot precede the previous mutation",
            ));
        }
        Ok(())
    }
}

fn normalize_name(value: &str) -> Result<String, SdkError> {
    if value.chars().any(char::is_control) {
        return Err(invalid(
            "CUSTOMER_ACCOUNTS_NAME_INVALID",
            "account.name",
            "Account name must not contain control characters",
        ));
    }

    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() || normalized.len() > MAX_ACCOUNT_NAME_BYTES {
        return Err(invalid(
            "CUSTOMER_ACCOUNTS_NAME_INVALID",
            "account.name",
            format!(
                "Account name must be non-empty and not exceed {MAX_ACCOUNT_NAME_BYTES} UTF-8 bytes"
            ),
        ));
    }
    Ok(normalized)
}

fn normalize_associations(
    mut associations: Vec<AccountPartyAssociation>,
) -> Result<Vec<AccountPartyAssociation>, SdkError> {
    if associations.is_empty() || associations.len() > MAX_PARTY_ASSOCIATIONS {
        return Err(invalid(
            "CUSTOMER_ACCOUNTS_PARTY_ASSOCIATIONS_INVALID",
            "account.party_associations",
            format!(
                "Account must contain between 1 and {MAX_PARTY_ASSOCIATIONS} Party associations"
            ),
        ));
    }

    associations.sort();
    let mut party_ids = BTreeSet::new();
    let mut primary_count = 0usize;
    for association in &associations {
        if !party_ids.insert(association.party().as_str().to_owned()) {
            return Err(invalid(
                "CUSTOMER_ACCOUNTS_PARTY_ASSOCIATION_DUPLICATE",
                "account.party_associations",
                "A Party may appear at most once in an Account",
            ));
        }
        if association.role() == AccountPartyRole::Primary {
            primary_count += 1;
        }
    }
    if primary_count != 1 {
        return Err(invalid(
            "CUSTOMER_ACCOUNTS_PRIMARY_PARTY_INVALID",
            "account.party_associations",
            "Account must contain exactly one primary Party association",
        ));
    }
    Ok(associations)
}

fn validate_timestamp(field: &'static str, value: i64) -> Result<(), SdkError> {
    if value < 0 {
        return Err(invalid(
            "CUSTOMER_ACCOUNTS_TIMESTAMP_INVALID",
            field,
            "timestamp must not be negative",
        ));
    }
    Ok(())
}

fn invalid(code: &'static str, field: &'static str, safe_message: impl Into<String>) -> SdkError {
    let safe_message = safe_message.into();
    let mut error = SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "The Account request contains invalid data.",
    );
    error.field_violations.push(FieldViolation {
        field: FieldName::try_new(field).expect("static field path must be valid"),
        code: code.to_owned(),
        safe_message,
    });
    error
}

fn conflict(code: &'static str, safe_message: impl Into<String>) -> SdkError {
    SdkError::new(code, ErrorCategory::Conflict, false, safe_message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn party(value: &str, role: AccountPartyRole) -> AccountPartyAssociation {
        AccountPartyAssociation::new(PartyReference::try_new(value).unwrap(), role)
    }

    fn account() -> Account {
        Account::create(CreateAccount {
            account_id: AccountId::try_new("account-01J00000000000000000000000").unwrap(),
            name: "  Acme   Corporation  ".to_owned(),
            party_associations: vec![
                party("party-organization-acme", AccountPartyRole::Primary),
                party("party-person-owner", AccountPartyRole::Member),
            ],
            occurred_at_unix_nanos: 10,
        })
        .unwrap()
    }

    #[test]
    fn creates_active_account_with_normalized_name_one_primary_party_and_version_one() {
        let value = account();
        assert_eq!(value.name(), "Acme Corporation");
        assert_eq!(value.status(), AccountStatus::Active);
        assert_eq!(value.party_associations().len(), 2);
        assert_eq!(
            value
                .party_associations()
                .iter()
                .filter(|association| association.role() == AccountPartyRole::Primary)
                .count(),
            1
        );
        assert_eq!(value.version(), 1);
    }

    #[test]
    fn update_preserves_identity_and_advances_exactly_one_version() {
        let mut value = account();
        let original_id = value.account_id().as_str().to_owned();
        value
            .apply_update(UpdateAccount {
                expected_version: 1,
                name: " Acme   Global ".to_owned(),
                status: AccountStatus::Inactive,
                party_associations: vec![
                    party("party-person-success", AccountPartyRole::Member),
                    party("party-organization-acme", AccountPartyRole::Primary),
                ],
                occurred_at_unix_nanos: 20,
            })
            .unwrap();

        assert_eq!(value.account_id().as_str(), original_id);
        assert_eq!(value.name(), "Acme Global");
        assert_eq!(value.status(), AccountStatus::Inactive);
        assert_eq!(value.version(), 2);
        assert_eq!(value.created_at_unix_nanos(), 10);
        assert_eq!(value.updated_at_unix_nanos(), 20);
    }

    #[test]
    fn rejects_missing_multiple_and_duplicate_primary_party_shapes() {
        for associations in [
            vec![],
            vec![party("party-a", AccountPartyRole::Member)],
            vec![
                party("party-a", AccountPartyRole::Primary),
                party("party-b", AccountPartyRole::Primary),
            ],
            vec![
                party("party-a", AccountPartyRole::Primary),
                party("party-a", AccountPartyRole::Member),
            ],
        ] {
            let error = Account::create(CreateAccount {
                account_id: AccountId::try_new("account-invalid-associations").unwrap(),
                name: "Invalid Account".to_owned(),
                party_associations: associations,
                occurred_at_unix_nanos: 1,
            })
            .unwrap_err();
            assert!(
                matches!(
                    error.code.as_str(),
                    "CUSTOMER_ACCOUNTS_PARTY_ASSOCIATIONS_INVALID"
                        | "CUSTOMER_ACCOUNTS_PRIMARY_PARTY_INVALID"
                        | "CUSTOMER_ACCOUNTS_PARTY_ASSOCIATION_DUPLICATE"
                ),
                "unexpected code: {}",
                error.code
            );
        }
    }

    #[test]
    fn rejects_stale_version_time_regression_and_semantic_no_op() {
        let mut value = account();

        let stale = value
            .apply_update(UpdateAccount {
                expected_version: 2,
                name: value.name().to_owned(),
                status: value.status(),
                party_associations: value.party_associations().to_vec(),
                occurred_at_unix_nanos: 20,
            })
            .unwrap_err();
        assert_eq!(stale.code, "CUSTOMER_ACCOUNTS_VERSION_CONFLICT");

        let time_regression = value
            .apply_update(UpdateAccount {
                expected_version: 1,
                name: "Acme Global".to_owned(),
                status: value.status(),
                party_associations: value.party_associations().to_vec(),
                occurred_at_unix_nanos: 9,
            })
            .unwrap_err();
        assert_eq!(time_regression.code, "CUSTOMER_ACCOUNTS_TIME_REGRESSION");

        let no_op = value
            .apply_update(UpdateAccount {
                expected_version: 1,
                name: "  Acme Corporation ".to_owned(),
                status: value.status(),
                party_associations: value.party_associations().to_vec(),
                occurred_at_unix_nanos: 10,
            })
            .unwrap_err();
        assert_eq!(no_op.code, "CUSTOMER_ACCOUNTS_UPDATE_EMPTY");
        assert_eq!(value.version(), 1);
    }

    #[test]
    fn snapshot_round_trip_preserves_exact_domain_state() {
        let value = account();
        let rehydrated = Account::rehydrate(value.snapshot()).unwrap();
        assert_eq!(rehydrated, value);
    }
}
