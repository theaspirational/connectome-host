#!/usr/bin/env bash
# Check a tree made by materialize.sh. Offline: no install, network or provider.
#   BUN=<bun 1.4.4> extensions/bundle-memory/scripts/closure/check.sh <materialized-dir> [gate ...]
# Optional, both or neither: TERMINAL_SESSIONS_ROOT=<terminal-sessions-mcp 1.7.3 closure>
#   TERMINAL_SESSIONS_NODE=<absolute node that loads its node-pty> add pilot-provision's
#   actual-shell case (otherwise it is skipped, and reported as skipped).
# Runs in a clean environment (lib.sh PILOT_ENV_ALLOW). Refuses a tree made by another closure,
# and a venv whose interpreter isn't the base Python the receipt names.
#
# Admission gates read and hash; nothing of the candidate runs in them (npm ls, git and the
# base Python, -I -S, are the caller's tools). They always run, all of them, first, in this
# order, and the first that fails stops the run: every later gate is NOT RUN.
#   host-source   every Host file equals HOST_REV's blob; package.json/lock are the pinned ones;
#                 no file the commit lacks (a .env, a bunfig, an .npmrc) beside them
#   tree          npm ls --all, the exact stack versions; node_modules as materialized: file
#                 bytes (nodeModulesDigest) and every entry's type, mode and link target
#                 (nodeModulesEntriesDigest); no link leaves node_modules
#   stack-bytes   installed CM/Membrane/Chronicle trees and Chronicle addon equal pins.json;
#                 installed AF equals the pinned tarball's payload file for file, and its src/
#                 equals the AF commit blob for blob
#   python        the OKFy venv holds exactly the active pinned requirements, in the venv,
#                 RECORD hashes intact, installed from pinned wheel hashes, no .pth
# Execution gates import or run candidate code; they run only after admission passed:
#   resolution    Bun resolves AF source, Node its dist; both import and carry the private main-round seam
#   types-host    tsc --noEmit -p tsconfig.json (the verified typescript, not a .bin link)
#   types-bundle-memory  tsc -p tsconfig.bundle-memory.json
#   native-controls  v1 assembly / held wake / cannot-start gap and release / restart while held / provider measure
#   native-okfy   joined native v1 write -> cut -> read-only recall with pinned OKFy and real Chronicle;
#                 pinned OKFy's undeclared-type refusal answered by the one correction, then written
#   pilot-provision  extensions/bundle-memory/scripts/check-bundle-memory.sh (provision, preflight, connectors)
#   stock-differential  the listed stock Host tests fail here and the controls pass, from one
#                 complete runner result (pins.json hostCompatibility); nothing else is compared
# No gate names: every gate. With names: admission, then the named execution gates; the last
# line then says it is a partial check, not the candidate's verdict.
# A gate passes only if every command in it succeeds. A test gate needs a clean exit, the
# exact pass and skip counts and "0 fail": a skipped or missing target case fails it.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ADMISSION=(host-source tree stack-bytes python)
EXECUTION=(resolution types-host types-bundle-memory native-controls native-okfy pilot-provision stock-differential)

# in_list <word> <list ...>
in_list() { local w=$1 x; shift; for x; do [[ "$x" == "$w" ]] && return 0; done; return 1; }

# load_tree <materialized-dir> — everything before the first gate; nothing of the candidate
# runs. Sets out host BUN PYTHON (the base interpreter) VENV_PYTHON okfy_repo scratch clean.
load_tree() {
  local receipt base_sha
  out=$(cd "$1" && pwd)
  host="$out/host" receipt="$out/receipt.json"
  BUN=$(command -v "${BUN:-bun}")
  [[ -f "$receipt" ]] || die "$out has no receipt.json; run materialize.sh"
  [[ -f "$out/closure.ls-tree" ]] || die "$out has no closure.ls-tree: made by an older materialize.sh; materialize again"
  [[ "$(closure_listing "$CLOSURE_DIR")" == "$(cat "$out/closure.ls-tree")" ]] \
    || die "$CLOSURE_DIR is not the closure that made $out ($(node -p 'require(process.argv[1]).closure.path' "$receipt")); run that commit's check.sh, e.g. $host/$CLOSURE_REL/check.sh"
  if [[ -n "${TERMINAL_SESSIONS_ROOT:-}${TERMINAL_SESSIONS_NODE:-}" ]]; then
    [[ -d "${TERMINAL_SESSIONS_ROOT:-}" && "${TERMINAL_SESSIONS_ROOT}" == /* ]] || die "TERMINAL_SESSIONS_ROOT must be an absolute directory (with TERMINAL_SESSIONS_NODE)"
    [[ -x "${TERMINAL_SESSIONS_NODE:-}" && "${TERMINAL_SESSIONS_NODE}" == /* ]] || die "TERMINAL_SESSIONS_NODE must be an absolute executable (with TERMINAL_SESSIONS_ROOT)"
    shell_case=1
  else
    shell_case=0
  fi
  # The venv's interpreter must be the base Python the receipt names, byte for byte. That
  # base, isolated and without site, probes the version and checks the venv; the venv's own
  # interpreter (which runs its .pth files) first runs in an execution gate.
  VENV_PYTHON="$out/okfy-venv/bin/python"
  PYTHON=$(node -p 'require(process.argv[1]).python.base.realpath' "$receipt")
  base_sha=$(node -p 'require(process.argv[1]).python.base.sha256' "$receipt")
  [[ "$(realpath -e -- "$VENV_PYTHON" 2>/dev/null)" == "$PYTHON" ]] \
    || die "$VENV_PYTHON does not resolve to the receipt's base interpreter $PYTHON"
  [[ "$(sha256sum "$PYTHON" | cut -d' ' -f1)" == "$base_sha" ]] || die "$PYTHON differs from the receipt's (sha256 $base_sha)"
  okfy_repo=$(node -p 'require(process.argv[1]).okfy.repo' "$receipt")
  scratch=$(mktemp -d "$out/.check-XXXXXX")
  trap 'rm -rf "$scratch"' EXIT
  check_tools "$scratch/probe"
  mkdir -p "$scratch"/{home,tmp,cache}
  : > "$scratch/npmrc-user"; : > "$scratch/npmrc-global"
  clean=(env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$scratch/home" TMPDIR="$scratch/tmp"
    XDG_CACHE_HOME="$scratch/cache" BUN_INSTALL_CACHE_DIR="$scratch/cache/bun" LC_ALL=C
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1 CONNECTOME_UPDATE_CHECK=0 NO_UPDATE_NOTIFIER=1
    npm_config_offline=true npm_config_update_notifier=false npm_config_userconfig="$scratch/npmrc-user"
    npm_config_globalconfig="$scratch/npmrc-global" PYTHONDONTWRITEBYTECODE=1)
}

# summary_count <log> <word> — N from bun's " N <word>" summary line; empty if absent, and
# more than one line (two summaries) never equals a number.
summary_count() { sed -nE "s/^ *([0-9]+) $2\$/\\1/p" "$1"; }

# counted <pass> <skip> <cmd ...> — run a bun test command; succeed only on exit 0 with
# exactly <pass> passes, <skip> skips and an explicit "0 fail".
counted() {
  local want_pass=$1 want_skip=$2 log rc pass fail skip
  shift 2
  log=$(mktemp "$scratch/bun-XXXXXX.log")
  set +e; "$@" > "$log" 2>&1; rc=$?; set -e
  cat "$log" >&2
  pass=$(summary_count "$log" pass); fail=$(summary_count "$log" fail); skip=$(summary_count "$log" skip)
  if [[ "$rc" != 0 || "$pass" != "$want_pass" || "$fail" != 0 || "${skip:-0}" != "$want_skip" ]]; then
    say "expected exit 0, $want_pass pass / $want_skip skip / 0 fail; got exit $rc, ${pass:-?} pass / ${skip:-0} skip / ${fail:-?} fail"
    return 1
  fi
}

# bun_tests <pass> <skip> <file> <name-regex> [VAR=value ...]
bun_tests() {
  local want_pass=$1 want_skip=$2 file=$3 pattern=$4
  shift 4
  (cd "$host" && counted "$want_pass" "$want_skip" "${clean[@]}" "$@" "$BUN" --no-install test "$file" -t "$pattern")
}

gate_host-source() {
  local entry f n=0 extra
  while IFS=$'\t' read -r entry f; do
    [[ "$entry" == *' blob '* ]] || die "unexpected Host tree entry $entry $f"
    case "$f" in
      bun.lock) [[ ! -e "$host/$f" ]] || die "bun.lock is back (the stock pins)"; continue ;;
      package-lock.json) continue ;; # the closure's lock, compared below
      package.json) f=package.stock.json ;;
    esac
    [[ "$(git hash-object --no-filters -- "$host/$f")" == "${entry##* }" ]] || die "Host $f differs from the commit"
    n=$((n + 1))
  done < "$out/host.ls-tree"
  host_package_json "$host/package.stock.json" "$scratch/package.json"
  cmp -s "$scratch/package.json" "$host/package.json" || die "package.json is not the stock one with the pins applied"
  cmp -s "$CLOSURE_DIR/host.package-lock.json" "$host/package-lock.json" || die "package-lock.json is not the closure's host.package-lock.json"
  # Anything the commit doesn't have, outside node_modules and what materialize/the checks write.
  extra=$(cd "$host" && find . -path ./node_modules -prune -o \( -type f -o -type l \) -printf '%P\n' | sort \
    | comm -23 - <(cut -f2 "$out/host.ls-tree" | sort) \
    | grep -vxF -e package.json -e package-lock.json -e package.stock.json -e "$(pin agentFramework.tarballPath)" -e logs/failures.log || true)
  [[ -z "$extra" ]] || die "files the Host commit doesn't have: $(head -20 <<< "$extra" | paste -sd' ' -)"
  say "Host: $n files equal $(node -p 'require(process.argv[1]).host.commit' "$out/receipt.json"); no extra file"
}

gate_tree() {
  (cd "$host" && "${clean[@]}" npm ls --all >/dev/null)
  (cd "$host" && "${clean[@]}" npm ls @animalabs/agent-framework @animalabs/context-manager @animalabs/membrane @animalabs/chronicle)
  lock_stack_check "$host/package-lock.json"
  node -e '
    const pins = require(process.argv[1]); const nm = process.argv[2];
    const want = { ...Object.fromEntries(Object.entries(pins.npm).map(([n, p]) => [n, p.version])), [pins.agentFramework.name]: pins.agentFramework.version };
    for (const [n, v] of Object.entries(want)) { const got = require(`${nm}/${n}/package.json`).version;
      if (got !== v) { console.error(`${n} ${got}, pinned ${v}`); process.exit(1); } }' "$PINS" "$host/node_modules"
  node_modules_custody "$host/node_modules" "$out/receipt.json"
}

gate_stack-bytes() {
  local n d want got entry f
  for n in context-manager membrane chronicle; do
    want=$(pin "npm.@animalabs/$n.treeDigest"); got=$(tree_digest "$host/node_modules/@animalabs/$n")
    [[ "$got" == "$want" ]] || die "@animalabs/$n tree $got, pinned $want"
    say "@animalabs/$n tree $got"
  done
  got=$(sha256sum "$host/node_modules/@animalabs/chronicle/chronicle.linux-x64-gnu.node" | cut -d' ' -f1)
  [[ "$got" == "$(pin npm.@animalabs/chronicle.linuxX64AddonSha256)" ]] || die "Chronicle addon $got"
  say "Chronicle linux-x64 addon $got"
  # AF: what runs (dist/ for Node, src/ for Bun, package.json, wasm) is the pinned tarball's payload...
  af_installed_check "$host" "$scratch/af-unpacked"
  # ...and its src/ is the AF commit's, blob for blob (the tarball is built from it).
  d="$host/node_modules/@animalabs/agent-framework"; n=0
  while IFS=$'\t' read -r entry f; do
    [[ "$f" == src/* ]] || continue
    [[ "$(git hash-object --no-filters -- "$d/$f")" == "${entry##* }" ]] || die "AF $f differs from the pin"
    n=$((n + 1))
  done < "$out/af-pin.ls-tree"
  [[ "$n" -gt 0 && "$n" == "$(cd "$d" && find src -type f | wc -l)" ]] || die "AF src/ file count differs from the pin"
  say "AF src/ $n files equal the pinned commit"
}

gate_python() {
  "$PYTHON" -I -S "$CLOSURE_DIR/okfy-venv-check.py" "$out/okfy-venv" "$CLOSURE_DIR/okfy-requirements.txt" "$out/okfy-pip-report.json" \
    > "$scratch/inventory.json"
  node -e '
    const [a, b] = process.argv.slice(1).map((p) => require(p));
    const key = (i) => JSON.stringify(i.packages);
    if (key(a) !== key(b)) { console.error("venv inventory differs from okfy-venv.inventory.json"); process.exit(1); }
    console.error(`pilot-closure: venv ${a.packages.length} distributions (${a.activeRequirements} active requirements + bootstrap pip), as materialized`);
  ' "$scratch/inventory.json" "$out/okfy-venv.inventory.json"
}

gate_resolution() {
  (cd "$host" && "${clean[@]}" "$BUN" --no-install -e '
    const url = import.meta.resolve("@animalabs/agent-framework");
    const af = await import("@animalabs/agent-framework");
    if (!url.endsWith("/node_modules/@animalabs/agent-framework/src/index.ts")) throw new Error(`bun resolved ${url}`);
    if (typeof af.AgentFramework.prototype.openPrivateMainRound !== "function") throw new Error("no private main-round seam");
    for (const n of ["@animalabs/context-manager", "@animalabs/membrane", "@animalabs/chronicle"]) await import(n);
    console.log(`bun: ${url}`);')
  (cd "$host" && "${clean[@]}" node --input-type=module -e '
    const url = import.meta.resolve("@animalabs/agent-framework");
    const af = await import("@animalabs/agent-framework");
    if (!url.endsWith("/node_modules/@animalabs/agent-framework/dist/src/index.js")) throw new Error(`node resolved ${url}`);
    if (typeof af.AgentFramework.prototype.openPrivateMainRound !== "function") throw new Error("no private main-round seam");
    console.log(`node: ${url}`);')
  [[ -f "$host/node_modules/@animalabs/agent-framework/dist/src/code-execution/quickjs.wasm" ]] || die "AF dist lacks quickjs.wasm"
}

# The compiler file itself (its bytes are in nodeModulesDigest), not the .bin link to it.
gate_types-host() { (cd "$host" && "${clean[@]}" node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json); }
gate_types-bundle-memory() { (cd "$host" && "${clean[@]}" node node_modules/typescript/bin/tsc -p tsconfig.bundle-memory.json); }

# One skip each: the stock-AF-only control in that file, which this stack must not run.
gate_native-controls() {
  bun_tests 5 1 test/bundle-memory-native-review.test.ts \
    'assembled request alone starts the pass|over 80%: refused before transport and held once|cannot start: the opener declines|restart while held|provider usage over the threshold'
}

gate_native-okfy() {
  bun_tests 2 1 test/bundle-memory-native-review.test.ts \
    'native v1 held wake commits a pinned OKFy note|pinned OKFy refuses an undeclared type' \
    OKFY_REPO="$okfy_repo" OKFY_PYTHON="$VENV_PYTHON" CONNECTOME_NATIVE_REVIEW_OUTCOME=1
}

# 34 cases, and the actual-shell case: skipped without TERMINAL_SESSIONS_*, run with them.
gate_pilot-provision() {
  local shell_env=()
  (( shell_case )) && shell_env=(TERMINAL_SESSIONS_ROOT="$TERMINAL_SESSIONS_ROOT" TERMINAL_SESSIONS_NODE="$TERMINAL_SESSIONS_NODE")
  (cd "$host" && counted $((34 + shell_case)) $((1 - shell_case)) "${clean[@]}" OKFY_REPO="$okfy_repo" OKFY_PYTHON="$VENV_PYTHON" \
    BUN="$BUN" "${shell_env[@]}" bash extensions/bundle-memory/scripts/check-bundle-memory.sh)
  (( shell_case )) || say "actual-shell case skipped (TERMINAL_SESSIONS_ROOT/TERMINAL_SESSIONS_NODE not given): not established by this run"
}

# The candidate is NOT stock-Host-compatible. This gate keeps that claim exact for the cases
# it runs: the stock tests pins.json lists as failing here must fail, the controls must pass,
# each reported once, from one run that ended normally (bun's exit 1 for failing tests) with
# a complete summary that agrees. It does not compare why a case fails, nor any other test
# in those files ("filtered out") or elsewhere.
gate_stock-differential() {
  local log files pattern rc
  log=$(mktemp "$scratch/diff-XXXXXX.log")
  files=$(node -p 'const h = require(process.argv[1]).hostCompatibility;
    [...new Set([...h.knownFailures, ...h.controls].map((t) => t.file))].join("\n")' "$PINS")
  [[ -n "$files" ]] || die "pins.json hostCompatibility lists no test"
  # Bun matches -t against "<describe> <test>"; the leaf names, escaped and anchored at the end, select them.
  pattern=$(node -p 'const h = require(process.argv[1]).hostCompatibility;
    [...h.knownFailures, ...h.controls].map((t) => t.test.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$").join("|")' "$PINS")
  set +e; (cd "$host" && "${clean[@]}" "$BUN" --no-install test $files -t "$pattern") > "$log" 2>&1; rc=$?; set -e
  cat "$log" >&2
  node -e '
    const fs = require("node:fs"); const [pinsPath, logPath, rcText] = process.argv.slice(1);
    const h = require(pinsPath).hostCompatibility; const log = fs.readFileSync(logPath, "utf8");
    const full = (t) => `${t.describe} > ${t.test}`;
    const want = new Map([...h.knownFailures.map((t) => [full(t), "fail"]), ...h.controls.map((t) => [full(t), "pass"])]);
    const files = new Set([...h.knownFailures, ...h.controls].map((t) => t.file)).size;
    let bad = 0; const err = (m) => { console.error(m); bad = 1; };
    const seen = new Map();
    for (const m of log.matchAll(/^\((pass|fail|skip|todo)\) (.*?)(?: \[[0-9.]+m?s\])?$/gm)) {
      if (seen.has(m[2])) err(`reported more than once: ${m[2]}`);
      seen.set(m[2], m[1]);
    }
    for (const [name, outcome] of want) if (seen.get(name) !== outcome) err(`expected ${outcome}, got ${seen.get(name) ?? "not run"}: ${name}`);
    for (const name of seen.keys()) if (!want.has(name)) err(`not listed in hostCompatibility: ${name}`);
    // How the runner ended: one complete summary, agreeing with the outcomes above.
    const count = {};
    for (const m of log.matchAll(/^ *([0-9]+) (pass|fail|skip|todo|errors?|filtered out)$/gm)) (count[m[2] === "errors" ? "error" : m[2]] ??= []).push(Number(m[1]));
    const ran = [...log.matchAll(/^Ran ([0-9]+) tests? across ([0-9]+) files?\.(?: |$)/gm)];
    if (ran.length !== 1) err(`runner summary: ${ran.length} "Ran N tests across F files" lines, want 1 (an aborted or repeated run)`);
    else if (Number(ran[0][1]) !== want.size || Number(ran[0][2]) !== files) err(`runner ran ${ran[0][1]} tests across ${ran[0][2]} files, want ${want.size} across ${files}`);
    if (String(count.pass) !== String(h.controls.length)) err(`runner summary pass ${count.pass ?? "missing"}, want ${h.controls.length}`);
    if (String(count.fail) !== String(h.knownFailures.length)) err(`runner summary fail ${count.fail ?? "missing"}, want ${h.knownFailures.length}`);
    for (const k of ["skip", "todo", "error"]) if (count[k]?.some((n) => n > 0)) err(`runner summary ${k} ${count[k]}, want none`);
    if (/Unhandled error/i.test(log)) err("the runner reported an unhandled error");
    const wantRc = h.knownFailures.length ? 1 : 0;
    if (Number(rcText) !== wantRc) err(`runner exit ${rcText}, want ${wantRc} (bun exits 1 for failing tests; anything else is its own error)`);
    if (bad) { console.error("pilot-closure: the stock differential changed, or the run is not a complete result: review, then update pins.json hostCompatibility and README.md"); process.exit(1); }
    console.error(`pilot-closure: NOT stock-Host-compatible: ${h.knownFailures.length} listed stock Host tests fail here and ${h.controls.length} controls pass, from one complete run (failure causes and other tests not compared)`);
  ' "$PINS" "$log" "$rc"
}


# plan_gates [gate ...] — sets plan: every admission gate, then the named execution gates
# (all of them when none is named), in the documented order. An unknown name is refused
# before anything runs.
plan_gates() {
  local g want_all=0
  (( $# )) || want_all=1
  for g; do in_list "$g" "${ADMISSION[@]}" "${EXECUTION[@]}" || die "unknown gate $g (gates: ${ADMISSION[*]} ${EXECUTION[*]})"; done
  plan=("${ADMISSION[@]}")
  for g in "${EXECUTION[@]}"; do
    if (( want_all )) || in_list "$g" "$@"; then plan+=("$g"); fi
  done
}

# run_gates <gate ...> — RESULT <gate> pass|FAIL|NOT RUN for each. Sets gates_failed and
# gates_not_run; always returns 0. Don't call it in an if/||/&& context, nor a gate: there
# bash ignores errexit inside, and a failing command followed by a passing one reads as a pass.
run_gates() {
  local g rc stop=""
  gates_failed=0 gates_not_run=0
  for g; do
    if [[ -n "$stop" ]]; then
      printf 'RESULT %s NOT RUN (%s)\n' "$g" "$stop"; gates_not_run=$((gates_not_run + 1)); continue
    fi
    set +e; ( set -e; "gate_$g" ); rc=$?; set -e
    if (( rc == 0 )); then
      printf 'RESULT %s pass\n' "$g"
    else
      printf 'RESULT %s FAIL\n' "$g"; gates_failed=$((gates_failed + 1))
      if in_list "$g" "${ADMISSION[@]}"; then stop="admission gate $g failed: no candidate code runs"; fi
    fi
  done
  return 0
}

# verdict — the last line, and the exit status. Only a run of every gate is the candidate's verdict.
verdict() {
  if (( gates_failed + gates_not_run )); then
    printf 'RESULT FAIL: %d gate(s) failed, %d not run\n' "$gates_failed" "$gates_not_run"
    exit 1
  fi
  if [[ "${plan[*]}" == "${ADMISSION[*]} ${EXECUTION[*]}" ]]; then
    printf 'RESULT all pass: the candidate is what its pins say and its Bundle Memory gates pass (not a launch, not stock-Host-compatible)\n'
  else
    printf 'RESULT partial check passes (%s): not the candidate verdict; run check.sh with no gate names for that\n' "${plan[*]}"
  fi
  exit 0
}

main() {
  clean_env "$0" "$@"
  local dir=${1:?usage: check.sh <materialized-dir> [gate ...]}
  shift
  plan_gates "$@"
  load_tree "$dir"
  run_gates "${plan[@]}"
  verdict
}

# Sourced (the gate tests), it only defines the gates; run, it checks.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
