"""Check that a venv holds exactly the OKFy requirements that apply here, from the wheels they pin.

Run with the venv's BASE interpreter, isolated and without site, given the venv:
  <base python> -I -S okfy-venv-check.py <venv-dir> <okfy-requirements.txt> [<pip install --report JSON>]
Nothing in the venv runs: its own interpreter would process its .pth files (and any
sitecustomize) at startup, before they are checked.

Fails (exit 1, reasons on stderr) unless:
- this is a base interpreter run with -I -S, and the venv's bin/python resolves to it;
- the venv's pyvenv.cfg names this Python's version and keeps the system site-packages off;
- the distributions the venv's interpreter can import (the base sys.path without site,
  plus the venv's site-packages) are exactly the requirements whose markers hold
  here, at their pinned versions, plus the venv's bootstrap pip (nothing missing,
  nothing extra, no second copy);
- every one lives in this venv's site-packages (nothing on another path, no .pth);
- every file a distribution's RECORD lists with a hash still has that hash;
- with a report: pip installed exactly those requirements, each from a wheel whose
  sha256 is one of the requirement's pinned hashes.

Markers are evaluated by a deliberately small evaluator (==, != on the PEP 508
environment, `and`, `or`, parentheses); anything else fails closed. Prints a JSON
inventory on stdout. Stdlib only.
"""
import base64
import hashlib
import importlib.metadata as md
import json
import os
import platform
import re
import sys
import sysconfig

errors: list[str] = []


def canon(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def parse_requirements(text: str) -> dict[str, dict]:
    reqs = {}
    for line in re.sub(r"\s*\\\n\s*", " ", text).splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.fullmatch(r"([A-Za-z0-9._-]+)==(\S+?)(?: ; (.*?))?((?: --hash=sha256:[0-9a-f]{64})+)", line)
        if not m:
            raise SystemExit(f"okfy-venv-check: unreadable requirement line: {line}")
        name, version, marker, hashes = m.groups()
        reqs[canon(name)] = {
            "name": name, "version": version, "marker": marker or "",
            "hashes": set(re.findall(r"sha256:([0-9a-f]{64})", hashes)),
        }
    return reqs


ENV = {
    "implementation_name": sys.implementation.name,
    "platform_python_implementation": platform.python_implementation(),
    "sys_platform": sys.platform,
    "os_name": os.name,
    "platform_system": platform.system(),
    "platform_machine": platform.machine(),
}


def eval_marker(marker: str) -> bool:
    tokens = re.findall(r"\(|\)|==|!=|'[^']*'|\"[^\"]*\"|[A-Za-z_]+|\S", marker)
    pos = 0

    def peek():
        return tokens[pos] if pos < len(tokens) else None

    def take(expected=None):
        nonlocal pos
        tok = peek()
        if tok is None or (expected is not None and tok != expected):
            raise ValueError(f"expected {expected or 'a token'} at {tok!r}")
        pos += 1
        return tok

    def value(tok):
        if tok[0] in "'\"":
            return tok[1:-1]
        if tok in ENV:
            return ENV[tok]
        raise ValueError(f"unsupported marker variable {tok!r}")

    def atom():
        if peek() == "(":
            take("(")
            v = disj()
            take(")")
            return v
        left = value(take())
        op = take()
        if op not in ("==", "!="):
            raise ValueError(f"unsupported marker operator {op!r}")
        right = value(take())
        return (left == right) if op == "==" else (left != right)

    def conj():
        v = atom()
        while peek() == "and":
            take()
            v = atom() and v
        return v

    def disj():
        v = conj()
        while peek() == "or":
            take()
            v = conj() or v
        return v

    result = disj()
    if pos != len(tokens):
        raise ValueError(f"trailing marker text at {peek()!r}")
    return result


def b64_sha256(path: str) -> str:
    with open(path, "rb") as f:
        return base64.urlsafe_b64encode(hashlib.sha256(f.read()).digest()).rstrip(b"=").decode()


def main() -> None:
    if len(sys.argv) not in (3, 4):
        raise SystemExit("usage: python -I -S okfy-venv-check.py <venv-dir> <okfy-requirements.txt> [<pip report>]")
    venv, req_path = sys.argv[1], sys.argv[2]
    report_path = sys.argv[3] if len(sys.argv) > 3 else None
    with open(req_path, encoding="utf-8") as f:
        reqs = parse_requirements(f.read())
    active = {}
    for key, r in reqs.items():
        try:
            if not r["marker"] or eval_marker(r["marker"]):
                active[key] = r
        except ValueError as e:
            errors.append(f"{r['name']}: marker {r['marker']!r}: {e}")

    if not (sys.flags.isolated and sys.flags.no_site):
        errors.append("run with -I -S: site would run before the check")
    if sys.prefix != sys.base_prefix:
        errors.append(f"{sys.executable} is a venv interpreter; run the base interpreter and name the venv")
    prefix = os.path.realpath(venv)
    venv_python = os.path.join(prefix, "bin", "python")
    if os.path.realpath(venv_python) != os.path.realpath(sys.executable):
        errors.append(f"{venv_python} is not this interpreter ({os.path.realpath(sys.executable)})")
    cfg = {}
    try:
        with open(os.path.join(prefix, "pyvenv.cfg"), encoding="utf-8") as f:
            for line in f:
                k, sep, v = line.partition("=")
                if sep:
                    cfg[k.strip().lower()] = v.strip()
    except OSError as e:
        errors.append(f"{venv} is not a venv: {e}")
    if cfg and cfg.get("include-system-site-packages", "false").lower() != "false":
        errors.append("pyvenv.cfg puts the system site-packages on the venv's path")
    if cfg and cfg.get("version") != platform.python_version():
        errors.append(f"pyvenv.cfg version {cfg.get('version')}, this Python {platform.python_version()}")
    paths = sysconfig.get_paths(scheme="venv", vars={"base": prefix, "platbase": prefix})
    site = {os.path.realpath(paths[k]) for k in ("purelib", "platlib")}
    for d in site:
        if not d.startswith(prefix + os.sep):
            errors.append(f"site-packages {d} is outside the venv {prefix}")
        if os.path.isdir(d):
            for entry in sorted(os.listdir(d)):
                if entry.endswith(".pth"):
                    errors.append(f"{d}/{entry}: a .pth file can put another path in front of the venv")

    installed: dict[str, list] = {}
    # What the venv's interpreter imports with site enabled: this sys.path (no site) and
    # the venv's site-packages (a .pth could add more; it fails above).
    search = [p for p in sys.path if p] + sorted(site)
    for dist in md.distributions(path=search):
        installed.setdefault(canon(dist.metadata["Name"]), []).append(dist)

    inventory = []
    for key, dists in sorted(installed.items()):
        if len(dists) != 1:
            errors.append(f"{key}: {len(dists)} copies importable")
        dist = dists[0]
        where = os.path.realpath(str(dist.locate_file("")))
        if where not in site:
            errors.append(f"{key} {dist.version} is installed in {where}, not the venv's site-packages")
        if key in active:
            if dist.version != active[key]["version"]:
                errors.append(f"{key} {dist.version}, pinned {active[key]['version']}")
        elif key != "pip":
            errors.append(f"{key} {dist.version} is installed but not an active requirement")
        checked = 0
        for file in dist.files or []:
            if file.hash is None:
                continue
            path = str(dist.locate_file(file))
            if file.hash.mode != "sha256":
                errors.append(f"{key}: RECORD hash mode {file.hash.mode} for {file}")
            elif not os.path.isfile(path):
                errors.append(f"{key}: {file} is in RECORD but missing")
            elif b64_sha256(path) != file.hash.value:
                errors.append(f"{key}: {file} differs from its RECORD hash")
            checked += 1
        if checked == 0:
            errors.append(f"{key}: RECORD lists no hashed file")
        inventory.append({"name": key, "version": dist.version, "recordFilesChecked": checked})
    for key in sorted(set(active) - set(installed)):
        errors.append(f"{key}=={active[key]['version']} is an active requirement but not installed in the venv")

    wheels = {}
    if report_path:
        with open(report_path, encoding="utf-8") as f:
            report = json.load(f)
        for item in report.get("install", []):
            key = canon(item["metadata"]["name"])
            info = item.get("download_info", {})
            sha = info.get("archive_info", {}).get("hashes", {}).get("sha256")
            url = info.get("url", "")
            if key not in active:
                errors.append(f"pip installed {key}, which is not an active requirement")
                continue
            if item["metadata"]["version"] != active[key]["version"]:
                errors.append(f"pip installed {key} {item['metadata']['version']}, pinned {active[key]['version']}")
            if not url.endswith(".whl"):
                errors.append(f"pip installed {key} from {url}, not a wheel")
            if sha not in active[key]["hashes"]:
                errors.append(f"pip installed {key} from {url} (sha256 {sha}), not a pinned hash")
            wheels[key] = {"wheel": url.rsplit("/", 1)[-1], "sha256": sha}
        for key in sorted(set(active) - set(wheels)):
            errors.append(f"the pip report has no install of active requirement {key}")
        for entry in inventory:
            entry.update(wheels.get(entry["name"], {}))

    if errors:
        for e in errors:
            print(f"okfy-venv-check: {e}", file=sys.stderr)
        sys.exit(1)
    json.dump({
        "python": platform.python_version(), "implementation": sys.implementation.name,
        "prefix": prefix, "activeRequirements": len(active),
        "skippedByMarker": sorted(set(reqs) - set(active)), "packages": inventory,
    }, sys.stdout, indent=2)
    print()


main()
