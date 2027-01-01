"""Provision one new managed bundle-memory OKFy bundle from the Host sample.

Initial operator provisioning only; all subsequent runtime memory writes use
OKFy stdio MCP. Never modifies an existing bundle directory or global Git config.
"""
import argparse
import json
import os
from pathlib import Path
from shutil import copytree
import sys
import tempfile

import okfy
import okfy_mcp
from okfy import frontmatter
from okfy.archetype import load_archetype
from okfy.bundle import Bundle
from okfy.gitenv import run_git
from okfy.init import init_bundle
from okfy.package import package
from okfy.validate import direct_policy, validate_conformance, validate_integrity


def main() -> int:
    parser = argparse.ArgumentParser(description="Provision a new bundle-memory OKFy bundle.")
    parser.add_argument("bundle_dir", type=Path, help="Target path for the new bundle (must not exist)")
    parser.add_argument("sample_dir", type=Path, help="Path to extensions/bundle-memory/pilots")
    parser.add_argument("expected_okfy_pin", help="Expected okfySourcePin from sample profile")
    parser.add_argument(
        "--require-pythonpath",
        action="store_true",
        help="Verify okfy and okfy_mcp loaded from PYTHONPATH (exact archive pin)",
    )
    parser.add_argument("--repo-local-name", default=None, help="Repo-local git user.name to set")
    parser.add_argument("--repo-local-email", default=None, help="Repo-local git user.email to set")
    args = parser.parse_args()

    if bool(args.repo_local_name) != bool(args.repo_local_email):
        print("Error: --repo-local-name and --repo-local-email must be provided together.", file=sys.stderr)
        return 1

    root = args.bundle_dir
    if root.exists() or root.is_symlink():
        print(f"Error: refusing to modify existing path: {root}", file=sys.stderr)
        return 1

    if args.require_pythonpath:
        py_paths = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p]
        if len(py_paths) != 2:
            print("Error: --require-pythonpath expects core/src and adapters/mcp/src in PYTHONPATH.", file=sys.stderr)
            return 1
        for module, src in zip((okfy, okfy_mcp), py_paths, strict=True):
            mod_file = getattr(module, "__file__", None)
            if not mod_file or not Path(mod_file).resolve().is_relative_to(Path(src).resolve()):
                print(
                    f"Error: {module.__name__} loaded from {mod_file!r}, expected under {src!r}",
                    file=sys.stderr,
                )
                return 1

    profile_path = args.sample_dir / "okfy-memory-profile.sample.json"
    profile = json.loads(profile_path.read_text(encoding="utf-8"))
    if profile.get("okfySourcePin") != args.expected_okfy_pin:
        print(
            f"Error: sample okfySourcePin {profile.get('okfySourcePin')!r} != {args.expected_okfy_pin!r}",
            file=sys.stderr,
        )
        return 1

    with tempfile.TemporaryDirectory(prefix="okfy-empty-corpus-") as empty_dir:
        init_bundle(root, Path(empty_dir))

    if args.repo_local_name and args.repo_local_email:
        run_git(root, "config", "--local", "user.name", args.repo_local_name, check=True)
        run_git(root, "config", "--local", "user.email", args.repo_local_email, check=True)

    purpose = root / "meta/purpose.md"
    meta, body = frontmatter.parse(purpose.read_text(encoding="utf-8"))
    meta["write_policy"] = "proposals"
    meta["direct"] = profile["direct"]
    meta["test_queries"] = ["Which rules govern this agent?"]
    policy_errors = direct_policy(meta)[1]
    if policy_errors:
        print(f"Error: direct_policy rejected sample profile: {policy_errors}", file=sys.stderr)
        return 1
    purpose.write_text(frontmatter.serialize(meta, body), encoding="utf-8", newline="\n")

    (root / "meta/extraction-plan.md").write_text(
        frontmatter.serialize(
            {
                "type": "Meta",
                "title": "Bundle memory pilot plan",
                "description": "No extraction from live sources.",
                "archetype": "decision-support",
                "archetype_version": 1,
                "types": ["Memory"],
            },
            "Operator seed only.\n",
        ),
        encoding="utf-8", newline="\n",
    )

    copytree(args.sample_dir / "dna", root / "dna")
    run_git(root, "add", "-A", check=True)
    run_git(root, "commit", "-qm", "Operator seed", check=True)

    package(Bundle(root), load_archetype("decision-support"))
    if not (root / "protocols/memory.md").is_file():
        print("Error: OKFy package did not generate protocols/memory.md", file=sys.stderr)
        return 1
    run_git(root, "add", "-A", check=True)
    run_git(root, "commit", "-qm", "Package generated bundle docs", check=True)

    for check_name, check_fn in (
        ("validate_conformance", validate_conformance),
        ("validate_integrity", validate_integrity),
    ):
        report = check_fn(Bundle(root))
        if not report.ok:
            print(f"Error: {check_name} failed: {report.errors}", file=sys.stderr)
            return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
