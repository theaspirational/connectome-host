#!/usr/bin/env python3
"""Stage code-only inputs for stock Kitchen. Never access the existing Pilot binding."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
BINDINGS = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]
EXTENSION_DIR = "extensions/bundle-memory"


def git_bytes(*words, data=None):
    return subprocess.run(
        ["/usr/bin/git", *map(str, words)],
        input=data, check=True, stdout=subprocess.PIPE,
        env={"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
             "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
             "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z"},
    ).stdout


def git(*words):
    return git_bytes(*words).decode().strip()


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def need(condition, why):
    if not condition:
        raise SystemExit(why)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path, help="new canonical path directly under the account home")
    parser.add_argument("--objects", type=Path, required=True, help="prior code-only inputs/objects")
    parser.add_argument("--tool-bin", type=Path, required=True, help="pinned Kitchen kitchen.mjs and node")
    parser.add_argument("--extension-repo", type=Path, required=True, help="pinned code-only bundle-memory Git repo")
    parser.add_argument("--zulip-rc-path", required=True,
                        help="absolute Zulip rc file reference only (never opened by the composer)")
    args = parser.parse_args()

    os.umask(0o077)
    account = pwd.getpwuid(os.getuid())
    home = Path(account.pw_dir)
    out = args.candidate
    need(out.is_absolute() and out == out.resolve() and out.parent == home and
         re.fullmatch(r"\.pilot-detached-[a-z0-9][a-z0-9-]{0,15}", out.name),
         "Use a new ~/.pilot-detached-<tag> directory (1–16 lowercase letters, digits or hyphens)")
    rc = args.zulip_rc_path
    need(rc.startswith("/") and rc == os.path.normpath(rc) and not rc.startswith("//")
         and rc != "/" and "${" not in rc and all(c.isprintable() for c in rc),
         "Supply a literal, normalized absolute ZULIP_RC_PATH, not a credential or interpolation")
    # A detached, empty Kitchen binding. The operator's launch environment is
    # separate: Cook 33ca463 cannot emit both names from a literal recipe.
    binding = out / "binding" / "empty.json"

    lock = json.loads((HERE / "pins.json").read_text())
    pins, external, plugin = lock["pins"], lock["externals"], lock["plugin"]
    host, ext = pins["host"], lock["extension"]
    need(git("-C", ROOT, "rev-parse", host["commit"] + "^{tree}") == lock["hostTree"], "Host tree mismatch")
    need(git("-C", args.extension_repo, "rev-parse", ext["commit"] + "^{tree}") == ext["tree"],
         "Extension tree mismatch")
    need(git("-C", ROOT, "rev-parse", f'{host["commit"]}:{EXTENSION_DIR}') == ext["targetTree"],
         "Target Host extension tree mismatch")
    for info in [pins["bun"], pins["cook"], plugin, *pins["packages"].values()]:
        src = args.objects / info["sha256"] / info["input"]
        need(src.is_file() and digest(src) == info["sha256"], f"Missing or mismatched code input: {src}")
    for name, info in [("node", pins["node"]), ("kitchen.mjs", lock["kitchen"])]:
        src = args.tool_bin / name
        need(src.is_file() and digest(src) == info["sha256"], f"Missing or mismatched tool: {src}")
    command = Path(external["memory"]["command"])
    need(command.is_file() and digest(command) == external["memory"]["sha256"], f"Standalone launcher digest mismatch: {command}")
    zulip = external["zulip"]
    for file, sha in [(zulip["command"], lock["zulipNodeSha256"]), (zulip["script"], zulip["sha256"])]:
        need(Path(file).is_file() and digest(Path(file)) == sha, f"Zulip code digest mismatch: {file}")

    out.mkdir(mode=0o700)  # no adoption, no overwrite
    binding.parent.mkdir()
    write_json(binding, {})
    (out / ".npmrc").write_text("registry=https://registry.npmjs.org/\nignore-scripts=true\naudit=false\nfund=false\n")
    (out / ".bunfig.toml").write_text('[install]\nregistry = "https://registry.npmjs.org/"\n')
    scratch = out / "staging"
    scratch.mkdir()
    tools = out / "bin"
    tools.mkdir()
    for name, mode in [("node", 0o500), ("kitchen.mjs", 0o400)]:
        shutil.copyfile(args.tool_bin / name, tools / name).chmod(mode)

    def stage(src, name, mode=0o400):
        sha = digest(src)
        target = out / "inputs" / "objects" / sha / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target).chmod(mode)
        return {"input": name, "sha256": sha}

    for info in [pins["bun"], pins["cook"], plugin, *pins["packages"].values()]:
        stage(args.objects / info["sha256"] / info["input"], info["input"],
              0o500 if info is pins["bun"] else 0o400)

    # Create a named ref in a NEW bare repo; never edit the source checkout's refs.
    host_repo = scratch / "host.git"
    git("init", "-q", "--bare", host_repo)
    git("-C", host_repo, "fetch", "-q", "--no-tags", ROOT, host["commit"] + ":refs/heads/pilot")
    host_bundle = scratch / host["input"]
    git("-C", host_repo, "bundle", "create", host_bundle, "refs/heads/pilot")
    host.update(stage(host_bundle, host["input"]))

    extension_repo = out / "memory-extension.git"
    git("init", "-q", "--bare", extension_repo)
    git("-C", extension_repo, "fetch", "-q", "--no-tags", args.extension_repo.resolve(),
        ext["commit"])
    # The retained standalone closure differs from d13749 in exactly types.ts.
    # Apply that pinned blob, then prove the complete standalone tree matches.
    eg = ("-C", extension_repo)
    git(*eg, "read-tree", ext["commit"])
    types = git_bytes("-C", ROOT, "show", f'{host["commit"]}:{EXTENSION_DIR}/types.ts')
    blob = git_bytes(*eg, "hash-object", "-w", "--stdin", data=types).decode().strip()
    git(*eg, "update-index", "--cacheinfo", f"100644,{blob},types.ts")
    tree = git(*eg, "write-tree")
    need(tree == ext["targetTree"], "Composed extension tree mismatch")
    ref = git(*eg, "-c", "user.name=Detached Pilot", "-c", "user.email=pilot@example.invalid",
              "commit-tree", tree, "-p", ext["commit"], "-m", "Match the d13749 Host extension")
    git(*eg, "update-ref", "refs/heads/main", ref)
    git("-C", extension_repo, "symbolic-ref", "HEAD", "refs/heads/main")
    (extension_repo / "index").unlink()

    skeleton = scratch / "pack"
    shutil.copytree(HERE / "pack", skeleton)
    dna_files = ["dna/10-discipline.md", "dna/20-disclosure.md"]
    (skeleton / "dna").mkdir()
    for rel in dna_files:
        blob = f'{host["commit"]}:extensions/bundle-memory/pilots/{rel}'
        (skeleton / rel).write_bytes(git_bytes("-C", ROOT, "show", blob))

    bun = out / "inputs" / "objects" / pins["bun"]["sha256"] / pins["bun"]["input"]
    dna = subprocess.check_output(
        [bun, "--no-env-file", ROOT / "extensions/bundle-memory/scripts/dna-digest.ts", skeleton],
        env={"PATH": "/usr/bin:/bin", "HOME": str(out),
             "BUN_RUNTIME_TRANSPILER_CACHE_PATH": "0"}, text=True).strip()
    # One public scaffolding commit, zero prior memory rows or bundle history.
    identity = {"name": "Detached Pilot", "email": "pilot@example.invalid"}
    git("-C", skeleton, "init", "-q", "--initial-branch=main")
    git("-C", skeleton, "add", ".")
    git("-C", skeleton, "-c", "user.name=" + identity["name"], "-c", "user.email=" + identity["email"],
        "commit", "-qm", "Initial public Pilot scaffolding")
    seed_bundle = scratch / "pilot-empty-pack.bundle"
    git("-C", skeleton, "bundle", "create", seed_bundle, "refs/heads/main")
    seed = dict(stage(seed_bundle, seed_bundle.name), commit=git("-C", skeleton, "rev-parse", "HEAD"))

    # Keep the logical Pilot identity, but never use its service name or roots.
    name = "pilot-detached-" + out.name.removeprefix(".pilot-detached-")
    base = out / "build-root"
    paths = dict(base=str(base), root=str(base / name), unit_dir=str(out / "units"),
                 secrets_file=str(binding), state=str(out / "state"), data_dir=str(out / "data"))
    pack = str(out / "state" / "pack")
    recipe = json.loads((HERE / "recipe.json").read_text())
    memory = recipe["extensions"]["bundle-memory"]
    memory["source"] = {"url": str(extension_repo), "ref": ref}
    memory["config"].update(bundlePath=pack, dnaSha256=dna)
    recipe["mcpServers"]["memory"].update(command=str(command), args=["serve", pack])
    zulip_state = out / "zulip-state"
    zulip_state.mkdir(mode=0o700)  # outside the Kitchen pack and Chronicle store
    connector = recipe["mcpServers"]["zulip"]
    connector.update(command=zulip["command"], args=[zulip["script"]])
    connector["env"].update(ZULIP_RC_PATH=rc, ZULIP_STATE_DIR=str(zulip_state),
                            ZULIP_SESSION_ID=name)
    recipe_file = out / "recipe.json"
    write_json(recipe_file, recipe)
    vars_file = dict(logicalPilot="pilot", service=name, paths=paths, bundlePath=pack,
                     workspace=str(base / name / "workspace"), dnaSha256=dna,
                     requiredEnvironment=BINDINGS, requiredConnectorInput=["ZULIP_RC_PATH"],
                     zulipStateDir=str(zulip_state), extension=memory["source"])
    write_json(out / "vars.json", vars_file)
    decl = dict(schema="connectome.kitchen-agent/v1", name=name, user=account.pw_name,
                home=str(out), paths=paths, tools={"sudo": "/usr/bin/false"},
                inputs={"dir": str(out / "inputs")}, build={"network": "public"},
                profile={"id": "pilot-detached", "version": 1}, pins=pins,
                agent={"provider": "anthropic", "model": "claude-haiku-5-5",
                       "secrets": [], "recipe": stage(recipe_file, recipe_file.name)},
                git=identity, state={"pack": {"kind": "git", "seed": seed,
                                             "frozen": dna_files}},
                externals=external, plugin=plugin)
    write_json(out / "agent.json", decl)
    shutil.rmtree(scratch)
    print(out / "agent.json")


if __name__ == "__main__":
    main()
