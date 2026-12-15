#!/bin/bash
# Invoked by the operator's scoped unit after a single systemd OpenFile=.
# Does not inspect, source, or modify the inherited binding.
set -euo pipefail
[[ $# = 1 && $1 = /*/run.sh && -S /proc/self/fd/3 ]]
exec 9<&3 3<&-
exec /bin/bash "$1" --headless --pilot-preview-fd=9
