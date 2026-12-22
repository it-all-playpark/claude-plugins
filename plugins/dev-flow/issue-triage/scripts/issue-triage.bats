#!/usr/bin/env bats
# issue-triage.sh のテスト。fixtures/ は gh api repos/{repo}/issues・pulls・labels の応答を模した架空の repo（acme/widgets）。
#   - open issue 4 件（#10 は merge 済み PR #9 が "Fixes #10"、#12 は merge 済み PR #8 が close 語なしで参照、
#     #11 は open PR #13 が参照、#15 はどこからも参照されない）。issues の一覧に混ざる PR #13 は除く
#   - merge せずに閉じた PR #7 の参照は数えない。#110 / #1 は #11 / #10 に一致させない

setup() {
  SCRIPT="$BATS_TEST_DIRNAME/issue-triage.sh"
  FIX="$BATS_TEST_DIRNAME/fixtures"
  OUT="$BATS_TEST_TMPDIR/out"
}

collect() {
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX" --now 2026-12-01T00:00:00Z "$@"
  [ "$status" -eq 0 ]
}

data() {
  jq -c "$1" "$OUT/triage.json"
}

@test "issues の一覧に混ざる PR を除き、放置の長い順に並べる" {
  collect
  [ "$(data '[.issues[].number]')" = "[15,12,10,11]" ]
  [ "$(data '[.open_issue_count, .truncated]')" = "[4,false]" ]
  [ "$(data '[.issues[] | .idle_days]')" = "[108,90,30,6]" ]
}

@test "merge 済み PR の参照を拾い、close 語（Fixes 等）があるかを付ける。merge せずに閉じた PR は数えない" {
  collect
  [ "$(data '[.issues[] | {(.number | tostring): [.merged_prs[] | [.number, .closes]]}] | add')" = \
    '{"15":[],"12":[[8,false]],"10":[[9,true]],"11":[]}' ]
}

@test "open PR の参照を拾い、#110 や #1 を別の issue に一致させない" {
  collect
  [ "$(data '[.issues[] | {(.number | tostring): [.open_prs[].number]}] | add')" = '{"15":[],"12":[],"10":[],"11":[13]}' ]
}

@test "本文は 1500 文字で切り、ラベル・担当・milestone を平らにする" {
  collect
  [ "$(data '.issues[0].body_excerpt | length')" = "1501" ]
  [ "$(data '.issues[] | select(.number == 11) | [.labels, .assignees, .milestone]')" = '[[],["bob"],"v1"]' ]
  [ "$(data '.labels')" = '["bug","docs","enhancement","good first issue"]' ]
}

@test "--limit を超えたら放置の長いものから残し、truncated を立てる" {
  collect --limit 2
  [ "$(data '[.issues[].number]')" = "[15,12]" ]
  [ "$(data '.truncated')" = "true" ]
  [[ "$output" == *"放置の長い 2 件だけ集めた"* ]]
}

@test "要点は解消済みの候補・進行中・ラベルなし・そのほかに分けて出す" {
  collect
  [[ "$output" == *"# acme/widgets の open issue 4 件"* ]]
  [[ "$output" == *"- #10 ログイン画面で 500 が出る [bug] 放置30日 / merge 済み PR: #9(close 語あり)"* ]]
  [[ "$output" == *"- #11 CSV 出力を足す [ラベルなし] 放置6日 / open PR: #13"* ]]
  [[ "$output" == *$'## そのほか（放置の長い順）\n- #15 通知の文言を見直す [enhancement] 放置108日'* ]]
}

@test "作業ディレクトリの中身を git に拾わせない" {
  collect
  [ "$(cat "$OUT/.gitignore")" = "*" ]
}

@test "引数の誤りは exit 2 で止める" {
  run bash "$SCRIPT" collect --from "$FIX" --now 2026-12-01T00:00:00Z
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX" --now 2026-12-01T00:00:00Z --limit 0
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --out "$OUT" --repo "acme/widgets; rm" 
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" collect --out "$OUT" --from "$FIX"
  [ "$status" -eq 2 ]
  run bash "$SCRIPT" bogus
  [ "$status" -eq 2 ]
}

@test "gh api の一覧を 100 件ごとにページを進めて読み、100 件未満のページで止める" {
  STUB="$BATS_TEST_TMPDIR/bin"
  mkdir -p "$STUB"
  cat >"$STUB/gh" <<'STUB_EOF'
#!/usr/bin/env bash
echo "$*" >>"$GH_LOG"
case "$2" in
  *"/issues?"*"page=1") jq -n '[range(0;100) | {number: (1000 + .), title: "t", html_url: "u", user: {login: "a"}, labels: [], assignees: [], comments: 0, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", body: ""}]' ;;
  *"/issues?"*"page=2") echo '[{"number": 1, "title": "t", "html_url": "u", "user": {"login": "a"}, "labels": [], "assignees": [], "comments": 0, "created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z", "body": ""}]' ;;
  *) echo '[]' ;;
esac
STUB_EOF
  chmod +x "$STUB/gh"
  export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
  PATH="$STUB:$PATH" run bash "$SCRIPT" collect --out "$OUT" --repo acme/widgets --limit 200 --label "good first issue"
  [ "$status" -eq 0 ]
  [ "$(data '.open_issue_count')" = "101" ]
  [ "$(grep -c '/issues?' "$GH_LOG")" = "2" ]
  grep -q 'repos/acme/widgets/issues?state=open&labels=good%20first%20issue&per_page=100&page=1' "$GH_LOG"
  grep -q 'repos/acme/widgets/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1' "$GH_LOG"
}

# closed PR の一覧だけ $CLOSED_JSON を返し、issue は #10 の 1 件、ほかは空を返す gh を PATH の先頭に置く
stub_closed_pulls() {
  STUB="$BATS_TEST_TMPDIR/bin"
  mkdir -p "$STUB"
  cat >"$STUB/gh" <<'STUB_EOF'
#!/usr/bin/env bash
case "$2" in
  *"/issues?"*) echo '[{"number": 10, "title": "t", "html_url": "u", "user": {"login": "a"}, "labels": [], "assignees": [], "comments": 0, "created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z", "body": ""}]' ;;
  *"/pulls?state=closed"*) cat "$CLOSED_JSON" ;;
  *) echo '[]' ;;
esac
STUB_EOF
  chmod +x "$STUB/gh"
  export CLOSED_JSON="$BATS_TEST_TMPDIR/closed.json"
}

@test "closed PR の応答が 2MB を超えても、merge 済み PR の参照を落とさない" {
  stub_closed_pulls
  jq '[.[] | select(.number == 9) | . + {padding: ("x" * 2200000)}]' "$FIX/closed_pulls.json" >"$CLOSED_JSON"
  [ "$(wc -c <"$CLOSED_JSON")" -gt 2097152 ]
  PATH="$STUB:$PATH" run bash "$SCRIPT" collect --out "$OUT" --repo acme/widgets
  [ "$status" -eq 0 ]
  [ "$(data '[.issues[] | [.number, [.merged_prs[].number]]]')" = "[[10,[9]]]" ]
}

@test "一覧の応答が配列でなければ理由を出して exit 3 で止まり、triage.json を書かない" {
  stub_closed_pulls
  echo '{"message": "x"}' >"$CLOSED_JSON"
  PATH="$STUB:$PATH" run bash "$SCRIPT" collect --out "$OUT" --repo acme/widgets
  [ "$status" -eq 3 ]
  [[ "$output" == *"配列ではありません: repos/acme/widgets/pulls?state=closed"* ]]
  [ ! -e "$OUT/triage.json" ]
}
