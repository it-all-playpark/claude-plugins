#!/usr/bin/env bash
# verify-snapshot.sh - 検証（run-tests / redgreen-verify）が見る tree を、worktree の今の状態から作る（issue #1457）。
# Usage:
#   verify-snapshot commit <worktree>
#   verify-snapshot clone <worktree> <commit> <base> <dir>
#
# worktree は HEAD と同じ tree にならないことがある（sandbox が書き換えを拒否するパスは skip-worktree で取り出されず、
# 古い中身や残骸が残る）。テストをそこで走らせると、commit される tree とは違う tree の結果が判定の根拠になる。
# 検証は「worktree の今の状態から PR phase と同じ stage の規則で作った commit」を取り出した clone で走らせる。
#
# commit: 検証用の commit を作り、stdout に {"commit":"<sha>","tree":"<tree id>"} を 1 行出す。
#   実 index の写しに PR phase の stage（prStageCommands = devflow-stage。`.devflow-tmp` と消せない残骸の一覧のパスを外す。
#   規則は devflow-stage.sh）を掛けて write-tree し、worktree の HEAD を親に commit-tree する。stage は devflow-stage.sh を
#   GIT_INDEX_FILE 付きで呼ぶ — 規則をここに写すと、判定が見る tree と commit される tree が食い違う。
#   写しは実 index から作る — HEAD の tree から作ると skip-worktree ビットが落ち、取り出していないパスを stage が削除として
#   載せる。worktree の HEAD・index・作業ツリー・refs は書かない（object を足すだけ）。
#
# clone: <dir>（呼び出し側が worktree と repo の外に作った空のディレクトリ）に <commit> を取り出し、stdout に
#   {"clone":"<dir>"} を 1 行出す。object は複製せず worktree の repo を alternates で参照する（--shared）。
#   clone の HEAD は worktree の HEAD（<commit> の親）、index と作業ツリーは <commit> の tree（worktree からの変更は
#   staged）にする — worktree と同じく HEAD との差分が PR の未コミットの変更になる。
#   - <base>（commit）の tree の .worktreeinclude に合い、worktree で ignore 済みの通常ファイルを同じ相対パスに写す
#     （.env 等、追跡されないがテストに要るもの）。パターンは base の tree から読む — PR が書き換えた一覧で写す対象を
#     選ばせない。symlink は写さない（リンク先が worktree の外でも中身を clone に持ち込まない）。
#   - 依存は `libexec/detect-and-install --path <dir> --lockfile-only` で入れる。失敗しても clone は成功とする
#     （Setup の deps と同じ advisory。テストが依存の欠落で落ちる）。
#   clone は呼び出しごとに作って使い回さない — clone の .git と作業ツリーは PR のテストが書き換えられるので、使い回すと
#   前の検証で仕込んだ状態が後の gate の結果を左右する。消すのは呼び出し側。
#
# exit: 成功は 0。失敗は 1 で stdout に何も出さず、理由を stderr に出す。呼び出し側は失敗を検証不能として扱い、
#   worktree で走らせて代えない（代えると HEAD と違う tree の結果が根拠に戻る）。引数不正は 2。
set -uo pipefail

USAGE="usage: verify-snapshot commit <worktree> | clone <worktree> <commit> <base> <dir>"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

fail() {
    echo "verify-snapshot: $1" >&2
    exit 1
}

cmd_commit() {
    local tmp index real_index tree commit
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/verify-snapshot-XXXXXX") || fail "cannot create a temporary directory under ${TMPDIR:-/tmp}"
    # shellcheck disable=SC2064
    trap "rm -rf '$tmp'" EXIT
    index="$tmp/index"
    real_index=$(git rev-parse --path-format=absolute --git-path index 2>/dev/null) || fail "cannot resolve the index path"
    # 写しには実 index の mtime を残す（-p）。git は index より後に更新されたかもしれない entry だけ中身を比べ直すので、
    # 写しの mtime が新しくなると、index と同じ秒に同じサイズで書き換えたファイルを変更なしと読む
    cp -p "$real_index" "$index" 2>"$tmp/log" || fail "cannot copy the index: $(tail -n 1 "$tmp/log")"
    GIT_INDEX_FILE="$index" bash "$SCRIPT_DIR/devflow-stage.sh" >"$tmp/log" 2>&1 \
        || fail "cannot stage the worktree into a temporary index: $(tail -n 1 "$tmp/log")"
    tree=$(GIT_INDEX_FILE="$index" git write-tree 2>"$tmp/log") || fail "git write-tree failed: $(tail -n 1 "$tmp/log")"
    commit=$(GIT_AUTHOR_NAME=dev-flow GIT_AUTHOR_EMAIL=dev-flow@example.com \
        GIT_COMMITTER_NAME=dev-flow GIT_COMMITTER_EMAIL=dev-flow@example.com \
        git commit-tree "$tree" -p HEAD -m "dev-flow verify snapshot" 2>"$tmp/log") \
        || fail "git commit-tree failed: $(tail -n 1 "$tmp/log")"
    jq -nc --arg c "$commit" --arg t "$tree" '{commit: $c, tree: $t}'
}

# base の tree の .worktreeinclude に合う ignore 済みの通常ファイルを worktree から clone に写す
copy_worktree_includes() {
    local base="$1" dir="$2" tmp p
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/verify-snapshot-XXXXXX") || return 1
    if git cat-file blob "$base:.worktreeinclude" > "$tmp/include" 2>/dev/null; then
        # 一覧に合う untracked のうち、標準の ignore 規則でも ignore されるものだけを残す（check-ignore は 0 件で exit 1）
        git ls-files -z --others --ignored --exclude-from="$tmp/include" -- . ':(exclude).devflow-tmp' 2>/dev/null \
            | git check-ignore -z --stdin > "$tmp/list" 2>/dev/null
        while IFS= read -r -d '' p; do
            [[ -f "$p" && ! -L "$p" ]] || continue
            mkdir -p "$dir/$(dirname "$p")" && cp -p "$p" "$dir/$p" || { rm -rf "$tmp"; return 1; }
        done < "$tmp/list"
    fi
    rm -rf "$tmp"
}

cmd_clone() {
    local wt="$1" commit="$2" base="$3" dir="$4" log
    log=$(git clone -q --shared --no-checkout "$wt" "$dir" 2>&1) || fail "git clone failed: $(tail -n 1 <<< "$log")"
    log=$(git -C "$dir" -c advice.detachedHead=false checkout -q --detach "$commit" 2>&1) \
        || fail "checkout of $commit in the clone failed: $(tail -n 1 <<< "$log")"
    # HEAD は worktree の HEAD（<commit> の親）に戻し、未コミットの変更は index と作業ツリーに staged で残す。
    # <commit> を HEAD のままにすると、`git diff HEAD` 等で未コミットの変更を拾うランナーから PR の変更が消え、
    # 差分なしでテストを選ばずに exit 0 する
    log=$(git -C "$dir" reset -q --soft "$commit^" 2>&1) \
        || fail "cannot move HEAD of the clone to the parent of $commit: $(tail -n 1 <<< "$log")"
    copy_worktree_includes "$base" "$dir" || fail "cannot copy the .worktreeinclude files into the clone"
    "$SCRIPT_DIR/../../libexec/detect-and-install" --path "$dir" --lockfile-only >/dev/null 2>&1 < /dev/null \
        || echo "verify-snapshot: warning: detect-and-install failed in the clone — tests run without a fresh install" >&2
    jq -nc --arg d "$dir" '{clone: $d}'
}

SUBCOMMAND="${1:-}"
case "$SUBCOMMAND" in
    commit) [[ $# -eq 2 && -n "$2" ]] || { echo "$USAGE" >&2; exit 2; } ;;
    clone) [[ $# -eq 5 && -n "$2" && -n "$3" && -n "$4" && -n "$5" ]] || { echo "$USAGE" >&2; exit 2; } ;;
    *) echo "$USAGE" >&2; exit 2 ;;
esac
WT=$(cd "$2" 2>/dev/null && pwd) || fail "cd failed: $2"
cd "$WT" || fail "cd failed: $WT"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "not a git work tree: $WT"

if [[ "$SUBCOMMAND" == commit ]]; then
    cmd_commit
else
    cmd_clone "$WT" "$3" "$4" "$5"
fi
