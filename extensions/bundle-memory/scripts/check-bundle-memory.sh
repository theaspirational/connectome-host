#!/usr/bin/env bash
# No installs or network. The Python environment supplies dependencies, not OKFy source.
# Optional: TERMINAL_SESSIONS_ROOT (pinned terminal-sessions-mcp 1.7.3 closure) and
# TERMINAL_SESSIONS_NODE (absolute node that loads its node-pty) add the actual-shell
# case, on a disposable loopback daemon this run starts and stops.
set -eu -o pipefail
cd "$(dirname "$0")/../../.."
: "${OKFY_REPO:?local OKFy git object database}" "${OKFY_PYTHON:?absolute Python with OKFy MCP dependencies}"
bun=$(command -v "${BUN:-bun}")
# The one place that names the commit: the sample's profile.
pin=$(sed -n 's/.*"okfySourcePin": "\([0-9a-f]\{40\}\)".*/\1/p' extensions/bundle-memory/pilots/okfy-memory-profile.sample.json)
tmp=$(mktemp -d "$PWD/tmp-memory-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{src,home,temp}
git -C "$OKFY_REPO" archive "$pin" | tar x -C "$tmp/src"
# AF intentionally filters inherited child env. Bake only synthetic paths into the launcher.
printf '#!/bin/bash\nexport PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=%q\nexec %q -B -m okfy_mcp "$@"\n' \
  "$tmp/src/core/src:$tmp/src/adapters/mcp/src" "$OKFY_PYTHON" > "$tmp/okfy-mcp"
chmod +x "$tmp/okfy-mcp"
env -i PATH="/usr/bin:/bin" HOME="$tmp/home" TMPDIR="$tmp/temp" PYTHONDONTWRITEBYTECODE=1 \
  PYTHONPATH="$tmp/src/core/src:$tmp/src/adapters/mcp/src" OKFY_MEMORY_COMMAND="$tmp/okfy-mcp" \
  OKFY_PYTHON="$OKFY_PYTHON" OKFY_PIN="$pin" TERMINAL_SESSIONS_ROOT="${TERMINAL_SESSIONS_ROOT:-}" \
  TERMINAL_SESSIONS_NODE="${TERMINAL_SESSIONS_NODE:-}" GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Fixture \
  GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid \
  "$bun" test test/bundle-memory-pilot.test.ts test/bundle-memory-pack-alert.test.ts test/bundle-memory-ordinary-connectors.test.ts
