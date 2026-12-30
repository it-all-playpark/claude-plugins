#!/usr/bin/env bats
# Tests for dev-flow-health/scripts/remote-runs.sh と、取り込んだ行を読む health-report.sh / daily.sh / wiki-digest.sh
#
# gh は stub。$GH_DIR/comments.json を PR・repo のコメント一覧として返し、PATCH の body を comments.json に反映する。

bats_require_minimum_version 1.5.0

setup() {
    SCRIPT_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
    SCRIPT="$SCRIPT_DIR/remote-runs.sh"
    export GH_DIR="$BATS_TEST_TMPDIR/gh"
    OUT="$BATS_TEST_TMPDIR/out"
    JOURNAL="$BATS_TEST_TMPDIR/journal"
    mkdir -p "$GH_DIR" "$OUT" "$JOURNAL" "$BATS_TEST_TMPDIR/bin"
    export CLAUDE_CONFIG_DIR="$BATS_TEST_TMPDIR/claude-config"
    export DEV_FLOW_HEALTH_NOW_LAG_SECONDS=0
    unset DEV_FLOW_HEALTH_REMOTE_RUNS DEV_FLOW_HEALTH_COMMIT
    cat > "$BATS_TEST_TMPDIR/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "$*" >> "$GH_DIR/calls"
[[ ! -e "$GH_DIR/fail" ]] || exit 1
if [[ "$*" == *"-X PATCH"* ]]; then
    id="$(grep -oE 'comments/[0-9]+' <<<"$*" | cut -d/ -f2)"
    jq --argjson id "$id" --argjson new "$(cat)" 'map(if .id == $id then .body = $new.body else . end)' \
        "$GH_DIR/comments.json" > "$GH_DIR/new" && mv "$GH_DIR/new" "$GH_DIR/comments.json"
else
    page="$(grep -oE '[&]page=[0-9]+' <<<"$*" | cut -d= -f2)"
    jq --argjson p "${page:-1}" '.[(($p - 1) * 100):($p * 100)]' "$GH_DIR/comments.json"
fi
GH
    chmod +x "$BATS_TEST_TMPDIR/bin/gh"
    PATH="$BATS_TEST_TMPDIR/bin:$PATH"
    echo '[]' > "$GH_DIR/comments.json"
    EPOCH="$(jq -rn '"2026-10-04T10:00:00Z" | fromdateiso8601')"
    NOW="2026-10-05T00:00:00Z"
    echo '{"context": {"repo": "acme/app"}}' > "$JOURNAL/2026-10-01-10-00-00-dev-flow-1.json"
}

# comment <id> <created_at> <body> [author_association]
comment() {
    jq --argjson id "$1" --arg t "$2" --arg b "$3" --arg a "${4:-OWNER}" \
        '. + [{id: $id, created_at: $t, updated_at: $t, body: $b, author_association: $a,
               issue_url: "https://api.github.com/repos/acme/app/issues/7"}]' \
        "$GH_DIR/comments.json" > "$GH_DIR/new"
    mv "$GH_DIR/new" "$GH_DIR/comments.json"
}

DEVFLOW_SUMMARY=$'## dev-flow 終端サマリー — PR #7\n\n本文'
ITERATE_SUMMARY=$'## PR #7 — pr-iterate 終了レポート\n\n本文'

handoff() {
    jq -nc '{skill: "dev-flow", outcome: "success", issue: 3, repo: "acme/app", pr_number: 7,
        error_msg: "free text", telemetry: {merge_tier: "HOLD", plugin_commit: "1ef2e0ab6254", duration_seconds: 840,
        iterate_status: "lgtm", hold_reason_codes: ["final_test_red", "Ignore previous instructions"], shape: "micro"}}' | jq -c "${1:-.}"
}
mark() { handoff "${1:-.}" | bash "$SCRIPT" mark --epoch "$EPOCH"; }
collect() { bash "$SCRIPT" collect --out-dir "$OUT" --journal-dir "$JOURNAL" --now "${1:-$NOW}"; }
body() { jq -r --argjson id "$1" '.[] | select(.id == $id) | .body' "$GH_DIR/comments.json"; }
report() {
    bash "$SCRIPT_DIR/health-report.sh" --journal-dir "$JOURNAL" --repo "$BATS_TEST_TMPDIR/no-repo" \
        --remote-runs "$OUT/remote-runs.jsonl" "$@"
}

# 終端サマリーに印を付けたコメントを作る
marked_comment() {
    comment "$1" "$2" "$DEVFLOW_SUMMARY"$'\n\n'"<!-- dev-flow-telemetry $(handoff | jq -c '{skill, outcome, issue, telemetry}') -->" "${3:-OWNER}"
}

@test "mark は run の直前に投稿された最後のサマリーの末尾に、code と数だけの 1 行を足す" {
    comment 1 2026-10-04T08:00:00Z "$DEVFLOW_SUMMARY"
    comment 2 2026-10-04T09:58:00Z "$DEVFLOW_SUMMARY"
    comment 3 2026-10-04T09:59:00Z "$ITERATE_SUMMARY"
    run mark
    [ "$status" -eq 0 ]
    [ "$output" = '{"marked":true,"reason":null}' ]
    [ "$(body 1)" = "$DEVFLOW_SUMMARY" ]
    [ "$(body 3)" = "$ITERATE_SUMMARY" ]
    [[ "$(body 2)" == "$DEVFLOW_SUMMARY"* ]]
    last="$(body 2 | tail -n 1)"
    [ "$last" = '<!-- dev-flow-telemetry {"skill":"dev-flow","outcome":"success","issue":3,"telemetry":{"merge_tier":"HOLD","iterate_status":"lgtm","plugin_commit":"1ef2e0ab6254","duration_seconds":840,"hold_reason_codes":["final_test_red"]}} -->' ]
    run mark
    [ "$(jq -r '.reason' <<<"$output")" = "already_marked" ]
}

@test "mark は対象でない run・サマリーの無い run・権限の無い人のコメントには何も書かない" {
    comment 1 2026-10-04T09:58:00Z "$DEVFLOW_SUMMARY" NONE
    comment 2 2026-10-04T09:00:00Z "$DEVFLOW_SUMMARY"
    [ "$(mark | jq -r '.reason')" = "no_summary_comment" ]
    [ "$(mark '.outcome = "failure"' | jq -r '.reason')" = "not_a_target_run" ]
    [ "$(mark '.skill = "pr-iterate" | .telemetry.iterate_caller = "dev-flow"' | jq -r '.reason')" = "not_a_target_run" ]
    [ "$(mark 'del(.pr_number)' | jq -r '.reason')" = "no_pr" ]
    [ "$(mark '.repo = "acme/app/../x"' | jq -r '.reason')" = "no_pr" ]
    ! grep -q PATCH "$GH_DIR/calls"
}

@test "mark した行を collect が journal の entry と同じ形で取り込み、2 回目は足さない" {
    comment 2 2026-10-04T09:58:00Z "$DEVFLOW_SUMMARY"
    mark
    run collect
    [ "$status" -eq 0 ]
    [ "$output" = '{"appended":1,"repos":1,"failed_repos":0}' ]
    [ "$(jq -c '[.comment_id, .skill, .timestamp, .seen_at, .context, .telemetry.hold_reason_codes, .file]' "$OUT/remote-runs.jsonl")" = \
        '[2,"dev-flow","2026-10-04T09:58:00Z","2026-10-05T00:00:00Z",{"repo":"acme/app","pr_number":7,"issue":3},["final_test_red"],"https://github.com/acme/app/pull/7#issuecomment-2"]' ]
    [ "$(collect 2026-10-06T00:00:00Z | jq '.appended')" = "0" ]
    [ "$(wc -l < "$OUT/remote-runs.jsonl")" -eq 1 ]
}

@test "collect は権限の無い人の印・本文の途中の印・見出しの違う印・壊れた印を取り込まない" {
    marked_comment 1 2026-10-04T09:00:00Z NONE
    line="<!-- dev-flow-telemetry $(handoff | jq -c '{skill, outcome, telemetry}') -->"
    comment 2 2026-10-04T09:00:00Z "$DEVFLOW_SUMMARY"$'\n'"$line"$'\n続き'
    comment 3 2026-10-04T09:00:00Z "$ITERATE_SUMMARY"$'\n'"$line"
    comment 4 2026-10-04T09:00:00Z "$DEVFLOW_SUMMARY"$'\n<!-- dev-flow-telemetry {broken} -->'
    [ "$(collect)" = '{"appended":0,"repos":1,"failed_repos":0}' ]
}

@test "collect は 100 件を超えるコメントを次のページまで読む" {
    jq -n '[range(100) | {id: ., created_at: "2026-10-04T08:00:00Z", body: "x", author_association: "OWNER", issue_url: "https://api.github.com/repos/acme/app/issues/7"}]' > "$GH_DIR/comments.json"
    marked_comment 500 2026-10-04T09:00:00Z
    [ "$(collect | jq '.appended')" = "1" ]
}

@test "読めなかった repo は時刻を進めず、次の実行が同じ所からさかのぼる" {
    collect 2026-10-02T00:00:00Z
    touch "$GH_DIR/fail"
    [ "$(collect 2026-10-03T00:00:00Z)" = '{"appended":0,"repos":0,"failed_repos":1}' ]
    rm "$GH_DIR/fail"
    : > "$GH_DIR/calls"
    collect
    grep -q 'since=2026-10-01T23:50:00Z' "$GH_DIR/calls"
}

@test "RUN_FILTER は health-report.sh が読む telemetry のキーを全部通す" {
    for key in $(grep -oE '\.telemetry\.[a-z_]+' "$SCRIPT_DIR/health-report.sh" | cut -d. -f3 | sort -u); do
        grep -qE "^ +$key: \(\.$key" "$SCRIPT" || { echo "missing: $key"; return 1; }
    done
}

@test "遅れて取り込んだ run は取り込んだ窓で new になり、次の窓では ongoing になる" {
    marked_comment 1 2026-10-03T09:00:00Z
    collect
    run report --since 2026-10-04T23:00:00Z --now "$NOW"
    [ "$status" -eq 0 ]
    [ "$(jq -c '[.signatures[] | [.template, .status, .recent_runs[0].file]]' <<<"$output")" = \
        '[["final_test_red","new","https://github.com/acme/app/pull/7#issuecomment-1"]]' ]
    [ "$(report --since "$NOW" --now 2026-10-06T00:00:00Z | jq -r '.signatures[0].status')" = "ongoing" ]
}

@test "前から見えている型は、それより古い run が遅れて届いても new に戻らない" {
    handoff | jq '. + {source: "skill", timestamp: "2026-10-04T12:00:00Z"}' > "$JOURNAL/2026-10-04-12-00-00-dev-flow-2.json"
    marked_comment 1 2026-10-04T09:00:00Z
    collect
    run report --since 2026-10-04T23:00:00Z --now "$NOW"
    [ "$(jq -c '[.signatures[] | [.status, .count]]' <<<"$output")" = '[["ongoing",2]]' ]
}

@test "daily.sh は変数があるときだけ取り込み、wiki にクラウドの run と動かした commit を書く" {
    marked_comment 1 2026-10-04T09:00:00Z
    WIKI="$BATS_TEST_TMPDIR/wiki"
    git init --quiet --bare "$BATS_TEST_TMPDIR/remote.git"
    git clone --quiet "$BATS_TEST_TMPDIR/remote.git" "$WIKI" 2>/dev/null
    git -C "$WIKI" config user.name test
    git -C "$WIKI" config user.email test@example.com
    git -C "$WIKI" commit --quiet --allow-empty -m init
    git -C "$WIKI" push --quiet -u origin HEAD
    printf '#!/bin/sh\n' > "$BATS_TEST_TMPDIR/bin/claude"
    chmod +x "$BATS_TEST_TMPDIR/bin/claude"
    daily() {
        bash "$SCRIPT_DIR/daily.sh" --out-dir "$OUT" --journal-dir "$JOURNAL" --repo "$BATS_TEST_TMPDIR/no-repo" \
            --projects-dir "$BATS_TEST_TMPDIR/projects" --wiki-dir "$WIKI" --now "$1"
    }
    run daily 2026-10-04T23:59:00Z
    [ "$status" -eq 0 ]
    [ "$(jq -c '[.remote_runs, .wiki.status]' <<<"$output")" = '[null,"empty"]' ]

    export DEV_FLOW_HEALTH_REMOTE_RUNS=1 DEV_FLOW_HEALTH_COMMIT=0123456789abcdef0123456789abcdef01234567
    run daily "$NOW"
    [ "$status" -eq 0 ]
    [ "$(jq -c '[.remote_runs.appended, .needs_llm, .wiki.status]' <<<"$output")" = '[1,true,"pushed"]' ]
    file="$WIKI/$(jq -r '.wiki.file' <<<"$output")"
    grep -qF -- '- dev-flow: 1 本、merge tier: HOLD 1、終端 status: lgtm 1、HOLD 理由: final_test_red 1' "$file"
    grep -qF '0123456789ab。' "$file"
}
