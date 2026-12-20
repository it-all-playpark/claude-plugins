#!/usr/bin/env bats
bats_require_minimum_version 1.5.0
# Tests for git-issue/scripts/create_issue.py
#
# Focus: the pre-flight AC lint gate (lint_ac()) invoked at the top of run(),
# exercised only through the --dry-run path so `gh` is never required, plus the
# --kind agent|human gate (incl. the agent `## 変更対象パス` gate, tests 20+, and the
# 4000-char prose cap excluding the AC section and closed code fence contents, tests 27-31, 42-49 and 55+, and the
# AC actor gate delegated to _lib/scripts/ac-actor-classify.mjs, tests 32-41) and
# --blocked-by dependency wiring (tests 5+; the non-dry-run ones put a recording
# gh stub first on PATH), and the title taken only via --title-file (tests 50-54).
#
# verdict handling contract:
#   t1            -> silent pass
#   t2            -> stderr Warning, continue
#   non_compliant -> Error on stderr (with remediation hint), exit 1
#   lint script missing / bad JSON / other non-zero exit -> RuntimeError -> exit 1

setup() {
    command -v python3 >/dev/null || skip "python3 not available"

    SKILLS_REPO="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)"
    SCRIPT="$SKILLS_REPO/git-issue/scripts/create_issue.py"
    TITLE_FILE="$BATS_TEST_TMPDIR/title.txt"
    printf 'Test\n' >"$TITLE_FILE"

    write_body() {
        local out="$1"
        shift
        printf '%s\n' "$@" > "$out"
    }
}

@test "(1) T1準拠 body + --dry-run -> exit 0, Dry run プレビュー出力" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "# Title" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(2) T2 body + --dry-run -> exit 0 かつ stderr に Warning" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "## 受け入れ基準" \
        "- foo" \
        "- bar"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Warning"* ]]
    [[ "$output" == *"T2"* ]]
}

@test "(3) 見出しなし non_compliant body + --dry-run -> exit 1 かつ是正手順を含む Error" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "## Tasks" \
        "- [ ] not an AC section"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"Error"* ]]
    [[ "$output" == *"受け入れ基準"* ]]
}

@test "(4) 空 body file -> exit 1 (既存 ensure_body_file 挙動の regression 確認)" {
    BODY="$BATS_TEST_TMPDIR/empty.md"
    : > "$BODY"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"Error"* ]]
    [[ "$output" == *"body file is empty"* ]]
}

# ---- gh stub（非 dry-run 経路用）----
# 呼び出しを $GH_LOG に 1 行ずつ記録し、引数で応答を切り替える。create_issue.py は REST（gh api）だけを呼ぶ:
#   api --method POST repos/.../issues --input F → F の JSON を $SENT_PAYLOAD に写し、title / body を $SENT_TITLE / $SENT_BODY に
#     書き、URL .../issues/$GH_STUB_NEW_ISSUE を返す
#   api repos/.../labels/human-task → 404（GH_STUB_LABEL_EXISTS で在る）/ api --method POST repos/.../labels → GH_STUB_LABEL_EXIT
#   api repos/.../milestones?... → $GH_STUB_MILESTONES（無ければ []）
#   api repos/.../issues/N → {"id": N+9000}（GH_STUB_MISSING に含む番号は 404）
#   api --method POST .../dependencies/blocked_by → 成功（GH_STUB_DEP_FAIL で失敗）
#   GH_STUB_ISSUE_JSON があれば api の GET → その issue view 形 JSON から作った REST 応答（gh-rest-stub.sh。analyze-issue.sh が gh-rest.sh 経由で読む）
# 起票の呼び出しは $GH_LOG で '^api --method POST [^ ]*/issues --input ' に当たる（CREATE_RE）
CREATE_RE='^api --method POST [^ ]*/issues --input '
use_gh_stub() {
    local bin="$BATS_TEST_TMPDIR/bin"
    mkdir -p "$bin"
    export GH_REST_STUB="$BATS_TEST_DIRNAME/../../_lib/test-helpers/gh-rest-stub.sh"
    cat >"$bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
[[ -n "${GH_STUB_ISSUE_JSON:-}" && "$1" == "api" && "$2" != "--method" ]] && GH_STUB_STDOUT="$GH_STUB_ISSUE_JSON" exec bash "$GH_REST_STUB" "$@"
[[ "$1" == "api" ]] || { echo "unexpected gh call: $*" >&2; exit 1; }
if [[ "$2" == "--method" ]]; then
    case "$4" in
        */issues)
            prev=""
            for a in "$@"; do
                [[ "$prev" == "--input" ]] && cp "$a" "$SENT_PAYLOAD"
                prev="$a"
            done
            jq -j '.title' "$SENT_PAYLOAD" >"$SENT_TITLE"
            jq -j '.body' "$SENT_PAYLOAD" >"$SENT_BODY"
            echo "https://github.com/acme/app/issues/${GH_STUB_NEW_ISSUE:-50}"
            exit 0 ;;
        */labels) exit "${GH_STUB_LABEL_EXIT:-0}" ;;
    esac
    if [[ -n "${GH_STUB_DEP_FAIL:-}" ]]; then
        echo "$GH_STUB_DEP_FAIL" >&2
        exit 1
    fi
    echo '{}'
    exit 0
fi
case "$2" in
    */labels/*)
        [[ -n "${GH_STUB_LABEL_EXISTS:-}" ]] && { echo '{"name":"human-task"}'; exit 0; }
        echo "HTTP 404: Not Found" >&2
        exit 1 ;;
    */milestones*)
        if [[ -n "${GH_STUB_MILESTONES:-}" ]]; then cat "$GH_STUB_MILESTONES"; else echo '[]'; fi
        exit 0 ;;
esac
n="${2##*/}"
if [[ " ${GH_STUB_MISSING:-} " == *" $n "* ]]; then
    echo "HTTP 404: Not Found" >&2
    exit 1
fi
printf '{"id": %d, "number": %d}\n' "$((n + 9000))" "$n"
exit 0
STUB
    chmod +x "$bin/gh"
    export PATH="$bin:$PATH"
    export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
    export SENT_BODY="$BATS_TEST_TMPDIR/sent-body.md"
    export SENT_PAYLOAD="$BATS_TEST_TMPDIR/sent-payload.json"
    export SENT_TITLE="$BATS_TEST_TMPDIR/sent-title.txt"
    : >"$GH_LOG"
}

write_agent_body() {
    write_body "$1" \
        "## 背景" \
        "- 目的: foo" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"
}

write_human_body() {
    write_body "$1" \
        "## 背景" \
        "- 外部管理画面で API キーを発行する" \
        "" \
        "## 手順" \
        "1. 管理画面で API キーを発行する" \
        "2. repository secret に登録する" \
        "" \
        "## 完了条件" \
        "- [ ] API_KEY が repository secret に登録されている" \
        "" \
        "## 後続 issue" \
        "- 実装 issue（この issue に Blocked by で紐付く）"
}

# ---- --kind agent（既定）: executor: human マーカーの拒否 ----

@test "(5) --kind 省略（agent）+ 本文に executor: human + --dry-run -> exit 1 で拒否" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 実装計画" \
        "### フェーズ1" \
        "- executor: human" \
        "- タスク: API キーを発行する" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"executor: human"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(6) --kind agent + 本文に executor: human（非 dry-run）-> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "- 担当: backend / executor:  human" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 1 ]
    [[ "$output" == *"executor: human"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(7) --kind agent + executor: agent のみ -> 起票する" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "- executor: agent" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 0 ]
    [[ "$output" == *"https://github.com/acme/app/issues/50"* ]]
    grep -q "$CREATE_RE" "$GH_LOG"
    ! grep -q 'human-task' "$GH_LOG"
}

# ---- --kind human: 手順 / 完了条件 の必須と human-task ラベル ----

@test "(8) --kind human + ## 手順 なし -> exit 1" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 背景" \
        "- foo" \
        "## 完了条件" \
        "- [ ] done"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"## 手順"* ]]
}

@test "(9) --kind human + ## 完了条件 なし（受け入れ基準のみ）-> exit 1" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 手順" \
        "1. foo" \
        "## 受け入れ基準" \
        "- [ ] done"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"## 完了条件"* ]]
}

@test "(10) --kind human + ## 完了条件 が checkbox でない（ac-lint t2）-> exit 1" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 手順" \
        "1. foo" \
        "## 完了条件" \
        "- done"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"checkbox"* ]]
}

@test "(11) --kind human + 手順・完了条件あり + --dry-run -> human-task ラベル付きの起票コマンドを組み立てる" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_human_body "$BODY"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --labels ops --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Command: gh api --method POST 'repos/{owner}/{repo}/issues' --input '<payload.json>'"* ]]
    [[ "$output" == *'Payload: {"title": "Test", "body": "<body file>", "labels": ["ops", "human-task"]}'* ]]
    [[ "$output" == *"Label command: gh api --method POST 'repos/{owner}/{repo}/labels' -f name=human-task"* ]]
}

@test "(12) --kind human（非 dry-run）-> human-task ラベルを作成してから human-task 付きで起票" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_human_body "$BODY"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app

    [ "$status" -eq 0 ]
    [[ "$output" == *"https://github.com/acme/app/issues/50"* ]]
    label_line="$(grep -n '^api --method POST repos/acme/app/labels -f name=human-task' "$GH_LOG" | cut -d: -f1)"
    create_line="$(grep -n "$CREATE_RE" "$GH_LOG" | cut -d: -f1)"
    [ -n "$label_line" ] && [ -n "$create_line" ]
    [ "$label_line" -lt "$create_line" ]
    grep -q '^api repos/acme/app/labels/human-task$' "$GH_LOG"
    grep -q '^api --method POST repos/acme/app/issues --input ' "$GH_LOG"
    [ "$(jq -c '.labels' "$SENT_PAYLOAD")" = '["human-task"]' ]
}

@test "(12b) --kind human で human-task ラベルが既に在る -> ラベルを作らずに起票" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_human_body "$BODY"

    GH_STUB_LABEL_EXISTS=1 run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 0 ]
    ! grep -q '^api --method POST [^ ]*/labels' "$GH_LOG"
    grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(13) --kind human でラベル作成に失敗 -> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_human_body "$BODY"

    GH_STUB_LABEL_EXIT=1 run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 1 ]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

# ---- REST だけで起票する（gh issue create / gh auth status は cloud session で失敗する）----

@test "(13b) 非 dry-run の起票は gh api（REST）だけを呼び、labels・assignees・milestone 番号を JSON で渡す" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"
    export GH_STUB_MILESTONES="$BATS_TEST_TMPDIR/milestones.json"
    echo '[{"number": 3, "title": "v1"}, {"number": 7, "title": "v2"}]' >"$GH_STUB_MILESTONES"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app \
        --labels bug,ops --assignees alice --milestone v2

    [ "$status" -eq 0 ]
    ! grep -vq '^api ' "$GH_LOG"
    [ "$(jq -c '{labels, assignees, milestone}' "$SENT_PAYLOAD")" = '{"labels":["bug","ops"],"assignees":["alice"],"milestone":7}' ]
    diff "$BODY" "$SENT_BODY"
}

@test "(13c) --milestone の名前が無い -> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"
    export GH_STUB_MILESTONES="$BATS_TEST_TMPDIR/milestones.json"
    echo '[{"number": 3, "title": "v1"}]' >"$GH_STUB_MILESTONES"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --milestone v9

    [ "$status" -eq 1 ]
    [[ "$output" == *"milestone 'v9' が見つからない"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

# ---- --blocked-by ----

@test "(14) --blocked-by 12,13 + --dry-run -> 本文先頭に Blocked by 行を追記し、依存登録コマンドを表示する" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12,13 --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Blocked by #12: gh api --method POST 'repos/{owner}/{repo}/issues/<new>/dependencies/blocked_by'"* ]]
    [[ "$output" == *"Body preview (first 20 lines):"$'\n'"Blocked by #12"$'\n'"Blocked by #13"$'\n'* ]]
    # 元の body file は書き換えない
    ! grep -q 'Blocked by' "$BODY"
}

@test "(15) 本文に Blocked by #12 が既にある -> 重複して追記しない" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 背景" \
        "- Blocked by #12" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12 --dry-run

    [ "$status" -eq 0 ]
    [ "$(printf '%s\n' "$output" | grep -c 'Blocked by #12$')" -eq 1 ]
    [[ "$output" != *"Blocked by 行を先頭に追記"* ]]
}

@test "(16) --blocked-by 12（非 dry-run）-> 存在確認 → 起票 → dependencies API で依存登録、本文に Blocked by #12" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    GH_STUB_NEW_ISSUE=77 run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12

    [ "$status" -eq 0 ]
    [[ "$output" == *"https://github.com/acme/app/issues/77"* ]]
    lookup_line="$(grep -n '^api repos/{owner}/{repo}/issues/12$' "$GH_LOG" | cut -d: -f1)"
    create_line="$(grep -n "$CREATE_RE" "$GH_LOG" | cut -d: -f1)"
    dep_line="$(grep -n '^api --method POST repos/{owner}/{repo}/issues/77/dependencies/blocked_by -F issue_id=9012$' "$GH_LOG" | cut -d: -f1)"
    [ -n "$lookup_line" ] && [ -n "$create_line" ] && [ -n "$dep_line" ]
    [ "$lookup_line" -lt "$create_line" ]
    [ "$create_line" -lt "$dep_line" ]
    head -1 "$SENT_BODY" | grep -qx 'Blocked by #12'
}

@test "(17) --blocked-by の issue が存在しない -> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    GH_STUB_MISSING=12 run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12

    [ "$status" -eq 1 ]
    [[ "$output" == *"#12"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(18) 依存登録に失敗 -> 非 0 終了し、issue URL と手動登録コマンドを出力する" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    GH_STUB_NEW_ISSUE=77 GH_STUB_DEP_FAIL="HTTP 404: dependencies not available" \
        run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12 --repo acme/app

    [ "$status" -ne 0 ]
    [[ "$output" == *"https://github.com/acme/app/issues/77"* ]]
    [[ "$output" == *"dependencies not available"* ]]
    [[ "$output" == *"手動登録: gh api --method POST repos/acme/app/issues/77/dependencies/blocked_by -F issue_id=9012"* ]]
}

@test "(19) --blocked-by に数値以外 -> exit 1" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12,abc --dry-run

    [ "$status" -eq 1 ]
    [[ "$output" == *"--blocked-by"* ]]
}

# ---- --kind agent: ## 変更対象パス の必須（--kind human は要求しない）----

# write_paths_body <file> <変更対象パス節の行...>: 変更対象パス節だけを差し替えた agent 本文
write_paths_body() {
    local out="$1"
    shift
    write_body "$out" \
        "## 背景" \
        "- 目的: foo" \
        "" \
        "$@" \
        "" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"
}

@test "(20) --kind agent + ## 変更対象パス なし + --dry-run -> exit 1、理由を stderr に出す" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 背景" \
        "- 目的: foo" \
        "" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"## 変更対象パス"*"見出しが無い"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(21) --kind agent + ## 変更対象パス のエントリ 0 件 + --dry-run -> exit 1、理由を stderr に出す" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_paths_body "$BODY" \
        "## 変更対象パス" \
        "（未定）"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"エントリが無い"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(22) --kind agent + エントリが / 始まり + --dry-run -> exit 1、理由を stderr に出す" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_paths_body "$BODY" \
        "## 変更対象パス" \
        "- src/ok.py" \
        "- /etc/passwd"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *'`/` 始まり'*"/etc/passwd"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(23) --kind agent + エントリが .. セグメントを含む + --dry-run -> exit 1、理由を stderr に出す" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_paths_body "$BODY" \
        "## 変更対象パス" \
        "- src/../../other-repo/x.py"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *'`..` セグメント'*"src/../../other-repo/x.py"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(24) --kind agent + 変更対象パス欄なし（非 dry-run）-> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 背景" \
        "- 目的: foo" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"## 変更対象パス"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(25) --kind agent + 相対パスと glob のエントリ（.. を名前に含むだけのものも可）+ --dry-run -> exit 0" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_paths_body "$BODY" \
        "## 変更対象パス" \
        "- plugins/dev-flow/git-issue/scripts/create_issue.py" \
        "- plugins/dev-flow/git-issue/references/*" \
        "- docs/a..b.md" \
        "" \
        "## テスト戦略" \
        "- /absolute/path/in/another/section"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(26) --kind human は ## 変更対象パス を要求しない" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_human_body "$BODY"
    ! grep -q '変更対象パス' "$BODY"

    run python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

# ---- --kind agent: AC 節と閉じたコードフェンスの中身を除いた本文の 4000 字上限（AC 節の境界は analyze-issue.sh と同じ）----

# repeat_char <char> <n>: <char> を n 個並べる
repeat_char() {
    local pad
    pad="$(printf '%*s' "$2" '')"
    printf '%s' "${pad// /$1}"
}

# write_scope_body <file> <pad 字数>: AC 節を除いた字数が 31 + <pad 字数> になる agent 本文
#   "## 変更対象パス\n- src/foo.py\n\n## ゴール\n" = 31 字。AC 節（見出しと項目）と末尾改行は数えない
write_scope_body() {
    write_body "$1" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## ゴール" \
        "$(repeat_char あ "$2")"
}

@test "(27) --kind agent + AC 節を除いて 4000 字ちょうど（マルチバイト）+ --dry-run -> exit 0" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_scope_body "$BODY" 3969

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(28) --kind agent + AC 節を除いて 4001 字 + --dry-run -> exit 1、超過字数と書き直しの指示を stderr に出す" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_scope_body "$BODY" 3970

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"（AC 節と閉じたコードフェンスの中身を除く）が 4001 字"*"上限 4000 字を 1 字超えている"* ]]
    [[ "$stderr" == *"4000 字は本文の文章をゴールと境界条件に絞るための上限"*"閉じていないフェンスの中身は文章として数える"* ]]
    [[ "$stderr" == *"要点を絞って書き直す"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(29) --blocked-by が先頭に足す行も字数に入る（4000 字ちょうど + Blocked by #12 -> exit 1）" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_scope_body "$BODY" 3969

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --blocked-by 12 --dry-run

    [ "$status" -eq 1 ]
    # "Blocked by #12\n\n" の 16 字が加わる
    [[ "$stderr" == *"を除く）が 4016 字"* ]]
}

@test "(30) 4000 字超の本文（非 dry-run）-> exit 1、起票しない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_scope_body "$BODY" 3970

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"4001 字"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(31) 字数は同じ本文の analyze-issue.sh の scope_total_chars から閉じたフェンスの中身を引いた値になる（AC 節の境界・マルチバイト）" {
    command -v jq >/dev/null || skip "jq not available"
    use_gh_stub
    ANALYZE="$SKILLS_REPO/dev-flow/scripts/analyze-issue.sh"
    BODY="$BATS_TEST_TMPDIR/body.md"
    FENCED="# フェンス内のコメントは見出しではない"
    write_body "$BODY" \
        "## ゴール" \
        "  日本語のゴールと末尾の空白  " \
        '```bash' \
        "$FENCED" \
        '```' \
        "## 受け入れ基準（Acceptance Criteria）" \
        "- [ ] AC-1 foo" \
        "~~~" \
        "## フェンス内の見出しは AC 節を閉じない" \
        "~~~" \
        "- [ ] AC-2 bar" \
        "### 受け入れ基準の補足" \
        "補足は AC 節に入らない（最初の AC 見出しだけを除く）" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "####### 7 個の # は見出しではない" \
        "$(repeat_char い 4100)" \
        "" \
        ""
    jq -n --rawfile body "$BODY" \
        '{title: "feat: x", state: "open", body: $body, labels: [], assignees: [], milestone: null, comments: [], author: {login: "a"}}' \
        >"$BATS_TEST_TMPDIR/issue.json"
    export GH_STUB_ISSUE_JSON="$BATS_TEST_TMPDIR/issue.json"

    scope_total="$("$ANALYZE" 1 --contract | jq -r '.scope_total_chars')"
    # フェンスの中身の 1 行とその改行
    expected="$((scope_total - $(jq -rn --arg s "$FENCED" '$s | length') - 1))"
    [ "$expected" -gt 4000 ]

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が ${expected} 字"* ]]
}

# ---- --kind agent: dev-flow が人手扱いにする AC（_lib/ac-actor.mjs の classifyAcActor / mixedScopeAcReasons）----
# fixture の AC 文言は _lib/ac-actor.test.mjs の該当例から取る

# write_ac_body <file> <AC 本文...>: AC 節の checkbox を差し替えた agent 本文
write_ac_body() {
    local out="$1"
    shift
    local items=() ac
    for ac in "$@"; do
        items+=("- [ ] $ac")
    done
    write_body "$out" \
        "## ゴール" \
        "- foo" \
        "" \
        "## 受け入れ基準" \
        "${items[@]}" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py"
}

HUMAN_SPLIT_HINT='人の作業は `--kind human` で別 issue に切り出して先に起票し、この issue は `--blocked-by` で紐付けよ'

@test "(32) --kind agent + （人手）の明示マーカーで human になる AC + --dry-run -> exit 1、AC 番号・本文と切り出しの指示を stderr に出す" {
    command -v node >/dev/null || skip "node not available"
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "AC-1 foo" "Cloud Run の設定値を確認する(人手)"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"AC-2「Cloud Run の設定値を確認する(人手)」"* ]]
    [[ "$stderr" != *"AC-1「"* ]]
    [[ "$stderr" == *"$HUMAN_SPLIT_HINT"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(33) --kind agent + 環境（本番環境）の指定で human になる AC + --dry-run -> exit 1" {
    command -v node >/dev/null || skip "node not available"
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "本番環境の worker 数を 4 に変更する"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"AC-1「本番環境の worker 数を 4 に変更する」"* ]]
    [[ "$stderr" == *"$HUMAN_SPLIT_HINT"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(34) --kind agent + repo 内外が混ざった（classifyAcScope が mixed の）AC + --dry-run -> exit 1、mixedScopeAcReasons の理由をそのまま出す" {
    command -v node >/dev/null || skip "node not available"
    command -v jq >/dev/null || skip "jq not available"
    MIXED_AC='古い skill を参照するテスト・README・rules を削除し、dotfiles の excludedCommands から dev-flow-doctor を外す'
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "$MIXED_AC"
    expected="$(jq -cn --arg ac "$MIXED_AC" '[$ac]' | node "$SKILLS_REPO/_lib/scripts/ac-actor-classify.mjs" --repo acme/app | jq -r '.mixed_reasons[0]')"
    [[ "$expected" == "AC-1「${MIXED_AC}」は repo 内の作業と repo 外の作業（dotfiles / excludedCommands）が混ざっている"* ]]

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"$expected"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

@test "(35) --kind agent + repo 内のファイルとテストだけを書いた AC + --dry-run -> exit 0" {
    command -v node >/dev/null || skip "node not available"
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "plugins/dev-flow/git-issue/scripts/create_issue.py の検査を直し、create_issue.bats にテストを足す"

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(36) --kind agent + inline code の中で（人手）を識別子として引用しているだけの AC + --dry-run -> exit 0" {
    command -v node >/dev/null || skip "node not available"
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" '`（人手）` と書かれた AC だけが未達の場合は、差し戻さずに HOLD（人手待ち）になる'

    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(37) --kind human は ## 完了条件 に人手の項目があっても拒否しない" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_body "$BODY" \
        "## 手順" \
        "1. 本番環境の管理画面で API キーを発行する" \
        "" \
        "## 完了条件" \
        "- [ ] 本番環境の worker 数を 4 に変更する" \
        "- [ ] Cloud Run の設定値を確認する(人手)"

    run --separate-stderr python3 "$SCRIPT" --kind human --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(38) --repo 省略時は origin の owner/name を判定に渡す（対象 repo 自身が持つ dotfiles の目印は repo 外に数えない）" {
    command -v node >/dev/null || skip "node not available"
    command -v git >/dev/null || skip "git not available"
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "claude-code/settings.json の excludedCommands に bare 名を足し、bats テストを足す"
    REPO_DIR="$BATS_TEST_TMPDIR/dotfiles"
    git init -q "$REPO_DIR"
    git -C "$REPO_DIR" remote add origin git@github.com:acme/dotfiles.git

    cd "$REPO_DIR"
    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 0 ]

    # 他 repo を対象にすると、同じ AC は repo 内外の混在で拒否される
    run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run
    [ "$status" -eq 1 ]
    [[ "$stderr" == *"repo 内の作業と repo 外の作業"* ]]
}

# node stub: ac-actor-classify.mjs の代わりに NODE_STUB_MODE の応答を返す
#   fail -> exit 1 / garbage -> JSON でない出力 / human -> 全 AC を human と返す
use_node_stub() {
    local bin="$BATS_TEST_TMPDIR/nodebin"
    mkdir -p "$bin"
    cat >"$bin/node" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
case "$NODE_STUB_MODE" in
    fail) echo "boom" >&2; exit 1 ;;
    garbage) echo "not json"; exit 0 ;;
    human) echo '{"actors":["human"],"mixed_reasons":[]}'; exit 0 ;;
esac
exit 2
STUB
    chmod +x "$bin/node"
    export PATH="$bin:$PATH"
}

@test "(39) 判定は ac-actor-classify.mjs の結果で決まる（CLI が human と返せば正規表現に当たらない AC でも拒否する）" {
    use_node_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "AC-1 foo"

    NODE_STUB_MODE=human run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"AC-1「AC-1 foo」"* ]]
}

@test "(40) ac-actor-classify.mjs が非 0 終了 -> exit 1、起票しない" {
    use_gh_stub
    use_node_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "AC-1 foo"

    NODE_STUB_MODE=fail run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"ac-actor-classify.mjs"*"exit 1"*"起票しない"*"boom"* ]]
    ! grep -q "$CREATE_RE" "$GH_LOG"
}

@test "(41) ac-actor-classify.mjs の出力が JSON として読めない -> --dry-run でも exit 1" {
    use_node_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_body "$BODY" "AC-1 foo"

    NODE_STUB_MODE=garbage run --separate-stderr python3 "$SCRIPT" --kind agent --title-file "$TITLE_FILE" --body-file "$BODY" --repo acme/app --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"JSON として読めない"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

# ---- --kind agent: 字数検査はコードフェンスの外の文章だけを見る ----

# write_fenced_body <file> <pad 字数>: 閉じたフェンスを 3 つの節に持つ agent 本文。フェンスの中身は各 5000 字で、
#   中身を除いた字数は 95 + <pad 字数>（write_scope_body の 31 字 + 節の見出し・空行・フェンス行の 64 字）
write_fenced_body() {
    local content
    content="$(repeat_char ん 5000)"
    write_body "$1" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## ゴール" \
        "$(repeat_char あ "$2")" \
        "" \
        "## 完成イメージ" \
        '```html' \
        "$content" \
        '```' \
        "" \
        "## 制約・取らないこと" \
        '~~~json' \
        "$content" \
        '~~~' \
        "" \
        "## なぜ" \
        '```' \
        "$content" \
        '```'
}

@test "(42) 閉じたフェンスの中身はどの節でも言語を問わず数えない。それを除いて 4000 字ちょうど + --dry-run -> exit 0" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_fenced_body "$BODY" 3905

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
}

@test "(43) 閉じたフェンスの中身を除いて 4001 字（フェンスの外の文章は数える）+ --dry-run -> exit 1" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_fenced_body "$BODY" 3906

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が 4001 字"*"上限 4000 字を 1 字超えている"* ]]
    [[ "$output" != *"Dry run: issue will not be created."* ]]
}

# write_trailing_fence_body <file> <fence の後ろの行...>: "## ゴール\n" までの 31 字に続けて行を並べた agent 本文
write_trailing_fence_body() {
    local out="$1"
    shift
    write_body "$out" \
        "## 受け入れ基準" \
        "- [ ] AC-1 foo" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## ゴール" \
        "$@"
}

@test "(44) 閉じていないフェンスの中身は数える（31 + 開始行 8 字 + 中身 3961 字 = 4000 字は exit 0、1 字増やすと exit 1）" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_trailing_fence_body "$BODY" '```html' "$(repeat_char ん 3961)"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 0 ]

    write_trailing_fence_body "$BODY" '```html' "$(repeat_char ん 3962)"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が 4001 字"* ]]
}

@test "(45) 閉じたフェンスの後ろで閉じ忘れたフェンスは、後ろのフェンスの中身だけを数える" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_trailing_fence_body "$BODY" \
        '```' "$(repeat_char ん 5000)" '```' \
        '```' "$(repeat_char ん 5000)"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    # 31 + "```\n" 4 + "```\n" 4 + "```\n" 4 + 5000
    [[ "$stderr" == *"を除く）が 5043 字"* ]]
}

@test "(46) 別の文字・短いフェンス・info string 付きの行ではフェンスは閉じず、中身を数える" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    # 31 + 開始行 5 + "~~~\n" 4 + "```\n" 4 + "````html\n" 9 + 5000
    write_trailing_fence_body "$BODY" \
        '````' \
        '~~~' \
        '```' \
        '````html' \
        "$(repeat_char ん 5000)"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が 5053 字"* ]]
}

@test "(47) フェンスの中の短いフェンス行と別の文字のフェンス行は中身のまま数えない（長い閉じ行で閉じる）" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_trailing_fence_body "$BODY" \
        '````markdown' \
        '```html' \
        "$(repeat_char ん 5000)" \
        '```' \
        '~~~' \
        '`````'

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 0 ]
}

@test "(48) 4 字下げの行と行内コードの行はフェンスにならず、続く行を数える" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_trailing_fence_body "$BODY" \
        '    ```' \
        "$(repeat_char ん 2000)" \
        '    ```' \
        '``` code ``` です' \
        "$(repeat_char ん 2000)" \
        '``` code ``` です'

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run

    [ "$status" -eq 1 ]
    # 31 + (8 + 2001) + 8 + 16 + 2001 + 15
    [[ "$stderr" == *"を除く）が 4080 字"* ]]
}

@test "(49) --help の --kind は字数検査の対象（AC 節と閉じたフェンスの中身を除く、閉じていないフェンスは数える）を説明する" {
    COLUMNS=400 run python3 "$SCRIPT" --help

    [ "$status" -eq 0 ]
    [[ "$output" == *"caps the body prose at 4000 chars, not counting the AC section or the contents of closed code fences; the contents of an unclosed fence count"* ]]
}

# ---- タイトルは --title-file だけで受ける（finding 由来の文字列をコマンド文字列に書かせない）----

@test "(50) \$(…)・二重引用符・バッククォートを含むタイトルを --title-file で渡す -> シェルに評価されず、起票の JSON の title にそのまま入る" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"
    MARKER="$BATS_TEST_TMPDIR/marker"
    title='fix: $(touch '"$MARKER"') と "quoted" と `touch '"$MARKER"'`'
    printf '  %s  \n' "$title" >"$TITLE_FILE"

    run python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -eq 0 ]
    [ ! -e "$MARKER" ]
    [ "$(cat "$SENT_TITLE")" = "$title" ]
}

@test "(51) 空（空白と改行だけ）のタイトルファイル -> exit 1、gh を呼ばない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"
    printf ' \n\n' >"$TITLE_FILE"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -ne 0 ]
    [[ "$stderr" == *"title file が空"* ]]
    [ ! -s "$GH_LOG" ]
}

@test "(52) 2 行のタイトルファイル -> exit 1、gh を呼ばない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"
    printf 'line 1\nline 2\n' >"$TITLE_FILE"

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY"

    [ "$status" -ne 0 ]
    [[ "$stderr" == *"2 行以上"* ]]
    [ ! -s "$GH_LOG" ]
}

@test "(53) 読めないタイトルファイル（存在しない）-> exit 1、gh を呼ばない" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    run --separate-stderr python3 "$SCRIPT" --title-file "$BATS_TEST_TMPDIR/missing.txt" --body-file "$BODY"

    [ "$status" -ne 0 ]
    [[ "$stderr" == *"title file を読めない"* ]]
    [ ! -s "$GH_LOG" ]
}

@test "(54) --title は受け付けない（--title-file の省略形としても通らない）-> argparse のエラーで exit 2" {
    use_gh_stub
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_agent_body "$BODY"

    run --separate-stderr python3 "$SCRIPT" --title "Test" --body-file "$BODY"
    [ "$status" -eq 2 ]
    [[ "$stderr" == *"--title"* ]]

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --title "Test" --body-file "$BODY"
    [ "$status" -eq 2 ]
    [[ "$stderr" == *"unrecognized arguments: --title Test"* ]]
    [ ! -s "$GH_LOG" ]
}

# ---- --kind agent: issue-template.md の AC 早見表と ## 見取り図 は 4000 字に数えない ----

# write_ac_table_body <file> <pad 字数>: AC の checkbox の直後に見出しを挟まず AC 早見表（各行 3000 字超）を置いた agent 本文。
#   早見表は AC 節に入るので、字数は write_scope_body と同じ 31 + <pad 字数>
write_ac_table_body() {
    local cell
    cell="$(repeat_char ん 3000)"
    write_body "$1" \
        "## 受け入れ基準（Acceptance Criteria）" \
        "- [ ] AC-1 foo" \
        "- [ ] AC-2 bar" \
        "" \
        "AC 早見表（要旨は上の AC が正）:" \
        "" \
        "| AC | 一言で | 何で確かめるか |" \
        "|---|---|---|" \
        "| 1 | $cell | create_issue.bats |" \
        "| 2 | $cell | create_issue.bats |" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## ゴール" \
        "$(repeat_char あ "$2")"
}

@test "(55) AC の checkbox の直後の AC 早見表は ac-lint の t1 を変えず、表の文字は 4000 字に数えない" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_ac_table_body "$BODY" 3969

    run "$SKILLS_REPO/_lib/scripts/ac-lint.sh" "$BODY"
    [ "$status" -eq 0 ]
    [[ "$output" == *'"verdict":"t1"'*'"checkbox_count":2,"bullet_count":0'* ]]

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]
    [[ "$stderr" != *"Warning"* ]]

    # 早見表の外の文章を 1 字増やすと 4001 字（表の 6000 字超は数に入っていない）
    write_ac_table_body "$BODY" 3970

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が 4001 字"* ]]
}

# write_overview_body <file> <pad 字数>: ## 見取り図 に閉じた ```mermaid フェンス（中身 5000 字超）を置いた agent 本文。
#   字数は 31 + <pad 字数> + "\n\n## 見取り図\n\n```mermaid\n```" の 25 字
write_overview_body() {
    local label
    label="$(repeat_char ん 2500)"
    write_body "$1" \
        "## 受け入れ基準（Acceptance Criteria）" \
        "- [ ] AC-1 foo" \
        "" \
        "## 変更対象パス" \
        "- src/foo.py" \
        "" \
        "## ゴール" \
        "$(repeat_char あ "$2")" \
        "" \
        "## 見取り図" \
        "" \
        '```mermaid' \
        "flowchart LR" \
        "  subgraph before" \
        "    A1[$label] --> B1[x]" \
        "  end" \
        "  subgraph after" \
        "    A2[$label] --> B2[x]" \
        "  end" \
        '```'
}

@test "(56) ## 見取り図 の閉じた \`\`\`mermaid フェンスの中身は 4000 字に数えない" {
    BODY="$BATS_TEST_TMPDIR/body.md"
    write_overview_body "$BODY" 3944

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 0 ]
    [[ "$output" == *"Dry run: issue will not be created."* ]]

    # フェンスの外の文章を 1 字増やすと 4001 字（フェンスの中身の 5000 字超は数に入っていない）
    write_overview_body "$BODY" 3945

    run --separate-stderr python3 "$SCRIPT" --title-file "$TITLE_FILE" --body-file "$BODY" --dry-run
    [ "$status" -eq 1 ]
    [[ "$stderr" == *"を除く）が 4001 字"* ]]
}
