#!/usr/bin/env bats
# Tests for _shared/scripts/gh-rest.sh
#
# PATH 先頭の gh スタブは `gh api <path>` の path ごとに、テストが書いた REST の応答を返す（書いていない path は 404 で失敗）。
# argv は 1 行ずつ記録するので、どの GET を何回したかをそのまま確かめられる。

bats_require_minimum_version 1.5.0

SHA=0123456789abcdef0123456789abcdef01234567
BASE_TIP=fedcba9876543210fedcba9876543210fedcba98
R=repos/acme/skills

setup() {
    SCRIPT_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
    SCRIPT="$SCRIPT_DIR/gh-rest.sh"
    STUB_DIR="$BATS_TEST_TMPDIR/stub-bin"
    export GH_FIX="$BATS_TEST_TMPDIR/fix"
    export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
    mkdir -p "$STUB_DIR" "$GH_FIX"
    cat >"$STUB_DIR/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
[[ "$1" == api && ( $# -eq 2 || ( $# -eq 4 && "$3" == -H ) ) ]] || { echo "unexpected gh argv: $*" >&2; exit 9; }
f="$GH_FIX/$(printf '%s' "$2" | tr -c 'A-Za-z0-9._-' '_')"
[[ -f "$f" ]] || { echo "gh: Not Found (HTTP 404): $2" >&2; exit 1; }
cat "$f"
STUB
    chmod +x "$STUB_DIR/gh"
    export PATH="$STUB_DIR:$PATH"
}

# rest <path> <応答の JSON>: gh api <path> の応答を決める
rest() {
    printf '%s' "$2" >"$GH_FIX/$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_')"
}

# pull [jq の上書き式]: pulls/7 の応答
pull() {
    rest "$R/pulls/7" "$(jq -nc --arg sha "$SHA" '
        {number: 7, html_url: "https://github.com/acme/skills/pull/7", title: "T", body: "B\nCloses #3",
         state: "open", merged_at: null, mergeable: true, mergeable_state: "clean", additions: 5, deletions: 2,
         head: {ref: "feature/x", sha: $sha}, base: {ref: "main", sha: "1111111111111111111111111111111111111111"}}
        | '"${1:-.}")"
}

# empty_checks: check の無い commit の 3 つの GET
empty_checks() {
    rest "$R/commits/$SHA/check-runs?per_page=100&page=1" '{"total_count":0,"check_runs":[]}'
    rest "$R/commits/$SHA/status?per_page=100&page=1" '{"state":"pending","statuses":[]}'
    rest "$R/actions/runs?head_sha=$SHA&per_page=100&page=1" '{"total_count":0,"workflow_runs":[]}'
}

view() {
    run --separate-stderr bash "$SCRIPT" pr-view 7 --repo acme/skills --json "$1"
}

@test "pr-view: scalar fields come from one pulls GET, and no call is anything but a GET" {
    pull
    view url,title,body,state,mergedAt,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus,additions,deletions
    [ "$status" -eq 0 ]
    [ "$(jq -c . <<<"$output")" = "$(jq -nc --arg sha "$SHA" '{url: "https://github.com/acme/skills/pull/7", title: "T", body: "B\nCloses #3",
        state: "OPEN", mergedAt: null, headRefName: "feature/x", baseRefName: "main", headRefOid: $sha,
        mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", additions: 5, deletions: 2}')" ]
    [ "$(cat "$GH_LOG")" = "api $R/pulls/7" ]
}

@test "pr-view: only the requested fields are emitted" {
    pull
    view body
    [ "$status" -eq 0 ]
    [ "$(jq -c 'keys' <<<"$output")" = '["body"]' ]
}

@test "pr-view: without --repo the GET uses the repos/{owner}/{repo} placeholder" {
    rest 'repos/{owner}/{repo}/pulls/7' "$(jq -nc '{html_url: "u", head: {ref: "h", sha: "s"}, base: {ref: "main"}}')"
    run bash "$SCRIPT" pr-view 7 --json url
    [ "$status" -eq 0 ]
    [ "$(cat "$GH_LOG")" = 'api repos/{owner}/{repo}/pulls/7' ]
}

@test "mapping: mergeable true / false / null -> MERGEABLE / CONFLICTING / UNKNOWN" {
    for pair in 'true MERGEABLE' 'false CONFLICTING' 'null UNKNOWN'; do
        pull ".mergeable = ${pair%% *}"
        view mergeable
        [ "$(jq -r .mergeable <<<"$output")" = "${pair##* }" ]
    done
}

@test "mapping: mergeable_state is upper-cased, null is UNKNOWN" {
    for pair in 'dirty DIRTY' 'blocked BLOCKED' 'behind BEHIND' 'unstable UNSTABLE'; do
        pull ".mergeable_state = \"${pair%% *}\""
        view mergeStateStatus
        [ "$(jq -r .mergeStateStatus <<<"$output")" = "${pair##* }" ]
    done
    pull '.mergeable_state = null'
    view mergeStateStatus
    [ "$(jq -r .mergeStateStatus <<<"$output")" = "UNKNOWN" ]
}

@test "mapping: state + merged_at -> OPEN / CLOSED / MERGED" {
    pull '.state = "open"'
    view state,mergedAt
    [ "$(jq -c . <<<"$output")" = '{"state":"OPEN","mergedAt":null}' ]
    pull '.state = "closed"'
    view state
    [ "$(jq -r .state <<<"$output")" = "CLOSED" ]
    pull '.state = "closed" | .merged_at = "2026-01-02T03:04:05Z"'
    view state,mergedAt
    [ "$(jq -c . <<<"$output")" = '{"state":"MERGED","mergedAt":"2026-01-02T03:04:05Z"}' ]
}

@test "mapping: baseRefOid is the base branch's current tip, not pulls' base.sha" {
    pull '.base.ref = "release/1.x"'
    rest "$R/git/ref/heads/release/1.x" "{\"ref\":\"refs/heads/release/1.x\",\"object\":{\"sha\":\"$BASE_TIP\"}}"
    view baseRefOid,headRefOid
    [ "$status" -eq 0 ]
    [ "$(jq -r .baseRefOid <<<"$output")" = "$BASE_TIP" ]
    [ "$(jq -r .headRefOid <<<"$output")" = "$SHA" ]
}

# rollup_fixture: CheckRun 2 件（Actions の workflow 付きと外部の check）と StatusContext 1 件
rollup_fixture() {
    pull
    rest "$R/commits/$SHA/check-runs?per_page=100&page=1" '{"total_count":2,"check_runs":[
        {"name":"lint","status":"completed","conclusion":"success","started_at":"2026-01-01T00:00:00Z","completed_at":"2026-01-01T00:01:00Z","details_url":"https://github.com/acme/skills/actions/runs/1/job/2","check_suite":{"id":11}},
        {"name":"e2e","status":"in_progress","conclusion":null,"started_at":"2026-01-01T00:00:05Z","completed_at":null,"details_url":"https://ci.example.com/e2e","check_suite":{"id":99}}]}'
    rest "$R/commits/$SHA/status?per_page=100&page=1" '{"state":"failure","statuses":[
        {"context":"deploy/preview","state":"failure","target_url":"https://deploy.example.com/1","created_at":"2026-01-01T00:02:00Z"}]}'
    rest "$R/actions/runs?head_sha=$SHA&per_page=100&page=1" '{"total_count":1,"workflow_runs":[{"id":1,"name":"CI","check_suite_id":11}]}'
}

@test "statusCheckRollup: CheckRun and StatusContext carry the fields ci-rollup.jq reads" {
    rollup_fixture
    view statusCheckRollup
    [ "$status" -eq 0 ]
    [ "$(jq -c '.statusCheckRollup[0]' <<<"$output")" = '{"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS","startedAt":"2026-01-01T00:00:00Z","completedAt":"2026-01-01T00:01:00Z","detailsUrl":"https://github.com/acme/skills/actions/runs/1/job/2","workflowName":"CI"}' ]
    [ "$(jq -c '.statusCheckRollup[1] | {__typename, name, status, conclusion, workflowName}' <<<"$output")" = '{"__typename":"CheckRun","name":"e2e","status":"IN_PROGRESS","conclusion":"","workflowName":""}' ]
    [ "$(jq -c '.statusCheckRollup[2]' <<<"$output")" = '{"__typename":"StatusContext","context":"deploy/preview","state":"FAILURE","targetUrl":"https://deploy.example.com/1","startedAt":"2026-01-01T00:02:00Z"}' ]
}

@test "statusCheckRollup: ci-rollup.jq classifies it the same as the rollup gh pr view exported" {
    rollup_fixture
    view statusCheckRollup
    from_rest="$(jq -c '.statusCheckRollup' <<<"$output" | jq -c -f "$SCRIPT_DIR/ci-rollup.jq")"
    from_porcelain="$(jq -c -f "$SCRIPT_DIR/ci-rollup.jq" <<<'[
        {"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS","startedAt":"2026-01-01T00:00:00Z","completedAt":"2026-01-01T00:01:00Z","detailsUrl":"https://github.com/acme/skills/actions/runs/1/job/2","workflowName":"CI"},
        {"__typename":"CheckRun","name":"e2e","status":"IN_PROGRESS","conclusion":"","startedAt":"2026-01-01T00:00:05Z","completedAt":"0001-01-01T00:00:00Z","detailsUrl":"https://ci.example.com/e2e","workflowName":""},
        {"__typename":"StatusContext","context":"deploy/preview","state":"FAILURE","targetUrl":"https://deploy.example.com/1","startedAt":"2026-01-01T00:02:00Z"}]')"
    [ "$from_rest" = "$from_porcelain" ]
    [ "$(jq -c 'map({name, bucket})' <<<"$from_rest")" = '[{"name":"e2e","bucket":"pending"},{"name":"lint","bucket":"pass"},{"name":"deploy/preview","bucket":"fail"}]' ]
}

@test "statusCheckRollup: a commit without checks is an empty array" {
    pull
    empty_checks
    view statusCheckRollup
    [ "$status" -eq 0 ]
    [ "$(jq -c .statusCheckRollup <<<"$output")" = '[]' ]
}

@test "statusCheckRollup: check-runs pages of 100 are read to the last page" {
    pull
    empty_checks
    rest "$R/commits/$SHA/check-runs?per_page=100&page=1" "$(jq -nc '{total_count: 101, check_runs: [range(100) | {name: "job-\(.)", status: "completed", conclusion: "success", check_suite: {id: 1}}]}')"
    rest "$R/commits/$SHA/check-runs?per_page=100&page=2" '{"total_count":101,"check_runs":[{"name":"last","status":"completed","conclusion":"failure","check_suite":{"id":1}}]}'
    view statusCheckRollup
    [ "$status" -eq 0 ]
    [ "$(jq '.statusCheckRollup | length' <<<"$output")" = "101" ]
    [ "$(jq -r '.statusCheckRollup[100] | .name + " " + .conclusion' <<<"$output")" = "last FAILURE" ]
}

@test "snapshot: every check GET uses the head sha the first pulls GET returned" {
    pull
    empty_checks
    view headRefOid,statusCheckRollup
    [ "$status" -eq 0 ]
    [ "$(cat "$GH_LOG")" = "api $R/pulls/7
api $R/commits/$SHA/check-runs?per_page=100&page=1
api $R/commits/$SHA/status?per_page=100&page=1
api $R/actions/runs?head_sha=$SHA&per_page=100&page=1" ]
}

@test "snapshot: one failed GET fails the whole snapshot with empty stdout" {
    for missing in "$R/pulls/7" "$R/commits/$SHA/check-runs?per_page=100&page=1" "$R/commits/$SHA/status?per_page=100&page=1" \
        "$R/actions/runs?head_sha=$SHA&per_page=100&page=1" "$R/git/ref/heads/main"; do
        pull
        empty_checks
        rest "$R/git/ref/heads/main" "{\"object\":{\"sha\":\"$BASE_TIP\"}}"
        rm "$GH_FIX/$(printf '%s' "$missing" | tr -c 'A-Za-z0-9._-' '_')"
        view headRefOid,baseRefOid,statusCheckRollup
        [ "$status" -eq 1 ]
        [ -z "$output" ]
        [[ "$stderr" == *"HTTP 404"* ]]
    done
}

@test "snapshot: a GET whose response has an unexpected shape fails the snapshot" {
    pull
    empty_checks
    rest "$R/commits/$SHA/check-runs?per_page=100&page=1" '{"message":"Server Error"}'
    view statusCheckRollup
    [ "$status" -eq 1 ]
    [ -z "$output" ]
}

@test "pr-view: comments, commits and files are read from their list GETs" {
    pull
    rest "$R/issues/7/comments?per_page=100&page=1" '[{"user":{"login":"bot"},"author_association":"MEMBER","body":"hi <!-- dev-flow:HOLD -->","created_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/acme/skills/pull/7#issuecomment-1"}]'
    rest "$R/pulls/7/commits?per_page=100&page=1" "[{\"sha\":\"$SHA\",\"commit\":{\"message\":\"feat: x\\n\\nbody\",\"author\":{\"date\":\"2026-01-01T00:00:00Z\"},\"committer\":{\"date\":\"2026-01-01T00:00:01Z\"}}}]"
    rest "$R/pulls/7/files?per_page=100&page=1" '[{"filename":"a/b.sh","additions":3,"deletions":1,"status":"modified"}]'
    view comments,commits,files
    [ "$status" -eq 0 ]
    [ "$(jq -c '.comments' <<<"$output")" = '[{"author":{"login":"bot"},"authorAssociation":"MEMBER","body":"hi <!-- dev-flow:HOLD -->","createdAt":"2026-01-01T00:00:00Z","url":"https://github.com/acme/skills/pull/7#issuecomment-1"}]' ]
    [ "$(jq -c '.commits' <<<"$output")" = "[{\"oid\":\"$SHA\",\"messageHeadline\":\"feat: x\",\"authoredDate\":\"2026-01-01T00:00:00Z\",\"committedDate\":\"2026-01-01T00:00:01Z\"}]" ]
    [ "$(jq -c '.files' <<<"$output")" = '[{"path":"a/b.sh","additions":3,"deletions":1}]' ]
}

@test "issue-view: title, body, state, labels and comments come from the issues GETs" {
    rest "$R/issues/3" '{"number":3,"html_url":"https://github.com/acme/skills/issues/3","title":"I","body":"body","state":"closed","labels":[{"name":"bug","color":"f00","description":null}],"assignees":[],"milestone":null,"user":{"login":"alice"},"updated_at":"2026-01-03T00:00:00Z"}'
    rest "$R/issues/3/comments?per_page=100&page=1" '[{"user":{"login":"bob"},"author_association":"OWNER","body":"c","created_at":"2026-01-02T00:00:00Z","html_url":"https://github.com/acme/skills/issues/3#issuecomment-9"}]'
    run bash "$SCRIPT" issue-view 3 --repo acme/skills --json title,body,state,labels,comments
    [ "$status" -eq 0 ]
    [ "$(jq -c '{title, body, state, labels: [.labels[].name]}' <<<"$output")" = '{"title":"I","body":"body","state":"CLOSED","labels":["bug"]}' ]
    [ "$(jq -c '.comments' <<<"$output")" = '[{"author":{"login":"bob"},"authorAssociation":"OWNER","body":"c","createdAt":"2026-01-02T00:00:00Z","url":"https://github.com/acme/skills/issues/3#issuecomment-9"}]' ]
    [ "$(cat "$GH_LOG")" = "api $R/issues/3
api $R/issues/3/comments?per_page=100&page=1" ]
}

@test "issue-view: bodyText / bodyHTML ask for the rendered media type" {
    rest "$R/issues/3" '{"number":3,"title":"I","body":"a <!-- x -->","body_text":"a","body_html":"<p>a </p>","state":"open","labels":[]}'
    run bash "$SCRIPT" issue-view 3 --repo acme/skills --json body,bodyText,bodyHTML
    [ "$status" -eq 0 ]
    [ "$output" = '{"body":"a <!-- x -->","bodyText":"a","bodyHTML":"<p>a </p>"}' ]
    [ "$(cat "$GH_LOG")" = "api $R/issues/3 -H Accept: application/vnd.github.full+json" ]
}

@test "issue-view: a failed comments GET fails the whole read" {
    rest "$R/issues/3" '{"number":3,"title":"I","body":"b","state":"open","labels":[]}'
    run --separate-stderr bash "$SCRIPT" issue-view 3 --repo acme/skills --json title,comments
    [ "$status" -eq 1 ]
    [ -z "$output" ]
}

@test "arguments: an unknown field or a non-numeric number is rejected before gh runs" {
    run bash "$SCRIPT" pr-view 7 --repo acme/skills --json reviews
    [ "$status" -eq 2 ]
    run bash "$SCRIPT" pr-view abc --repo acme/skills --json body
    [ "$status" -eq 2 ]
    [ ! -e "$GH_LOG" ]
}
