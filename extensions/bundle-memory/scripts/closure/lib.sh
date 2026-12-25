# Shared by relock.sh, materialize.sh and check.sh. Sourced, not run.
# Reads pins.json with node; every step fails closed on a mismatch.
set -euo pipefail
shopt -s inherit_errexit
umask 022
export LC_ALL=C GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0

CLOSURE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOST_ROOT=$(cd "$CLOSURE_DIR/../../../.." && pwd)
PINS="$CLOSURE_DIR/pins.json"
# Where this directory sits in the Host; materialize.sh requires the Host commit to carry it.
CLOSURE_REL=extensions/bundle-memory/scripts/closure

die() { printf 'pilot-closure: %s\n' "$*" >&2; exit 1; }
say() { printf 'pilot-closure: %s\n' "$*" >&2; }

# The only variables a closure script reads from its caller. Everything else in the
# caller's environment (PIP_*, npm_config_*, PYTHON*, NODE_*, GIT_*, BUN_*, HOME, ...)
# is dropped: no ambient setting can move an install, a cache or a config file.
PILOT_ENV_ALLOW=(AF_REPO OKFY_REPO BUN PYTHON HOST_REV PILOT_CACHE PILOT_OFFLINE PILOT_ALLOW_TOOL_DRIFT
  TERMINAL_SESSIONS_ROOT TERMINAL_SESSIONS_NODE
  http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY)

# clean_env <script> [args] — re-run the script under `env -i` with PATH and the allowed
# variables only, once (the marker is this process's PID, which exec keeps).
clean_env() {
  [[ "${PILOT_CLEAN_ENV:-}" == "$$" ]] && { unset PILOT_CLEAN_ENV; return 0; }
  local v keep=()
  for v in "${PILOT_ENV_ALLOW[@]}"; do [[ -v "$v" ]] && keep+=("$v=${!v}"); done
  exec env -i PILOT_CLEAN_ENV="$$" PATH="$PATH" "${keep[@]}" "$BASH" "$@"
}

# allowed_env_names — the allowed variables the caller set (names only: proxies can carry credentials).
allowed_env_names() {
  local v
  for v in "${PILOT_ENV_ALLOW[@]}"; do [[ -v "$v" ]] && printf '%s\n' "$v"; done
  return 0
}

# closure_listing <dir> — "<path>\t<git blob id>" for every file under dir, sorted by path:
# the lines `git ls-tree -r <rev>:<dir>` gives for the same files (rev_closure_listing), so
# a directory and a commit's copy of it compare without a repository.
closure_listing() {
  local f
  (cd "$1" && find . -type f -printf '%P\n' | sort | while IFS= read -r f; do
    printf '%s\t%s\n' "$f" "$(git hash-object --no-filters -- "$f")"; done)
}

# rev_closure_listing <repo> <rev> — the same listing from a commit's copy of this directory.
rev_closure_listing() {
  local listing
  listing=$(git -C "$1" ls-tree -r "$2:$CLOSURE_REL") || return 1
  awk -F'\t' '{ split($1, m, " "); if (m[2] != "blob") exit 1; print $2 "\t" m[3] }' <<< "$listing" | sort
}

# pin <dotted.path> — one string from pins.json.
pin() {
  node -e 'let v=require(process.argv[1]); for (const k of process.argv[2].split(".")) v=v?.[k];
    if (typeof v !== "string") { console.error(`pins.json has no string at ${process.argv[2]}`); process.exit(1); }
    process.stdout.write(v)' "$PINS" "$1"
}

# tree_digest <dir> — SHA-256 of the sorted per-file SHA-256 list (relative paths).
# Same definition as the pilot receipts, so their package digests compare.
# Regular files only: a symlink (e.g. node_modules/.bin/tsc), its target, a mode or an
# empty directory is not in it. tree_entries covers those.
tree_digest() {
  (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

# tree_entries <dir> — every entry under dir but the regular files' bytes: type, permission
# bits and path, and for a symlink its target as written. NUL-separated, sorted.
tree_entries() {
  (cd "$1" && find . -mindepth 1 \( -type f -printf 'f %m %P\0' \) -o \( -type d -printf 'd %m %P\0' \) \
    -o \( -type l -printf 'l %P -> %l\0' \) -o -printf '? %y %m %P\0' | sort -z)
}
# entries_digest <dir> — SHA-256 of tree_entries. With tree_digest it pins what a run reads.
entries_digest() { tree_entries "$1" | sha256sum | cut -d' ' -f1; }

# escaping_links <dir> — symlinks under dir that resolve outside it, or to nothing.
escaping_links() {
  local root l t
  root=$(cd "$1" && pwd -P)
  (cd "$root" && find . -type l -print0) | while IFS= read -r -d '' l; do
    t=$(realpath -e -- "$root/$l" 2>/dev/null) && [[ "$t" == "$root"/* ]] || printf '%s -> %s\n' "${l#./}" "$(readlink -- "$root/$l")"
  done
}

# node_modules_custody <node_modules> <receipt.json> — node_modules is as materialized: its
# files' bytes (nodeModulesDigest) and every entry's type, mode and link target
# (nodeModulesEntriesDigest: the file digest leaves out node_modules/.bin/* links), and no
# link leaves it or leads nowhere.
node_modules_custody() {
  local nm=$1 receipt=$2 want got
  want=$(node -p 'require(process.argv[1]).nodeModulesDigest' "$receipt"); got=$(tree_digest "$nm")
  [[ "$got" == "$want" ]] || die "node_modules digest $got, materialized $want"
  say "node_modules digest $got as materialized"
  want=$(node -p 'require(process.argv[1]).nodeModulesEntriesDigest' "$receipt"); got=$(entries_digest "$nm")
  [[ "$got" == "$want" ]] || die "node_modules entries (types, modes, link targets) digest $got, materialized $want"
  got=$(escaping_links "$nm")
  [[ -z "$got" ]] || die "node_modules links that leave it or lead nowhere: $(head -5 <<< "$got" | paste -sd' ' -)"
  say "node_modules entries digest $want as materialized; every link stays inside"
}

# sri512 <file> — npm-style sha512 integrity.
sri512() { printf 'sha512-%s' "$(openssl dgst -sha512 -binary "$1" | base64 -w0)"; }

# check_tools <scratch-dir> — the toolchain the derived locks and AF tarball were made with.
# AF's packed tarball is gzip output, so its integrity is only expected to
# repeat on the same npm/Node (zlib). Set PILOT_ALLOW_TOOL_DRIFT=1 to proceed
# anyway; the AF integrity check below still decides.
# The version probes run like everything after them: in an empty directory of
# <scratch-dir>, with a private HOME, TMPDIR and npm user/global config, npm's project
# config pinned to that directory (--prefix), and Python isolated without site (-I -S).
# npm loads all its config before it answers --version; with no HOME it would read the
# account's ~/.npmrc (os.homedir()) and a .npmrc above the caller's directory.
# Sets tool_node tool_npm tool_bun tool_python for the receipt.
check_tools() {
  local s=$1 drift=0 probe
  mkdir -p "$s/home" "$s/tmp" "$s/cwd"
  : > "$s/npmrc-user"; : > "$s/npmrc-global"
  probe=(env -i PATH="$PATH" HOME="$s/home" XDG_CONFIG_HOME="$s/home/.config" XDG_CACHE_HOME="$s/home/.cache"
    TMPDIR="$s/tmp" LC_ALL=C npm_config_userconfig="$s/npmrc-user" npm_config_globalconfig="$s/npmrc-global"
    npm_config_update_notifier=false NO_UPDATE_NOTIFIER=1)
  tool_node=$(cd "$s/cwd" && "${probe[@]}" node --version)
  tool_npm=$(cd "$s/cwd" && "${probe[@]}" npm --prefix "$s/cwd" --version)
  tool_bun=$(cd "$s/cwd" && "${probe[@]}" "$BUN" --version)
  tool_python=$(cd "$s/cwd" && "${probe[@]}" "$PYTHON" -I -S -c 'import sys; print("%d.%d" % sys.version_info[:2])')
  [[ "$tool_node" == "v$(pin tools.node)" ]] || { say "node $tool_node, pinned v$(pin tools.node)"; drift=1; }
  [[ "$tool_npm" == "$(pin tools.npm)" ]] || { say "npm $tool_npm, pinned $(pin tools.npm)"; drift=1; }
  [[ "$tool_bun" == "$(pin tools.bun)" ]] || { say "bun $tool_bun, pinned $(pin tools.bun)"; drift=1; }
  [[ "$tool_python" == "$(pin tools.python)" ]] || { say "python $tool_python, pinned $(pin tools.python)"; drift=1; }
  if (( drift )) && [[ "${PILOT_ALLOW_TOOL_DRIFT:-}" != 1 ]]; then
    die "toolchain differs from pins.json tools (PILOT_ALLOW_TOOL_DRIFT=1 to proceed and let the integrity checks decide)"
  fi
  say "tools: node $tool_node, npm $tool_npm, bun $tool_bun, python $tool_python"
}

# extract_commit <repo> <commit> <dest> — git archive, checked against the commit
# ID embedded in the archive and against the commit's tree, blob by blob.
extract_commit() {
  local repo=$1 commit=$2 dest=$3 tar n=0 entry f
  git -C "$repo" rev-parse --verify --quiet "$commit^{commit}" >/dev/null \
    || die "$repo does not contain commit $commit"
  mkdir -p "$dest"
  tar="$dest.tar"
  git -C "$repo" archive --format=tar "$commit" > "$tar"
  # get-tar-commit-id needs no repository, and git 2.43 misreads the header when run
  # from a repository subdirectory, so run it from /.
  [[ "$(cd / && git get-tar-commit-id < "$tar")" == "$commit" ]] || die "archive commit id mismatch for $commit"
  tar xf "$tar" -C "$dest"
  while IFS=$'\t' read -r entry f; do
    [[ "$entry" == *' blob '* ]] || die "unexpected tree entry $entry $f"
    [[ "$(git hash-object "$dest/$f")" == "${entry##* }" ]] || die "blob mismatch $f"
    n=$((n + 1))
  done < <(git -C "$repo" ls-tree -r "$commit")
  [[ "$n" == "$(find "$dest" -type f | wc -l)" ]] || die "extra files in archive of $commit"
  say "verified $n blobs of $commit (archive sha256 $(sha256sum "$tar" | cut -d' ' -f1))"
  rm -f "$tar"
}

# build_af <af-src-dir> <out-tgz-dir> — npm ci from the committed AF build lock,
# stock build/postbuild, then npm pack. Prints the tarball path.
build_af() {
  local src=$1 out=$2 tgz
  cp "$CLOSURE_DIR/af-build.package-lock.json" "$src/package-lock.json"
  (cd "$src" && npm ci --ignore-scripts --no-audit --no-fund ${NPM_OFFLINE:+--offline} >&2 \
    && npm run build >&2 \
    && npm pack --ignore-scripts --pack-destination "$out" --json > "$out/af-pack.json")
  tgz="$out/$(node -p 'require(process.argv[1])[0].filename' "$out/af-pack.json")"
  [[ -f "$tgz" ]] || die "npm pack produced no tarball"
  printf '%s' "$tgz"
}

# af_payload_digest <tgz> <scratch-dir> — tree_digest of the tarball's package/ payload.
af_payload_digest() {
  local tgz=$1 dir=$2
  rm -rf "$dir"; mkdir -p "$dir"
  tar -xzf "$tgz" -C "$dir" --no-same-owner --no-same-permissions
  [[ -d "$dir/package" ]] || die "$tgz has no package/ payload"
  tree_digest "$dir/package"
}

# af_installed_check <host> <scratch-dir> — what node_modules runs as AF is the pinned
# tarball's payload, file for file (names and bytes, dist/ included), and that payload's
# digest is pins.json agentFramework.installedTreeDigest.
af_installed_check() {
  local host=$1 dir=$2 tgz packed installed af
  tgz="$host/$(pin agentFramework.tarballPath)"; af="$host/node_modules/$(pin agentFramework.name)"
  [[ "$(sri512 "$tgz")" == "$(pin agentFramework.tarballIntegrity)" ]] || die "AF tarball $tgz integrity differs from pins.json"
  packed=$(af_payload_digest "$tgz" "$dir")
  [[ "$packed" == "$(pin agentFramework.installedTreeDigest)" ]] \
    || die "AF tarball payload digest $packed, pinned $(pin agentFramework.installedTreeDigest)"
  installed=$(tree_digest "$af")
  if [[ "$installed" != "$packed" ]]; then
    diff -rq "$dir/package" "$af" >&2 || true
    die "installed AF ($installed) differs from the pinned tarball payload ($packed)"
  fi
  rm -rf "$dir"
  say "installed AF equals the pinned tarball payload, file for file ($installed)"
}

# pins_fit_host <repo> <rev> — each pinned stack version is one the Host commit's own package.json
# takes. Pins of an older stack still build, and only fail much later in check.sh, or not at all.
pins_fit_host() {
  git -C "$1" show "$2:package.json" | node -e '
    const { dependencies } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const pins = require(process.argv[1]);
    const old = Object.entries({ [pins.agentFramework.name]: pins.agentFramework, ...pins.npm }).filter(([name, { version }]) => {
      const want = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(dependencies[name] ?? ""), have = version.split(".").map(Number);
      if (!want) throw new Error(`the range of ${name} is not ^x.y.z`);
      const [major, minor, patch] = want.slice(1).map(Number);
      return !(have[0] === major && (major > 0 ? have[1] > minor || (have[1] === minor && have[2] >= patch) : have[1] === minor && have[2] >= patch));
    }).map(([name, { version }]) => `${name} ${version} (takes ${dependencies[name]})`);
    if (old.length) { console.error(`pilot-closure: pins.json is not of this Host commit: ${old.join(", ")}`); process.exit(1); }' "$PINS" \
    || die "nothing was built. Kitchen's scripts/build-release.mjs builds the releases, from the commits in the template's sources.json; for a closure of this commit, update pins.json and run relock.sh"
}

# host_package_json <src> <dst> — the Host's own package.json with the stack
# dependencies replaced by the exact pins (AF by the packed tarball path).
host_package_json() {
  node -e '
    const fs = require("node:fs");
    const [src, dst, pinsPath] = process.argv.slice(1);
    const pkg = JSON.parse(fs.readFileSync(src, "utf8"));
    const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
    for (const [name, p] of Object.entries(pins.npm)) {
      if (!(name in pkg.dependencies)) throw new Error(`Host package.json does not depend on ${name}`);
      pkg.dependencies[name] = p.version;
    }
    const af = pins.agentFramework;
    pkg.dependencies[af.name] = `file:${af.tarballPath}`;
    fs.writeFileSync(dst, JSON.stringify(pkg, null, 2) + "\n");
  ' "$1" "$2" "$PINS"
}

# lock_stack_check <package-lock.json> — every copy of a pinned stack package
# the lock installs is the pinned version and registry integrity (AF: the packed
# tarball's), with no second copy anywhere in the tree.
lock_stack_check() {
  node -e '
    const fs = require("node:fs");
    const [lockPath, pinsPath] = process.argv.slice(1);
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
    const want = { ...pins.npm };
    if (lock.packages[""].name !== pins.agentFramework.name) {
      want[pins.agentFramework.name] = { version: pins.agentFramework.version, integrity: pins.agentFramework.tarballIntegrity };
    }
    let bad = 0;
    for (const [name, p] of Object.entries(want)) {
      const copies = Object.entries(lock.packages).filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`));
      if (copies.length !== 1) { console.error(`${lockPath}: ${copies.length} copies of ${name}`); bad = 1; }
      for (const [k, v] of copies) {
        if (v.version !== p.version || v.integrity !== p.integrity) {
          console.error(`${lockPath}: ${k} ${v.version} ${v.integrity}, pinned ${p.version} ${p.integrity}`); bad = 1;
        } else console.error(`lock ${k} ${v.version} ${v.resolved}`);
      }
    }
    process.exit(bad);
  ' "$1" "$PINS"
}
