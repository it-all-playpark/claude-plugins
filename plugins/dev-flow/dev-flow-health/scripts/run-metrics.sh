#!/usr/bin/env bash
# run-metrics.sh - dev-flow / pr-iterate の run ごとの spawn 数・所要時間・token・定価換算を JSON で出す
#
# LLM を使わない決定論スクリプト。dev-flow の構成を変えたときに「速く・安く・正確になったか」を同じ物差しで比べるための
# 基準値を出す。gate・merge tier・health-report.sh の signature の入力にはしない（記録専用）。
#
# 入力は Claude Code が残す Workflow の実行記録と、その run が spawn した agent の transcript:
#   <projects-dir>/<project>/<session>/workflows/<runId>.json
#       run 1 回につき 1 ファイル。workflowName（dev-flow-run / pr-iterate-run）・startTime・durationMs・timestamp（終了）・
#       args・result（merge tier・HOLD 理由・iterate の終端 status）・workflowProgress[]（spawn ごとの agentType）を読む
#   <projects-dir>/<project>/<session>/subagents/workflows/<runId>/agent-<id>.jsonl と隣の agent-<id>.meta.json
#       assistant 行の message.usage を message.id ごとに 1 回だけ足す（同じ request が content block ごとに複数行に
#       なり、usage は同じ値が入る）。Bash の実行時間は tool_use の行から同じ tool_use_id の tool_result の行までの差
# nested の pr-iterate は親の dev-flow run の記録と agent の置き場に入るので、親の run の 1 行に含まれる。
# 実行記録と transcript の形は Claude Code の内部仕様で、保存期間が過ぎると消える。読めないファイルは飛ばして
# scan.unreadable に数え、終了コードは変えない（advisory なので fail-open）。消える前の値を残すには --append-to を使う。
# script 本文・prompt・agent の応答・HOLD 理由の文は出力に入れない（PR 由来の文を含むため）。
#
# run の 1 行（runs[] の要素。--append-to の JSONL の 1 行も同じ形）:
#   run_id / workflow（dev-flow | pr-iterate）/ caller（pr-iterate の起動元）/ status / started_at / ended_at / duration_seconds
#   repo / issue / pr_number / plugin_commit
#   outcome       : merge_tier・hold_codes・hold_kind・result_status・iterate_status・shape・route・eval_verdict・security_review
#                   （security_review.codex_fallback は、Codex で判定できずに security-reviewer が判定した round の数）
#   spawns        : total・relay・non_relay・by_agent_type。relay は決定論 script を写す中継（dev-runner 系と *-relay）
#   agent_seconds : total・relay・relay_bash・relay_overhead（読めた transcript の分だけ）。relay_overhead は中継の所要から
#                   Bash の実行時間（hook を含む）を引いた残りで、中継が直列に走った場合の「橋を渡るだけの時間」の上限
#   tokens        : by_model.<model ID>.{input, cache_write_5m, cache_write_1h, cache_read, output, requests} と、
#                   同じ形を agentType ごとに分けた by_agent_type.<agentType>.<model ID>（費用がどの役に寄っているかを見る）
#   list_price_usd: --prices の単価で換算した額。単価表に無い model が token を使っていれば null にし、unpriced_models に挙げる
#                   （一部だけ足した額を合計として出さない）。transcript が 1 本も読めない run も null。
#                   定額プランの請求額ではなく、費用がどこに寄っているかの目安
#   transcripts   : expected（実行記録の agentCount）・found（読めた transcript の数）。found が少ない run の
#                   agent_seconds・tokens・list_price_usd は実際より小さい
#   pr_outcome    : --pr-outcomes のときだけ。HOLD の dev-flow run の PR の state・merged_at・commits_after_run・
#                   later_iterate_runs（同じ PR の単体 pr-iterate が、読んだ範囲でその run の後に何回あるか）
#
# Usage:
#   run-metrics.sh [--projects-dir DIR] [--now ISO8601] [--since ISO8601] [--window-hours N]
#                  [--prices FILE] [--append-to FILE] [--pr-outcomes]
#   run-metrics.sh --from-log FILE [--now ISO8601] [--since ISO8601] [--window-hours N] [--prices FILE] [--pr-outcomes]
#
#   --projects-dir  既定 ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects
#   --now           窓の終点（UTC, YYYY-MM-DDTHH:MM:SSZ）。既定は現在時刻
#   --since         窓の始点（この時刻ちょうどは含まない）。既定は --now から --window-hours 前
#   --window-hours  既定 24
#                   走査では実行記録の mtime（run の終了とほぼ同時）、--from-log では ended_at が窓 (since, now] に入る run を読む。
#                   終了時刻がまだ無い記録（走っている途中の run）は読まず scan.unfinished に数える
#   --prices        単価表。既定は本スクリプトの隣の list-prices.json
#   --append-to     読んだ run のうち、FILE（JSONL）にまだ無い run_id の行を追記する。daily.sh がこれで毎回の窓の run を残す。
#                   pr_outcome は貯めない（時間で変わるので、読むたびに --pr-outcomes で引く）
#   --from-log      走査せず、--append-to で貯めた JSONL から窓に入る run を読む（transcript が消えた後の集計用）。
#                   list_price_usd は貯めた token から今の単価表で計算し直す
#   --pr-outcomes   HOLD の dev-flow run の PR を gh-rest.sh の pr-view（REST の GET）で 1 回ずつ引き、その後 commit が足されたか・merge されたかを足す。
#                   通信するので既定では行わない。gh の失敗はその run の pr_outcome を null にするだけで続ける
#
# 出力: stdout に JSON 1 つ {generated_at, window, source, prices_as_of, runs, summary, scan}。
#   summary.<workflow> は runs（件数）・duration_seconds / spawns / relay_spawns / relay_overhead_seconds / list_price_usd の
#   中央値と p90・list_price_usd_total（窓の合計）・list_price_usd_by_agent_type（agentType ごとの合計。単価表に無い model を
#   使った agentType は null）・merge_tier / result_status / hold_codes の件数・by_repo。--pr-outcomes のときは summary.hold_followup
#   （holds・merged・merged_unchanged・closed・open・unknown。merged_unchanged は merge 済みで、run の後の commit が 0 件で、
#   後の単体 pr-iterate も無い HOLD）と、同じ件数を HOLD の理由（hold_codes）ごとに分けた hold_followup.by_code
#   （理由を複数持つ run はそれぞれに数える）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die_json() {
    jq -n --arg e "$1" '{error: $e}' >&2
    exit "${2:-2}"
}

usage() {
    sed -n '/^# Usage:/,/^# 出力:/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

PROJECTS_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
NOW=""
SINCE=""
WINDOW_HOURS="24"
PRICES="$SCRIPT_DIR/list-prices.json"
APPEND_TO=""
FROM_LOG=""
PR_OUTCOMES=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --projects-dir) PROJECTS_DIR="${2:?}"; shift 2 ;;
        --now) NOW="${2:?}"; shift 2 ;;
        --since) SINCE="${2:?}"; shift 2 ;;
        --window-hours) WINDOW_HOURS="${2:?}"; shift 2 ;;
        --prices) PRICES="${2:?}"; shift 2 ;;
        --append-to) APPEND_TO="${2:?}"; shift 2 ;;
        --from-log) FROM_LOG="${2:?}"; shift 2 ;;
        --pr-outcomes) PR_OUTCOMES=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die_json "unknown option: $1" ;;
    esac
done

ISO_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
[[ -n "$NOW" ]] || NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[[ "$NOW" =~ $ISO_RE ]] || die_json "invalid --now: $NOW (YYYY-MM-DDTHH:MM:SSZ)"
[[ "$WINDOW_HOURS" =~ ^[1-9][0-9]*$ ]] || die_json "invalid --window-hours: $WINDOW_HOURS"
if [[ -z "$SINCE" ]]; then
    SINCE="$(jq -rn --arg now "$NOW" --argjson h "$WINDOW_HOURS" '$now | fromdateiso8601 - ($h * 3600) | todateiso8601')"
fi
[[ "$SINCE" =~ $ISO_RE ]] || die_json "invalid --since: $SINCE (YYYY-MM-DDTHH:MM:SSZ)"
[[ -z "$FROM_LOG" || -z "$APPEND_TO" ]] || die_json "--from-log and --append-to cannot be combined"
[[ -z "$FROM_LOG" || -f "$FROM_LOG" ]] || die_json "--from-log: no such file: $FROM_LOG"

# 単価表。形が違えば止める（単価を取り違えた額を出さない）
PRICES_JSON="$(jq -c '
    if (.models | type) == "array"
       and all(.models[]; (.prefix | type) == "string"
               and all(.input, .output, .cache_read, .cache_write_5m, .cache_write_1h; type == "number"))
    then {as_of: (.as_of // null), models}
    else error("shape") end' "$PRICES" 2>/dev/null)" || die_json "invalid --prices: $PRICES"

# --- 実行記録 1 件の要約 ---------------------------------------------------------
# script 本文・prompt・agent の応答は出さない（記録の大半を占め、PR 由来の文を含む）。
# 結果の値は enum の形（英数字と _ . : - の 80 字まで）か、決まった型の数値・真偽値だけを写し、それ以外は null にする —
# 出力は issue に貼られうるので、値の形が変わって文が入っても外へ出さない
# shellcheck disable=SC2016
RECORD_FILTER='
def relay: test("^(dev-runner(-.*)?|.*-relay)$");
def tag: if type == "string" and test("^[A-Za-z0-9_.:-]{1,80}$") then . else null end;
def short: if type == "string" then (sub("^dev-flow:"; "") | tag // "unknown") else "unknown" end;
select(type == "object")
| select(.workflowName == "dev-flow-run" or .workflowName == "pr-iterate-run")
| if (.durationMs | type) != "number" or (.timestamp | type) != "string" then {unfinished: true} else
  (.workflowName | sub("-run$"; "")) as $wf
| (.result | if type == "object" then . else {} end) as $r
| (.args | if type == "object" then . else {} end) as $a
| [ .workflowProgress | arrays | .[] | objects | select(.type == "workflow_agent") | (.agentType | short) ] as $types
| {
    run_id: (.runId | strings),
    workflow: $wf,
    caller: (if $wf == "pr-iterate" then ($a.nested.caller? | tag) else null end),
    status: (.status | tag),
    started_at: (.startTime | if type == "number" then (. / 1000 | floor | todateiso8601) else null end),
    ended_at: (.timestamp | sub("\\.[0-9]+Z$"; "Z")),
    duration_seconds: (.durationMs / 1000 | round),
    repo: ((if $wf == "dev-flow" then $a.setup.repo? else $a.nested.repo? end)
           | if type == "string" and test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") then . else null end),
    issue: (if $wf == "dev-flow"
            then (($r.issue // $a.issue) | if type == "number" then tostring elif type == "string" and test("^[0-9]+$") then . else null end)
            else null end),
    pr_number: ((if $wf == "dev-flow" then $r.pr_number else ($r.pr // $a.pr) end)
                | if type == "number" then . elif type == "string" and test("^[0-9]+$") then tonumber else null end),
    plugin_commit: ((if $wf == "dev-flow" then $a.setup.plugin_commit? else $a.plugin_commit end)
                    | if type == "string" and test("^[0-9a-f]{7,40}$") then . else null end),
    outcome: {
      merge_tier: ($r.merge_tier | tag),
      hold_codes: [ $r.merge_tier_hold_reasons | arrays | .[] | objects | .code | tag | strings ],
      hold_kind: ($r.merge_tier_hold_kind | tag),
      result_status: ($r.status | tag),
      iterate_status: ((if $wf == "dev-flow" then $r.iterate_status else $r.status end) | tag),
      shape: ($r.shape | tag),
      route: ($r.route | tag),
      eval_verdict: ($r.eval_verdict | tag),
      security_review: ($r.security_review | if type == "object"
                        then {target: (.target | if type == "boolean" then . else null end), status: (.status | tag),
                              rounds: (.rounds | numbers // null), critical: (.critical | numbers // null),
                              major: (.major | numbers // null), codex_fallback: (.codex_fallback | numbers // null)}
                        else null end)
    },
    spawns: {
      total: ($types | length),
      relay: ([$types[] | select(relay)] | length),
      non_relay: ([$types[] | select(relay | not)] | length),
      by_agent_type: ($types | group_by(.) | map({key: .[0], value: length}) | from_entries)
    },
    agents_expected: (.agentCount | if type == "number" then . else null end)
  }
| select(.run_id != null)
end
'

# --- run の agent transcript の集計 -----------------------------------------------
# 入力は agent-*.jsonl の生の行（-R）。1 ファイル 1 要素の配列を出す。JSON として読めない行は飛ばす。
# 行ごとに必要な値だけを抜いてから file ごとにまとめる（state を行ごとに書き換える形は、長い transcript で行数の 2 乗かかる）。
# shellcheck disable=SC2016
AGENT_FILTER='
def ts_ms:
  if type != "string" then null
  else (capture("^(?<d>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.(?<f>[0-9]{1,9}))?Z$") // null) as $m
    | if $m == null then null
      else (($m.d + "Z") | fromdateiso8601) * 1000
           + (if $m.f == null then 0 else (($m.f + "00")[0:3] | tonumber) end)
      end
  end;
def num: if type == "number" then . else 0 end;
# 重なった区間は 1 回だけ数える（同じ request の中で Bash を並べて呼んだ場合）
def union_ms: sort_by(.s) | reduce .[] as $i ({total: 0, end: null};
    if .end == null or $i.s >= .end then .total += ($i.e - $i.s) | .end = $i.e
    elif $i.e > .end then .total += ($i.e - .end) | .end = $i.e
    else . end) | .total;
[ inputs | (try fromjson catch null) | objects
  | (.message | if type == "object" then . else {} end) as $m
  | {f: input_filename,
     t: (.timestamp | ts_ms),
     id: (if .type == "assistant" and ($m.id | type) == "string" and ($m.usage | type) == "object" then $m.id else null end),
     model: ($m.model | if type == "string" and . != "" then .[0:100] else "unknown" end),
     u: ($m.usage | if type == "object"
         then {input: (.input_tokens | num),
               cache_write_1h: (.cache_creation.ephemeral_1h_input_tokens? | num),
               cache_write_5m: ((.cache_creation_input_tokens | num) - (.cache_creation.ephemeral_1h_input_tokens? | num)),
               cache_read: (.cache_read_input_tokens | num),
               output: (.output_tokens | num)}
         else null end),
     uses: (if .type == "assistant"
            then [$m.content | arrays | .[] | objects | select(.type == "tool_use" and .name == "Bash") | .id | strings]
            else [] end),
     res: (if .type == "user"
           then [$m.content | arrays | .[] | objects | select(.type == "tool_result") | .tool_use_id | strings]
           else [] end)} ]
| group_by(.f)
| map(. as $ev
      | [$ev[].t | numbers] as $ts
      | {id: ($ev[0].f | split("/") | last | sub("^agent-"; "") | sub("\\.jsonl$"; "")),
         seconds: (if ($ts | length) == 0 then 0 else (($ts | max) - ($ts | min)) / 1000 end),
         bash_seconds: ([$ev[] | select(.t != null) | .t as $t | (.uses[] | {id: ., s: $t}), (.res[] | {id: ., e: $t})]
                        | group_by(.id)
                        | map(([.[].s | numbers] | min) as $s | ([.[].e | numbers] | min) as $e
                              | select($s != null and $e != null and $e >= $s) | {s: $s, e: $e})
                        | union_ms / 1000),
         by_model: ([$ev[] | select(.id != null)] | group_by(.id) | map(last)
                    | group_by(.model)
                    | map({key: .[0].model,
                           value: {input: (map(.u.input) | add),
                                   cache_write_5m: (map(.u.cache_write_5m) | add),
                                   cache_write_1h: (map(.u.cache_write_1h) | add),
                                   cache_read: (map(.u.cache_read) | add),
                                   output: (map(.u.output) | add),
                                   requests: length}})
                    | map(select(.value | .input + .cache_write_5m + .cache_write_1h + .cache_read + .output > 0))
                    | from_entries)})
'

# --- 定価換算 ---------------------------------------------------------------------
# 入力は tokens.by_model、$found は読めた transcript の数、$prices は単価表。走査でも --from-log でも同じ式を通す
# shellcheck disable=SC2016
PRICE_DEFS='
# {<model ID>: {input, ...}} の配列を model ごとに足し合わせる
def merge_models: [.[] | to_entries[]] | group_by(.key)
  | map({key: .[0].key,
         value: (map(.value) | {input: (map(.input) | add), cache_write_5m: (map(.cache_write_5m) | add),
                                cache_write_1h: (map(.cache_write_1h) | add), cache_read: (map(.cache_read) | add),
                                output: (map(.output) | add), requests: (map(.requests) | add)})})
  | from_entries;
# model ID に当たる単価（ID が prefix と一致するか、prefix の後ろが - で続くもの。複数当たれば長い prefix）
def price($m): [ $prices.models[] | select(.prefix as $p | $m == $p or ($m | startswith($p + "-"))) ]
               | sort_by(.prefix | length) | last;
def priced($found): . as $bm
  | [ $bm | keys[] | select(price(.) == null) ] as $unpriced
  | {list_price_usd: (if $found == 0 or ($unpriced | length) > 0 then null
                      else ([ $bm | to_entries[] | price(.key) as $p | .value
                              | (.input * $p.input + .cache_write_5m * $p.cache_write_5m
                                 + .cache_write_1h * $p.cache_write_1h + .cache_read * $p.cache_read
                                 + .output * $p.output) / 1000000 ] | add // 0 | . * 10000 | round | . / 10000)
                      end),
     unpriced_models: $unpriced};
'

# --- 実行記録の要約・agent の集計・agentType・単価表から run の 1 行を作る ---------------
# $rec = 実行記録の要約、$agents = AGENT_FILTER の出力、$metas = [{id, agent_type}]、$prices = 単価表
# shellcheck disable=SC2016
ROW_FILTER="$PRICE_DEFS"'
def relay: test("^(dev-runner(-.*)?|.*-relay)$");
def round1: . * 10 | round | . / 10;
($metas | map({key: .id, value: .agent_type}) | from_entries) as $type_of
| ($agents | map(. + {agent_type: ($type_of[.id] // "unknown")})) as $as
| ($as | map(.by_model) | merge_models) as $by_model
| ($as | group_by(.agent_type)
   | map({key: .[0].agent_type, value: (map(.by_model) | merge_models)})
   | map(select(.value | length > 0)) | from_entries) as $by_type
| ($rec | del(.agents_expected)) + {
    agent_seconds: {
      total: ([$as[].seconds] | add // 0 | round1),
      relay: ([$as[] | select(.agent_type | relay) | .seconds] | add // 0 | round1),
      relay_bash: ([$as[] | select(.agent_type | relay) | .bash_seconds] | add // 0 | round1),
      relay_overhead: ([$as[] | select(.agent_type | relay) | (.seconds - .bash_seconds)] | add // 0 | round1)
    },
    tokens: {by_model: $by_model, by_agent_type: $by_type}
  }
  + ($by_model | priced($as | length))
  + {transcripts: {expected: $rec.agents_expected, found: ($as | length)}}
'

UNREADABLE=0
UNFINISHED=0
SCAN_ERROR=""
ROWS=""
TMP="$(mktemp -d "${TMPDIR:-/tmp}/run-metrics.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# agent-*.meta.json から [{id, agent_type}] を作る。1 件でも壊れていると jq はそこで止まるので、その時だけ 1 ファイルずつ読む
read_metas() {
    local dir="$1" out f
    local -a files=()
    for f in "$dir"/agent-*.meta.json; do
        [[ -f "$f" ]] && files+=("$f")
    done
    [[ ${#files[@]} -gt 0 ]] || { printf '[]'; return 0; }
    # shellcheck disable=SC2016
    local filter='{id: (input_filename | split("/") | last | sub("^agent-"; "") | sub("\\.meta\\.json$"; "")),
                   agent_type: (.agentType | if type == "string" then sub("^dev-flow:"; "") else "unknown" end)}'
    if out="$(jq -c "$filter" "${files[@]}" 2>/dev/null)"; then
        printf '%s\n' "$out" | jq -s -c .
        return 0
    fi
    for f in "${files[@]}"; do
        jq -c "$filter" "$f" 2>/dev/null || true
    done | jq -s -c .
}

scan_runs() {
    if [[ ! -d "$PROJECTS_DIR" ]]; then
        SCAN_ERROR="projects_dir_not_found"
        return 0
    fi
    if [[ ! -r "$PROJECTS_DIR" || ! -x "$PROJECTS_DIR" ]]; then
        SCAN_ERROR="projects_dir_unreadable"
        return 0
    fi
    local files rec_file rec run_id agent_dir agents metas row
    local s="${SINCE//[-:TZ]/}" n="${NOW//[-:TZ]/}"
    TZ=UTC touch -t "${s:0:12}.${s:12:2}" "$TMP/since"
    TZ=UTC touch -t "${n:0:12}.${n:12:2}" "$TMP/now"
    # 実行記録は <session>/workflows/ の直下。agent の置き場（<session>/subagents/）は降りない —
    # 同じ形の json を run と数えないためと、ファイルの大半を占める transcript を走査しないため
    if ! files="$(find "$PROJECTS_DIR" -type d -name subagents -prune -o -type f -name '*.json' -path '*/workflows/*' \
            -newer "$TMP/since" ! -newer "$TMP/now" -print 2>/dev/null | sort)"; then
        SCAN_ERROR="projects_dir_unreadable"
        return 0
    fi
    while IFS= read -r rec_file; do
        [[ -n "$rec_file" ]] || continue
        [[ "$(dirname "$rec_file")" == */workflows ]] || continue
        if ! rec="$(jq -c "$RECORD_FILTER" "$rec_file" 2>/dev/null)"; then
            UNREADABLE=$((UNREADABLE + 1))
            continue
        fi
        # dev-flow / pr-iterate 以外の workflow の記録は対象外（読めなかった数には入れない）
        [[ -n "$rec" ]] || continue
        # 終了時刻と所要時間がまだ無い記録は走っている途中。終わると記録が書き直されて mtime が進むので、後の窓で読む
        if [[ "$rec" == '{"unfinished":true}' ]]; then
            UNFINISHED=$((UNFINISHED + 1))
            continue
        fi
        run_id="$(printf '%s' "$rec" | jq -r '.run_id')"
        agent_dir="$(dirname "$(dirname "$rec_file")")/subagents/workflows/$run_id"
        agents='[]'
        metas='[]'
        if [[ -d "$agent_dir" ]]; then
            local -a jsonl=()
            local f
            for f in "$agent_dir"/agent-*.jsonl; do
                [[ -f "$f" ]] && jsonl+=("$f")
            done
            if [[ ${#jsonl[@]} -gt 0 ]]; then
                if ! agents="$(jq -n -R -c "$AGENT_FILTER" "${jsonl[@]}" 2>/dev/null)"; then
                    agents='[]'
                    UNREADABLE=$((UNREADABLE + 1))
                fi
            fi
            metas="$(read_metas "$agent_dir")"
        fi
        if ! row="$(jq -n -c --argjson rec "$rec" --argjson agents "$agents" --argjson metas "$metas" \
                --argjson prices "$PRICES_JSON" "$ROW_FILTER" 2>/dev/null)"; then
            UNREADABLE=$((UNREADABLE + 1))
            continue
        fi
        ROWS+="$row"$'\n'
    done <<< "$files"
}

load_log() {
    # 壊れた行は飛ばして数える。同じ run_id が複数あれば最後の行を使う。
    # 定価換算は貯めた token から今の単価表で計算し直す（単価表を直した前後の run を同じ単価で比べるため）
    local total good
    total="$(grep -c . "$FROM_LOG" || true)"
    good="$(jq -R -c '(try fromjson catch null) | objects | select((.run_id | type) == "string") | 1' "$FROM_LOG" | grep -c . || true)"
    UNREADABLE=$((total - good))
    ROWS="$(jq -R -c --arg since "$SINCE" --arg now "$NOW" --argjson prices "$PRICES_JSON" "$PRICE_DEFS"'
        (try fromjson catch null) | objects | select((.run_id | type) == "string")
        | select((.ended_at | type) == "string" and .ended_at > $since and .ended_at <= $now)
        | (.transcripts.found? // 0) as $found
        | . + ((.tokens.by_model? // {}) | priced($found))' "$FROM_LOG" \
        | jq -s -c 'group_by(.run_id) | map(last) | .[]')"
    [[ -z "$ROWS" ]] || ROWS+=$'\n'
}

if [[ -n "$FROM_LOG" ]]; then
    load_log
else
    scan_runs
fi

# --- JSONL への追記 ---------------------------------------------------------------
# PR の問い合わせより前に行う（pr_outcome は時間で変わるので貯めず、読むたびに引く）
APPENDED=null
if [[ -n "$APPEND_TO" ]]; then
    mkdir -p "$(dirname "$APPEND_TO")"
    touch "$APPEND_TO"
    jq -R -c '(try fromjson catch null) | objects | .run_id | strings' "$APPEND_TO" > "$TMP/known.jsonl"
    NEW_ROWS="$(printf '%s' "$ROWS" | jq -c --slurpfile known "$TMP/known.jsonl" 'select(.run_id as $id | $known | index($id) | not)')"
    APPENDED=0
    if [[ -n "$NEW_ROWS" ]]; then
        printf '%s\n' "$NEW_ROWS" >> "$APPEND_TO"
        APPENDED="$(printf '%s\n' "$NEW_ROWS" | grep -c .)"
    fi
fi

# --- HOLD の run の PR のその後（opt-in） -------------------------------------------
# run ごとに PR の snapshot（_shared/scripts/gh-rest.sh の pr-view。REST の GET だけ）を 1 枚。repo は OWNER/NAME の形、PR は数値だけを渡す（実行記録の値をそのままコマンドに入れない）。
# gh の stdin は閉じる — 開いたままだと、ループが読んでいる残りの行を gh が読みうる
if [[ "$PR_OUTCOMES" == "true" && -n "$ROWS" ]]; then
    : > "$TMP/outcomes.jsonl"
    while IFS=$'\t' read -r run_id repo pr ended_at; do
        [[ -n "$run_id" ]] || continue
        outcome='null'
        if view="$(bash "$SCRIPT_DIR/../../_shared/scripts/gh-rest.sh" pr-view "$pr" --repo "$repo" --json state,mergedAt,commits 2>/dev/null < /dev/null)"; then
            outcome="$(printf '%s' "$view" | jq -c --arg ended "$ended_at" '
                {state: (.state | if type == "string" and test("^[A-Z_]{1,20}$") then . else null end),
                 merged_at: (.mergedAt | if type == "string" and test("^[0-9TZ:.+-]{1,40}$") then . else null end),
                 commits_after_run: ([.commits | arrays | .[] | objects | .committedDate | strings
                                      | select(. > $ended)] | length)}' 2>/dev/null)" || outcome='null'
        fi
        jq -n -c --arg id "$run_id" --argjson o "$outcome" '{run_id: $id, pr_outcome: $o}' >> "$TMP/outcomes.jsonl"
    done < <(printf '%s' "$ROWS" | jq -r '
        select(.workflow == "dev-flow" and .outcome.merge_tier == "HOLD"
               and (.pr_number | type) == "number" and .pr_number == (.pr_number | floor) and .pr_number > 0
               and (.repo | type) == "string" and (.repo | test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))
               and (.run_id | test("^[A-Za-z0-9_.-]+$")))
        | [.run_id, .repo, (.pr_number | tostring), .ended_at] | @tsv')
    ROWS="$(printf '%s' "$ROWS" | jq -s -c --slurpfile outcomes "$TMP/outcomes.jsonl" '
        . as $all
        | ($outcomes | map({key: .run_id, value: .pr_outcome}) | from_entries) as $by_run
        | .[]
        | . as $row
        | if $by_run | has($row.run_id) then
            . + {pr_outcome: ($by_run[$row.run_id]
                              | if . == null then null
                                else . + {later_iterate_runs: ([$all[] | select(.workflow == "pr-iterate" and .caller == "standalone"
                                                                                  and .repo == $row.repo and .pr_number == $row.pr_number
                                                                                  and .ended_at > $row.ended_at)] | length)}
                                end)}
          else . end')"
    ROWS+=$'\n'
fi

# --- 要約 -------------------------------------------------------------------------
# shellcheck disable=SC2016
SUMMARY_FILTER="$PRICE_DEFS"'
def median: map(select(. != null)) | sort
  | if length == 0 then null
    elif length % 2 == 1 then .[(length - 1) / 2]
    else (.[length / 2 - 1] + .[length / 2]) / 2 end;
# nearest-rank（上から 1 割に入る最小の値）
def p90: map(select(. != null)) | sort
  | if length == 0 then null else .[((length * 9 / 10) | ceil) - 1] end;
def dist: {median: median, p90: p90};
# HOLD の run の配列 → その後の PR の扱いの件数
def followup: {holds: length,
    merged: (map(select(.pr_outcome.state? == "MERGED")) | length),
    merged_unchanged: (map(select(.pr_outcome.state? == "MERGED" and .pr_outcome.commits_after_run == 0
                                  and .pr_outcome.later_iterate_runs == 0)) | length),
    closed: (map(select(.pr_outcome.state? == "CLOSED")) | length),
    open: (map(select(.pr_outcome.state? == "OPEN")) | length),
    unknown: (map(select((.pr_outcome.state? // null) == null)) | length)};
def counts: map(select(. != null)) | group_by(.) | map({key: (.[0] | tostring), value: length}) | from_entries;
def per_workflow: {
    runs: length,
    duration_seconds: (map(.duration_seconds) | dist),
    spawns: (map(.spawns.total) | dist),
    relay_spawns: (map(.spawns.relay) | dist),
    relay_overhead_seconds: (map(select(.transcripts.found > 0) | .agent_seconds.relay_overhead) | dist),
    list_price_usd: (map(.list_price_usd) | dist),
    list_price_usd_total: (map(.list_price_usd | numbers) | add // 0 | . * 10000 | round | . / 10000),
    list_price_usd_by_agent_type: ([.[] | (.tokens.by_agent_type? // {}) | to_entries[]] | group_by(.key)
                                   | map({key: .[0].key, value: (map(.value) | merge_models | priced(1) | .list_price_usd)})
                                   | from_entries),
    merge_tier: (map(.outcome.merge_tier) | counts),
    result_status: (map(.outcome.result_status) | counts),
    hold_codes: (map(.outcome.hold_codes[]?) | counts),
    by_repo: (map(.repo) | counts)
  };
. as $runs
| {
    generated_at: $now,
    window: {since: $since, until: $now},
    source: $source,
    prices_as_of: $prices_as_of,
    runs: $runs,
    summary: ({
        "dev-flow": ([$runs[] | select(.workflow == "dev-flow")] | per_workflow),
        "pr-iterate": ([$runs[] | select(.workflow == "pr-iterate")] | per_workflow)
      }
      + (if $pr_outcomes then {hold_followup: (
            [$runs[] | select(.workflow == "dev-flow" and .outcome.merge_tier == "HOLD")] as $holds
            | ($holds | followup)
              + {by_code: ([$holds[] | .outcome.hold_codes[]?] | unique
                           | map(. as $c | {key: $c, value: ([$holds[] | select(.outcome.hold_codes | index($c))] | followup)})
                           | from_entries)})}
         else {} end)),
    scan: {unreadable: $unreadable, unfinished: $unfinished, error: (if $error == "" then null else $error end),
           appended: $appended}
  }
'

SOURCE="scan"
[[ -z "$FROM_LOG" ]] || SOURCE="log"
PRICES_AS_OF="$(printf '%s' "$PRICES_JSON" | jq -c '.as_of')"

printf '%s' "$ROWS" | jq -s \
    --arg now "$NOW" --arg since "$SINCE" --arg source "$SOURCE" --argjson prices_as_of "$PRICES_AS_OF" \
    --argjson unreadable "$UNREADABLE" --argjson unfinished "$UNFINISHED" --arg error "$SCAN_ERROR" \
    --argjson appended "$APPENDED" --argjson pr_outcomes "$PR_OUTCOMES" --argjson prices "$PRICES_JSON" \
    "sort_by(.ended_at, .run_id) | $SUMMARY_FILTER"
