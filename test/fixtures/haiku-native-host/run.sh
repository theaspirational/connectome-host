#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
tools=$root/test/fixtures/haiku-native-host
bun=${1:?pass the absolute path to Bun 1.4.3}
[[ "$(uname -m)" = x86_64 && "$bun" = /* && $("$bun" --version) = 1.4.3 ]]
cd "$root"
work=$(mktemp -d "$root/tmp-haiku-native-host.XXXXXXXX")
scratch=
trap 'rm -rf "$work"; if [[ -n "$scratch" ]]; then rm -rf "$scratch"; fi' EXIT
cc -Wall -Werror -o "$work/no-net" "$tools/no-net.c"
mkdir -p "$work/home" "$work/tmp" "$work/cache"
env -i PATH=/usr/bin:/bin HOME="$work/home" TMPDIR="$work/tmp" XDG_CACHE_HOME="$work/cache" \
  "$work/no-net" "$bun" --no-env-file "$tools/check-closure.ts" "${2:-}"
variants=(plain incomplete signed)
if [[ ${2:-} = passive ]]; then
 variants=(passive-on passive-off passive-existing-output passive-no-manifest passive-stale-data passive-invalid-decision)
elif [[ ${2:-} = native-plan ]]; then
 variants=(passive-plan-confirmed passive-plan-ambiguous)
elif [[ ${2:-} = fictional-plan ]]; then
 # Test only, with mock provider and fictional state; not an operator mount.
 scratch=$(mktemp -d /dev/shm/fictional-plan.XXXXXXXX)
 variants=(passive-plan-confirmed)
elif [[ ${2:-} = itinerary ]]; then
 variants=(itinerary-plain itinerary-lookup itinerary-plan itinerary-tool-use itinerary-truncated-ordinary
   itinerary-invalid-wire itinerary-invalid-review-wire itinerary-stale-review-sequence itinerary-redirect
   itinerary-redirected-success itinerary-wrong-final-url itinerary-throttle itinerary-signal-idle itinerary-signal-in-flight)
elif [[ ${2:-} = startup-preview ]]; then
 variants=(itinerary-startup-off itinerary-startup-fixed itinerary-startup-variable
   itinerary-startup-unused itinerary-startup-invalid)
elif [[ ${2:-} = gate-route ]]; then
 variants=(itinerary-startup-fixed itinerary-redirect itinerary-startup-invalid)
elif [[ ${2:-} = zulip ]]; then
 variants=(itinerary-startup-zulip itinerary-startup-zulip-ambient itinerary-startup-zulip-other-topic)
elif [[ ${2:-} = viewer ]]; then
 variants=(itinerary-viewer itinerary-viewer-variable itinerary-viewer-invalid-wire
   itinerary-viewer-redirected-success itinerary-viewer-private-marked itinerary-viewer-signal-in-flight)
fi
detector_checked=false
for variant in "${variants[@]}"; do
 disposable=$(mktemp -d "$work/specimen.XXXXXXXX")
 mkdir -p "$disposable/bundle/"{dna,core,notes} "$disposable/home" "$disposable/cache" "$disposable/tmp"
 env -i PATH=/usr/bin:/bin HOME="$disposable/home" git -C "$disposable/bundle" init -q
 printf 'A fictional archive team.\n' > "$disposable/bundle/dna/01-test.md"
 printf '%s\n' '---' 'type: Memory' 'title: Fixture' 'description: Fixture' '---' 'Synthetic core.' > "$disposable/bundle/core/test.md"
 digest=$(env -i PATH=/usr/bin:/bin HOME="$disposable/home" "$work/no-net" "$bun" --no-env-file -e '
 import {readDnaManifest} from "./extensions/bundle-memory/dna-manifest.ts";
 console.log(readDnaManifest(process.argv[1]).sha256);' "$disposable/bundle")
 # Relocate the extension path; keep ordinary behavior unchanged.
 sample=haiku-native-recipe.sample.json
 [[ $variant != passive-* ]] || sample=haiku-native-zulip-recipe.sample.json
 sed "s|../../../extensions|$root/extensions|" "$root/recipes/pilots/bundle-memory/$sample" > "$disposable/recipe.json"
 python3 - "$disposable/recipe.json" "$disposable/unexpected-memory-effect" "$variant" "$bun" "$root/test/fixtures/fake-zulip-mcpl-server.mjs" <<'PYRECIPE'
import json, sys
p, marker, variant, bun, zulip = sys.argv[1:]
with open(p) as f:
    recipe = json.load(f)
# AF buildChildEnv filters inherited variables. Carry only the scratch marker
# path in the explicit server env, for both the fixture and its control.
recipe["mcpServers"]["memory"]["env"] = {"MEMORY_EFFECT_PATH": marker}
if variant.startswith("itinerary-startup-"):
    recipe["mcpServers"]["memory"]["env"]["CHECK_PREVIEW_CHILD"] = "1"
if variant.startswith("itinerary-"):
    recipe["agent"].update(allowedTools=[], autoContinue=False)
    recipe["modules"].update(history=False, workspace=False, wake=False, channelMode=False, subscriptionGc=False)
    # A stock pressure-triggered Review would fire here at boot. Admission must
    # come from A/B, independent of pressure.
    native = recipe["extensions"]["bundle-memory"]["config"]["nativeReview"]
    native.update(pilotItinerary=True, startHeadroomTokens=64000)
    # The Pilot's single pass runs outside the v1 window.
    native.pop("v1Window", None)
    native.pop("v1AutoStart", None)
if variant.startswith("itinerary-startup-zulip"):
    recipe["modules"]["wake"] = True
    native["pilotZulip"] = {"channelId": "zulip:general", "topic": "Pilot offline"}
    recipe["extensions"]["bundle-memory"]["config"]["ordinaryConnectors"] = {"zulip": {"kind": "zulip"}}
    recipe["mcpServers"]["zulip"] = {
        "command": bun, "args": ["--no-env-file", zulip], "toolPrefix": "zulip",
        "enabledTools": ["send_message"],
        "env": {"FAKE_ZULIP_LOG": "zulip.jsonl", "FAKE_ZULIP_COMMANDS": "zulip-commands", "FAKE_ZULIP_PILOT": "1"}
    }
if variant.startswith("passive-plan-"):
    recipe["mcpServers"]["memory"]["env"]["MEMORY_WRITE_SPECIMEN"] = variant.rsplit("-", 1)[1]
if variant == "passive-invalid-decision":
    recipe["agent"]["thinking"] = {"enabled": False}
if variant.startswith("passive-"):
    entry = recipe["mcpServers"]["zulip"]
    entry["command"], entry["args"] = bun, ["--no-env-file", zulip]
    entry["env"] = {"FAKE_ZULIP_LOG": "zulip.jsonl", "FAKE_ZULIP_COMMANDS": "zulip-commands",
                    "FAKE_ZULIP_PILOT": "1"}
with open(p, "w") as f:
    json.dump(recipe, f)
PYRECIPE
 origin=https://host-fixture.invalid
 [[ $variant != itinerary-* ]] || origin=http://127.0.0.1:8484/anthropic
 if [[ "$variant" == passive-plan-* ]]; then
   printf 'Synthetic archive note.\n' > "$disposable/bundle/notes/archive.md"
 fi
 export_args=(PATH=/usr/bin:/bin HOME="$disposable/home" XDG_CACHE_HOME="$disposable/cache" TMPDIR="$disposable/tmp"
   MEMORY_BUNDLE_PATH="$disposable/bundle" MEMORY_DNA_SHA256="$digest"
   OKFY_MEMORY_COMMAND="$tools/fake-memory" DATA_DIR="$disposable/data"
   ANTHROPIC_API_KEY=NOT-A-REAL-KEY-FIXTURE-SENTINEL ANTHROPIC_BASE_URL="$origin"
   VARIANT="$variant" FIXTURE="$disposable")
 if [[ "$variant" = itinerary-startup-* ]]; then
   # The fixture source contains literal canaries. Keep compiled copies out of
   # the scratch tree scanned below for captured runtime payloads.
   export_args+=(BUN_RUNTIME_TRANSPILER_CACHE_PATH=0)
 fi
 if [[ "$variant" = itinerary-* ]]; then
   # The profile itself must suppress startup probes and raw-call capture.
   export_args+=(LLM_CALLS_FULL_PAYLOADS=1 ANTHROPIC_LOG=debug)
 else
   export_args+=(CONNECTOME_UPDATE_CHECK=0)
 fi
 if [[ "$variant" == passive-* ]]; then
   export_args+=(BUN_RUNTIME_TRANSPILER_CACHE_PATH=0)
   if [[ "$variant" == passive-on || "$variant" == passive-invalid-decision || "$variant" == passive-plan-* ]]; then
     export_args+=(CONNECTOME_NATIVE_REVIEW_OUTCOME=1)
   fi
   if [[ ${2:-} = fictional-plan ]]; then
     export_args+=(CONNECTOME_FICTIONAL_PILOT_HTML="$scratch/complete.html")
   elif [[ "$variant" != passive-off && "$variant" != passive-invalid-decision && "$variant" != passive-plan-ambiguous ]]; then
     export_args+=(CONNECTOME_SCREENED_PILOT_HTML="$disposable/screened.html")
     if [[ "$variant" != passive-no-manifest ]]; then
       (umask 077; cp "$tools/passive-fictional-manifest.json" "$disposable/manifest.json")
       export_args+=(CONNECTOME_SCREENED_PILOT_MANIFEST="$disposable/manifest.json")
     fi
     if [[ "$variant" == passive-stale-data ]]; then
       mkdir -m 700 "$disposable/data"
       touch "$disposable/data/nonempty-marker"
     fi
   fi
 fi
 if [[ "$detector_checked" = false ]]; then
   (cd "$disposable"; timeout -k 2 10 env -i "${export_args[@]}" "$work/no-net" "$bun" --no-env-file "$tools/check-memory-detector.ts" "$disposable/recipe.json")
   detector_checked=true
 fi
 launch=("$bun" --no-env-file --preload "$tools/preload.ts" "$root/src/index.ts" "$disposable/recipe.json")
 result=0
 if [[ "$variant" = passive-* ]]; then
   (cd "$disposable"; timeout -k 2 30 env -i "${export_args[@]}" "$work/no-net" /usr/bin/python3 "$tools/drive-passive.py" "${launch[@]}" --headless) >"$disposable/terminal" 2>&1 || result=$?
 elif [[ "$variant" = itinerary-* ]]; then
   (cd "$disposable"; timeout -k 2 20 env -i "${export_args[@]}" "$work/no-net" /usr/bin/python3 "$tools/drive-itinerary.py" "${launch[@]}" --headless) >"$disposable/terminal" 2>&1 || result=$?
 else
   (cd "$disposable"; python3 -c 'print("Synthetic meeting is on Thursday. " + "Padded fixture only. " * 350); print("Synthetic draft is in the archive. " + "Padded fixture only. " * 350)' |
     timeout -k 2 20 env -i "${export_args[@]}" "$work/no-net" "${launch[@]}" --no-tui) >"$disposable/terminal" 2>&1 || result=$?
 fi
 if [[ "$variant" == passive-plan-* && $result == 0 ]]; then
   (cd "$disposable"; timeout -k 2 10 env -i "${export_args[@]}" "$work/no-net" "$bun" --no-env-file "$tools/check-plan-state.ts")
 elif [[ -f "$disposable/unexpected-memory-effect" ]]; then
   result=1
 fi
 if [[ $result != 0 || ! -f "$disposable/passed" ]]; then
   printf 'Variant %s failed (exit %s); fixture check: ' "$variant" "$result"
   cat "$disposable/failed" 2>/dev/null || :
   printf '\n'
   exit 1
 fi
 if grep -aR -F -e 'private-only-fixture-canary-229end' -e 'synthetic-withheld-provider-error' \
   -e 'No durable fixture update.' -e 'Variable fixture summary.'  "$disposable/data" "$disposable/terminal" >/dev/null; then
   echo 'withheld marker escaped'; exit 1
 fi
 if [[ "$variant" = itinerary-startup-* && "$variant" != itinerary-startup-invalid ]] && grep -aR -F \
   -e 'synthetic-unknown-key-canary' -e 'synthetic-unknown-value-canary' \
   -e 'c3ludGhldGljLXNpZ25lZC1vY2N1cnJlbmNlLW5vdC1wcm92aWRlci1kYXRh' \
   "$disposable" >/dev/null; then
   echo 'raw preview canary escaped to a file'; exit 1
 fi
 if [[ "$variant" = itinerary-* ]] && grep -aF -e 'NOT-A-REAL-KEY-FIXTURE-SENTINEL' -e 'Synthetic draft is in the archive.' "$disposable/terminal" >/dev/null; then
   echo 'SDK log exposed request data'; exit 1
 fi
 if [[ "$variant" == itinerary-viewer || "$variant" == itinerary-startup-zulip ]] && [[ -n ${3:-} ]]; then
   mv "$disposable/synthetic-preview.html" "$work/synthetic-preview.html"
 fi
 echo "$variant: native Anthropic Messages terminal/accounting, privacy, effects, and frontier checks passed"
 rm -rf "$disposable"
done
if [[ ${2:-} == viewer || ${2:-} == zulip ]] && [[ -n ${3:-} ]]; then
 [[ $3 = /* ]]
 (umask 077; set -o noclobber; cat "$work/synthetic-preview.html" > "$3")
fi
