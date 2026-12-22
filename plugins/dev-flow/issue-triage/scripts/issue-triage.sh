#!/usr/bin/env bash
# issue-triage: 1 つの GitHub repo の open issue と、それを参照する open / merge 済み PR を gh api で集め、
# 突き合わせの材料（triage.json）と要点（stdout）を作る。判定（有効・解消済み・誤検知 等）は呼び出し側（Claude）が行う。
#
# gh は REST の `gh api` だけを使う（GraphQL や gh issue / gh pr が使えないクラウドの環境でも動かすため）。
#
# Usage:
#   issue-triage.sh collect --out DIR [--repo OWNER/REPO] [--label NAME] [--limit N] [--merged-pages N]
#       gh api で集めて DIR/triage.json を書き、要点を stdout に出す。--repo を省くと origin の repo を使う
#   issue-triage.sh collect --out DIR --from RAW --now YYYY-MM-DDTHH:MM:SSZ [--label NAME] [--limit N]
#       gh を呼ばず、RAW の issues.json open_pulls.json closed_pulls.json labels.json を読む（テスト用）
#
# Exit: 0 成功 / 2 引数・入力の誤り / 3 gh の失敗
set -euo pipefail

SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAW_NAMES=(issues open_pulls closed_pulls labels)
RAW_TMP=""

die() {
  local code="$1"
  shift
  printf 'issue-triage: %s\n' "$*" >&2
  exit "$code"
}

cleanup() {
  [[ -z "$RAW_TMP" ]] || rm -rf "$RAW_TMP"
}
trap cleanup EXIT

need_value() {
  [[ $# -ge 2 && -n "$2" ]] || die 2 "$1 に値を渡してください"
}

# `gh api` の一覧を per_page=100 で $3 ページまで読み、1 つの配列にして $2 に書く。
# --paginate は途中で黙って止まることがあるので使わない。応答はファイルで jq に渡す — PR の一覧は 1 ページで数 MB になり、
# 引数に載せると OS の上限を超える。読めないページは捨てずに止める（欠けた一覧を「参照なし」と読ませない）
fetch_pages() {
  local path="$1" out="$2" max_pages="$3" page sep n
  sep='?'
  [[ "$path" == *\?* ]] && sep='&'
  printf '[]' >"$out"
  for ((page = 1; page <= max_pages; page++)); do
    gh api "${path}${sep}per_page=100&page=${page}" >"$out.page" || die 3 "gh api に失敗しました: $path (page $page)"
    n="$(jq -e 'if type == "array" then length else error("not an array") end' "$out.page")" \
      || die 3 "gh api の応答が配列ではありません: $path (page $page)"
    jq -s '.[0] + .[1]' "$out" "$out.page" >"$out.tmp" || die 3 "gh api の応答を結合できません: $path (page $page)"
    mv "$out.tmp" "$out"
    ((n == 100)) || break
  done
}

origin_repo() {
  local url
  url="$(git remote get-url origin 2>/dev/null)" || return 1
  url="${url%.git}"
  url="${url#*github.com[:/]}"
  [[ "$url" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  printf '%s\n' "$url"
}

collect() {
  local out="" repo="" label="" limit=100 merged_pages=3 from="" now_iso="" now_epoch raw name issue_pages
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --out | --repo | --label | --limit | --merged-pages | --from | --now) need_value "$@" ;;
      *) die 2 "collect の未知の引数: $1" ;;
    esac
    case "$1" in
      --out) out="$2" ;;
      --repo) repo="$2" ;;
      --label) label="$2" ;;
      --limit) limit="$2" ;;
      --merged-pages) merged_pages="$2" ;;
      --from) from="$2" ;;
      --now) now_iso="$2" ;;
    esac
    shift 2
  done

  [[ -n "$out" ]] || die 2 "--out に作業ディレクトリを渡してください"
  if ! [[ "$limit" =~ ^[1-9][0-9]*$ ]] || ((limit > 500)); then die 2 "--limit は 1〜500 の整数にしてください: $limit"; fi
  if ! [[ "$merged_pages" =~ ^[1-9][0-9]*$ ]] || ((merged_pages > 10)); then die 2 "--merged-pages は 1〜10 の整数にしてください: $merged_pages"; fi
  [[ -z "$repo" || "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 2 "--repo は OWNER/REPO の形にしてください: $repo"

  if [[ -n "$from" ]]; then
    [[ -z "$repo" ]] || die 2 "--from と --repo は一緒に使えません"
    [[ -n "$now_iso" ]] || die 2 "--from には --now を添えてください"
    [[ -d "$from" ]] || die 2 "--from にはディレクトリを渡してください: $from"
    now_epoch="$(jq -nr --arg t "$now_iso" '$t | fromdateiso8601' 2>/dev/null)" \
      || die 2 "--now は YYYY-MM-DDTHH:MM:SSZ の形にしてください: $now_iso"
    raw="$from"
    repo="$(jq -r '.repo // "fixture/fixture"' "$from/meta.json" 2>/dev/null || echo fixture/fixture)"
  else
    [[ -z "$now_iso" ]] || die 2 "--now は --from と一緒にだけ使えます"
    if [[ -z "$repo" ]]; then
      repo="$(origin_repo)" || die 2 "origin から repo を特定できません。--repo OWNER/REPO を渡してください"
    fi
    now_epoch="$(date -u +%s)"
    RAW_TMP="$(mktemp -d "${TMPDIR:-/tmp}/issue-triage-raw-XXXXXX")"
    raw="$RAW_TMP"
    # issues の一覧には PR も混ざるので、PR を除いて limit 件に届くよう 1 ページ多めに読む
    issue_pages=$(((limit + 99) / 100 + 1))
    if [[ -n "$label" ]]; then
      fetch_pages "repos/$repo/issues?state=open&labels=$(jq -rn --arg l "$label" '$l | @uri')" "$raw/issues.json" "$issue_pages"
    else
      fetch_pages "repos/$repo/issues?state=open" "$raw/issues.json" "$issue_pages"
    fi
    fetch_pages "repos/$repo/pulls?state=open" "$raw/open_pulls.json" 3
    fetch_pages "repos/$repo/pulls?state=closed&sort=updated&direction=desc" "$raw/closed_pulls.json" "$merged_pages"
    fetch_pages "repos/$repo/labels" "$raw/labels.json" 3
  fi

  for name in "${RAW_NAMES[@]}"; do
    [[ -f "$raw/$name.json" ]] || die 2 "$raw/$name.json がありません"
  done

  mkdir -p "$out"
  printf '*\n' >"$out/.gitignore"
  jq -n \
    --arg repo "$repo" --arg label "$label" \
    --argjson now "$now_epoch" --argjson limit "$limit" \
    --slurpfile issues "$raw/issues.json" \
    --slurpfile open_pulls "$raw/open_pulls.json" \
    --slurpfile closed_pulls "$raw/closed_pulls.json" \
    --slurpfile labels "$raw/labels.json" \
    -f "$SCRIPTS/triage.jq" >"$out/triage.json.tmp" || die 2 "集計に失敗しました（入力の JSON を確かめてください）"
  mv "$out/triage.json.tmp" "$out/triage.json"
  jq -r -f "$SCRIPTS/digest.jq" "$out/triage.json"
}

[[ $# -ge 1 ]] || die 2 "サブコマンド（collect）を渡してください"
cmd="$1"
shift
case "$cmd" in
  collect) collect "$@" ;;
  *) die 2 "未知のサブコマンド: $cmd" ;;
esac
