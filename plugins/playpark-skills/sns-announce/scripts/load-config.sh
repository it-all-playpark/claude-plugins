#!/usr/bin/env bash
# load-config.sh - Load sns-announce configuration
# Usage: load-config.sh
#
# Searches skill-config.json (sns-announce section) in the git root of the CWD
# Output: JSON config or default config if not found

set -euo pipefail

# Load shared config utilities
# common.sh は playpark-core の正本の生成コピー（_lib/core/。tools/sync-core-copies.mjs）を自分の場所から読む
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../_lib/core/_lib/common.sh"

# Default configuration
DEFAULT_CONFIG='{
  "base_url": null,
  "url_pattern": null,
  "default_lang": "ja",
  "platforms": {
    "x": { "enabled": true, "char_limit": 280 },
    "linkedin": { "enabled": true, "char_limit": 1300 },
    "google": { "enabled": true, "char_limit": 1500 }
  },
  "templates_dir": null
}'

# Load config: skill-config.json > defaults
SKILL_CONFIG=$(load_skill_config "sns-announce")

if [[ "$SKILL_CONFIG" != "{}" ]]; then
    # Merge defaults with skill config
    if command -v jq &> /dev/null; then
        echo "$DEFAULT_CONFIG" | jq --argjson user "$SKILL_CONFIG" '. * $user + {_config_source: "skill-config.json", _found: true}'
    else
        echo "$SKILL_CONFIG"
    fi
else
    # Return defaults with metadata
    if command -v jq &> /dev/null; then
        echo "$DEFAULT_CONFIG" | jq '. + {_config_source: null, _found: false}'
    else
        echo "$DEFAULT_CONFIG"
    fi
fi
