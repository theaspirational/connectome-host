"""A fictional memory bundle for the pair test of commit labels: one note in the direct lane, committed.
usage: <okfy python> -B provision-label-bundle.py <bundle dir> <note id> <note file text>
PYTHONPATH names the OKFy sources under test; the script refuses any other copy."""
import os
import sys
from pathlib import Path

import okfy
from okfy import frontmatter
from okfy.gitenv import run_git
from okfy.init import init_bundle

root, note, text = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
assert Path(okfy.__file__).is_relative_to(os.environ["PYTHONPATH"].split(os.pathsep)[0]), okfy.__file__
corpus = root.parent / "empty"
corpus.mkdir()
init_bundle(root, corpus)
purpose = root / "meta/purpose.md"
meta, body = frontmatter.parse(purpose.read_text())
meta["direct"] = {"prefixes": ["core/", "notes/"]}
purpose.write_text(frontmatter.serialize(meta, body))
path = root / f"{note}.md"
path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(text, encoding="utf-8")
run_git(root, "add", "-A", check=True)
run_git(root, "commit", "-qm", "Operator seed", check=True)
