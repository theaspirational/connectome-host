# Detached Zulip Pilot Kitchen handoff

> This recipe runs the Pilot Review itinerary (`pilotItinerary: true`), whose
> host transport is on the fork's `bundle-memory` branch only: a host built
> from upstream with the extension hooks refuses it at start (see the pilot
> README, "Normal Haiku Zulip Pilot").

**Prepare and verify only. Do not launch this candidate.** The pinned stock
Kitchen builds and verifies it, but Cook leaves `sourceMeta: { "external": true }`
on the runtime `zulip` entry and Host d13749 rejects that field before AF
connects either server. The checked-in preflight reproduces the refusal on
the actual generated launch recipe. Do not drop the field by hand, edit a
generated file or lock, or replace the verified connector via a file/overlay.

## Reproduce the stock build

This is the detached composer adapted to the exact Host
`d13749c0f5acf643e8a9d037abf8a2747c49e11b`, with the same retained synthetic
package closure and standalone OKFy launcher. It makes a new service name,
an empty Chronicle/workspace, and a fresh standalone Git bundle containing
only the pinned public DNA and scaffolding. It never reads the existing
Pilot configuration, environment binding, or state. `pack/protocols/memory.md`
is `MEMORY_PROTOCOL` from OKFy `ebb8827d0cfd587c01da666a8ad8864bf9df7d32`,
under [Apache-2.0](LICENSE.okfy).

Use the code-only inputs in [pins.json](pins.json) and a synthetic input
root. Use only its listed Bun/Cook/plugin/package objects,
`bin/{node,kitchen.mjs}`, and `host/memory-extension.git`. The composer
applies d13749's exact `types.ts` blob to that extension source and checks
the resulting complete tree against d13749. No package pin is substituted.
Cook may fetch public npm packages with install scripts disabled. The
accepted headless-only closure caveat is unchanged: `bun-ffi-structs@0.1.2`
asks for TypeScript `^5` but resolves `7.0.2`; npm would place `5.9.3` under
OpenTUI. This is not npm-lock parity or a general waiver.

Use Python ≥3.11 on Linux x64. Pick a **new**, short candidate directly
under the account home. Kitchen refuses group-writable ancestors; do not
change shared permissions. Use a nonexistent synthetic rc reference
for this check, not a live path or a credential. The composer records only
the literal reference; it does not need the file.

```sh
D="$PWD/extensions/bundle-memory/pilots/detached-kitchen"
CANDIDATE="$HOME/.pilot-detached-zulip"
python3 "$D/compose.py" "$CANDIDATE" \
  --objects "$INPUT_ROOT/host/source/fixture-home/inputs/objects" \
  --tool-bin "$INPUT_ROOT/bin" \
  --extension-repo "$INPUT_ROOT/host/memory-extension.git" \
  --zulip-rc-path "$CANDIDATE/binding/synthetic.zuliprc" || exit

# Read-only prerequisite. No sudo or lingering changes.
test "$(loginctl show-user "$(id -un)" --property=Linger --value)" = yes || exit 1
for op in plan prepare verify; do
  (umask 077; cd "$CANDIDATE" && env -i PATH=/usr/bin:/bin HOME="$CANDIDATE" \
    LANG=C LC_ALL=C XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:?}" \
    "$CANDIDATE/bin/node" "$CANDIDATE/bin/kitchen.mjs" "$op" \
    --decl "$CANDIDATE/agent.json") || exit
done

# BUILD is core.build_dir from that verify receipt.
# Expected with these pins: "ordinary zulip connector \"zulip\" has unsupported fields: sourceMeta".
env -i PATH=/usr/bin:/bin HOME="$CANDIDATE" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  "$CANDIDATE/inputs/objects/7ce7d6b654eddeec20afddf2396317fba6dc19ab52788a27e894e1806bf8f24b/bun" \
  --no-env-file "$D/check-generated.ts" "$BUILD" "$CANDIDATE"
```

Kitchen requires every literal recipe connector to match a declared external
with `source: {"external": true}`. Cook 33ca463 demotes it to `sourceMeta`.
Kitchen 3e84459 strips that metadata only for a standalone `serve <data>`
launcher. Stock Zulip is a pinned Node **script** external, not that launcher
kind, and cannot use that contract. The Host's ordinary-connector field
allowlist receives the metadata unchanged. A subsequent stock contract
change must make the generated launch recipe pass this preflight before any
operator launch is considered.

## Operator inputs and state fence (not authorization to run)

| Input | Minimum required binding |
| --- | --- |
| `ANTHROPIC_API_KEY` | Existing Gate token slot, on the same authorized UID and Gate lease. |
| `ANTHROPIC_BASE_URL` | Exactly `http://127.0.0.1:8484/anthropic` (no trailing slash or proxy). |
| `ZULIP_RC_PATH` | Absolute reference to the already-bound bot's zuliprc, supplied as `compose.py --zulip-rc-path` when preparing an approved replacement candidate. The stock connector reads its `[api]` `site`, `email`, and `key`; do not embed those values or copy the file. |

Kitchen's secrets binding is empty. The two Anthropic names belong in the
existing operator-managed environment binding at launch, not in Cook, a
second env file, or argv. The literal recipe contract rejects interpolation
and nonempty recipe requirements; an rc **path** is staged, not a
credential. Do not bind model, OAuth, or proxy overrides. A different rc
reference requires a new prepare/verify, not a post-verify edit. The
[scoped unit](scoped.service.example) and [FD wrapper](preview-exec.sh)
are reference only; do not install either with this blocked build.

- Use only `zulip` as the detached connector key. It targets only stream `Pilot` with channel ID `zulip:Pilot`;
  the Host admits only the exact topic `Pilot Review capture`. The new
  private `$CANDIDATE/zulip-state` is outside the pack and Chronicle, starts
  empty, and has its own plain session basename. Its filters seed from
  `ZULIP_STREAMS=Pilot` and `ZULIP_DM_USERS=0` (no real sender ID); catch-up
  and the default backscroll are zero. No home/control or subscribe-on-boot
  setting is used. This does not make stock Zulip topic routing or remote
  subscription behavior a sandbox.
- Before any separately approved handoff, the old consumer and all other
  users of that Gate lease must be fenced, and the bot must already be
  subscribed to `Pilot`. On first ordinary reply stock Zulip's channel-open
  calls ensure-subscription, which must be an already-subscribed no-op.
  Do not proceed if that or exclusive use of a quiet stream cannot be
  established without access changes. Stock prose routing uses the latest
  incoming stream topic; other concurrent traffic can misroute publication
  or close the itinerary. The detached state is single-use and never
  merged into, copied from, or placed at the original state path. Do not
  resume the old consumer on its old watermark without a separately
  approved non-replay cutover: the old connector could catch up detached
  traffic. No safe automatic return is supplied here.
- The contract is two separately committed ordinary mention/reply exchanges
  (send B only after A publishes, commits and is idle), then one private
  Review. There is no IPC text in this profile, no tool-driven turn, and no
  retry, replacement, restart, or fourth send. One client attempt per slot,
  at most 1,024 output tokens each; not a cap on Gate upstream activity.
- The optional preview still uses one inherited private Unix stream FD, one
  ASCII `?`, and one complete newline-terminated JSON frame (≤256 KiB).
  Discard failures without retry. The preset allowlist is synthetic; live
  text is withheld. Prior synthetic HTML is not delivery proof or a final
  artifact. No live HTML or live trace was produced here.
