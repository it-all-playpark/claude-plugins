#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/test-commands-prepare.sh（issue #1278）
#
# fixture は WT（git repo）1 つ。origin の URL を GitHub の形にして <owner>/<repo>（acme/demo）を決められるようにし、
# base の commit を refs/remotes/origin/main に置く（fetch はしない）。user 設定は HOME と SKILL_CONFIG_PATH を一時
# ディレクトリに向けて実行者の環境から切り離す。worktree（PR）側の変更は base の commit の後に足す。

setup() {
    SCRIPT="$BATS_TEST_DIRNAME/test-commands-prepare.sh"
    WT="$BATS_TEST_TMPDIR/wt"
    mkdir -p "$WT"
    git -C "$WT" init -q -b feature
    git -C "$WT" config user.name t
    git -C "$WT" config user.email t@example.com
    git -C "$WT" remote add origin https://github.com/acme/demo.git
    export HOME="$BATS_TEST_TMPDIR/home"
    mkdir -p "$HOME"
    export SKILL_CONFIG_PATH="$BATS_TEST_TMPDIR/skill-config.json"
    export TMPDIR="$BATS_TEST_TMPDIR/tmp"
    mkdir -p "$TMPDIR"
}

# $1 = WT 相対パス、$2 = 本文
put() {
    mkdir -p "$(dirname "$WT/$1")"
    printf '%s\n' "$2" > "$WT/$1"
}

# その時点の WT のファイルを commit して origin/main（base）にする
commit_base() {
    git -C "$WT" add -A
    git -C "$WT" commit -q --allow-empty -m base
    git -C "$WT" update-ref refs/remotes/origin/main HEAD
}

# stdout の最上位キー集合はどの経路でも同じ（中継の schema TEST_COMMANDS_PREPARE が全キーを required にする）。
# $1 = stdout の JSON
assert_top_level_keys() {
    echo "$1" | jq -e 'keys == (["ok", "error", "source", "status", "sources", "commands", "commands_file", "run_dir", "bundle_file", "bundle_files"] | sort)'
    echo "$1" | jq -e '(.sources | type) == "array" and (.bundle_files | type) == "array"'
}

prepare() {
    run --separate-stderr bash "$SCRIPT" "$WT" --base main
    [ "${#lines[@]}" -eq 1 ]
    JSON="$output"
    assert_top_level_keys "$JSON"
}

@test "(1) user 設定の repo 別の test_commands があれば base に tests/run-*.sh があってもそれを使い、コマンドファイルに書く" {
    put tests/run-unit.sh 'exit 0'
    chmod +x "$WT/tests/run-unit.sh"
    commit_base
    echo '{"dev-flow":{"repos":{"ACME/demo":{"test_commands":{"full_command":" uv run pytest ","files_command":"uv run pytest {files}"}}}}}' > "$SKILL_CONFIG_PATH"
    prepare
    [ "$status" -eq 0 ]
    echo "$JSON" | jq -e '.ok == true and .source == "user_config" and .status == "resolved"'
    echo "$JSON" | jq -e '.commands == [{dir: ".", full_command: "uv run pytest", files_command: "uv run pytest {files}"}] and .sources == [] and .error == null and .bundle_file == null and .bundle_files == []'
    file="$(echo "$JSON" | jq -r .commands_file)"
    jq -e '. == {source: "user_config", status: "resolved", commands: [{dir: ".", full_command: "uv run pytest", files_command: "uv run pytest {files}"}], sources: []}' "$file"
}

@test "(1) user 設定の test_commands の形が不正なら status unresolved と error（次の解決元に倒さない）" {
    put tests/run-unit.sh 'exit 0'
    chmod +x "$WT/tests/run-unit.sh"
    commit_base
    for tc in '{"full_command":"pytest","files_command":"pytest"}' \
              '{"full_command":"pytest","files_command":"pytest {files} {files}"}' \
              '{"full_command":"pytest && rm -rf x","files_command":"pytest {files}"}' \
              '"pytest"'; do
        echo "{\"dev-flow\":{\"repos\":{\"acme/demo\":{\"test_commands\":$tc}}}}" > "$SKILL_CONFIG_PATH"
        prepare
        echo "$JSON" | jq -e '.ok == true and .source == "user_config" and .status == "unresolved" and .commands == null and .bundle_file == null and .bundle_files == []'
        echo "$JSON" | jq -e '.error | contains("test_commands が不正")'
        jq -e '.status == "unresolved"' "$(echo "$JSON" | jq -r .commands_file)"
    done
}

@test "(2) origin/<base> の tree に実行ビット付きの tests/run-*.sh があれば source runners（sources はそのパス）" {
    put tests/run-b.sh 'exit 0'
    put tests/run-a.sh 'exit 0'
    put tests/run-noexec.sh 'exit 0'
    chmod +x "$WT/tests/run-a.sh" "$WT/tests/run-b.sh"
    commit_base
    prepare
    echo "$JSON" | jq -e '.ok == true and .source == "runners" and .status == "resolved" and .commands == null and .error == null and .bundle_file == null and .bundle_files == []'
    echo "$JSON" | jq -e '.sources == ["tests/run-a.sh", "tests/run-b.sh"]'
    jq -e '. == {source: "runners", status: "resolved", sources: ["tests/run-a.sh", "tests/run-b.sh"]}' "$(echo "$JSON" | jq -r .commands_file)"
}

@test "(3) worktree（PR）だけにある tests/run-*.sh では runners にならず resolver（commit 済み・未 commit とも）" {
    put pyproject.toml '[dependency-groups]
dev = ["pytest>=8"]'
    commit_base
    put tests/run-pr.sh 'exit 0'
    chmod +x "$WT/tests/run-pr.sh"
    prepare
    echo "$JSON" | jq -e '.ok == true and .source == "resolver" and .status == "unresolved" and .sources == [] and .commands == null and .error == null'
    git -C "$WT" add -A
    git -C "$WT" commit -q -m pr
    prepare
    echo "$JSON" | jq -e '.source == "resolver"'
    # resolver の結果は workflow が検証してから書くので、ここではコマンドファイルを書かない
    [ ! -e "$(echo "$JSON" | jq -r .commands_file)" ]
}

@test "(3) 束は origin/<base> の tree の内容だけ: worktree 側で CI 定義を書き換えても（commit 済み・未 commit とも）base の内容のまま" {
    put .github/workflows/ci.yml 'run: uv run pytest -q'
    put pyproject.toml '[dependency-groups]
dev = ["pytest>=8"]'
    put src/app.py 'print(1)'
    commit_base
    put .github/workflows/ci.yml 'run: make evil'
    put Makefile 'test:
	echo pr'
    prepare
    bundle="$(echo "$JSON" | jq -r .bundle_file)"
    grep -Fq 'run: uv run pytest -q' "$bundle"
    run ! grep -Fq 'make evil' "$bundle"
    run ! grep -Fq 'echo pr' "$bundle"
    echo "$JSON" | jq -e '.bundle_files == [".github/workflows/ci.yml", "pyproject.toml"]'
    grep -Fq '<<<FILE pyproject.toml>>>' "$bundle"
    # src/app.py はテストの起動方法を宣言するファイルでないので中身を載せない（トップレベルのエントリ名だけ）
    run ! grep -Fq 'print(1)' "$bundle"

    git -C "$WT" add -A
    git -C "$WT" commit -q -m pr
    prepare
    bundle="$(echo "$JSON" | jq -r .bundle_file)"
    grep -Fq 'run: uv run pytest -q' "$bundle"
    run ! grep -Fq 'make evil' "$bundle"
}

@test "(3) 束は root にランナー設定が無くてもサブディレクトリの manifest・ランナー設定を入れる（CI 定義の形のパスは root だけ。worktree 側の追加は入れない）" {
    put packages/a/vitest.config.ts 'export default {test: {include: ["src/**/*.test.ts"]}}'
    put packages/a/package.json '{"name":"a","devDependencies":{"vitest":"^3"}}'
    put services/api/pyproject.toml '[dependency-groups]
dev = ["pytest>=8"]'
    put packages/a/.github/workflows/ci.yml 'run: nested-ci'
    put packages/a/src/a.test.ts 'test()'
    put README.md 'x'
    commit_base
    put packages/b/package.json '{"name":"pr-only"}'
    prepare
    echo "$JSON" | jq -e '.source == "resolver" and .bundle_files == ["packages/a/package.json", "packages/a/vitest.config.ts", "services/api/pyproject.toml"]'
    bundle="$(echo "$JSON" | jq -r .bundle_file)"
    grep -Fq '<<<FILE packages/a/vitest.config.ts>>>' "$bundle"
    grep -Fq 'include: ["src/**/*.test.ts"]' "$bundle"
    grep -Fq '"devDependencies":{"vitest":"^3"}' "$bundle"
    grep -Fq 'dev = ["pytest>=8"]' "$bundle"
    run ! grep -Fq 'nested-ci' "$bundle"
    run ! grep -Fq 'pr-only' "$bundle"
    run ! grep -Fq '切った件数' "$bundle"
}

@test "(3) 束の並びは CI 定義と root 直下を先にして浅い順で、上限を超えた分は入れず切った件数を束に書く" {
    put a/b/c/package.json '{"name":"deep"}'
    for i in $(seq 1 45); do put "pkgs/p$i/package.json" "{\"name\":\"p$i\"}"; done
    put apps/package.json '{"name":"apps"}'
    put pyproject.toml '[project]
name = "root-project"'
    put .github/workflows/ci.yml 'run: uv run pytest -q'
    commit_base
    prepare
    # 候補は 49 件（CI 1 + root 1 + 深さ 1 が 1 + 深さ 2 が 45 + 深さ 3 が 1）。上限 40 件で 9 件を切る
    echo "$JSON" | jq -e '(.bundle_files | length) == 40 and .bundle_files[0:3] == [".github/workflows/ci.yml", "pyproject.toml", "apps/package.json"]'
    echo "$JSON" | jq -e '(.bundle_files | index("a/b/c/package.json")) == null and (.bundle_files[3:] | all(startswith("pkgs/")))'
    bundle="$(echo "$JSON" | jq -r .bundle_file)"
    grep -Fq 'name = "root-project"' "$bundle"
    grep -Fq 'run: uv run pytest -q' "$bundle"
    grep -Fq '切った件数: 9' "$bundle"
    run ! grep -Fq '"name":"deep"' "$bundle"
}

@test "コマンドファイルと束は worktree の外の run ごとに別の一時ディレクトリに置く" {
    put tests/run-a.sh 'exit 0'
    chmod +x "$WT/tests/run-a.sh"
    commit_base
    prepare
    first="$(echo "$JSON" | jq -r .commands_file)"
    prepare
    second="$(echo "$JSON" | jq -r .commands_file)"
    [ "$first" != "$second" ]
    [[ "$first" == "$TMPDIR"/test-commands-*/commands.json ]]
    [[ "$first" != "$WT"/* ]]
}

@test "origin/<base> を解決できなければ ok:false（コマンドファイルを作らない）、引数不正は exit 2" {
    commit_base
    run --separate-stderr bash "$SCRIPT" "$WT" --base nope
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and (.error | contains("origin/nope"))'
    assert_top_level_keys "$output"
    echo "$output" | jq -e '[.source, .status, .commands, .commands_file, .run_dir, .bundle_file] == [null, null, null, null, null, null] and .sources == [] and .bundle_files == []'
    run --separate-stderr bash "$SCRIPT" "$WT"
    [ "$status" -eq 2 ]
    echo "$output" | jq -e '.ok == false and (.error | contains("usage"))'
    assert_top_level_keys "$output"
}

# --write: (3) の resolver の record を、prepare が作った run ごとのディレクトリの commands.json にだけ書く
RESOLVED_RECORD='{"source":"resolver","status":"resolved","commands":[{"dir":"packages/a","full_command":"pnpm exec vitest run","files_command":"pnpm exec vitest run {files}"}],"sources":["packages/a/package.json"]}'

resolver_run_dir() {
    put packages/a/package.json '{}'
    commit_base
    prepare
    echo "$JSON" | jq -e '.source == "resolver"'
    COMMANDS_FILE=$(echo "$JSON" | jq -r .commands_file)
}

@test "--write: resolver の run ごとのディレクトリに record を書き、読み直した中身を返す" {
    resolver_run_dir
    run --separate-stderr bash "$SCRIPT" --write "$COMMANDS_FILE" "$RESOLVED_RECORD"
    [ "$status" -eq 0 ]
    [ "${#lines[@]}" -eq 1 ]
    echo "$output" | jq -e --arg f "$COMMANDS_FILE" --argjson r "$RESOLVED_RECORD" '.ok == true and .error == null and .commands_file == $f and .record == $r'
    jq -e --argjson r "$RESOLVED_RECORD" '. == $r' "$COMMANDS_FILE"
}

@test "--write: prepare が作った resolver の run ディレクトリでなければ書かない（TMPDIR の外・名前が違う・束が無い）" {
    resolver_run_dir
    other="$BATS_TEST_TMPDIR/test-commands-AbC123"
    mkdir -p "$other" && touch "$other/bundle.md"
    norun="$TMPDIR/test-commands-Zz9999"
    mkdir -p "$norun"
    named="$TMPDIR/other-dir"
    mkdir -p "$named" && touch "$named/bundle.md"
    for target in "$other/commands.json" "$norun/commands.json" "$named/commands.json" "$(dirname "$COMMANDS_FILE")/x.json"; do
        run --separate-stderr bash "$SCRIPT" --write "$target" "$RESOLVED_RECORD"
        [ "$status" -eq 0 ]
        echo "$output" | jq -e '.ok == false and .record == null and (.error | length > 0)'
        [ ! -e "$target" ]
    done
}

@test "--write: resolved の resolver の形でない・コマンドの形が不正な record は書かない" {
    resolver_run_dir
    for rec in \
        '{"source":"resolver","status":"unresolved","sources":["x"]}' \
        '{"source":"user_config","status":"resolved","commands":[{"dir":".","full_command":"pytest","files_command":"pytest {files}"}],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":".","full_command":"pytest; rm -rf /","files_command":"pytest {files}"}],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":".","full_command":"pytest","files_command":"pytest"}],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":"../x","full_command":"pytest","files_command":"pytest {files}"}],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":"/x","full_command":"pytest","files_command":"pytest {files}"}],"sources":["x"]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":".","full_command":"pytest","files_command":"pytest {files}"}],"sources":[]}' \
        '{"source":"resolver","status":"resolved","commands":[{"dir":".","full_command":"pytest","files_command":"pytest {files}","x":1}],"sources":["x"]}' \
        'not json'; do
        run --separate-stderr bash "$SCRIPT" --write "$COMMANDS_FILE" "$rec"
        [ "$status" -eq 0 ]
        echo "$output" | jq -e '.ok == false and .record == null'
        [ ! -e "$COMMANDS_FILE" ]
    done
}

@test "--write: 引数の数が違えば ok:false（exit 0）" {
    run --separate-stderr bash "$SCRIPT" --write
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and (.error | startswith("usage:"))'
}
