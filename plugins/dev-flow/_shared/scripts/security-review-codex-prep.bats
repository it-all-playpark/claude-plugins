#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for bin/security-review-codex-prep（_shared/scripts/security-review-codex-prep.sh → _lib/scripts/security-review-codex-prep.mjs。issue #1087）
#
# Codex 経路の security review の入力を、security-review-scope --save-diff が作った保存先（dev-flow-security-review-XXXXXX）に
# 用意する: prompt.md（prompt + diff）・schema.json（strict 形）・空の cwd/（codex の -C）。
# 起動形そのもの（codexSecurityReviewCommand）と hook の一致は _lib/security-review.test.mjs が確かめる。

BIN="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)/libexec/security-review-codex-prep"
HEAD_SHA="$(printf 'a%.0s' {1..40})"

setup() {
    TMP_P="$(cd "$BATS_TEST_TMPDIR" && pwd -P)"
    D="$TMP_P/dev-flow-security-review-Ab12Cd"
    mkdir -p "$D"
    printf 'diff --git a/run.sh b/run.sh\n+echo "$1" | sh\n' >"$D/pr.diff"
    PREV="$TMP_P/dev-flow-security-review-Prev01"
    mkdir -p "$PREV"
}

# 前回の round の保存先に result.json（第 1 引数の issues）を置く
write_prev_result() {
    jq -n --argjson issues "$1" --arg sha "$HEAD_SHA" '{reviewed_sha: $sha, issues: $issues, summary: "s"}' >"$PREV/result.json"
}

@test "保存先に prompt.md（境界の節を持ち、diff を末尾に置く）・strict 形の schema.json・空の cwd/ を作る" {
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '. == {ok: true}'
    grep -qF '# Security review of PR #5' "$D/prompt.md"
    grep -qxF "head_sha: $HEAD_SHA" "$D/prompt.md"
    grep -qxF 'verify_items: []' "$D/prompt.md"
    grep -qF '## 境界（次は critical / major にしない。書くなら minor）' "$D/prompt.md"
    [ "$(tail -n 2 "$D/prompt.md")" = "$(cat "$D/pr.diff")" ]
    # schema.json: 全 object が additionalProperties:false・全 property が required・maxLength 無し
    jq -e '[.. | objects | select(.type == "object")] | length == 2 and all(.additionalProperties == false and ((.required | sort) == (.properties | keys)))' "$D/schema.json"
    jq -e '[.. | objects | has("maxLength")] | any | not' "$D/schema.json"
    [ -d "$D/cwd" ] && [ -z "$(ls -A "$D/cwd")" ]
    [ ! -e "$D/result.json" ]
}

@test "schema.json の reviewed_sha は渡した head sha の 1 値に縛る（写し間違いを codex の出力の段階で弾く）" {
    head="a2bfab3bc96fa93cca5308cf1a5e2d9a262fa1dc"
    run bash "$BIN" "$D" "$head" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    jq -e --arg h "$head" '.properties.reviewed_sha == {type: "string", enum: [$h]}' "$D/schema.json"
}

@test "--verify-from: 前回の保存先の result.json の critical/major だけを verify_items にする" {
    write_prev_result '[{"severity":"critical","topic":"cmd-injection","file":"run.sh","line":2,"description":"D1"},{"severity":"minor","topic":"hardening","file":"run.sh","line":null,"description":"D2"}]'
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --verify-from "$PREV"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    verify="$(sed -n 's/^verify_items: //p' "$D/prompt.md")"
    echo "$verify" | jq -e '. == [{topic: "cmd-injection", severity: "critical", file: "run.sh", line: 2, description: "D1"}]'
}

@test "--verify-from の result.json が無い・schema に合わない・保存先の名前でないなら ok:false で何も書かない" {
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --verify-from "$PREV"
    echo "$output" | jq -e '.ok == false and .error == "verify_from_unreadable"'
    jq -n '{reviewed_sha: "x", issues: [], summary: "s", approved: true}' >"$PREV/result.json"
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --verify-from "$PREV"
    echo "$output" | jq -e '.ok == false and .error == "verify_from_unreadable"'
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --verify-from "$TMP_P"
    echo "$output" | jq -e '.ok == false and .error == "verify_from_invalid"'
    [ ! -e "$D/prompt.md" ] && [ ! -e "$D/schema.json" ] && [ ! -e "$D/cwd" ]
}

@test "prompt.md・schema.json・result.json・cwd が既にある保存先には書かない（前の結果と取り違えない）" {
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == true'
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .error == "review_dir_not_fresh"'

    D2="$TMP_P/dev-flow-security-review-Res001"
    mkdir -p "$D2"
    printf 'diff\n' >"$D2/pr.diff"
    printf '{}\n' >"$D2/result.json"
    run bash "$BIN" "$D2" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "review_dir_not_fresh"'
    [ ! -e "$D2/prompt.md" ]
}

@test "保存先が mkdtemp の形でない・ディレクトリでない・起動形に入れられない・pr.diff が無いなら ok:false" {
    mkdir -p "$TMP_P/not-a-review-dir"
    printf 'diff\n' >"$TMP_P/not-a-review-dir/pr.diff"
    run bash "$BIN" "$TMP_P/not-a-review-dir" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "review_dir_invalid"'

    : >"$TMP_P/dev-flow-security-review-File01"
    run bash "$BIN" "$TMP_P/dev-flow-security-review-File01" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "review_dir_invalid"'

    run bash "$BIN" "$TMP_P/x/../dev-flow-security-review-Ab12Cd" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "review_dir_invalid"'

    mkdir -p "$TMP_P/a b/dev-flow-security-review-Spc001"
    printf 'diff\n' >"$TMP_P/a b/dev-flow-security-review-Spc001/pr.diff"
    run bash "$BIN" "$TMP_P/a b/dev-flow-security-review-Spc001" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "review_dir_invalid"'

    mkdir -p "$TMP_P/dev-flow-security-review-NoDf01"
    run bash "$BIN" "$TMP_P/dev-flow-security-review-NoDf01" "$HEAD_SHA" 5
    echo "$output" | jq -e '.ok == false and .error == "diff_unavailable"'
    [ ! -e "$TMP_P/dev-flow-security-review-NoDf01/prompt.md" ]
}

# security-review-scope --save-diff が中身を外した画像の一覧（第 1 引数の JSON）と、その画像を除いた diff を保存先に置く
write_elided() {
    printf '%s\n' "$1" >"$D/pr.elided.json"
    printf 'diff --git a/src/x.sh b/src/x.sh\n+echo CODE-ONLY\n' >"$D/pr.codex.diff"
}
ELIDED_OK='[{"path":"shots/a b.png","status":"M","kind":"png","old_oid":"1111111111111111111111111111111111111111","old_size":10,"new_oid":"2222222222222222222222222222222222222222","new_size":12}]'

@test "pr.elided.json があれば pr.codex.diff を diff にし、外した画像の一覧を DATA 区間に入れる（pr.diff は使わない）" {
    write_elided "$ELIDED_OK"
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '. == {ok: true}'
    [ "$(tail -n 2 "$D/prompt.md")" = "$(cat "$D/pr.codex.diff")" ]
    ! grep -qF 'echo "$1" | sh' "$D/prompt.md"
    sed -n 's/^elided_images: //p' "$D/prompt.md" | jq -e --argjson want "$ELIDED_OK" '. == $want'
    grep -qF -- '- elided_images: diff から中身を省いた画像ファイル' "$D/prompt.md"
}

@test "pr.elided.json が無ければ prompt に elided_images を入れず pr.diff 全文を使う（pr.codex.diff だけあっても使わない）" {
    printf 'diff --git a/src/x.sh b/src/x.sh\n+echo CODE-ONLY\n' >"$D/pr.codex.diff"
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '. == {ok: true}'
    [ "$(tail -n 2 "$D/prompt.md")" = "$(cat "$D/pr.diff")" ]
    ! grep -qF 'elided_images' "$D/prompt.md"
}

@test "pr.elided.json を読めない・形が合わない・pr.codex.diff が無いなら diff_unavailable で何も書かない（全文に戻さない）" {
    for bad in 'not json' '[]' '{"path":"a.png"}' '[{"path":"a.svg","status":"M","kind":"svg","old_oid":"1111111111111111111111111111111111111111","old_size":1,"new_oid":"2222222222222222222222222222222222222222","new_size":1}]'; do
        rm -rf "$D/pr.elided.json" "$D/pr.codex.diff"
        write_elided "$bad"
        run bash "$BIN" "$D" "$HEAD_SHA" 5
        [ "$status" -eq 0 ]
        echo "$output" | jq -e '. == {ok: false, error: "diff_unavailable"}'
        [ ! -e "$D/prompt.md" ] && [ ! -e "$D/schema.json" ] && [ ! -e "$D/cwd" ]
    done
    rm -f "$D/pr.codex.diff"
    printf '%s\n' "$ELIDED_OK" >"$D/pr.elided.json"
    run bash "$BIN" "$D" "$HEAD_SHA" 5
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '. == {ok: false, error: "diff_unavailable"}'
    [ ! -e "$D/prompt.md" ]
}

@test "引数不正は exit 2" {
    run bash "$BIN" "$D" "$HEAD_SHA"
    [ "$status" -eq 2 ]
    run bash "$BIN" "$D" abc 5
    [ "$status" -eq 2 ]
    run bash "$BIN" "$D" "$HEAD_SHA" 0
    [ "$status" -eq 2 ]
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --unknown
    [ "$status" -eq 2 ]
    run bash "$BIN" "$D" "$HEAD_SHA" 5 --verify-from
    [ "$status" -eq 2 ]
    run bash "$BIN" "$D" "$HEAD_SHA" 5 extra
    [ "$status" -eq 2 ]
    [ ! -e "$D/prompt.md" ]
}
