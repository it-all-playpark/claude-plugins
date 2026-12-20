#!/usr/bin/env bash
# repo-dashboard: 1 つの GitHub repo の issue・PR・milestone を gh api（REST の GET）で集め、ダッシュボードのページ（index.html）と
# データ（data.json）を作る。AS-IS / TO-BE の要約（notes.json）は呼び出し側（Claude）が書く。
#
# Usage:
#   repo-dashboard.sh collect --out DIR [--repo OWNER/REPO] [--weeks N] [--limit N]
#       gh で集めて DIR/data.json を書き、要約を書くための要点を stdout に出す。
#       --repo を省くとカレントディレクトリの repo を使う。DIR には中身を git に無視させる .gitignore を置き、
#       前回の DIR/notes.json と DIR/site/ は消す
#   repo-dashboard.sh collect --out DIR --from RAW --now YYYY-MM-DDTHH:MM:SSZ [--weeks N] [--limit N]
#       gh を呼ばず、RAW の repo.json open_issues.json closed_issues.json open_prs.json merged_prs.json
#       milestones.json を読む（テスト用）
#   repo-dashboard.sh bundle DIR
#       DIR/notes.json を検証し、DIR/data.json と合わせて公開用の DIR/site/index.html と DIR/site/data.json を書く。
#       公開に使う {title, page, data}（page と data は絶対パス）を stdout に出す
#
# Exit: 0 成功 / 2 引数・入力の誤り / 3 gh の失敗
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$SKILL_DIR/scripts"
TEMPLATE="$SKILL_DIR/assets/dashboard.html"
RAW_NAMES=(repo open_issues closed_issues open_prs merged_prs milestones)
RAW_TMP=""

die() {
  local code="$1"
  shift
  printf 'repo-dashboard: %s\n' "$*" >&2
  exit "$code"
}

cleanup() {
  [[ -z "$RAW_TMP" ]] || rm -rf "$RAW_TMP"
}
trap cleanup EXIT

need_value() {
  [[ $# -ge 2 && -n "$2" ]] || die 2 "$1 に値を渡してください"
}

# gh api の GET を per_page=100 のページ順に最後まで取り、$3 の jq（1 ページの応答 → 要素の列）が出す要素を 1 行 1 件で
# $2 に書く。$4 = 失敗時に示す名前。$5（省略可）= ページの応答を入力に取り、次のページへ進むかを返す jq。
# 取り終わりは、応答が 100 件に満たないページか、$5 が false を返したページ
get_pages() {
  local path="$1" out="$2" items="$3" label="$4" more="${5:-true}" page=1 sep='?' body
  [[ "$path" != *\?* ]] || sep='&'
  : >"$out"
  while :; do
    body="$(gh api "${path}${sep}per_page=100&page=${page}")" || die 3 "$label の取得に失敗しました"
    jq -c "$items" <<<"$body" >>"$out" || die 3 "$label の応答を読めません"
    [[ "$(jq -r "((if type == \"array\" then . else .check_runs end | length) == 100) and ($more)" <<<"$body")" == true ]] || break
    page=$((page + 1))
  done
}

# open PR 1 件の mergeable・reviewDecision・statusCheckRollup を REST から作り、1 行の JSON で stdout に出す。
# $1 = OWNER/REPO, $2 = PR 番号, $3 = 作業ディレクトリ。check は最初に読んだ head の sha に固定して読む。
# reviewDecision は branch protection を読まない近似: reviewer ごとの最後の判定に変更要求があれば CHANGES_REQUESTED、
# 承認があれば APPROVED、どちらも無く review の依頼が残っていれば REVIEW_REQUIRED、それ以外は空
pr_detail() {
  local repo="$1" number="$2" tmp="$3" pull sha status
  pull="$(gh api "repos/$repo/pulls/$number")" || die 3 "PR #$number の取得に失敗しました"
  sha="$(jq -r '.head.sha // empty' <<<"$pull")"
  [[ "$sha" =~ ^[0-9a-f]{40,64}$ ]] || die 3 "PR #$number の head の sha を読めません"
  get_pages "repos/$repo/commits/$sha/check-runs" "$tmp/runs.jsonl" '.check_runs[]' "PR #$number の check"
  status="$(gh api "repos/$repo/commits/$sha/status?per_page=100")" || die 3 "PR #$number の commit status の取得に失敗しました"
  get_pages "repos/$repo/pulls/$number/reviews" "$tmp/reviews.jsonl" '.[]' "PR #$number の review"
  jq -c --slurpfile runs "$tmp/runs.jsonl" --slurpfile reviews "$tmp/reviews.jsonl" --argjson status "$status" '
    ([$reviews[] | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED")]
     | group_by(.user.login) | map(max_by(.submitted_at) | .state)) as $verdicts
    | {
        number,
        mergeable: (if .mergeable == true then "MERGEABLE" elif .mergeable == false then "CONFLICTING" else "UNKNOWN" end),
        reviewDecision: (
          if $verdicts | index("CHANGES_REQUESTED") then "CHANGES_REQUESTED"
          elif $verdicts | index("APPROVED") then "APPROVED"
          elif ((.requested_reviewers // []) + (.requested_teams // []) | length) > 0 then "REVIEW_REQUIRED"
          else "" end),
        statusCheckRollup: (
          [$runs[] | {__typename: "CheckRun", name, status: (.status | ascii_upcase), conclusion: ((.conclusion // "") | ascii_upcase)}]
          + [$status.statuses[] | {__typename: "StatusContext", context, state: (.state | ascii_upcase)}])
      }' <<<"$pull" || die 3 "PR #$number の応答を読めません"
}

# GitHub の REST（gh api の GET）で生の JSON を $1 に集める（GraphQL を使う gh repo / gh issue / gh pr は、GraphQL が
# 403 になる環境で動かない）。$2 = OWNER/REPO, $3 = 期間の始まりの日付（YYYY-MM-DD）, $4 = 上限件数。
# 書く形は build.jq が読む形（--from のファイルと同じ）
fetch_raw() {
  local raw="$1" repo="$2" since_day="$3" limit="$4" since tmp info open_issue_count open_pr_count number
  since="${since_day}T00:00:00Z"
  tmp="$raw/tmp"
  mkdir -p "$tmp"
  local user='{login: .user.login, is_bot: (.user.type == "Bot")}'

  info="$(gh api "repos/$repo")" || die 3 "repo の取得に失敗しました: $repo"
  open_issue_count="$(gh api -X GET search/issues -f "q=repo:$repo is:issue is:open" -F per_page=1 --jq .total_count)" \
    || die 3 "open issue の件数の取得に失敗しました"
  open_pr_count="$(gh api -X GET search/issues -f "q=repo:$repo is:pr is:open" -F per_page=1 --jq .total_count)" \
    || die 3 "open PR の件数の取得に失敗しました"
  jq --argjson issues "$open_issue_count" --argjson prs "$open_pr_count" \
    '{nameWithOwner: .full_name, description, url: .html_url, defaultBranchRef: {name: .default_branch},
      issues: {totalCount: $issues}, pullRequests: {totalCount: $prs}}' <<<"$info" >"$raw/repo.json" \
    || die 3 "repo の応答を読めません: $repo"

  # issues の一覧は PR も返すので外す
  get_pages "repos/$repo/issues?state=open" "$tmp/open_issues.jsonl" '.[] | select(.pull_request == null)' "open issue"
  jq -s --argjson limit "$limit" "[.[] | {number, title, url: .html_url, createdAt: .created_at, updatedAt: .updated_at,
      labels: [.labels[] | {name}], milestone: (if .milestone then {title: .milestone.title} else null end),
      assignees: [.assignees[] | {login}], author: $user}] | .[:\$limit]" "$tmp/open_issues.jsonl" >"$raw/open_issues.json"

  # 期間中に close した issue は期間中に更新されているので、更新日時で絞って取り、close 日時で選ぶ
  get_pages "repos/$repo/issues?state=closed&since=$since&sort=updated&direction=desc" "$tmp/closed_issues.jsonl" \
    ".[] | select(.pull_request == null and .closed_at != null and .closed_at >= \"$since\")" "close した issue"
  jq -s --argjson limit "$limit" '[.[] | {number, title, url: .html_url, createdAt: .created_at, closedAt: .closed_at,
      stateReason: ((.state_reason // "") | ascii_upcase), labels: [.labels[] | {name}]}] | .[:$limit]' \
    "$tmp/closed_issues.jsonl" >"$raw/closed_issues.json"

  get_pages "repos/$repo/pulls?state=open" "$tmp/open_prs.jsonl" '.[]' "open PR"
  jq -s --argjson limit "$limit" "[.[] | {number, title, url: .html_url, isDraft: .draft, createdAt: .created_at,
      author: $user, labels: [.labels[] | {name}]}] | .[:\$limit]" "$tmp/open_prs.jsonl" >"$tmp/open_prs.json"
  : >"$tmp/details.jsonl"
  while IFS= read -r number; do
    pr_detail "$repo" "$number" "$tmp" >>"$tmp/details.jsonl"
  done < <(jq -r '.[].number' "$tmp/open_prs.json")
  jq --slurpfile details "$tmp/details.jsonl" \
    '($details | map({key: (.number | tostring), value: del(.number)}) | from_entries) as $d
     | map(. + $d[.number | tostring])' "$tmp/open_prs.json" >"$raw/open_prs.json"

  # 更新日時の新しい順に取り、期間より前に更新された PR に届いたページで止める（merge は更新より後にならない）
  get_pages "repos/$repo/pulls?state=closed&sort=updated&direction=desc" "$tmp/merged_prs.jsonl" \
    ".[] | select(.merged_at != null and .merged_at >= \"$since\")" "merge した PR" \
    "(.[-1].updated_at // \"\") >= \"$since\""
  jq -s --argjson limit "$limit" "[.[] | {number, title, url: .html_url, createdAt: .created_at, mergedAt: .merged_at,
      author: $user, labels: [.labels[] | {name}]}] | .[:\$limit]" "$tmp/merged_prs.jsonl" >"$raw/merged_prs.json"

  gh api "repos/$repo/milestones?state=open&per_page=100" \
    >"$raw/milestones.json" || die 3 "milestone の取得に失敗しました"
}

collect() {
  local out="" repo="" weeks=12 limit=1000 from="" now_iso="" now_epoch raw name
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --out | --repo | --weeks | --limit | --from | --now) need_value "$@" ;;
      *) die 2 "collect の未知の引数: $1" ;;
    esac
    case "$1" in
      --out) out="$2" ;;
      --repo) repo="$2" ;;
      --weeks) weeks="$2" ;;
      --limit) limit="$2" ;;
      --from) from="$2" ;;
      --now) now_iso="$2" ;;
    esac
    shift 2
  done

  [[ -n "$out" ]] || die 2 "--out に作業ディレクトリを渡してください"
  [[ "$weeks" =~ ^[1-9][0-9]*$ ]] && ((weeks <= 52)) || die 2 "--weeks は 1〜52 の整数にしてください: $weeks"
  [[ "$limit" =~ ^[1-9][0-9]*$ ]] || die 2 "--limit は 1 以上の整数にしてください: $limit"
  [[ -z "$repo" || "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 2 "--repo は OWNER/REPO の形にしてください: $repo"

  if [[ -n "$from" ]]; then
    [[ -z "$repo" ]] || die 2 "--from と --repo は一緒に使えません"
    [[ -n "$now_iso" ]] || die 2 "--from には --now を添えてください"
    [[ -d "$from" ]] || die 2 "--from にはディレクトリを渡してください: $from"
    now_epoch="$(jq -nr --arg t "$now_iso" '$t | fromdateiso8601' 2>/dev/null)" \
      || die 2 "--now は YYYY-MM-DDTHH:MM:SSZ の形にしてください: $now_iso"
    raw="$from"
  else
    [[ -z "$now_iso" ]] || die 2 "--now は --from と一緒にだけ使えます"
    if [[ -z "$repo" ]]; then
      repo="$(gh api 'repos/{owner}/{repo}' --jq .full_name)" \
        || die 3 "カレントディレクトリの repo を特定できません。--repo OWNER/REPO を渡してください"
    fi
    now_epoch="$(date -u +%s)"
    RAW_TMP="$(mktemp -d "${TMPDIR:-/tmp}/repo-dashboard-raw-XXXXXX")"
    raw="$RAW_TMP"
    fetch_raw "$raw" "$repo" "$(jq -nr --argjson n "$now_epoch" --argjson w "$weeks" '($n - $w * 604800) | strftime("%Y-%m-%d")')" "$limit"
  fi

  for name in "${RAW_NAMES[@]}"; do
    [[ -f "$raw/$name.json" ]] || die 2 "$raw/$name.json がありません"
  done

  # 作業ディレクトリは Artifact が読める作業ツリーの中に置くので、中身ごと git に拾わせない。
  # 前回の要約とページは前回のデータから書いたものなので、新しいデータには持ち越さない
  mkdir -p "$out"
  printf '*\n' >"$out/.gitignore"
  rm -rf "$out/notes.json" "$out/site"
  jq -n \
    --argjson now "$now_epoch" --argjson weeks "$weeks" --argjson limit "$limit" \
    --slurpfile repo "$raw/repo.json" \
    --slurpfile open_issues "$raw/open_issues.json" \
    --slurpfile closed_issues "$raw/closed_issues.json" \
    --slurpfile open_prs "$raw/open_prs.json" \
    --slurpfile merged_prs "$raw/merged_prs.json" \
    --slurpfile milestones "$raw/milestones.json" \
    -f "$SCRIPTS/build.jq" >"$out/data.json.tmp" || die 2 "集計に失敗しました（入力の JSON を確かめてください）"
  mv "$out/data.json.tmp" "$out/data.json"
  jq -r -f "$SCRIPTS/digest.jq" "$out/data.json"
}

bundle() {
  [[ $# -eq 1 ]] || die 2 "bundle には作業ディレクトリを 1 つ渡してください"
  local dir="$1" errors name title abs
  [[ -f "$dir/data.json" ]] || die 2 "$dir/data.json がありません。先に collect を実行してください"
  [[ -f "$dir/notes.json" ]] || die 2 "$dir/notes.json がありません。AS-IS / TO-BE の要約を書いてください"
  errors="$(jq -r -f "$SCRIPTS/notes.jq" "$dir/notes.json" 2>&1)" || die 2 "notes.json を JSON として読めません: $errors"
  [[ -z "$errors" ]] || die 2 "notes.json の誤り:"$'\n'"$errors"
  name="$(jq -r '.repo.name_with_owner // empty' "$dir/data.json")"
  [[ -n "$name" ]] || die 2 "$dir/data.json に repo.name_with_owner がありません"
  title="$name ダッシュボード"

  mkdir -p "$dir/site"
  jq --slurpfile notes "$dir/notes.json" '. + {notes: $notes[0]}' "$dir/data.json" >"$dir/site/data.json"
  jq -nr --rawfile tpl "$TEMPLATE" --arg title "$title" \
    '$tpl | split("__REPO_DASHBOARD_TITLE__") | join($title | @html)' >"$dir/site/index.html"
  abs="$(cd "$dir" && pwd)"
  jq -n --arg title "$title" --arg page "$abs/site/index.html" --arg data "$abs/site/data.json" \
    '{title: $title, page: $page, data: $data}'
}

[[ $# -ge 1 ]] || die 2 "サブコマンド（collect / bundle）を渡してください"
cmd="$1"
shift
case "$cmd" in
  collect) collect "$@" ;;
  bundle) bundle "$@" ;;
  *) die 2 "未知のサブコマンド: $cmd" ;;
esac
