#!/usr/bin/env bash
# leftover-list.sh - テスト用: 消せない残骸の一覧（worktree-checkout.sh の worktree_leftover_list）を作る（issue #1459）。
#
# Usage:
#   leftover-list.sh write <worktree> <path>...
#     <worktree> の一覧を <path>...（NUL 区切り）で書き換える。一覧を書くのは本来 worktree_switch だけで、sandbox が消させない
#     ファイルの代わりに、テストは作業ツリーに残したファイルのパスをここで一覧に載せる。
#   leftover-list.sh stage-fixture <worktree>
#     git init 済みで commit の無い <worktree> に、stage の規則（devflow-stage.sh）を確かめる状態を作る。
#       HEAD: .gitignore（ignored.txt）・axb・tracked.txt
#       作業ツリー: tracked.txt は変更、staged.txt は index に追加済み、new.txt・`a*b`・改行入りの名前・ignored.txt・
#         .devflow-tmp/scratch.txt は untracked
#       一覧: `a*b`・改行入りの名前・ignored.txt（外れる）と、tracked.txt（HEAD で追跡）・staged.txt（index で追跡）（外れない）
#     stage される tree のパスは .gitignore・axb・new.txt・staged.txt・tracked.txt（tracked.txt は作業ツリーの中身）。
set -euo pipefail

# shellcheck source=../../_shared/scripts/worktree-checkout.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/../../_shared/scripts" && pwd)/worktree-checkout.sh"

cmd="$1" wt="$2"
shift 2
case "$cmd" in
    write)
        printf '%s\0' "$@" > "$(worktree_leftover_list "$wt")"
        ;;
    stage-fixture)
        echo 'ignored.txt' > "$wt/.gitignore"
        echo base > "$wt/tracked.txt"
        echo glob-sibling > "$wt/axb"
        git -C "$wt" add -A
        git -C "$wt" -c user.name=t -c user.email=t@example.com commit -q -m base
        echo worktree > "$wt/tracked.txt"
        echo staged > "$wt/staged.txt"
        git -C "$wt" add staged.txt
        echo new > "$wt/new.txt"
        echo star > "$wt/a*b"
        echo newline > "$wt/"$'new\nline.txt'
        echo ignored > "$wt/ignored.txt"
        mkdir -p "$wt/.devflow-tmp"
        echo tmp > "$wt/.devflow-tmp/scratch.txt"
        printf '%s\0' 'a*b' $'new\nline.txt' ignored.txt tracked.txt staged.txt > "$(worktree_leftover_list "$wt")"
        ;;
    *)
        echo "usage: leftover-list.sh write <worktree> <path>... | stage-fixture <worktree>" >&2
        exit 2
        ;;
esac
