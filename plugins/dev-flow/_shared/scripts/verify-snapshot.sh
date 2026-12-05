#!/usr/bin/env bash
# verify-snapshot.sh - 検証（run-tests・redgreen-verify）が見る tree を、worktree の今の状態から作る。
# Usage:
#   verify-snapshot commit <worktree>
#       → stdout に「<commit の sha> <tree id>」を 1 行
#   verify-snapshot clone <worktree> <commit> [<include-base>]
#       → stdout に clone の絶対パスを 1 行
#   verify-snapshot remove <clone>
#       → clone を消す
#   commit / clone の失敗は exit 1（理由は stderr）。呼び出し側は worktree で走らせて代えない — 代えると HEAD と違う
#   作業ツリーの結果が検証の根拠に戻る。
#
# commit: PR phase の stage（git add -A）と同じ規則で、worktree の今の状態を 1 つの commit にする（親は HEAD）。
#   worktree の HEAD・index・作業ツリー・refs は書き換えない（足すのは object だけ）。
#   - 実 index の写しに add -A する。HEAD から作ると、skip-worktree が付き作業ツリーに無いパス（sandbox で
#     取り出せないパス）が削除として載り、commit される tree と違う tree になる
#   - 外すのは .devflow-tmp だけ（run の一時ファイル置き場）。add の除外 pathspec は ignore 済みのパスで exit 1 に
#     なるので、add -A の後に reset で外す。走査は除外ファイルで .devflow-tmp に入らせない（書いては消える
#     ファイルで add -A が落ちる）
#
# clone: <commit> を取り出した clone を、repo と worktree の外の一時ディレクトリに呼び出しごとに作る。
#   テストは clone の .git と作業ツリーを書き換えられるので、使い回すと前の検証で仕込んだ状態が後の gate の結果を
#   左右する。消すのは呼び出し側（.worktreeinclude から写したファイルも clone と一緒に消える）。
#   clone の HEAD は worktree の HEAD、index は worktree の index の写し（untracked の新規ファイルは intent-to-add、
#   skip-worktree は外す）、作業ツリーは <commit> の tree。git diff の各形で worktree と同じ差分が見える。
#   object は worktree の repo を alternates で参照する（--shared。写さないので速く、どの ref にも繋がらない
#   <commit> も取り出せる）。
#   <include-base> を渡すと、その commit の tree の .worktreeinclude（gitignore 書式）に合い、worktree にあって
#   ignore 済みのファイル（.env 等）を clone に写す。パターンを base から読むのは、PR が写すファイルを選べない
#   ようにするため。symlink は写さない（worktree の外を指せる）。.devflow-tmp と .git の下も写さない。
set -uo pipefail

fail() {
    echo "verify-snapshot: $1" >&2
    exit 1
}

cmd_commit() {
    local wt="$1" index head tmp tree sha excludes
    cd "$wt" 2>/dev/null || fail "cd failed: $wt"
    head=$(git rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null) || fail "HEAD is not a commit: $wt"
    index=$(git rev-parse --git-path index) || fail "git index not found: $wt"
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/verify-snapshot.XXXXXXXX") || fail "cannot create a temporary index under ${TMPDIR:-/tmp}"
    # shellcheck disable=SC2064
    trap "rm -rf '$tmp'" EXIT
    if [[ -f "$index" ]]; then
        # -p で mtime を保つ。git は index ファイルの mtime 以降に書かれた entry だけ中身を読み直すので、写しの mtime が
        # 新しくなると、index と同じ秒に同じサイズで書き換えたファイルの変更を add -A が見落とす
        cp -p "$index" "$tmp/index" || fail "cannot copy the index"
    fi
    # add -A の走査を .devflow-tmp に入らせない。中では bg-job が heartbeat.tmp を書いては rename しているので、
    # 走査が見つけたファイルが stat の前に消えると add -A が「unable to stat」で落ちる。利用者の除外ファイルの中身は
    # 引き継ぐ（差し替えるだけだと、そこで ignore していたファイルが tree に入る）
    excludes=$(git config --path core.excludesFile 2>/dev/null) || excludes="${XDG_CONFIG_HOME:-${HOME:-}/.config}/git/ignore"
    { [[ -f "$excludes" ]] && cat "$excludes"; printf '\n/.devflow-tmp/\n'; } > "$tmp/excludes" 2>/dev/null \
        || fail "cannot write the excludes file"
    export GIT_INDEX_FILE="$tmp/index"
    git -c core.excludesFile="$tmp/excludes" add -A >&2 || fail "git add -A failed"
    git reset -q -- ':(literal).devflow-tmp' >&2 || fail "git reset .devflow-tmp failed"
    tree=$(git write-tree) || fail "git write-tree failed"
    # 利用者の git 設定に user.name / user.email が無くても作れるよう、名前は固定する（push しない commit）
    sha=$(GIT_AUTHOR_NAME=dev-flow GIT_AUTHOR_EMAIL=dev-flow@verify.example.com \
        GIT_COMMITTER_NAME=dev-flow GIT_COMMITTER_EMAIL=dev-flow@verify.example.com \
        git commit-tree "$tree" -p "$head" -m 'dev-flow verify snapshot') || fail "git commit-tree failed"
    printf '%s %s\n' "$sha" "$tree"
}

# <include-base> の .worktreeinclude に合う ignore 済みのファイルを worktree から clone へ写す
copy_worktree_includes() {
    local wt="$1" clone="$2" base="$3" tmp p
    git -C "$wt" cat-file -e "$base:.worktreeinclude" 2>/dev/null || return 0
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/verify-snapshot.XXXXXXXX") || return 1
    git -C "$wt" cat-file blob "$base:.worktreeinclude" > "$tmp/patterns" || { rm -rf "$tmp"; return 1; }
    # パターンに合う untracked のうち、git が ignore しているものだけ（check-ignore は 1 件も無いと exit 1）
    ( cd "$wt" && git ls-files -z --others --ignored --exclude-from="$tmp/patterns" \
        | git check-ignore -z --stdin ) > "$tmp/matched" 2>/dev/null
    : > "$tmp/list"
    while IFS= read -r -d '' p; do
        [[ "$p" == .devflow-tmp/* || "$p" == .git/* ]] && continue
        [[ -L "$wt/$p" || ! -f "$wt/$p" ]] && continue
        printf '%s\0' "$p" >> "$tmp/list"
    done < "$tmp/matched"
    local rc=0
    if [[ -s "$tmp/list" ]]; then
        ( cd "$wt" && tar -cf - --null -T "$tmp/list" ) | tar -xf - -C "$clone" || rc=1
    fi
    rm -rf "$tmp"
    return $rc
}

# clone の index を worktree の index の写しにする（worktree の index は読むだけ）。<commit> にあって index に無いパス（untracked の
# 新規ファイル）は intent-to-add で載せ（git ls-files に出る）、skip-worktree は外す（中身は <commit> から作業ツリーに取り出し済み）。
# これで `git diff`・`git diff --cached`・`git diff HEAD` のどれで変更対象を選ぶテストにも、worktree と同じ差分が見える
copy_worktree_index() {
    local wt="$1" clone="$2" commit="$3" index entry f
    index=$(cd "$wt" && git rev-parse --git-path index) || return 1
    [[ "$index" == /* ]] || index="$wt/$index"
    rm -f "$clone/.git/index"
    if [[ -f "$index" ]]; then
        cp "$index" "$clone/.git/index" || return 1
        # split index（core.splitIndex）の共有部分
        for f in "$(dirname "$index")"/sharedindex.*; do
            [[ -f "$f" ]] && { cp "$f" "$clone/.git/" || return 1; }
        done
    fi
    git -C "$clone" diff-index --cached --diff-filter=D --name-only -z "$commit" > "$clone/.git/devflow-new" || return 1
    if [[ -s "$clone/.git/devflow-new" ]]; then
        git -C "$clone" --literal-pathspecs add -N -f --pathspec-from-file="$clone/.git/devflow-new" --pathspec-file-nul >&2 || return 1
    fi
    : > "$clone/.git/devflow-skip"
    git -C "$clone" ls-files -z -t > "$clone/.git/devflow-ls" || return 1
    while IFS= read -r -d '' entry; do
        [[ "$entry" == "S "* ]] && printf '%s\0' "${entry#S }" >> "$clone/.git/devflow-skip"
    done < "$clone/.git/devflow-ls"
    if [[ -s "$clone/.git/devflow-skip" ]]; then
        git -C "$clone" update-index --no-skip-worktree -z --stdin < "$clone/.git/devflow-skip" || return 1
    fi
    rm -f "$clone/.git/devflow-new" "$clone/.git/devflow-skip" "$clone/.git/devflow-ls"
    # stat 情報は worktree のもの。差分の無いファイルを変更ありに見せないよう取り直す（変更のあるファイルで非 0 になる）
    git -C "$clone" update-index -q --refresh >/dev/null 2>&1 || true
}

cmd_clone() {
    # VERIFY_SNAPSHOT_CLONE_ROOT は bats が clone 先を書き込めない場所にするための上書き口（workflow は渡さない）
    local wt="$1" commit="$2" base="${3:-}" root="${VERIFY_SNAPSHOT_CLONE_ROOT:-${TMPDIR:-/tmp}}" clone
    wt=$(cd "$wt" 2>/dev/null && pwd) || fail "cd failed: $1"
    # macOS の TMPDIR は末尾が /（そのままだと // を含むパスになる）
    clone=$(mktemp -d "${root%/}/devflow-verify.XXXXXXXX") || fail "cannot create a clone directory under $root"
    # HEAD は worktree の HEAD（<commit> の親）に戻し、<commit> の tree は作業ツリーに、index は worktree の index にする。
    # <commit> を HEAD や index にすると、`git diff HEAD`・`git diff` 等で変更対象を選ぶテストから未 commit・未 stage の変更が
    # 見えず、何も走らせずに green になる
    if ! git clone -q --shared --no-checkout "$wt" "$clone" >&2 \
        || ! git -C "$clone" checkout -q --detach "$commit" >&2 \
        || ! git -C "$clone" reset -q --soft "$commit^" >&2 \
        || ! copy_worktree_index "$wt" "$clone" "$commit"; then
        rm -rf "$clone"
        fail "cannot clone $commit from $wt"
    fi
    if [[ -n "$base" ]] && ! copy_worktree_includes "$wt" "$clone" "$base"; then
        rm -rf "$clone"
        fail "cannot copy the .worktreeinclude files into the clone"
    fi
    printf '%s\n' "$clone"
}

# clone を消す。cmd_clone が作った名前のディレクトリだけを消す（state dir に残したパスを読んで呼ばれる）。
# テストが書き込み不可にしたディレクトリ（Go の module cache 等）は権限を戻してから消す
cmd_remove() {
    local clone="$1"
    [[ "$(basename "$clone")" == devflow-verify.* && -d "$clone" && ! -L "$clone" ]] || return 0
    rm -rf "$clone" 2>/dev/null || { chmod -R u+w "$clone" 2>/dev/null; rm -rf "$clone"; }
}

case "${1:-}" in
    remove)
        [[ $# -eq 2 ]] || fail "usage: verify-snapshot remove <clone>"
        cmd_remove "$2"
        ;;
    commit)
        [[ $# -eq 2 ]] || fail "usage: verify-snapshot commit <worktree>"
        cmd_commit "$2"
        ;;
    clone)
        [[ $# -eq 3 || $# -eq 4 ]] || fail "usage: verify-snapshot clone <worktree> <commit> [<include-base>]"
        cmd_clone "$2" "$3" "${4:-}"
        ;;
    *)
        fail "usage: verify-snapshot commit <worktree> | clone <worktree> <commit> [<include-base>] | remove <clone>"
        ;;
esac
