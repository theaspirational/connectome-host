"""Derive a pip hash-pinned requirements file from OKFy's committed uv.lock.

Reads adapters/mcp/uv.lock (TOML, given on stdin) and walks okfy-mcp's and
okfy's runtime dependencies (no dev group), keeping every edge's environment
marker and extra. OKFy itself is not listed: the Pilot runs it from the pinned
git archive on PYTHONPATH, so this venv supplies dependencies only. Each line
carries every wheel and sdist hash uv.lock records, so pip --require-hashes
accepts exactly the locked files. Run with `python3 -I`.
"""
import sys
import tomllib

lock = tomllib.loads(sys.stdin.read())
packages = {p["name"]: p for p in lock["package"]}
ROOTS = ("okfy-mcp", "okfy")

# name -> set of markers on the paths reaching it ("" = unconditional)
reach: dict[str, set[str]] = {}


def visit(name: str, marker: str, extras: tuple[str, ...]) -> None:
    pkg = packages[name]
    key = (name, marker, extras)
    if key in seen:
        return
    seen.add(key)
    if "registry" in pkg.get("source", {}):
        reach.setdefault(name, set()).add(marker)
    edges = list(pkg.get("dependencies", []))
    for extra in extras:
        edges += pkg.get("optional-dependencies", {}).get(extra, [])
    for dep in edges:
        sub = dep.get("marker", "")
        combined = " and ".join(f"({m})" for m in (marker, sub) if m)
        visit(dep["name"], combined, tuple(dep.get("extra", ())))


seen: set = set()
for root in ROOTS:
    visit(root, "", ())

print("# Derived from OKFy adapters/mcp/uv.lock by okfy-requirements.py; do not edit.")
for name in sorted(reach):
    pkg = packages[name]
    markers = reach[name]
    marker = "" if "" in markers else " or ".join(sorted(f"({m})" for m in markers))
    hashes = [w["hash"] for w in pkg.get("wheels", [])]
    if "sdist" in pkg:
        hashes.append(pkg["sdist"]["hash"])
    line = f"{name}=={pkg['version']}" + (f" ; {marker}" if marker else "")
    print(line + "".join(f" \\\n    --hash={h}" for h in hashes))
