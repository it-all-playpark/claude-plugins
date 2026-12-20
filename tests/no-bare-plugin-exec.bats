#!/usr/bin/env bats
# no-bare-plugin-exec.bats - plugin の実行物（plugins/<plugin>/libexec/<name>）の名前が、workflow の prompt・agent・
# SKILL.md・script の実行位置（コマンドの先頭）に bare のまま残っていないことを確かめる。
#
# 実行物は PATH に載らないので、bare 名のコマンドは command not found になる。実行させる文は plugin の場所からの
# 絶対パス（workflow は <plugin_root>/libexec/<name>、SKILL.md・agent は ${CLAUDE_PLUGIN_ROOT}/libexec/<name>）で書く。
# 見る位置と対象外（人が読む README・テスト・名前だけの言及）は tools/bare-plugin-exec-scan.mjs の先頭に書いてある。

bats_require_minimum_version 1.5.0

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
    SCAN="$REPO_ROOT/tools/bare-plugin-exec-scan.mjs"
}

@test "plugins/ に、実行位置に bare のまま書かれた libexec の名前が無い" {
    run --separate-stderr node "$SCAN" --root "$REPO_ROOT"
    echo "$output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

# fixture の plugin p は libexec に my-tool と other-tool を持つ
make_fixture() {
    F="$BATS_TEST_TMPDIR/repo"
    mkdir -p "$F/plugins/p/libexec" "$F/plugins/p/skill/references" "$F/plugins/p/agents" \
        "$F/plugins/p/_lib/test-helpers" "$F/plugins/p/scripts" "$F/plugins/p/.claude/workflows"
    printf '#!/usr/bin/env bash\nexec bash "$(dirname "$0")/../scripts/my-tool.sh" "$@"\n' > "$F/plugins/p/libexec/my-tool"
    printf '#!/usr/bin/env bash\nexec bash "$(dirname "$0")/../scripts/other-tool.sh" "$@"\n' > "$F/plugins/p/libexec/other-tool"
}

@test "fixture: 絶対パスの実行・名前だけの言及・コメント・README・テストは通す" {
    make_fixture
    cat > "$F/plugins/p/skill/SKILL.md" <<'EOF'
---
name: skill
description: runs `my-tool --flag` for the user
---
`${CLAUDE_PLUGIN_ROOT}/libexec/my-tool --flag` を実行する。`my-tool` は結果を JSON で出す。

```bash
${CLAUDE_PLUGIN_ROOT}/libexec/other-tool collect --out dir
```
EOF
    printf '%s\n' '`<plugin_root>/libexec/my-tool start <WT>` → `wait <WT>`' > "$F/plugins/p/skill/references/flow.md"
    printf '%s\n' '`my-tool --flag` をターミナルで実行する' > "$F/plugins/p/README.md"
    cat > "$F/plugins/p/_lib/prompt.mjs" <<'EOF'
// `my-tool start` の stdout を返す
export const prompt = (pluginRoot, wt) => `次を実行せよ:\n${pluginRoot}/libexec/my-tool start ${wt}`;
export const note = `my-tool の結果を返す`;
EOF
    printf '%s\n' 'const p = `\nmy-tool start /tmp/wt`;' > "$F/plugins/p/_lib/prompt.test.mjs"
    printf '%s\n' 'my-tool start' > "$F/plugins/p/_lib/test-helpers/stub.sh"
    cat > "$F/plugins/p/scripts/my-tool.sh" <<'EOF'
#!/usr/bin/env bash
# other-tool commit の結果を読む
out="$("$SCRIPT_DIR/../libexec/other-tool" commit "$1")"
EOF

    run --separate-stderr node "$SCAN" --root "$F"
    echo "$output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "fixture: SKILL.md・agent・references・workflow の prompt・script の bare 名の実行を、場所を出して落とす" {
    make_fixture
    cat > "$F/plugins/p/skill/SKILL.md" <<'EOF'
---
name: skill
description: d
---
`my-tool --flag` を実行する。

```bash
other-tool collect --out dir
```
EOF
    printf '%s\n' '- push は `my-tool start <log>` で行う' > "$F/plugins/p/agents/runner.md"
    printf '%s\n' '`other-tool check <file>` で確かめる' > "$F/plugins/p/skill/references/flow.md"
    printf '%s\n' 'export const prompt = (wt) => `次を実行せよ:\nmy-tool start ${wt}`;' > "$F/plugins/p/_lib/prompt.mjs"
    printf '%s\n' 'const p = `手順 1: \`other-tool commit ${wt}\` を実行する`;' > "$F/plugins/p/.claude/workflows/flow.js"
    cat > "$F/plugins/p/scripts/my-tool.sh" <<'EOF'
#!/usr/bin/env bash
out="$(other-tool commit "$1")"
cd "$1" && my-tool start
EOF

    run --separate-stderr node "$SCAN" --root "$F"
    echo "$output"
    [ "$status" -eq 1 ]
    [[ "$output" == *"plugins/p/skill/SKILL.md:5:"* ]]
    [[ "$output" == *"plugins/p/skill/SKILL.md:8:"* ]]
    [[ "$output" == *"plugins/p/agents/runner.md:1:"* ]]
    [[ "$output" == *"plugins/p/skill/references/flow.md:1:"* ]]
    [[ "$output" == *"plugins/p/_lib/prompt.mjs:1:"* ]]
    [[ "$output" == *"plugins/p/.claude/workflows/flow.js:1:"* ]]
    [[ "$output" == *"plugins/p/scripts/my-tool.sh:2:"* ]]
    [[ "$output" == *"plugins/p/scripts/my-tool.sh:3:"* ]]
    [ "$(printf '%s\n' "$output" | wc -l | tr -d ' ')" = "8" ]
}

@test "fixture: symlink のファイル・ディレクトリは辿らず、リンク先の行を出力しない" {
    make_fixture
    outside="$BATS_TEST_TMPDIR/outside"
    mkdir -p "$outside/dir"
    printf '%s\n' 'my-tool SECRET' > "$outside/config"
    printf '%s\n' 'my-tool SECRET' > "$outside/dir/a.sh"
    ln -s "$outside/config" "$F/plugins/p/scripts/linked.sh"
    ln -s "$outside/dir" "$F/plugins/p/linked-dir"
    ln -s "$outside/dir" "$F/plugins/linked-plugin"

    run --separate-stderr node "$SCAN" --root "$F"
    echo "$output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}
