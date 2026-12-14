use crate::ImportParserProfile;
use crm_module_sdk::{ErrorCategory, FieldName, FieldViolation, SdkError};
use std::collections::{BTreeMap, BTreeSet};

pub const MAXIMUM_IMPORT_SOURCE_ROWS: usize = 100_000;
pub const MAXIMUM_IMPORT_SOURCE_COLUMNS: usize = 256;
pub const MAXIMUM_IMPORT_SOURCE_COLUMN_NAME_BYTES: usize = 160;
pub const MAXIMUM_IMPORT_SOURCE_CELL_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImportSourceRow {
    pub row_position: u32,
    pub columns: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImportSource {
    headers: Vec<String>,
    rows: Vec<ParsedImportSourceRow>,
}

impl ParsedImportSource {
    pub fn headers(&self) -> &[String] {
        &self.headers
    }

    pub fn rows(&self) -> &[ParsedImportSourceRow] {
        &self.rows
    }

    pub fn row_count(&self) -> u32 {
        u32::try_from(self.rows.len()).expect("bounded import row count must fit u32")
    }

    pub fn rows_inclusive_from(
        &self,
        start_row_position: u32,
        maximum_rows: usize,
    ) -> Result<&[ParsedImportSourceRow], SdkError> {
        if start_row_position == 0 || maximum_rows == 0 {
            return Err(SdkError::invalid_argument(
                "customer_data.import.source_batch",
                "Source validation batch position and size must be positive",
            ));
        }
        let start = usize::try_from(start_row_position - 1).map_err(|_| {
            parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_BATCH_POSITION_INVALID",
                "customer_data.import.source_batch.start_row_position",
                "Source validation batch position is invalid.",
            )
        })?;
        if start > self.rows.len() {
            return Err(SdkError::invalid_argument(
                "customer_data.import.source_batch.start_row_position",
                "Source validation batch starts beyond the immutable source row range",
            ));
        }
        let end = start.saturating_add(maximum_rows).min(self.rows.len());
        Ok(&self.rows[start..end])
    }
}

pub fn parse_import_source(
    bytes: &[u8],
    profile: &ImportParserProfile,
) -> Result<ParsedImportSource, SdkError> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(false)
        .delimiter(profile.delimiter())
        .quote(profile.quote())
        .double_quote(true)
        .from_reader(bytes);

    let raw_headers = reader
        .headers()
        .map_err(|error| csv_error("CUSTOMER_DATA_IMPORT_SOURCE_HEADER_INVALID", error))?
        .clone();
    if raw_headers.is_empty() || raw_headers.len() > MAXIMUM_IMPORT_SOURCE_COLUMNS {
        return Err(parser_error(
            "CUSTOMER_DATA_IMPORT_SOURCE_COLUMN_COUNT_INVALID",
            "customer_data.import.source.headers",
            "Import source column count is invalid.",
        ));
    }

    let mut seen_headers = BTreeSet::new();
    let mut headers = Vec::with_capacity(raw_headers.len());
    for raw in &raw_headers {
        let canonical = raw.trim();
        if canonical.is_empty()
            || canonical.len() > MAXIMUM_IMPORT_SOURCE_COLUMN_NAME_BYTES
            || canonical.chars().any(char::is_control)
        {
            return Err(parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_HEADER_INVALID",
                "customer_data.import.source.headers",
                "Import source header is invalid.",
            ));
        }
        if !seen_headers.insert(canonical.to_owned()) {
            return Err(parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_HEADER_DUPLICATE",
                "customer_data.import.source.headers",
                "Import source contains duplicate canonical column names.",
            ));
        }
        headers.push(canonical.to_owned());
    }

    let mut rows = Vec::new();
    for result in reader.records() {
        if rows.len() >= MAXIMUM_IMPORT_SOURCE_ROWS {
            return Err(parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_ROW_LIMIT_EXCEEDED",
                "customer_data.import.source.rows",
                "Import source exceeds the maximum supported row count.",
            ));
        }
        let record =
            result.map_err(|error| csv_error("CUSTOMER_DATA_IMPORT_SOURCE_ROW_INVALID", error))?;
        if record.len() != headers.len() {
            return Err(parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_ROW_WIDTH_INVALID",
                "customer_data.import.source.rows",
                "Import source row width does not match the immutable header width.",
            ));
        }
        let mut columns = BTreeMap::new();
        for (header, value) in headers.iter().zip(record.iter()) {
            if value.len() > MAXIMUM_IMPORT_SOURCE_CELL_BYTES {
                return Err(parser_error(
                    "CUSTOMER_DATA_IMPORT_SOURCE_CELL_TOO_LARGE",
                    "customer_data.import.source.rows",
                    "Import source cell exceeds the maximum supported size.",
                ));
            }
            columns.insert(header.clone(), value.to_owned());
        }
        let row_position = u32::try_from(rows.len() + 1).map_err(|_| {
            parser_error(
                "CUSTOMER_DATA_IMPORT_SOURCE_ROW_POSITION_INVALID",
                "customer_data.import.source.rows",
                "Import source row position is invalid.",
            )
        })?;
        rows.push(ParsedImportSourceRow {
            row_position,
            columns,
        });
    }

    if rows.is_empty() {
        return Err(parser_error(
            "CUSTOMER_DATA_IMPORT_SOURCE_EMPTY",
            "customer_data.import.source.rows",
            "Import source must contain at least one data row.",
        ));
    }

    Ok(ParsedImportSource { headers, rows })
}

/// Byte-preserving minimization of explicitly selected CSV data records.
/// The caller owns authorization, attribution and durable disposition.
/// No external identifier or other original cell in a selected record is
/// retained in the returned payload. Unselected record bytes are untouched.
/// Reparse under the same immutable profile before permitting persistence.
pub fn minimize_import_source_rows(
    bytes: &[u8],
    profile: &ImportParserProfile,
    positions: &BTreeSet<u32>,
) -> Result<Vec<u8>, SdkError> {
    let invalid = || {
        parser_error(
            "CUSTOMER_DATA_IMPORT_SOURCE_PRIVACY_SELECTION_INVALID",
            "customer_data.import.source.rows",
            "Source minimization requires an exact, nonempty valid row selection.",
        )
    };
    let original = parse_import_source(bytes, profile)?;
    if profile.delimiter() == b' ' || profile.quote() == b' ' {
        return Err(invalid());
    }
    if positions.is_empty()
        || positions
            .iter()
            .any(|position| *position == 0 || *position > original.row_count())
    {
        return Err(invalid());
    }
    let bom = usize::from(bytes.starts_with(b"\xEF\xBB\xBF")) * 3;
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(false)
        .delimiter(profile.delimiter())
        .quote(profile.quote())
        .double_quote(true)
        .from_reader(&bytes[bom..]);
    reader
        .headers()
        .map_err(|error| csv_error("CUSTOMER_DATA_IMPORT_SOURCE_HEADER_INVALID", error))?;
    let mut result = bytes.to_vec();
    let mut record = csv::StringRecord::new();
    let mut position = 0u32;
    while reader
        .read_record(&mut record)
        .map_err(|error| csv_error("CUSTOMER_DATA_IMPORT_SOURCE_ROW_INVALID", error))?
    {
        position = position.checked_add(1).ok_or_else(invalid)?;
        if !positions.contains(&position) {
            continue;
        }
        let mut start = usize::try_from(record.position().ok_or_else(invalid)?.byte())
            .map_err(|_| invalid())?
            .checked_add(bom)
            .ok_or_else(invalid)?;
        let end = usize::try_from(reader.position().byte())
            .map_err(|_| invalid())?
            .checked_add(bom)
            .ok_or_else(invalid)?;
        // csv-core can leave the LF of a CRLF terminator pending at
        // the next record position; keep preceding separators unchanged.
        while start < end && matches!(bytes.get(start), Some(b'\r' | b'\n')) {
            start += 1;
        }
        let span = result.get_mut(start..end).ok_or_else(invalid)?;
        // Preserve the record terminator exactly (CRLF, LF, CR or EOF).
        let terminator = if span.ends_with(b"\r\n") {
            2
        } else if span.ends_with(b"\n") || span.ends_with(b"\r") {
            1
        } else {
            0
        };
        let body_len = span.len().checked_sub(terminator).ok_or_else(invalid)?;
        // Nonempty whitespace placeholders and empty fields.
        // Fixed byte length keeps the existing D1 chunk coordinates valid.
        // A space is nonempty to the CSV parser, even for one-column rows.
        if body_len < record.len().max(1) {
            // A legal row of all empty cells is already non-personal, but
            // this operation does not silently classify it as disposed.
            return Err(invalid());
        }
        let body = &mut span[..body_len];
        body.fill(b' ');
        for cell in 1..record.len() {
            body[cell] = profile.delimiter();
        }
    }
    if position != original.row_count() {
        return Err(invalid());
    }
    let minimized = parse_import_source(&result, profile)?;
    if minimized.headers() != original.headers()
        || minimized.row_count() != original.row_count()
        || result.len() != bytes.len()
    {
        return Err(invalid());
    }
    for (before, after) in original.rows().iter().zip(minimized.rows()) {
        if before.row_position != after.row_position
            || if positions.contains(&before.row_position) {
                after
                    .columns
                    .values()
                    .any(|value| !value.bytes().all(|byte| byte == b' '))
            } else {
                before != after
            }
        {
            return Err(invalid());
        }
    }
    Ok(result)
}

fn csv_error(code: &'static str, error: csv::Error) -> SdkError {
    parser_error(
        code,
        "customer_data.import.source",
        "Import source bytes are not valid for the immutable CSV parser profile.",
    )
    .with_internal_reference(error.to_string())
}

fn parser_error(code: &'static str, field: &'static str, safe_message: &'static str) -> SdkError {
    let mut error = SdkError::new(code, ErrorCategory::InvalidArgument, false, safe_message);
    error.field_violations.push(FieldViolation {
        field: FieldName::try_new(field).expect("static import source parser field must be valid"),
        code: "INVALID".to_owned(),
        safe_message: safe_message.to_owned(),
    });
    error
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quoted_csv_with_canonical_headers_and_one_based_positions() {
        let profile = ImportParserProfile::csv_v1(b',', b'"').unwrap();
        let parsed = parse_import_source(
            b" kind ,display_name\r\nperson,\"Ada, Countess of Lovelace\"\r\norganization,Analytical Engines Ltd\r\n",
            &profile,
        )
        .unwrap();

        assert_eq!(parsed.headers(), &["kind", "display_name"]);
        assert_eq!(parsed.row_count(), 2);
        assert_eq!(parsed.rows()[0].row_position, 1);
        assert_eq!(
            parsed.rows()[0].columns.get("display_name").unwrap(),
            "Ada, Countess of Lovelace"
        );
    }

    #[test]
    fn rejects_duplicate_headers_after_canonicalization() {
        let profile = ImportParserProfile::csv_v1(b',', b'"').unwrap();
        let error = parse_import_source(b"kind, kind \nperson,person\n", &profile).unwrap_err();
        assert_eq!(error.code, "CUSTOMER_DATA_IMPORT_SOURCE_HEADER_DUPLICATE");
    }

    #[test]
    fn minimizes_only_selected_record_bytes_with_quoted_newlines_and_bom() {
        let profile = ImportParserProfile::csv_v1(b',', b'"').unwrap();
        let original = b"\xEF\xBB\xBFexternal_id,name,notes\r\nother,\"Other, Inc\",unchanged\r\nsecret,\"Private\",\"line 1\r\nline 2\"\r\nlast,Final,keep";
        let result = minimize_import_source_rows(original, &profile, &BTreeSet::from([2])).unwrap();
        assert_eq!(result.len(), original.len());
        let before = parse_import_source(original, &profile).unwrap();
        let after = parse_import_source(&result, &profile).unwrap();
        assert_eq!(before.headers(), after.headers());
        assert_eq!(before.rows()[0], after.rows()[0]);
        assert_eq!(before.rows()[2], after.rows()[2]);
        assert!(
            after.rows()[1]
                .columns
                .values()
                .all(|value| value.trim().is_empty())
        );
        assert!(!String::from_utf8_lossy(&result).contains("secret"));
        assert!(!String::from_utf8_lossy(&result).contains("Private"));
        assert!(!String::from_utf8_lossy(&result).contains("line 2"));
        let prefix = b"\xEF\xBB\xBFexternal_id,name,notes\r\nother,\"Other, Inc\",unchanged\r\n";
        let suffix = b"last,Final,keep";
        assert!(result.starts_with(prefix));
        assert!(result.ends_with(suffix));
    }

    #[test]
    fn minimizes_multiple_rows_with_custom_delimiter_and_final_eof() {
        let profile = ImportParserProfile::csv_v1(b';', b'"').unwrap();
        let original = b"id;name\nfirst;Alpha\nsecond;\"B;eta\"\nthird;Gamma";
        let result =
            minimize_import_source_rows(original, &profile, &BTreeSet::from([1, 3])).unwrap();
        let before = parse_import_source(original, &profile).unwrap();
        let after = parse_import_source(&result, &profile).unwrap();
        assert_eq!(before.rows()[1], after.rows()[1]);
        assert_eq!(result.len(), original.len());
        assert!(
            result
                .windows(b"second;\"B;eta\"\n".len())
                .any(|window| window == b"second;\"B;eta\"\n")
        );
        assert!(
            after.rows()[0]
                .columns
                .values()
                .all(|value| value.trim().is_empty())
        );
        assert!(
            after.rows()[2]
                .columns
                .values()
                .all(|value| value.trim().is_empty())
        );
    }

    #[test]
    fn source_minimization_rejects_empty_or_out_of_range_selection() {
        let profile = ImportParserProfile::csv_v1(b',', b'"').unwrap();
        let bytes = b"id,name\nprivate,Name";
        for positions in [BTreeSet::new(), BTreeSet::from([0]), BTreeSet::from([2])] {
            assert_eq!(
                minimize_import_source_rows(bytes, &profile, &positions)
                    .unwrap_err()
                    .code,
                "CUSTOMER_DATA_IMPORT_SOURCE_PRIVACY_SELECTION_INVALID"
            );
        }
    }
}
