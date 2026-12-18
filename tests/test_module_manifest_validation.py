from __future__ import annotations

from pathlib import Path
import unittest

from scripts.validate_module_manifests import (
    ManifestError,
    canonical_digest,
    strict_yaml_load,
    validate_manifest_semantics,
    validate_manifest_set,
)


class StrictYamlTests(unittest.TestCase):
    def test_rejects_duplicate_keys(self) -> None:
        with self.assertRaises(ManifestError):
            strict_yaml_load("module_id: crm.sales\nmodule_id: crm.other\n")

    def test_rejects_anchor_and_alias(self) -> None:
        with self.assertRaises(ManifestError):
            strict_yaml_load("first: &shared value\nsecond: *shared\n")

    def test_rejects_custom_tag(self) -> None:
        with self.assertRaises(ManifestError):
            strict_yaml_load("value: !custom data\n")

    def test_rejects_merge_key(self) -> None:
        with self.assertRaises(ManifestError):
            strict_yaml_load("base: {a: 1}\nvalue: {<<: {a: 1}}\n")

    def test_rejects_float(self) -> None:
        with self.assertRaisesRegex(ManifestError, "floating-point"):
            strict_yaml_load("value: 1.25\n")

    def test_rejects_implicit_date(self) -> None:
        with self.assertRaisesRegex(ManifestError, "date/time"):
            strict_yaml_load("value: 2026-07-10\n")

    def test_digest_is_independent_of_mapping_order(self) -> None:
        left = strict_yaml_load("a: 1\nb: text\n")
        right = strict_yaml_load("b: text\na: 1\n")
        self.assertEqual(canonical_digest(left), canonical_digest(right))


class DependencyGraphTests(unittest.TestCase):
    @staticmethod
    def manifest(module_id: str, dependencies: list[str]) -> dict:
        return {
            "module_id": module_id,
            "version": "1.0.0",
            "dependencies": {
                "required": [
                    {"module_id": dependency, "version_range": ">=1.0.0, <2.0.0"}
                    for dependency in dependencies
                ],
                "optional": [],
                "conflicts": [],
            },
            "provides": {
                "capabilities": [],
                "events": [],
                "objects": [],
            },
            "storage": {"record_types": [], "private_state_namespaces": []},
            "lifecycle": {"retained_record_types": []},
        }

    def test_detects_required_dependency_cycle(self) -> None:
        entries = [
            (Path("a/module.yaml"), self.manifest("crm.a", ["crm.b"])),
            (Path("b/module.yaml"), self.manifest("crm.b", ["crm.a"])),
        ]
        errors = validate_manifest_set(entries)
        self.assertTrue(any("dependency cycle" in error for error in errors))

    def test_missing_required_module_rejected_in_complete_set(self) -> None:
        entries = [(Path("a/module.yaml"), self.manifest("crm.a", ["crm.b"]))]
        self.assertEqual(validate_manifest_set(entries), [
            "a/module.yaml: required module missing: crm.b"
        ])
        self.assertEqual(validate_manifest_set(entries, complete=False), [])
        entries.append((Path("b/module.yaml"), self.manifest("crm.b", [])))
        self.assertEqual(validate_manifest_set(entries), [])

    def test_absent_optional_module_is_allowed(self) -> None:
        manifest = self.manifest("crm.a", [])
        manifest["dependencies"]["optional"] = [
            {"module_id": "crm.b", "version_range": ">=1.0.0, <2.0.0"}
        ]
        self.assertEqual(validate_manifest_set([(Path("a/module.yaml"), manifest)]), [])

    def test_one_sided_conflict_rejected_in_complete_and_partial_sets(self) -> None:
        first = self.manifest("crm.a", [])
        second = self.manifest("crm.b", [])
        second["dependencies"]["conflicts"] = ["crm.a"]
        entries = [(Path("a/module.yaml"), first), (Path("b/module.yaml"), second)]
        expected = ["b/module.yaml: module 'crm.b' conflicts with selected module 'crm.a'"]
        self.assertEqual(validate_manifest_set(entries), expected)
        self.assertEqual(validate_manifest_set(list(reversed(entries))), expected)
        self.assertEqual(validate_manifest_set(entries, complete=False), expected)
        self.assertEqual(validate_manifest_set(entries[1:]), [])

    def test_dependency_cannot_be_its_own_conflict(self) -> None:
        for kind in ("required", "optional"):
            with self.subTest(kind=kind):
                manifest = self.manifest("crm.a", [])
                manifest["dependencies"][kind] = [
                    {"module_id": "crm.b", "version_range": ">=1.0.0, <2.0.0"}
                ]
                manifest["dependencies"]["conflicts"] = ["crm.b"]
                self.assertEqual(validate_manifest_semantics(manifest, "a/module.yaml"), [
                    "a/module.yaml: dependencies cannot also be declared as conflicts: ['crm.b']"
                ])

    def test_selected_version_is_checked_at_both_boundaries(self) -> None:
        first = self.manifest("crm.a", ["crm.b"])
        second = self.manifest("crm.b", [])
        entries = [(Path("a/module.yaml"), first), (Path("b/module.yaml"), second)]
        for version, valid in (("0.9.9", False), ("1.0.0", True), ("1.10.0", True),
                               ("1.99.99", True), ("2.0.0", False), ("1.0.0-rc.1", False)):
            with self.subTest(version=version):
                second["version"] = version
                self.assertEqual(not validate_manifest_set(entries), valid)
                self.assertEqual(not validate_manifest_set(entries, complete=False), valid)
        second["version"] = "1.0.0"
        first["dependencies"]["required"][0]["version_range"] = "=1.0.0, <=1.0.0, >0.9.9"
        self.assertEqual(validate_manifest_set(entries), [])

    def test_present_optional_module_must_be_compatible(self) -> None:
        first = self.manifest("crm.a", [])
        second = self.manifest("crm.b", [])
        first["dependencies"]["optional"] = [
            {"module_id": "crm.b", "version_range": ">=2.0.0"}
        ]
        self.assertEqual(validate_manifest_set([(Path("a/module.yaml"), first)]), [])
        entries = [(Path("a/module.yaml"), first), (Path("b/module.yaml"), second)]
        self.assertEqual(validate_manifest_set(entries), [
            "a/module.yaml: optional module crm.b@1.0.0 does not satisfy >=2.0.0"
        ])

    def test_invalid_or_unsupported_range_fails_even_without_selected_target(self) -> None:
        first = self.manifest("crm.a", [])
        for requirement in ("^1.0.0", "*", ">=1.0.0 || <2.0.0", ">=01.0.0",
                            ">=1.0.0,", ">=1.0", ">=1.0.0-rc.1"):
            with self.subTest(requirement=requirement):
                first["dependencies"]["optional"] = [
                    {"module_id": "crm.b", "version_range": requirement}
                ]
                errors = validate_manifest_set([(Path("a/module.yaml"), first)], complete=False)
                self.assertEqual(len(errors), 1)
                self.assertIn("unsupported dependency version range", errors[0])

    def test_detects_duplicate_object_owner(self) -> None:
        first = self.manifest("crm.a", [])
        second = self.manifest("crm.b", [])
        first["provides"]["objects"] = ["shared.record"]
        second["provides"]["objects"] = ["shared.record"]
        errors = validate_manifest_set(
            [(Path("a/module.yaml"), first), (Path("b/module.yaml"), second)]
        )
        self.assertTrue(any("already owned" in error for error in errors))


if __name__ == "__main__":
    unittest.main()
