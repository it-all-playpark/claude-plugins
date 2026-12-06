# worktree-checkout.sh - 作業ブランチへの付け替え・部分 checkout の検査・run の scratch の除外（source 専用。単体では実行しない）
# dev-flow-prerun（dev-flow/scripts/prerun.sh）と pr-iterate-prerun（pr-iterate-prerun.sh）が使う。
#
# prerun は sandbox 内で動き、worktree を作らない（sandbox 内からは起動元 repo の `.git/worktrees` に書けない）。worktree は
# wrapper が EnterWorktree で用意し（無ければ Claude Code が branch `worktree-<ディレクトリ名>` で作る）、prerun はその中で
# 作業ブランチへ `git switch` する。sandbox が書けないパス（`.githooks` 等）の中身が付け替えの前後で違う repo では
# `git switch` が `cannot create directory at '.githooks': Operation not permitted` 等で失敗する。
# そこで HEAD だけを作業ブランチへ向け、取り出せるパスだけを取り出して、取り出せないパスに skip-worktree を付ける。
# 付けずに残すと未ステージの変更・削除になり、commit 時の stage（devflow-stage.sh）がそのパスを載せる。
# `checkout-index -a` はディレクトリを作れないと最初のパスで fatal 終了するので、パスごとに取り出す。
# 付け替え前の commit にだけあって消せないファイルは一覧（worktree_leftover_list）に書き、検証用の commit と stage が外す。

WT_CHECKOUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

WT_SKIP_WORKTREE=()
WT_SWITCH_ERR=""

# githooks(5) のクライアント側の hook 名（サーバー側の pre-receive / update 等は worktree の commit・push で動かない）
WT_CLIENT_HOOK_EVENTS=(
    applypatch-msg pre-applypatch post-applypatch
    pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit
    pre-rebase post-checkout post-merge pre-push
    reference-transaction pre-auto-gc post-rewrite sendemail-validate post-index-change
)

# git worktree list --porcelain はシンボリックリンク解決済みの物理パスを報告する（macOS の /var -> /private/var 等）。
# 登録済み worktree との突合せはこの物理パスで行う。
canon_path() {
    local p="$1" dir base
    if [[ -e "$p" ]]; then
        (cd "$p" 2>/dev/null && pwd -P) || printf '%s' "$p"
    else
        dir="$(dirname "$p")"
        base="$(basename "$p")"
        if [[ -d "$dir" ]]; then
            printf '%s/%s' "$(cd "$dir" && pwd -P)" "$base"
        else
            printf '%s' "$p"
        fi
    fi
}

# worktree_fresh_branch <wt>
#   Claude Code が EnterWorktree({name}) で worktree を作った直後の branch 名（`worktree-<worktree のディレクトリ名>`）
worktree_fresh_branch() {
    printf 'worktree-%s' "$(basename "$1")"
}

# worktree_toplevel_of_cwd: cwd を含む作業ツリーの物理パス（git の作業ツリーの中でなければ空）
worktree_toplevel_of_cwd() {
    local top
    top="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
    canon_path "$top"
}

# worktree_has_symlink_leading_path <wt> <path>
#   <wt> からの相対パス <path> の親ディレクトリのどれかが symlink か、ディレクトリでなければ 0
worktree_has_symlink_leading_path() {
    local wt="$1" d="$2"
    while [[ "$d" == */* ]]; do
        d="${d%/*}"
        if [[ -L "$wt/$d" || ! -d "$wt/$d" ]]; then
            return 0
        fi
    done
    return 1
}

# worktree_is_hook_name <name>: <name> が WT_CLIENT_HOOK_EVENTS のどれかなら 0
worktree_is_hook_name() {
    local event
    for event in "${WT_CLIENT_HOOK_EVENTS[@]}"; do
        [[ "$1" == "$event" ]] && return 0
    done
    return 1
}

# worktree_leftover_list <wt>
#   消せない残骸の一覧のパスを出す。一覧は worktree 専用の git dir の下の NUL 区切りのファイルで、付け替え前の commit にだけ
#   あって作業ツリーから消せなかったファイル（sandbox が書き換えを拒否するパス）を持つ。書くのは worktree_align だけで、
#   検証用の commit と stage（devflow-stage.sh）が同じ規則で外す。共有の info/exclude には書かない（他の worktree の
#   untracked まで隠れる）。無ければ空として読む。
worktree_leftover_list() {
    local dir
    dir="$(git -C "$1" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || return 1
    printf '%s/devflow-leftover-paths' "$dir"
}

# worktree_align <wt> <from> <paths>
#   作業ツリーを index（HEAD の tree を指している）に揃える。付け替えと、失敗した付け替えの巻き戻しの両方がこれを通る。
#   <paths>（NUL 区切りのファイル）のパスを取り出し、<from>（揃える前に作業ツリーが指していた commit）にだけあるファイルを消す。
#     取り出せないパス — WT_SKIP_WORKTREE に入れて skip-worktree を付ける（付けずに残すと未ステージの変更・削除になり、
#       stage がそのパスを載せる）
#     消せないファイル — 一覧（worktree_leftover_list）に書く。前の一覧のパスも消し直し、消せた・無くなった・追跡される
#       ようになったパスは一覧から外す。ディレクトリは載せない
#   親ディレクトリのどれかが symlink（揃える先の tree が置いたもの）のパスは作業ツリーに無いので消さない
#   （辿ると symlink の先の別のファイルを消す。git も symlink を辿って消さない）。
#   消せないファイルの basename が hook 名（WT_CLIENT_HOOK_EVENTS）なら一覧に書かずに失敗する — hook の設定
#   （core.hooksPath・husky の `.husky/_` 等）は作業ツリーのファイルを実行するので、揃える先の tree に無い hook が
#   worktree での commit・push（人が sandbox の外で実行する回収手順を含む）で動く。
#   失敗（消せない hook がある・一覧を書けない・skip-worktree を付けられない）は WT_SWITCH_ERR に理由を入れて 1。
worktree_align() {
    local wt="$1" from="$2" paths="$3" p out listfile work
    local hooks=()
    WT_SKIP_WORKTREE=()
    while IFS= read -r -d '' p; do
        git -C "$wt" checkout-index -f -- "$p" >/dev/null 2>&1 || WT_SKIP_WORKTREE+=("$p")
    done <"$paths"
    if ! listfile="$(worktree_leftover_list "$wt")"; then
        WT_SWITCH_ERR="worktree ${wt} の git dir を解決できなかった"
        return 1
    fi
    work="$(mktemp -d "${TMPDIR:-/tmp}/worktree-align.XXXXXX")"
    { [[ ! -f "$listfile" ]] || cat "$listfile"
      git -C "$wt" diff --name-only --no-renames --diff-filter=D -z "$from" HEAD 2>/dev/null || true; } | sort -zu >"$work/candidates"
    : >"$work/left"
    while IFS= read -r -d '' p; do
        [[ -n "$p" ]] || continue
        git -C "$wt" --literal-pathspecs ls-files --error-unmatch -- "$p" >/dev/null 2>&1 && continue
        worktree_has_symlink_leading_path "$wt" "$p" && continue
        [[ -d "$wt/$p" && ! -L "$wt/$p" ]] && continue
        rm -f -- "$wt/$p" 2>/dev/null || true
        if [[ -e "$wt/$p" || -L "$wt/$p" ]]; then
            printf '%s\0' "$p" >>"$work/left"
            worktree_is_hook_name "${p##*/}" && hooks+=("$p")
        fi
    done <"$work/candidates"
    if [[ ${#hooks[@]} -gt 0 ]]; then
        rm -rf "$work"
        WT_SWITCH_ERR="消せない hook の残骸がある（${hooks[*]}）。残すと揃える先の tree に無い hook が worktree での commit・push で実行されるので、付け替えない"
        return 1
    fi
    if [[ -s "$work/left" ]]; then
        out="$(cp "$work/left" "$listfile" 2>&1)"
    else
        out="$(rm -f -- "$listfile" 2>&1)"
    fi || {
        rm -rf "$work"
        WT_SWITCH_ERR="消せない残骸の一覧 ${listfile} を書けなかった: ${out}"
        return 1
    }
    rm -rf "$work"
    if [[ ${#WT_SKIP_WORKTREE[@]} -gt 0 ]] \
        && ! out="$(git -C "$wt" update-index --skip-worktree -- "${WT_SKIP_WORKTREE[@]}" 2>&1)"; then
        WT_SWITCH_ERR="取り出せないパスに skip-worktree を付けられなかった: ${out}"
        return 1
    fi
    return 0
}

# worktree_switch_back <wt> <old> <old-ref> <new> <index-copy>
#   HEAD を動かした後に失敗した付け替えを巻き戻す。HEAD を付け替え前の ref（<old-ref>。detached なら空で <old>）へ、
#   index を付け替え前の写しへ戻し、worktree_align で作業ツリーを付け替え前の commit に揃える。
#   部分 checkout の worktree を残すと、再実行が partial_checkout_error で止まり続ける。
worktree_switch_back() {
    local wt="$1" old="$2" old_ref="$3" new="$4" index_copy="$5" real_index paths rc=0 err="$WT_SWITCH_ERR"
    if [[ -n "$old_ref" ]]; then
        git -C "$wt" symbolic-ref HEAD "$old_ref" >/dev/null 2>&1 || rc=1
    else
        git -C "$wt" update-ref --no-deref HEAD "$old" >/dev/null 2>&1 || rc=1
    fi
    real_index="$(git -C "$wt" rev-parse --path-format=absolute --git-path index 2>/dev/null)" \
        && cp -p "$index_copy" "$real_index" 2>/dev/null || rc=1
    if [[ "$rc" -eq 0 ]]; then
        paths="$(mktemp "${TMPDIR:-/tmp}/worktree-checkout.XXXXXX")"
        git -C "$wt" diff --name-only --no-renames --diff-filter=d -z "$new" "$old" >"$paths" 2>/dev/null || rc=1
        worktree_align "$wt" "$new" "$paths" || rc=1
        rm -f "$paths"
        git -C "$wt" update-index -q --refresh >/dev/null 2>&1 || true
    fi
    WT_SKIP_WORKTREE=()
    WT_SWITCH_ERR="$err"
    [[ "$rc" -eq 0 ]] || WT_SWITCH_ERR="${err}; 付け替え前の commit（${old}）へ戻せなかった"
    return "$rc"
}

# worktree_switch <wt> <branch> <start>
#   worktree <wt>（cwd がその中にある）を branch へ付け替える。branch が無ければ <start> から --no-track で作り
#   （起動元 repo の .git/config に upstream を書かない）、あればそのまま switch する。成功で 0。WT_SKIP_WORKTREE に
#   skip-worktree を付けたパス（全パスを取り出せたときは空）、失敗時は WT_SWITCH_ERR にエラーを入れる。
#   呼び出し側は、未コミットの変更が無いことを確かめてから呼ぶ（部分 checkout は作業ツリーを上書きする）。
#   `git switch` が書けないパスに当たったときの終わり方は 2 通りあり、終了コードではなく HEAD で見分ける:
#     HEAD が branch を指している — 置き換えられない既存ファイル（`unable to unlink old ...`）は fatal にならず、
#       index と食い違ったまま残る。食い違うパスだけを取り出し直す
#     HEAD が動いていない — ディレクトリを作れない等の fatal。HEAD だけを branch へ向け、index を branch の tree から
#       作って全パスを取り出す
#   どちらも作業ツリーは worktree_align で branch の tree に揃える。付け替え前の commit にだけあって消せないファイルが
#   残っても付け替えは成功で、そのパスは一覧（worktree_leftover_list）に載る。HEAD が動いた後の失敗は
#   worktree_switch_back で付け替え前の commit に戻してから 1 を返す。
worktree_switch() {
    local wt="$1" branch="$2" start="$3" full_err out list old old_ref cur wtlist real_index index_copy
    WT_SKIP_WORKTREE=()
    WT_SWITCH_ERR=""
    if ! old="$(git -C "$wt" rev-parse --verify --quiet 'HEAD^{commit}' 2>&1)"; then
        WT_SWITCH_ERR="worktree ${wt} の HEAD を読めなかった: ${old}"
        return 1
    fi
    old_ref="$(git -C "$wt" symbolic-ref -q HEAD 2>/dev/null)" || old_ref=""
    list="$(mktemp "${TMPDIR:-/tmp}/worktree-checkout.XXXXXX")"
    index_copy="$(mktemp "${TMPDIR:-/tmp}/worktree-checkout.XXXXXX")"
    # 巻き戻しに使う index の写しは付け替える前に取る（mtime を残す。verify-snapshot.sh と同じ理由）
    if ! real_index="$(git -C "$wt" rev-parse --path-format=absolute --git-path index 2>&1)" \
        || ! out="$(cp -p "$real_index" "$index_copy" 2>&1)"; then
        rm -f "$list" "$index_copy"
        WT_SWITCH_ERR="worktree ${wt} の index を写せなかった: ${out:-$real_index}"
        return 1
    fi
    if git -C "$wt" show-ref --verify --quiet "refs/heads/${branch}"; then
        full_err="$(git -C "$wt" switch "$branch" 2>&1)" || true
    else
        full_err="$(git -C "$wt" switch --no-track -c "$branch" "$start" 2>&1)" || true
    fi
    cur="$(git -C "$wt" symbolic-ref --short -q HEAD 2>/dev/null)" || cur=""
    if [[ "$cur" == "$branch" ]]; then
        git -C "$wt" update-index -q --refresh >/dev/null 2>&1 || true
        git -C "$wt" ls-files -m -z >"$list"
    else
        # 取り出し以外の失敗（branch が別の worktree で checkout 済み・起点を解決できない等）は部分 checkout にせず、
        # `git switch` のエラーを返す。symbolic-ref は二重 checkout を検査しないので、ここで確かめる
        # （一覧は先に取り切る。pipe で grep -q へ渡すと、一致で grep が先に終わったとき pipefail で不一致に見える）
        wtlist="$(git -C "$wt" worktree list --porcelain 2>/dev/null)" || wtlist=""
        if [[ -z "$wtlist" ]] || grep -qxF -- "branch refs/heads/${branch}" <<<"$wtlist"; then
            rm -f "$list" "$index_copy"
            WT_SWITCH_ERR="$full_err"
            return 1
        fi
        if ! git -C "$wt" show-ref --verify --quiet "refs/heads/${branch}" \
            && ! git -C "$wt" branch --no-track "$branch" "$start" >/dev/null 2>&1; then
            rm -f "$list" "$index_copy"
            WT_SWITCH_ERR="$full_err"
            return 1
        fi
        if ! out="$(git -C "$wt" symbolic-ref HEAD "refs/heads/${branch}" 2>&1)"; then
            rm -f "$list" "$index_copy"
            WT_SWITCH_ERR="${full_err}; 部分 checkout で ${branch} へ付け替えられなかった: ${out}"
            return 1
        fi
        if ! out="$(git -C "$wt" read-tree HEAD 2>&1)"; then
            WT_SWITCH_ERR="${full_err}; 部分 checkout で ${branch} へ付け替えられなかった: ${out}"
            worktree_switch_back "$wt" "$old" "$old_ref" "refs/heads/${branch}" "$index_copy" || true
            rm -f "$list" "$index_copy"
            return 1
        fi
        git -C "$wt" ls-files -z >"$list"
    fi
    if ! worktree_align "$wt" "$old" "$list"; then
        WT_SWITCH_ERR="${full_err:+${full_err}; }${WT_SWITCH_ERR}"
        worktree_switch_back "$wt" "$old" "$old_ref" "refs/heads/${branch}" "$index_copy" || true
        rm -f "$list" "$index_copy"
        return 1
    fi
    rm -f "$list" "$index_copy"
    # 取り出したファイルの stat を index に載せる（載せないと以後の git status が毎回全ファイルを読み直す）
    git -C "$wt" update-index -q --refresh >/dev/null 2>&1 || true
    return 0
}

# skip_worktree_json: WT_SKIP_WORKTREE を JSON 配列で出す
skip_worktree_json() {
    if [[ ${#WT_SKIP_WORKTREE[@]} -eq 0 ]]; then
        printf '[]'
        return
    fi
    printf '%s\n' "${WT_SKIP_WORKTREE[@]}" | jq -R . | jq -sc .
}

# hooks_not_running_json <wt>
#   repo が追跡している hook のうち、worktree で動かない event を JSON 配列で出す（無ければ []）。追跡の判定は basename が
#   WT_CLIENT_HOOK_EVENTS に一致するファイル（skip-worktree の有無を問わない）。動かない判定は `git hook list <event>` の
#   exit 1 だけ（0 = ある。それ以外は git が判定できていないので数えない）。相対の core.hooksPath は worktree の中で解決されるので、
#   `.husky` を取り出せない worktree や生成物の `.husky/_` が無い worktree では失敗を出さずに hook なしになる。開示専用で、
#   失敗しても run を止めない。`git hook list` は hook を実行しない（prerun は repo の任意コードを実行しない）。
hooks_not_running_json() {
    local wt="$1" tracked event rc
    local events=()
    tracked="$(git -C "$wt" ls-files -z 2>/dev/null | tr '\0' '\n' | sed 's|.*/||')" || tracked=""
    for event in "${WT_CLIENT_HOOK_EVENTS[@]}"; do
        grep -qxF -- "$event" <<<"$tracked" || continue
        rc=0
        git -C "$wt" hook list "$event" >/dev/null 2>&1 || rc=$?
        if [[ "$rc" -eq 1 ]]; then
            events+=("$event")
        fi
    done
    if [[ ${#events[@]} -eq 0 ]]; then
        printf '[]'
        return
    fi
    printf '%s\n' "${events[@]}" | jq -R . | jq -sc .
}

# partial_checkout_error <wt>
#   再利用する worktree に skip-worktree の付いていない未ステージの削除があれば、エラー文を stdout に出して 1 を返す。
#   取り出していないパス（部分 checkout）と作業中の削除は区別できないので、取り出し直さずに止める
#   （取り出し直すと作業中の削除を黙って戻す。残したまま進むと commit 時の stage が削除を載せる）。
partial_checkout_error() {
    local wt="$1" deleted n
    if ! deleted="$(git -C "$wt" ls-files --deleted 2>/dev/null)"; then
        printf 'worktree %s の未ステージの削除を判定できなかった' "$wt"
        return 1
    fi
    [[ -z "$deleted" ]] && return 0
    n="$(printf '%s\n' "$deleted" | wc -l | tr -d ' ')"
    printf 'worktree %s に未ステージの削除が %s 件ある（部分 checkout の疑い。例: %s）。commit 時に削除が stage されるので再利用しない。git worktree remove %s で削除してから再実行する（付け替えでは取り出せないパスに skip-worktree を付ける）' \
        "$wt" "$n" "$(printf '%s\n' "$deleted" | head -n 3 | paste -sd ',' -)" "$wt"
    return 1
}

# worktree_dirty <wt>
#   worktree に未コミットの変更があれば `dirty` を、無ければ何も出さずに 0 を返す。判定できなければ理由を出して 1。
#   作業ツリーを直接読まず、検証用の commit（verify-snapshot commit）の tree を HEAD の tree と比べる — commit される tree と
#   同じ規則で見るので、`.devflow-tmp` と消せない残骸の一覧のパスだけが残る worktree は変更なしになる。
#   実 index と HEAD の差（stage 済みの変更）も変更ありとする。
worktree_dirty() {
    local wt="$1" out tree head_tree
    if ! out="$(bash "$WT_CHECKOUT_DIR/verify-snapshot.sh" commit "$wt" 2>&1)"; then
        printf '%s' "$out"
        return 1
    fi
    tree="$(tail -n 1 <<<"$out" | jq -r '.tree // empty' 2>/dev/null)" || tree=""
    if [[ -z "$tree" ]] || ! head_tree="$(git -C "$wt" rev-parse --verify --quiet 'HEAD^{tree}' 2>/dev/null)"; then
        printf '検証用の commit の tree を読めなかった: %s' "$out"
        return 1
    fi
    if [[ "$tree" != "$head_tree" ]]; then
        printf 'dirty'
        return 0
    fi
    # 検証用の commit は作業ツリーから作るので、実 index にだけある変更（stage した後に作業ツリーを HEAD に戻した等）が
    # 見えない。付け替えの部分 checkout は実 index を HEAD の tree で置き換えるので、ここで実 index を HEAD と比べる
    local rc=0
    git -C "$wt" diff --cached --quiet HEAD -- >/dev/null 2>&1 || rc=$?
    case "$rc" in
        0) ;;
        1) printf 'dirty' ;;
        *) printf 'worktree %s の index を HEAD と比べられなかった' "$wt"; return 1 ;;
    esac
}

# exclude_devflow_tmp <wt>
#   run の scratch（`.devflow-tmp/`）を worktree 共有の info/exclude に足す。対象 repo が `.gitignore` に
#   `.devflow-tmp/` を持たないと、pr-fixer の commit や commit-ensure の stage（`git add --ignore-removal .`）が
#   prerun-setup.json（作者マシンの絶対パスと issue 本文）や isolation probe を PR に commit する。
#   追跡ファイル（`.gitignore`）は書かない。既に ignore されていれば何もしない。書けなければ stderr に出して 1 を返す。
exclude_devflow_tmp() {
    local wt="$1" path err
    git -C "$wt" check-ignore -q .devflow-tmp/ 2>/dev/null && return 0
    if ! path="$(git -C "$wt" rev-parse --path-format=absolute --git-path info/exclude 2>&1)"; then
        echo "exclude_devflow_tmp: info/exclude のパスを解決できなかった: ${path}" >&2
        return 1
    fi
    # 末尾に改行の無い既存行へ連結しない
    if ! err="$( {
        mkdir -p "$(dirname "$path")" \
            && { [[ ! -s "$path" || -z "$(tail -c 1 "$path")" ]] || printf '\n' >>"$path"; } \
            && printf '/.devflow-tmp/\n' >>"$path"
    } 2>&1 )"; then
        echo "exclude_devflow_tmp: ${path} に書けなかった: ${err}" >&2
        return 1
    fi
}
