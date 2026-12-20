#!/usr/bin/env bash
# worktree-diff-hash.sh - worktree の今の状態から作った検証用の commit の tree OID を、
# base tree と比較して一致するか JSON 1 行で出力する。
#
# 用途: dev-flow の staged-only handoff 検出（issue #215）。
# 作業ツリーは自分で読まず、`libexec/verify-snapshot commit` が作る commit の tree を使う（ほかの判定・テストと同じ
# tree を見る。作り方と理由は verify-snapshot.sh）。実 index・working tree は変更しない。
#
# 使い方: worktree-diff-hash.sh <worktree-path> <base-ref>
# 出力(stdout, JSON 1行): {"hash":"<tree OID>","empty":true|false,"epoch":<int>|null}
#   empty は tree == base_tree の文字列一致（staged+unstaged+untracked を包含）
#   epoch は `date +%s` 取得の整数秒（失敗時は null。fail-open で
#   recordClockMark 側は非数値を mark null 扱いする）
# Exit: 0 on success, 1 on error (no JSON on error)
set -euo pipefail

# ============================================================================
# Args
# ============================================================================

if [ $# -lt 2 ]; then
    echo "Usage: worktree-diff-hash.sh <worktree-path> <base-ref>" >&2
    exit 1
fi

wt="${1}"
base="${2}"

# ============================================================================
# Validate worktree path
# ============================================================================

if [ \! -d "$wt" ]; then
    echo "Error: worktree path does not exist: $wt" >&2
    exit 1
fi

# ============================================================================
# Tree OID of the verify snapshot
# ============================================================================

snapshot=$("${DEVFLOW_VERIFY_SNAPSHOT:-$(dirname "${BASH_SOURCE[0]}")/../../libexec/verify-snapshot}" commit "$wt")
tree=$(jq -er '.tree | select(type == "string" and length > 0)' <<< "$snapshot")

# base ref の tree OID を取得（^{tree} で確実に tree オブジェクトを参照）
base_tree=$(git -C "$wt" rev-parse "${base}^{tree}")

# ============================================================================
# Output JSON
# ============================================================================

if [ "$tree" = "$base_tree" ]; then
    empty="true"
else
    empty="false"
fi

# epoch 取得失敗（date コマンド異常等）でもスクリプト全体を fail させない
epoch=$(date +%s 2>/dev/null || echo null)

printf '{"hash":"%s","empty":%s,"epoch":%s}\n' "$tree" "$empty" "$epoch"
