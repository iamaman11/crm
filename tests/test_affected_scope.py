from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from scripts.affected_scope import (
    POLICY_SCHEMA_VERSION,
    REQUIRED_SCOPE_IDS,
    build_report,
    path_matches,
)


def package(
    root: Path,
    name: str,
    relative: str,
    dependencies: list[str] | None = None,
) -> dict:
    return {
        "id": f"{name} 0.1.0 (path+file://{root / relative})",
        "name": name,
        "manifest_path": str(root / relative / "Cargo.toml"),
        "dependencies": [
            {"name": dependency} for dependency in dependencies or []
        ],
    }


def metadata(root: Path) -> dict:
    packages = [
        package(root, "core", "crates/core"),
        package(root, "owner", "crates/owner", ["core"]),
        package(root, "app", "services/app", ["owner"]),
    ]
    return {
        "packages": packages,
        "workspace_members": [entry["id"] for entry in packages],
    }


def workflow(root: Path, filename: str, name: str, paths: list[str] | None) -> None:
    directory = root / ".github/workflows"
    directory.mkdir(parents=True, exist_ok=True)
    lines = [f"name: {name}", "on:", "  pull_request:"]
    if paths is not None:
        lines.append("    paths:")
        lines.extend(f'      - "{pattern}"' for pattern in paths)
    (directory / filename).write_text("\n".join(lines) + "\n", encoding="utf-8")


def policy(
    root: Path,
    *,
    overrides: dict[str, dict] | None = None,
    neutral: list[str] | None = None,
) -> None:
    overrides = overrides or {}
    scopes = []
    for scope_id in sorted(REQUIRED_SCOPE_IDS):
        raw = {
            "id": scope_id,
            "owner": f"{scope_id}-owner",
            "path_patterns": [f"__never__/{scope_id}/**"],
            "required_workflows": ["Always CI"],
        }
        raw.update(overrides.get(scope_id, {}))
        scopes.append(raw)
    document = {
        "schema_version": POLICY_SCHEMA_VERSION,
        "scopes": scopes,
        "neutral_path_patterns": neutral or ["docs/**", "tests/**"],
    }
    (root / "affected-scope-policy.json").write_text(
        json.dumps(document, indent=2) + "\n",
        encoding="utf-8",
    )


class AffectedScopeTests(unittest.TestCase):
    def test_dev_deploy_requires_successful_build(self) -> None:
        from ruamel.yaml import YAML

        workflow = Path(__file__).resolve().parents[1] / ".github/workflows/cloudflare-crm-spike.yml"
        jobs = YAML(typ="safe").load(workflow.read_text(encoding="utf-8"))["jobs"]
        self.assertIn("cloudflare-crm-spike", jobs)
        needs = jobs["deploy-crm-dev"]["needs"]
        self.assertIn("cloudflare-crm-spike", [needs] if isinstance(needs, str) else needs)

    def test_reverse_dependency_closure_is_explainable(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "always.yml", "Always CI", None)
            policy(root)
            report = build_report(
                root,
                "origin/main",
                paths=["crates/core/src/lib.rs"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertEqual(report["direct_packages"], ["core"])
            self.assertEqual(report["affected_packages"], ["app", "core", "owner"])
            self.assertIn(
                "reverse-depends on affected package core",
                report["package_reasons"]["owner"],
            )
            self.assertIn(
                "reverse-depends on affected package owner",
                report["package_reasons"]["app"],
            )
            self.assertFalse(report["broadened"])
            self.assertFalse(report["selected_scopes"])

    def test_workflow_filters_explain_selection_and_skip(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "owner.yml", "Owner CI", ["crates/owner/**"])
            workflow(root, "docs.yml", "Docs CI", ["docs/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(root)
            report = build_report(
                root,
                "origin/main",
                paths=["crates/owner/src/lib.rs"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertEqual(
                [entry["name"] for entry in report["selected_workflows"]],
                ["Always CI", "Owner CI"],
            )
            self.assertEqual(
                [entry["name"] for entry in report["skipped_workflows"]],
                ["Docs CI"],
            )

    def test_unknown_path_fails_closed_until_policy_classifies_it(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "owner.yml", "Owner CI", ["crates/owner/**"])
            workflow(root, "docs.yml", "Docs CI", ["docs/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(root)
            with self.assertRaisesRegex(
                RuntimeError,
                "unknown affected scope cannot prove a safe non-Rust workflow closure",
            ):
                build_report(
                    root,
                    "origin/main",
                    paths=["mystery/input.bin"],
                    metadata=metadata(root),
                    head_sha="abc",
                )

    def test_crm_builds_packet_config_but_not_generated_markdown(self) -> None:
        root = Path(__file__).resolve().parents[1]
        empty = {"packages": [], "workspace_members": []}
        for changed in (["repository-packet.json"], ["docs/ACTIVE_PACKET.md"],
                        ["repository-packet.json", "docs/ACTIVE_PACKET.md"]):
            with self.subTest(paths=changed):
                report = build_report(root, "origin/main", paths=changed,
                                      metadata=empty, head_sha="packet-only")
                self.assertFalse(report["broadened"])
                self.assertEqual(report["affected_packages"], [])
                names = [w["name"] for w in report["selected_workflows"]]
                if "repository-packet.json" in changed:
                    self.assertIn("operations", [s["id"] for s in report["selected_scopes"]])
                    self.assertEqual(names, ["Cloudflare CRM Spike CI"])
                else:
                    self.assertNotIn("operations", [s["id"] for s in report["selected_scopes"]])
                    self.assertNotIn("Governance CI", names)
                    self.assertNotIn("Cloudflare CRM Spike CI", names)
                self.assertNotIn("Customer Privacy Owner Execution CI", names)
        from scripts.repo import affected_clippy_command, affected_test_command
        report = build_report(root, "origin/main", paths=["repository-packet.json"],
                              metadata=empty, head_sha="packet")
        self.assertIsNone(affected_clippy_command(report))
        self.assertIsNone(affected_test_command(report))

    def test_crm_markdown_filter_keeps_all_code_and_mixed_changes(self) -> None:
        from scripts.affected_scope import workflow_decisions
        root = Path(__file__).resolve().parents[1]
        docs = ["README.md", "AGENTS.md", "apps/cloudflare-crm/ARCHITECTURE.md"]
        cases = [(docs, False)]
        for path in ("proto/crm/activities/v2/task.proto", "apps/cloudflare-crm/web/src/app.tsx",
                     "apps/cloudflare-crm/migrations/0004.sql", "Cargo.lock", "pnpm-lock.yaml",
                     ".github/workflows/cloudflare-crm-spike.yml", "tests/test_ci_event_policy.py",
                     "unknown/build-input.bin"):
            cases.extend([([path], True), (docs + [path], True)])
        for paths, expected in cases:
            with self.subTest(paths=paths):
                decision = next(d for d in workflow_decisions(root, paths)
                                if d.name == "Cloudflare CRM Spike CI")
                self.assertEqual(decision.selected, expected)

    def test_packet_check_excludes_markdown_before_scope_and_workflow_coverage(self) -> None:
        root = Path(__file__).resolve().parents[1]
        empty = {"packages": [], "workspace_members": []}
        docs = ["apps/cloudflare-crm/AGENTS.md", "apps/cloudflare-crm/README.MD"]

        # The default analyzer remains unchanged; packet-check opts into this
        # projection so Markdown is removed before scope/workflow classification.
        unfiltered = build_report(
            root, "origin/dev", paths=docs, metadata=empty,
            head_sha="markdown-only-unfiltered",
        )
        self.assertEqual(unfiltered["changed_paths"], docs)

        markdown_only = build_report(
            root, "origin/dev", paths=docs, metadata=empty,
            head_sha="markdown-only-filtered", exclude_markdown=True,
        )
        self.assertEqual(markdown_only["changed_paths"], [])
        self.assertFalse(markdown_only["selected_scopes"])
        self.assertNotIn(
            "Cloudflare CRM Spike CI",
            [workflow["name"] for workflow in markdown_only["selected_workflows"]],
        )

        code_path = "apps/cloudflare-crm/web/src/app.tsx"
        mixed = build_report(
            root, "origin/dev", paths=docs + [code_path], metadata=empty,
            head_sha="mixed-code-and-docs", exclude_markdown=True,
        )
        self.assertEqual(mixed["changed_paths"], [code_path])
        self.assertIn(
            "Cloudflare CRM Spike CI",
            [workflow["name"] for workflow in mixed["selected_workflows"]],
        )

        with self.assertRaisesRegex(RuntimeError, "unknown affected scope"):
            build_report(
                root, "origin/dev", paths=docs + ["mystery/input.bin"],
                metadata=empty, head_sha="markdown-plus-unknown",
                exclude_markdown=True,
            )

    def test_manifest_tools_are_contract_inputs(self) -> None:
        root = Path(__file__).resolve().parents[1]
        for path in ("scripts/validate_module_manifests.py", "scripts/compile_module_manifest_ir.py"):
            with self.subTest(path=path):
                report = build_report(
                    root, "origin/dev", paths=[path],
                    metadata={"packages": [], "workspace_members": []},
                    head_sha="manifest-change",
                )
                self.assertIn("contracts", [scope["id"] for scope in report["selected_scopes"]])
                self.assertEqual(
                    [workflow["name"] for workflow in report["selected_workflows"]],
                    ["Cloudflare CRM Spike CI"],
                )

    def test_real_source_changes_still_trigger_owner_workflows(self) -> None:
        root = Path(__file__).resolve().parents[1]
        empty = {"packages": [], "workspace_members": []}
        for path, expected in (
            ("apps/cloudflare-crm/rust-party/src/lib.rs", "Cloudflare CRM Spike CI"),
            ("apps/cloudflare-crm/worker/unified.mjs", "Cloudflare CRM Spike CI"),
        ):
            with self.subTest(path=path):
                report = build_report(root, "origin/main", paths=[path],
                                      metadata=empty, head_sha="source-change")
                self.assertIn(expected, [w["name"] for w in report["selected_workflows"]])

    def test_native_telegram_provider_uses_existing_crm_ci(self) -> None:
        root = Path(__file__).resolve().parents[1]
        empty = {"packages": [], "workspace_members": []}
        for path in (
            "apps/cloudflare-crm/telegram-mtproto-proof/Cargo.toml",
            "apps/cloudflare-crm/telegram-mtproto-proof/Cargo.lock",
            "apps/cloudflare-crm/telegram-mtproto-proof/src/auth.rs",
            "apps/cloudflare-crm/telegram-mtproto-proof/src/reply.rs",
        ):
            with self.subTest(path=path):
                report = build_report(
                    root, "origin/dev", paths=[path], metadata=empty,
                    head_sha="native-provider",
                )
                self.assertIn(
                    "cloudflare_product_plane",
                    [scope["id"] for scope in report["selected_scopes"]],
                )
                self.assertEqual(
                    [workflow["name"] for workflow in report["selected_workflows"]],
                    ["Cloudflare CRM Spike CI"],
                )

    def test_docs_only_change_selects_no_rust_or_non_rust_scope(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "governance.yml", "Governance CI", ["docs/**"])
            workflow(root, "rust.yml", "Rust CI", ["crates/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(root)
            report = build_report(
                root,
                "origin/main",
                paths=["docs/README.md"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertFalse(report["broadened"])
            self.assertFalse(report["affected_packages"])
            self.assertFalse(report["selected_scopes"])
            self.assertEqual(
                [entry["name"] for entry in report["selected_workflows"]],
                ["Always CI", "Governance CI"],
            )
            self.assertEqual(
                [entry["name"] for entry in report["skipped_workflows"]],
                ["Rust CI"],
            )

    def test_root_workspace_change_broadens(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "rust.yml", "Rust CI", None)
            workflow(root, "always.yml", "Always CI", None)
            policy(root)
            report = build_report(
                root,
                "origin/main",
                paths=["Cargo.toml"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertTrue(report["broadened"])
            self.assertEqual(report["affected_packages"], ["app", "core", "owner"])

    def test_contract_scope_requires_governance(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "governance.yml", "Governance CI", ["contracts/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "contracts": {
                        "path_patterns": ["contracts/**"],
                        "required_workflows": ["Governance CI"],
                    }
                },
            )
            report = build_report(
                root,
                "origin/main",
                paths=["contracts/example.json"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertFalse(report["broadened"])
            self.assertEqual(
                [scope["id"] for scope in report["selected_scopes"]],
                ["contracts"],
            )
            self.assertIn(
                "Governance CI",
                [workflow["name"] for workflow in report["selected_workflows"]],
            )

    def test_d1_migrations_and_runtime_acceptance_use_cloudflare_ci(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "cloudflare.yml", "Cloudflare CRM Spike CI", ["apps/cloudflare-crm/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "d1_migrations": {
                        "path_patterns": ["apps/cloudflare-crm/migrations/**"],
                        "required_workflows": ["Cloudflare CRM Spike CI"],
                    },
                    "d1_runtime_acceptance": {
                        "path_patterns": ["apps/cloudflare-crm/rust-party/test/**"],
                        "required_workflows": ["Cloudflare CRM Spike CI"],
                    },
                },
            )
            cases = (
                ("apps/cloudflare-crm/migrations/0004.sql", ["d1_migrations"]),
                ("apps/cloudflare-crm/rust-party/test/native.mts", ["d1_runtime_acceptance"]),
            )
            for path, expected_scopes in cases:
                report = build_report(
                    root,
                    "origin/main",
                    paths=[path],
                    metadata=metadata(root),
                    head_sha="abc",
                )
                self.assertFalse(report["broadened"])
                self.assertEqual(
                    [scope["id"] for scope in report["selected_scopes"]],
                    expected_scopes,
                )
                self.assertIn(
                    "Cloudflare CRM Spike CI",
                    [workflow["name"] for workflow in report["selected_workflows"]],
                )

    def test_undercovered_required_workflow_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "governance.yml", "Governance CI", ["docs/**"])
            workflow(root, "owner.yml", "Owner CI", ["contracts/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "contracts": {
                        "path_patterns": ["contracts/**"],
                        "required_workflows": ["Governance CI"],
                    }
                },
            )
            with self.assertRaisesRegex(
                RuntimeError,
                "scope contracts requires Governance CI.*path filters did not select it",
            ):
                build_report(
                    root,
                    "origin/main",
                    paths=["contracts/example.json"],
                    metadata=metadata(root),
                    head_sha="abc",
                )

    def test_missing_required_permanent_workflow_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "contracts": {
                        "path_patterns": ["contracts/**"],
                        "required_workflows": ["Missing CI"],
                    }
                },
            )
            with self.assertRaisesRegex(
                RuntimeError,
                "requires missing required CI workflows",
            ):
                build_report(
                    root,
                    "origin/main",
                    paths=["contracts/example.json"],
                    metadata=metadata(root),
                    head_sha="abc",
                )

    def test_frontend_and_cloudflare_product_scopes_are_cumulative(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "cloudflare.yml", "Cloudflare CRM Spike CI", ["apps/cloudflare-crm/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "frontend": {
                        "path_patterns": ["apps/cloudflare-crm/web/**"],
                        "required_workflows": ["Cloudflare CRM Spike CI"],
                    },
                    "cloudflare_product_plane": {
                        "path_patterns": ["apps/cloudflare-crm/**"],
                        "required_workflows": ["Cloudflare CRM Spike CI"],
                    },
                },
            )
            report = build_report(
                root,
                "origin/main",
                paths=["apps/cloudflare-crm/web/src/app.tsx"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertFalse(report["broadened"])
            self.assertEqual(
                [scope["id"] for scope in report["selected_scopes"]],
                ["cloudflare_product_plane", "frontend"],
            )

    def test_operations_scope_is_owned_and_enforced(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workflow(root, "governance.yml", "Governance CI", ["ops/**"])
            workflow(root, "always.yml", "Always CI", None)
            policy(
                root,
                overrides={
                    "operations": {
                        "path_patterns": ["ops/**"],
                        "required_workflows": ["Governance CI"],
                    }
                },
            )
            report = build_report(
                root,
                "origin/main",
                paths=["ops/restore/runbook.yaml"],
                metadata=metadata(root),
                head_sha="abc",
            )
            self.assertFalse(report["broadened"])
            self.assertEqual(
                report["selected_scopes"][0]["owner"],
                "operations-owner",
            )

    def test_live_policy_representatives_are_covered_by_real_workflows(self) -> None:
        representatives = {
            "contracts": (
                "contracts/example.json",
                "schemas/module.schema.json",
                "modules/crm-sales/module.yaml",
                "modules/crm-support/src/lib.rs",
            ),
            "protobuf_api_compatibility": (
                "proto/crm/example/v1/example.proto",
                "buf.yaml",
                "buf.gen.web.yaml",
                "crates/crm-proto-contracts/src/lib.rs",
                "packages/client/src/contract_hashes.ts",
                "scripts/contract_bindings.py",
            ),
            "d1_migrations": ("apps/cloudflare-crm/migrations/0004.sql",),
            "d1_runtime_acceptance": (
                "apps/cloudflare-crm/rust-party/src/lib.rs",
                "modules/crm-knowledge/src/lib.rs",
                "modules/crm-projects/src/lib.rs",
                "modules/crm-sales/src/forecast_governance.rs",
                "modules/crm-contracts/src/lib.rs",
                "modules/crm-documents/src/lib.rs",
                "apps/cloudflare-crm/rust-party/test/native.mts",
                "apps/cloudflare-crm/e2e/live.mjs",
            ),
            "cloudflare_product_plane": (
                "package.json",
                "apps/cloudflare-crm/web/src/app.tsx",
                "packages/ui/src/Forms.tsx",
                "modules/crm-projects/src/lib.rs",
                "modules/crm-contracts/src/lib.rs",
                "modules/crm-documents/src/lib.rs",
            ),
            "frontend": (
                "apps/cloudflare-crm/web/src/app.tsx",
                "packages/client/src/contract_hashes.ts",
            ),
            "operations": (
                ".github/workflows/cloudflare-crm-spike.yml",
                "repository-packet.json",
                "scripts/check_native_module_composition.py",
                "scripts/check_action_pinning.py",
                "tests/test_action_pinning.py",
                "scripts/local_lifecycle.py",
                "scripts/affected_scope.py",
                "tests/test_affected_scope.py",
            ),
        }
        empty_metadata = {"packages": [], "workspace_members": []}
        for scope_id, paths in representatives.items():
            for path in paths:
                with self.subTest(scope=scope_id, path=path):
                    report = build_report(
                        Path(__file__).resolve().parents[1],
                        "origin/main",
                        paths=[path],
                        metadata=empty_metadata,
                        head_sha="representative",
                    )
                    selected = {
                        scope["id"]: scope for scope in report["selected_scopes"]
                    }
                    self.assertIn(scope_id, selected)
                    selected_workflows = {
                        workflow["name"] for workflow in report["selected_workflows"]
                    }
                    self.assertTrue(
                        set(selected[scope_id]["required_workflows"]).issubset(
                            selected_workflows
                        )
                    )

    def test_native_composition_guard_has_exact_operations_scope(self) -> None:
        root = Path(__file__).resolve().parents[1]
        empty_metadata = {"packages": [], "workspace_members": []}
        report = build_report(
            root,
            "origin/main",
            paths=["scripts/check_native_module_composition.py"],
            metadata=empty_metadata,
            head_sha="native-composition-guard",
        )
        self.assertEqual(
            [scope["id"] for scope in report["selected_scopes"]],
            ["operations"],
        )
        self.assertIn(
            "Cloudflare CRM Spike CI",
            [workflow["name"] for workflow in report["selected_workflows"]],
        )
        with self.assertRaisesRegex(
            RuntimeError,
            "unknown affected scope cannot prove a safe non-Rust workflow closure",
        ):
            build_report(
                root,
                "origin/main",
                paths=["scripts/check_unclassified_native_guard.py"],
                metadata=empty_metadata,
                head_sha="unclassified-native-guard",
            )

    def test_glob_matching_handles_nested_paths(self) -> None:
        self.assertTrue(
            path_matches(
                "crates/crm-customer-enrichment-query-adapter/src/lib.rs",
                "crates/crm-customer-enrichment-*/**",
            )
        )


if __name__ == "__main__":
    unittest.main()
