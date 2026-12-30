#!/usr/bin/env bash
# remote-runs.sh - この端末の journal に残らない run（クラウドのセッションなど）の記録を、PR の終端サマリーを介して受け渡す
#
# クラウドのコンテナは終わると journal ごと消えるので、消えない場所（PR のコメント）に run の結果を 1 行残し、集計する端末が読む。
#   mark     run を回した側。Stop hook が DEV_FLOW_TELEMETRY_TO_PR=1 のときだけ呼ぶ。stdin の handoff
#            {skill, outcome, issue, repo, pr_number, telemetry} を、その run が投稿した終端サマリーの最後の行に
#            `<!-- dev-flow-telemetry {json} -->` として足す（GitHub の画面には出ない）
#   collect  集計する側。daily.sh が DEV_FLOW_HEALTH_REMOTE_RUNS=1 のときだけ呼ぶ。対象の repo は、手元の journal に出てくる
#            repo・--repo の checkout の origin・前に読んだ repo。印の付いたコメントを読み、journal の entry と同じ形の行を
#            <out-dir>/remote-runs.jsonl に comment id で重複なく追記する。health-report.sh と wiki-digest.sh が読む
#
# 印を付けるのは journal が消える側だけにする — journal が残る端末の run にも付けると、集計で同じ run を 2 回数える。
# 受け渡すのは RUN_FILTER の code と数だけ。PR は公開されうるので、書く側は error_msg などの自由文を載せない。
# 読む側も同じ形で検証し直す — コメントは PR 側の入力で、値は issue を起票する LLM が読むレポートに入る。
# dev-flow から起動された pr-iterate の run は受け渡さない（dev-flow の run の側で数える）。
# 載らない run: PR を作る前に止まった run、終端サマリーを投稿できなかった run（印を付ける先が無い）。
#
# 各行は timestamp（終端サマリーの投稿時刻 = run の終わり）と seen_at（取り込んだ窓の終点）を持つ。取り込みは run より
# 遅れるので、「窓に入ったか」は seen_at で決める（timestamp で決めると前の窓に落ちた run が二度と new にならない）。
# repo ごとに読み終えた時刻を <out-dir>/remote-runs-state.json に持ち、読めなかった repo は次の実行がそこからさかのぼる。
#
# Usage:
#   remote-runs.sh mark --epoch SECONDS < handoff.json
#   remote-runs.sh collect --out-dir DIR --now ISO8601 [--journal-dir DIR] [--repo DIR]
#
#   --epoch  handoff を書いた時刻。この MARK_BEFORE 秒前から MARK_AFTER 秒後に投稿されたサマリーだけをその run のものとみなす
#
# 出力: mark は {marked, reason}、collect は {appended, repos, failed_repos} の JSON 1 行。
set -euo pipefail

MARK_BEFORE=600
MARK_AFTER=60
FIRST_LOOKBACK_SECONDS=604800  # 初めて読む repo は 7 日前から
OVERLAP_SECONDS=600            # 取り込みの直前に投稿・編集されたコメントを落とさないための重なり
MAX_COMMENT_CHARS=65000        # GitHub のコメントの上限は 65536 字

REPO_RE='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'

# 受け渡す値の形。書く側と読む側の両方が使う。形が違う値は null、run と認めない入力は空を返す
# shellcheck disable=SC2016
RUN_FILTER='
def code: if type == "string" and test("^[a-z][a-z0-9_]{0,60}$") then . else null end;
def whole: if type == "number" and . >= 0 and . == floor and . < 1e9 then . else null end;
def run:
  select(type == "object" and (.telemetry | type) == "object" and .outcome == "success")
  | select(.skill == "dev-flow" or (.skill == "pr-iterate" and .telemetry.iterate_caller != "dev-flow"))
  | {skill, outcome, issue: (.issue | whole),
     telemetry: (.telemetry | {
       merge_tier: (.merge_tier | if type == "string" and test("^[A-Z][A-Z_]{0,30}$") then . else null end),
       iterate_status: (.iterate_status | code),
       iterate_caller: (.iterate_caller | code),
       plugin_commit: (.plugin_commit | if type == "string" and test("^[0-9a-f]{7,40}$") then . else null end),
       duration_seconds: (.duration_seconds | whole),
       hold_reason_codes: (.hold_reason_codes | if type == "array" then .[:30] | map(code | values) else null end),
       hold_ac_human_judged: (.hold_ac_human_judged | if type == "boolean" then . else null end),
       security_review_status: (.security_review_status | code),
       security_review_stop_reason: (.security_review_stop_reason | code),
       fix_terminal_reason: (.fix_terminal_reason | code)}
       | with_entries(select(.value != null)))};
def heading($pr): if .skill == "dev-flow" then "## dev-flow 終端サマリー — PR #\($pr)" else "## PR #\($pr) — pr-iterate 終了レポート" end;
def trusted: .author_association | IN("OWNER", "MEMBER", "COLLABORATOR");
def marker_json: (.body // "") | capture("(^|\\n)<!-- dev-flow-telemetry (?<j>\\{[^\\n]*\\}) -->\\s*$").j;
def has_heading($h): (.body // "") | split("\n") | map(rtrimstr("\r")) | index($h) != null;
'

die() {
    jq -n --arg e "$1" '{error: $e}' >&2
    exit 2
}

marked() {
    jq -nc --argjson m "$1" --arg r "$2" '{marked: $m, reason: (if $r == "" then null else $r end)}'
    exit 0
}

mark() {
    local epoch="" handoff run repo pr since comments target
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --epoch) epoch="${2:?}"; shift 2 ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ "$epoch" =~ ^[0-9]+$ ]] || die "--epoch must be seconds: $epoch"

    handoff="$(cat)"
    run="$(jq -c "$RUN_FILTER run" <<<"$handoff")" || die "invalid handoff"
    [[ -n "$run" ]] || marked false "not_a_target_run"
    repo="$(jq -r '.repo // ""' <<<"$handoff")"
    pr="$(jq -r '.pr_number // ""' <<<"$handoff")"
    [[ "$repo" =~ $REPO_RE && "$pr" =~ ^[1-9][0-9]*$ ]] || marked false "no_pr"

    since="$(jq -rn --argjson e "$((epoch - MARK_BEFORE))" '$e | todateiso8601')"
    comments="$(gh api "repos/$repo/issues/$pr/comments?since=$since&per_page=100")" || marked false "comments_unreadable"
    target="$(jq -c --argjson run "$run" --argjson pr "$pr" \
        --argjson from "$((epoch - MARK_BEFORE))" --argjson to "$((epoch + MARK_AFTER))" "$RUN_FILTER"'
        ($run | heading($pr)) as $h
        | [ .[] | select(trusted) | select(has_heading($h))
            | select((.created_at | fromdateiso8601) as $t | $t >= $from and $t <= $to) ]
        | sort_by(.created_at, .id) | last // empty
        | {id, marked: ([marker_json] | length > 0),
           body: ((.body | sub("\\s+$"; "")) + "\n\n<!-- dev-flow-telemetry \($run | tojson) -->")}' <<<"$comments")"
    [[ -n "$target" ]] || marked false "no_summary_comment"
    [[ "$(jq '.marked' <<<"$target")" == "false" ]] || marked false "already_marked"
    [[ "$(jq '.body | length' <<<"$target")" -le "$MAX_COMMENT_CHARS" ]] || marked false "comment_too_long"
    jq '{body}' <<<"$target" \
        | gh api -X PATCH "repos/$repo/issues/comments/$(jq -r '.id' <<<"$target")" --input - >/dev/null \
        || marked false "patch_failed"
    marked true ""
}

# 対象の repo を 1 行ずつ出す
list_repos() {
    local journal="$1" checkout="$2" state="$3" origin f
    {
        jq -r 'keys[]' <<<"$state"
        if [[ -n "$checkout" ]]; then
            origin="$(git -C "$checkout" remote get-url origin 2>/dev/null || true)"
            if [[ "$origin" =~ ^(https://|ssh://git@|git@)github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]]; then
                printf '%s\n' "${BASH_REMATCH[2]%.git}"
            fi
        fi
        for f in "$journal"/*-dev-flow-[0-9]*.json "$journal"/*-pr-iterate-[0-9]*.json; do
            [[ -f "$f" ]] || continue
            printf '%s\0' "$f"
        done | xargs -0 -n 200 cat -- 2>/dev/null | jq -Rrs '[scan("\"repo\"\\s*:\\s*\"([^\"\\\\]+)\"")[0]] | unique[]'
    } | grep -E "$REPO_RE" | sort -u || true
}

collect() {
    local out_dir="" now="" journal="${CLAUDE_JOURNAL_DIR:-$HOME/.claude/journal}" checkout=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --out-dir) out_dir="${2:?}"; shift 2 ;;
            --now) now="${2:?}"; shift 2 ;;
            --journal-dir) journal="${2:?}"; shift 2 ;;
            --repo) checkout="${2:?}"; shift 2 ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ -n "$out_dir" ]] || die "--out-dir is required"
    [[ "$now" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "--now must be YYYY-MM-DDTHH:MM:SSZ: $now"

    local log="$out_dir/remote-runs.jsonl" state_file="$out_dir/remote-runs-state.json"
    local state repos repo since page batch rows new appended=0 read=0 failed=0
    mkdir -p "$out_dir"
    touch "$log"
    state="$(jq -c 'if type == "object" then . else {} end' "$state_file" 2>/dev/null)" || state='{}'
    [[ -n "$state" ]] || state='{}'
    repos="$(list_repos "$journal" "$checkout" "$state")"

    while IFS= read -r repo; do
        [[ -n "$repo" ]] || continue
        since="$(jq -r --arg r "$repo" --arg now "$now" --argjson first "$FIRST_LOOKBACK_SECONDS" --argjson overlap "$OVERLAP_SECONDS" '
            (try (.[$r] | fromdateiso8601 - $overlap) catch ($now | fromdateiso8601 - $first)) | todateiso8601' <<<"$state")"
        rows=""
        page=1
        while :; do
            if ! batch="$(gh api "repos/$repo/issues/comments?since=$since&sort=updated&direction=asc&per_page=100&page=$page" </dev/null 2>/dev/null)" \
                || ! new="$(jq -c --arg repo "$repo" --arg now "$now" "$RUN_FILTER"'
                    .[] | select(trusted) | . as $c
                    | (.issue_url | capture("/issues/(?<n>[1-9][0-9]*)$").n | tonumber) as $pr
                    | (marker_json | fromjson? | run) as $run
                    | select(($run | heading($pr)) as $h | $c | has_heading($h))
                    | select($c.created_at <= $now)
                    | {comment_id: $c.id, skill: $run.skill, outcome: $run.outcome, timestamp: $c.created_at, seen_at: $now,
                       source: "skill", telemetry: $run.telemetry,
                       context: {repo: $repo, pr_number: $pr, issue: $run.issue},
                       file: "https://github.com/\($repo)/pull/\($pr)#issuecomment-\($c.id)"}' <<<"$batch" 2>/dev/null)"; then
                failed=$((failed + 1))
                continue 2
            fi
            [[ -z "$new" ]] || rows+="$new"$'\n'
            [[ "$(jq 'length' <<<"$batch")" -eq 100 ]] || break
            page=$((page + 1))
        done
        rows="$(printf '%s' "$rows" | jq -c --slurpfile have "$log" '
            select(.comment_id as $id | any($have[]; .comment_id == $id) | not)')"
        if [[ -n "$rows" ]]; then
            printf '%s\n' "$rows" >> "$log"
            appended=$((appended + $(wc -l <<<"$rows")))
        fi
        read=$((read + 1))
        state="$(jq -c --arg r "$repo" --arg now "$now" '.[$r] = $now' <<<"$state")"
    done <<<"$repos"

    printf '%s\n' "$state" > "$state_file.tmp"
    mv "$state_file.tmp" "$state_file"
    jq -nc --argjson a "$appended" --argjson r "$read" --argjson f "$failed" '{appended: $a, repos: $r, failed_repos: $f}'
}

cmd="${1:-}"
[[ $# -eq 0 ]] || shift
case "$cmd" in
    mark) mark "$@" ;;
    collect) collect "$@" ;;
    -h|--help) sed -n '/^# Usage:/,/^# 出力:/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
    *) die "usage: remote-runs.sh mark|collect" ;;
esac
