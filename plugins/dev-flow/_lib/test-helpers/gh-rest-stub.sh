#!/usr/bin/env bash
# gh-rest-stub.sh - テスト用の gh スタブ。`gh pr view --json` / `gh issue view --json` と同じ形の JSON（view）を 1 つ受け取り、
# _shared/scripts/gh-rest.sh が読む REST の GET（`gh api <path>`）にその view から作った応答を返す。
#
# gh-rest.sh を通して読むスクリプト（check-ci・merge-tier-facts・pr-iterate-prerun 等）のテストが、view の形で fixture を
# 書いたまま REST の経路を通すために使う。REST → view の写像そのものは gh-rest.bats が REST の fixture で確かめる
# （ここは逆向きの写像で、テストの入力を作るだけ）。
#
# 使い方: PATH 先頭の `gh` としてこのファイルを置く（または gh スタブから `bash gh-rest-stub.sh "$@"` で呼ぶ）。
#   GH_STUB_STDOUT  view の JSON を書いたファイル（必須）。JSON object でない中身はどの GET にもそのまま返す
#   GH_STUB_LOG     あれば呼び出しごとに argv を 1 行追記する
#   GH_STUB_STDERR  あれば中身を stderr に出す
#   GH_STUB_EXIT    終了コード（既定 0）
#   GH_STUB_FAIL_PATH  あれば、この正規表現に当たる path の GET だけを失敗（exit 1・stderr に HTTP 500）にする
# issue の bodyText / bodyHTML（GitHub の描画結果）は、無ければ body と同じ（すべて画面に見える本文）とみなす。
# view の値の逆写像: mergeable MERGEABLE / CONFLICTING / それ以外 → true / false / null、statusCheckRollup が配列でなければ
# check_runs にそのまま載せる（gh-rest.sh が形の不正として失敗する）。2 page 目以降は空を返す。

[[ -n "${GH_STUB_LOG:-}" ]] && printf '%s\n' "$*" >>"$GH_STUB_LOG"
[[ -n "${GH_STUB_STDERR:-}" && -f "$GH_STUB_STDERR" ]] && cat "$GH_STUB_STDERR" >&2
rc="${GH_STUB_EXIT:-0}"

if [[ -n "${GH_STUB_FAIL_PATH:-}" && "${1:-}" == "api" && "${2:-}" =~ $GH_STUB_FAIL_PATH ]]; then
    echo "gh: Server Error (HTTP 500): $2" >&2
    exit 1
fi
view="$(cat "$GH_STUB_STDOUT")"
if [[ "${1:-}" != "api" ]] || ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$view"; then
    printf '%s' "$view"
    exit "$rc"
fi

jq -c --arg path "$2" '
    def lower: if type == "string" and . != "" then ascii_downcase else null end;
    def comment: {user: {login: (.author.login // "")}, author_association: (.authorAssociation // null),
                  body, created_at: (.createdAt // null), html_url: (.url // null)};
    ($path | test("[?&]page=([2-9]|[1-9][0-9])")) as $later
    | (.statusCheckRollup // []) as $rollup
    | (if ($rollup | type) == "array" and all($rollup[]; type == "object")
       then [$rollup[] | select(has("context") | not) | .workflowName // ""] | unique else [] end) as $workflows
    | if $path | test("/git/ref/heads/") then {object: {sha: (.baseRefOid // null)}}
      elif $path | test("/check-runs") then
        if ($rollup | type) != "array" or any($rollup[]; type != "object") then {total_count: 0, check_runs: $rollup}
        elif $later then {total_count: 0, check_runs: []}
        else {check_runs: [$rollup[] | select(has("context") | not)
                           | {name, status: (.status | lower), conclusion: (.conclusion | lower),
                              started_at: (.startedAt // null), completed_at: (.completedAt // null),
                              details_url: (.detailsUrl // null),
                              check_suite: {id: ((.workflowName // "") as $w | if $w == "" then 0 else ($workflows | index($w)) + 1 end)}}]}
             | . + {total_count: (.check_runs | length)}
        end
      elif $path | test("/commits/[0-9a-fA-F]+/status") then
        {statuses: (if $later or ($rollup | type) != "array" then []
                    else [$rollup[] | objects | select(has("context"))
                          | {context, state: (.state | lower), target_url: (.targetUrl // null), created_at: (.startedAt // null)}] end)}
      elif $path | test("/actions/runs") then
        {workflow_runs: (if $later then [] else [$workflows | to_entries[] | select(.value != "") | {check_suite_id: (.key + 1), name: .value}] end)}
      elif $path | test("/issues/[0-9]+/comments") then (if $later then [] else [(.comments // [])[] | comment] end)
      elif $path | test("/pulls/[0-9]+/commits") then
        (if $later then [] else [(.commits // [])[] | {sha: (.oid // null), commit: {message: (.messageHeadline // ""),
                                 author: {date: (.authoredDate // null)}, committer: {date: (.committedDate // null)}}}] end)
      elif $path | test("/pulls/[0-9]+/files") then
        (if $later then [] else [(.files // [])[] | {filename: .path, additions, deletions}] end)
      elif $path | test("/pulls/[0-9]+$") then
        {number: ($path | capture("/pulls/(?<n>[0-9]+)$").n | tonumber),
         html_url: (.url // null), title: (.title // null), body: (if has("body") then .body else "" end),
         state: (if .state == "MERGED" then "closed" else ((.state // "OPEN") | lower) end),
         merged_at: (.mergedAt // null),
         head: {ref: (.headRefName // null), sha: (.headRefOid // null)},
         base: {ref: (.baseRefName // null), sha: (.baseRefOid // null)},
         mergeable: (if .mergeable == "MERGEABLE" then true elif .mergeable == "CONFLICTING" then false else null end),
         mergeable_state: (.mergeStateStatus | lower),
         additions: (.additions // 0), deletions: (.deletions // 0)}
      elif $path | test("/issues/[0-9]+$") then
        {number: ($path | capture("/issues/(?<n>[0-9]+)$").n | tonumber),
         html_url: (.url // null), title: (.title // null), body: (if has("body") then .body else "" end),
         body_text: (.bodyText // .body // ""), body_html: (.bodyHTML // .body // ""),
         state: ((.state // "OPEN") | lower), labels: (.labels // []), assignees: (.assignees // []),
         milestone: (.milestone // null), user: (.author // null), updated_at: (.updatedAt // null)}
      else error("gh-rest-stub: unexpected path " + $path) end' <<<"$view"
jq_rc=$?
(( jq_rc == 0 )) || exit "$jq_rc"
exit "$rc"
