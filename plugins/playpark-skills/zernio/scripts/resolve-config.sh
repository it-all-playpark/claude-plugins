#!/usr/bin/env bash
# resolve-config.sh - Resolve zernio profile_id / sync_dirs
# Usage: resolve-config.sh
#
# Reads the zernio section via load_skill_config (global → project merge, project
# resolved from the git root of the CWD), so calling from a subdirectory never loses
# sync_dirs. A missing sync_dirs entry makes `zernio sync --execute` DELETE that
# directory's posts from the API.
#
# Output (1 line JSON): {"profile_id": <string|null>, "sync_dirs": [<absolute path>...]}
# Relative sync_dirs are resolved against the git root (CWD when outside a git repo).

set -euo pipefail

# common.sh は playpark-core の正本の生成コピー（_lib/core/。tools/sync-core-copies.mjs）を自分の場所から読む
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../_lib/core/_lib/common.sh"

require_cmd jq

CONFIG=$(load_skill_config "zernio")

BASE_DIR="$(git_root || true)"
[[ -n "$BASE_DIR" ]] || BASE_DIR="$PWD"

echo "$CONFIG" | jq -c --arg base "$BASE_DIR" '{
  profile_id: (if (.profile_id // "") == "" then null else .profile_id end),
  sync_dirs: [(.sync_dirs // [])[] | if startswith("/") then . else $base + "/" + ltrimstr("./") end]
}'
