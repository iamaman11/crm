from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.check_ci_event_policy import check_workflow


class CiEventPolicyTests(unittest.TestCase):
    def write_workflow(self, content: str) -> Path:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name) / "workflow.yml"
        path.write_text(content, encoding="utf-8")
        return path

    def test_accepts_main_only_push_and_pr_only_cancellation(self) -> None:
        path = self.write_workflow(
            """name: Example

on:
  push:
    branches:
      - main
  pull_request:
    branches:
      - main

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  test:
    runs-on: ubuntu-latest
"""
        )

        self.assertEqual(check_workflow(path).errors, ())

    def test_rejects_unrestricted_push_and_missing_concurrency(self) -> None:
        path = self.write_workflow(
            """name: Example

on:
  push:
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
"""
        )

        self.assertEqual(
            check_workflow(path).errors,
            (
                "pull_request must be restricted to branch main",
                "push must be restricted to branch main",
                "missing top-level concurrency block",
            ),
        )

    def test_only_crm_release_workflow_may_push_dev(self) -> None:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name) / ".github" / "workflows"
        directory.mkdir(parents=True)
        path = directory / "cloudflare-crm-spike.yml"
        path.write_text(
            """name: Cloudflare CRM Spike CI
on:
  push:
    branches:
      - dev
      - 'feat/parallel/**'
      - 'integration/parallel/**'
      - 'feedback/parallel/**'
    paths-ignore:
      - '*.md'
      - '**/*.md'
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ startsWith(github.ref, 'refs/heads/feedback/parallel/') }}
jobs:
  preflight:
    if: github.event.deleted == false
    runs-on: ubuntu-latest
    steps:
      - name: Run explicitly selected original UI test
        if: startsWith(github.ref, 'refs/heads/feedback/parallel/ui/')
  rust-owner-feedback:
    needs: preflight
    if: github.event.deleted == false && startsWith(github.ref, 'refs/heads/feedback/parallel/rust/')
    runs-on: ubuntu-latest
  build-crm:
    needs: preflight
    if: github.event.deleted == false && !startsWith(github.ref, 'refs/heads/feedback/parallel/')
    runs-on: ubuntu-latest
    steps:
      - name: Run full web tests and compile React once
      - name: Build the test Worker and run Rust owner tests
      - name: Verify locked ROOT Rust dependencies, licenses and sources
      - name: Verify locked native MTProto proof dependencies
      - name: Seal exact build inputs for test jobs (not a release)
      - name: Share verified build inputs with native and acceptance jobs
  build-production:
    needs: preflight
    if: github.event.deleted == false && !startsWith(github.ref, 'refs/heads/feedback/parallel/')
    runs-on: ubuntu-latest
    steps:
      - name: Check Worker with WASM Clippy
      - name: Build the release Worker exactly once
      - name: Seal exact production Worker inputs
      - name: Share verified production Worker inputs
  domain-feedback:
    needs: preflight
    if: github.event.deleted == false && startsWith(github.ref, 'refs/heads/feedback/parallel/domain/')
    steps:
      - run: |
          worker-build --dev --locked --features native-ci --timings
          case "$CRM_FEEDBACK_GROUP" in
            scale) node --test rust-party/test/native-scale.mts ;;
            automation) node --test rust-party/test/native-automation.mts ;;
          esac
      - name: Preserve partial domain evidence (never Gate A input)
        with:
          name: crm-domain-feedback-${{ github.sha }}-attempt-${{ github.run_attempt }}
  native-tests:
    needs: build-crm
    runs-on: ubuntu-latest
    strategy:
      matrix:
        group: [core, scale, automation]
    steps:
      - run: |
          case "$CRM_NATIVE_GROUP" in
            core) node --test rust-party/test/native.mts ;;
            scale) node --test rust-party/test/native-scale.mts ;;
            automation) node --test rust-party/test/native-automation.mts ;;
            *) exit 1 ;;
          esac
  cloudflare-crm-spike:
    needs: [build-crm, build-production, native-tests]
    runs-on: ubuntu-latest
  deploy-crm-dev:
    needs: cloudflare-crm-spike
    if: github.event_name == 'push' && github.ref == 'refs/heads/dev'
    runs-on: ubuntu-latest
""",
            encoding="utf-8",
        )
        self.assertEqual(check_workflow(path).errors, ())
        path.write_text(
            path.read_text(encoding="utf-8").replace(
                "  push:\n    branches:\n      - dev", "  push:\n    branches:\n      - main"
            ),
            encoding="utf-8",
        )
        self.assertEqual(
            check_workflow(path).errors,
            ("CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**",),
        )

    def test_other_workflows_cannot_push_dev(self) -> None:
        path = self.write_workflow(
            """name: Other Project
on:
  push:
    branches:
      - dev
  pull_request:
    branches:
      - main
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  test:
    runs-on: ubuntu-latest
"""
        )
        self.assertEqual(
            check_workflow(path).errors,
            ("push must be restricted to branch main",),
        )

    def test_repository_workflows_never_select_markdown_inputs(self) -> None:
        workflows = Path(__file__).resolve().parents[1] / ".github" / "workflows"
        for path in sorted(workflows.glob("*.yml")):
            with self.subTest(workflow=path.name):
                self.assertNotIn(
                    "CI must not select Markdown documentation inputs",
                    check_workflow(path).errors,
                )

    def test_crm_feature_gate_checks_merge_base_without_syncing_dev(self) -> None:
        source = Path(__file__).resolve().parents[1] / ".github/workflows/cloudflare-crm-spike.yml"
        workflow = source.read_text(encoding="utf-8")
        self.assertIn('if [[ "$GITHUB_REF" == refs/heads/integration/parallel/* ]]; then', workflow)
        self.assertIn('elif [[ "$GITHUB_REF" == refs/heads/feat/parallel/* || "$GITHUB_REF" == refs/heads/feedback/parallel/* ]]; then', workflow)
        self.assertIn('FEATURE_BASE="$(git merge-base origin/dev HEAD)"', workflow)
        self.assertIn('packet-check --base origin/dev --before "$FEATURE_BASE"', workflow)
        self.assertIn('git merge-base --is-ancestor origin/dev HEAD', workflow)

    def test_crm_actual_workflow_and_regressions(self) -> None:
        source = Path(__file__).resolve().parents[1] / ".github/workflows/cloudflare-crm-spike.yml"
        original = source.read_text(encoding="utf-8")
        self.assertEqual(check_workflow(source).errors, ())
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name) / ".github/workflows/cloudflare-crm-spike.yml"
        path.parent.mkdir(parents=True)
        cases = (
            (original.replace("      - 'feedback/parallel/**'\n", "", 1), "CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**"),
            (original.replace("    if: github.event.deleted == false && !startsWith(github.ref, 'refs/heads/feedback/parallel/')", "    if: github.event.deleted == false", 1), "CRM full build must exclude feedback/parallel refs"),
            (original.replace("    if: github.event.deleted == false\n", "    if: false\n", 1), "CRM preflight must run for every checked ref"),
            (original.replace("  build-crm:\n    name: build-crm (test)\n    needs: preflight\n", "  build-crm:\n    name: build-crm (test)\n", 1), "CRM full build must require preflight"),
            (original.replace("    if: github.event.deleted == false && startsWith(github.ref, 'refs/heads/feedback/parallel/rust/')", "    if: true", 1), "CRM Rust owner feedback must be isolated and require preflight"),
            (original.replace("  build-production:\n", "  build-production-omitted:\n", 1), "CRM full build must exclude feedback/parallel refs"),
            (original.replace("  build-production:\n    name: build-crm (release)\n    needs: preflight\n", "  build-production:\n    name: build-crm (release)\n", 1), "CRM full build must require preflight"),
            (original.replace("      - name: Build the release Worker exactly once\n", "      - name: Build the release Worker exactly once\n        if: false\n", 1), "CRM build lanes must retain mandatory checks and artifacts"),
            (original.replace("      - name: Check Worker with WASM Clippy\n", "      - name: Omitted Clippy\n", 1), "CRM build lanes must retain mandatory checks and artifacts"),
            (original.replace("    needs: build-crm\n", "    needs: [build-crm, build-production]\n", 1), "CRM native tests must require only the verified test build"),
            (original.replace("      - name: Seal exact production Worker inputs\n", "      - name: Seal exact production Worker inputs\n        continue-on-error: true\n", 1), "CRM build lanes must retain mandatory checks and artifacts"),
            (original.replace("    if: github.event.deleted == false && startsWith(github.ref, 'refs/heads/feedback/parallel/domain/')", "    if: true", 1), "CRM domain feedback must be isolated and require preflight"),
            (original.replace("          worker-build --dev --locked --features native-ci --timings\n", "          true\n", 1), "CRM domain feedback must run original scoped tests and preserve partial evidence"),
            (original.replace("        if: startsWith(github.ref, 'refs/heads/feedback/parallel/ui/')", "        if: true", 1), "CRM UI feedback must be isolated in preflight"),
            (original.replace("  domain-feedback:\n    needs: preflight\n", "  domain-feedback:\n    continue-on-error: true\n    needs: preflight\n", 1), "CRM domain feedback must fail closed"),
            (original.replace("        group: [core, scale, automation]", "        group: [core]", 1), "CRM native matrix must execute all explicit test groups"),
            (original.replace("core) node --test rust-party/test/native.mts ;;", "core) true ;;", 1), "CRM native matrix must execute all explicit test groups"),
            (original.replace("scale) node --test rust-party/test/native-scale.mts ;;", "scale) true ;;"), "CRM native matrix must execute all explicit test groups"),
            (original.replace("automation) node --test rust-party/test/native-automation.mts ;;", "automation) true ;;"), "CRM native matrix must execute all explicit test groups"),
            (original.replace("    needs: [build-crm, build-production, native-tests]", "    needs: [build-crm, native-tests]", 1), "CRM Gate A must require both builds and native matrix"),
            (original.replace("    needs: [build-crm, build-production, native-tests]", "    needs: [build-crm, build-production]", 1), "CRM Gate A must require both builds and native matrix"),
            (original.replace("    needs: cloudflare-crm-spike", "    needs: preflight", 1), "CRM deploy must require full Gate A"),
            (original.replace("'**/*.md'", "'apps/**'"), "CRM may ignore only **/*.md documentation"),
            (original.replace("      - '*.md'", "      - 'docs/PROJECT_STATUS.md'\n      - '*.md'"),
             "CRM may ignore only **/*.md documentation"),
            (original.replace("    paths-ignore:", "    paths:"), "CRM may ignore only **/*.md documentation"),
            (original.replace("cancel-in-progress: ${{ startsWith(github.ref, 'refs/heads/feedback/parallel/') }}", "cancel-in-progress: true"), "CRM must not cancel an active release"),
            (original.replace("python scripts/crm-module-coverage.py",
                              "python scripts/generate_repository_navigation.py --check\n          python scripts/crm-module-coverage.py"),
             "CRM CI must not validate Markdown documentation"),
            (original.replace("concurrency:\n", "  pull_request:\n    branches:\n      - dev\nconcurrency:\n", 1), "CRM uses one dev pipeline, not duplicate pull_request builds"),
            (original.replace("concurrency:\n", "  workflow_dispatch:\nconcurrency:\n", 1), "CRM candidate preflight uses integration push, not workflow_dispatch"),
            (original.replace("      - 'feat/parallel/**'\n", "", 1), "CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**"),
            (original.replace("      - 'integration/parallel/**'\n", "", 1), "CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**"),
            (original.replace("      - 'integration/parallel/**'", "      - 'untrusted/**'"), "CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**"),
            (original.replace("if: github.event_name == 'push' && github.ref == 'refs/heads/dev'", "if: always()", 1), "CRM deploy job must run only on push to dev"),
            (original.replace("      - dev\n", "      - dev\n      - experimental\n", 1), "CRM push must be restricted to dev, feat/parallel/**, integration/parallel/** and feedback/parallel/**"),
        )
        for contents, expected_error in cases:
            with self.subTest(expected_error=expected_error):
                self.assertNotEqual(contents, original, "negative fixture must change the workflow")
                path.write_text(contents, encoding="utf-8")
                self.assertIn(expected_error, check_workflow(path).errors)

    def test_rejects_legacy_pr_into_dev_even_for_pr_only_workflows(self) -> None:
        path = self.write_workflow("""name: Legacy
on:
  pull_request:
    branches:
      - dev
jobs:
  test:
    runs-on: ubuntu-latest
""")
        self.assertEqual(
            check_workflow(path).errors,
            ("pull_request must be restricted to branch main",),
        )

    def test_rejects_unrestricted_pr_only_workflow(self) -> None:
        path = self.write_workflow("""name: Legacy
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
""")
        self.assertEqual(
            check_workflow(path).errors,
            ("pull_request must be restricted to branch main",),
        )

    def test_accepts_main_pr_with_additional_path_filters(self) -> None:
        path = self.write_workflow("""name: Legacy
on:
  pull_request:
    branches:
      - main
    types: [opened, synchronize]
    paths:
      - "modules/**"
      - "proto/**"
jobs:
  test:
    runs-on: ubuntu-latest
""")
        self.assertEqual(check_workflow(path).errors, ())

    def test_ignores_non_pr_workflows(self) -> None:
        path = self.write_workflow(
            """name: Scheduled

on:
  schedule:
    - cron: '0 0 * * *'
  workflow_dispatch:

jobs:
  test:
    runs-on: ubuntu-latest
"""
        )

        self.assertEqual(check_workflow(path).errors, ())


if __name__ == "__main__":
    unittest.main()
