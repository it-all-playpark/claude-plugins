#!/usr/bin/env bash
# workflow-step.sh - workflow-step.mjs の起動（使い方は workflow-step.mjs の冒頭）
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/workflow-step.mjs" "$@"
