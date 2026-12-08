import { createClient, ConnectError, Code } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../gen/crm/core/v2/operation_pb";
import { PartyService as PartyV3 } from "../gen/crm/parties/v3/party_pb";
import { AccountService } from "../gen/crm/accounts/v2/account_pb";
import { ContactPointService } from "../gen/crm/contact_points/v2/contact_point_pb";
import { PartyRelationshipService } from "../gen/crm/party_relationships/v2/relationship_pb";
import { TaskService } from "../gen/crm/activities/v2/task_pb";
import { MemberService } from "../gen/crm/access/v2/member_pb";
import { InteractionService } from "../gen/crm/activities/v2/interaction_pb";
import { AutomationService } from "../gen/crm/activities/v2/automation_pb";
import { DataQualityService } from "../gen/crm/data_quality/v2/quality_pb";
import { DataQualityDefinitionService, DataQualityEvaluationService, DataQualityFindingService } from "../gen/crm/data_quality/v3/quality_pb";
import { KnowledgeService } from "../gen/crm/knowledge/v2/article_pb";
import { DocumentService } from "../gen/crm/documents/v2/document_pb";
import { IdentityResolutionService } from "../gen/crm/identity_resolution/v2/identity_pb";
import { ConsentAuthorizationService } from "../gen/crm/consents/v2/consent_pb";
import { TelegramAccountService, TelegramInboxService } from "../gen/crm/communications/v2/telegram_pb";
import { LeadService } from "../gen/crm/sales/v2/lead_pb";
import { DealService as DealServiceV2 } from "../gen/crm/sales/v2/deal_pb";

import { PrivacyCaseService, PrivacyContactDisclosureSchema, PrivacyConsentDisclosureSchema, PrivacyDisclosureBundleSchema } from "../gen/crm/customer_privacy/v2/case_pb";
import type { PrivacyContactDisclosure, PrivacyConsentDisclosure, PrivacyDisclosureBundle } from "../gen/crm/customer_privacy/v2/case_pb";
import { toJsonString } from "@bufbuild/protobuf";
import { EnrichmentConfigurationService } from "../gen/crm/customer_enrichment/v2/config_pb";
import { PartyCsvService } from "../gen/crm/customer_data_operations/v2/party_csv_pb";
import { CustomerDataOperationsSourceService, CustomerDataOperationsService, CustomerDataExportService } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb";
import { Customer360Service } from "../gen/crm/customer_360/v2/customer_360_pb";
import { QuoteService } from "../gen/crm/sales/v2/quote_pb";
import { CatalogService } from "../gen/crm/catalog/v2/catalog_pb";
import { CaseDepthService, CaseService, SlaService } from "../gen/crm/support/v2/case_pb";
import { SupportRoutingService } from "../gen/crm/support/v2/routing_pb";
import { CustomerSuccessService } from "../gen/crm/customer_success/v2/customer_success_pb";
import { OrderService } from "../gen/crm/orders/v2/order_pb";
import { ContractService } from "../gen/crm/contracts/v2/contract_pb";
import { SubscriptionService } from "../gen/crm/contracts/v2/subscription_pb";

export type { Party } from "../gen/crm/parties/v3/party_pb";
export type { Account } from "../gen/crm/accounts/v2/account_pb";
export type { ContactPoint } from "../gen/crm/contact_points/v2/contact_point_pb";
export type { PartyRelationship } from "../gen/crm/party_relationships/v2/relationship_pb";
export type { Task } from "../gen/crm/activities/v2/task_pb";
export type { Member, Team } from "../gen/crm/access/v2/member_pb";
export type { Interaction } from "../gen/crm/activities/v2/interaction_pb";
export type { AutomationRule, AutomationRun, AutomationApprovalGate } from "../gen/crm/activities/v2/automation_pb";
export { AutomationTrigger, AutomationRunStatus, AutomationRunDisposition, AutomationApprovalMode,
  AutomationApprovalDecision, AutomationApprovalGateStatus } from "../gen/crm/activities/v2/automation_pb";
export type { Lead } from "../gen/crm/sales/v2/lead_pb";
export { LeadStatus } from "../gen/crm/sales/v2/lead_pb";
export type { Deal, DealCapabilities, OpportunityParticipant } from "../gen/crm/sales/v2/deal_pb";
export { OpportunityTeamRole } from "../gen/crm/sales/v2/deal_pb";
export type { SalesQuota, SalesQuotaConfiguration, SalesQuotaScope, SalesQuotaFactCursor, GetSalesQuotaPerformanceResponse } from "../gen/crm/sales/v2/deal_pb";
export { SalesForecastDecision, SalesForecastAction } from "../gen/crm/sales/v2/deal_pb";
export type { SalesForecastRevision, SalesForecastAdjustment } from "../gen/crm/sales/v2/deal_pb";
export type { SalesPerformanceReport, GetSalesPerformanceReportResponse, PreviewSalesPerformanceReportResponse, SalesForecastSource } from "../gen/crm/sales/v2/deal_pb";
export type { ExportSalesAnalyticsRequest, ExportSalesAnalyticsResponse } from "../gen/crm/sales/v2/deal_pb";
export { SalesAnalyticsExportKind } from "../gen/crm/sales/v2/deal_pb";
export type { GetSalesScorecardRequest, GetSalesScorecardResponse, SalesScorecardCell, SalesScorecardBucket, SalesScorecardDetailRequest, SalesScorecardDetail } from "../gen/crm/sales/v2/deal_pb";
export { SalesForecastDisposition, SalesQuotaCadence, SalesPerformanceComparisonStatus, SalesScorecardAxis } from "../gen/crm/sales/v2/deal_pb";
export type { CommercialCloseFact, DealEvent } from "../gen/crm/sales/v2/deal_pb";
export type { SalesTerritory, SalesAccountAssignment } from "../gen/crm/sales/v2/deal_pb";
export { SalesOverlayRole, SalesDispatchMode, SalesCapacityOverflow, SalesRoutingSource } from "../gen/crm/sales/v2/deal_pb";
export type { SalesRoutingRule, SalesRoutingRuleConfiguration, SalesRoutingCriteria, SalesRoutingDecision, PreviewSalesRoutingRequest, PreviewSalesRoutingResponse } from "../gen/crm/sales/v2/deal_pb";
export type { SalesPipeline, SalesDealView } from "../gen/crm/sales/v2/deal_pb";
export type { AccountOverview } from "../gen/crm/customer_360/v2/customer_360_pb";
export { AccountTimelineSource } from "../gen/crm/customer_360/v2/customer_360_pb";
export type { ImportJob, ImportRow, PartyExportJob, PartyImportSourceArtifact, ImportParserProfile, PartyImportMapping } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb";
export { ImportJobStatus, ImportRowStatus, PartialExecutionPolicy, ImportSourceFormat, ImportTextEncoding, ImportHeaderMode, ImportParserVersion, ImportCanonicalizationVersion, PartyExportKind, PartyExportJobStatus, PartyExportField } from "../gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb";
export type { Quote, QuoteChargeInput, QuoteChargeSnapshot, QuoteConfigurationSnapshot, QuoteConfigurationOptionSnapshot, QuoteLineRevisionChange } from "../gen/crm/sales/v2/quote_pb";
export { QuoteStatus, QuoteChargeKind, QuoteChargeSourceKind, MarginAssessment } from "../gen/crm/sales/v2/quote_pb";
export type { CatalogItem, PriceBook, ResolvedPrice, CatalogConfiguration, ConfigurationOption, ConfigurationOptionGroup, ConfigurationBundle, ConfigurationRule, ConfigurationSnapshot, ConfigurationValidation, ConfigurationConflict, CreateCatalogConfigurationRequest, CreateCatalogConfigurationResponse, PublishCatalogConfigurationRequest, PublishCatalogConfigurationResponse, GetCatalogConfigurationRequest, GetCatalogConfigurationResponse, ListCatalogConfigurationsRequest, ListCatalogConfigurationsResponse, ValidateCatalogConfigurationRequest, ValidateCatalogConfigurationResponse } from "../gen/crm/catalog/v2/catalog_pb";
export type { Case, SupportQueue, CaseRelationship, CaseSwarmEvent, KnowledgeSuggestionEvent, FeedbackSurvey, CaseFeedback, CaseFeedbackEvidence, ReportMilestone, ReportClock, ReportMilestoneSummary, ReportClockSummary, FeedbackMeasurementSummary } from "../gen/crm/support/v2/case_pb";
export type { SkillRequirement, SupportSkill, MemberRoutingProfile, QueueRoutingPolicy, RoutingCandidate, CaseRoutingDecision } from "../gen/crm/support/v2/routing_pb";
export { RoutingStrategy, RoutingExclusionReason } from "../gen/crm/support/v2/routing_pb";
export type { HealthSnapshot, CustomerSuccessHistoryEntry, StakeholderMap, CustomerReview, RiskPlaybook, SuccessPlan, RenewalCommercialPeriod, CommercialRenewalOutcome } from "../gen/crm/customer_success/v2/customer_success_pb";
export type { Order, OrderSettlement, OrderSettlementEvent } from "../gen/crm/orders/v2/order_pb";
export type { Contract, ContractTerms, RegisteredServiceInstance, CommercialServiceTerms, ContractServiceTerms, ContractSourceLine, ServiceSlaPolicyReference } from "../gen/crm/contracts/v2/contract_pb";
export { ContractState, ServiceEvidenceKind, WarrantyCoverageStatus, WarrantyStartKind, WarrantyDurationUnit } from "../gen/crm/contracts/v2/contract_pb";
export type { Subscription, SubscriptionPlanRevision, SubscriptionEvent, CheckEntitlementResponse } from "../gen/crm/contracts/v2/subscription_pb";
export { SubscriptionState, SubscriptionTransition, EntitlementStatus } from "../gen/crm/contracts/v2/subscription_pb";
export { OrderStatus, OrderOperationKind, OrderOperationStatus, OrderOperationOutcome, OrderSettlementAction, OrderSettlementSource, OrderSettlementMatch } from "../gen/crm/orders/v2/order_pb";
export type { PrivacyCase } from "../gen/crm/customer_privacy/v2/case_pb";
export type { ArticleContent, ArticleRevision } from "../gen/crm/knowledge/v2/article_pb";
export type { ProviderProfileVersion, MappingVersion } from "../gen/crm/customer_enrichment/v2/config_pb";
export type { ConsentAuthorization } from "../gen/crm/consents/v2/consent_pb";
export type {
  TelegramAccount, TelegramAccountGrant, TelegramConversation, TelegramMessage,
  TelegramOutboxItem, TelegramConversationEntry,
} from "../gen/crm/communications/v2/telegram_pb";
export type { ActorOrTeamOwner, MutationReceipt, TimestampPatch, TeamDistributionOptions, TeamDistributionScope } from "../gen/crm/core/v2/operation_pb";

export { AccountStatus, AccountPartyRole } from "../gen/crm/accounts/v2/account_pb";
export { PartyKind } from "../gen/crm/parties/v3/party_pb";
export { ContactPointKind, ContactPointStatus } from "../gen/crm/contact_points/v2/contact_point_pb";
export { RelationshipDirectionality, RelationshipStatus } from "../gen/crm/party_relationships/v2/relationship_pb";
export { TaskPriority, TaskStatus } from "../gen/crm/activities/v2/task_pb";
export { MemberRole } from "../gen/crm/access/v2/member_pb";
export { InteractionKind } from "../gen/crm/activities/v2/interaction_pb";
export { DealStatus, DealEventKind, ProbabilitySource, ForecastCategory } from "../gen/crm/sales/v2/deal_pb";
export { CommunicationChannel, ConsentEffect, ConsentStatus, EvaluationReason } from "../gen/crm/consents/v2/consent_pb";
export {
  TelegramAccountMode, TelegramAccountStatus, TelegramAccountPermission,
  TelegramAccountGrantStatus, TelegramConnectionPhase,
  TelegramConversationStatus, TelegramConversationLinkSource,
  TelegramMessageDirection, TelegramMessageOrigin, TelegramMessageStatus, TelegramOutboxStatus,
} from "../gen/crm/communications/v2/telegram_pb";
export { PrivacyCaseKind, PrivacyCaseStatus, PrivacyScopeAdvisoryAction, PrivacyRestrictionScope } from "../gen/crm/customer_privacy/v2/case_pb";
export { RawPayloadPolicy, EnrichmentDraftStatusFilter, EnrichmentAuthorizationStatus, EnrichmentResponseClass, EnrichmentReviewKind } from "../gen/crm/customer_enrichment/v2/config_pb";
export { CatalogItemKind, CatalogLifecycle } from "../gen/crm/catalog/v2/catalog_pb";
export { CasePriority, CaseStatus, CommercialTermsSource, ReportObservationState, ReportClockState, FeedbackEvidenceSource, FeedbackEvidenceOutcome, FeedbackMeasurement } from "../gen/crm/support/v2/case_pb";
export { ArticleRevisionStatus } from "../gen/crm/knowledge/v2/article_pb";
export { DocumentKind, DocumentStatus, DocumentSourceKind } from "../gen/crm/documents/v2/document_pb";
export type { CommercialDocument, DocumentTemplate, DocumentPartyDetails, DocumentSource, DocumentEvent, DocumentLine } from "../gen/crm/documents/v2/document_pb";
export {
  HealthBand, HealthSnapshotStatus, OnboardingMilestoneCommand, OnboardingMilestoneStatus,
  OnboardingStatus, RenewalReadinessStatus, RenewalRisk, RenewalStage, SuccessPlanStatus,
  StakeholderRole, CustomerReviewKind, RiskDecision,
  RenewalOpportunityKind, RenewalSourceKind, RenewalDecision, RenewalQueueSort, RenewalLinkFilter, CommercialRenewalStatus,
} from "../gen/crm/customer_success/v2/customer_success_pb";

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
    leads: createClient(LeadService, transport),
    deals: createClient(DealServiceV2, transport),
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
