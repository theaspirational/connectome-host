#!/usr/bin/env bash
# Bundle Memory state compatibility fixture: generate previous-version state with one
# materialized Host tree, then run a candidate tree on disposable copies of it.
#
#   BUN=/path/to/bun-1.4.4 OKFY_REPO=/path/to/okfy.git \
#     extensions/bundle-memory/scripts/compat/run.sh <PREV_OUT> <CAND_OUT> <WORK (must not exist)>
#
# PREV_OUT / CAND_OUT are closure materializations (extensions/bundle-memory/scripts/closure/materialize.sh):
# each has host/, okfy-venv/ and receipt.json. Offline; synthetic; touches nothing outside WORK.
# Exit 0 when both variants pass (known failures are reported, not counted).
set -euo pipefail
[[ $# -eq 3 ]] || { echo "usage: $0 <PREV_OUT> <CAND_OUT> <WORK>" >&2; exit 64; }
prev=$(cd "$1" && pwd) cand=$(cd "$2" && pwd) work=$3
: "${BUN:?BUN is required}" "${OKFY_REPO:?OKFY_REPO is required}"
[[ -e "$work" ]] && { echo "WORK must not exist: $work" >&2; exit 64; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$work"
work=$(cd "$work" && pwd)
cd "$work"   # no .env, bunfig or tsconfig of a checkout is read
status=0
for variant in pending owed held; do
  "$BUN" --no-install "$here/generate.ts" --variant "$variant" --host "$prev/host" --okfy-repo "$OKFY_REPO" \
    --okfy-python "$prev/okfy-venv/bin/python" --bun "$BUN" --out "$work/state-$variant" > "$work/generate-$variant.log" 2>&1 \
    || { echo "generate $variant FAILED (see $work/generate-$variant.log)"; status=1; continue; }
  "$BUN" --no-install "$here/check.ts" --host "$cand/host" --okfy-python "$cand/okfy-venv/bin/python" --bun "$BUN" \
    --state "$work/state-$variant" --work "$work/check" > "$work/check-$variant.log" 2>&1 || status=1
  grep '^RESULT' "$work/check-$variant.log"
done
exit $status
