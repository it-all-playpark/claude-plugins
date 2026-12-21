#!/usr/bin/env bash
# gh-rest.sh - PR / issue を GitHub の REST（`gh api` の GET）だけで読み、`gh pr view --json` / `gh issue view --json` と
# 同じ形の JSON object を stdout に出す。
#
# gh の porcelain（pr view / issue view 等）は GraphQL を使い、GraphQL が 403 になる環境（Claude Code の cloud session）では
# 動かない。dev-flow のスクリプトは GitHub の読み取りをこのスクリプトに集め、消費側（ci-rollup.jq・pr-closes.jq・
# classifyMergeableState 等）は porcelain と同じ形を読む。
#
# Usage:
#   gh-rest.sh pr-view <N> [--repo <owner/name>] --json <field,...>
#   gh-rest.sh issue-view <N> [--repo <owner/name>] --json <field,...>
#   --repo を省くと gh api の placeholder `repos/{owner}/{repo}`（cwd の repo）を使う。
#
# pr-view の field: url, title, body, state, mergedAt, headRefName, baseRefName, headRefOid, baseRefOid, mergeable,
#   mergeStateStatus, statusCheckRollup, comments, commits, files, additions, deletions
# issue-view の field: url, title, body, bodyText, bodyHTML, state, labels, comments, assignees, milestone, author, updatedAt
#
# 写像:
#   bodyText / bodyHTML issue の本文を GitHub が描画した文と HTML（media type full+json の body_text / body_html。指定したときだけ読む）
#   state            REST state + merged_at → OPEN / CLOSED / MERGED（issue は OPEN / CLOSED）
#   mergeable        true / false / null → MERGEABLE / CONFLICTING / UNKNOWN
#   mergeStateStatus mergeable_state を大文字に（dirty → DIRTY。null は UNKNOWN）
#   baseRefOid       base branch の現在の tip（git/ref/heads/<base>）。pulls の base.sha は PR 側の更新時点の値で、
#                    base が進んでも変わらない
#   statusCheckRollup commits/<sha>/check-runs（CheckRun）と commits/<sha>/status（StatusContext）を並べる。
#                    CheckRun の workflowName は actions/runs?head_sha=<sha> の check_suite_id → name で引く
#                    （Actions 以外の check は ""）。status / conclusion / state は大文字、conclusion の null は ""
#
# snapshot: 最初の pulls の GET で head sha を決め、check-runs・status・actions/runs は同じ sha で読む（途中で push されても
# 別の commit の check を混ぜない）。配列を返す GET は 100 件ごとの page を最後まで読む。
# 失敗: どれか 1 つの GET が失敗した・応答が期待した形でないときは、stdout を空のまま exit 1（理由は stderr）。
# 読めた分だけの object は出さない（欠けた check を「check 無し」と読ませない）。引数の不正は exit 2。
# 書き込み（POST / PATCH / DELETE）は行わない。

set -euo pipefail

# shellcheck source=gh-stdout.sh
source "$(dirname "${BASH_SOURCE[0]}")/gh-stdout.sh"

usage() {
    printf '%s\n' "$1" >&2
    exit 2
}

fail() {
    printf 'gh-rest: %s\n' "$1" >&2
    exit 1
}

command -v jq >/dev/null 2>&1 || { echo "gh-rest: jq is required" >&2; exit 127; }

PR_FIELDS=" url title body state mergedAt headRefName baseRefName headRefOid baseRefOid mergeable mergeStateStatus statusCheckRollup comments commits files additions deletions "
ISSUE_FIELDS=" url title body bodyText bodyHTML state labels comments assignees milestone author updatedAt "
# 1 つの配列を読む page 数の上限（100 件 × 50）。超えたら切らずに失敗にする
MAX_PAGES=50

MODE="${1:-}"
[[ "$MODE" == "pr-view" || "$MODE" == "issue-view" ]] || usage "usage: gh-rest.sh pr-view|issue-view <N> [--repo <owner/name>] --json <field,...>"
shift
NUMBER=""
REPO=""
FIELDS=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo) [[ $# -ge 2 ]] || usage "--repo requires a value"; REPO="$2"; shift 2 ;;
        --json) [[ $# -ge 2 ]] || usage "--json requires a value"; FIELDS="$2"; shift 2 ;;
        -*) usage "unknown option: $1" ;;
        *) [[ -z "$NUMBER" ]] || usage "unexpected argument: $1"; NUMBER="$1"; shift ;;
    esac
done
[[ "$NUMBER" =~ ^[1-9][0-9]*$ ]] || usage "number must be a positive integer"
[[ -n "$FIELDS" ]] || usage "--json <field,...> is required"
if [[ -n "$REPO" ]]; then
    [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || usage "--repo must be owner/name"
    API_REPO="repos/${REPO}"
else
    # gh api は {owner}/{repo} を cwd の repo に展開する
    API_REPO='repos/{owner}/{repo}'
fi

KNOWN="$PR_FIELDS"
[[ "$MODE" == "issue-view" ]] && KNOWN="$ISSUE_FIELDS"
IFS=',' read -r -a FIELD_LIST <<<"$FIELDS"
for f in "${FIELD_LIST[@]}"; do
    [[ "$KNOWN" == *" $f "* ]] || usage "unknown field for ${MODE}: $f"
done
want() { [[ ",${FIELDS}," == *",$1,"* ]]; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/gh-rest.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
# 読まなかった入力は null（jq の --slurpfile が同じ形で読めるようにする）
for name in main base_ref check_runs statuses workflow_runs comments commits files; do
    printf 'null\n' >"$TMP/$name.json"
done

# get <path> <出力ファイル> [<Accept の media type>]: GET を 1 回。失敗は gh の stderr を理由に exit 1
get() {
    local out
    if ! out="$(gh_stdout api "$1" ${3:+-H "Accept: $3"})"; then
        fail "gh api $1 failed: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
    fi
    printf '%s\n' "$out" >"$2"
}

# get_pages <path（query 可）> <各 page から配列を取り出す jq 式> <出力ファイル>
#   100 件ごとの page を、100 件に満たない page が来るまで読み、要素をつないだ配列を書く
get_pages() {
    local path="$1" extract="$2" dest="$3" sep='?' page=1 n
    [[ "$path" == *\?* ]] && sep='&'
    : >"$TMP/pages.jsonl"
    while :; do
        (( page <= MAX_PAGES )) || fail "gh api ${path} has more than $(( MAX_PAGES * 100 )) items"
        get "${path}${sep}per_page=100&page=${page}" "$TMP/page.json"
        jq -c "${extract} | if type == \"array\" and all(.[]; type == \"object\") then . else error(\"shape\") end" \
            "$TMP/page.json" >"$TMP/page-items.json" 2>/dev/null \
            || fail "gh api ${path} returned an unexpected shape"
        cat "$TMP/page-items.json" >>"$TMP/pages.jsonl"
        n="$(jq 'length' "$TMP/page-items.json")"
        (( n >= 100 )) || break
        page=$(( page + 1 ))
    done
    jq -c -s 'add // []' "$TMP/pages.jsonl" >"$dest"
}

if [[ "$MODE" == "issue-view" ]]; then
    accept=""
    if want bodyText || want bodyHTML; then accept="application/vnd.github.full+json"; fi
    get "${API_REPO}/issues/${NUMBER}" "$TMP/main.json" "$accept"
    jq -e 'type == "object" and (.number | type) == "number"' "$TMP/main.json" >/dev/null 2>&1 \
        || fail "gh api ${API_REPO}/issues/${NUMBER} returned an unexpected shape"
    if want comments; then
        get_pages "${API_REPO}/issues/${NUMBER}/comments" '.' "$TMP/comments.json"
    fi
    jq -c --arg fields "$FIELDS" --slurpfile comments "$TMP/comments.json" '
        def user: if type == "object" then {login: (.login // "")} else null end;
        {url: .html_url, title, body: (.body // ""), bodyText: .body_text, bodyHTML: .body_html,
         state: ((.state // "") | ascii_upcase),
         labels: [(.labels // [])[] | if type == "string" then {name: .} else {name, description: (.description // ""), color: (.color // "")} end],
         assignees: [(.assignees // [])[] | user],
         milestone: (if .milestone == null then null else {number: .milestone.number, title: .milestone.title} end),
         author: (.user | user),
         updatedAt: .updated_at,
         comments: [($comments[0] // [])[]
                    | {author: (.user | user), authorAssociation: (.author_association // ""), body: (.body // ""),
                       createdAt: .created_at, url: .html_url}]}
        | . as $all
        | reduce ($fields | split(",")[]) as $f ({}; . + {($f): $all[$f]})' "$TMP/main.json"
    exit 0
fi

# --- pr-view -----------------------------------------------------------------------
get "${API_REPO}/pulls/${NUMBER}" "$TMP/main.json"
jq -e 'type == "object" and (.head | type) == "object" and (.base | type) == "object"' "$TMP/main.json" >/dev/null 2>&1 \
    || fail "gh api ${API_REPO}/pulls/${NUMBER} returned an unexpected shape"

if want baseRefOid; then
    # branch 名は path の要素ごとに URL エンコードする（`/` は区切りのまま）
    base_path="$(jq -r '.base.ref | strings | split("/") | map(@uri) | join("/")' "$TMP/main.json")"
    [[ -n "$base_path" ]] || fail "gh api ${API_REPO}/pulls/${NUMBER} has no base.ref"
    get "${API_REPO}/git/ref/heads/${base_path}" "$TMP/base_ref.json"
    jq -e '(.object.sha | type) == "string"' "$TMP/base_ref.json" >/dev/null 2>&1 \
        || fail "gh api ${API_REPO}/git/ref/heads/${base_path} returned an unexpected shape"
fi

if want statusCheckRollup; then
    # check の読み取りは、最初の pulls の GET で決めた head sha に固定する
    sha="$(jq -r '.head.sha | strings' "$TMP/main.json")"
    [[ "$sha" =~ ^[0-9a-fA-F]{40,64}$ ]] || fail "gh api ${API_REPO}/pulls/${NUMBER} has no head.sha"
    get_pages "${API_REPO}/commits/${sha}/check-runs" '.check_runs' "$TMP/check_runs.json"
    get_pages "${API_REPO}/commits/${sha}/status" '.statuses' "$TMP/statuses.json"
    get_pages "${API_REPO}/actions/runs?head_sha=${sha}" '.workflow_runs' "$TMP/workflow_runs.json"
fi
if want comments; then
    get_pages "${API_REPO}/issues/${NUMBER}/comments" '.' "$TMP/comments.json"
fi
if want commits; then
    get_pages "${API_REPO}/pulls/${NUMBER}/commits" '.' "$TMP/commits.json"
fi
if want files; then
    get_pages "${API_REPO}/pulls/${NUMBER}/files" '.' "$TMP/files.json"
fi

jq -c --arg fields "$FIELDS" \
    --slurpfile base_ref "$TMP/base_ref.json" \
    --slurpfile check_runs "$TMP/check_runs.json" \
    --slurpfile statuses "$TMP/statuses.json" \
    --slurpfile workflow_runs "$TMP/workflow_runs.json" \
    --slurpfile comments "$TMP/comments.json" \
    --slurpfile commits "$TMP/commits.json" \
    --slurpfile files "$TMP/files.json" '
    def upper: if type == "string" then ascii_upcase else "" end;
    ([($workflow_runs[0] // [])[] | select(.check_suite_id != null)
      | {key: (.check_suite_id | tostring), value: (.name // "")}] | from_entries) as $workflow_of
    | {url: .html_url, title, body: (.body // ""),
       state: (if .merged_at != null then "MERGED" else (.state | upper) end),
       mergedAt: .merged_at,
       headRefName: .head.ref, baseRefName: .base.ref,
       headRefOid: .head.sha,
       baseRefOid: ($base_ref[0] | if . == null then null else .object.sha end),
       mergeable: (if .mergeable == true then "MERGEABLE" elif .mergeable == false then "CONFLICTING" else "UNKNOWN" end),
       mergeStateStatus: (if (.mergeable_state | type) == "string" then (.mergeable_state | ascii_upcase) else "UNKNOWN" end),
       additions, deletions,
       statusCheckRollup: (
         [($check_runs[0] // [])[]
          | {__typename: "CheckRun", name, status: (.status | upper), conclusion: (.conclusion | upper),
             startedAt: (.started_at // ""), completedAt: (.completed_at // ""), detailsUrl: (.details_url // ""),
             workflowName: ($workflow_of[(.check_suite.id // "") | tostring] // "")}]
         + [($statuses[0] // [])[]
            | {__typename: "StatusContext", context, state: (.state | upper), targetUrl: (.target_url // ""),
               startedAt: (.created_at // "")}]),
       comments: [($comments[0] // [])[]
                  | {author: {login: (.user.login // "")}, authorAssociation: (.author_association // ""), body: (.body // ""),
                     createdAt: .created_at, url: .html_url}],
       commits: [($commits[0] // [])[]
                 | {oid: .sha, messageHeadline: ((.commit.message // "") | split("\n")[0]),
                    authoredDate: .commit.author.date, committedDate: .commit.committer.date}],
       files: [($files[0] // [])[] | {path: .filename, additions, deletions}]}
    | . as $all
    | reduce ($fields | split(",")[]) as $f ({}; . + {($f): $all[$f]})' "$TMP/main.json"
