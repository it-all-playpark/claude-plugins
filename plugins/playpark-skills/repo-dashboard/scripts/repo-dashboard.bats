#!/usr/bin/env bats
# repo-dashboard.sh のテスト。fixtures/ は fetch_raw が REST から作る生 JSON の形を模した架空の repo（acme/widgets）。基準時刻 2026-12-02T00:00:00Z・4 週で集計すると期間は 11/04 から。
#   - open issue 3 件（期間前・2 週目・4 週目に作成）、close した issue 4 件（1 件は期間の直前に close）
#   - open PR 8 件（各段階を 1 件以上。止まっている PR は conflict・CI 失敗・その両方）
#   - merge した PR 5 件（1 件は期間の前に merge、1 件は bot、1 件は Conventional Commits 以外のタイトル）

setup() {
  SCRIPT="$BATS_TEST_DIRNAME/repo-dashboard.sh"
  FIX="$BATS_TEST_DIRNAME/fixtures"
  OUT="$BATS_TEST_TMPDIR/out"
}

collect() {
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX" --now 2026-12-02T00:00:00Z --weeks 4 "$@"
  [ "$status" -eq 0 ]
}

data() {
  jq -c "$1" "$OUT/data.json"
}

write_notes() {
  printf '%s\n' "$1" >"$OUT/notes.json"
}

VALID_NOTES='{"headline":"4 週で open PR が 8 件に溜まった","as_is":["close 3 件"],"to_be":["v1 を出す"],"next":["#27 の conflict を解く"]}'

@test "週ごとに新規・close・merge を数え、週末の open issue 数をいまの数から逆算する" {
  collect
  [ "$(data '[.weekly[].opened]')" = "[0,1,1,1]" ]
  [ "$(data '[.weekly[].closed]')" = "[1,1,0,1]" ]
  [ "$(data '[.weekly[].merged]')" = "[1,0,1,2]" ]
  [ "$(data '[.weekly[].open_at_end]')" = "[2,2,3,3]" ]
  [ "$(data '.kpi.open_issues_at_start')" = "3" ]
  [ "$(data '[.weekly[0].start, .weekly[3].end]')" = '["2026-11-04T00:00:00Z","2026-12-02T00:00:00Z"]' ]
}

@test "期間の外で close・merge されたものは数えない" {
  collect
  [ "$(data '[.kpi.closed_issues, .kpi.closed_not_planned, .kpi.merged_prs]')" = "[3,1,4]" ]
  [ "$(data '[.recent_closed[].number]')" = "[7,6,5]" ]
  [ "$(data '[.recent_merged[].number]')" = "[32,33,31,30]" ]
}

@test "PR の段階は draft・止まっている・修正待ち・CI 実行中・レビュー待ち・merge 待ちの順で最初に当てはまるもの 1 つになる" {
  collect
  [ "$(data '[.open_prs[] | {(.number | tostring): [.stage, .reasons]}] | add')" = \
    '{"26":["ready",[]],"25":["review",[]],"24":["ci_pending",[]],"23":["changes_requested",[]],"27":["blocked",["conflict","ci_failing"]],"21":["blocked",["conflict"]],"22":["blocked",["ci_failing"]],"20":["draft",[]]}' ]
  [ "$(data '[.pr_stages[] | .count]')" = "[1,1,1,1,3,1]" ]
}

@test "open PR は段階の順に並び、同じ段階では古い順に並ぶ" {
  collect
  [ "$(data '[.open_prs[].number]')" = "[26,25,24,23,27,21,22,20]" ]
  [ "$(data '.open_prs[0] | [.author, .is_bot, .age_days]')" = '["app/dependabot",true,2]' ]
}

@test "merge までの中央値は bot の PR を除いて時間で出す" {
  collect
  # 人の PR は 10 時間・24 時間・30 時間。bot の PR（27 日）を入れると中央値が変わる
  [ "$(data '[.kpi.median_pr_lead_hours, .kpi.merged_prs_bot]')" = "[24,1]" ]
}

@test "merge した PR を Conventional Commits の type(scope) ごとに数え、それ以外のタイトルは 1 つにまとめる" {
  collect
  [ "$(data '.merged_themes')" = \
    '[{"theme":"chore(deps)","count":1},{"theme":"feat(ui)","count":1},{"theme":"fix(api)","count":1},{"theme":null,"count":1}]' ]
}

@test "type(scope) が 9 種以上あれば、9 番目以降は Conventional Commits 以外のタイトルと合わせて残りにまとめる" {
  RAW="$BATS_TEST_TMPDIR/raw"
  cp -R "$FIX" "$RAW"
  jq '[range(1; 10) as $i | .[1] + {number: (100 + $i), title: "feat(m\($i)): x"}] + [.[4]]' "$FIX/merged_prs.json" >"$RAW/merged_prs.json"
  run bash "$SCRIPT" collect --out "$OUT" --from "$RAW" --now 2026-12-02T00:00:00Z --weeks 4
  [ "$status" -eq 0 ]
  [ "$(data '[.merged_themes[].theme]')" = '["feat(m1)","feat(m2)","feat(m3)","feat(m4)","feat(m5)","feat(m6)","feat(m7)","feat(m8)",null]' ]
  # feat(m9) 1 件と "Update README" 1 件
  [ "$(data '.merged_themes[8].count')" = "2" ]
}

@test "open issue のラベルは多い順で、ラベルなしを分けて数える" {
  collect
  [ "$(data '.issue_labels')" = \
    '[{"kind":"label","name":"bug","count":2},{"kind":"none","name":null,"count":1},{"kind":"label","name":"ui","count":1}]' ]
}

@test "ラベルが 9 種以上あれば 8 番目以降をその他にまとめる" {
  RAW="$BATS_TEST_TMPDIR/raw"
  cp -R "$FIX" "$RAW"
  jq '.[0].labels = [range(0; 10) | {name: "l\(.)"}]' "$FIX/open_issues.json" >"$RAW/open_issues.json"
  run bash "$SCRIPT" collect --out "$OUT" --from "$RAW" --now 2026-12-02T00:00:00Z --weeks 4
  [ "$status" -eq 0 ]
  # l0〜l9 が 1 件ずつ、bug 1 件（#12）、ui 1 件、ラベルなし 1 件（#11）の 13 種
  [ "$(data '.issue_labels | length')" = "8" ]
  [ "$(data '.issue_labels[7]')" = '{"kind":"other","name":null,"count":6,"kinds":6}' ]
}

@test "open issue を作成からの日数で区分し、古い順の一覧を出す" {
  collect
  [ "$(data '[.issue_age[].count]')" = "[1,1,1,0]" ]
  [ "$(data '[.oldest_issues[] | [.number, .age_days]]')" = "[[10,62],[11,12],[12,2]]" ]
  [ "$(data '.kpi.median_open_issue_age_days')" = "12" ]
  [ "$(data '[.open_issues[].number]')" = "[12,10,11]" ]
}

@test "milestone は期限の近い順で、issue の無い milestone の進み具合は null" {
  collect
  [ "$(data '[.milestones[] | [.title, .progress, .url]]')" = \
    '[["v1",0.75,"https://github.com/acme/widgets/milestone/1"],["Backlog",null,"https://github.com/acme/widgets/milestone/2"]]' ]
}

@test "一覧の件数が --limit に達したら truncated になる" {
  collect --limit 4
  [ "$(data '.truncated')" = '{"open_issues":false,"closed_issues":true,"open_prs":true,"merged_prs":true}' ]
  [[ "$output" == *"注意: 上限に達して一部しか取れていない一覧: closed_issues, open_prs, merged_prs"* ]]
}

@test "要点のテキストに数字・PR の段階と止まっている理由・milestone の進み具合が出る" {
  collect
  [[ "$output" == *"open issue 3（期間の始め 3）。期間中の新規 3、close 3（うち not planned / duplicate 1）"* ]]
  [[ "$output" == *"- #27 [止まっている: conflict + ci_failing] feat: offline cache（31 日）"* ]]
  [[ "$output" == *"- v1（期限 2026-12-31、3/4 完了）: First public release"* ]]
  [[ "$output" == *"- その他（上位以外の type(scope) と、Conventional Commits 以外のタイトル） 1"* ]]
}

@test "collect の引数の誤りは exit 2" {
  for args in "--weeks 0" "--weeks 53" "--limit 0" "--repo acme/widgets;x" "--now 2026-12-02" "--bogus 1"; do
    # shellcheck disable=SC2086
    run bash "$SCRIPT" collect --out "$OUT" --from "$FIX" $args
    echo "$args -> $status: $output"
    [ "$status" -eq 2 ]
  done
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX"
  [ "$status" -eq 2 ]
  [[ "$output" == *"--from には --now を添えてください"* ]]
  run bash "$SCRIPT" collect --out "$OUT" --now 2026-12-02T00:00:00Z
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX" --now 2026-12-02T00:00:00Z --repo acme/widgets
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --from "$FIX" --now 2026-12-02T00:00:00Z
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --out
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" publish
  [ "$status" -eq 2 ]
}

@test "bundle は notes をデータに合わせ、title を埋めたページと data.json を site/ に書く" {
  collect
  write_notes "$VALID_NOTES"
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq -r .title <<<"$output")" = "acme/widgets ダッシュボード" ]
  [ "$(jq -r .page <<<"$output")" = "$OUT/site/index.html" ]
  [ "$(jq -r .data <<<"$output")" = "$OUT/site/data.json" ]
  grep -qF '<title>acme/widgets ダッシュボード</title>' "$OUT/site/index.html"
  ! grep -qF '__REPO_DASHBOARD_TITLE__' "$OUT/site/index.html"
  [ "$(jq -c '[.notes.headline, .notes.next, .kpi.open_prs]' "$OUT/site/data.json")" = '["4 週で open PR が 8 件に溜まった",["#27 の conflict を解く"],8]' ]
}

@test "bundle は title を HTML としてエスケープしてページに埋める" {
  collect
  jq '.repo.name_with_owner = "acme/<b>&x"' "$OUT/data.json" >"$OUT/data.json.new"
  mv "$OUT/data.json.new" "$OUT/data.json"
  write_notes "$VALID_NOTES"
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 0 ]
  grep -qF '<title>acme/&lt;b&gt;&amp;x ダッシュボード</title>' "$OUT/site/index.html"
  ! grep -qF '<b>&x' "$OUT/site/index.html"
}

@test "bundle は notes.json の誤りをすべて挙げて exit 2 にし、site/ を書かない" {
  collect
  write_notes '{"headline":"","as_is":[],"to_be":["ok",3],"next":["a","b","c","d","e","f"],"extra":1}'
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 2 ]
  [[ "$output" == *"知らないキー: extra"* ]]
  [[ "$output" == *"headline は 1〜120 文字の文字列にしてください"* ]]
  [[ "$output" == *"as_is は 1〜6 項目にしてください（いま 0 項目）"* ]]
  [[ "$output" == *"to_be[1] は 1〜200 文字の文字列にしてください"* ]]
  [[ "$output" == *"next は 0〜5 項目にしてください（いま 6 項目）"* ]]
  [ ! -e "$OUT/site" ]
}

@test "作業ディレクトリを git の作業ツリーの中に置いても、collect と bundle の出力は git status に出ない" {
  REPO="$BATS_TEST_TMPDIR/work"
  git init -q "$REPO"
  OUT="$REPO/.repo-dashboard"
  collect
  write_notes "$VALID_NOTES"
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 0 ]
  [ -f "$OUT/site/index.html" ]
  [ -z "$(git -C "$REPO" status --porcelain --untracked-files=all)" ]
}

@test "collect をやり直すと前回の要約は使われず、要約を書き直すまで bundle できない" {
  collect
  write_notes "$VALID_NOTES"
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 0 ]
  collect --weeks 2
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 2 ]
  [[ "$output" == *"notes.json がありません"* ]]
  [ ! -e "$OUT/site" ]
}

@test "bundle は next が無い notes.json と、notes.json が無いときを exit 2 にする" {
  collect
  write_notes '{"headline":"h","as_is":["a"],"to_be":["b"]}'
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 2 ]
  [[ "$output" == *"next は文字列の配列にしてください"* ]]
  rm "$OUT/notes.json"
  run bash "$SCRIPT" bundle "$OUT"
  [ "$status" -eq 2 ]
  [[ "$output" == *"notes.json がありません"* ]]
}

# ---- REST（gh api の GET）からの収集 ----
# PATH 先頭の gh スタブが `gh api <path>` に $REST/<path の英数字以外を _ にした名前> を返す（無いパスは失敗）。
# search/issues は q の is:issue / is:pr で件数を返す。呼び出しは $REST/calls に 1 行ずつ残す

rest() {
  printf '%s\n' "$2" >"$REST/$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '_')"
}

setup_rest() {
  REST="$BATS_TEST_TMPDIR/rest"
  mkdir -p "$REST/bin"
  cat >"$REST/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$REST/calls"
[[ "$1" == api ]] || { echo "gh $1 は GraphQL を使う" >&2; exit 1; }
if [[ "$*" == *search/issues* ]]; then
  [[ "$*" == *is:issue* ]] && echo 5 || echo 2
  exit 0
fi
f="$REST/$(printf '%s' "$2" | tr -c 'A-Za-z0-9' '_')"
[[ -f "$f" ]] || { echo "gh: Not Found (HTTP 404): $2" >&2; exit 1; }
if [[ "${3:-}" == --jq ]]; then jq -r "$4" "$f"; else cat "$f"; fi
STUB
  chmod +x "$REST/bin/gh"
  export REST
  local day sha1 sha2
  day() { jq -nr --argjson d "$1" 'now - $d * 86400 | todateiso8601'; }
  SINCE="$(jq -nr 'now - 4 * 604800 | strftime("%Y-%m-%d")')T00:00:00Z"
  sha1="$(printf '1%.0s' {1..40})"
  sha2="$(printf '2%.0s' {1..40})"
  local user='{"login":"alice","type":"User"}' bot='{"login":"dependabot[bot]","type":"Bot"}'
  rest 'repos/acme/widgets' '{"full_name":"acme/widgets","description":null,"html_url":"https://github.com/acme/widgets","default_branch":"main"}'
  rest 'repos/acme/widgets/issues?state=open&per_page=100&page=1' "[
    {\"number\":1,\"title\":\"bug\",\"html_url\":\"u1\",\"created_at\":\"$(day 3)\",\"updated_at\":\"$(day 1)\",\"labels\":[{\"name\":\"bug\",\"color\":\"f00\"}],\"milestone\":{\"title\":\"v1\"},\"assignees\":[{\"login\":\"alice\"}],\"user\":$user},
    {\"number\":30,\"title\":\"a PR\",\"html_url\":\"u30\",\"created_at\":\"$(day 3)\",\"updated_at\":\"$(day 1)\",\"labels\":[],\"milestone\":null,\"assignees\":[],\"user\":$user,\"pull_request\":{}}]"
  rest "repos/acme/widgets/issues?state=closed&since=$SINCE&sort=updated&direction=desc&per_page=100&page=1" "[
    {\"number\":2,\"title\":\"dup\",\"html_url\":\"u2\",\"created_at\":\"$(day 9)\",\"closed_at\":\"$(day 2)\",\"state_reason\":\"not_planned\",\"labels\":[],\"user\":$user},
    {\"number\":3,\"title\":\"old\",\"html_url\":\"u3\",\"created_at\":\"$(day 90)\",\"closed_at\":\"$(day 60)\",\"state_reason\":\"completed\",\"labels\":[],\"user\":$user},
    {\"number\":31,\"title\":\"closed PR\",\"html_url\":\"u31\",\"created_at\":\"$(day 9)\",\"closed_at\":\"$(day 2)\",\"state_reason\":null,\"labels\":[],\"user\":$user,\"pull_request\":{}}]"
  rest 'repos/acme/widgets/pulls?state=open&per_page=100&page=1' "[
    {\"number\":30,\"title\":\"fix: a\",\"html_url\":\"u30\",\"draft\":false,\"created_at\":\"$(day 3)\",\"user\":$user,\"labels\":[]},
    {\"number\":32,\"title\":\"fix: b\",\"html_url\":\"u32\",\"draft\":false,\"created_at\":\"$(day 2)\",\"user\":$user,\"labels\":[]}]"
  rest 'repos/acme/widgets/pulls/30' "{\"number\":30,\"mergeable\":false,\"head\":{\"sha\":\"$sha1\"},\"requested_reviewers\":[],\"requested_teams\":[]}"
  rest "repos/acme/widgets/commits/$sha1/check-runs?per_page=100&page=1" '{"total_count":1,"check_runs":[{"name":"test","status":"completed","conclusion":"failure"}]}'
  rest "repos/acme/widgets/commits/$sha1/status?per_page=100" '{"state":"pending","statuses":[]}'
  rest 'repos/acme/widgets/pulls/30/reviews?per_page=100&page=1' '[]'
  rest 'repos/acme/widgets/pulls/32' "{\"number\":32,\"mergeable\":true,\"head\":{\"sha\":\"$sha2\"},\"requested_reviewers\":[],\"requested_teams\":[]}"
  rest "repos/acme/widgets/commits/$sha2/check-runs?per_page=100&page=1" '{"total_count":1,"check_runs":[{"name":"test","status":"completed","conclusion":"success"}]}'
  rest "repos/acme/widgets/commits/$sha2/status?per_page=100" '{"state":"success","statuses":[{"context":"deploy","state":"success"}]}'
  # 同じ reviewer の承認の後の変更要求が最後の判定
  rest 'repos/acme/widgets/pulls/32/reviews?per_page=100&page=1' "[
    {\"user\":{\"login\":\"bob\"},\"state\":\"APPROVED\",\"submitted_at\":\"$(day 2)\"},
    {\"user\":{\"login\":\"bob\"},\"state\":\"CHANGES_REQUESTED\",\"submitted_at\":\"$(day 1)\"},
    {\"user\":{\"login\":\"bob\"},\"state\":\"COMMENTED\",\"submitted_at\":\"$(day 0)\"}]"
  rest 'repos/acme/widgets/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1' "[
    {\"number\":40,\"title\":\"feat(api): x\",\"html_url\":\"u40\",\"created_at\":\"$(day 5)\",\"merged_at\":\"$(day 4)\",\"updated_at\":\"$(day 4)\",\"user\":$bot,\"labels\":[]},
    {\"number\":41,\"title\":\"closed without merge\",\"html_url\":\"u41\",\"created_at\":\"$(day 5)\",\"merged_at\":null,\"updated_at\":\"$(day 4)\",\"user\":$user,\"labels\":[]},
    {\"number\":42,\"title\":\"fix: old\",\"html_url\":\"u42\",\"created_at\":\"$(day 99)\",\"merged_at\":\"$(day 90)\",\"updated_at\":\"$(day 90)\",\"user\":$user,\"labels\":[]}]"
  rest 'repos/acme/widgets/milestones?state=open&per_page=100' '[]'
}

collect_rest() {
  PATH="$REST/bin:$PATH" run bash "$SCRIPT" collect --out "$OUT" --weeks 4 "$@"
}

@test "--repo は REST の gh api だけで集め、--from と同じ形の生 JSON にして集計する" {
  setup_rest
  collect_rest --repo acme/widgets
  [ "$status" -eq 0 ]
  # gh の呼び出しはすべて api（GraphQL を使う gh repo / gh issue / gh pr を呼ばない）
  run grep -cv '^api ' "$REST/calls"
  [ "$output" = "0" ]
  [ "$(data '.repo')" = '{"name_with_owner":"acme/widgets","url":"https://github.com/acme/widgets","description":"","default_branch":"main"}' ]
  # 件数は search/issues の total_count。issues の一覧に混ざる PR は issue に数えない
  [ "$(data '[.kpi.open_issues, .kpi.open_prs]')" = "[5,2]" ]
  [ "$(data '[.kpi.opened_issues, .kpi.closed_issues, .kpi.closed_not_planned]')" = "[2,1,1]" ]
  # merge した PR は期間内に merge したものだけ（merge せず close・期間前の merge は外す）。bot は user.type で見分ける
  [ "$(data '[.kpi.merged_prs, .kpi.merged_prs_bot]')" = "[1,1]" ]
}

@test "--repo の open PR は mergeable・check・review を REST から読んで段階を決める" {
  setup_rest
  collect_rest --repo acme/widgets
  [ "$status" -eq 0 ]
  # #30: mergeable=false と失敗した check-run → 止まっている。#32: check は成功、最後の review が変更要求
  [ "$(data '[.open_prs[] | {number, stage, reasons}]')" = '[{"number":32,"stage":"changes_requested","reasons":[]},{"number":30,"stage":"blocked","reasons":["conflict","ci_failing"]}]' ]
}

@test "--repo を省くと repos/{owner}/{repo} で cwd の repo を解決する" {
  setup_rest
  rest 'repos/{owner}/{repo}' '{"full_name":"acme/widgets"}'
  collect_rest
  [ "$status" -eq 0 ]
  [ "$(head -1 "$REST/calls")" = 'api repos/{owner}/{repo} --jq .full_name' ]
  [ "$(data '.repo.name_with_owner')" = '"acme/widgets"' ]
}

@test "--repo の GET が 1 つでも失敗したら exit 3 で data.json を書かない" {
  setup_rest
  rm "$REST/$(printf '%s' 'repos/acme/widgets/pulls/32/reviews?per_page=100&page=1' | tr -c 'A-Za-z0-9' '_')"
  collect_rest --repo acme/widgets
  [ "$status" -eq 3 ]
  [[ "$output" == *"PR #32 の review の取得に失敗しました"* ]]
  [ ! -e "$OUT/data.json" ]
}
