#!/usr/bin/env bash
# repo-dashboard: 1 つの GitHub repo の issue・PR・milestone を gh で集め、ダッシュボードのページ（index.html）と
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

# gh で生の JSON を $1 に集める。$2 = OWNER/REPO, $3 = 期間の始まりの日付（YYYY-MM-DD）, $4 = 上限件数
fetch_raw() {
  local raw="$1" repo="$2" since_day="$3" limit="$4"
  gh repo view "$repo" --json nameWithOwner,description,url,defaultBranchRef,issues,pullRequests \
    >"$raw/repo.json" || die 3 "gh repo view に失敗しました: $repo"
  gh issue list --repo "$repo" --state open --limit "$limit" \
    --json number,title,url,createdAt,updatedAt,labels,milestone,assignees,author \
    >"$raw/open_issues.json" || die 3 "open issue の取得に失敗しました"
  gh issue list --repo "$repo" --state closed --search "closed:>=$since_day" --limit "$limit" \
    --json number,title,url,createdAt,closedAt,stateReason,labels \
    >"$raw/closed_issues.json" || die 3 "close した issue の取得に失敗しました"
  gh pr list --repo "$repo" --state open --limit "$limit" \
    --json number,title,url,isDraft,createdAt,author,reviewDecision,mergeable,statusCheckRollup,labels \
    >"$raw/open_prs.json" || die 3 "open PR の取得に失敗しました"
  gh pr list --repo "$repo" --state merged --search "merged:>=$since_day" --limit "$limit" \
    --json number,title,url,createdAt,mergedAt,author,labels \
    >"$raw/merged_prs.json" || die 3 "merge した PR の取得に失敗しました"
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
      repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)" \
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
