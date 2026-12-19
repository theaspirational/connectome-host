#!/usr/bin/env bash
# Regenerate this directory's DERIVED files from pins.json: af-build.package-lock.json
# (AF commits no lock), host.package-lock.json (the Host's stock lock moved to the
# pinned stack), okfy-requirements.txt (from OKFy's own uv.lock), and the AF tarball
# integrity and payload digest in pins.json. Reads the public npm registry; no
# credentials, nothing is published. Review and disclose the resulting diff: resolution
# of unpinned transitive packages can move between runs. Clean environment as materialize.sh.
#   AF_REPO=<git dir with the AF pin> OKFY_REPO=<git dir with the OKFy pin> \
#   BUN=<bun 1.4.4> PYTHON=<python3.12> extensions/bundle-memory/scripts/closure/relock.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
clean_env "$0" "$@"
: "${AF_REPO:?git object database containing the AF pin}" "${OKFY_REPO:?git object database containing the OKFy pin}"
BUN=${BUN:-bun} PYTHON=${PYTHON:-python3}
cache=${PILOT_CACHE:-$HOST_ROOT/tmp-pilot-cache}
work=$(mktemp -d "$HOST_ROOT/tmp-pilot-relock-XXXXXX")
say "work dir $work"
check_tools "$work/.tool-probe"
export HOME="$work/.home" TMPDIR="$work/.tmp"
mkdir -p "$HOME" "$TMPDIR"
: > "$HOME/npmrc-user"; : > "$HOME/npmrc-global"
export npm_config_cache="$cache/npm" npm_config_userconfig="$HOME/npmrc-user" npm_config_globalconfig="$HOME/npmrc-global" \
  npm_config_registry=https://registry.npmjs.org/ npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

af="$work/af"
extract_commit "$AF_REPO" "$(pin agentFramework.commit)" "$af"
(cd "$af" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >&2)
cp "$af/package-lock.json" "$CLOSURE_DIR/af-build.package-lock.json"
lock_stack_check "$CLOSURE_DIR/af-build.package-lock.json"
tgz=$(build_af "$af" "$work")
integrity=$(sri512 "$tgz")
payload=$(af_payload_digest "$tgz" "$work/af-unpacked")
node -e '
  const fs = require("node:fs"); const [p, i, d] = process.argv.slice(1);
  const pins = JSON.parse(fs.readFileSync(p, "utf8"));
  pins.agentFramework.tarballIntegrity = i; pins.agentFramework.installedTreeDigest = d;
  fs.writeFileSync(p, JSON.stringify(pins, null, 2) + "\n");' "$PINS" "$integrity" "$payload"
say "AF tarball $(basename "$tgz") $integrity, payload $payload"

host="$work/host"
mkdir -p "$host/$(dirname "$(pin agentFramework.tarballPath)")"
git -C "$HOST_ROOT" show HEAD:package.json > "$host/package.stock.json"
git -C "$HOST_ROOT" show HEAD:package-lock.json > "$host/package-lock.json"
host_package_json "$host/package.stock.json" "$host/package.json"
rm "$host/package.stock.json"
cp "$tgz" "$host/$(pin agentFramework.tarballPath)"
(cd "$host" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >&2)
cp "$host/package-lock.json" "$CLOSURE_DIR/host.package-lock.json"
lock_stack_check "$CLOSURE_DIR/host.package-lock.json"

git -C "$OKFY_REPO" show "$(pin okfy.commit):$(pin okfy.pythonLock)" \
  | "$PYTHON" -I "$CLOSURE_DIR/okfy-requirements.py" > "$CLOSURE_DIR/okfy-requirements.txt"
say "relocked; review git diff -- $CLOSURE_DIR"
