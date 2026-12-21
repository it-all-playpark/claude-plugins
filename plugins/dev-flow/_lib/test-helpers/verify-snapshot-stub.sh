#!/usr/bin/env bash
# verify-snapshot-stub.sh - テスト用: 作業ツリーと違う tree の commit を返す `verify-snapshot` の stub を作る（issue #1458）。
#
# Usage: verify-snapshot-stub.sh <repo> <bin-dir> <path> <content>
#   <repo> の HEAD を親に、HEAD の tree へ <path>（中身 <content>）を足した commit を作り（作業ツリー・index・refs は
#   書かない）、<bin-dir>/verify-snapshot を、引数によらず stdout に {"commit":"<sha>","tree":"<tree id>"} を出す
#   スクリプトにする。stdout に "<commit> <tree>" を 1 行出す。
#
# テストは DEVFLOW_VERIFY_SNAPSHOT に <bin-dir>/verify-snapshot を渡し、判定が作業ツリーではなくその stub が返した commit を
# 読むことを確かめる（<path> は作業ツリーに無く、作業ツリーにだけある変更は commit に無い）。
set -euo pipefail

repo="$1" bin="$2" path="$3" content="$4"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/verify-snapshot-stub-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

blob="$(printf '%s' "$content" | git -C "$repo" hash-object -w --stdin)"
GIT_INDEX_FILE="$tmp/index" git -C "$repo" read-tree HEAD
GIT_INDEX_FILE="$tmp/index" git -C "$repo" update-index --add --cacheinfo "100644,$blob,$path"
tree="$(GIT_INDEX_FILE="$tmp/index" git -C "$repo" write-tree)"
commit="$(GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com \
    git -C "$repo" commit-tree "$tree" -p HEAD -m stub)"

mkdir -p "$bin"
printf '#!/usr/bin/env bash\nprintf '"'"'%%s\\n'"'"' '"'"'{"commit":"%s","tree":"%s"}'"'"'\n' "$commit" "$tree" > "$bin/verify-snapshot"
chmod +x "$bin/verify-snapshot"
printf '%s %s\n' "$commit" "$tree"
