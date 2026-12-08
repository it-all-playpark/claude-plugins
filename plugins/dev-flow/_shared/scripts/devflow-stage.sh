#!/usr/bin/env bash
# devflow-stage.sh - PR に入れる変更を index に stage する（issue #1459）。
# Usage: devflow-stage   （引数なし。cwd が worktree の中）
#
# 作業ツリー全体を stage する箇所はすべてこれを通す: PR phase の commit（PR_STAGE_COMMANDS）・PR phase 失敗の回収コマンド・
# pr-fixer の commit は実 index に、検証用の commit（verify-snapshot.sh）と pre-commit hook に渡す stage 内容
# （pre-commit-hook.sh）は GIT_INDEX_FILE で渡した実 index の写しに stage する。規則が 1 か所なので、判定が見る tree と
# commit される tree が食い違わない。
#
# 規則: `git add -A` の後に、次のパスを reset で index から外す。
#   - `.devflow-tmp`（run の scratch。対象 repo が ignore していないと prerun-setup.json = 作者マシンの絶対パスと issue 本文・
#     commit-msg.txt・pr-body.md が commit される）
#   - 消せない残骸の一覧（worktree-checkout.sh の worktree_leftover_list）のパス。ブランチの付け替えで、付け替え前の commit に
#     だけあって作業ツリーから消せなかったファイルで、PR の変更ではない
# 外すのは add の後の `reset -q -- ':(literal)<path>'` で行う。add の除外 pathspec は ignore 済みのパスで exit 1 になり、
# ignore のパターンとして書くと改行・`*` 入りのパスが別のパスに当たる。
# 一覧のパスでも、HEAD か（stage する前の）index で追跡されているものは外さない — 一覧に書くだけで commit される変更を
# 隠せないようにする。PR が消した追跡ファイルの残骸は HEAD にも index にも無いので外れ、判定には削除として出る。
#
# exit: 成功は 0（stdout に何も出さない）。失敗は 1 で理由を stderr に出す。引数不正は 2。
set -uo pipefail

fail() {
    echo "devflow-stage: $1" >&2
    exit 1
}

if [[ $# -ne 0 ]]; then
    echo "usage: devflow-stage" >&2
    exit 2
fi

# shellcheck source=worktree-checkout.sh
source "$(dirname "${BASH_SOURCE[0]}")/worktree-checkout.sh"

TOP=$(git rev-parse --show-toplevel 2>/dev/null) || fail "not a git work tree: $PWD"
cd "$TOP" || fail "cd failed: $TOP"
LIST=$(worktree_leftover_list .) || fail "cannot resolve the git dir"

DROP=(':(literal).devflow-tmp')
if [[ -f "$LIST" ]]; then
    while IFS= read -r -d '' p; do
        [[ -n "$p" ]] || continue
        git cat-file -e "HEAD:$p" 2>/dev/null && continue
        git --literal-pathspecs ls-files --error-unmatch -- "$p" >/dev/null 2>&1 && continue
        DROP+=(":(literal)$p")
    done < "$LIST"
fi

# ignore されていない `.devflow-tmp` は add の走査からも外す。run-tests / pr-push の state dir（`.devflow-tmp/<job>`）では
# 切り離した supervisor が heartbeat を一時ファイル → mv で書き続けるので、走査中に消えた一時ファイルで add が失敗する。
# ignore 済みなら add は中に入らず、除外 pathspec は exit 1 になるので付けない。
ADD_EXCLUDE=()
git check-ignore -q -- .devflow-tmp/ || ADD_EXCLUDE=(':(exclude,literal).devflow-tmp')
git add -A -- . ${ADD_EXCLUDE[@]+"${ADD_EXCLUDE[@]}"} || fail "git add failed"
git reset -q -- "${DROP[@]}" || fail "cannot drop the scratch and leftover paths from the index"
