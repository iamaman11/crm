//! Versioned, deterministic product configuration rules owned by Catalog.
//! A configuration is pinned to one immutable Catalog item version. Validation
//! returns actionable conflicts and a snapshot only when the selection is valid.
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX_GROUPS: usize = 32;
const MAX_OPTIONS: usize = 256;
const MAX_BUNDLES: usize = 64;
const MAX_RULES: usize = 256;

fn failure(code: &'static str, category: ErrorCategory, message: &'static str) -> SdkError {
    SdkError::new(code, category, false, message)
}

fn valid_id(value: &str) -> bool {
    value == value.trim() && !value.contains('/') && RecordId::try_new(value.to_owned()).is_ok()
}

fn required_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty()
        && value == value.trim()
        && value.len() <= max
        && !value.chars().any(char::is_control)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigurationRuleKind {
    Requires,
    Excludes,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationOption {
    pub option_id: String,
    pub label: String,
    #[serde(default)]
    pub required_option_ids: Vec<String>,
    #[serde(default)]
    pub incompatible_option_ids: Vec<String>,
    pub compatibility_key: Option<String>,
    pub compatibility_value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationOptionGroup {
    pub group_id: String,
    pub label: String,
    pub minimum_selections: u32,
    pub maximum_selections: u32,
    pub options: Vec<ConfigurationOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationBundle {
    pub bundle_id: String,
    pub label: String,
    pub option_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationRule {
    pub rule_id: String,
    pub kind: ConfigurationRuleKind,
    pub when_option_id: String,
    pub target_option_id: String,
    pub explanation: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogConfigurationVersion {
    pub configuration_id: String,
    pub version_id: String,
    pub version_number: i64,
    pub item_id: String,
    pub item_version_id: String,
    pub family: String,
    pub category: String,
    pub option_groups: Vec<ConfigurationOptionGroup>,
    pub bundles: Vec<ConfigurationBundle>,
    pub rules: Vec<ConfigurationRule>,
    pub created_at_unix_nanos: i64,
    pub published_at_unix_nanos: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SelectedConfigurationOption {
    pub group_id: String,
    pub group_label: String,
    pub option_id: String,
    pub option_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationSnapshot {
    pub configuration_id: String,
    pub configuration_version_id: String,
    pub configuration_version_number: i64,
    pub item_id: String,
    pub item_version_id: String,
    pub family: String,
    pub category: String,
    pub selected_option_ids: Vec<String>,
    pub selected_bundle_ids: Vec<String>,
    pub selected_options: Vec<SelectedConfigurationOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationConflict {
    pub code: String,
    pub explanation: String,
    pub option_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigurationValidation {
    pub valid: bool,
    pub conflicts: Vec<ConfigurationConflict>,
    pub snapshot: Option<ConfigurationSnapshot>,
}

impl CatalogConfigurationVersion {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        configuration_id: String,
        version_id: String,
        version_number: i64,
        item_id: String,
        item_version_id: String,
        family: String,
        category: String,
        option_groups: Vec<ConfigurationOptionGroup>,
        bundles: Vec<ConfigurationBundle>,
        rules: Vec<ConfigurationRule>,
        created_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        let value = Self {
            configuration_id,
            version_id,
            version_number,
            item_id,
            item_version_id,
            family,
            category,
            option_groups,
            bundles,
            rules,
            created_at_unix_nanos,
            published_at_unix_nanos: None,
        };
        value.validate_definition()?;
        Ok(value)
    }

    pub fn validate_definition(&self) -> Result<(), SdkError> {
        if !valid_id(&self.configuration_id)
            || !valid_id(&self.version_id)
            || !valid_id(&self.item_id)
            || !valid_id(&self.item_version_id)
            || self.version_number < 1
            || self.created_at_unix_nanos < 0
            || self.option_groups.is_empty()
            || self.option_groups.len() > MAX_GROUPS
            || self.bundles.len() > MAX_BUNDLES
            || self.rules.len() > MAX_RULES
            || self.family.len() > 120
            || self.category.len() > 120
            || self.family != self.family.trim()
            || self.category != self.category.trim()
        {
            return Err(failure(
                "CATALOG_CONFIGURATION_DEFINITION_INVALID",
                ErrorCategory::InvalidArgument,
                "Configuration identity, version, item pin or definition limits are invalid.",
            ));
        }

        let mut group_ids = BTreeSet::new();
        let mut option_ids = BTreeSet::new();
        let mut options = BTreeMap::new();
        let mut option_count = 0usize;
        for group in &self.option_groups {
            if !valid_id(&group.group_id)
                || !required_text(&group.label, 120)
                || !group_ids.insert(group.group_id.as_str())
                || group.options.is_empty()
                || group.minimum_selections > group.maximum_selections
                || group.maximum_selections as usize > group.options.len()
            {
                return Err(failure(
                    "CATALOG_CONFIGURATION_GROUP_INVALID",
                    ErrorCategory::InvalidArgument,
                    "Option group identity, label or selection bounds are invalid.",
                ));
            }
            for option in &group.options {
                option_count += 1;
                if !valid_id(&option.option_id)
                    || !required_text(&option.label, 120)
                    || !option_ids.insert(option.option_id.as_str())
                    || option.compatibility_key.is_some() != option.compatibility_value.is_some()
                    || option
                        .compatibility_key
                        .as_deref()
                        .is_some_and(|v| !required_text(v, 80))
                    || option
                        .compatibility_value
                        .as_deref()
                        .is_some_and(|v| !required_text(v, 120))
                {
                    return Err(failure(
                        "CATALOG_CONFIGURATION_OPTION_INVALID",
                        ErrorCategory::InvalidArgument,
                        "Option identity, label or compatibility metadata is invalid.",
                    ));
                }
                options.insert(option.option_id.as_str(), option);
            }
        }
        if option_count == 0 || option_count > MAX_OPTIONS {
            return Err(failure(
                "CATALOG_CONFIGURATION_OPTION_LIMIT",
                ErrorCategory::InvalidArgument,
                "Configuration option count is outside the supported limit.",
            ));
        }

        for option in options.values() {
            let mut references = BTreeSet::new();
            for target in option
                .required_option_ids
                .iter()
                .chain(&option.incompatible_option_ids)
            {
                if !option_ids.contains(target.as_str())
                    || target == option.option_id.as_str()
                    || !references.insert(target.as_str())
                {
                    return Err(failure(
                        "CATALOG_CONFIGURATION_OPTION_REFERENCE_INVALID",
                        ErrorCategory::InvalidArgument,
                        "Option dependencies and incompatibilities must reference distinct known options.",
                    ));
                }
            }
        }

        let mut bundle_ids = BTreeSet::new();
        for bundle in &self.bundles {
            if !valid_id(&bundle.bundle_id)
                || !required_text(&bundle.label, 120)
                || !bundle_ids.insert(bundle.bundle_id.as_str())
                || bundle.option_ids.is_empty()
            {
                return Err(failure(
                    "CATALOG_CONFIGURATION_BUNDLE_INVALID",
                    ErrorCategory::InvalidArgument,
                    "Bundle identity, label or option set is invalid.",
                ));
            }
            let mut members = BTreeSet::new();
            if bundle
                .option_ids
                .iter()
                .any(|id| !option_ids.contains(id.as_str()) || !members.insert(id.as_str()))
            {
                return Err(failure(
                    "CATALOG_CONFIGURATION_BUNDLE_REFERENCE_INVALID",
                    ErrorCategory::InvalidArgument,
                    "Bundles must contain distinct options from this configuration.",
                ));
            }
        }

        let mut rule_ids = BTreeSet::new();
        for rule in &self.rules {
            if !valid_id(&rule.rule_id)
                || !rule_ids.insert(rule.rule_id.as_str())
                || !option_ids.contains(rule.when_option_id.as_str())
                || !option_ids.contains(rule.target_option_id.as_str())
                || rule.when_option_id == rule.target_option_id
                || !required_text(&rule.explanation, 500)
            {
                return Err(failure(
                    "CATALOG_CONFIGURATION_RULE_INVALID",
                    ErrorCategory::InvalidArgument,
                    "Configuration rule identity, references or explanation are invalid.",
                ));
            }
        }

        if self
            .published_at_unix_nanos
            .is_some_and(|at| at < self.created_at_unix_nanos)
        {
            return Err(failure(
                "CATALOG_CONFIGURATION_PUBLISHED_TIME_INVALID",
                ErrorCategory::InvalidArgument,
                "Publication time cannot precede configuration creation.",
            ));
        }
        Ok(())
    }

    pub fn validate_selection(
        &self,
        selected_option_ids: &[String],
        selected_bundle_ids: &[String],
    ) -> ConfigurationValidation {
        let mut conflicts = Vec::new();
        let mut selected = BTreeSet::new();
        let mut selected_bundles = BTreeSet::new();
        if self.published_at_unix_nanos.is_none() {
            conflicts.push(ConfigurationConflict {
                code: "CATALOG_CONFIGURATION_NOT_PUBLISHED".into(),
                explanation: "Publish this exact configuration version before using it on a quote."
                    .into(),
                option_ids: Vec::new(),
            });
        }
        for id in selected_option_ids {
            if !selected.insert(id.as_str()) {
                conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_OPTION_DUPLICATE".into(),
                    explanation: format!("Option {id} was selected more than once."),
                    option_ids: vec![id.clone()],
                });
            }
        }

        let options: BTreeMap<&str, (&ConfigurationOptionGroup, &ConfigurationOption)> = self
            .option_groups
            .iter()
            .flat_map(|group| {
                group
                    .options
                    .iter()
                    .map(move |option| (option.option_id.as_str(), (group, option)))
            })
            .collect();

        for id in &selected {
            if !options.contains_key(id) {
                conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_OPTION_UNKNOWN".into(),
                    explanation: format!(
                        "Option {id} does not belong to this configuration version."
                    ),
                    option_ids: vec![(*id).to_owned()],
                });
            }
        }

        for group in &self.option_groups {
            let count = group
                .options
                .iter()
                .filter(|option| selected.contains(option.option_id.as_str()))
                .count() as u32;
            if count < group.minimum_selections {
                conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_SELECTION_REQUIRED".into(),
                    explanation: format!(
                        "{} requires at least {} selection(s); {} selected.",
                        group.label, group.minimum_selections, count
                    ),
                    option_ids: group
                        .options
                        .iter()
                        .map(|option| option.option_id.clone())
                        .collect(),
                });
            }
            if count > group.maximum_selections {
                conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_SELECTION_LIMIT".into(),
                    explanation: format!(
                        "{} allows at most {} selection(s); {} selected.",
                        group.label, group.maximum_selections, count
                    ),
                    option_ids: group
                        .options
                        .iter()
                        .filter(|option| selected.contains(option.option_id.as_str()))
                        .map(|option| option.option_id.clone())
                        .collect(),
                });
            }
        }

        let mut incompatible_pairs = BTreeSet::new();
        for id in selected.iter() {
            let Some((_, option)) = options.get(id) else {
                continue;
            };
            for required in &option.required_option_ids {
                if !selected.contains(required.as_str()) {
                    conflicts.push(ConfigurationConflict {
                        code: "CATALOG_CONFIGURATION_DEPENDENCY_MISSING".into(),
                        explanation: format!("{} requires option {}.", option.label, required),
                        option_ids: vec![option.option_id.clone(), required.clone()],
                    });
                }
            }
            for incompatible in &option.incompatible_option_ids {
                if selected.contains(incompatible.as_str()) {
                    let (left_id, right_id) = if *id < incompatible.as_str() {
                        (*id, incompatible.as_str())
                    } else {
                        (incompatible.as_str(), *id)
                    };
                    let pair = (left_id.to_owned(), right_id.to_owned());
                    if incompatible_pairs.insert(pair.clone()) {
                        let left_label = options
                            .get(left_id)
                            .map(|(_, value)| value.label.as_str())
                            .unwrap_or(left_id);
                        let right_label = options
                            .get(right_id)
                            .map(|(_, value)| value.label.as_str())
                            .unwrap_or(right_id);
                        conflicts.push(ConfigurationConflict {
                            code: "CATALOG_CONFIGURATION_INCOMPATIBLE_OPTIONS".into(),
                            explanation: format!(
                                "{} cannot be selected with {}.",
                                left_label, right_label
                            ),
                            option_ids: vec![pair.0, pair.1],
                        });
                    }
                }
            }
        }

        for rule in &self.rules {
            let left = selected.contains(rule.when_option_id.as_str());
            let right = selected.contains(rule.target_option_id.as_str());
            let violated = match rule.kind {
                ConfigurationRuleKind::Requires => left && !right,
                ConfigurationRuleKind::Excludes => left && right,
            };
            if violated {
                conflicts.push(ConfigurationConflict {
                    code: match rule.kind {
                        ConfigurationRuleKind::Requires => "CATALOG_CONFIGURATION_RULE_REQUIRES",
                        ConfigurationRuleKind::Excludes => "CATALOG_CONFIGURATION_RULE_EXCLUDES",
                    }
                    .into(),
                    explanation: rule.explanation.clone(),
                    option_ids: vec![rule.when_option_id.clone(), rule.target_option_id.clone()],
                });
            }
        }

        let mut compatibility = BTreeMap::<&str, (&str, &str)>::new();
        for id in selected.iter() {
            let Some((_, option)) = options.get(id) else {
                continue;
            };
            if let (Some(key), Some(value)) = (
                option.compatibility_key.as_deref(),
                option.compatibility_value.as_deref(),
            ) {
                if let Some((previous, previous_id)) = compatibility.get(key) {
                    if *previous != value {
                        conflicts.push(ConfigurationConflict {
                            code: "CATALOG_CONFIGURATION_COMPATIBILITY_CONFLICT".into(),
                            explanation: format!(
                                "Selected options {previous_id} and {} have incompatible {key} values ({previous} and {value}).",
                                option.option_id
                            ),
                            option_ids: vec![(*previous_id).to_owned(), option.option_id.clone()],
                        });
                    }
                } else {
                    compatibility.insert(key, (value, &option.option_id));
                }
            }
        }

        for id in selected_bundle_ids {
            if !selected_bundles.insert(id.as_str()) {
                conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_BUNDLE_DUPLICATE".into(),
                    explanation: format!("Bundle {id} was selected more than once."),
                    option_ids: Vec::new(),
                });
            }
        }
        for bundle_id in &selected_bundles {
            match self
                .bundles
                .iter()
                .find(|bundle| bundle.bundle_id == *bundle_id)
            {
                None => conflicts.push(ConfigurationConflict {
                    code: "CATALOG_CONFIGURATION_BUNDLE_UNKNOWN".into(),
                    explanation: format!(
                        "Bundle {bundle_id} does not belong to this configuration version."
                    ),
                    option_ids: Vec::new(),
                }),
                Some(bundle) => {
                    let missing: Vec<String> = bundle
                        .option_ids
                        .iter()
                        .filter(|id| !selected.contains(id.as_str()))
                        .cloned()
                        .collect();
                    if !missing.is_empty() {
                        conflicts.push(ConfigurationConflict {
                            code: "CATALOG_CONFIGURATION_BUNDLE_INCOMPLETE".into(),
                            explanation: format!(
                                "Bundle {} requires all of its options to be selected.",
                                bundle.label
                            ),
                            option_ids: missing,
                        });
                    }
                }
            }
        }

        let valid = conflicts.is_empty();
        let snapshot = valid.then(|| {
            let selected_ref = &selected;
            let mut selected_options: Vec<SelectedConfigurationOption> = self
                .option_groups
                .iter()
                .flat_map(|group| {
                    group.options.iter().filter_map(|option| {
                        selected_ref.contains(option.option_id.as_str()).then(|| {
                            SelectedConfigurationOption {
                                group_id: group.group_id.clone(),
                                group_label: group.label.clone(),
                                option_id: option.option_id.clone(),
                                option_label: option.label.clone(),
                            }
                        })
                    })
                })
                .collect();
            selected_options.sort_by(|a, b| a.option_id.cmp(&b.option_id));
            let mut option_ids: Vec<String> = selected_option_ids.to_vec();
            option_ids.sort();
            let mut bundle_ids: Vec<String> = selected_bundle_ids.to_vec();
            bundle_ids.sort();
            ConfigurationSnapshot {
                configuration_id: self.configuration_id.clone(),
                configuration_version_id: self.version_id.clone(),
                configuration_version_number: self.version_number,
                item_id: self.item_id.clone(),
                item_version_id: self.item_version_id.clone(),
                family: self.family.clone(),
                category: self.category.clone(),
                selected_option_ids: option_ids,
                selected_bundle_ids: bundle_ids,
                selected_options,
            }
        });
        ConfigurationValidation {
            valid,
            conflicts,
            snapshot,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn published_configuration() -> CatalogConfigurationVersion {
        let mut value = CatalogConfigurationVersion::new(
            "config-workstation".into(),
            "config-v1".into(),
            1,
            "item-workstation".into(),
            "item-v1".into(),
            "Computers".into(),
            "Workstations".into(),
            vec![
                ConfigurationOptionGroup {
                    group_id: "group-cpu".into(),
                    label: "Processor".into(),
                    minimum_selections: 1,
                    maximum_selections: 1,
                    options: vec![
                        ConfigurationOption {
                            option_id: "cpu-x86".into(),
                            label: "x86".into(),
                            required_option_ids: vec![],
                            incompatible_option_ids: vec![],
                            compatibility_key: Some("architecture".into()),
                            compatibility_value: Some("x86".into()),
                        },
                        ConfigurationOption {
                            option_id: "cpu-arm".into(),
                            label: "ARM".into(),
                            required_option_ids: vec!["os-macos".into()],
                            incompatible_option_ids: vec![],
                            compatibility_key: Some("architecture".into()),
                            compatibility_value: Some("arm".into()),
                        },
                    ],
                },
                ConfigurationOptionGroup {
                    group_id: "group-os".into(),
                    label: "Operating system".into(),
                    minimum_selections: 1,
                    maximum_selections: 1,
                    options: vec![
                        ConfigurationOption {
                            option_id: "os-linux".into(),
                            label: "Linux".into(),
                            required_option_ids: vec![],
                            incompatible_option_ids: vec![],
                            compatibility_key: Some("platform".into()),
                            compatibility_value: Some("unix".into()),
                        },
                        ConfigurationOption {
                            option_id: "os-macos".into(),
                            label: "macOS".into(),
                            required_option_ids: vec![],
                            incompatible_option_ids: vec![],
                            compatibility_key: Some("platform".into()),
                            compatibility_value: Some("unix".into()),
                        },
                    ],
                },
            ],
            vec![ConfigurationBundle {
                bundle_id: "bundle-linux-x86".into(),
                label: "Linux x86 bundle".into(),
                option_ids: vec!["cpu-x86".into(), "os-linux".into()],
            }],
            vec![ConfigurationRule {
                rule_id: "rule-arm-macos".into(),
                kind: ConfigurationRuleKind::Requires,
                when_option_id: "cpu-arm".into(),
                target_option_id: "os-macos".into(),
                explanation: "ARM workstations require macOS.".into(),
            }],
            10,
        )
        .unwrap();
        value.published_at_unix_nanos = Some(20);
        value
    }

    #[test]
    fn validates_dependencies_bundles_and_returns_a_version_pinned_snapshot() {
        let config = published_configuration();
        let valid = config.validate_selection(
            &["cpu-x86".into(), "os-linux".into()],
            &["bundle-linux-x86".into()],
        );
        assert!(valid.valid);
        assert!(valid.conflicts.is_empty());
        let snapshot = valid.snapshot.unwrap();
        assert_eq!(snapshot.configuration_version_id, "config-v1");
        assert_eq!(snapshot.item_version_id, "item-v1");
        assert_eq!(snapshot.selected_option_ids, vec!["cpu-x86", "os-linux"]);
        assert_eq!(snapshot.selected_bundle_ids, vec!["bundle-linux-x86"]);
    }

    #[test]
    fn returns_actionable_dependency_group_and_bundle_conflicts() {
        let config = published_configuration();
        let invalid = config.validate_selection(
            &["cpu-arm".into(), "os-linux".into()],
            &["bundle-linux-x86".into()],
        );
        assert!(!invalid.valid);
        assert!(invalid.snapshot.is_none());
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_DEPENDENCY_MISSING")
        );
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_BUNDLE_INCOMPLETE")
        );
    }

    #[test]
    fn rejects_incompatible_options_when_only_the_higher_id_declares_the_conflict() {
        let mut config = published_configuration();
        config.option_groups[1].options[0]
            .incompatible_option_ids
            .push("cpu-x86".into());

        let invalid = config.validate_selection(
            &["cpu-x86".into(), "os-linux".into()],
            &[],
        );
        assert!(!invalid.valid);
        let conflicts: Vec<_> = invalid
            .conflicts
            .iter()
            .filter(|conflict| conflict.code == "CATALOG_CONFIGURATION_INCOMPATIBLE_OPTIONS")
            .collect();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].option_ids, vec!["cpu-x86", "os-linux"]);
    }

    #[test]
    fn rejects_unknown_duplicate_and_unpublished_selection() {
        let mut config = published_configuration();
        config.published_at_unix_nanos = None;
        let invalid =
            config.validate_selection(&["cpu-x86".into(), "cpu-x86".into(), "unknown".into()], &[]);
        assert!(!invalid.valid);
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_NOT_PUBLISHED")
        );
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_OPTION_DUPLICATE")
        );
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_OPTION_UNKNOWN")
        );
        assert!(
            invalid
                .conflicts
                .iter()
                .any(|c| c.code == "CATALOG_CONFIGURATION_SELECTION_REQUIRED")
        );
    }

    #[test]
    fn definition_rejects_dangling_dependencies_and_duplicate_options() {
        let mut config = published_configuration();
        config.option_groups[0].options[0]
            .required_option_ids
            .push("missing".into());
        assert_eq!(
            config.validate_definition().unwrap_err().code,
            "CATALOG_CONFIGURATION_OPTION_REFERENCE_INVALID"
        );
        config.option_groups[0].options[0]
            .required_option_ids
            .clear();
        config.option_groups[1].options[0].option_id = "cpu-x86".into();
        assert_eq!(
            config.validate_definition().unwrap_err().code,
            "CATALOG_CONFIGURATION_OPTION_INVALID"
        );
    }
}
