#!/usr/bin/env python3
"""Reject mutable external GitHub Action references in repository workflows."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import sys

from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.error import YAMLError

WORKFLOW_SUFFIXES = {".yml", ".yaml"}
FULL_SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")


@dataclass(frozen=True)
class ActionPinningFailure:
    path: Path
    line_number: int
    message: str


def check_workflow(path: Path) -> tuple[ActionPinningFailure, ...]:
    failures: list[ActionPinningFailure] = []
    try:
        workflow = YAML(typ="rt").load(path.read_text(encoding="utf-8"))
    except YAMLError:
        return (ActionPinningFailure(path, 1, "invalid workflow YAML"),)
    if not isinstance(workflow, CommentedMap) or not isinstance(workflow.get("jobs"), CommentedMap):
        return (ActionPinningFailure(path, 1, "workflow must contain a jobs mapping"),)

    def check_reference(mapping: CommentedMap) -> None:
        if "uses" not in mapping:
            return
        try:
            line, _ = mapping.lc.value("uses")
        except (KeyError, TypeError):
            failures.append(ActionPinningFailure(path, 1, "Action uses must be explicitly declared"))
            return
        def fail(message: str) -> None:
            failures.append(ActionPinningFailure(path, line + 1, message))
        reference = mapping["uses"]
        if not isinstance(reference, str) or not reference or any(c.isspace() for c in reference):
            fail("Action reference must be a nonempty single token")
            return
        if reference.startswith("./") or reference.startswith("docker://"):
            return
        if "@" not in reference:
            fail("external Action reference is missing @ref")
            return
        action, ref = reference.rsplit("@", 1)
        if "/" not in action:
            fail("external Action must use owner/repository syntax")
            return
        if FULL_SHA_PATTERN.fullmatch(ref) is None:
            fail("external Action must be pinned to a full lowercase commit SHA")
        comment = mapping.ca.items.get("uses", [None, None, None, None])[2]
        if (comment is None or comment.start_mark.line != line
                or not comment.value.splitlines()[0].removeprefix("#").strip()):
            fail("pinned Action must retain a human-readable version comment")

    for job in workflow["jobs"].values():
        if not isinstance(job, CommentedMap):
            failures.append(ActionPinningFailure(path, 1, "workflow job must be a mapping"))
            continue
        check_reference(job)
        steps = job.get("steps", [])
        if not isinstance(steps, (CommentedSeq, list)):
            failures.append(ActionPinningFailure(path, 1, "workflow steps must be a sequence"))
            continue
        for step in steps:
            if not isinstance(step, CommentedMap):
                failures.append(ActionPinningFailure(path, 1, "workflow step must be a mapping"))
                continue
            check_reference(step)
    return tuple(failures)


def discover_workflows(root: Path) -> list[Path]:
    workflow_dir = root / ".github" / "workflows"
    return sorted(
        path
        for path in workflow_dir.iterdir()
        if path.is_file() and path.suffix in WORKFLOW_SUFFIXES
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args()

    failures = [
        failure
        for path in discover_workflows(args.root)
        for failure in check_workflow(path)
    ]
    if failures:
        for failure in failures:
            relative = failure.path.relative_to(args.root)
            print(f"{relative}:{failure.line_number}: {failure.message}", file=sys.stderr)
        return 1

    print("External GitHub Actions are immutably pinned.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
