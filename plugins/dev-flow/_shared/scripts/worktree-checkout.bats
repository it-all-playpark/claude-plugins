#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/worktree-checkout.sh の worktree_switch（Claude Code が作った直後の worktree を作業ブランチへ
# 付け替える。git switch が失敗したら部分 checkout）と hooks_not_running_json（worktree で動かない追跡 hook の列挙）。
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

# 付け替え前の commit にだけある .husky/old と、前後で中身の違う .husky/pre-commit を持つ worktree を作り、.husky を
# 書けなくする（sandbox が消すこと・置き換えることを拒むパスの代役）。$1 = 1 なら付け替え先も pre-commit を変える
enter_worktree_with_unwritable_husky() {
    mkdir -p "$ROOT/.husky"
    echo "old" >"$ROOT/.husky/old"
    echo "#!/bin/sh" >"$ROOT/.husky/pre-commit"
    git -C "$ROOT" add .husky
    git -C "$ROOT" commit -q -m "track husky"
    git -C "$ROOT" worktree add -q -b worktree-df-1 "$WT" HEAD
    git -C "$ROOT" rm -q .husky/old
    if [ "${1:-0}" = "1" ]; then
        echo "#!/bin/sh # v2" >"$ROOT/.husky/pre-commit"
    fi
    echo "later" >>"$ROOT/README.md"
    git -C "$ROOT" commit -q -am "drop old"
    chmod a-w "$WT/.husky"
}

@test "worktree_switch: 付け替え前の commit にだけあるパスを消せない -> 付け替えを終え、そのパスを揃えられないパスの一覧に載せて status が空" {
    enter_worktree_with_unwritable_husky

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    status_out="$(git -C "$WT" status --porcelain)"
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
    [ -z "$status_out" ]
    [ -f "$WT/.husky/old" ]
    [ "$(unsynced_paths_json)" = '[".husky/old"]' ]
    [ "$(skip_worktree_json)" = '[]' ]
    [ "$(cat "$WT/README.md")" = "$(cat "$ROOT/README.md")" ]
}

@test "worktree_switch: 取り出せないパスと消せないパスを同じ一覧に載せ、tracked には skip-worktree、untracked は git add -A でも index に入らない" {
    enter_worktree_with_unwritable_husky 1

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    status_out="$(git -C "$WT" status --porcelain)"
    git -C "$WT" add -A
    staged="$(git -C "$WT" diff --cached --name-only)"
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }
    [ "$(unsynced_paths_json)" = '[".husky/pre-commit",".husky/old"]' ]
    [ "$(skip_worktree_json)" = '[".husky/pre-commit"]' ]
    [ "$(git -C "$WT" ls-files -v | grep '^S')" = "S .husky/pre-commit" ]
    [ -z "$status_out" ]
    [ -z "$staged" ]
    run git -C "$WT" ls-files --error-unmatch .husky/old
    [ "$status" -ne 0 ]
}

@test "worktree_switch: 消せないパスは info/exclude の worktree のパスを含む印付きブロックに書き、ブロックの外の行を変えない" {
    exclude="$ROOT/.git/info/exclude"
    printf '# keep\n*.log\n' >"$exclude"
    enter_worktree_with_unwritable_husky

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    chmod u+w "$WT/.husky"
    [ "$rc" -eq 0 ] || { echo "WT_SWITCH_ERR: $WT_SWITCH_ERR" >&2; return 1; }

    key="$(canon_path "$WT")"
    [ "$(cat "$exclude")" = "$(printf '# keep\n*.log\n# >>> dev-flow unsynced paths: %s\n/.husky/old\n# <<< dev-flow unsynced paths: %s\n' "$key" "$key")" ]

    # 別の worktree のブロックと外の行を残したまま、この worktree のブロックだけを置き換える・消す
    worktree_unsynced_exclude_set "$exclude" /other/wt 'a[1].txt'
    printf 'tail\n' >>"$exclude"
    worktree_unsynced_exclude_set "$exclude" "$key" .mcp.json
    [ "$(cat "$exclude")" = "$(printf '# keep\n*.log\n# >>> dev-flow unsynced paths: /other/wt\n/a\\[1].txt\n# <<< dev-flow unsynced paths: /other/wt\ntail\n# >>> dev-flow unsynced paths: %s\n/.mcp.json\n# <<< dev-flow unsynced paths: %s\n' "$key" "$key")" ]
    worktree_unsynced_exclude_set "$exclude" "$key"
    [ "$(cat "$exclude")" = "$(printf '# keep\n*.log\n# >>> dev-flow unsynced paths: /other/wt\n/a\\[1].txt\n# <<< dev-flow unsynced paths: /other/wt\ntail\n')" ]
}

@test "worktree_switch: 付け替え前のファイルが付け替え先でディレクトリに置き換わった -> 残存扱いにせず info/exclude を書かない" {
    exclude="$ROOT/.git/info/exclude"
    printf '# keep\n' >"$exclude"
    echo "file" >"$ROOT/tools"
    git -C "$ROOT" add tools
    git -C "$ROOT" commit -q -m "tools file"
    git -C "$ROOT" worktree add -q -b worktree-df-1 "$WT" HEAD
    git -C "$ROOT" rm -q tools
    mkdir "$ROOT/tools"
    echo "run" >"$ROOT/tools/run.sh"
    git -C "$ROOT" add tools/run.sh
    git -C "$ROOT" commit -q -m "tools dir"

    worktree_switch "$WT" feature/issue-1 main
    [ -f "$WT/tools/run.sh" ]
    [ "$(unsynced_paths_json)" = '[]' ]
    [ "$(cat "$exclude")" = "# keep" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

@test "worktree_switch: 消せないパスが改行を含む -> info/exclude を書かずに付け替え前の commit に戻して 1 を返す" {
    exclude="$ROOT/.git/info/exclude"
    printf '# keep\n' >"$exclude"
    mkdir -p "$ROOT/.husky"
    echo "old" >"$ROOT/.husky/old"$'\n''*.js'
    git -C "$ROOT" add .husky
    git -C "$ROOT" commit -q -m "track husky"
    base="$(git -C "$ROOT" rev-parse HEAD)"
    git -C "$ROOT" worktree add -q -b worktree-df-1 "$WT" HEAD
    git -C "$ROOT" rm -q -r .husky
    echo "later" >>"$ROOT/README.md"
    git -C "$ROOT" commit -q -am "drop old"
    chmod a-w "$WT/.husky"

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    chmod u+w "$WT/.husky"

    [ "$rc" -eq 1 ]
    [[ "$WT_SWITCH_ERR" == *"改行を含む"* ]]
    [ "$(cat "$exclude")" = "# keep" ]
    [ "${#WT_UNSYNCED[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$base" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

# skip-worktree の付与だけを失敗させる git（HEAD を動かした後の失敗の代役）
fail_skip_worktree() {
    real_git="$(command -v git)"
    mkdir -p "$BATS_TEST_TMPDIR/bin"
    printf '#!/bin/sh\nfor a in "$@"; do [ "$a" = "--skip-worktree" ] && { echo "skip-worktree denied" >&2; exit 1; }; done\nexec "%s" "$@"\n' "$real_git" >"$BATS_TEST_TMPDIR/bin/git"
    chmod +x "$BATS_TEST_TMPDIR/bin/git"
    PATH="$BATS_TEST_TMPDIR/bin:$PATH"
}

@test "worktree_switch: HEAD を動かした後に失敗 -> HEAD・index・作業ツリーを付け替え前の commit に戻して 1 を返す" {
    git -C "$ROOT" mv README.md OLD.md
    echo "new" >"$ROOT/NEW.md"
    git -C "$ROOT" add NEW.md
    git -C "$ROOT" commit -q -m "rename"
    track_husky_hooks
    deny_husky_checkout
    enter_fresh_worktree
    deleted_before="$(git -C "$WT" ls-files --deleted)"
    status_before="$(git -C "$WT" status --porcelain)"
    exclude_before="$(cat "$ROOT/.git/info/exclude")"
    fail_skip_worktree

    rc=0
    worktree_switch "$WT" feature/issue-1 main || rc=$?
    [ "$rc" -eq 1 ]
    [[ "$WT_SWITCH_ERR" == *"skip-worktree を付けられなかった"* ]]
    [ "${#WT_SKIP_WORKTREE[@]}" -eq 0 ]
    [ "${#WT_UNSYNCED[@]}" -eq 0 ]
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$INIT" ]
    [ -z "$(git -C "$WT" diff --cached --name-only)" ]
    [ "$(git -C "$WT" ls-files --deleted)" = "$deleted_before" ]
    [ "$(git -C "$WT" status --porcelain)" = "$status_before" ]
    [ -f "$WT/README.md" ]
    [ ! -e "$WT/OLD.md" ] && [ ! -e "$WT/NEW.md" ]
    [ "$(cat "$ROOT/.git/info/exclude")" = "$exclude_before" ]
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
