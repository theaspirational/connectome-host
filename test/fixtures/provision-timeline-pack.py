"""A synthetic memory pack on the pinned OKFy, for the timeline page tests. Operator provisioning only.

argv: <bundle root> <sample dir> <types JSON list>. The OKFy modules must come from PYTHONPATH (a git archive
of the pin the test names).
"""
import json
import os
from pathlib import Path
from shutil import copytree
import sys

import okfy
import okfy_mcp
from okfy import frontmatter
from okfy.archetype import load_archetype
from okfy.bundle import Bundle
from okfy.gitenv import run_git
from okfy.init import init_bundle
from okfy.package import package
from okfy.validate import direct_policy, validate_conformance, validate_integrity

root, sample = map(Path, sys.argv[1:3])
types = json.loads(sys.argv[3])
for module, src in zip((okfy, okfy_mcp), os.environ["PYTHONPATH"].split(os.pathsep), strict=True):
    assert Path(module.__file__).is_relative_to(src)
corpus = root.parent / "empty"
corpus.mkdir()
init_bundle(root, corpus)
purpose = root / "meta/purpose.md"
meta, body = frontmatter.parse(purpose.read_text())
meta["direct"] = {"prefixes": ["core/", "notes/"]}
meta["test_queries"] = ["Which rules govern this synthetic agent?"]
(root / "meta/extraction-plan.md").write_text(frontmatter.serialize({
    "type": "Meta", "title": "Fixture plan", "description": "No extraction from live sources.",
    "archetype": "decision-support", "archetype_version": 1, "types": types,
}, "Synthetic operator seed only."))
assert not direct_policy(meta)[1]
purpose.write_text(frontmatter.serialize(meta, body))
copytree(sample / "dna", root / "dna")
(root / "core").mkdir(exist_ok=True)
(root / "core/standing.md").write_text(
    "---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n")
run_git(root, "add", "-A", check=True)
run_git(root, "commit", "-qm", "Operator seed", check=True)
package(Bundle(root), load_archetype("decision-support"))
assert (root / "protocols/memory.md").is_file()
run_git(root, "add", "-A", check=True)
run_git(root, "commit", "-qm", "Package generated bundle docs", check=True)
for check in (validate_conformance, validate_integrity):
    report = check(Bundle(root))
    assert report.ok, report.errors
