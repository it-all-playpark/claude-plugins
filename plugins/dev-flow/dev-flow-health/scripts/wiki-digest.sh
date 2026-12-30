#!/usr/bin/env bash
# wiki-digest.sh - dev-flow-health の 1 日分の要約を、agent が共有する git の wiki（raw / pages / index / log の形）に書いて push する
#
# LLM を使わない決定論スクリプト。daily.sh が --wiki-dir を受けたときだけ呼ぶ（opt-in。既定では何も書かない）。
# 窓は (--now の 24 時間前, --now]。1 日 1 端末 1 ファイル <wiki-dir>/raw/dev-flow-health/<--now の現地日付>-<host>.md を作り、
# 既にあれば何もしない — raw は書いた後で書き換えない約束なので、同じ日の 2 回目以降の実行は足さない。
# host をファイル名に入れるのは、dev-flow を複数の端末で回すと端末ごとに別の run と別のレポートを持つため
# （日付だけのファイル名だと、先に書いた端末の分しか残らない）。
#
# 書く中身は数と識別子だけ:
#   - 窓に generated_at が入るレポート（<out-dir>/YYYY-MM-DDTHHMMSSZ*.json）の new / regressed の signature
#     （skill・category・phase・status・件数・issue id）と model_changes（agentType と model ID）、最新レポートの件数
#   - HOLD の signature（category hold）だけ、その HOLD 理由の code（health-report.sh が template に入れる
#     `ac_human_pending` / `iterate_non_lgtm status=stuck` などの決まった形）。形が違えば載せない
#   - <out-dir>/classifications.jsonl のうち窓のレポートに付いた振り分け（dev_flow / target_repo / environment / transient）と
#     起票した issue 番号。cloud から「再発が振り分けられたか・起票されたか」を読めるようにする。reason は LLM の文なので書かない
#   - <out-dir>/run-metrics.jsonl を run-metrics.sh --from-log で読んだ workflow ごとの件数・所要の中央値・定価換算の合計・
#     merge tier と HOLD 理由の件数
#   - <out-dir>/remote-runs.jsonl のうち窓の中で取り込んだ run（クラウドで回した分）の skill ごとの本数・merge tier・
#     pr-iterate の終端 status・HOLD 理由の件数。PR から取り込むので、どの端末のファイルにも同じ run が載る
#   - 動かした script の commit（launcher が DEV_FLOW_HEALTH_COMMIT で渡したとき。Mac の外から古い script に気づくため）
# signature の template・recent_runs の message・PR の文は書かない（PR 由来の文が wiki に入り、後で読む agent への指示に
# 化けるのを防ぐ）。識別子は [A-Za-z0-9._:/-] の語を 1 つの空白でつないだ形（phase の `Merge tier` など）以外なら "?" にする。
# run も new / regressed も model_changes も無い日はファイルを作らない（status: empty）。
#
# git: pull --rebase → ファイルと log/<YYYY-MM>.md の 1 行を commit → push。push が拒否されたら pull --rebase してもう 1 回だけ。
# 失敗しても終了コードは 0 で、理由を error に出す（記録用なので daily.sh を止めない）。push できなかった commit は手元に残り、
# 次の実行の pull --rebase と push で送られる。
#
# Usage:
#   wiki-digest.sh --wiki-dir DIR [--out-dir DIR] [--now ISO8601] [--host NAME]
#
#   --wiki-dir  wiki の git checkout（必須）
#   --out-dir   daily.sh の出力先。既定 ~/.claude/logs/dev-flow-health
#   --host      ファイル名と見出しに入れる端末の名前。既定は `hostname -s`。英小文字・数字・- 以外は - にする
#   --now       窓の終点（UTC, YYYY-MM-DDTHH:MM:SSZ）。既定は現在時刻。ファイル名の日付はこの時刻の現地日付（TZ に従う）
#
# 出力: stdout に {status, file, error} の JSON 1 行。
#   status: pushed | committed（commit したが push できなかった）| exists | empty | failed
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIKI_DIR=""
OUT_DIR="$HOME/.claude/logs/dev-flow-health"
NOW=""
HOST=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --wiki-dir) WIKI_DIR="${2:?}"; shift 2 ;;
        --out-dir) OUT_DIR="${2:?}"; shift 2 ;;
        --now) NOW="${2:?}"; shift 2 ;;
        --host) HOST="${2:?}"; shift 2 ;;
        -h|--help) sed -n '/^# Usage:/,/^# 出力:/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) jq -n --arg e "unknown option: $1" '{error: $e}' >&2; exit 2 ;;
    esac
done

result() {
    jq -nc --arg s "$1" --arg f "${2:-}" --arg e "${3:-}" \
        '{status: $s, file: (if $f == "" then null else $f end), error: (if $e == "" then null else $e end)}'
    exit 0
}

[[ -n "$WIKI_DIR" ]] || { jq -n '{error: "--wiki-dir is required"}' >&2; exit 2; }
[[ -n "$NOW" ]] || NOW="$(jq -rn 'now | floor | todateiso8601')"
[[ "$NOW" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || {
    jq -n --arg e "--now must be YYYY-MM-DDTHH:MM:SSZ: $NOW" '{error: $e}' >&2; exit 2; }
git -C "$WIKI_DIR" rev-parse --git-dir >/dev/null 2>&1 || result failed "" "wiki dir is not a git checkout"

[[ -n "$HOST" ]] || HOST="$(hostname -s 2>/dev/null || true)"
HOST="$(printf '%s' "$HOST" | tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -c 'a-z0-9-' '-' | sed 's/^-*//; s/-*$//' | cut -c1-40)"
[[ -n "$HOST" ]] || HOST="unknown"

SINCE="$(jq -rn --arg n "$NOW" '$n | fromdateiso8601 - 86400 | todateiso8601')"
DAY="$(jq -rn --arg n "$NOW" '$n | fromdateiso8601 | localtime | strftime("%Y-%m-%d")')"
REL="raw/dev-flow-health/$DAY-$HOST.md"

export GIT_TERMINAL_PROMPT=0
g() { git -C "$WIKI_DIR" "$@"; }

# 他の端末の追記を先に取り込んでから、今日のファイルの有無を見る
g pull --rebase --quiet >/dev/null 2>&1 || result failed "" "git pull --rebase failed"
[[ ! -e "$WIKI_DIR/$REL" ]] || result exists "$REL"

# --- 窓に入るレポート -------------------------------------------------------------
REPORTS=()
for f in "$OUT_DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z*.json; do
    [[ -f "$f" ]] || continue
    REPORTS+=("$f")
done
HEALTH='{"reports": 0, "latest": null, "signatures": [], "model_changes": []}'
if [[ ${#REPORTS[@]} -gt 0 ]]; then
    HEALTH="$(jq -s --arg since "$SINCE" --arg now "$NOW" '
        def id: if type == "string" and test("^[A-Za-z0-9._:/-]+( [A-Za-z0-9._:/-]+)*$") and length <= 120 then . else "?" end;
        def code: if type == "string" and test("^[a-z][a-z_]{0,60}( [a-z_]{1,40}=[A-Za-z0-9_.-]{1,60}){0,3}$") then . else null end;
        [ .[] | select(type == "object" and (.generated_at | type) == "string"
                       and .generated_at > $since and .generated_at <= $now) ]
        | sort_by(.generated_at) as $r
        | {reports: ($r | length),
           latest: (if ($r | length) > 0 then ($r | last | .summary) else null end),
           signatures: ([ $r[] | .signatures[]? | select(.status == "new" or .status == "regressed")
                          | {key: (.signature // ""), skill: (.skill | id), category: (.category | id), phase: (.phase | id),
                             status: (.status | id), count: (.count // 0), id: (.id | id),
                             code: (if .category == "hold" then (.template | code) else null end)} ]
                        | group_by(.key) | map(last | del(.key))),
           model_changes: ([ $r[] | .model_changes[]? | {agent_type: (.agent_type | id), model: (.model_id | id)} ]
                           | unique)}' "${REPORTS[@]}" 2>/dev/null)" || HEALTH='{"reports": 0, "latest": null, "signatures": [], "model_changes": []}'
fi

# --- 窓のレポートに付いた振り分け ------------------------------------------------------
# 同じ signature を何度も振り分けていれば最後の 1 件。壊れた行は飛ばす（記録用なので止めない）
if [[ -f "$OUT_DIR/classifications.jsonl" ]]; then
    CLASSIFIED="$(jq -c --slurpfile c <(jq -cR 'fromjson? | select(type == "object")' "$OUT_DIR/classifications.jsonl" 2>/dev/null) \
        --arg since "$SINCE" --arg now "$NOW" '
        ([ $c[] | select((.generated_at | type) == "string" and .generated_at > $since and .generated_at <= $now)
                | select(.classification | IN("dev_flow", "target_repo", "environment", "transient"))
                | {id: (.id | tostring), classification, issue: (if (.issue | type) == "number" then .issue else null end)} ]
         | group_by(.id) | map({key: .[0].id, value: last}) | from_entries) as $m
        | .signatures |= map(. + {classified: $m[.id]})' <<<"$HEALTH" 2>/dev/null)" || CLASSIFIED=""
    [[ -z "$CLASSIFIED" ]] || HEALTH="$CLASSIFIED"
fi

# --- 窓に終わった run ----------------------------------------------------------------
METRICS='{}'
if [[ -f "$OUT_DIR/run-metrics.jsonl" ]]; then
    METRICS="$(bash "$SCRIPT_DIR/run-metrics.sh" --from-log "$OUT_DIR/run-metrics.jsonl" --since "$SINCE" --now "$NOW" 2>/dev/null \
        | jq -c '.summary | with_entries(select(.value | type == "object" and has("runs")))' 2>/dev/null)" || METRICS='{}'
fi

# --- 窓の中で取り込んだ、クラウドの run ---------------------------------------------------
REMOTE='{}'
if [[ -f "$OUT_DIR/remote-runs.jsonl" ]]; then
    REMOTE="$(jq -cs --arg since "$SINCE" --arg now "$NOW" '
        def tally: reduce .[] as $k ({}; .[$k] += 1);
        map(select(.seen_at > $since and .seen_at <= $now)) | group_by(.skill)
        | map({key: .[0].skill, value: {
            runs: length,
            merge_tier: (map(.telemetry.merge_tier // empty) | tally),
            iterate_status: (map(.telemetry.iterate_status // empty) | tally),
            hold_codes: (map(.telemetry.hold_reason_codes // [] | unique[]) | tally)}}) | from_entries' \
        "$OUT_DIR/remote-runs.jsonl" 2>/dev/null)" || REMOTE='{}'
fi
REMOTE_RUNS="$(jq -n --argjson r "$REMOTE" '[$r[] | .runs] | add // 0')"

SCRIPT_COMMIT=""
[[ ! "${DEV_FLOW_HEALTH_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]] || SCRIPT_COMMIT="${DEV_FLOW_HEALTH_COMMIT:0:12}"

TOTAL_RUNS="$(jq -n --argjson m "$METRICS" '[$m[] | .runs] | add // 0')"
NOTABLE="$(jq -n --argjson h "$HEALTH" '($h.signatures | length) + ($h.model_changes | length)')"
[[ "$TOTAL_RUNS" -gt 0 || "$REMOTE_RUNS" -gt 0 || "$NOTABLE" -gt 0 ]] || result empty

BODY="$(jq -rn --argjson h "$HEALTH" --argjson m "$METRICS" --argjson r "$REMOTE" --arg commit "$SCRIPT_COMMIT" --arg day "$DAY" --arg host "$HOST" --arg since "$SINCE" --arg now "$NOW" '
    def id: if type == "string" and test("^[A-Za-z0-9._:/-]+( [A-Za-z0-9._:/-]+)*$") and length <= 120 then . else "?" end;
    def class: if .classified == null then "振り分けの記録なし"
               else "振り分け \(.classified.classification)" + (if .classified.issue == null then "" else "、issue #\(.classified.issue)" end) end;
    def counts: if (. // {}) == {} then "なし" else (to_entries | map("\(.key | id) \(.value)") | join(", ")) end;
    def num: if . == null then "-" else tostring end;
    "# dev-flow-health \($day) \($host)",
    "",
    "窓 (\($since), \($now)]。daily.sh の wiki-digest.sh が書いた数だけの記録（書いた後は書き換えない）。\(if $commit == "" then "" else "動かした script は claude-plugins の \($commit)。" end)",
    "",
    "## run",
    (if ($m | length) == 0 then "- run なし" else
        ($m | to_entries[] | .key as $w | .value |
          "- \($w | id): \(.runs) 本、所要の中央値 \(.duration_seconds.median | num) 秒、定価換算の合計 $\(.list_price_usd_total | num)、merge tier: \(.merge_tier | counts)、HOLD 理由: \(.hold_codes | counts)")
     end),
    (if ($r | length) == 0 then empty else
        "",
        "## クラウドの run",
        ($r | to_entries[] | .key as $w | .value |
          "- \($w | id): \(.runs) 本、merge tier: \(.merge_tier | counts)、終端 status: \(.iterate_status | counts)、HOLD 理由: \(.hold_codes | counts)"),
        "- PR の終端サマリーから取り込んだ分。所要と費用は無く、同じ run が他の端末のファイルにも載る"
     end),
    "",
    "## 失敗の型（new / regressed）",
    (if ($h.signatures | length) == 0 then "- なし" else
        ($h.signatures[] | "- \(.status) \(.skill) / \(.category) / \(.phase)\(if .code == null then "" else " / \(.code)" end): \(.count) 回（id \(.id)、\(class)）") end),
    (if $h.latest == null then empty else
        "- 最新のレポートの件数: new \($h.latest.new) / regressed \($h.latest.regressed) / ongoing \($h.latest.ongoing) / resolved \($h.latest.resolved)" end),
    "",
    "## model の変化",
    (if ($h.model_changes | length) == 0 then "- なし" else ($h.model_changes[] | "- \(.agent_type): \(.model)") end)
')"

mkdir -p "$WIKI_DIR/raw/dev-flow-health" "$WIKI_DIR/log"
printf '%s\n' "$BODY" > "$WIKI_DIR/$REL"
REMOTE_NOTE=""
[[ "$REMOTE_RUNS" -eq 0 ]] || REMOTE_NOTE="（ほかにクラウド $REMOTE_RUNS 本）"
LOG_REL="log/${DAY:0:7}.md"
printf -- '- %s [ingest] dev-flow-health %s — run %s 本%s、new / regressed %s 件、model の変化 %s 件\n' \
    "$DAY" "$REL" "$TOTAL_RUNS" "$REMOTE_NOTE" "$(jq -n --argjson h "$HEALTH" '$h.signatures | length')" \
    "$(jq -n --argjson h "$HEALTH" '$h.model_changes | length')" >> "$WIKI_DIR/$LOG_REL"

g add -- "$REL" "$LOG_REL" >/dev/null 2>&1 || result failed "$REL" "git add failed"
g commit --quiet -m "ingest: dev-flow-health $DAY $HOST" >/dev/null 2>&1 || result failed "$REL" "git commit failed"
if g push --quiet >/dev/null 2>&1; then
    result pushed "$REL"
fi
if g pull --rebase --quiet >/dev/null 2>&1 && g push --quiet >/dev/null 2>&1; then
    result pushed "$REL"
fi
result committed "$REL" "git push failed (the commit stays local and goes out with the next push)"
