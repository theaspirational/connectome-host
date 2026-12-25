#!/usr/bin/env bash
# Materialize the disposable Bundle Memory v1 Pilot candidate into a NEW directory
# from exact inputs only: Host source by git archive of a commit, AF by git archive
# of its pin (built with the committed AF build lock and packed), the npm closure by
# `npm ci` of the committed derived Host lock, OKFy by git archive of its pin, and
# a Python venv of OKFy's own uv.lock pins (hash-checked wheels). No install
# scripts run. Writes <out>/receipt.json. Nothing is launched.
#
#   AF_REPO=<git dir containing the AF pin>   (required: the pin is not public)
#   OKFY_REPO=<git dir containing the OKFy pin> (default: fetch the pin from pins.json okfy.url)
#   BUN=<bun 1.4.4>  PYTHON=<python3.12>  HOST_REV=<commit, default HEAD>
#   PILOT_CACHE=<npm/pip/git cache, default <host>/tmp-pilot-cache>
#   PILOT_OFFLINE=1  use only PILOT_CACHE (and the given repos): no network at all
#   extensions/bundle-memory/scripts/closure/materialize.sh <new-dir>
#
# The script runs in a clean environment: PATH, the variables above, PILOT_ALLOW_TOOL_DRIFT
# and the proxy variables (lib.sh PILOT_ENV_ALLOW); nothing else the caller exports is seen.
# It is the closure committed in HOST_REV: run from a checkout whose
# extensions/bundle-memory/scripts/closure equals HOST_REV's, or it refuses (the receipt names one closure).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
clean_env "$0" "$@"
caller_env=$(allowed_env_names | paste -sd, -) # before this script sets any of them
out=${1:?usage: materialize.sh <new-dir>}
[[ ! -e "$out" ]] || die "$out exists; materialize into a new directory"
: "${AF_REPO:?git object database containing the AF pin}"
BUN=$(command -v "${BUN:-bun}") PYTHON=$(command -v "${PYTHON:-python3}")
HOST_REV=$(git -C "$HOST_ROOT" rev-parse --verify "${HOST_REV:-HEAD}^{commit}")
# Provenance: the scripts, pins and derived locks used must be HOST_REV's own.
rev_listing=$(rev_closure_listing "$HOST_ROOT" "$HOST_REV") \
  || die "Host $HOST_REV has no $CLOSURE_REL: materialize a commit that carries its closure"
[[ "$(closure_listing "$CLOSURE_DIR")" == "$rev_listing" ]] \
  || die "$CLOSURE_DIR differs from $HOST_REV:$CLOSURE_REL; run the closure committed in the Host you materialize (a clean checkout of $HOST_REV)"
pins_fit_host "$HOST_ROOT" "$HOST_REV"
closure_tree=$(git -C "$HOST_ROOT" rev-parse "$HOST_REV:$CLOSURE_REL")
cache=$(mkdir -p "${PILOT_CACHE:-$HOST_ROOT/tmp-pilot-cache}" && cd "${PILOT_CACHE:-$HOST_ROOT/tmp-pilot-cache}" && pwd)
# Tool versions are probed under a private HOME/npm config too, before OUT exists.
probe_dir=$(mktemp -d "$cache/.tool-probe-XXXXXX")
check_tools "$probe_dir"
rm -rf "$probe_dir"
mkdir -p "$out" && out=$(cd "$out" && pwd)
printf '%s\n' "$rev_listing" > "$out/closure.ls-tree"
say "closure $HOST_REV:$CLOSURE_REL (tree $closure_tree)"

# No user/global config: npm, pip and git see only what this script sets.
export HOME="$out/.home" XDG_CONFIG_HOME="$out/.home/.config" TMPDIR="$out/.tmp"
mkdir -p "$HOME" "$TMPDIR"
: > "$HOME/npmrc-user"; : > "$HOME/npmrc-global"
export npm_config_cache="$cache/npm" npm_config_userconfig="$HOME/npmrc-user" npm_config_globalconfig="$HOME/npmrc-global" \
  npm_config_registry=https://registry.npmjs.org/ npm_config_update_notifier=false npm_config_fund=false \
  npm_config_audit=false PIP_CONFIG_FILE=/dev/null PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_CACHE_DIR="$cache/pip" \
  PYTHONDONTWRITEBYTECODE=1
[[ "${PILOT_OFFLINE:-}" == 1 ]] && export NPM_OFFLINE=1

# 1. AF: pinned source, stock build, packed; integrity must equal pins.json.
extract_commit "$AF_REPO" "$(pin agentFramework.commit)" "$out/af-build"
[[ "$(git -C "$AF_REPO" rev-parse "$(pin agentFramework.commit)^{tree}")" == "$(pin agentFramework.tree)" ]] \
  || die "AF tree differs from pins.json"
git -C "$AF_REPO" ls-tree -r "$(pin agentFramework.commit)" > "$out/af-pin.ls-tree"
mkdir -p "$out/af-pack"
tgz=$(build_af "$out/af-build" "$out/af-pack")
af_integrity=$(sri512 "$tgz")
[[ "$af_integrity" == "$(pin agentFramework.tarballIntegrity)" ]] \
  || die "AF tarball $af_integrity, pinned $(pin agentFramework.tarballIntegrity)"
say "AF tarball matches pinned integrity"

# 2. Host: archive of HOST_REV; package.json gets the exact stack pins, the lock is
#    the committed derived lock. bun.lock (stock pins) is removed so nothing reads it.
extract_commit "$HOST_ROOT" "$HOST_REV" "$out/host"
git -C "$HOST_ROOT" ls-tree -r "$HOST_REV" > "$out/host.ls-tree"
cd "$out/host"
mv package.json package.stock.json
host_package_json package.stock.json package.json
cp "$CLOSURE_DIR/host.package-lock.json" package-lock.json
rm bun.lock
mkdir -p "$(dirname "$(pin agentFramework.tarballPath)")"
cp "$tgz" "$(pin agentFramework.tarballPath)"
lock_stack_check package-lock.json
npm ci --ignore-scripts ${NPM_OFFLINE:+--offline} >&2
cd "$out"
# Every link npm made (node_modules/.bin/*) resolves inside node_modules.
escaped=$(escaping_links "$out/host/node_modules")
[[ -z "$escaped" ]] || die "node_modules links that leave it: $escaped"
# The installed AF is the pinned tarball's payload, file for file.
af_installed_check "$out/host" "$out/.tmp/af-unpacked"

# 3. OKFy: the pinned commit, from OKFY_REPO or fetched by commit from the public URL.
okfy_commit=$(pin okfy.commit)
if [[ -z "${OKFY_REPO:-}" ]]; then
  OKFY_REPO="$cache/okfy.git"
  [[ -d "$OKFY_REPO" ]] || git init --quiet --bare "$OKFY_REPO"
  if ! git -C "$OKFY_REPO" rev-parse --verify --quiet "$okfy_commit^{commit}" >/dev/null; then
    [[ "${PILOT_OFFLINE:-}" != 1 ]] || die "offline and $OKFY_REPO lacks $okfy_commit"
    git -C "$OKFY_REPO" fetch --quiet --depth=1 "$(pin okfy.url)" "$okfy_commit"
  fi
fi
OKFY_REPO=$(cd "$OKFY_REPO" && pwd)
[[ "$(git -C "$OKFY_REPO" rev-parse "$okfy_commit^{tree}")" == "$(pin okfy.tree)" ]] || die "OKFy tree differs from pins.json"
extract_commit "$OKFY_REPO" "$okfy_commit" "$out/okfy-check"
# The committed requirements must still be what OKFy's lock derives.
"$PYTHON" -I "$CLOSURE_DIR/okfy-requirements.py" < "$out/okfy-check/$(pin okfy.pythonLock)" \
  | cmp -s - "$CLOSURE_DIR/okfy-requirements.txt" || die "okfy-requirements.txt is not derived from OKFy $okfy_commit"
rm -rf "$out/okfy-check"

# 4. Python dependencies for OKFy (not OKFy itself: provisioning runs the archive).
#    pip --isolated ignores PIP_* and user config; the venv's inventory is then checked
#    against the active requirements and the wheels pip reports, before any receipt, by
#    the base interpreter without site (nothing in the venv runs to check it).
"$PYTHON" -I -m venv "$out/okfy-venv"
pip=("$out/okfy-venv/bin/python" -I -m pip --isolated --disable-pip-version-check --cache-dir "$cache/pip")
if [[ "${PILOT_OFFLINE:-}" != 1 ]]; then
  "${pip[@]}" download --quiet --only-binary :all: --no-deps --require-hashes \
    -r "$CLOSURE_DIR/okfy-requirements.txt" -d "$cache/wheels"
fi
"${pip[@]}" install --quiet --no-index --find-links "$cache/wheels" --only-binary :all: --no-deps --require-hashes \
  --report "$out/okfy-pip-report.json" -r "$CLOSURE_DIR/okfy-requirements.txt"
"${pip[@]}" check >&2
"$PYTHON" -I -S "$CLOSURE_DIR/okfy-venv-check.py" "$out/okfy-venv" "$CLOSURE_DIR/okfy-requirements.txt" \
  "$out/okfy-pip-report.json" > "$out/okfy-venv.inventory.json" || die "the OKFy venv is not exactly the pinned requirements"
say "OKFy venv: $(node -p 'const i=require(process.argv[1]); `${i.packages.length} distributions, ${i.activeRequirements} active requirements`' "$out/okfy-venv.inventory.json")"

# 5. Receipt.
node_modules_digest=$(tree_digest "$out/host/node_modules")
node_modules_entries=$(entries_digest "$out/host/node_modules")
node - "$out" "$HOST_ROOT" "$HOST_REV" "$OKFY_REPO" "$PINS" "$BUN" "$PYTHON" "$CLOSURE_DIR" "$closure_tree" \
  "$node_modules_digest" "$node_modules_entries" "$caller_env" "$tool_npm" <<'NODE' > "$out/receipt.json"
const { execFileSync } = require("node:child_process");
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto");
const [out, hostRoot, hostRev, okfyRepo, pinsPath, bun, python, closureDir, closureTree, nodeModulesDigest, nodeModulesEntriesDigest,
  envNames, npmVersion] = process.argv.slice(2);
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", ...opts }).trim();
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const digest = (dir) => sh("bash", ["-c", 'cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d" " -f1', "_", dir]);
const exe = (p) => { const real = fs.realpathSync(p); return { path: p, realpath: real, sha256: sha256(real) }; };
const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
const nm = path.join(out, "host/node_modules/@animalabs");
const pkgs = {};
for (const n of ["agent-framework", "context-manager", "membrane", "chronicle"]) {
  const d = path.join(nm, n);
  pkgs[`@animalabs/${n}`] = { version: JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).version, treeDigest: digest(d) };
}
const closureFiles = Object.fromEntries(fs.readFileSync(path.join(out, "closure.ls-tree"), "utf8").trim().split("\n").map((l) => l.split("\t")));
const receipt = {
  scope: "Disposable local candidate, checked offline with a mock provider. Not a launch, not a portable bundle, " +
    "and not stock-Host-compatible: see README.md \"Stock Host differential\".",
  host: { commit: hostRev, tree: sh("git", ["-C", hostRoot, "rev-parse", `${hostRev}^{tree}`]),
    branchesAtMaterialization: sh("git", ["-C", hostRoot, "branch", "--format=%(refname:short)", "--points-at", hostRev]).split("\n").filter(Boolean) },
  closure: { path: `${hostRev}:extensions/bundle-memory/scripts/closure`, tree: closureTree, files: closureFiles,
    note: "materialize.sh, check.sh, pins.json and the derived locks used, verified equal to the Host commit's own (closure.ls-tree)" },
  agentFramework: { commit: pins.agentFramework.commit, tree: pins.agentFramework.tree, tarballIntegrity: pins.agentFramework.tarballIntegrity,
    installedTreeDigest: pins.agentFramework.installedTreeDigest },
  okfy: { commit: pins.okfy.commit, tree: pins.okfy.tree, repo: okfyRepo },
  installed: pkgs,
  nodeModulesDigest,
  // tree_entries: types, modes and symlink targets (node_modules/.bin), which nodeModulesDigest leaves out.
  nodeModulesEntriesDigest,
  chronicleLinuxX64Addon: sha256(path.join(nm, "chronicle/chronicle.linux-x64-gnu.node")),
  python: { executable: path.join(out, "okfy-venv/bin/python"), base: exe(python),
    inventory: JSON.parse(fs.readFileSync(path.join(out, "okfy-venv.inventory.json"), "utf8")) },
  tools: { node: { version: process.version, ...exe(process.execPath) }, npm: npmVersion,
    bun: { revision: sh(bun, ["--revision"]), ...exe(bun) }, git: sh("git", ["--version"]) },
  offline: process.env.PILOT_OFFLINE === "1",
  callerEnvironment: envNames ? envNames.split(",") : [],
};
console.log(JSON.stringify(receipt, null, 2));
NODE
say "materialized $out (receipt.json)"
