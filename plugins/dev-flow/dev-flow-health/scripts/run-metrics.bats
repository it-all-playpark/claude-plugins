#!/usr/bin/env bats
# Tests for dev-flow-health/scripts/run-metrics.sh
#
# Workflow の実行記録と agent の transcript を一時ディレクトリに合成して読ませる（値はすべて架空）。
# 単価は切りのよい数字のテスト用の表（prices.json）を --prices で渡し、既定の list-prices.json は形だけを確かめる。
# gh は PATH stub に置き換え、呼ばれたら引数を記録する。

bats_require_minimum_version 1.5.0

setup() {
    SKILL_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
    SCRIPT="$SKILL_DIR/scripts/run-metrics.sh"

    PROJECTS="$BATS_TEST_TMPDIR/projects"
    SESSION="$PROJECTS/proj/sess-1"
    mkdir -p "$SESSION/workflows"
    NOW="2026-10-05T00:00:00Z"
    # --projects-dir の既定を一時ディレクトリに向け、実際の実行記録を読まない
    export CLAUDE_CONFIG_DIR="$BATS_TEST_TMPDIR/claude-config"

    PRICES="$BATS_TEST_TMPDIR/prices.json"
    cat > "$PRICES" <<'EOF'
{"as_of": "2026-01-01", "models": [
  {"prefix": "claude-big", "input": 10, "output": 100, "cache_read": 1, "cache_write_5m": 20, "cache_write_1h": 40},
  {"prefix": "claude-small", "input": 1, "output": 10, "cache_read": 0.1, "cache_write_5m": 2, "cache_write_1h": 4},
  {"prefix": "claude-small-pro", "input": 1000, "output": 1000, "cache_read": 1000, "cache_write_5m": 1000, "cache_write_1h": 1000}
]}
EOF

    STUB="$BATS_TEST_TMPDIR/stub"
    GH_CALLS="$BATS_TEST_TMPDIR/gh-calls"
    mkdir -p "$STUB"
    : > "$GH_CALLS"
}

metrics() {
    bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW" --prices "$PRICES" "$@"
}

# 実行記録を書く。$1 = runId, $2 = 終了時刻（YYYY-MM-DDTHH:MM:SSZ。mtime にも使う）, $3 = 上書きする key の JSON
# 既定は HOLD で終わった dev-flow run（20 分、spawn は中継 2 + 実装 1）
write_record() {
    local id="$1" ended="$2" patch="${3:-}" file t
    [[ -n "$patch" ]] || patch='{}'
    file="$SESSION/workflows/$id.json"
    jq -n --arg id "$id" --arg ended "$ended" --argjson patch "$patch" '
        {runId: $id, workflowName: "dev-flow-run", status: "completed",
         timestamp: ($ended | sub("Z$"; ".042Z")),
         startTime: ((($ended | fromdateiso8601) - 1200) * 1000), durationMs: 1200400,
         script: "SCRIPT-BODY-MUST-NOT-LEAK", agentCount: 3, totalTokens: 1, totalToolCalls: 1,
         args: {issue: 123, setup: {ok: true, repo: "acme/app", base: "main", worktree: "/Users/x/wt",
                                    plugin_commit: "0123abcd", security_reviewer: "codex"}},
         result: {issue: "123", pr_number: 456, pr_url: "https://example.com/acme/app/pull/456",
                  shape: "standard", route: "full", eval_verdict: "pass", iterate_status: "security_unresolved",
                  merge_tier: "HOLD", merge_tier_hold_kind: "security",
                  merge_tier_hold_reasons: [{code: "security_review_unresolved", reason: "REASON-TEXT-MUST-NOT-LEAK", kind: "security"},
                                            {code: "iterate_non_lgtm", reason: "x", kind: "iterate"}],
                  security_review: {target: true, status: "unresolved", stop_reason: "STOP-TEXT-MUST-NOT-LEAK",
                                    rounds: 2, critical: 0, major: 1, minor: 3, deferred: 0, codex_fallback: 1}},
         workflowProgress: [
           {type: "workflow_phase", index: 0, title: "Setup"},
           {type: "workflow_agent", agentId: "a1", agentType: "dev-flow:dev-runner-haiku-wo", label: "isolation-probe",
            promptPreview: "PROMPT-MUST-NOT-LEAK", resultPreview: "RESULT-MUST-NOT-LEAK"},
           {type: "workflow_agent", agentId: "a2", agentType: "dev-flow:dev-implementer", label: "impl#1"},
           {type: "workflow_agent", agentId: "a3", agentType: "dev-flow:security-codex-relay", label: "security-scope#1"}]}
        * $patch' > "$file"
    t="${ended//[-:TZ]/}"
    TZ=UTC touch -t "${t:0:12}.${t:12:2}" "$file"
}

# 単体起動の pr-iterate の実行記録を書く。$1 = runId, $2 = 終了時刻, $3 = 上書きする key の JSON
write_iterate_record() {
    write_record "$1" "$2" '{"workflowName": "pr-iterate-run", "agentCount": 1,
        "args": {"issue": null, "setup": null, "pr": 456, "plugin_commit": "89abcdef",
                 "nested": {"caller": "standalone", "repo": "acme/app", "head_ref": "feat/x"}},
        "result": {"issue": null, "pr_number": null, "merge_tier": null, "merge_tier_hold_reasons": null,
                   "merge_tier_hold_kind": null, "shape": null, "route": null, "eval_verdict": null,
                   "iterate_status": null, "pr": "456", "status": "lgtm", "iterations": 2, "fixes_applied": 1},
        "workflowProgress": [{"type": "workflow_agent", "agentId": "r1", "agentType": "dev-flow:pr-reviewer"}]}'
    [[ -z "${3:-}" ]] || {
        local file="$SESSION/workflows/$1.json" t="${2//[-:TZ]/}"
        jq --argjson patch "$3" '. * $patch' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
        TZ=UTC touch -t "${t:0:12}.${t:12:2}" "$file"
    }
}

agent_dir() {
    local dir="$SESSION/subagents/workflows/$1"
    mkdir -p "$dir"
    printf '%s' "$dir"
}

# agent の meta.json を書く。$1 = runId, $2 = agentId, $3 = agentType
write_meta() {
    jq -n --arg t "$3" '{agentType: $t, isBuiltIn: false, description: "label"}' > "$(agent_dir "$1")/agent-$2.meta.json"
}

# transcript の行。usage は "input cache_creation cache_read output [1h 分]"
assistant_line() { # $1 = timestamp, $2 = message.id, $3 = model, $4 = usage, $5 = Bash の tool_use id（空白区切り。省略可）
    local in cc cr out h
    read -r in cc cr out h <<< "$4"
    jq -nc --arg ts "$1" --arg id "$2" --arg model "$3" --argjson in "$in" --argjson cc "$cc" --argjson cr "$cr" \
        --argjson out "$out" --argjson h "${h:-0}" --arg uses "${5:-}" '
        {type: "assistant", timestamp: $ts,
         message: {id: $id, model: $model,
                   content: ([{type: "text", text: "RESPONSE-MUST-NOT-LEAK"}]
                             + ($uses | split(" ") | map(select(. != "") | {type: "tool_use", id: ., name: "Bash", input: {command: "true"}}))),
                   usage: {input_tokens: $in, cache_creation_input_tokens: $cc, cache_read_input_tokens: $cr, output_tokens: $out,
                           cache_creation: {ephemeral_1h_input_tokens: $h, ephemeral_5m_input_tokens: ($cc - $h)}}}}'
}

result_line() { # $1 = timestamp, $2 = tool_use_id
    jq -nc --arg ts "$1" --arg id "$2" \
        '{type: "user", timestamp: $ts, message: {role: "user", content: [{type: "tool_result", tool_use_id: $id, content: "ok"}]}}'
}

# 既定の dev-flow run の 3 agent の transcript を書く。$1 = runId
#   a1（中継）: 10 秒、Bash 4 秒   a2（実装）: 600 秒   a3（中継）: 33 秒、Bash 30 秒
write_default_agents() {
    local dir
    dir="$(agent_dir "$1")"
    write_meta "$1" a1 dev-flow:dev-runner-haiku-wo
    write_meta "$1" a2 dev-flow:dev-implementer
    write_meta "$1" a3 dev-flow:security-codex-relay
    {
        echo '{"type":"user","timestamp":"2026-10-04T10:00:00.000Z","message":{"role":"user","content":"PROMPT-MUST-NOT-LEAK"}}'
        # 同じ request（msg_1）が content block ごとに 2 行。usage は 1 回だけ数える
        assistant_line 2026-10-04T10:00:02.000Z msg_1 claude-small-20260101 "100 1000 2000 50 400"
        assistant_line 2026-10-04T10:00:02.500Z msg_1 claude-small-20260101 "100 1000 2000 50 400" tu_1
        result_line 2026-10-04T10:00:06.500Z tu_1
        echo 'this line is not JSON'
        assistant_line 2026-10-04T10:00:10.000Z msg_2 claude-small-20260101 "10 0 3000 20"
    } > "$dir/agent-a1.jsonl"
    {
        assistant_line 2026-10-04T10:01:00.000Z msg_3 claude-big "1000 0 100000 5000"
        assistant_line 2026-10-04T10:11:00.000Z msg_4 claude-big "1000 0 100000 5000"
    } > "$dir/agent-a2.jsonl"
    {
        assistant_line 2026-10-04T10:12:00.000Z msg_5 claude-small-20260101 "10 0 0 10" tu_9
        result_line 2026-10-04T10:12:30.000Z tu_9
        assistant_line 2026-10-04T10:12:33.000Z msg_6 claude-small-20260101 "10 0 0 10"
    } > "$dir/agent-a3.jsonl"
}

run_field() { # $1 = run_id, $2 = jq path
    printf '%s' "$output" | jq -c --arg id "$1" ".runs[] | select(.run_id == \$id) | $2"
}

stub_gh() { # $1 = PR の pr view 形の JSON（gh-rest-stub.sh が REST の GET の応答に写す）, $2 = 終了コード
    printf '%s\n' "$1" > "$STUB/view.json"
    {
        printf '#!/bin/sh\n'
        printf 'GH_STUB_LOG="%s" GH_STUB_STDOUT="%s" GH_STUB_STDERR="" GH_STUB_EXIT=%s exec bash "%s" "$@"\n' \
            "$GH_CALLS" "$STUB/view.json" "${2:-0}" "$BATS_TEST_DIRNAME/../../_lib/test-helpers/gh-rest-stub.sh"
    } > "$STUB/gh"
    chmod +x "$STUB/gh"
}

# --- 実行記録 -------------------------------------------------------------------

@test "dev-flow run の識別・所要時間・結果を実行記録から読み、script・prompt・理由の文は出さない" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics
    [ "$status" -eq 0 ]

    [ "$(printf '%s' "$output" | jq -c '[.source, .prices_as_of, .window.since, .window.until]')" = '["scan","2026-01-01","2026-10-04T00:00:00Z","2026-10-05T00:00:00Z"]' ]
    [ "$(run_field wf_A '[.workflow, .caller, .status, .started_at, .ended_at, .duration_seconds]')" = '["dev-flow",null,"completed","2026-10-04T10:00:00Z","2026-10-04T10:20:00Z",1200]' ]
    [ "$(run_field wf_A '[.repo, .issue, .pr_number, .plugin_commit]')" = '["acme/app","123",456,"0123abcd"]' ]
    [ "$(run_field wf_A '.outcome | [.merge_tier, .hold_codes, .hold_kind, .result_status, .iterate_status, .shape, .route, .eval_verdict]')" \
        = '["HOLD",["security_review_unresolved","iterate_non_lgtm"],"security",null,"security_unresolved","standard","full","pass"]' ]
    [ "$(run_field wf_A '.outcome.security_review')" = '{"target":true,"status":"unresolved","rounds":2,"critical":0,"major":1,"codex_fallback":1}' ]
    [[ "$output" != *MUST-NOT-LEAK* ]]
    [[ "$output" != */Users/x/wt* ]]
}

@test "結果の値が enum の形でなければ null にし、文を出力に写さない" {
    write_record wf_A 2026-10-04T10:20:00Z '{"status": "LEAK one", "args": {"issue": "LEAK two", "setup": {"repo": "acme/app LEAK", "plugin_commit": "LEAK"}},
        "result": {"issue": {"text": "LEAK three"}, "pr_number": "12 LEAK", "merge_tier": "HOLD because LEAK", "merge_tier_hold_kind": ["LEAK"],
                   "merge_tier_hold_reasons": [{"code": "LEAK four words"}, {"code": "final_test_red"}],
                   "shape": "LEAK shape", "route": {"x": "LEAK"}, "eval_verdict": "LEAK verdict", "iterate_status": "LEAK status",
                   "security_review": {"target": "LEAK", "status": "LEAK status", "rounds": "LEAK", "critical": 1, "major": true, "codex_fallback": "LEAK"}},
        "workflowProgress": [{"type": "workflow_agent", "agentId": "a1", "agentType": "dev-flow:LEAK type"}]}'
    run metrics
    [ "$status" -eq 0 ]
    [[ "$output" != *LEAK* ]]
    [ "$(run_field wf_A '[.status, .repo, .issue, .pr_number, .plugin_commit]')" = '[null,null,null,null,null]' ]
    [ "$(run_field wf_A '.outcome | [.merge_tier, .hold_codes, .hold_kind, .shape, .route, .eval_verdict, .iterate_status]')" \
        = '[null,["final_test_red"],null,null,null,null,null]' ]
    [ "$(run_field wf_A '.outcome.security_review')" = '{"target":null,"status":null,"rounds":null,"critical":1,"major":null,"codex_fallback":null}' ]
    [ "$(run_field wf_A '.spawns.by_agent_type')" = '{"unknown":1}' ]
}

@test "spawn は実行記録の agentType で数え、dev-runner 系と *-relay を中継に分ける" {
    write_record wf_A 2026-10-04T10:20:00Z '{"workflowProgress": [
        {"type": "workflow_agent", "agentId": "a1", "agentType": "dev-flow:dev-runner-haiku"},
        {"type": "workflow_agent", "agentId": "a2", "agentType": "dev-flow:dev-runner-haiku"},
        {"type": "workflow_agent", "agentId": "a3", "agentType": "dev-flow:dev-runner"},
        {"type": "workflow_agent", "agentId": "a4", "agentType": "dev-flow:stdout-relay"},
        {"type": "workflow_agent", "agentId": "a5", "agentType": "dev-flow:security-codex-relay"},
        {"type": "workflow_agent", "agentId": "a6", "agentType": "dev-flow:dev-implementer"},
        {"type": "workflow_agent", "agentId": "a7", "agentType": "dev-flow:pr-reviewer"},
        {"type": "workflow_agent", "agentId": "a8"},
        {"type": "workflow_phase", "index": 1, "title": "PR"}]}'
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '.spawns | [.total, .relay, .non_relay]')" = '[8,5,3]' ]
    [ "$(run_field wf_A '.spawns.by_agent_type')" \
        = '{"dev-implementer":1,"dev-runner":1,"dev-runner-haiku":2,"pr-reviewer":1,"security-codex-relay":1,"stdout-relay":1,"unknown":1}' ]
}

@test "単体起動の pr-iterate は repo・PR・終端 status を args.nested と result から読む" {
    write_iterate_record wf_I 2026-10-04T12:00:00Z
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_I '[.workflow, .caller, .repo, .issue, .pr_number, .plugin_commit]')" = '["pr-iterate","standalone","acme/app",null,456,"89abcdef"]' ]
    [ "$(run_field wf_I '.outcome | [.merge_tier, .hold_codes, .result_status, .iterate_status]')" = '[null,[],"lgtm","lgtm"]' ]
    [ "$(printf '%s' "$output" | jq -c '[.summary["dev-flow"].runs, .summary["pr-iterate"].runs, .summary["pr-iterate"].result_status]')" = '[0,1,{"lgtm":1}]' ]
}

@test "dev-flow / pr-iterate 以外の workflow と、agent の置き場の json は run として読まない" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    write_record wf_other 2026-10-04T11:00:00Z '{"workflowName": "some-other-run"}'
    # agent の置き場に実行記録と同じ形の json があっても読まない
    cp "$SESSION/workflows/wf_A.json" "$SESSION/subagents/workflows/wf_A/wf_copy.json"
    run metrics
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_A"]' ]
    [ "$(printf '%s' "$output" | jq -c '.scan')" = '{"unreadable":0,"unfinished":0,"error":null,"appended":null}' ]
}

@test "窓は実行記録の mtime で切る — 始点ちょうどは含まず終点ちょうどは含む" {
    write_record wf_before 2026-10-04T00:00:00Z
    write_record wf_in 2026-10-04T00:00:01Z
    write_record wf_edge 2026-10-05T00:00:00Z
    write_record wf_after 2026-10-05T00:00:01Z
    run metrics
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_in","wf_edge"]' ]

    run metrics --since 2026-10-03T00:00:00Z
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_before","wf_in","wf_edge"]' ]
    run metrics --window-hours 48 --now 2026-10-06T00:00:00Z
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_in","wf_edge","wf_after"]' ]
}

@test "壊れた実行記録は飛ばして数え、終わっていない run は読まない — どちらも exit 0" {
    write_record wf_A 2026-10-04T10:20:00Z
    echo '{"runId": "wf_broken", ' > "$SESSION/workflows/wf_broken.json"
    TZ=UTC touch -t 202610041100.00 "$SESSION/workflows/wf_broken.json"
    write_record wf_running 2026-10-04T11:30:00Z '{"status": "running", "durationMs": null}'
    run metrics
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_A"]' ]
    [ "$(printf '%s' "$output" | jq -c '.scan | [.unreadable, .unfinished, .error]')" = '[1,1,null]' ]
}

@test "projects dir が無ければ runs は空で scan.error を出す（exit 0）" {
    run bash "$SCRIPT" --projects-dir "$BATS_TEST_TMPDIR/nope" --now "$NOW" --prices "$PRICES"
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '[.runs, .scan.error, .summary["dev-flow"].runs, .summary["dev-flow"].duration_seconds]')" \
        = '[[],"projects_dir_not_found",0,{"median":null,"p90":null}]' ]
}

# --- transcript -----------------------------------------------------------------

@test "usage は message.id ごとに 1 回だけ足し、model ごとに cache の書き込みを 5 分と 1 時間に分ける" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '.tokens.by_model["claude-small-20260101"]')" \
        = '{"input":130,"cache_write_5m":600,"cache_write_1h":400,"cache_read":5000,"output":90,"requests":4}' ]
    [ "$(run_field wf_A '.tokens.by_model["claude-big"]')" \
        = '{"input":2000,"cache_write_5m":0,"cache_write_1h":0,"cache_read":200000,"output":10000,"requests":2}' ]
    [ "$(run_field wf_A '.transcripts')" = '{"expected":3,"found":3}' ]
}

@test "token は agentType ごとにも分け、summary は agentType ごとの定価換算の合計を出す" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '.tokens.by_agent_type | keys')" = '["dev-implementer","dev-runner-haiku-wo","security-codex-relay"]' ]
    [ "$(run_field wf_A '.tokens.by_agent_type["dev-implementer"]')" \
        = '{"claude-big":{"input":2000,"cache_write_5m":0,"cache_write_1h":0,"cache_read":200000,"output":10000,"requests":2}}' ]
    [ "$(run_field wf_A '.tokens.by_agent_type["dev-runner-haiku-wo"]["claude-small-20260101"]')" \
        = '{"input":110,"cache_write_5m":600,"cache_write_1h":400,"cache_read":5000,"output":70,"requests":2}' ]
    # dev-implementer 1.22 / haiku-wo (110 + 1200 + 1600 + 500 + 700) / 1e6 = 0.00411 / codex-relay (20 + 200) / 1e6 = 0.00022
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"] | [.list_price_usd_total, .list_price_usd_by_agent_type]')" \
        = '[1.2243,{"dev-implementer":1.22,"dev-runner-haiku-wo":0.0041,"security-codex-relay":0.0002}]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary["pr-iterate"] | [.list_price_usd_total, .list_price_usd_by_agent_type]')" = '[0,{}]' ]
}

@test "中継の所要から Bash の実行時間を引いた残りを relay_overhead にする" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics
    [ "$status" -eq 0 ]
    # a1: 10 秒（Bash 4 秒）、a3: 33 秒（Bash 30 秒）、a2（実装）: 600 秒
    [ "$(run_field wf_A '.agent_seconds')" = '{"total":643,"relay":43,"relay_bash":34,"relay_overhead":9}' ]
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"].relay_overhead_seconds')" = '{"median":9,"p90":9}' ]
}

@test "同じ request で並べて呼んだ Bash の重なりは 1 回だけ数え、結果の無い tool_use は数えない" {
    write_record wf_A 2026-10-04T10:20:00Z '{"agentCount": 1, "workflowProgress": [
        {"type": "workflow_agent", "agentId": "a1", "agentType": "dev-flow:dev-runner-haiku"}]}'
    write_meta wf_A a1 dev-flow:dev-runner-haiku
    {
        assistant_line 2026-10-04T10:00:00.000Z msg_1 claude-small "1 0 0 1" "tu_1 tu_2 tu_3"
        result_line 2026-10-04T10:00:10.000Z tu_1
        result_line 2026-10-04T10:00:14.000Z tu_2
        assistant_line 2026-10-04T10:00:20.000Z msg_2 claude-small "1 0 0 1"
    } > "$(agent_dir wf_A)/agent-a1.jsonl"
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '.agent_seconds')" = '{"total":20,"relay":20,"relay_bash":14,"relay_overhead":6}' ]
}

@test "meta.json が無い・壊れた agent は unknown 扱いで中継に数えず、token は足す" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    rm "$(agent_dir wf_A)/agent-a1.meta.json"
    echo '{broken' > "$(agent_dir wf_A)/agent-a3.meta.json"
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '.agent_seconds')" = '{"total":643,"relay":0,"relay_bash":0,"relay_overhead":0}' ]
    [ "$(run_field wf_A '.tokens.by_model["claude-small-20260101"].requests')" = '4' ]
}

@test "transcript が無い run は token と定価換算を出さず、relay_overhead の中央値にも入れない" {
    write_record wf_A 2026-10-04T10:20:00Z
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '[.tokens, .list_price_usd, .unpriced_models, .transcripts]')" = '[{"by_model":{},"by_agent_type":{}},null,[],{"expected":3,"found":0}]' ]
    [ "$(run_field wf_A '.spawns.total')" = '3' ]
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"] | [.relay_overhead_seconds.median, .list_price_usd.median, .duration_seconds.median]')" = '[null,null,1200]' ]
}

# --- 定価換算 -------------------------------------------------------------------

@test "定価換算は model ID に当たる prefix の単価で計算し、日付の付いた ID も当たる" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics
    [ "$status" -eq 0 ]
    # claude-big:   (2000*10 + 200000*1 + 10000*100) / 1e6 = 1.22
    # claude-small: (130*1 + 600*2 + 400*4 + 5000*0.1 + 90*10) / 1e6 = 0.00433
    [ "$(run_field wf_A '[.list_price_usd, .unpriced_models]')" = '[1.2243,[]]' ]
}

@test "prefix が複数当たる model ID は長い prefix の単価を使い、- で続かない ID には当てない" {
    write_record wf_A 2026-10-04T10:20:00Z '{"agentCount": 1}'
    write_meta wf_A a1 dev-flow:dev-runner-haiku
    assistant_line 2026-10-04T10:00:00.000Z msg_1 claude-small-pro-20260101 "1000 0 0 0" > "$(agent_dir wf_A)/agent-a1.jsonl"
    run metrics
    [ "$(run_field wf_A '.list_price_usd')" = '1' ]

    assistant_line 2026-10-04T10:00:00.000Z msg_1 claude-smaller "1000 0 0 0" > "$(agent_dir wf_A)/agent-a1.jsonl"
    run metrics
    [ "$(run_field wf_A '[.list_price_usd, .unpriced_models]')" = '[null,["claude-smaller"]]' ]
}

@test "単価表に無い model が token を使った run は額を null にして model を挙げ、token 0 の model は挙げない" {
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    {
        assistant_line 2026-10-04T10:13:00.000Z msg_7 claude-mystery-9 "5 0 0 5"
        assistant_line 2026-10-04T10:13:01.000Z msg_8 "<synthetic>" "0 0 0 0"
    } >> "$(agent_dir wf_A)/agent-a2.jsonl"
    run metrics
    [ "$status" -eq 0 ]
    [ "$(run_field wf_A '[.list_price_usd, .unpriced_models]')" = '[null,["claude-mystery-9"]]' ]
    [ "$(run_field wf_A '.tokens.by_model | keys')" = '["claude-big","claude-mystery-9","claude-small-20260101"]' ]
    # 単価表に無い model を使った agentType の合計は null（当たる model の分だけを足した額を出さない）
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"] | [.list_price_usd_total, .list_price_usd_by_agent_type["dev-implementer"], .list_price_usd_by_agent_type["security-codex-relay"]]')" \
        = '[0,null,0.0002]' ]
}

@test "既定の list-prices.json は読める形で、cache の書き込みは input の 1.25 倍と 2 倍" {
    write_record wf_A 2026-10-04T10:20:00Z
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW"
    [ "$status" -eq 0 ]
    [[ "$(printf '%s' "$output" | jq -r '.prices_as_of')" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]
    run jq -e '(.models | length) > 0
        and all(.models[]; (.prefix | test("^claude-[a-z0-9-]+$"))
                and .cache_write_5m == .input * 1.25 and .cache_write_1h == .input * 2
                and .cache_read < .input and .input < .output)' "$SKILL_DIR/scripts/list-prices.json"
    [ "$status" -eq 0 ]
}

@test "--prices の形が違えば error で止まる" {
    echo '{"models": [{"prefix": "claude-big", "input": "10"}]}' > "$BATS_TEST_TMPDIR/bad.json"
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW" --prices "$BATS_TEST_TMPDIR/bad.json"
    [ "$status" -eq 2 ]
    [[ "$output" == *'invalid --prices'* ]]
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW" --prices "$BATS_TEST_TMPDIR/missing.json"
    [ "$status" -eq 2 ]
}

# --- 追記と、貯めた行からの集計 ---------------------------------------------------

@test "--append-to は run の行を JSONL に足し、同じ run_id は 2 回目から足さない" {
    LOG="$BATS_TEST_TMPDIR/out/run-metrics.jsonl"
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    run metrics --append-to "$LOG"
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq '.scan.appended')" = "1" ]
    [ "$(wc -l < "$LOG" | tr -d ' ')" = "1" ]
    [ "$(jq -c '[.run_id, .duration_seconds, .list_price_usd]' "$LOG")" = '["wf_A",1200,1.2243]' ]

    write_iterate_record wf_I 2026-10-04T12:00:00Z
    run metrics --append-to "$LOG"
    [ "$(printf '%s' "$output" | jq '.scan.appended')" = "1" ]
    [ "$(jq -r '.run_id' "$LOG" | tr '\n' ' ')" = "wf_A wf_I " ]
    run metrics --append-to "$LOG"
    [ "$(printf '%s' "$output" | jq '.scan.appended')" = "0" ]
    [ "$(wc -l < "$LOG" | tr -d ' ')" = "2" ]
}

@test "--from-log は ended_at が窓に入る行だけを読み、壊れた行は数え、定価換算は今の単価表で計算し直す" {
    LOG="$BATS_TEST_TMPDIR/run-metrics.jsonl"
    write_record wf_A 2026-10-04T10:20:00Z
    write_default_agents wf_A
    write_record wf_old 2026-10-01T10:00:00Z
    run metrics --since 2026-09-30T00:00:00Z --append-to "$LOG"
    [ "$(printf '%s' "$output" | jq '.scan.appended')" = "2" ]
    echo 'not json' >> "$LOG"
    # transcript が消えた後でも貯めた行から読める
    rm -rf "$PROJECTS"

    run bash "$SCRIPT" --from-log "$LOG" --now "$NOW" --prices "$PRICES"
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '[.source, [.runs[].run_id], .scan.unreadable]')" = '["log",["wf_A"],1]' ]
    [ "$(run_field wf_A '.list_price_usd')" = '1.2243' ]

    jq '.models |= map(.input *= 2 | .output *= 2 | .cache_read *= 2 | .cache_write_5m *= 2 | .cache_write_1h *= 2)' \
        "$PRICES" > "$BATS_TEST_TMPDIR/double.json"
    run bash "$SCRIPT" --from-log "$LOG" --now "$NOW" --window-hours 240 --prices "$BATS_TEST_TMPDIR/double.json"
    [ "$(printf '%s' "$output" | jq -c '[.runs[].run_id]')" = '["wf_old","wf_A"]' ]
    [ "$(run_field wf_A '.list_price_usd')" = '2.4487' ]
    [ "$(run_field wf_old '.list_price_usd')" = 'null' ]
}

@test "summary は workflow ごとの中央値（偶数件は中 2 件の平均）と p90、HOLD 理由と repo の件数を出す" {
    LOG="$BATS_TEST_TMPDIR/run-metrics.jsonl"
    for i in 1 2 3 4 5 6 7 8 9 10; do
        jq -nc --argjson i "$i" '{run_id: "wf_\($i)", workflow: "dev-flow", ended_at: "2026-10-04T10:\(10 + $i):00Z",
            repo: (if $i <= 7 then "acme/app" else "acme/tools" end), duration_seconds: ($i * 100),
            outcome: {merge_tier: (if $i <= 6 then "HOLD" else "REVIEW" end), result_status: null,
                      hold_codes: (if $i <= 6 then ["security_review_unresolved"] + (if $i <= 2 then ["final_test_red"] else [] end) else [] end)},
            spawns: {total: (40 + $i), relay: (30 + $i)}, agent_seconds: {relay_overhead: ($i * 10)},
            tokens: {by_model: {"claude-big": {input: ($i * 100000), cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, output: 0, requests: 1}}},
            transcripts: {expected: 1, found: 1}}' >> "$LOG"
    done
    jq -nc '{run_id: "wf_p", workflow: "pr-iterate", ended_at: "2026-10-04T11:00:00Z", repo: "acme/app", duration_seconds: 300,
             outcome: {merge_tier: null, result_status: "stuck", hold_codes: []}, spawns: {total: 5, relay: 3},
             agent_seconds: {relay_overhead: 7}, tokens: {by_model: {}}, transcripts: {expected: 5, found: 0}}' >> "$LOG"
    run bash "$SCRIPT" --from-log "$LOG" --now "$NOW" --prices "$PRICES"
    [ "$status" -eq 0 ]
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"] | [.runs, .duration_seconds, .spawns, .relay_spawns, .relay_overhead_seconds, .list_price_usd]')" \
        = '[10,{"median":550,"p90":900},{"median":45.5,"p90":49},{"median":35.5,"p90":39},{"median":55,"p90":90},{"median":5.5,"p90":9}]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary["dev-flow"] | [.merge_tier, .hold_codes, .by_repo]')" \
        = '[{"HOLD":6,"REVIEW":4},{"final_test_red":2,"security_review_unresolved":6},{"acme/app":7,"acme/tools":3}]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary["pr-iterate"] | [.runs, .duration_seconds.median, .result_status, .relay_overhead_seconds.median]')" \
        = '[1,300,{"stuck":1},null]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary | has("hold_followup")')" = 'false' ]
}

@test "--from-log と --append-to は同時に指定できず、時刻の形が違えば error" {
    : > "$BATS_TEST_TMPDIR/log.jsonl"
    run bash "$SCRIPT" --from-log "$BATS_TEST_TMPDIR/log.jsonl" --append-to "$BATS_TEST_TMPDIR/log.jsonl" --now "$NOW"
    [ "$status" -eq 2 ]
    run bash "$SCRIPT" --from-log "$BATS_TEST_TMPDIR/no-such.jsonl" --now "$NOW"
    [ "$status" -eq 2 ]
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now 2026-10-05
    [ "$status" -eq 2 ]
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW" --window-hours 0
    [ "$status" -eq 2 ]
    run bash "$SCRIPT" --projects-dir "$PROJECTS" --now "$NOW" --bogus
    [ "$status" -eq 2 ]
}

# --- HOLD のその後 ----------------------------------------------------------------

@test "--pr-outcomes が無ければ gh を呼ばない" {
    stub_gh '{}'
    write_record wf_A 2026-10-04T10:20:00Z
    PATH="$STUB:$PATH" run metrics
    [ "$status" -eq 0 ]
    [ ! -s "$GH_CALLS" ]
    [ "$(run_field wf_A 'has("pr_outcome")')" = 'false' ]
}

@test "--pr-outcomes は HOLD の dev-flow run だけ PR を 1 回ずつ読み、run の後の commit を数える" {
    stub_gh '{"state": "MERGED", "mergedAt": "2026-10-04T13:00:00Z", "commits": [
        {"committedDate": "2026-10-04T10:05:00Z"}, {"committedDate": "2026-10-04T10:20:00Z"}]}'
    write_record wf_hold 2026-10-04T10:20:00Z
    write_record wf_review 2026-10-04T11:20:00Z '{"result": {"merge_tier": "REVIEW", "merge_tier_hold_reasons": [], "pr_number": 457}}'
    write_iterate_record wf_I 2026-10-04T09:00:00Z
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$status" -eq 0 ]
    [ "$(cat "$GH_CALLS")" = "api repos/acme/app/pulls/456
api repos/acme/app/pulls/456/commits?per_page=100&page=1" ]
    [ "$(run_field wf_hold '.pr_outcome')" = '{"state":"MERGED","merged_at":"2026-10-04T13:00:00Z","commits_after_run":0,"later_iterate_runs":0}' ]
    [ "$(run_field wf_review 'has("pr_outcome")')" = 'false' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup | del(.by_code)')" = '{"holds":1,"merged":1,"merged_unchanged":1,"closed":0,"open":0,"unknown":0}' ]
}

@test "hold_followup.by_code は同じ件数を HOLD の理由ごとに分け、理由を複数持つ run はそれぞれに数える" {
    stub_gh '{"state": "MERGED", "mergedAt": "2026-10-04T13:00:00Z", "commits": []}'
    write_record wf_sec 2026-10-04T10:20:00Z
    write_record wf_red 2026-10-04T10:40:00Z '{"result": {"merge_tier_hold_reasons": [{"code": "final_test_red"}], "pr_number": 458}}'
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$status" -eq 0 ]
    by_code="$(printf '%s' "$output" | jq -c '.summary.hold_followup.by_code | map_values([.holds, .merged_unchanged])')"
    [ "$(jq -c '.final_test_red' <<<"$by_code")" = '[1,1]' ]
    [ "$(jq -c '.security_review_unresolved' <<<"$by_code")" = '[1,1]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup.holds')" = '2' ]
}

@test "run の後に commit が足された HOLD と、後から単体の pr-iterate を回した HOLD は merged_unchanged に数えない" {
    stub_gh '{"state": "MERGED", "mergedAt": "2026-10-04T13:00:00Z", "commits": [
        {"committedDate": "2026-10-04T10:05:00Z"}, {"committedDate": "2026-10-04T10:40:00Z"}]}'
    write_record wf_hold 2026-10-04T10:20:00Z
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$(run_field wf_hold '.pr_outcome | [.commits_after_run, .later_iterate_runs]')" = '[1,0]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup | [.merged, .merged_unchanged]')" = '[1,0]' ]

    stub_gh '{"state": "MERGED", "mergedAt": "2026-10-04T13:00:00Z", "commits": [{"committedDate": "2026-10-04T10:05:00Z"}]}'
    write_iterate_record wf_I 2026-10-04T12:00:00Z
    write_iterate_record wf_other_pr 2026-10-04T12:30:00Z '{"args": {"pr": 999}, "result": {"pr": "999"}}'
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$(run_field wf_hold '.pr_outcome | [.commits_after_run, .later_iterate_runs]')" = '[0,1]' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup | [.merged, .merged_unchanged]')" = '[1,0]' ]
}

@test "gh が失敗した run は pr_outcome を null にして unknown に数え、実行は止めない" {
    stub_gh 'not json' 1
    write_record wf_hold 2026-10-04T10:20:00Z
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$status" -eq 0 ]
    [ "$(run_field wf_hold '.pr_outcome')" = 'null' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup | del(.by_code)')" = '{"holds":1,"merged":0,"merged_unchanged":0,"closed":0,"open":0,"unknown":1}' ]
}

@test "repo が OWNER/NAME の形でない・PR 番号が無い HOLD は gh に渡さない" {
    stub_gh '{"state": "OPEN", "mergedAt": null, "commits": []}'
    write_record wf_badrepo 2026-10-04T10:20:00Z '{"args": {"setup": {"repo": "acme/app --json x; echo"}}}'
    write_record wf_nopr 2026-10-04T10:30:00Z '{"result": {"pr_number": null}}'
    write_record wf_ok 2026-10-04T10:40:00Z
    PATH="$STUB:$PATH" run metrics --pr-outcomes
    [ "$status" -eq 0 ]
    [ "$(grep -c '/pulls/[0-9]*$' "$GH_CALLS")" = "1" ]
    [ "$(run_field wf_ok '.pr_outcome.state')" = '"OPEN"' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup | [.holds, .open, .unknown]')" = '[3,1,2]' ]
}

@test "--append-to の行に pr_outcome は貯めず、--from-log --pr-outcomes で読むたびに引く" {
    LOG="$BATS_TEST_TMPDIR/run-metrics.jsonl"
    stub_gh '{"state": "OPEN", "mergedAt": null, "commits": []}'
    write_record wf_hold 2026-10-04T10:20:00Z
    PATH="$STUB:$PATH" run metrics --pr-outcomes --append-to "$LOG"
    [ "$status" -eq 0 ]
    [ "$(run_field wf_hold '.pr_outcome.state')" = '"OPEN"' ]
    [ "$(jq -c 'has("pr_outcome")' "$LOG")" = 'false' ]

    stub_gh '{"state": "MERGED", "mergedAt": "2026-10-04T13:00:00Z", "commits": []}'
    PATH="$STUB:$PATH" run bash "$SCRIPT" --from-log "$LOG" --now "$NOW" --prices "$PRICES" --pr-outcomes
    [ "$status" -eq 0 ]
    [ "$(run_field wf_hold '.pr_outcome.state')" = '"MERGED"' ]
    [ "$(printf '%s' "$output" | jq -c '.summary.hold_followup.merged_unchanged')" = '1' ]
}
