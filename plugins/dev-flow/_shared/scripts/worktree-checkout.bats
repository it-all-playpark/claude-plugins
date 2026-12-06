#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/worktree-checkout.sh の worktree_switch（Claude Code が作った直後の worktree を作業ブランチへ
# 付け替える。git switch が失敗したら部分 checkout。消せない残骸は一覧に書き、HEAD を動かした後の失敗は巻き戻す）と
# hooks_not_running_json（worktree で動かない追跡 hook の列挙）。
# prerun を通した部分 checkout は dev-flow/scripts/prerun.bats の (9e-f) が見る。
# fixture は husky の形: 追跡するのは .husky/<event> で、core.hooksPath の先の生成物 .husky/_ はメイン checkout にだけある。

SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)/worktree-checkout.sh"

setup() {
    # shellcheck source=worktree-checkout.sh
    source "$SCRIPT"
    ROOT="$BATS_TEST_TMPDIR/root"
    WT="$BATS_TEST_TMPDIR/wt/df-1"
    git init -q -b main "$ROOT"
    git -C "$ROOT" config user.name "Test"
    git -C "$ROOT" config user.email "test@example.com"
    echo "# seed" >"$ROOT/README.md"
    git -C "$ROOT" add README.md
    git -C "$ROOT" commit -q -m "init"
    INIT="$(git -C "$ROOT" rev-parse HEAD)"
}

# Claude Code が EnterWorktree({name}) で作った直後の worktree（branch worktree-<ディレクトリ名>）を、hook を追跡する前の
# commit から作る（取り出せないパスを含む commit からは Claude Code の代役の git worktree add 自体が失敗する）
enter_fresh_worktree() {
    git -C "$ROOT" worktree add -q -b worktree-df-1 "$WT" "$INIT"
}

# 作った直後の worktree を main 起点の feature/issue-1 へ付け替える
enter_and_switch() {
    enter_fresh_worktree
    worktree_switch "$WT" feature/issue-1 main
}

# sandbox が .husky を作れない状態を、失敗する required smudge filter で作る（prerun.bats の (9e) と同じ）
deny_husky_checkout() {
    echo '.husky/** filter=deny' >"$ROOT/.git/info/attributes"
    git -C "$ROOT" config filter.deny.smudge false
    git -C "$ROOT" config filter.deny.clean cat
    git -C "$ROOT" config filter.deny.required true
}

# 消せない残骸の一覧（worktree 専用の git dir の下・NUL 区切り）を 1 行 1 パスで出す。無ければ空
leftover_paths() {
    local f
    f="$(worktree_leftover_list "$WT")"
    [[ -f "$f" ]] || return 0
    tr '\0' '\n' <"$f"
}

# 付け替え前の commit（INIT）にだけ .husky/<名前>... を持たせる（main では消す）
track_old_husky_files() {
    local name
    mkdir -p "$ROOT/.husky"
    for name in "$@"; do
        echo "old" >"$ROOT/.husky/$name"
    done
    git -C "$ROOT" add .husky
    git -C "$ROOT" commit -q -m "old husky files"
    INIT="$(git -C "$ROOT" rev-parse HEAD)"
    git -C "$ROOT" rm -q -r .husky
    git -C "$ROOT" commit -q -m "drop old husky files"
}

# ---- worktree_switch ----

@test "worktree_switch: branch が無ければ起点から track なしで作って付け替え、skip-worktree を付けない" {
    echo "later" >>"$ROOT/README.md"
    git -C "$ROOT" commit -q -am "later"
    enter_fresh_worktree

    worktree_switch "$WT" feature/issue-1 main
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
    [ "$(git -C "$ROOT" log -g --format=%gs refs/heads/feature/issue-1 -- | tail -n 1)" = "branch: Created from main" ]
    run git -C "$ROOT" config --get "branch.feature/issue-1.merge"
    [ "$status" -ne 0 ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

@test "worktree_switch: local の既存 branch は作り直さず（起点を使わず）そのまま switch する" {
    git -C "$ROOT" branch -q feature/issue-1 "$INIT"
    echo "later" >>"$ROOT/README.md"
    git -C "$ROOT" commit -q -am "later"
    enter_fresh_worktree

    worktree_switch "$WT" feature/issue-1 main
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$INIT" ]
}

@test "worktree_switch: 取り出せないパスを含む repo -> 部分 checkout で付け替え、取り出せないパスに skip-worktree を付けて status が空" {
    # 付け替え前の commit にだけあるファイルは作業ツリーに残さない
    git -C "$ROOT" mv README.md OLD.md
    echo "new" >"$ROOT/NEW.md"
    git -C "$ROOT" add NEW.md
    git -C "$ROOT" commit -q -m "rename"
    track_husky_hooks
    deny_husky_checkout
    enter_fresh_worktree
    [ -f "$WT/README.md" ]

    worktree_switch "$WT" feature/issue-1 main
    [ "$(printf '%s\n' "${WT_SKIP_WORKTREE[@]}" | sort | paste -sd ',' -)" = ".husky/commit-msg,.husky/helper.sh,.husky/pre-commit,.husky/pre-push" ]
    [ "$(skip_worktree_json | jq -c 'sort')" = '[".husky/commit-msg",".husky/helper.sh",".husky/pre-commit",".husky/pre-push"]' ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
    [ "$(git -C "$ROOT" log -g --format=%gs refs/heads/feature/issue-1 -- | tail -n 1)" = "branch: Created from main" ]
    [ -f "$WT/OLD.md" ] && [ -f "$WT/NEW.md" ]
    [ ! -e "$WT/README.md" ]
    [ ! -e "$WT/.husky/pre-commit" ]
    [ "$(git -C "$WT" ls-files -v | grep -c '^S')" -eq 4 ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
    [ -z "$(git -C "$WT" add -A --dry-run)" ]
    [ -z "$(partial_checkout_error "$WT")" ]
}

@test "worktree_switch: 付け替え先がディレクトリを symlink に置き換えた -> 付け替え前のパスを消すときに symlink の先のファイルを消さない" {
    mkdir -p "$ROOT/legacy" "$ROOT/tests"
    echo "legacy" >"$ROOT/legacy/check.test.mjs"
    echo "tests" >"$ROOT/tests/check.test.mjs"
    git -C "$ROOT" add legacy tests
    git -C "$ROOT" commit -q -m "tests"
    INIT="$(git -C "$ROOT" rev-parse HEAD)"
    git -C "$ROOT" rm -q -r legacy
    ln -s tests "$ROOT/legacy"
    git -C "$ROOT" add legacy
    git -C "$ROOT" commit -q -m "legacy -> tests"
    track_husky_hooks
    deny_husky_checkout
    enter_fresh_worktree

    worktree_switch "$WT" feature/issue-1 main
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ -L "$WT/legacy" ]
    [ "$(cat "$WT/tests/check.test.mjs")" = "tests" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

# Claude Code は sandbox の外で full checkout するので、書けないパスは古い中身で作業ツリーに既にある。git は置き換えられない
# 既存ファイルで fatal にならないことがある（`unable to unlink old ...`）。そのときも同じ結果にする
@test "worktree_switch: 書けないディレクトリに古い中身で既にあるパス -> 付け替え、そのパスに skip-worktree を付けて status が空" {
    track_husky_hooks
    git -C "$ROOT" worktree add -q -b worktree-df-1 "$WT" HEAD
    echo "#!/bin/sh # v2" >"$ROOT/.husky/pre-commit"
    echo "later" >>"$ROOT/README.md"
    git -C "$ROOT" commit -q -am "change hook"
    chmod a-w "$WT/.husky"

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    status_out="$(git -C "$WT" status --porcelain)"
    add_out="$(git -C "$WT" add -A --dry-run)"
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }
    [ "$(skip_worktree_json)" = '[".husky/pre-commit"]' ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
    [ "$(cat "$WT/README.md")" = "$(cat "$ROOT/README.md")" ]
    [ -z "$status_out" ]
    [ -z "$add_out" ]
}

# sandbox は書き換えを拒否するパス（.husky 等）の unlink も拒否する。親ディレクトリを書けなくして同じ状態にする
@test "worktree_switch: 付け替え前の commit にだけあるファイルを消せない -> 付け替えを終えて 0 を返し、そのファイルのパスを一覧に書き、共有の info/exclude を変えない" {
    track_old_husky_files old
    enter_fresh_worktree
    printf '# shared\n/scratch/\n' >"$ROOT/.git/info/exclude"
    cp "$ROOT/.git/info/exclude" "$BATS_TEST_TMPDIR/exclude.before"
    chmod a-w "$WT/.husky"

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
    [ -f "$WT/.husky/old" ]
    # ディレクトリ（.husky）ではなくファイルのパスを、worktree 専用の git dir の下に書く
    [ "$(leftover_paths)" = ".husky/old" ]
    [ "$(worktree_leftover_list "$WT")" = "$(git -C "$WT" rev-parse --path-format=absolute --git-dir)/devflow-leftover-paths" ]
    [ "$(git -C "$WT" rev-parse --path-format=absolute --git-dir)" != "$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)" ]
    cmp "$ROOT/.git/info/exclude" "$BATS_TEST_TMPDIR/exclude.before"
    [ -z "$(partial_checkout_error "$WT")" ]
}

# hook の設定は作業ツリーのファイルを実行するので、消せない hook を残して付け替えると、揃える先に無い hook が commit・push で動く
@test "worktree_switch: 付け替え前の commit にだけある hook（basename が hook 名）を消せない -> 一覧に書かず、付け替え前の commit に戻して 1 を返す" {
    track_old_husky_files pre-commit
    enter_fresh_worktree
    chmod a-w "$WT/.husky"

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 1 ]
    [[ "$WT_SWITCH_ERR" == *"消せない hook の残骸がある（.husky/pre-commit）"* ]]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$INIT" ]
    [ -z "$(leftover_paths)" ]
}

@test "worktree_dirty: stage した変更の作業ツリーを HEAD の内容に戻した worktree -> dirty" {
    enter_fresh_worktree
    echo "staged" >"$WT/README.md"
    git -C "$WT" add README.md
    echo "# seed" >"$WT/README.md"

    run worktree_dirty "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = "dirty" ]
}

@test "worktree_dirty: 変更の無い worktree -> 何も出さない" {
    enter_fresh_worktree

    run worktree_dirty "$WT"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "worktree_switch: 取り出せないパスは skip-worktree が付いて一覧に載らず、一覧のパスは後の付け替えで消せた・無くなったときに一覧から消える" {
    track_old_husky_files old gone
    track_husky_hooks
    enter_fresh_worktree
    deny_husky_checkout
    chmod a-w "$WT/.husky"

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }
    [ "$(printf '%s\n' "${WT_SKIP_WORKTREE[@]}" | sort | paste -sd ',' -)" = ".husky/commit-msg,.husky/helper.sh,.husky/pre-commit,.husky/pre-push" ]
    [ "$(git -C "$WT" ls-files -v | grep -c '^S')" -eq 4 ]
    [ "$(leftover_paths | paste -sd ',' -)" = ".husky/gone,.husky/old" ]

    # .husky/gone は付け替えの外で無くなり、.husky/old は次の付け替えで消せる
    rm "$WT/.husky/gone"
    worktree_switch "$WT" feature/issue-2 main
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-2" ]
    [ ! -e "$WT/.husky/old" ]
    [ -z "$(leftover_paths)" ]
    [ "$(git -C "$WT" ls-files -v | grep -c '^S')" -eq 4 ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

@test "worktree_switch: HEAD を動かした後の失敗（skip-worktree を付けられない）-> 同じ揃える手順で HEAD・index・作業ツリーを付け替え前の commit に戻して 1 を返す" {
    git -C "$ROOT" mv README.md OLD.md
    echo "new" >"$ROOT/NEW.md"
    git -C "$ROOT" add NEW.md
    git -C "$ROOT" commit -q -m "rename"
    track_husky_hooks
    deny_husky_checkout
    enter_fresh_worktree
    deleted_before="$(git -C "$WT" ls-files --deleted)"
    status_before="$(git -C "$WT" status --porcelain)"
    index_before="$(git -C "$WT" ls-files --stage)"

    # skip-worktree の付与だけを失敗させる
    git() {
        case " $* " in
            *" --skip-worktree "*) echo "fatal: Unable to write new index file" >&2; return 1 ;;
        esac
        command git "$@"
    }
    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    unset -f git

    [ "$rc" -eq 1 ]
    [[ "$WT_SWITCH_ERR" == *"skip-worktree を付けられなかった"* ]]
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$INIT" ]
    [ "$(git -C "$WT" ls-files --stage)" = "$index_before" ]
    [ "$(git -C "$WT" ls-files --deleted)" = "$deleted_before" ]
    [ "$(git -C "$WT" status --porcelain)" = "$status_before" ]
    [ "$(cat "$WT/README.md")" = "# seed" ]
    [ ! -e "$WT/OLD.md" ] && [ ! -e "$WT/NEW.md" ]
    [ -z "$(leftover_paths)" ]
}

@test "worktree_switch: branch が別の worktree で checkout 済み -> 部分 checkout にせず git switch のエラーを返し、HEAD を動かさない" {
    track_husky_hooks
    deny_husky_checkout
    git -C "$ROOT" branch -q feature/issue-1 "$INIT"
    git -C "$ROOT" worktree add -q "$BATS_TEST_TMPDIR/wt/other" feature/issue-1
    enter_fresh_worktree

    run worktree_switch "$WT" feature/issue-1 main
    [ "$status" -eq 1 ]
    worktree_switch "$WT" feature/issue-1 main || true
    [[ "$WT_SWITCH_ERR" == *"feature/issue-1"* ]]
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

# ---- hooks_not_running_json ----

track_husky_hooks() {
    mkdir -p "$ROOT/.husky"
    for event in pre-commit commit-msg pre-push; do
        echo "#!/bin/sh" >"$ROOT/.husky/$event"
    done
    # 追跡していても hook 名でないファイルは数えない
    echo "#!/bin/sh" >"$ROOT/.husky/helper.sh"
    git -C "$ROOT" add .husky
    git -C "$ROOT" commit -q -m "track husky hooks"
}

# メイン checkout にだけ生成物を置く（husky の prepare が書くもの。追跡しない）
generate_husky_dir() {
    mkdir -p "$ROOT/.husky/_"
    echo "*" >"$ROOT/.husky/_/.gitignore"
    for event in "$@"; do
        printf '#!/bin/sh\nexit 0\n' >"$ROOT/.husky/_/$event"
        chmod +x "$ROOT/.husky/_/$event"
    done
}

@test "相対の hooksPath + skip-worktree: 追跡する pre-commit / commit-msg / pre-push を列挙する" {
    track_husky_hooks
    generate_husky_dir pre-commit commit-msg pre-push
    git -C "$ROOT" config core.hooksPath .husky/_
    deny_husky_checkout

    enter_and_switch
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 4 ]
    [ ! -e "$WT/.husky/pre-commit" ]

    run hooks_not_running_json "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = '["pre-commit","commit-msg","pre-push"]' ]
}

@test "相対の hooksPath + hook は取り出せたが .husky/_ が無い: 追跡する pre-commit / commit-msg / pre-push を列挙する" {
    track_husky_hooks
    generate_husky_dir pre-commit commit-msg pre-push
    git -C "$ROOT" config core.hooksPath .husky/_

    enter_and_switch
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ -f "$WT/.husky/pre-commit" ]
    [ ! -e "$WT/.husky/_" ]

    run hooks_not_running_json "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = '["pre-commit","commit-msg","pre-push"]' ]
}

@test "解決先が存在する絶対パスの hooksPath: []" {
    track_husky_hooks
    generate_husky_dir pre-commit commit-msg pre-push
    git -C "$ROOT" config core.hooksPath "$ROOT/.husky/_"

    enter_and_switch

    run hooks_not_running_json "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = '[]' ]
}

@test "絶対パスの hooksPath でも解決先に無い event だけを列挙する" {
    track_husky_hooks
    generate_husky_dir pre-commit
    git -C "$ROOT" config core.hooksPath "$ROOT/.husky/_"

    enter_and_switch

    run hooks_not_running_json "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = '["commit-msg","pre-push"]' ]
}

@test "hook を追跡しない repo: core.hooksPath が解決できなくても []" {
    git -C "$ROOT" config core.hooksPath .husky/_

    enter_and_switch

    run hooks_not_running_json "$WT"
    [ "$status" -eq 0 ]
    [ "$output" = '[]' ]
}
