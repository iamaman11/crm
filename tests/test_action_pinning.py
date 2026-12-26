from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.check_action_pinning import check_workflow


class ActionPinningTests(unittest.TestCase):
    def write_workflow(self, content: str) -> Path:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name) / "workflow.yml"
        path.write_text(content, encoding="utf-8")
        return path

    def test_accepts_full_sha_with_version_comment(self) -> None:
        path = self.write_workflow(
            """name: Example
jobs:
  check:
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
      - uses: ./local-action
      - uses: docker://alpine:3.22
"""
        )

        self.assertEqual(check_workflow(path), ())

    def test_rejects_tag_and_missing_comment(self) -> None:
        path = self.write_workflow(
            """name: Example
jobs:
  check:
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1
"""
        )

        failures = check_workflow(path)
        self.assertEqual(len(failures), 3)
        self.assertEqual(
            [failure.message for failure in failures],
            [
                "external Action must be pinned to a full lowercase commit SHA",
                "pinned Action must retain a human-readable version comment",
                "pinned Action must retain a human-readable version comment",
            ],
        )

    def test_rejects_malformed_external_reference(self) -> None:
        path = self.write_workflow(
            """name: Example
jobs:
  check:
    steps:
      - uses: checkout
"""
        )

        failures = check_workflow(path)
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0].message, "external Action reference is missing @ref")

    def test_yaml_references_cannot_bypass_pinning(self) -> None:
        sha = "3d3c42e5aac5ba805825da76410c181273ba90b1"
        for label, step, accepted in (
            ("quoted key", '- "uses": actions/checkout@v7', False),
            ("flow mapping", "- {uses: actions/checkout@v7}", False),
            ("quoted pinned", f'- uses: "actions/checkout@{sha}" # v7', True),
            ("quoted key pinned", f'- "uses": actions/checkout@{sha} # v7', True),
            ("block tag", "- uses: >-\n    actions/checkout@v7", False),
            ("duplicate key", "- uses: ./local\n  uses: actions/checkout@v7", False),
            ("comment next line", f"- uses: actions/checkout@{sha}\n  # v7", False),
            ("shell text", "- run: |\n    uses: actions/checkout@v7", True),
        ):
            with self.subTest(label=label):
                path = self.write_workflow(
                    "name: Example\njobs:\n  check:\n    steps:\n"
                    + "".join("      " + line + "\n" for line in step.splitlines())
                )
                self.assertEqual(not check_workflow(path), accepted)

    def test_reusable_workflows_and_inherited_reference(self) -> None:
        sha = "3d3c42e5aac5ba805825da76410c181273ba90b1"
        for content, accepted in (
            ("jobs:\n  test:\n    uses: org/repo/.github/workflows/test.yml@main\n", False),
            (f"jobs:\n  test:\n    uses: org/repo/.github/workflows/test.yml@{sha} # v1\n", True),
            ("jobs:\n  test:\n    steps:\n      - &base {uses: ./local}\n      - <<: *base\n", False),
        ):
            with self.subTest(content=content):
                self.assertEqual(not check_workflow(self.write_workflow(content)), accepted)


if __name__ == "__main__":
    unittest.main()
