import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { CatalogItemMigrationProfileSchema, CreateCatalogItemRequestSchema, PriceBookMigrationProfileSchema, CreatePriceBookRequestSchema, AddPriceEntryRequestSchema, CatalogConfigurationMigrationProfileSchema, CreateCatalogConfigurationRequestSchema } from "../gen/crm/catalog/v2/catalog_pb.js";
import type { CatalogItem, CreateCatalogItemRequest, PriceBook, PriceEntry, PriceBookMigrationProfile, CreatePriceBookRequest, AddPriceEntryRequest, CatalogConfiguration, CreateCatalogConfigurationRequest } from "../gen/crm/catalog/v2/catalog_pb.js";
import { createClient, ConnectError, Code } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../gen/crm/core/v2/operation_pb.js";
import { PartyService as PartyV3 } from "../gen/crm/parties/v3/party_pb.js";
import { AccountService } from "../gen/crm/accounts/v2/account_pb.js";
import { ContactPointService } from "../gen/crm/contact_points/v2/contact_point_pb.js";
import { PartyRelationshipService } from "../gen/crm/party_relationships/v2/relationship_pb.js";
import { TaskService } from "../gen/crm/activities/v2/task_pb.js";
import { MemberService, WorkspaceMigrationProfileSchema } from "../gen/crm/access/v2/member_pb.js";
import type { WorkspaceSettings as PublishedWorkspace, WorkspaceMigrationProfile } from "../gen/crm/access/v2/member_pb.js";
import { InteractionService } from "../gen/crm/activities/v2/interaction_pb.js";
import { AutomationService, AutomationMigrationProfileSchema } from "../gen/crm/activities/v2/automation_pb.js";
import type { AutomationRule as PublishedAutomation, AutomationMigrationProfile } from "../gen/crm/activities/v2/automation_pb.js";
import { DataQualityService } from "../gen/crm/data_quality/v2/quality_pb.js";
import { DataQualityDefinitionService, DataQualityEvaluationService, DataQualityFindingService } from "../gen/crm/data_quality/v3/quality_pb.js";
import { KnowledgeService } from "../gen/crm/knowledge/v2/article_pb.js";
import { ProjectService, FieldWorkService } from "../gen/crm/projects/v2/project_pb.js";
import { DocumentService } from "../gen/crm/documents/v2/document_pb.js";
import { IdentityResolutionService } from "../gen/crm/identity_resolution/v2/identity_pb.js";
import { ConsentAuthorizationService } from "../gen/crm/consents/v2/consent_pb.js";
import { EmailInboxService, TelegramAccountService, TelegramInboxService } from "../gen/crm/communications/v2/telegram_pb.js";
import { ExternalCalendarService } from "../gen/crm/communications/v2/external_calendar_pb.js";
import { WebChatService } from "../gen/crm/communications/v2/web_chat_pb.js";
import { CommunicationPreferencesService } from "../gen/crm/communications/v2/communication_preferences_pb.js";
import { MessageCompositionService } from "../gen/crm/communications/v2/message_composition_pb.js";
import { PurposeContactService } from "../gen/crm/communications/v2/purpose_contact_pb.js";
import { PhoneChannelsService } from "../gen/crm/communications/v2/phone_channels_pb.js";
import { LeadService } from "../gen/crm/sales/v2/lead_pb.js";
import { SalesCadenceService } from "../gen/crm/sales/v2/cadence_pb.js";
import { CadenceEnrollmentService } from "../gen/crm/sales/v2/cadence_enrollment_pb.js";
import { MarketingSegmentService } from "../gen/crm/sales/v2/marketing_segment_pb.js";
import { MarketingCampaignService } from "../gen/crm/sales/v2/marketing_campaign_pb.js";
import { DealService as DealServiceV2 } from "../gen/crm/sales/v2/deal_pb.js";

import { PrivacyCaseService, PrivacyContactDisclosureSchema, PrivacyConsentDisclosureSchema, PrivacyDisclosureBundleSchema } from "../gen/crm/customer_privacy/v2/case_pb.js";
import type { PrivacyContactDisclosure, PrivacyConsentDisclosure, PrivacyDisclosureBundle } from "../gen/crm/customer_privacy/v2/case_pb.js";
import { EnrichmentConfigurationService } from "../gen/crm/customer_enrichment/v2/config_pb.js";
import { PartyCsvService } from "../gen/crm/customer_data_operations/v2/party_csv_pb.js";
import { CustomerDataOperationsSourceService, CustomerDataOperationsService, CustomerDataExportService } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import { Customer360Service } from "../gen/crm/customer_360/v2/customer_360_pb.js";
import { QuoteService } from "../gen/crm/sales/v2/quote_pb.js";
import { CatalogService } from "../gen/crm/catalog/v2/catalog_pb.js";
import { CaseDepthService, CaseService, SlaService } from "../gen/crm/support/v2/case_pb.js";
import { SupportRoutingService } from "../gen/crm/support/v2/routing_pb.js";
import { CustomerSuccessService } from "../gen/crm/customer_success/v2/customer_success_pb.js";
import { OrderService } from "../gen/crm/orders/v2/order_pb.js";
import { ContractService } from "../gen/crm/contracts/v2/contract_pb.js";
import { SubscriptionService } from "../gen/crm/contracts/v2/subscription_pb.js";

export type { Party } from "../gen/crm/parties/v3/party_pb.js";
export type { Account, AccountFieldValue, AccountFieldValues } from "../gen/crm/accounts/v2/account_pb.js";
export type { ContactPoint } from "../gen/crm/contact_points/v2/contact_point_pb.js";
export type { PartyRelationship } from "../gen/crm/party_relationships/v2/relationship_pb.js";
export type { Task } from "../gen/crm/activities/v2/task_pb.js";
export type { Member, Team, WorkspaceSettings, WorkspaceSettingsInput, PreviewWorkspaceSettingsResponse } from "../gen/crm/access/v2/member_pb.js";
export type { Interaction } from "../gen/crm/activities/v2/interaction_pb.js";
export type { AutomationRule, AutomationRun, AutomationApprovalGate, SimulateAutomationRuleResponse } from "../gen/crm/activities/v2/automation_pb.js";
export { AutomationServiceScope, AutomationTrigger, AutomationRuleLifecycle, AutomationDraftBaseState, AutomationCalendarFrequency, AutomationRunStatus, AutomationRunDisposition, AutomationActionKind, AutomationCadenceChangeCommand, AutomationActionPhase, AutomationActionStopReason, AutomationActionAdmissionOutcome, AutomationStepKind, AutomationSlaClock, AutomationApprovalMode,
  AutomationApprovalDecision, AutomationApprovalGateStatus, AutomationConditionField, AutomationConditionOperator, AutomationConditionOutcome, AutomationSimulationEligibility } from "../gen/crm/activities/v2/automation_pb.js";
export type { Lead, LeadAssessment } from "../gen/crm/sales/v2/lead_pb.js";
export { LeadAssessmentFact, LeadAssessmentRecommendation, LeadStatus } from "../gen/crm/sales/v2/lead_pb.js";
export type { Deal, DealCapabilities, OpportunityParticipant, DealStageTiming } from "../gen/crm/sales/v2/deal_pb.js";
export { DealStageRecommendation } from "../gen/crm/sales/v2/deal_pb.js";
export { OpportunityTeamRole, DealBuyerRole } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesQuota, SalesQuotaConfiguration, SalesQuotaScope, SalesQuotaFactCursor, GetSalesQuotaPerformanceResponse } from "../gen/crm/sales/v2/deal_pb.js";
export { SalesForecastDecision, SalesForecastAction } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesForecastRevision, SalesForecastAdjustment } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesPerformanceReport, GetSalesPerformanceReportResponse, PreviewSalesPerformanceReportResponse, SalesForecastSource } from "../gen/crm/sales/v2/deal_pb.js";
export type { ExportSalesAnalyticsRequest, ExportSalesAnalyticsResponse } from "../gen/crm/sales/v2/deal_pb.js";
export { SalesAnalyticsExportKind, SalesReportDeliveryOutcome, SalesReportDeliveryExclusionReason, SalesReportMetricField, SalesReportMetricUnit } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesReportMetric, BusinessReportMetric, BusinessReportSource, BusinessReportDefinition } from "../gen/crm/sales/v2/deal_pb.js";
export { BusinessReportField, BusinessReportUnit, BusinessReportOwner, BusinessReportCoverage } from "../gen/crm/sales/v2/deal_pb.js";
export type { GetSalesScorecardRequest, GetSalesScorecardResponse, SalesScorecardCell, SalesScorecardBucket, SalesScorecardDetailRequest, SalesScorecardDetail } from "../gen/crm/sales/v2/deal_pb.js";
export { SalesForecastDisposition, SalesQuotaCadence, SalesPerformanceComparisonStatus, SalesScorecardAxis } from "../gen/crm/sales/v2/deal_pb.js";
export type { CommercialCloseFact, DealEvent } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesTerritory, SalesAccountAssignment } from "../gen/crm/sales/v2/deal_pb.js";
export { SalesOverlayRole, SalesDispatchMode, SalesCapacityOverflow, SalesRoutingSource } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesRoutingRule, SalesRoutingRuleConfiguration, SalesRoutingCriteria, SalesRoutingDecision, PreviewSalesRoutingRequest, PreviewSalesRoutingResponse } from "../gen/crm/sales/v2/deal_pb.js";
export type { SalesPipeline, SalesDealView } from "../gen/crm/sales/v2/deal_pb.js";
export { PipelineStageForwardMode, PipelineStageBackwardMode } from "../gen/crm/sales/v2/deal_pb.js";
export type { AccountOverview } from "../gen/crm/customer_360/v2/customer_360_pb.js";
export { AccountTimelineSource } from "../gen/crm/customer_360/v2/customer_360_pb.js";
export type { ImportJob, ImportRow, PartyExportJob, PartyImportSourceArtifact, ImportParserProfile, PartyImportMapping } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
export { ImportJobStatus, ImportRowStatus, PartialExecutionPolicy, ImportSourceFormat, ImportTextEncoding, ImportHeaderMode, ImportParserVersion, ImportCanonicalizationVersion, PartyExportKind, PartyExportJobStatus, PartyExportField, SyncContractState, SyncContractOperation } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
export type { Quote, QuoteChargeInput, QuoteChargeSnapshot, QuoteConfigurationSnapshot, QuoteConfigurationOptionSnapshot, QuoteLineRevisionChange } from "../gen/crm/sales/v2/quote_pb.js";
export { QuoteStatus, QuoteChargeKind, QuoteChargeSourceKind, MarginAssessment, QuoteGrantAction, BuyerQuoteOutcome } from "../gen/crm/sales/v2/quote_pb.js";
export type { CatalogItem, PriceBook, ResolvedPrice, CatalogConfiguration, ConfigurationOption, ConfigurationOptionGroup, ConfigurationBundle, ConfigurationRule, ConfigurationSnapshot, ConfigurationValidation, ConfigurationConflict, CreateCatalogConfigurationRequest, CreateCatalogConfigurationResponse, PublishCatalogConfigurationRequest, PublishCatalogConfigurationResponse, GetCatalogConfigurationRequest, GetCatalogConfigurationResponse, ListCatalogConfigurationsRequest, ListCatalogConfigurationsResponse, ValidateCatalogConfigurationRequest, ValidateCatalogConfigurationResponse } from "../gen/crm/catalog/v2/catalog_pb.js";
export type { Case, CaseCommunicationSource, CaseReplyTemplate, PortalSurvey, PortalKnowledgeArticle, CaseServiceException, SupportQueue, CaseRelationship, CaseSwarmEvent, KnowledgeSuggestionEvent, FeedbackSurvey, CaseFeedback, CaseFeedbackEvidence, ReportMilestone, ReportClock, ReportMilestoneSummary, ReportClockSummary, FeedbackMeasurementSummary } from "../gen/crm/support/v2/case_pb.js";
export type { SkillRequirement, SupportSkill, MemberRoutingProfile, QueueRoutingPolicy, RoutingCandidate, CaseRoutingDecision } from "../gen/crm/support/v2/routing_pb.js";
export { RoutingStrategy, RoutingExclusionReason } from "../gen/crm/support/v2/routing_pb.js";
export type { HealthSnapshot, HealthRetentionEvidence, CustomerSuccessHistoryEntry, StakeholderMap, CustomerReview, RiskPlaybook, SuccessPlan, RenewalCommercialPeriod, CommercialRenewalOutcome } from "../gen/crm/customer_success/v2/customer_success_pb.js";
export type { Order, OrderSettlement, OrderSettlementEvent, OrderFinancialReconciliation, OrderFinancialEvent, OrderFinancialObservation, OrderEconomicsAmounts } from "../gen/crm/orders/v2/order_pb.js";
export type { Contract, ContractTerms, RegisteredServiceInstance, CommercialServiceTerms, ContractServiceTerms, ContractSourceLine, ServiceSlaPolicyReference } from "../gen/crm/contracts/v2/contract_pb.js";
export { ContractState, ServiceEvidenceKind, WarrantyCoverageStatus, WarrantyStartKind, WarrantyDurationUnit } from "../gen/crm/contracts/v2/contract_pb.js";
export type { Subscription, SubscriptionPlanRevision, SubscriptionEvent, CheckEntitlementResponse } from "../gen/crm/contracts/v2/subscription_pb.js";
export { SubscriptionState, SubscriptionTransition, EntitlementStatus } from "../gen/crm/contracts/v2/subscription_pb.js";
export { OrderStatus, OrderOperationKind, OrderOperationStatus, OrderOperationOutcome, OrderSettlementAction, OrderSettlementSource, OrderSettlementMatch, OrderSettlementDirection, OrderReturnKind, OrderFinancialDirection, OrderFinancialSourceSystem, OrderFinancialStatus, OrderFinancialAction, OrderFinancialObservationStatus, OrderFinancialEvidenceOrigin } from "../gen/crm/orders/v2/order_pb.js";
export type { PrivacyCase } from "../gen/crm/customer_privacy/v2/case_pb.js";
export type { ArticleContent, ArticleRevision } from "../gen/crm/knowledge/v2/article_pb.js";
export type { Project, ProjectDetails, Workstream, Milestone, ChecklistItem, ProjectTaskLink, ProjectRecord, ProjectObservation, WorkTemplate, TemplateMilestone, OperationalCaseField, OperationalCaseValue, OperationalCase, ProjectGrant, CustomerProject, Appointment, AppointmentWindow, LocalTime, ResourceProfile, Reservation, WorkOrder, WorkSource, PartRequest, WorkResult, ChangeProjectRequest, ChangeAppointmentRequest, PerformWorkOrderRequest } from "../gen/crm/projects/v2/project_pb.js";
export { ProjectKind, ProjectStatus, ProjectRecordKind, OperationalFieldKind, AppointmentStatus, WorkStatus, PartOutcome } from "../gen/crm/projects/v2/project_pb.js";
export type { ProviderProfileVersion, MappingVersion } from "../gen/crm/customer_enrichment/v2/config_pb.js";
export type { ConsentAuthorization } from "../gen/crm/consents/v2/consent_pb.js";
export type {
  TelegramAccount, TelegramAccountGrant, TelegramConversation, TelegramMessage,
  TelegramOutboxItem, TelegramConversationEntry, TelegramAttachmentMetadata,
} from "../gen/crm/communications/v2/telegram_pb.js";
export type { ExternalCalendarSource, ExternalCalendarEvent, ExternalCalendarTime, ExternalCalendarObservationRecord, ExternalCalendarChangeIntent, ExternalCalendarActivityLink } from "../gen/crm/communications/v2/external_calendar_pb.js";
export type { WebChatSource, WebChatThread, WebChatTimelineEntry, WebChatReply, WebChatReplyGrant, WebChatAttachmentMetadata } from "../gen/crm/communications/v2/web_chat_pb.js";
export { WebChatHandling, WebChatMessageOrigin, WebChatReplyState } from "../gen/crm/communications/v2/web_chat_pb.js";
export { ExternalCalendarObservationDisposition, ExternalCalendarIntentState } from "../gen/crm/communications/v2/external_calendar_pb.js";
export type { EmailAccount, EmailAccountGrant, EmailDraft, EmailObservation, EmailThreadMessage, EmailThreadSummary } from "../gen/crm/communications/v2/telegram_pb.js";
export { EmailAccountMode, EmailTransportAvailability, EmailGrantPermission, EmailDraftState, EmailObservationDirection, EmailThreadState } from "../gen/crm/communications/v2/telegram_pb.js";
export type { ActorOrTeamOwner, MutationReceipt, TimestampPatch, TeamDistributionOptions, TeamDistributionScope } from "../gen/crm/core/v2/operation_pb.js";

export { AccountStatus, AccountPartyRole } from "../gen/crm/accounts/v2/account_pb.js";
export { PartyKind } from "../gen/crm/parties/v3/party_pb.js";
export { ContactPointKind, ContactPointStatus } from "../gen/crm/contact_points/v2/contact_point_pb.js";
export { RelationshipDirectionality, RelationshipStatus } from "../gen/crm/party_relationships/v2/relationship_pb.js";
export { TaskPriority, TaskStatus } from "../gen/crm/activities/v2/task_pb.js";
export { AccountCalculationOperation, AccountFieldKind, AccountFormFieldKind, AccountSectionKind, AdministrativeAuditScope, CompiledPermission, MemberRole } from "../gen/crm/access/v2/member_pb.js";
export { InteractionKind } from "../gen/crm/activities/v2/interaction_pb.js";
export { DealStatus, DealCloseClassification, DealEventKind, ProbabilitySource, ForecastCategory, PartnerContribution, PartnerDecision } from "../gen/crm/sales/v2/deal_pb.js";
export { CommunicationChannel, ConsentEffect, ConsentStatus, EvaluationReason } from "../gen/crm/consents/v2/consent_pb.js";
export {
  TelegramAccountMode, TelegramAccountStatus, TelegramAccountPermission,
  TelegramAccountGrantStatus, TelegramConnectionPhase,
  TelegramConversationStatus, TelegramConversationLinkSource,
  TelegramMessageDirection, TelegramMessageOrigin, TelegramMessageStatus, TelegramMediaKind, TelegramOutboxStatus, AttachmentAvailability,
} from "../gen/crm/communications/v2/telegram_pb.js";
export { PrivacyCaseKind, PrivacyCaseStatus, PrivacyScopeAdvisoryAction, PrivacyRestrictionScope } from "../gen/crm/customer_privacy/v2/case_pb.js";
export { RawPayloadPolicy, EnrichmentDraftStatusFilter, EnrichmentAuthorizationStatus, EnrichmentResponseClass, EnrichmentReviewKind } from "../gen/crm/customer_enrichment/v2/config_pb.js";
export { CatalogItemKind, CatalogLifecycle } from "../gen/crm/catalog/v2/catalog_pb.js";
export function exportAutomationProfile(rule: PublishedAutomation): string {
  if (!rule.ruleId || rule.version < 1n || !/^[0-9a-f]{64}$/.test(rule.definitionDigest)) {
    throw new Error("Missing published automation definition identity");
  }
  return toJsonString(AutomationMigrationProfileSchema, create(AutomationMigrationProfileSchema, {
    profileVersion: 1, sourceRule: rule,
  }), { prettySpaces: 2 });
}

export function parseAutomationProfile(source: string): AutomationMigrationProfile {
  if (new TextEncoder().encode(source).length > 256 * 1024) {
    throw new Error("Automation profile exceeds size limit");
  }
  const profile = fromJsonString(AutomationMigrationProfileSchema, source);
  const rule = profile.sourceRule;
  if (profile.profileVersion !== 1 || !rule?.ruleId || rule.version < 1n ||
      rule.retired || !/^[0-9a-f]{64}$/.test(rule.definitionDigest)) {
    throw new Error("Invalid or retired automation migration profile");
  }
  return profile;
}

export function exportWorkspaceProfile(settings: PublishedWorkspace): string {
  if (!settings.values || !/^[0-9a-f]{64}$/.test(settings.contentDigest)) {
    throw new Error("Missing published workspace content digest");
  }
  return toJsonString(WorkspaceMigrationProfileSchema, create(WorkspaceMigrationProfileSchema, {
    profileVersion: 1, values: settings.values, contentDigest: settings.contentDigest,
  }), { prettySpaces: 2 });
}

export function parseWorkspaceProfile(source: string): WorkspaceMigrationProfile {
  if (new TextEncoder().encode(source).length > 128 * 1024) {
    throw new Error("Workspace profile exceeds size limit");
  }
  const profile = fromJsonString(WorkspaceMigrationProfileSchema, source);
  if (profile.profileVersion !== 1 || !profile.values || !/^[0-9a-f]{64}$/.test(profile.contentDigest)) {
    throw new Error("Invalid workspace migration profile");
  }
  return profile;
}

export function exportCatalogItemProfile(items: CatalogItem[]): string {
  return toJsonString(CatalogItemMigrationProfileSchema,
    create(CatalogItemMigrationProfileSchema, { profileVersion: 1, items }), { prettySpaces: 2 });
}

export function parseCatalogItemProfile(source: string): CatalogItem[] {
  const profile = fromJsonString(CatalogItemMigrationProfileSchema, source);
  if (profile.profileVersion !== 1 || profile.items.length === 0) {
    throw new Error("Unsupported or empty catalog migration profile");
  }
  const ids = new Set<string>();
  const versions = new Set<string>();
  const skus = new Set<string>();
  for (const item of profile.items) {
    if (!item.itemId || !item.versionId || item.versionNumber < 1n || !item.sku ||
        ids.has(item.itemId) || versions.has(item.versionId) || skus.has(item.sku)) {
      throw new Error("Catalog migration profile contains missing or duplicate identities");
    }
    ids.add(item.itemId);
    versions.add(item.versionId);
    skus.add(item.sku);
  }
  return profile.items;
}

async function catalogImportKey(prefix: string, identities: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(identities));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return prefix + Array.from(new Uint8Array(digest),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function catalogItemImportRequest(item: CatalogItem): Promise<CreateCatalogItemRequest> {
  const key = await catalogImportKey("catalog-import-v1-", [item.itemId, item.versionId]);
  return create(CreateCatalogItemRequestSchema, {
    itemId: item.itemId, versionId: item.versionId, kind: item.kind, sku: item.sku,
    name: item.name, description: item.description, category: item.category,
    family: item.family, unit: item.unit, lifecycle: item.lifecycle,
    ...(item.serviceTerms ? { serviceTerms: item.serviceTerms } : {}),
    ...(item.costSchedule ? { costSchedule: item.costSchedule } : {}),
    precondition: { idempotencyKey: key }
  });
}
export function exportPriceBookProfile(book: PriceBook, entries: PriceEntry[]): string {
  return toJsonString(PriceBookMigrationProfileSchema,
    create(PriceBookMigrationProfileSchema, {profileVersion: 1, priceBook: book, priceEntries: entries}),
    {prettySpaces: 2});
}

export function parsePriceBookProfile(source: string): PriceBookMigrationProfile {
  const profile = fromJsonString(PriceBookMigrationProfileSchema, source);
  const book = profile.priceBook;
  if (profile.profileVersion !== 1 || !book?.priceBookId || !book.versionId ||
      book.versionNumber < 1n || !book.publishedAt || !profile.priceEntries.length) {
    throw Error("Expected an exact published price-book migration profile");
  }
  const ids = new Set<string>();
  for (const entry of profile.priceEntries) {
    if (!entry.priceEntryId || ids.has(entry.priceEntryId) ||
        entry.priceBookId !== book.priceBookId || entry.priceBookVersionId !== book.versionId ||
        !entry.catalogItemId || !entry.catalogItemVersionId || !entry.unitAmount ||
        !entry.quantityMin || !entry.effectiveFrom) {
      throw Error("Price-book profile contains inconsistent or duplicate entries");
    }
    ids.add(entry.priceEntryId);
  }
  return profile;
}

export async function priceBookImportRequests(profile: PriceBookMigrationProfile): Promise<{
  book: CreatePriceBookRequest; entries: AddPriceEntryRequest[];
}> {
  const book = profile.priceBook;
  if (!book) throw Error("Price-book profile missing book");
  const bookKey = await catalogImportKey("catalog-book-import-v1-", [book.priceBookId, book.versionId]);
  const entries = await Promise.all(profile.priceEntries.map(async entry => create(AddPriceEntryRequestSchema, {
    priceEntryId: entry.priceEntryId, priceBookId: entry.priceBookId,
    priceBookVersionId: entry.priceBookVersionId, catalogItemId: entry.catalogItemId,
    catalogItemVersionId: entry.catalogItemVersionId, unitAmount: entry.unitAmount,
    quantityMin: entry.quantityMin, quantityMax: entry.quantityMax,
    effectiveFrom: entry.effectiveFrom, effectiveTo: entry.effectiveTo,
    customerAccountId: entry.customerAccountId, segmentId: entry.segmentId, channelId: entry.channelId,
    promotion: entry.promotion,
    precondition: {idempotencyKey: await catalogImportKey("catalog-entry-import-v1-", [entry.priceBookId, entry.priceBookVersionId, entry.priceEntryId]), expectedVersion: 1n}
  })));
  return {book: create(CreatePriceBookRequestSchema, {
    priceBookId: book.priceBookId, versionId: book.versionId, name: book.name,
    minimumMarginBps: book.minimumMarginBps, precondition: {idempotencyKey: bookKey}
  }), entries};
}
export function exportConfigurationProfile(configurations: CatalogConfiguration[]): string {
  return toJsonString(CatalogConfigurationMigrationProfileSchema,
    create(CatalogConfigurationMigrationProfileSchema, {profileVersion: 1, configurations}),
    {prettySpaces: 2});
}

export function parseConfigurationProfile(source: string): CatalogConfiguration[] {
  const profile = fromJsonString(CatalogConfigurationMigrationProfileSchema, source);
  if (profile.profileVersion !== 1 || !profile.configurations.length)
    throw Error("Unsupported or empty configuration migration profile");
  const ids = new Set<string>();
  const versions = new Set<string>();
  for (const value of profile.configurations) {
    if (!value.configurationId || !value.versionId || !value.itemId || !value.itemVersionId ||
        value.versionNumber < 1n || !value.publishedAt ||
        ids.has(value.configurationId) || versions.has(value.versionId))
      throw Error("Expected unique exact published configuration versions");
    ids.add(value.configurationId);
    versions.add(value.versionId);
  }
  return profile.configurations;
}

export async function configurationImportRequest(value: CatalogConfiguration): Promise<CreateCatalogConfigurationRequest> {
  const key = await catalogImportKey("catalog-config-import-v1-", [value.configurationId, value.versionId]);
  return create(CreateCatalogConfigurationRequestSchema, {
    configurationId: value.configurationId, versionId: value.versionId,
    itemId: value.itemId, itemVersionId: value.itemVersionId,
    optionGroups: value.optionGroups, bundles: value.bundles, rules: value.rules,
    precondition: {idempotencyKey: key}
  });
}
export { CasePriority, CaseStatus, CaseCommunicationChannel, CaseReplyMacroAction, PortalKnowledgeOutcomeKind, CaseServiceExceptionKind, CommercialTermsSource, ReportObservationState, ReportClockState, FeedbackEvidenceSource, FeedbackEvidenceOutcome, FeedbackMeasurement } from "../gen/crm/support/v2/case_pb.js";
export { ArticleRevisionStatus } from "../gen/crm/knowledge/v2/article_pb.js";
export { DocumentKind, DocumentStatus, DocumentSourceKind, SignatureState, SignatureEvidenceOrigin, DocumentDeliveryAction } from "../gen/crm/documents/v2/document_pb.js";
export type { CommercialDocument, DocumentTemplate, DocumentPartyDetails, DocumentSource, DocumentEvent, DocumentLine, DocumentDelivery, DocumentArtifactPolicy } from "../gen/crm/documents/v2/document_pb.js";
export {
  HealthBand, HealthSnapshotStatus, OnboardingMilestoneCommand, OnboardingMilestoneStatus,
  OnboardingStatus, RenewalReadinessStatus, RenewalRisk, RenewalStage, SuccessPlanStatus,
  StakeholderRole, CustomerReviewKind, RiskDecision,
  RenewalOpportunityKind, RenewalSourceKind, RenewalDecision, RenewalQueueSort, RenewalLinkFilter, CommercialRenewalStatus, ChurnReasonCategory,
} from "../gen/crm/customer_success/v2/customer_success_pb.js";

// Export the exact generated schema, including int64 and bytes JSON encodings.
export function serializePrivacyContactDisclosure(disclosure: PrivacyContactDisclosure): string {
  return toJsonString(PrivacyContactDisclosureSchema, disclosure);
}

export function serializePrivacyConsentDisclosure(disclosure: PrivacyConsentDisclosure): string {
  return toJsonString(PrivacyConsentDisclosureSchema, disclosure);
}

export function serializePrivacyDisclosureBundle(bundle: PrivacyDisclosureBundle): string {
  return toJsonString(PrivacyDisclosureBundleSchema, bundle);
}

// One generated binary Connect client for the single Rust Worker.
// Cloudflare Access supplies identity. Browser NEVER supplies tenant/actor.
export function createCloudflareCrmClient(baseUrl: string) {
  const transport = createConnectTransport({ baseUrl, useBinaryFormat: true });
  return {
    partyRecords: createClient(PartyV3, transport),
    accounts: createClient(AccountService, transport),
    contactPoints: createClient(ContactPointService, transport),
    relationships: createClient(PartyRelationshipService, transport),
    tasks: createClient(TaskService, transport),
    members: createClient(MemberService, transport),
    interactions: createClient(InteractionService, transport),
    automations: createClient(AutomationService, transport),
    dataQuality: createClient(DataQualityService, transport),
    dataQualityGovernance: {
      ...createClient(DataQualityDefinitionService, transport),
      ...createClient(DataQualityEvaluationService, transport),
      ...createClient(DataQualityFindingService, transport),
    },
    identityResolution: createClient(IdentityResolutionService, transport),
    consents: createClient(ConsentAuthorizationService, transport),
    telegramAccounts: createClient(TelegramAccountService, transport),
    telegramInbox: createClient(TelegramInboxService, transport),
    emailInbox: createClient(EmailInboxService, transport),
    externalCalendar: createClient(ExternalCalendarService, transport),
    webChat: createClient(WebChatService, transport),
    communicationPreferences: createClient(CommunicationPreferencesService, transport),
    messageComposition: createClient(MessageCompositionService, transport),
    purposeContacts: createClient(PurposeContactService, transport),
    phoneChannels: createClient(PhoneChannelsService, transport),
    leads: createClient(LeadService, transport),
    deals: createClient(DealServiceV2, transport),
    cadences: createClient(SalesCadenceService, transport),
    cadenceEnrollments: createClient(CadenceEnrollmentService, transport),
    marketingSegments: createClient(MarketingSegmentService, transport),
    marketingCampaigns: createClient(MarketingCampaignService, transport),
    privacy: createClient(PrivacyCaseService, transport),
    enrichment: createClient(EnrichmentConfigurationService, transport),
    csv: createClient(PartyCsvService, transport),
    dataOperationsSource: createClient(CustomerDataOperationsSourceService, transport),
    dataOperations: createClient(CustomerDataOperationsService, transport),
    dataExport: createClient(CustomerDataExportService, transport),
    catalog: createClient(CatalogService, transport),
    quotes: createClient(QuoteService, transport),
    overview: createClient(Customer360Service, transport),
    support: createClient(CaseService, transport),
    customerSuccess: createClient(CustomerSuccessService, transport),
    orders: createClient(OrderService, transport),
    contracts: createClient(ContractService, transport),
    subscriptions: createClient(SubscriptionService, transport),
    supportSla: createClient(SlaService, transport),
    supportRouting: createClient(SupportRoutingService, transport),
    supportDepth: createClient(CaseDepthService, transport),
    knowledge: createClient(KnowledgeService, transport),
    projects: createClient(ProjectService, transport),
    fieldWork: createClient(FieldWorkService, transport),
    documents: createClient(DocumentService, transport),
    describeError: (error: unknown): string => decodeCrmError(error).text,
    decodeError: decodeCrmError,
  };
}

/** One generated error decoder. Only a positive rejection releases a new intent. */
export type CrmFailure = {
  outcome: "rejected" | "unconfirmed";
  text: string;
  requestId: string | undefined;
  domainCode: string | undefined;
  fieldViolations: readonly { fieldPath: string; description: string }[];
};

export function decodeCrmError(error: unknown): CrmFailure {
  if (!(error instanceof ConnectError)) {
    return {outcome:"unconfirmed",text:"Не удалось выполнить запрос.",
      requestId:undefined,domainCode:undefined,fieldViolations:[]};
  }
  const detail = error.findDetails(DomainErrorDetailSchema)[0];
  const requestId = error.metadata.get("x-request-id") ?? undefined;
  const correlated = !!requestId && detail?.requestId === requestId;
  const outcome = correlated && detail.commitOutcome===MutationCommitOutcome.REJECTED ? "rejected" : "unconfirmed";
  const explanations: Partial<Record<Code, string>> = {
    [Code.Unauthenticated]: "Сессия завершена. Войдите через Cloudflare Access.",
    [Code.PermissionDenied]: "Недостаточно прав для операции.",
    [Code.NotFound]: "Запись не найдена.",
    [Code.Aborted]: "Конфликт изменения. Обновите запись и проверьте данные.",
    [Code.InvalidArgument]: "Проверьте введённые данные.",
    [Code.FailedPrecondition]: "Операция недоступна в текущем состоянии.",
    [Code.Unavailable]: "Сервис временно недоступен. Повторите тот же запрос.",
  };
  // Only locally translated domain and field details reach the UI.
  const domainExplanations: Readonly<Record<string, string>> = {
    ACTIVITIES_AUTOMATION_RULE_INVALID: "Проверьте сроки, напоминание, лимиты попыток и исполнителя правила.",
    ACTIVITIES_AUTOMATION_ACTION_CYCLE: "В графе есть циклическая зависимость.",
    ACTIVITIES_AUTOMATION_ACTION_DUPLICATE: "Ключ действия повторяется.",
    ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID: "Зависимость отсутствует, повторяется или указывает на само действие.",
    ACTIVITIES_AUTOMATION_ACTION_INVALID: "Проверьте ключ, название, приоритет и срок действия.",
    ACTIVITIES_AUTOMATION_GROUP_SOURCE_INVALID: "Исходная группа недоступна, несовместима или отличается от закреплённой версии.",
    AUTOMATION_ACTION_SOURCE_INVALID: "Шаблон действия недоступен или несовместим с закреплённой версией.",
    ACTIVITIES_ASSIGNEE_NOT_ENROLLED: "Исполнитель больше не активен или не имеет доступа.",
    ACTIVITIES_AUTOMATION_ASSIGNEE_NOT_ACTIVE: "Исполнитель больше не активен или не имеет доступа.",
    AUTOMATION_DEFINITION_DIGEST_MISMATCH: "Содержимое определения не совпадает с проверенной контрольной суммой.",
    AUTOMATION_WAIT_CALENDAR_NOT_FOUND: "Закреплённый рабочий календарь не найден.",
    ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT: "Конфликт изменения. Обновите запись и проверьте данные.",
    AUTOMATION_PROCESS_TEXT_LENGTH_INVALID: "Текст процесса нарушает опубликованный предел длины.",
    AUTOMATION_PROCESS_NUMBER_RANGE_INVALID: "Число процесса вне опубликованного диапазона.",
    SALES_DEAL_NAME_INVALID: "Введите название сделки.",
    SALES_REOPEN_OWNER_NOT_ELIGIBLE: "Ответственный недоступен. Выберите действующего ответственного для повторного открытия сделки.",
    SALES_DEAL_VERSION_CONFLICT: explanations[Code.Aborted]!,
    SALES_PIPELINE_VERSION_CONFLICT: explanations[Code.Aborted]!,
    SUPPORT_ROUTING_NO_ELIGIBLE_MEMBER: "Нет сотрудника с нужными навыками и свободной ёмкостью.",
    SUPPORT_ROUTING_SKILL_INVALID: "Проверьте ID, название и описание навыка.",
    SUPPORT_ROUTING_MEMBER_INVALID: "Проверьте email сотрудника.",
    SUPPORT_ROUTING_VERSION_EXHAUSTED: "Достигнут предел версий записи.",
    SUPPORT_ROUTING_STRATEGY_INVALID: "Выберите поддерживаемую стратегию маршрутизации.",
    SUPPORT_ROUTING_CURSOR_INVALID: "Не удалось продолжить историю маршрутизации. Начните просмотр сначала.",
    SUPPORT_ROUTING_RECEIPT_NOT_FOUND: "Подтверждение операции не найдено.",
    SUPPORT_ROUTING_COMMIT_UNCONFIRMED: "Результат операции пока не подтверждён. Не повторяйте её с новым ключом.",
    SUPPORT_ROUTING_WRITE_FORBIDDEN: explanations[Code.PermissionDenied]!,
    SUPPORT_ROUTING_POLICY_SKILLS_STALE: "Версии навыков в политике устарели. Обновите профиль и политику.",
    SUPPORT_ROUTING_POLICY_VERSION_CONFLICT: explanations[Code.Aborted]!,
    SUPPORT_ROUTING_CASE_VERSION_CONFLICT: explanations[Code.Aborted]!,
    SUPPORT_ROUTING_VERSION_CONFLICT: explanations[Code.Aborted]!,
    SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT: "Ключ операции уже использован для другого изменения.",
    SUPPORT_ROUTING_CASE_RESOLVED: "Решённое обращение нельзя маршрутизировать.",
    SUPPORT_ROUTING_QUEUE_INACTIVE: "Очередь или её команда неактивна.",
    SUPPORT_ROUTING_POLICY_NOT_CONFIGURED: "Сначала настройте политику маршрутизации очереди.",
    SUPPORT_ROUTING_POLICY_INACTIVE: "Политика маршрутизации отключена.",
    SUPPORT_ROUTING_MEMBER_NOT_FOUND: "Сотрудник не найден в текущей организации.",
    SUPPORT_ROUTING_MEMBER_INELIGIBLE: "Профиль маршрутизации можно настроить только для активного сотрудника с ролью Admin.",
    SUPPORT_ROUTING_CAPACITY_INVALID: "Ёмкость должна быть целым числом от 1 до 1000.",
    SUPPORT_ROUTING_SKILL_NOT_FOUND: "Выбранный навык не найден.",
    SUPPORT_ROUTING_SKILL_INACTIVE: "Нельзя назначить неактивный навык активному профилю или политике.",
    SUPPORT_ROUTING_SKILL_ASSIGNMENTS_INVALID: "Проверьте список навыков сотрудника.",
    SUPPORT_ROUTING_REQUIRED_SKILLS_INVALID: "Проверьте список обязательных навыков очереди.",
    SUPPORT_ROUTING_PRECONDITION_INVALID: "Обновите запись и повторите изменение с её текущей версией.",
    SUPPORT_ROUTING_POLICY_INVALID: "Политика маршрутизации не прошла проверку.",
    SUPPORT_ROUTING_PROFILE_INVALID: "Профиль маршрутизации не прошёл проверку.",
    SUPPORT_ROUTING_DECISION_INVALID: "Назначение не прошло повторную проверку. Рассчитайте маршрут заново.",
    SUPPORT_ROUTING_WRITE_CONFLICT: explanations[Code.Aborted]!,
  };
  const fieldNames: Readonly<Record<string, string>> = {
    "deal.name":"Название сделки",
    "amount.currency_code":"Валюта",
  };
  const domainCode = correlated && Object.hasOwn(domainExplanations, detail.domainCode) ? detail.domainCode : undefined;
  const fieldViolations = correlated ? detail.fieldViolations.flatMap(field =>
    Object.hasOwn(fieldNames, field.fieldPath)
      ? [{fieldPath:fieldNames[field.fieldPath]!,description:"Проверьте значение."}] : []) : [];
  const text = [domainCode ? domainExplanations[domainCode] : explanations[error.code] ?? "Ошибка сервиса.",
    requestId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
      ? "Запрос: " + requestId : ""].filter(Boolean).join(" ");
  return {outcome,text,requestId,domainCode,fieldViolations};
}

export type { PhoneSource, PhoneThread, PhoneRecord, PhoneEventEvidence, SmsReply, SmsReplyGrant, PhoneTimelineEntry, CallMediaReference } from "../gen/crm/communications/v2/phone_channels_pb.js";
export { PhoneChannel, PhoneDirection, SmsProviderStatus, CallProviderStatus, PhoneObservationDisposition, SmsReplyState, CallMediaKind, CallMediaState } from "../gen/crm/communications/v2/phone_channels_pb.js";

export type { MessageTemplate, EmployeeSignature } from "../gen/crm/communications/v2/message_composition_pb.js";
export { CompositionChannel } from "../gen/crm/communications/v2/message_composition_pb.js";

export { PreferenceChannel, PreferenceMode } from "../gen/crm/communications/v2/communication_preferences_pb.js";
export type { ContactPreferenceSettings, QuietHoursRule } from "../gen/crm/communications/v2/communication_preferences_pb.js";

export { PurposeContactStatus } from "../gen/crm/communications/v2/purpose_contact_pb.js";
export type { PurposeContact } from "../gen/crm/communications/v2/purpose_contact_pb.js";

export { CadenceActionKind, CadenceConditionKind } from "../gen/crm/sales/v2/cadence_pb.js";
export type { CadenceDefinitionVersion, CadenceStepInput } from "../gen/crm/sales/v2/cadence_pb.js";

export { SegmentAccountStatus } from "../gen/crm/sales/v2/marketing_segment_pb.js";
export type { MarketingSegmentVersion } from "../gen/crm/sales/v2/marketing_segment_pb.js";

export { CadenceEnrollmentCommand, CadenceEnrollmentStatus } from "../gen/crm/sales/v2/cadence_enrollment_pb.js";
export type { CadenceParticipation } from "../gen/crm/sales/v2/cadence_enrollment_pb.js";

export { CampaignStatus, CampaignCohort, CampaignEventKind, CampaignLineageKind, CampaignAdDesiredStatus, CampaignAdEffectiveStatus } from "../gen/crm/sales/v2/marketing_campaign_pb.js";
export type { MarketingCampaignVersion, CampaignAdPlan, CampaignAdCreative, CampaignCostFact } from "../gen/crm/sales/v2/marketing_campaign_pb.js";

export { SharedContactKind } from "../gen/crm/identity_resolution/v2/identity_pb.js";

export { UnmergeLinkKind } from "../gen/crm/identity_resolution/v2/identity_pb.js";
