//! Shared D1 predicate for the original Party/Account name searches.
//! No stored search state or authorization: callers retain tenant and filters.
use std::collections::BTreeSet;
use wasm_bindgen::JsValue;
use worker::Result;

#[derive(Default)]
pub(super) struct NameSearch<'a> {
    literal: &'a str,
    normalized: String,
    patterns: Vec<String>,
}

impl<'a> NameSearch<'a> {
    pub(super) fn new(
        literal: &'a str,
        tolerate_typos: bool,
    ) -> std::result::Result<Self, &'static str> {
        let normalized = crm_core_contracts::nfc_text_key(literal);
        let patterns = if tolerate_typos {
            if !(4..=32).contains(&normalized.chars().count())
                || normalized.chars().any(char::is_control)
            {
                return Err("typo search requires 4 to 32 characters without controls");
            }
            typo_patterns(&normalized)
        } else {
            Vec::new()
        };
        Ok(Self {
            literal,
            normalized,
            patterns,
        })
    }

    pub(super) fn append_filter(
        &self,
        query: &mut String,
        params: &mut Vec<JsValue>,
    ) -> Result<()> {
        if self.literal.is_empty() {
            return Ok(());
        }
        query.push_str(" AND (instr(search_name,?)>0 OR instr(id,?)>0");
        params.extend([
            JsValue::from_str(&self.normalized),
            JsValue::from_str(self.literal),
        ]);
        if !self.patterns.is_empty() {
            // One bound array keeps the SQL parameter count independent of
            // the number of patterns; all variants are generated, never SQL.
            query.push_str(
                " OR EXISTS (SELECT 1 FROM json_each(?) AS typo WHERE search_name GLOB typo.value)",
            );
            let patterns = serde_json::to_string(&self.patterns)
                .map_err(|error| worker::Error::RustError(error.to_string()))?;
            params.push(JsValue::from_str(&patterns));
        }
        query.push(')');
        Ok(())
    }
}

fn typo_patterns(normalized: &str) -> Vec<String> {
    // SQLite GLOB is case-sensitive and '?' matches one Unicode character.
    // Escape the user's literal metacharacters before adding our own wildcards.
    let parts: Vec<String> = normalized
        .chars()
        .map(|ch| match ch {
            '[' => "[[]".to_owned(),
            '*' => "[*]".to_owned(),
            '?' => "[?]".to_owned(),
            _ => ch.to_string(),
        })
        .collect();
    let mut patterns = BTreeSet::new();
    for index in 0..parts.len() {
        let mut removed = parts.clone();
        removed.remove(index);
        patterns.insert(format!("*{}*", removed.concat()));

        let mut replaced = parts.clone();
        replaced[index] = "?".into();
        patterns.insert(format!("*{}*", replaced.concat()));

        if index + 1 < parts.len() {
            let mut swapped = parts.clone();
            swapped.swap(index, index + 1);
            patterns.insert(format!("*{}*", swapped.concat()));
        }
    }
    for index in 0..=parts.len() {
        let mut inserted = parts.clone();
        inserted.insert(index, "?".into());
        patterns.insert(format!("*{}*", inserted.concat()));
    }
    patterns.into_iter().collect()
}
