#!/usr/bin/env bats
# Tests for _shared/scripts/porcelain-verdict.sh / porcelain-verdict.mjs (issue #1458)
#
# dirty の判定が作業ツリーではなく、`verify-snapshot`（テストは DEVFLOW_VERIFY_SNAPSHOT で stub に差し替える）が返した commit と HEAD の差で決まることをここで見る。
# 行の組み立てと判定の規則（基準線・回収の add）は _lib/porcelain-verdict.test.mjs が見る。

setup() {
    SCRIPT="$BATS_TEST_DIRNAME/porcelain-verdict.sh"
    STUB_HELPER="$BATS_TEST_DIRNAME/../../_lib/test-helpers/verify-snapshot-stub.sh"
    REPO="$(cd "$BATS_TEST_TMPDIR" && pwd)/repo"
    STUB_BIN="$BATS_TEST_TMPDIR/stub-bin"
    mkdir -p "$REPO"
    git -C "$REPO" init -q
    git -C "$REPO" config user.name t
    git -C "$REPO" config user.email t@example.com
    echo base > "$REPO/base.txt"
    git -C "$REPO" add base.txt
    git -C "$REPO" commit -q -m base
}

# HEAD と同じ tree の commit を返す stub
stub_clean_snapshot() {
    local commit tree
    tree="$(git -C "$REPO" rev-parse 'HEAD^{tree}')"
    commit="$(git -C "$REPO" commit-tree "$tree" -p HEAD -m stub)"
    mkdir -p "$STUB_BIN"
    printf '#!/usr/bin/env bash\necho '"'"'{"commit":"%s","tree":"%s"}'"'"'\n' "$commit" "$tree" > "$STUB_BIN/verify-snapshot"
    chmod +x "$STUB_BIN/verify-snapshot"
}

verdict() {
    run bash -c "cd '$REPO' && DEVFLOW_VERIFY_SNAPSHOT='$STUB_BIN/verify-snapshot' bash '$SCRIPT' $*"
}

@test "check: 作業ツリーが clean でも、verify-snapshot の commit が HEAD と違えば dirty（新規行はその差分）" {
    bash "$STUB_HELPER" "$REPO" "$STUB_BIN" snap.txt 'snapshot only
'
    verdict check
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.exit_code == 0 and .dirty == true and .new_lines == ["?? snap.txt"]'
}

@test "check: 作業ツリーに変更があっても、verify-snapshot の commit が HEAD と同じ tree なら clean" {
    stub_clean_snapshot
    echo changed >> "$REPO/base.txt"
    echo new > "$REPO/wt-only.txt"
    verdict check
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.exit_code == 0 and .dirty == false and .new_lines == []'
}

@test "baseline → check: 基準線も verify-snapshot の commit から取り、その後の commit の差分だけが新規行になる" {
    bash "$STUB_HELPER" "$REPO" "$STUB_BIN" before.txt 'before the fix
'
    verdict baseline
    [ "$status" -eq 0 ]
    digest="$(jq -r '.baseline_digest' <<< "$output")"
    [[ "$digest" =~ ^[0-9a-f]{64}$ ]]

    # 基準線と同じ commit なら clean（作業ツリーには before.txt が無いままでも）
    verdict check "$digest"
    echo "$output" | jq -e '.baseline == "ok" and .dirty == false'

    # fix の後の commit（after.txt だけを持つ）: before.txt は基準線の行でなくなり、after.txt が新規行
    bash "$STUB_HELPER" "$REPO" "$STUB_BIN" after.txt 'after the fix
'
    verdict check "$digest"
    echo "$output" | jq -e '.baseline == "ok" and .dirty == true and .new_lines == ["?? after.txt"] and .recoverable == true'
}

@test "verify-snapshot が失敗 -> exit_code 非 0・dirty・回収不可（判定不能を clean と読まない）、baseline は digest null" {
    mkdir -p "$STUB_BIN"
    printf '#!/usr/bin/env bash\nexit 1\n' > "$STUB_BIN/verify-snapshot"
    chmod +x "$STUB_BIN/verify-snapshot"
    verdict check
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.exit_code != 0 and .dirty == true and .recoverable == false and .add_command == null'
    verdict baseline
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.exit_code != 0 and .baseline_digest == null'
}
