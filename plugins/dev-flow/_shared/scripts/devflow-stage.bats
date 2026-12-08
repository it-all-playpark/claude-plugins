#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/devflow-stage.sh (issue #1459)
#
# 実 index への stage と、検証用の commit（verify-snapshot commit）と同じ tree になることをここで見る。
# 一時 index への stage は、それを通す verify-snapshot.bats / pre-commit-hook.bats が見る。

setup() {
    SCRIPT="$BATS_TEST_DIRNAME/devflow-stage.sh"
    SNAPSHOT="$BATS_TEST_DIRNAME/verify-snapshot.sh"
    LEFTOVER="$BATS_TEST_DIRNAME/../../_lib/test-helpers/leftover-list.sh"
    WT="$(cd "$BATS_TEST_TMPDIR" && pwd)/wt"
    mkdir -p "$WT"
    git -C "$WT" init -q
    git -C "$WT" config user.name t
    git -C "$WT" config user.email t@example.com
}

@test "一覧に改行入り・* 入り・ignore 済みのパスがある -> それらと .devflow-tmp を外して exit 0、実 index の tree は verify-snapshot の tree と一致し、HEAD か index で追跡されているパスは一覧にあっても外さない" {
    bash "$LEFTOVER" stage-fixture "$WT"
    snapshot_tree="$(bash "$SNAPSHOT" commit "$WT" | jq -r '.tree')"

    cd "$WT"
    run --separate-stderr bash "$SCRIPT"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
    tree="$(git write-tree)"
    [ "$tree" = "$snapshot_tree" ]
    # `a*b` を外しても glob で axb を外さない。tracked.txt（HEAD で追跡）と staged.txt（index で追跡）は一覧にあっても stage する
    [ "$(git ls-tree -r --name-only "$tree")" = "$(printf '%s\n' .gitignore axb new.txt staged.txt tracked.txt)" ]
    [ "$(git show "$tree:tracked.txt")" = worktree ]
    [ "$(git show "$tree:staged.txt")" = staged ]
    # 外したパスは作業ツリーに残る（消さない）
    [ -f 'a*b' ] && [ -f $'new\nline.txt' ] && [ -f ignored.txt ] && [ -f .devflow-tmp/scratch.txt ]
}

@test "一覧が無い -> .devflow-tmp だけを外し、worktree の subdirectory から呼んでも worktree 全体を stage する" {
    mkdir -p "$WT/sub" "$WT/.devflow-tmp"
    echo base > "$WT/sub/a.txt"
    git -C "$WT" add -A
    git -C "$WT" commit -q -m base
    echo changed > "$WT/sub/a.txt"
    echo new > "$WT/top.txt"
    echo tmp > "$WT/.devflow-tmp/scratch.txt"
    # add が読めないファイル（走査中に消える heartbeat の一時ファイルと同じく add を失敗させる）が .devflow-tmp にあっても、
    # ignore されていない .devflow-tmp は add の走査に入れないので失敗しない
    echo beat > "$WT/.devflow-tmp/heartbeat.tmp"
    chmod 000 "$WT/.devflow-tmp/heartbeat.tmp"

    cd "$WT/sub"
    run --separate-stderr bash "$SCRIPT"
    [ "$status" -eq 0 ]
    [ "$(git diff --cached --name-only | sort | paste -sd ',' -)" = "sub/a.txt,top.txt" ]
}

@test "git の work tree でない -> exit 1、引数を渡す -> exit 2" {
    mkdir -p "$BATS_TEST_TMPDIR/plain"
    cd "$BATS_TEST_TMPDIR/plain"
    run --separate-stderr bash "$SCRIPT"
    [ "$status" -eq 1 ]
    [[ "$stderr" == *"devflow-stage:"* ]]

    cd "$WT"
    run --separate-stderr bash "$SCRIPT" "$WT"
    [ "$status" -eq 2 ]
}
