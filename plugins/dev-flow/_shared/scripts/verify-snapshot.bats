#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/verify-snapshot.sh (issue #1457)
#
# commit（検証用の commit の tree と、worktree を書き換えないこと）をここで見る。clone（取り出し・.worktreeinclude の写し・
# 依存の install）は、それを通してテストを走らせる run-tests.bats / redgreen-verify.bats が見る。

setup() {
    SCRIPT="$BATS_TEST_DIRNAME/verify-snapshot.sh"
    WT="$(cd "$BATS_TEST_TMPDIR" && pwd)/wt"
    mkdir -p "$WT"
    git -C "$WT" init -q
    git -C "$WT" config user.name t
    git -C "$WT" config user.email t@example.com
}

commit_all() {
    git -C "$WT" add -A
    git -C "$WT" commit -q --allow-empty -m "$1"
}

# worktree の HEAD・refs・index・status（NUL 区切りの出力は hash にして比べる）
worktree_state() {
    git -C "$WT" rev-parse HEAD
    git -C "$WT" for-each-ref
    git -C "$WT" ls-files --stage -z | git hash-object --stdin
    git -C "$WT" status --porcelain -z | git hash-object --stdin
}

@test "commit: 変更・新規は worktree の中身、skip-worktree で取り出していないパスは index の中身で入り、削除と .devflow-tmp は入らない" {
    echo base > "$WT/modified.txt"
    echo base > "$WT/deleted.txt"
    echo index > "$WT/skipped.txt"
    commit_all base
    echo worktree > "$WT/modified.txt"
    echo new > "$WT/new.txt"
    rm "$WT/deleted.txt"
    git -C "$WT" update-index --skip-worktree skipped.txt
    rm "$WT/skipped.txt"
    mkdir -p "$WT/.devflow-tmp"
    echo tmp > "$WT/.devflow-tmp/scratch.txt"
    before="$(worktree_state)"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "${#lines[@]}" -eq 1 ]
    echo "$output" | jq -e 'keys == ["commit", "tree"]'
    commit="$(jq -r '.commit' <<< "$output")"
    tree="$(jq -r '.tree' <<< "$output")"
    [ "$(git -C "$WT" rev-parse "$commit^{tree}")" = "$tree" ]
    [ "$(git -C "$WT" rev-parse "$commit^")" = "$(git -C "$WT" rev-parse HEAD)" ]
    [ "$(git -C "$WT" ls-tree -r --name-only "$commit")" = "$(printf '%s\n' modified.txt new.txt skipped.txt)" ]
    [ "$(git -C "$WT" show "$commit:modified.txt")" = worktree ]
    [ "$(git -C "$WT" show "$commit:new.txt")" = new ]
    [ "$(git -C "$WT" show "$commit:skipped.txt")" = index ]
    [ "$(worktree_state)" = "$before" ]
}

@test "commit: .devflow-tmp が ignore 済みでも作れる" {
    echo '.devflow-tmp/' > "$WT/.gitignore"
    commit_all base
    mkdir -p "$WT/.devflow-tmp"
    echo tmp > "$WT/.devflow-tmp/scratch.txt"
    echo new > "$WT/new.txt"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    commit="$(jq -r '.commit' <<< "$output")"
    [ "$(git -C "$WT" ls-tree -r --name-only "$commit")" = "$(printf '%s\n' .gitignore new.txt)" ]
}

@test "commit: 消せない残骸の一覧に改行入り・* 入り・ignore 済みのパスがある -> それらと .devflow-tmp を外して exit 0、HEAD か index で追跡されているパスは一覧にあっても外さない" {
    bash "$BATS_TEST_DIRNAME/../../_lib/test-helpers/leftover-list.sh" stage-fixture "$WT"
    before="$(worktree_state)"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    commit="$(jq -r '.commit' <<< "$output")"
    # `a*b` を外しても glob で axb を外さない。tracked.txt（HEAD で追跡）と staged.txt（index で追跡）は一覧にあっても入る
    [ "$(git -C "$WT" ls-tree -r --name-only "$commit")" = "$(printf '%s\n' .gitignore axb new.txt staged.txt tracked.txt)" ]
    [ "$(git -C "$WT" show "$commit:tracked.txt")" = worktree ]
    [ "$(git -C "$WT" show "$commit:staged.txt")" = staged ]
    [ "$(worktree_state)" = "$before" ]
}

@test "commit: commit の直後に同じサイズで書き換えたファイルも worktree の中身で入る" {
    echo 'exit 1' > "$WT/run.sh"
    commit_all base
    echo 'exit 0' > "$WT/run.sh"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "$(git -C "$WT" show "$(jq -r '.commit' <<< "$output"):run.sh")" = 'exit 0' ]
}

@test "commit: 作れないとき（git の work tree でない・HEAD が無い）は stdout に何も出さず exit 1" {
    mkdir -p "$BATS_TEST_TMPDIR/plain"
    run --separate-stderr bash "$SCRIPT" commit "$BATS_TEST_TMPDIR/plain"
    [ "$status" -eq 1 ]
    [ -z "$output" ]
    [[ "$stderr" == *"verify-snapshot:"* ]]

    echo new > "$WT/new.txt"
    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 1 ]
    [ -z "$output" ]
}

@test "引数不正は exit 2" {
    for args in "" "commit" "clone $WT" "snapshot $WT"; do
        # shellcheck disable=SC2086
        run --separate-stderr bash "$SCRIPT" $args
        [ "$status" -eq 2 ]
        [ -z "$output" ]
    done
}
