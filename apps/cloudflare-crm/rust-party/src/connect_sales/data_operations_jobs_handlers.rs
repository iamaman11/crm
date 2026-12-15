//! Typed v2 Connect adapters for durable CSV Import/Export Jobs.
//! The adapter only translates protobuf values. Rust domain models own all decisions.
use super::super::customer_data_operations_jobs as owner;
use super::*;
use crm_customer_data_operations::{
    ExternalPartyIdentifierDigest, ImportJob, ImportJobId, ImportJobStatus, ImportParserProfile,
    ImportRowStatus, MappingVersionId, PartialExecutionPolicy, PartyExportField, PartyExportJob,
    PartyExportJobStatus, PartyExportKindFilter, PartyExportProfile, PartyExportScope,
    PartyExportSpecification, PartyImportKind, PartyImportMapping, RowIdentitySource,
    SourceSystemId, TargetPartyId,
};

pub(super) struct CustomerDataOperationsJobsV2Service {
    pub(super) env: Arc<Env>,
    pub(super) actor: access::Actor,
    pub(super) request_id: String,
}

impl OwnedService for CustomerDataOperationsJobsV2Service {
    const OWNER: &'static str = crm_customer_data_operations::MODULE_ID;
}

impl CustomerDataOperationsJobsV2Service {
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }

    fn source_view(value: &owner::SourceArtifactSnapshot) -> csv_wire::PartyImportSourceArtifact {
        csv_wire::PartyImportSourceArtifact {
            artifact_id: value.id.clone(),
            expected_size_bytes: value.expected_size_bytes,
            expected_sha256_hex: value.expected_sha256_hex.clone(),
            received_size_bytes: value.received_size_bytes,
            next_chunk_index: value.next_chunk_index,
            finalized: value.finalized,
            ..Default::default()
        }
    }

    fn receipt(
        request_id: &str,
        version: i64,
        replayed: bool,
        original: String,
    ) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: request_id.to_owned(),
            resource_version: version,
            replayed,
            original_request_id: Some(original),
            ..Default::default()
        }
    }

    fn sync_profile() -> csv_wire::SyncContractProfile {
        use csv_wire::SyncContractOperation as Op;
        csv_wire::SyncContractProfile {
            schema_version: crm_customer_data_operations::sync_contract::SCHEMA_VERSION,
            operations: vec![
                Op::SYNC_CONTRACT_OPERATION_INBOUND_CHECKPOINT.into(),
                Op::SYNC_CONTRACT_OPERATION_OUTBOUND_RECORD.into(),
                Op::SYNC_CONTRACT_OPERATION_OUTBOUND_ACKNOWLEDGEMENT.into(),
                Op::SYNC_CONTRACT_OPERATION_RECEIPT_RECOVERY.into(),
            ],
            external_delivery_authorized: false,
            ..Default::default()
        }
    }

    fn contract_wire(item: owner::Contract) -> csv_wire::SyncContract {
        use crm_customer_data_operations::sync_contract::{SCHEMA_VERSION, SyncContractState};
        csv_wire::SyncContract {
            source_id: item.source_id,
            schema_version: SCHEMA_VERSION,
            revision: item.revision,
            state: match item.state {
                SyncContractState::Active => {
                    csv_wire::SyncContractState::SYNC_CONTRACT_STATE_ACTIVE
                }
                SyncContractState::Suspended => {
                    csv_wire::SyncContractState::SYNC_CONTRACT_STATE_SUSPENDED
                }
            }
            .into(),
            reason: item.reason,
            actor: item.actor,
            original_request_id: item.original_request_id,
            operations: Self::sync_profile().operations,
            external_delivery_authorized: false,
            ..Default::default()
        }
    }

    fn contract_pin(
        schema: Option<u32>,
        revision: Option<i64>,
    ) -> std::result::Result<i64, ConnectError> {
        crm_customer_data_operations::sync_contract::compatible(schema, revision)
            .map_err(|error| ConnectError::invalid_argument(error.code))
    }

    fn sync_checkpoint(item: owner::InboundCheckpoint) -> csv_wire::InboundSyncCheckpoint {
        csv_wire::InboundSyncCheckpoint {
            source_id: item.source_id,
            sequence: item.sequence,
            cursor_sha256: item.cursor_sha256,
            import_job_id: item.import_job_id,
            import_job_version: item.import_job_version,
            mapping_version_id: item.mapping_version_id,
            artifact_sha256: item.artifact_sha256,
            ..Default::default()
        }
    }

    fn import_job_view(job: &ImportJob, artifact_id: &str, source_id: &str) -> csv_wire::ImportJob {
        let snapshot = job.snapshot();
        let status = match job.status() {
            ImportJobStatus::Created => csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_CREATED,
            ImportJobStatus::Validated => csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_VALIDATED,
            ImportJobStatus::Executing => csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_EXECUTING,
            ImportJobStatus::Completed => csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_COMPLETED,
            ImportJobStatus::Cancelled => csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_CANCELLED,
        };
        let policy = match snapshot.partial_execution_policy {
            PartialExecutionPolicy::AllValidRows => {
                csv_wire::PartialExecutionPolicy::PARTIAL_EXECUTION_POLICY_ALL_VALID_ROWS
            }
            PartialExecutionPolicy::RequireAllValid => {
                csv_wire::PartialExecutionPolicy::PARTIAL_EXECUTION_POLICY_REQUIRE_ALL_VALID
            }
        };
        let profile = job.source().parser_profile();
        let mapping = job.mapping();
        csv_wire::ImportJob {
            source_system_id: job.source().source_system_id().as_str().to_owned(),
            parser_profile: Some(csv_wire::ImportParserProfile {
                format: csv_wire::ImportSourceFormat::IMPORT_SOURCE_FORMAT_CSV.into(),
                encoding: csv_wire::ImportTextEncoding::IMPORT_TEXT_ENCODING_UTF8.into(),
                delimiter_ascii: u32::from(profile.delimiter()),
                quote_ascii: u32::from(profile.quote()),
                header_mode: csv_wire::ImportHeaderMode::IMPORT_HEADER_MODE_REQUIRED_FIRST_ROW
                    .into(),
                parser_version: csv_wire::ImportParserVersion::IMPORT_PARSER_VERSION_CSV_V1.into(),
                canonicalization_version:
                    csv_wire::ImportCanonicalizationVersion::IMPORT_CANONICALIZATION_VERSION_V1
                        .into(),
                ..Default::default()
            })
            .into(),
            mapping: Some(csv_wire::PartyImportMapping {
                target_party_id_column: mapping.target_party_id_column().map(str::to_owned),
                party_kind_column: mapping.party_kind_column().to_owned(),
                display_name_column: mapping.display_name_column().to_owned(),
                source_external_id_column: mapping.source_external_id_column().map(str::to_owned),
                external_row_key_column: mapping.external_row_key_column().map(str::to_owned),
                ..Default::default()
            })
            .into(),
            import_job_id: job.job_id().as_str().to_owned(),
            source_artifact_id: artifact_id.to_owned(),
            source_id: source_id.to_owned(),
            source_name: job.source().source_name().to_owned(),
            source_sha256_hex: job.source().content_sha256().to_owned(),
            parser_profile_version: job
                .source()
                .parser_profile()
                .parser_version()
                .code()
                .to_owned(),
            mapping_version_id: job.mapping_version_id().as_str().to_owned(),
            partial_execution_policy: policy.into(),
            status: status.into(),
            total_rows: job.total_rows(),
            valid_rows: job.valid_rows(),
            invalid_rows: job.invalid_rows(),
            succeeded_rows: job.succeeded_rows(),
            checkpoint_row_position: job.checkpoint_row_position(),
            created_at_unix_nanos: snapshot.created_at_unix_nanos,
            updated_at_unix_nanos: snapshot.updated_at_unix_nanos,
            version: job.version(),
            ..Default::default()
        }
    }

    pub(super) fn import_row_view(readback: &owner::ImportRowReadback) -> csv_wire::ImportRow {
        let row = &readback.row;
        let snapshot = row.snapshot();
        let status = match row.status() {
            ImportRowStatus::Pending => csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_UNSPECIFIED,
            ImportRowStatus::Valid => csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_VALID,
            ImportRowStatus::Invalid => csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_INVALID,
            ImportRowStatus::FailedRetryable => {
                csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_FAILED_RETRYABLE
            }
            ImportRowStatus::Succeeded => csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_SUCCEEDED,
        };
        let (target_party_id, kind, display_name) = match snapshot.prepared_party.as_ref() {
            Some(prepared) => (
                prepared.party_id().as_str().to_owned(),
                match prepared.kind() {
                    PartyImportKind::Person => csv_wire::PartyImportKind::PARTY_IMPORT_KIND_PERSON,
                    PartyImportKind::Organization => {
                        csv_wire::PartyImportKind::PARTY_IMPORT_KIND_ORGANIZATION
                    }
                },
                prepared.display_name().to_owned(),
            ),
            None => (
                String::new(),
                csv_wire::PartyImportKind::PARTY_IMPORT_KIND_UNSPECIFIED,
                String::new(),
            ),
        };
        let external_key = match &snapshot.identity_source {
            RowIdentitySource::ExternalKeySha256(value) => value.clone(),
            RowIdentitySource::Position(_) => String::new(),
        };
        csv_wire::ImportRow {
            import_row_id: row.row_id().as_str().to_owned(),
            row_position: row.row_position(),
            external_row_key_sha256: external_key,
            source_external_id_sha256: snapshot
                .source_external_id_sha256
                .as_ref()
                .map(|value| value.as_str().to_owned())
                .unwrap_or_default(),
            status: status.into(),
            target_party_id,
            kind: kind.into(),
            display_name,
            diagnostics: snapshot
                .diagnostics
                .iter()
                .map(|item| csv_wire::ImportRowDiagnostic {
                    code: item.code().to_owned(),
                    field: item.field().to_owned(),
                    ..Default::default()
                })
                .collect(),
            execution_attempts: snapshot.execution_attempts,
            last_execution_error_code: snapshot.last_execution_error_code.unwrap_or_default(),
            version: row.version(),
            expected_party_version: readback.expected_party_version,
            ..Default::default()
        }
    }

    async fn export_job_read_view(
        &self,
        job: &PartyExportJob,
        chunk_count: u32,
    ) -> std::result::Result<csv_wire::PartyExportJob, ConnectError> {
        let mut view = Self::export_job_view(job, chunk_count);
        view.privacy_stale =
            owner::export_privacy_stale(&self.d1()?, &self.actor.tenant, job.job_id().as_str())
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        Ok(view)
    }

    fn export_job_view(job: &PartyExportJob, chunk_count: u32) -> csv_wire::PartyExportJob {
        let kind_filter = match job.specification().scope().kind_filter() {
            None => csv_wire::PartyExportKind::PARTY_EXPORT_KIND_ALL,
            Some(PartyExportKindFilter::Person) => {
                csv_wire::PartyExportKind::PARTY_EXPORT_KIND_PERSON
            }
            Some(PartyExportKindFilter::Organization) => {
                csv_wire::PartyExportKind::PARTY_EXPORT_KIND_ORGANIZATION
            }
        };
        let status = match job.status() {
            PartyExportJobStatus::Created => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_CREATED
            }
            PartyExportJobStatus::Selecting => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_SELECTING
            }
            PartyExportJobStatus::Ready => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_READY
            }
            PartyExportJobStatus::Executing => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_EXECUTING
            }
            PartyExportJobStatus::Completed => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_COMPLETED
            }
            PartyExportJobStatus::FailedRetryable => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_FAILED_RETRYABLE
            }
            PartyExportJobStatus::Cancelled => {
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_CANCELLED
            }
        };
        let selection = job.selection();
        let artifact = job.artifact();
        csv_wire::PartyExportJob {
            export_job_id: job.job_id().as_str().to_owned(),
            kind_filter: kind_filter.into(),
            maximum_resources: job.specification().scope().maximum_resources(),
            privacy_case_id: job
                .specification()
                .scope()
                .privacy_subject()
                .map(|s| s.case_id().as_str().to_owned()),
            privacy_case_version: job
                .specification()
                .scope()
                .privacy_subject()
                .map(|s| s.case_version()),
            privacy_subject_party_id: job
                .specification()
                .scope()
                .privacy_subject()
                .map(|s| s.party_id().as_str().to_owned()),
            specification_version_id: job.specification().version_id().as_str().to_owned(),
            fields: job
                .specification()
                .profile()
                .fields()
                .iter()
                .map(|field| Self::export_field_wire(*field).into())
                .collect(),
            status: status.into(),
            selected_resources: selection.map_or(0, |value| value.selected_resources()),
            checkpoint_manifest_position: job.checkpoint_manifest_position(),
            execution_attempts: job.execution_attempts(),
            last_execution_error_code: job
                .last_execution_error_code()
                .unwrap_or_default()
                .to_owned(),
            artifact_id: artifact
                .map_or_else(String::new, |value| value.artifact_id().as_str().to_owned()),
            content_sha256_hex: artifact
                .map_or_else(String::new, |value| value.content_sha256().to_owned()),
            size_bytes: artifact.map_or(0, |value| value.size_bytes()),
            chunk_count,
            created_at_unix_nanos: job.created_at_unix_nanos(),
            updated_at_unix_nanos: job.updated_at_unix_nanos(),
            version: job.version(),
            ..Default::default()
        }
    }

    fn parser_profile(
        value: Option<&csv_wire::ImportParserProfile>,
    ) -> std::result::Result<ImportParserProfile, ConnectError> {
        let value = value.ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_DATA_IMPORT_PARSER_PROFILE_REQUIRED")
        })?;
        if value.format != csv_wire::ImportSourceFormat::IMPORT_SOURCE_FORMAT_CSV
            || value.encoding != csv_wire::ImportTextEncoding::IMPORT_TEXT_ENCODING_UTF8
            || value.header_mode
                != csv_wire::ImportHeaderMode::IMPORT_HEADER_MODE_REQUIRED_FIRST_ROW
            || value.parser_version != csv_wire::ImportParserVersion::IMPORT_PARSER_VERSION_CSV_V1
            || value.canonicalization_version
                != csv_wire::ImportCanonicalizationVersion::IMPORT_CANONICALIZATION_VERSION_V1
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_IMPORT_PARSER_PROFILE_UNSUPPORTED",
            ));
        }
        let delimiter = u8::try_from(value.delimiter_ascii).map_err(|_| {
            ConnectError::invalid_argument("CUSTOMER_DATA_IMPORT_DELIMITER_INVALID")
        })?;
        let quote = u8::try_from(value.quote_ascii)
            .map_err(|_| ConnectError::invalid_argument("CUSTOMER_DATA_IMPORT_QUOTE_INVALID"))?;
        ImportParserProfile::csv_v1(delimiter, quote)
            .map_err(|error| ConnectError::invalid_argument(error.code))
    }

    fn import_mapping(
        value: Option<&csv_wire::PartyImportMapping>,
    ) -> std::result::Result<PartyImportMapping, ConnectError> {
        let value = value.ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_DATA_IMPORT_MAPPING_REQUIRED")
        })?;
        PartyImportMapping::try_new(
            value.target_party_id_column.clone(),
            value.party_kind_column.clone(),
            value.display_name_column.clone(),
            value.source_external_id_column.clone(),
            value.external_row_key_column.clone(),
        )
        .map_err(|error| ConnectError::invalid_argument(error.code))
    }

    fn check_mapping_pin(
        mapping: &PartyImportMapping,
        expected: Option<&str>,
    ) -> std::result::Result<(), ConnectError> {
        if let Some(expected) = expected {
            let actual = mapping
                .version_id()
                .map_err(|error| ConnectError::invalid_argument(error.code))?;
            if actual.as_str() != expected {
                return Err(ConnectError::failed_precondition(
                    "CUSTOMER_DATA_IMPORT_MAPPING_VERSION_MISMATCH",
                ));
            }
        }
        Ok(())
    }

    fn partial_policy(
        value: buffa::EnumValue<csv_wire::PartialExecutionPolicy>,
    ) -> std::result::Result<PartialExecutionPolicy, ConnectError> {
        match value {
            buffa::EnumValue::Known(
                csv_wire::PartialExecutionPolicy::PARTIAL_EXECUTION_POLICY_ALL_VALID_ROWS,
            ) => Ok(PartialExecutionPolicy::AllValidRows),
            buffa::EnumValue::Known(
                csv_wire::PartialExecutionPolicy::PARTIAL_EXECUTION_POLICY_REQUIRE_ALL_VALID,
            ) => Ok(PartialExecutionPolicy::RequireAllValid),
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_IMPORT_PARTIAL_EXECUTION_POLICY_INVALID",
            )),
        }
    }

    fn export_field_wire(field: PartyExportField) -> csv_wire::PartyExportField {
        match field {
            PartyExportField::PartyId => csv_wire::PartyExportField::PARTY_EXPORT_FIELD_PARTY_ID,
            PartyExportField::Kind => csv_wire::PartyExportField::PARTY_EXPORT_FIELD_KIND,
            PartyExportField::DisplayName => {
                csv_wire::PartyExportField::PARTY_EXPORT_FIELD_DISPLAY_NAME
            }
            PartyExportField::ResourceVersion => {
                csv_wire::PartyExportField::PARTY_EXPORT_FIELD_RESOURCE_VERSION
            }
        }
    }

    fn export_kind(
        value: buffa::EnumValue<csv_wire::PartyExportKind>,
    ) -> std::result::Result<Option<PartyExportKindFilter>, ConnectError> {
        match value {
            buffa::EnumValue::Known(csv_wire::PartyExportKind::PARTY_EXPORT_KIND_UNSPECIFIED) => {
                Err(ConnectError::invalid_argument(
                    "CUSTOMER_DATA_EXPORT_KIND_INVALID",
                ))
            }
            buffa::EnumValue::Known(csv_wire::PartyExportKind::PARTY_EXPORT_KIND_ALL) => Ok(None),
            buffa::EnumValue::Known(csv_wire::PartyExportKind::PARTY_EXPORT_KIND_PERSON) => {
                Ok(Some(PartyExportKindFilter::Person))
            }
            buffa::EnumValue::Known(csv_wire::PartyExportKind::PARTY_EXPORT_KIND_ORGANIZATION) => {
                Ok(Some(PartyExportKindFilter::Organization))
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_EXPORT_KIND_INVALID",
            )),
        }
    }

    fn import_status_filter(
        value: buffa::EnumValue<csv_wire::ImportJobStatus>,
    ) -> std::result::Result<Option<&'static str>, ConnectError> {
        match value {
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_UNSPECIFIED) => {
                Ok(None)
            }
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_CREATED) => {
                Ok(Some("created"))
            }
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_VALIDATED) => {
                Ok(Some("validated"))
            }
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_EXECUTING) => {
                Ok(Some("executing"))
            }
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_COMPLETED) => {
                Ok(Some("completed"))
            }
            buffa::EnumValue::Known(csv_wire::ImportJobStatus::IMPORT_JOB_STATUS_CANCELLED) => {
                Ok(Some("cancelled"))
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_IMPORT_STATUS_FILTER_INVALID",
            )),
        }
    }

    fn import_row_status_filter(
        value: buffa::EnumValue<csv_wire::ImportRowStatus>,
    ) -> std::result::Result<Option<&'static str>, ConnectError> {
        match value {
            buffa::EnumValue::Known(csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_UNSPECIFIED) => {
                Ok(None)
            }
            buffa::EnumValue::Known(csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_VALID) => {
                Ok(Some("valid"))
            }
            buffa::EnumValue::Known(csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_INVALID) => {
                Ok(Some("invalid"))
            }
            buffa::EnumValue::Known(
                csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_FAILED_RETRYABLE,
            ) => Ok(Some("failed_retryable")),
            buffa::EnumValue::Known(csv_wire::ImportRowStatus::IMPORT_ROW_STATUS_SUCCEEDED) => {
                Ok(Some("succeeded"))
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_IMPORT_ROW_STATUS_FILTER_INVALID",
            )),
        }
    }

    fn export_status_filter(
        value: buffa::EnumValue<csv_wire::PartyExportJobStatus>,
    ) -> std::result::Result<Option<&'static str>, ConnectError> {
        match value {
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_UNSPECIFIED,
            ) => Ok(None),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_CREATED,
            ) => Ok(Some("created")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_SELECTING,
            ) => Ok(Some("selecting")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_READY,
            ) => Ok(Some("ready")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_EXECUTING,
            ) => Ok(Some("executing")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_COMPLETED,
            ) => Ok(Some("completed")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_FAILED_RETRYABLE,
            ) => Ok(Some("failed_retryable")),
            buffa::EnumValue::Known(
                csv_wire::PartyExportJobStatus::PARTY_EXPORT_JOB_STATUS_CANCELLED,
            ) => Ok(Some("cancelled")),
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_EXPORT_STATUS_FILTER_INVALID",
            )),
        }
    }

    fn encode_hex(bytes: &[u8]) -> String {
        let mut output = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            use std::fmt::Write as _;
            write!(&mut output, "{byte:02x}").expect("writing to String cannot fail");
        }
        output
    }

    fn decode_hex(value: &str) -> std::result::Result<Vec<u8>, ConnectError> {
        if !value.len().is_multiple_of(2) || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(ConnectError::internal(
                "CUSTOMER_DATA_EXPORT_DIGEST_INVALID",
            ));
        }
        let mut result = Vec::with_capacity(value.len() / 2);
        for pair in value.as_bytes().as_chunks::<2>().0 {
            let digit = |byte: u8| match byte {
                b'0'..=b'9' => byte - b'0',
                b'a'..=b'f' => byte - b'a' + 10,
                b'A'..=b'F' => byte - b'A' + 10,
                _ => 0,
            };
            result.push((digit(pair[0]) << 4) | digit(pair[1]));
        }
        Ok(result)
    }
}

impl csv_wire::CustomerDataOperationsSourceService for CustomerDataOperationsJobsV2Service {
    #[worker::send]
    async fn create_party_import_source_artifact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CreatePartyImportSourceArtifactRequest>,
    ) -> ServiceResult<csv_wire::CreatePartyImportSourceArtifactResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if input.expected_sha256.len() != 32 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SOURCE_SHA256_INVALID",
            ));
        }
        let sha = Self::encode_hex(&input.expected_sha256);
        let (artifact, replayed, original) = owner::create_source_artifact(
            &self.d1()?,
            &self.actor,
            input.expected_size_bytes,
            &sha,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CreatePartyImportSourceArtifact", &self.request_id))?;
        RpcResponse::ok(csv_wire::CreatePartyImportSourceArtifactResponse {
            source_artifact: Some(Self::source_view(&artifact)).into(),
            receipt: Some(Self::receipt(&self.request_id, 1, replayed, original)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn append_party_import_source_chunk(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::AppendPartyImportSourceChunkRequest>,
    ) -> ServiceResult<csv_wire::AppendPartyImportSourceChunkResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if input.chunk_sha256.len() != 32 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SOURCE_CHUNK_SHA256_INVALID",
            ));
        }
        let sha = Self::encode_hex(&input.chunk_sha256);
        let (artifact, replayed, original) = owner::append_source_chunk(
            &self.d1()?,
            &self.actor,
            owner::AppendSourceChunkInput {
                artifact_id: &input.artifact_id,
                chunk_index: input.chunk_index,
                chunk_sha256: &sha,
                chunk_bytes: &input.chunk_bytes,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("AppendPartyImportSourceChunk", &self.request_id))?;
        RpcResponse::ok(csv_wire::AppendPartyImportSourceChunkResponse {
            source_artifact: Some(Self::source_view(&artifact)).into(),
            replayed,
            receipt: Some(Self::receipt(
                &self.request_id,
                artifact.next_chunk_index as i64,
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn finalize_party_import_source_artifact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::FinalizePartyImportSourceArtifactRequest>,
    ) -> ServiceResult<csv_wire::FinalizePartyImportSourceArtifactResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (artifact, replayed, original) = owner::finalize_source_artifact(
            &self.d1()?,
            &self.actor,
            &input.artifact_id,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| {
            failure.connect("FinalizePartyImportSourceArtifact", &self.request_id)
        })?;
        RpcResponse::ok(csv_wire::FinalizePartyImportSourceArtifactResponse {
            source_artifact: Some(Self::source_view(&artifact)).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                artifact.next_chunk_index as i64,
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_party_import_job_from_source_artifact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CreatePartyImportJobFromSourceArtifactRequest>,
    ) -> ServiceResult<csv_wire::CreatePartyImportJobFromSourceArtifactResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let profile = Self::parser_profile(input.parser_profile.as_option())?;
        let mapping = Self::import_mapping(input.mapping.as_option())?;
        Self::check_mapping_pin(&mapping, input.expected_mapping_version_id.as_deref())?;
        let policy = Self::partial_policy(input.partial_execution_policy)?;
        let (job, replayed, original) = owner::create_import_job(
            &self.d1()?,
            &self.actor,
            owner::CreateImportJobInput {
                import_job_id: &input.import_job_id,
                artifact_id: &input.artifact_id,
                source_id: &input.source_id,
                source_name: &input.source_name,
                source_system_id: &input.source_system_id,
                parser_profile: profile,
                mapping,
                partial_policy: policy,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| {
            failure.connect("CreatePartyImportJobFromSourceArtifact", &self.request_id)
        })?;
        RpcResponse::ok(csv_wire::CreatePartyImportJobFromSourceArtifactResponse {
            import_job: Some(Self::import_job_view(
                &job,
                &input.artifact_id,
                &input.source_id,
            ))
            .into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn validate_party_import_source_batch(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ValidatePartyImportSourceBatchRequest>,
    ) -> ServiceResult<csv_wire::ValidatePartyImportSourceBatchResponse> {
        let input = req.to_owned_message();
        let info = owner::validate_source_batch(
            &self.d1()?,
            &self.actor.tenant,
            &input.artifact_id,
            input.start_row_position,
            input.max_rows,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("ValidatePartyImportSourceBatch", &self.request_id))?;
        RpcResponse::ok(csv_wire::ValidatePartyImportSourceBatchResponse {
            parsed_rows: info.parsed_rows,
            next_row_position: info.next_row_position,
            source_exhausted: info.source_exhausted,
            source_sha256_hex: info.source_sha256_hex,
            ..Default::default()
        })
    }
}

impl csv_wire::CustomerDataOperationsService for CustomerDataOperationsJobsV2Service {
    #[worker::send]
    async fn get_sync_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::GetSyncMutationReceiptRequest>,
    ) -> ServiceResult<csv_wire::GetSyncMutationReceiptResponse> {
        let source = SourceSystemId::try_new(req.source_id.to_owned())
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let input = req.to_owned_message();
        let db = self.d1()?;
        let proof = if let Some(envelope) = input.outbound_envelope_sha256 {
            if !input.receipt_idempotency_key.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_DATA_SYNC_RECEIPT_SELECTOR_CONFLICT",
                ));
            }
            let envelope = ExternalPartyIdentifierDigest::try_from_sha256(&envelope)
                .map_err(|error| ConnectError::invalid_argument(error.code))?;
            owner::outbound_receipt_proof(&db, &self.actor.tenant, source.as_str(), &envelope).await
        } else {
            if !(8..=120).contains(&input.receipt_idempotency_key.len()) {
                return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"));
            }
            owner::sync_receipt_proof(
                &db,
                &self.actor.tenant,
                source.as_str(),
                &input.receipt_idempotency_key,
            )
            .await
        }
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(csv_wire::GetSyncMutationReceiptResponse {
            confirmed_mutation: proof
                .map(|item| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: item.resource_version,
                    original_request_id: item.original_request_id,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_inbound_sync_checkpoint(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::GetInboundSyncCheckpointRequest>,
    ) -> ServiceResult<csv_wire::GetInboundSyncCheckpointResponse> {
        let source = SourceSystemId::try_new(req.source_id.to_owned())
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let input = req.to_owned_message();
        if input.contract_revision.is_some_and(|version| version < 0) {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SYNC_CONTRACT_REVISION_INVALID",
            ));
        }
        let db = self.d1()?;
        let contract = owner::read_contract(
            &db,
            &self.actor.tenant,
            source.as_str(),
            input.contract_revision,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .ok_or_else(|| ConnectError::not_found("CUSTOMER_DATA_SYNC_CONTRACT_NOT_FOUND"))?;
        let item = owner::inbound_checkpoint(&db, &self.actor.tenant, source.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("IMPORT_SOURCE_NOT_FOUND"))?;
        let reconciliation = owner::reconcile(&db, &self.actor.tenant, source.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let quota = owner::sync_quota(&db, &self.actor.tenant)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let invalid = || ConnectError::internal("CUSTOMER_DATA_SYNC_RECONCILIATION_INVALID");
        RpcResponse::ok(csv_wire::GetInboundSyncCheckpointResponse {
            checkpoint: Some(Self::sync_checkpoint(item)).into(),
            contract: Some(Self::contract_wire(contract)).into(),
            reconciliation: Some(csv_wire::SyncReconciliation {
                latest_inbound_sequence: reconciliation
                    .latest_sequence
                    .parse()
                    .map_err(|_| invalid())?,
                latest_inbound_contract_revision: reconciliation
                    .latest_revision
                    .parse()
                    .map_err(|_| invalid())?,
                local_outbound_acknowledgements: reconciliation
                    .acknowledged
                    .parse()
                    .map_err(|_| invalid())?,
                current_unacknowledged_bindings: reconciliation
                    .pending
                    .parse()
                    .map_err(|_| invalid())?,
                indexed_privacy_blocked_bindings: reconciliation
                    .privacy_blocked
                    .parse()
                    .map_err(|_| invalid())?,
                indexed_lineage_blocked_bindings: reconciliation
                    .lineage_blocked
                    .parse()
                    .map_err(|_| invalid())?,
                bindings_without_indexed_block: reconciliation
                    .without_indexed_block
                    .parse()
                    .map_err(|_| invalid())?,
                external_outcome: csv_wire::SyncExternalOutcome::SYNC_EXTERNAL_OUTCOME_UNKNOWN
                    .into(),
                ..Default::default()
            })
            .into(),
            supported_profile: Some(Self::sync_profile()).into(),
            quota: Some(csv_wire::SyncCommitQuota {
                limit: owner::SYNC_COMMIT_LIMIT,
                used: quota.used,
                reset_at_unix_seconds: quota.reset_at_unix_seconds,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn change_sync_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ChangeSyncContractRequest>,
    ) -> ServiceResult<csv_wire::ChangeSyncContractResponse> {
        use crm_customer_data_operations::sync_contract::SyncContractState;
        let input = req.to_owned_message();
        let source = SourceSystemId::try_new(input.source_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let pre = input
            .precondition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("precondition required"))?;
        if !(8..=120).contains(&pre.idempotency_key.len()) {
            return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"));
        }
        let key = pre.idempotency_key.clone();
        let expected = pre.expected_version.ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_DATA_SYNC_CONTRACT_REVISION_REQUIRED")
        })?;
        Self::contract_pin(Some(input.schema_version), Some(expected))?;
        if let Some(imported) = input.imported_profile.as_option() {
            let supported = Self::sync_profile();
            if imported.schema_version != supported.schema_version
                || imported.operations != supported.operations
                || imported.external_delivery_authorized
            {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_DATA_SYNC_CONTRACT_PROFILE_INCOMPATIBLE",
                ));
            }
        }
        let desired = match input.state {
            buffa::EnumValue::Known(csv_wire::SyncContractState::SYNC_CONTRACT_STATE_ACTIVE) => {
                SyncContractState::Active
            }
            buffa::EnumValue::Known(csv_wire::SyncContractState::SYNC_CONTRACT_STATE_SUSPENDED) => {
                SyncContractState::Suspended
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_DATA_SYNC_CONTRACT_STATE_INVALID",
                ));
            }
        };
        let saved = owner::change_contract(
            &self.d1()?,
            &self.actor,
            owner::ChangeInput {
                source: source.as_str(),
                expected,
                schema: input.schema_version,
                desired,
                reason: &input.reason,
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_DATA_SYNC_CONTRACT_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ChangeSyncContract", &self.request_id))?;
        let receipt = Self::receipt(
            &self.request_id,
            saved.evidence.revision,
            saved.replayed,
            saved.original_request_id,
        );
        RpcResponse::ok(csv_wire::ChangeSyncContractResponse {
            contract: Some(Self::contract_wire(saved.evidence)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn commit_inbound_sync_checkpoint(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CommitInboundSyncCheckpointRequest>,
    ) -> ServiceResult<csv_wire::CommitInboundSyncCheckpointResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let contract_revision =
            Self::contract_pin(input.contract_schema_version, input.contract_revision)?;
        let source_id = SourceSystemId::try_new(input.source_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let next_cursor = ExternalPartyIdentifierDigest::try_from_sha256(input.next_cursor_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let artifact_sha256 = ExternalPartyIdentifierDigest::try_from_sha256(input.artifact_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let import_job_id = ImportJobId::try_new(input.import_job_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let mapping_version = MappingVersionId::try_new(input.mapping_version_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let saved = owner::commit_inbound_sync(
            &self.d1()?,
            &self.actor,
            owner::InboundSyncInput {
                source_id,
                expected_sequence: input.expected_sequence,
                previous_cursor: input.previous_cursor_sha256,
                next_cursor,
                import_job_id,
                import_job_version: input.import_job_version,
                mapping_version,
                artifact_sha256,
                contract_revision,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_DATA_SYNC_INBOUND_UNAVAILABLE"))?
        .map_err(|error| error.connect("CommitInboundSyncCheckpoint", &self.request_id))?;
        let receipt = Self::receipt(
            &self.request_id,
            saved.evidence.sequence,
            saved.replayed,
            saved.original_request_id,
        );
        RpcResponse::ok(csv_wire::CommitInboundSyncCheckpointResponse {
            checkpoint: Some(Self::sync_checkpoint(saved.evidence)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_outbound_sync_records(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ListOutboundSyncRecordsRequest>,
    ) -> ServiceResult<csv_wire::ListOutboundSyncRecordsResponse> {
        let source = SourceSystemId::try_new(req.source_id.to_owned())
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let db = self.d1()?;
        let pin = req.to_owned_message();
        let revision = Self::contract_pin(pin.contract_schema_version, pin.contract_revision)?;
        owner::require_contract(&db, &self.actor.tenant, source.as_str(), revision)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("ListOutboundSyncRecords", &self.request_id))?;
        if !req.page.page_token.is_empty() {
            ExternalPartyIdentifierDigest::try_from_sha256(req.page.page_token.to_owned())
                .map_err(|error| ConnectError::invalid_argument(error.code))?;
        }
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let exact = match pin.exact.as_option() {
            None => None,
            Some(value) => {
                if !req.page.page_token.is_empty() || req.page.page_size > 1 {
                    return Err(ConnectError::invalid_argument(
                        "CUSTOMER_DATA_SYNC_EXACT_PAGE_INVALID",
                    ));
                }
                ExternalPartyIdentifierDigest::try_from_sha256(&value.external_id_sha256)
                    .map_err(|error| ConnectError::invalid_argument(error.code))?;
                TargetPartyId::try_new(&value.party_id)
                    .map_err(|error| ConnectError::invalid_argument(error.code))?;
                ExternalPartyIdentifierDigest::try_from_sha256(&value.envelope_sha256)
                    .map_err(|error| ConnectError::invalid_argument(error.code))?;
                if value.party_version <= 0 {
                    return Err(ConnectError::invalid_argument(
                        "CUSTOMER_DATA_SYNC_VERSION_INVALID",
                    ));
                }
                Some(owner::OutboundAcknowledgement {
                    source_id: source.as_str().to_owned(),
                    external_id_sha256: value.external_id_sha256.clone(),
                    party_id: value.party_id.clone(),
                    party_version: value.party_version,
                    envelope_sha256: value.envelope_sha256.clone(),
                })
            }
        };
        if pin.published_event_id.is_some()
            && (!pin.published_only
                || exact.is_some()
                || !req.page.page_token.is_empty()
                || req.page.page_size > 1)
            || pin.published_only && exact.is_some()
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SYNC_PUBLICATION_SELECTOR_INVALID",
            ));
        }
        if let Some(event) = pin.published_event_id.as_deref() {
            ExternalPartyIdentifierDigest::try_from_sha256(event)
                .map_err(|error| ConnectError::invalid_argument(error.code))?;
        }
        let (items, next) = if pin.published_only {
            owner::list_published_outbound_sync(
                &db,
                &self.actor.tenant,
                source.as_str(),
                revision,
                req.page.page_token,
                if pin.published_event_id.is_some() {
                    1
                } else {
                    size as usize
                },
                pin.published_event_id.as_deref(),
            )
            .await
        } else {
            let selection = match exact.as_ref() {
                Some(value) => owner::OutboundSelection::Exact(value),
                None => owner::OutboundSelection::Page {
                    after: req.page.page_token,
                    size: size as usize,
                },
            };
            owner::list_outbound_sync(&db, &self.actor.tenant, source.as_str(), selection).await
        }
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        // Never disclose a prepared response after observing a concurrent
        // change to the original source's live contract.
        owner::require_contract(&db, &self.actor.tenant, source.as_str(), revision)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("ListOutboundSyncRecords", &self.request_id))?;
        let records = items
            .into_iter()
            .map(|item| csv_wire::OutboundSyncEnvelope {
                source_id: item.identity.source_id,
                external_id_sha256: item.identity.external_id_sha256,
                party_id: item.identity.party_id,
                party_version: item.identity.party_version,
                kind: if item.blocked_reason.is_some() {
                    csv_wire::PartyImportKind::PARTY_IMPORT_KIND_UNSPECIFIED.into()
                } else {
                    match item.kind {
                        crm_parties::PartyKind::Person => {
                            csv_wire::PartyImportKind::PARTY_IMPORT_KIND_PERSON.into()
                        }
                        crm_parties::PartyKind::Organization => {
                            csv_wire::PartyImportKind::PARTY_IMPORT_KIND_ORGANIZATION.into()
                        }
                    }
                },
                display_name: item.display_name,
                envelope_sha256: item.identity.envelope_sha256,
                blocked_reason: item.blocked_reason.unwrap_or_default().to_owned(),
                publication_event_id: item.publication_event_id,
                ..Default::default()
            })
            .collect();
        RpcResponse::ok(csv_wire::ListOutboundSyncRecordsResponse {
            records,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_outbound_sync_record(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::PublishOutboundSyncRecordRequest>,
    ) -> ServiceResult<csv_wire::PublishOutboundSyncRecordResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let revision = Self::contract_pin(input.contract_schema_version, input.contract_revision)?;
        let coordinate = input.coordinate.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_DATA_SYNC_COORDINATE_REQUIRED")
        })?;
        SourceSystemId::try_new(&input.source_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        TargetPartyId::try_new(&coordinate.party_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        ExternalPartyIdentifierDigest::try_from_sha256(&coordinate.external_id_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        ExternalPartyIdentifierDigest::try_from_sha256(&coordinate.envelope_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        if coordinate.party_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SYNC_VERSION_INVALID",
            ));
        }
        let saved = owner::publish_outbound_sync(
            &self.d1()?,
            &self.actor,
            owner::OutboundAcknowledgement {
                source_id: input.source_id.clone(),
                external_id_sha256: coordinate.external_id_sha256.clone(),
                party_id: coordinate.party_id.clone(),
                party_version: coordinate.party_version,
                envelope_sha256: coordinate.envelope_sha256.clone(),
            },
            &key,
            &self.request_id,
            revision,
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_DATA_SYNC_PUBLICATION_UNCONFIRMED"))?
        .map_err(|error| error.connect("PublishOutboundSyncRecord", &self.request_id))?;
        let item = saved.evidence;
        RpcResponse::ok(csv_wire::PublishOutboundSyncRecordResponse {
            receipt: Some(Self::receipt(
                &self.request_id,
                item.coordinate.party_version,
                saved.replayed,
                saved.original_request_id,
            ))
            .into(),
            event: Some(csv_wire::PublishedOutboundSyncEvent {
                event_id: item.event_id,
                source_id: item.coordinate.source_id,
                contract_revision: item.contract_revision,
                coordinate: Some(csv_wire::OutboundSyncCoordinate {
                    external_id_sha256: item.coordinate.external_id_sha256,
                    party_id: item.coordinate.party_id,
                    party_version: item.coordinate.party_version,
                    envelope_sha256: item.coordinate.envelope_sha256,
                    ..Default::default()
                })
                .into(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn acknowledge_outbound_sync_record(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::AcknowledgeOutboundSyncRecordRequest>,
    ) -> ServiceResult<csv_wire::AcknowledgeOutboundSyncRecordResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let contract_revision =
            Self::contract_pin(input.contract_schema_version, input.contract_revision)?;
        SourceSystemId::try_new(&input.source_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        TargetPartyId::try_new(&input.party_id)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        ExternalPartyIdentifierDigest::try_from_sha256(&input.external_id_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        ExternalPartyIdentifierDigest::try_from_sha256(&input.envelope_sha256)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        if input.party_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_DATA_SYNC_VERSION_INVALID",
            ));
        }
        let saved = owner::acknowledge_outbound_sync(
            &self.d1()?,
            &self.actor,
            owner::OutboundAcknowledgement {
                source_id: input.source_id,
                external_id_sha256: input.external_id_sha256,
                party_id: input.party_id,
                party_version: input.party_version,
                envelope_sha256: input.envelope_sha256,
            },
            &key,
            &self.request_id,
            contract_revision,
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_DATA_SYNC_OUTBOUND_UNAVAILABLE"))?
        .map_err(|error| error.connect("AcknowledgeOutboundSyncRecord", &self.request_id))?;
        let item = saved.evidence;
        RpcResponse::ok(csv_wire::AcknowledgeOutboundSyncRecordResponse {
            receipt: Some(Self::receipt(
                &self.request_id,
                item.party_version,
                saved.replayed,
                saved.original_request_id,
            ))
            .into(),
            acknowledgement: Some(csv_wire::OutboundSyncAcknowledgement {
                source_id: item.source_id,
                external_id_sha256: item.external_id_sha256,
                party_id: item.party_id,
                party_version: item.party_version,
                envelope_sha256: item.envelope_sha256,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_party_import_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CreatePartyImportJobRequest>,
    ) -> ServiceResult<csv_wire::CreatePartyImportJobResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let profile = Self::parser_profile(input.parser_profile.as_option())?;
        let mapping = Self::import_mapping(input.mapping.as_option())?;
        Self::check_mapping_pin(&mapping, input.expected_mapping_version_id.as_deref())?;
        let policy = Self::partial_policy(input.partial_execution_policy)?;
        let (job, replayed, original) = owner::create_import_job(
            &self.d1()?,
            &self.actor,
            owner::CreateImportJobInput {
                import_job_id: &input.import_job_id,
                artifact_id: &input.artifact_id,
                source_id: &input.source_id,
                source_name: &input.source_name,
                source_system_id: &input.source_system_id,
                parser_profile: profile,
                mapping,
                partial_policy: policy,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CreatePartyImportJob", &self.request_id))?;
        RpcResponse::ok(csv_wire::CreatePartyImportJobResponse {
            import_job: Some(Self::import_job_view(
                &job,
                &input.artifact_id,
                &input.source_id,
            ))
            .into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn validate_party_import_rows(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ValidatePartyImportRowsRequest>,
    ) -> ServiceResult<csv_wire::ValidatePartyImportRowsResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, rows, replayed, original) = owner::validate_import_rows(
            &self.d1()?,
            &self.actor,
            owner::ValidateImportRowsInput {
                job_id: &input.import_job_id,
                start_row: input.start_row_position,
                max_rows: input.max_rows,
                expected_version: input.expected_version,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("ValidatePartyImportRows", &self.request_id))?;
        let details =
            owner::get_import_job_details(&self.d1()?, &self.actor.tenant, &input.import_job_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| {
                    ConnectError::internal("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED")
                })?;
        RpcResponse::ok(csv_wire::ValidatePartyImportRowsResponse {
            import_job: Some(Self::import_job_view(&job, &details.1, &details.2)).into(),
            import_rows: rows.iter().map(Self::import_row_view).collect(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn finalize_party_import_validation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::FinalizePartyImportValidationRequest>,
    ) -> ServiceResult<csv_wire::FinalizePartyImportValidationResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, replayed, original) = owner::finalize_import_validation(
            &self.d1()?,
            &self.actor,
            &input.import_job_id,
            input.expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("FinalizePartyImportValidation", &self.request_id))?;
        let details =
            owner::get_import_job_details(&self.d1()?, &self.actor.tenant, &input.import_job_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| {
                    ConnectError::internal("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED")
                })?;
        RpcResponse::ok(csv_wire::FinalizePartyImportValidationResponse {
            import_job: Some(Self::import_job_view(&job, &details.1, &details.2)).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn start_party_import_execution(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::StartPartyImportExecutionRequest>,
    ) -> ServiceResult<csv_wire::StartPartyImportExecutionResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, replayed, original) = owner::start_import_execution(
            &self.d1()?,
            &self.actor,
            &input.import_job_id,
            input.expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("StartPartyImportExecution", &self.request_id))?;
        let details =
            owner::get_import_job_details(&self.d1()?, &self.actor.tenant, &input.import_job_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| {
                    ConnectError::internal("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED")
                })?;
        RpcResponse::ok(csv_wire::StartPartyImportExecutionResponse {
            import_job: Some(Self::import_job_view(&job, &details.1, &details.2)).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn cancel_party_import_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CancelPartyImportJobRequest>,
    ) -> ServiceResult<csv_wire::CancelPartyImportJobResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, replayed, original) = owner::cancel_import_job(
            &self.d1()?,
            &self.actor,
            &input.import_job_id,
            input.expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CancelPartyImportJob", &self.request_id))?;
        let details =
            owner::get_import_job_details(&self.d1()?, &self.actor.tenant, &input.import_job_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| {
                    ConnectError::internal("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED")
                })?;
        RpcResponse::ok(csv_wire::CancelPartyImportJobResponse {
            import_job: Some(Self::import_job_view(&job, &details.1, &details.2)).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_party_import_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::GetPartyImportJobRequest>,
    ) -> ServiceResult<csv_wire::GetPartyImportJobResponse> {
        let input = req.to_owned_message();
        let (job, artifact_id, source_id) =
            owner::get_import_job_details(&self.d1()?, &self.actor.tenant, &input.import_job_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| {
                    ConnectError::new(
                        connectrpc::ErrorCode::NotFound,
                        "CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND",
                    )
                })?;
        RpcResponse::ok(csv_wire::GetPartyImportJobResponse {
            import_job: Some(Self::import_job_view(&job, &artifact_id, &source_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_party_import_jobs(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ListPartyImportJobsRequest>,
    ) -> ServiceResult<csv_wire::ListPartyImportJobsResponse> {
        let input = req.to_owned_message();
        let status = Self::import_status_filter(input.status)?;
        for value in [
            input.source_id.as_deref(),
            input.mapping_version_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            crm_module_sdk::RecordId::try_new(value)
                .map_err(|_| ConnectError::invalid_argument("invalid import job filter"))?;
        }
        let page_size = if input.page.page_size == 0 {
            50
        } else {
            input.page.page_size.min(100)
        };
        let mut items = owner::list_import_job_details(
            &self.d1()?,
            &self.actor.tenant,
            status,
            input.source_id.as_deref(),
            input.mapping_version_id.as_deref(),
            &input.page.page_token,
            page_size,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let next = if items.len() > page_size as usize {
            items.truncate(page_size as usize);
            items
                .last()
                .map(|item| item.0.job_id().as_str().to_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        RpcResponse::ok(csv_wire::ListPartyImportJobsResponse {
            import_jobs: items
                .iter()
                .map(|(job, artifact, source)| Self::import_job_view(job, artifact, source))
                .collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_party_import_rows(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ListPartyImportRowsRequest>,
    ) -> ServiceResult<csv_wire::ListPartyImportRowsResponse> {
        let input = req.to_owned_message();
        let status = Self::import_row_status_filter(input.status)?;
        let cursor = if input.page.page_token.is_empty() {
            0
        } else {
            input.page.page_token.parse::<u32>().map_err(|_| {
                ConnectError::invalid_argument("CUSTOMER_DATA_IMPORT_ROW_CURSOR_INVALID")
            })?
        };
        let page_size = if input.page.page_size == 0 {
            50
        } else {
            input.page.page_size.min(100)
        };
        let db = self.d1()?;
        owner::get_import_job_details(&db, &self.actor.tenant, &input.import_job_id)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND"))?;
        let (rows, next) = owner::list_import_rows(
            &db,
            &self.actor.tenant,
            &input.import_job_id,
            status,
            cursor,
            page_size,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(csv_wire::ListPartyImportRowsResponse {
            import_rows: rows.iter().map(Self::import_row_view).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.map(|cursor| cursor.to_string()).unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}

impl csv_wire::CustomerDataExportService for CustomerDataOperationsJobsV2Service {
    #[worker::send]
    async fn create_party_export_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CreatePartyExportJobRequest>,
    ) -> ServiceResult<csv_wire::CreatePartyExportJobResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let kind = Self::export_kind(input.kind_filter)?;
        let fields = if input.fields.is_empty() {
            vec![
                PartyExportField::PartyId,
                PartyExportField::Kind,
                PartyExportField::DisplayName,
                PartyExportField::ResourceVersion,
            ]
        } else {
            input
                .fields
                .iter()
                .map(|field| match field {
                    buffa::EnumValue::Known(
                        csv_wire::PartyExportField::PARTY_EXPORT_FIELD_PARTY_ID,
                    ) => Ok(PartyExportField::PartyId),
                    buffa::EnumValue::Known(
                        csv_wire::PartyExportField::PARTY_EXPORT_FIELD_KIND,
                    ) => Ok(PartyExportField::Kind),
                    buffa::EnumValue::Known(
                        csv_wire::PartyExportField::PARTY_EXPORT_FIELD_DISPLAY_NAME,
                    ) => Ok(PartyExportField::DisplayName),
                    buffa::EnumValue::Known(
                        csv_wire::PartyExportField::PARTY_EXPORT_FIELD_RESOURCE_VERSION,
                    ) => Ok(PartyExportField::ResourceVersion),
                    _ => Err(ConnectError::invalid_argument(
                        "CUSTOMER_DATA_EXPORT_FIELD_INVALID",
                    )),
                })
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let scope = match (
            input.privacy_case_id.as_deref(),
            input.expected_privacy_case_version,
        ) {
            (None, None) if input.approved_privacy_plan_digest.is_empty() => {
                PartyExportScope::try_new(kind, input.maximum_resources)
                    .map_err(|error| ConnectError::invalid_argument(error.code))?
            }
            (Some(case_id), Some(version))
                if !case_id.is_empty()
                    && version > 0
                    && kind == Some(PartyExportKindFilter::Person)
                    && input.maximum_resources == 1 =>
            {
                owner::privacy_export_scope(
                    &self.d1()?,
                    &self.actor,
                    case_id,
                    version,
                    Some(input.approved_privacy_plan_digest.as_slice()),
                )
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .map_err(|failure| failure.connect("CreatePartyExportJob", &self.request_id))?
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "PRIVACY_EXPORT_SCOPE_INVALID",
                ));
            }
        };
        let profile = PartyExportProfile::v1(fields, "crm.customer_data.export_job.d1.v2")
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let specification = PartyExportSpecification::try_new(scope, profile)
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        if input
            .expected_specification_version_id
            .as_deref()
            .is_some_and(|expected| expected != specification.version_id().as_str())
        {
            return Err(ConnectError::failed_precondition(
                "CUSTOMER_DATA_EXPORT_SPECIFICATION_VERSION_MISMATCH",
            ));
        }
        let (job, replayed, original) = owner::create_export_job(
            &self.d1()?,
            &self.actor,
            &input.export_job_id,
            specification,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CreatePartyExportJob", &self.request_id))?;
        RpcResponse::ok(csv_wire::CreatePartyExportJobResponse {
            export_job: Some(self.export_job_read_view(&job, 0).await?).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn start_party_export_execution(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::StartPartyExportExecutionRequest>,
    ) -> ServiceResult<csv_wire::StartPartyExportExecutionResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, replayed, original) = owner::start_export_execution(
            &self.d1()?,
            &self.actor,
            &input.export_job_id,
            input.expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("StartPartyExportExecution", &self.request_id))?;
        let chunks = owner::export_artifact_chunk_count(
            &self.d1()?,
            &self.actor.tenant,
            &input.export_job_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(csv_wire::StartPartyExportExecutionResponse {
            export_job: Some(self.export_job_read_view(&job, chunks).await?).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn cancel_party_export_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::CancelPartyExportJobRequest>,
    ) -> ServiceResult<csv_wire::CancelPartyExportJobResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (job, replayed, original) = owner::cancel_export_job(
            &self.d1()?,
            &self.actor,
            &input.export_job_id,
            input.expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CancelPartyExportJob", &self.request_id))?;
        let chunks = owner::export_artifact_chunk_count(
            &self.d1()?,
            &self.actor.tenant,
            &input.export_job_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(csv_wire::CancelPartyExportJobResponse {
            export_job: Some(self.export_job_read_view(&job, chunks).await?).into(),
            receipt: Some(Self::receipt(
                &self.request_id,
                job.version(),
                replayed,
                original,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_party_export_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::GetPartyExportJobRequest>,
    ) -> ServiceResult<csv_wire::GetPartyExportJobResponse> {
        let input = req.to_owned_message();
        let job = owner::get_export_job(&self.d1()?, &self.actor.tenant, &input.export_job_id)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| {
                ConnectError::new(
                    connectrpc::ErrorCode::NotFound,
                    "CUSTOMER_DATA_EXPORT_JOB_NOT_FOUND",
                )
            })?;
        let chunks = owner::export_artifact_chunk_count(
            &self.d1()?,
            &self.actor.tenant,
            &input.export_job_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => owner::export_creation_proof(&self.d1()?, &self.actor.tenant, &job, key)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .map(|original_request_id| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: 1,
                    original_request_id,
                    ..Default::default()
                }),
        };
        RpcResponse::ok(csv_wire::GetPartyExportJobResponse {
            export_job: Some(self.export_job_read_view(&job, chunks).await?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_party_export_jobs(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::ListPartyExportJobsRequest>,
    ) -> ServiceResult<csv_wire::ListPartyExportJobsResponse> {
        let input = req.to_owned_message();
        let status = Self::export_status_filter(input.status)?;
        let page_size = if input.page.page_size == 0 {
            50
        } else {
            input.page.page_size.min(100)
        };
        let items = owner::list_export_jobs(
            &self.d1()?,
            &self.actor.tenant,
            status,
            input.privacy_case_id.as_deref(),
            &input.page.page_token,
            page_size,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let next = if items.len() == page_size as usize {
            items
                .last()
                .map(|item| item.job_id().as_str().to_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let mut export_jobs = Vec::with_capacity(items.len());
        for item in &items {
            let chunks = owner::export_artifact_chunk_count(
                &self.d1()?,
                &self.actor.tenant,
                item.job_id().as_str(),
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
            export_jobs.push(self.export_job_read_view(item, chunks).await?);
        }
        RpcResponse::ok(csv_wire::ListPartyExportJobsResponse {
            export_jobs,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_party_export_artifact_chunk(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, csv_wire::GetPartyExportArtifactChunkRequest>,
    ) -> ServiceResult<csv_wire::GetPartyExportArtifactChunkResponse> {
        let input = req.to_owned_message();
        let chunk = owner::get_export_artifact_chunk(
            &self.d1()?,
            &self.actor,
            &input.export_job_id,
            input.chunk_index,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .ok_or_else(|| {
            ConnectError::new(
                connectrpc::ErrorCode::NotFound,
                "CUSTOMER_DATA_EXPORT_ARTIFACT_CHUNK_NOT_FOUND",
            )
        })?;
        RpcResponse::ok(csv_wire::GetPartyExportArtifactChunkResponse {
            artifact_id: chunk.artifact_id,
            chunk_index: chunk.chunk_index,
            chunk_count: chunk.chunk_count,
            chunk_sha256: Self::decode_hex(&chunk.chunk_sha256)?,
            chunk_bytes: chunk.chunk_bytes,
            content_sha256_hex: chunk.content_sha256,
            total_size_bytes: chunk.total_size_bytes,
            media_type: "text/csv; charset=utf-8".to_owned(),
            ..Default::default()
        })
    }
}
