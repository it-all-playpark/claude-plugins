# worktree-checkout.sh - 作業ブランチへの付け替え・部分 checkout の検査・run の scratch の除外（source 専用。単体では実行しない）
# dev-flow-prerun（dev-flow/scripts/prerun.sh）と pr-iterate-prerun（pr-iterate-prerun.sh）が使う。
#
# prerun は sandbox 内で動き、worktree を作らない（sandbox 内からは起動元 repo の `.git/worktrees` に書けない）。worktree は
# wrapper が EnterWorktree で用意し（無ければ Claude Code が branch `worktree-<ディレクトリ名>` で作る）、prerun はその中で
# 作業ブランチへ `git switch` する。sandbox が書けないパス（`.githooks` 等）の中身が付け替えの前後で違う repo では
# `git switch` が `cannot create directory at '.githooks': Operation not permitted` 等で失敗する。
# そこで HEAD だけを作業ブランチへ向け、作業ツリーを付け替え先の tree に揃える（worktree_sync_tree）。揃えられないパスは
# 取り出せない（`.githooks` 等）・消せない（付け替え前の commit にだけある `.mcp.json` 等）のどちらも同じ一覧に入れ、
# git の操作から外す。外さずに残すと未ステージの変更・削除・untracked になり、commit 時の `git add -A` がそのパスを stage する。
# `checkout-index -a` はディレクトリを作れないと最初のパスで fatal 終了するので、パスごとに取り出す。

# 揃えられなかったパスの全体（tracked が先、untracked が後）と、その tracked な部分（skip-worktree を付けたパス）
WT_UNSYNCED=()
WT_SKIP_WORKTREE=()
WT_SWITCH_ERR=""
WT_SYNC_ERR=""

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

# worktree_unsynced_exclude_set <info/exclude のパス> <worktree の物理パス> [<path>...]
#   info/exclude の中の、その worktree の印付きブロックを <path>... の除外パターンに置き換える（<path> が無ければブロックを
#   消す）。info/exclude は全 worktree が共有するので、どの worktree の分かを印の行に持たせ、worktree-teardown が
#   その worktree のブロックだけを消せるようにする。ブロックの外の行は変えない。書けなければ stderr に出して 1 を返す。
worktree_unsynced_exclude_set() {
    local path="$1" key="$2" tmp p err
    shift 2
    local begin="# >>> dev-flow unsynced paths: ${key}" end="# <<< dev-flow unsynced paths: ${key}"
    if [[ $# -eq 0 ]] && ! grep -qxF -- "$begin" "$path" 2>/dev/null; then
        return 0
    fi
    tmp="$(mktemp "${TMPDIR:-/tmp}/worktree-exclude.XXXXXX")"
    if ! err="$( {
        {
            if [[ -e "$path" ]]; then
                WT_BLOCK_BEGIN="$begin" WT_BLOCK_END="$end" awk '
                    $0 == ENVIRON["WT_BLOCK_BEGIN"] { skip = 1; next }
                    $0 == ENVIRON["WT_BLOCK_END"] { skip = 0; next }
                    !skip { print }
                ' "$path"
            fi
            if [[ $# -gt 0 ]]; then
                printf '%s\n' "$begin"
                for p in "$@"; do
                    # 先頭の / で repo ルートに固定し、glob の記号はそのパスだけに一致するようエスケープする
                    printf '/%s\n' "$(printf '%s' "$p" | sed 's/[\\*?[]/\\&/g')"
                done
                printf '%s\n' "$end"
            fi
        } >"$tmp" && mkdir -p "$(dirname "$path")" && cat "$tmp" >"$path"
    } 2>&1 )"; then
        rm -f "$tmp"
        echo "worktree_unsynced_exclude_set: ${path} に書けなかった: ${err}" >&2
        return 1
    fi
    rm -f "$tmp"
}

# worktree_sync_tree <wt> <from>
#   worktree <wt> の作業ツリーを index（HEAD の tree を読み込み済み）に揃える。index と食い違うパスを取り出し、
#   commit <from> にだけあるパスを消す。揃えられなかったパスは WT_UNSYNCED に入れ、git の操作から外す:
#     tracked（取り出せない）— skip-worktree を付ける（WT_SKIP_WORKTREE）
#     untracked（消せない）— info/exclude の印付きブロックに足す
#   外せなければ WT_SYNC_ERR にエラーを入れて 1 を返す（WT_UNSYNCED / WT_SKIP_WORKTREE は空）。
worktree_sync_tree() {
    local wt="$1" from="$2" list p out
    local tracked=() untracked=()
    WT_UNSYNCED=()
    WT_SKIP_WORKTREE=()
    WT_SYNC_ERR=""
    list="$(mktemp "${TMPDIR:-/tmp}/worktree-checkout.XXXXXX")"
    git -C "$wt" update-index -q --refresh >/dev/null 2>&1 || true
    git -C "$wt" ls-files -m -z >"$list" 2>/dev/null || : >"$list"
    while IFS= read -r -d '' p; do
        git -C "$wt" checkout-index -f -- "$p" >/dev/null 2>&1 || tracked+=("$p")
    done <"$list"
    # <from> にだけあるパスは作業ツリーから消す（残すと untracked になり、commit 時の `git add -A` が stage する）。
    # 親ディレクトリのどれかが symlink（HEAD の tree が置いたもの）なら、そのパスは作業ツリーに無いので消さない
    # （辿ると symlink の先の別のファイルを消す。git も symlink を辿って消さない）
    git -C "$wt" diff --name-only --no-renames --diff-filter=D -z "$from" HEAD >"$list" 2>/dev/null || : >"$list"
    # そのパスが（symlink でない）ディレクトリなら、HEAD の tree が置いたもの（旧ファイル `tools` が新しい tree で
    # `tools/run.sh` に置き換わった等）で、<from> のファイルは残っていない。残存扱いにすると共有の info/exclude が
    # ディレクトリごと隠す（他の worktree の同名ディレクトリの untracked も git status・`git add -A` から消える）
    while IFS= read -r -d '' p; do
        worktree_has_symlink_leading_path "$wt" "$p" && continue
        [[ -d "$wt/$p" && ! -L "$wt/$p" ]] && continue
        rm -f -- "$wt/$p" 2>/dev/null || untracked+=("$p")
    done <"$list"
    rm -f "$list"
    # 除外パターンは 1 行 1 パターンなので、改行を含むパスは 1 つのパスに固定して書けない（2 行目以降が全 worktree の
    # 任意のパスを隠すパターンになる）。共有の info/exclude を書かずに失敗する（呼び出し側が付け替え前へ戻す）
    for p in ${untracked[@]+"${untracked[@]}"}; do
        if [[ "$p" == *$'\n'* || "$p" == *$'\r'* ]]; then
            WT_SYNC_ERR="改行を含む消せないパスは info/exclude で外せない: $(printf '%q' "$p")"
            return 1
        fi
    done
    if [[ ${#tracked[@]} -gt 0 ]] \
        && ! out="$(git -C "$wt" update-index --skip-worktree -- "${tracked[@]}" 2>&1)"; then
        WT_SYNC_ERR="取り出せないパスに skip-worktree を付けられなかった: ${out}"
        return 1
    fi
    # 前の付け替えが残したこの worktree のブロックも、今回の一覧に置き換える（消せたパスを除外したままにしない）
    if ! out="$(git -C "$wt" rev-parse --path-format=absolute --git-path info/exclude 2>&1)" \
        || ! out="$(worktree_unsynced_exclude_set "$out" "$(canon_path "$wt")" ${untracked[@]+"${untracked[@]}"} 2>&1)"; then
        WT_SYNC_ERR="消せないパスを info/exclude で git の操作から外せなかった: ${out}"
        return 1
    fi
    WT_SKIP_WORKTREE=(${tracked[@]+"${tracked[@]}"})
    WT_UNSYNCED=(${tracked[@]+"${tracked[@]}"} ${untracked[@]+"${untracked[@]}"})
    # 取り出したファイルの stat を index に載せる（載せないと以後の git status が毎回全ファイルを読み直す）
    git -C "$wt" update-index -q --refresh >/dev/null 2>&1 || true
    return 0
}

# worktree_switch <wt> <branch> <start>
#   worktree <wt>（cwd がその中にある）を branch へ付け替える。branch が無ければ <start> から --no-track で作り
#   （起動元 repo の .git/config に upstream を書かない）、あればそのまま switch する。成功で 0。WT_UNSYNCED に
#   揃えられなかったパス、WT_SKIP_WORKTREE にその tracked な部分（全パスを揃えられたときはどちらも空）、失敗時は
#   WT_SWITCH_ERR にエラーを入れる。
#   呼び出し側は、未コミットの変更が無いことを確かめてから呼ぶ（部分 checkout は作業ツリーを上書きする）。
#   `git switch` が書けないパスに当たったときの終わり方は 2 通りあり、終了コードではなく HEAD で見分ける:
#     HEAD が branch を指している — 置き換えられない・消せない既存ファイル（`unable to unlink old ...`）は fatal に
#       ならず、index と食い違ったまま残る
#     HEAD が動いていない — ディレクトリを作れない等の fatal。HEAD だけを branch へ向け、index を branch の tree から作る
#   どちらも worktree_sync_tree で作業ツリーを揃える。HEAD を動かした後に失敗したら、同じ手順で付け替え前の commit へ
#   戻してから 1 を返す（HEAD だけ動いた部分 checkout を残すと、再実行が partial_checkout_error で止まり続ける）。
worktree_switch() {
    local wt="$1" branch="$2" start="$3" full_err out old old_ref new cur wtlist
    WT_UNSYNCED=()
    WT_SKIP_WORKTREE=()
    WT_SWITCH_ERR=""
    if ! old="$(git -C "$wt" rev-parse --verify --quiet 'HEAD^{commit}' 2>&1)"; then
        WT_SWITCH_ERR="worktree ${wt} の HEAD を読めなかった: ${old}"
        return 1
    fi
    old_ref="$(git -C "$wt" symbolic-ref -q HEAD 2>/dev/null)" || old_ref=""
    if git -C "$wt" show-ref --verify --quiet "refs/heads/${branch}"; then
        full_err="$(git -C "$wt" switch "$branch" 2>&1)" || true
    else
        full_err="$(git -C "$wt" switch --no-track -c "$branch" "$start" 2>&1)" || true
    fi
    cur="$(git -C "$wt" symbolic-ref --short -q HEAD 2>/dev/null)" || cur=""
    if [[ "$cur" != "$branch" ]]; then
        # 取り出し以外の失敗（branch が別の worktree で checkout 済み・起点を解決できない等）は部分 checkout にせず、
        # `git switch` のエラーを返す。symbolic-ref は二重 checkout を検査しないので、ここで確かめる
        # （一覧は先に取り切る。pipe で grep -q へ渡すと、一致で grep が先に終わったとき pipefail で不一致に見える）
        wtlist="$(git -C "$wt" worktree list --porcelain 2>/dev/null)" || wtlist=""
        if [[ -z "$wtlist" ]] || grep -qxF -- "branch refs/heads/${branch}" <<<"$wtlist"; then
            WT_SWITCH_ERR="$full_err"
            return 1
        fi
        if ! git -C "$wt" show-ref --verify --quiet "refs/heads/${branch}" \
            && ! git -C "$wt" branch --no-track "$branch" "$start" >/dev/null 2>&1; then
            WT_SWITCH_ERR="$full_err"
            return 1
        fi
        if ! out="$(git -C "$wt" symbolic-ref HEAD "refs/heads/${branch}" 2>&1)" \
            || ! out="$(git -C "$wt" read-tree HEAD 2>&1)"; then
            WT_SWITCH_ERR="${full_err}; 部分 checkout で ${branch} へ付け替えられなかった: ${out}"
            worktree_switch_rollback "$wt" "$old" "$old_ref" "refs/heads/${branch}"
            return 1
        fi
    fi
    if ! worktree_sync_tree "$wt" "$old"; then
        WT_SWITCH_ERR="${full_err:+${full_err}; }${WT_SYNC_ERR}"
        new="$(git -C "$wt" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null)" || new="refs/heads/${branch}"
        worktree_switch_rollback "$wt" "$old" "$old_ref" "$new"
        return 1
    fi
    return 0
}

# worktree_switch_rollback <wt> <old> <old_ref> <new>
#   付け替えの途中で失敗した worktree の HEAD・index・作業ツリーを、付け替え前の commit <old>（HEAD が指していた ref は
#   <old_ref>。detached なら空）へ戻す。作業ツリーは付け替えと同じ worktree_sync_tree で揃える（<new> は付け替え先の commit）。
#   戻すこと自体の失敗は WT_SWITCH_ERR に足す。WT_UNSYNCED / WT_SKIP_WORKTREE は空にして返す（付け替えは成立していない）。
worktree_switch_rollback() {
    local wt="$1" old="$2" old_ref="$3" new="$4" out
    if [[ -n "$old_ref" ]]; then
        out="$(git -C "$wt" symbolic-ref HEAD "$old_ref" 2>&1)" \
            || WT_SWITCH_ERR="${WT_SWITCH_ERR}; HEAD を ${old_ref} へ戻せなかった: ${out}"
    else
        out="$(git -C "$wt" update-ref --no-deref HEAD "$old" 2>&1)" \
            || WT_SWITCH_ERR="${WT_SWITCH_ERR}; HEAD を ${old} へ戻せなかった: ${out}"
    fi
    if ! out="$(git -C "$wt" read-tree "$old" 2>&1)"; then
        WT_SWITCH_ERR="${WT_SWITCH_ERR}; index を ${old} へ戻せなかった: ${out}"
    elif ! worktree_sync_tree "$wt" "$new"; then
        WT_SWITCH_ERR="${WT_SWITCH_ERR}; 付け替え前の commit へ戻す途中で失敗した: ${WT_SYNC_ERR}"
    fi
    WT_UNSYNCED=()
    WT_SKIP_WORKTREE=()
}

# wt_paths_json [<path>...]: パスの並びを JSON 配列で出す（無ければ []）
wt_paths_json() {
    if [[ $# -eq 0 ]]; then
        printf '[]'
        return
    fi
    printf '%s\n' "$@" | jq -R . | jq -sc .
}

# skip_worktree_json: WT_SKIP_WORKTREE を JSON 配列で出す
skip_worktree_json() {
    wt_paths_json ${WT_SKIP_WORKTREE[@]+"${WT_SKIP_WORKTREE[@]}"}
}

# unsynced_paths_json: WT_UNSYNCED を JSON 配列で出す
unsynced_paths_json() {
    wt_paths_json ${WT_UNSYNCED[@]+"${WT_UNSYNCED[@]}"}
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
#   （取り出し直すと作業中の削除を黙って戻す。残したまま進むと commit 時の `git add -A` が削除を stage する）。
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
