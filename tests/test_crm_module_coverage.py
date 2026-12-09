"""Prove module discovery, activation and RPC ownership without a fixed count."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import shutil
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "crm_module_coverage", ROOT / "scripts/crm-module-coverage.py"
)
assert SPEC and SPEC.loader
coverage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(coverage)


class ModuleDiscoveryTests(unittest.TestCase):
    def test_every_canonical_manifest_is_discovered(self) -> None:
        report = coverage.build_report()
        discovered = {m["manifest"] for m in report["modules"]}
        expected = {p.relative_to(ROOT).as_posix()
                    for p in ROOT.glob("modules/*/module.yaml")}
        self.assertEqual(discovered, expected)
        self.assertEqual(report["counts"]["discovered_modules"], len(expected))
        self.assertEqual(report["counts"]["linked_modules"],
                         sum(m["linked"] for m in report["modules"]))

    def test_new_unlinked_module_is_discovered_but_not_published(self) -> None:
        directory = ROOT / "modules/crm-ci-expansion-probe"
        self.assertFalse(directory.exists(), "test module directory must be disposable")
        baseline = coverage.build_report()
        try:
            (directory / "src").mkdir(parents=True)
            (directory / "Cargo.toml").write_text(
                '[package]\nname="crm-ci-expansion-probe"\nversion="0.1.0"\nedition="2024"\n',
                encoding="utf-8",
            )
            (directory / "src/lib.rs").write_text("pub fn example() {}\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "missing sibling module.yaml"):
                coverage.build_report()
            (directory / "module.yaml").write_text(
                """schema_version: crm.module/v1
module_id: crm.ci-expansion-probe
version: 0.1.0
owner:
  team: customer-platform
  contact: crm-owner@example.com
  codeowners: ['@iamaman11']
runtime:
  kind: in_process
  entrypoint: modules/crm-ci-expansion-probe
platform:
  minimum_version: 0.1.0
dependencies: {required: [], optional: [], conflicts: []}
provides: {capabilities: [], events: [], objects: [], ui_extensions: []}
consumes: {capabilities: [], events: []}
storage: {record_types: [], private_state_namespaces: []}
security: {data_classes: [], network_egress: [], secret_handles: []}
lifecycle:
  upgrade_policy: manual
  rollback_policy: supported
  uninstall_policy: delete_private_state
  retained_record_types: []
""",
                encoding="utf-8",
            )
            expanded = coverage.build_report()
            self.assertEqual(expanded["counts"]["discovered_modules"],
                             baseline["counts"]["discovered_modules"] + 1)
            module = next(m for m in expanded["modules"]
                          if m["module_id"] == "crm.ci-expansion-probe")
            self.assertFalse(module["linked"], "new module cannot self-activate")
            self.assertEqual(module["rpc_bindings"], [])
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def test_static_inventory_never_claims_runtime_activation(self) -> None:
        report = coverage.build_report()
        self.assertEqual(report["schema_version"], 2)
        runtime_fields = {"runtime_evidence", "runtime", "active_rpc_paths", "rpc_policy"}
        self.assertTrue(runtime_fields.isdisjoint(report))
        party = next(row for row in report["modules"] if row["module_id"] == "crm.parties")
        self.assertTrue(party["linked"])
        paths = {binding["path"] for binding in party["rpc_bindings"]}
        self.assertIn("/crm.parties.v3.PartyService/GetParty", paths)
        support = next(row for row in report["modules"] if row["module_id"] == "crm.support")
        self.assertTrue(support["linked"], "Support owner must be linked into the one Worker")
        support_paths = {binding["path"] for binding in support["rpc_bindings"]}
        depth_paths = {
            "/crm.support.v2.CaseDepthService/GetCaseDepthReceipt",
            "/crm.support.v2.CaseDepthService/SetCaseRelationship",
            "/crm.support.v2.CaseDepthService/ListCaseRelationships",
            "/crm.support.v2.CaseDepthService/ChangeCaseSwarm",
            "/crm.support.v2.CaseDepthService/ListCaseSwarmEvents",
            "/crm.support.v2.CaseDepthService/RecordKnowledgeSuggestion",
            "/crm.support.v2.CaseDepthService/ListKnowledgeSuggestionEvents",
            "/crm.support.v2.CaseDepthService/SaveFeedbackSurvey",
            "/crm.support.v2.CaseDepthService/ListFeedbackSurveys",
            "/crm.support.v2.CaseDepthService/CaptureCaseFeedback",
            "/crm.support.v2.CaseDepthService/ListCaseFeedback",
            "/crm.support.v2.CaseDepthService/RecordCaseFeedbackEvidence",
            "/crm.support.v2.CaseDepthService/ListCaseFeedbackEvidence",
            "/crm.support.v2.CaseDepthService/RecordKnowledgeOutcome",
            "/crm.support.v2.CaseDepthService/SearchCaseKnowledge",
            "/crm.support.v2.CaseDepthService/GetDeflectionMetrics",
        }
        routing_paths = {
            "/crm.support.v2.SupportRoutingService/SaveSupportSkill",
            "/crm.support.v2.SupportRoutingService/ListSupportSkills",
            "/crm.support.v2.SupportRoutingService/SetMemberRoutingProfile",
            "/crm.support.v2.SupportRoutingService/ListMemberRoutingProfiles",
            "/crm.support.v2.SupportRoutingService/SaveQueueRoutingPolicy",
            "/crm.support.v2.SupportRoutingService/GetQueueRoutingPolicy",
            "/crm.support.v2.SupportRoutingService/GetQueueWorkload",
            "/crm.support.v2.SupportRoutingService/PreviewCaseRouting",
            "/crm.support.v2.SupportRoutingService/DispatchCaseRouting",
            "/crm.support.v2.SupportRoutingService/ListCaseRoutingHistory",
            "/crm.support.v2.SupportRoutingService/GetRoutingReceipt",
        }
        case_paths = {
            "/crm.support.v2.CaseService/CreateQueue",
            "/crm.support.v2.CaseService/UpdateQueue",
            "/crm.support.v2.CaseService/CreateCase",
            "/crm.support.v2.CaseService/AssignCase",
            "/crm.support.v2.CaseService/CorrectCaseCommercialScope",
            "/crm.support.v2.CaseService/ChangeCasePriority",
            "/crm.support.v2.CaseService/StartCase",
            "/crm.support.v2.CaseService/ResolveCase",
            "/crm.support.v2.CaseService/ReopenCase",
            "/crm.support.v2.CaseService/AddInternalNote",
            "/crm.support.v2.CaseService/RecordCaseServiceException",
            "/crm.support.v2.CaseService/ListCaseServiceExceptions",
            "/crm.support.v2.CaseService/SaveCaseReplyTemplate",
            "/crm.support.v2.CaseService/ListCaseReplyTemplates",
            "/crm.support.v2.CaseService/AddCasePublicReply",
            "/crm.support.v2.CaseService/ListCasePublicReplies",
            "/crm.support.v2.CaseService/ListPortalSurveys",
            "/crm.support.v2.CaseService/SubmitPortalFeedback",
            "/crm.support.v2.CaseService/RecordPortalKnowledgeOutcome",
            "/crm.support.v2.CaseService/ListCaseCustomerOutcomes",
            "/crm.support.v2.CaseService/ListPortalCases",
            "/crm.support.v2.CaseService/SubmitPortalCase",
            "/crm.support.v2.CaseService/IssueCasePortalGrant",
            "/crm.support.v2.CaseService/RevokeCasePortalGrant",
            "/crm.support.v2.CaseService/ListCasePortalGrants",
            "/crm.support.v2.CaseService/GetPortalCase",
            "/crm.support.v2.CaseService/ReplyPortalCase",
            "/crm.support.v2.CaseService/SearchPortalKnowledge",
            "/crm.support.v2.CaseService/GetQueue",
            "/crm.support.v2.CaseService/ListQueues",
            "/crm.support.v2.CaseService/GetCase",
            "/crm.support.v2.CaseService/ListCases",
            "/crm.support.v2.CaseService/ListCaseEvents",
            "/crm.support.v2.CaseService/GetServiceReport",
        }
        sla_paths = {
            "/crm.support.v2.SlaService/SaveBusinessCalendar",
            "/crm.support.v2.SlaService/GetBusinessCalendar",
            "/crm.support.v2.SlaService/ListBusinessCalendars",
            "/crm.support.v2.SlaService/SaveSlaPolicy",
            "/crm.support.v2.SlaService/GetSlaPolicy",
            "/crm.support.v2.SlaService/ListSlaPolicies",
            "/crm.support.v2.SlaService/GetCaseSla",
            "/crm.support.v2.SlaService/ListCaseSlaEvents",
            "/crm.support.v2.SlaService/AttachCaseSla",
            "/crm.support.v2.SlaService/PauseCaseSla",
            "/crm.support.v2.SlaService/ResumeCaseSla",
            "/crm.support.v2.SlaService/EscalateCase",
        }
        self.assertEqual(support_paths, case_paths | sla_paths | depth_paths | routing_paths)
        self.assertEqual({p for p in support_paths
                          if p.startswith("/crm.support.v2.CaseDepthService/")},
                         depth_paths)
        self.assertEqual({p for p in support_paths
                          if p.startswith("/crm.support.v2.SupportRoutingService/")},
                         routing_paths)
        self.assertIn("/crm.support.v2.SlaService/EscalateCase", support_paths)
        self.assertIn("/crm.support.v2.CaseService/ListCaseEvents", support_paths)

    def test_service_instance_operations_belong_to_contracts(self) -> None:
        report = coverage.build_report()
        owner = next(row for row in report["modules"] if row["module_id"] == "crm.contracts")
        self.assertTrue(owner["linked"])
        paths = {binding["path"] for binding in owner["rpc_bindings"]}
        instance_paths = {
            "/crm.contracts.v2.ContractService/RegisterServiceInstance",
            "/crm.contracts.v2.ContractService/RecordServiceInstanceEvidence",
            "/crm.contracts.v2.ContractService/ExtendServiceInstanceWarranty",
            "/crm.contracts.v2.ContractService/GetServiceInstance",
            "/crm.contracts.v2.ContractService/ListServiceInstances",
        }
        self.assertEqual({p for p in paths if "ServiceInstance" in p}, instance_paths)
        for row in report["modules"]:
            if row["module_id"] != "crm.contracts":
                self.assertTrue(instance_paths.isdisjoint(
                    binding["path"] for binding in row["rpc_bindings"]))

    def test_active_rpc_without_manifest_binding_is_not_accepted(self) -> None:
        self.assertEqual(
            coverage.rpc_path({"kind": "protobuf_rpc",
                               "rpc": "crm.parties.v3.PartyService.GetParty"}),
            "/crm.parties.v3.PartyService/GetParty")
        self.assertIsNone(coverage.rpc_path({"kind": "internal"}))


if __name__ == "__main__":
    unittest.main()
