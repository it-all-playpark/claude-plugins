#!/usr/bin/env bats
# Invariant: 実行物の exec ラッパーは各 plugin の libexec/ に置く（top-level bin/ を持つ plugin は claude.ai の
# plugin 配布に載らない）。呼び出し側は plugin の場所からの絶対パス（<plugin_root>/libexec/<name>）で起動する。
#
# 分割後もラッパーは plugin 境界を跨がない: exec 行（dev-flow は 4 行目、他は 3 行目）の target は
# `$(dirname "$0")/../<target>` の 1 段の `../` のみで、target 文字列自体に
# `../` を含まない（含めば隣接 plugin へ越境することになる）。
#
# wrapper は working tree の実行ビットに依存させず `bash libexec/<name>` で
# 起動する（実行ビットの pin は git index mode の直接検査で行う）。

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
    TEST_TMP_DIRS=()
}

teardown() {
    for d in "${TEST_TMP_DIRS[@]:-}"; do
        if [ -n "$d" ]; then
            rm -rf "$d"
        fi
    done
    return 0
}

core_expected_names() {
    cat <<'EOF'
journal
EOF
}

devflow_expected_names() {
    cat <<'EOF'
ac-lint
analyze-issue
check-ci
ci-wait
conflict-autoresolve
cross-repo-artifacts
detect-and-install
detect-stack
dev-flow-prerun
dev-flow-ready-set
devflow-stage
diff-risk-classify
diff-triage
ensure-worktree-deps
issue-triage
journal
local-verify
merge-tier-facts
porcelain-verdict
pr-closes-check
pr-iterate-prerun
pr-push
pre-commit-hook
pre-push-hook
redgreen-verify
run-tests
security-review-codex-prep
security-review-codex-result
security-review-isolated
security-review-scope
test-commands-prepare
verify-snapshot
workflow-step
workspace-prebuild
worktree-diff-hash
worktree-teardown
EOF
}

skills_expected_names() {
    cat <<'EOF'
ga-analyzer-fetch
generate-thumbnail
gmail-cleanup
gmail-receipts
mem-triage
reply-watch-spec
repo-dashboard
skill-creator-init
sns-announce-check-length
sns-announce-extract-metadata
sns-announce-get-posting-time
sns-announce-load-config
EOF
}

# journal の実行対象は plugin で違う: core は正本、dev-flow は生成コピー（_lib/core/。tools/sync-core-copies.mjs）
target_for() {
    case "$1" in
        journal) [ "${2:-}" = dev-flow ] && echo "_lib/core/journal/scripts/journal.sh" || echo "journal/scripts/journal.sh" ;;
        conflict-autoresolve) echo "_shared/scripts/conflict-autoresolve.sh" ;;
        cross-repo-artifacts) echo "_shared/scripts/cross-repo-artifacts.sh" ;;
        detect-and-install) echo "_shared/scripts/detect-and-install.sh" ;;
        diff-risk-classify) echo "_shared/scripts/diff-risk-classify.sh" ;;
        ensure-worktree-deps) echo "_shared/scripts/ensure-worktree-deps.sh" ;;
        local-verify) echo "_shared/scripts/local-verify.sh" ;;
        redgreen-verify) echo "_shared/scripts/redgreen-verify.sh" ;;
        merge-tier-facts) echo "_shared/scripts/merge-tier-facts.sh" ;;
        pr-closes-check) echo "_shared/scripts/pr-closes-check.sh" ;;
        diff-triage) echo "_shared/scripts/diff-triage.sh" ;;
        security-review-codex-prep) echo "_shared/scripts/security-review-codex-prep.sh" ;;
        security-review-codex-result) echo "_shared/scripts/security-review-codex-result.sh" ;;
        security-review-isolated) echo "_shared/scripts/security-review-isolated.sh" ;;
        security-review-scope) echo "_shared/scripts/security-review-scope.sh" ;;
        worktree-diff-hash) echo "_shared/scripts/worktree-diff-hash.sh" ;;
        worktree-teardown) echo "_shared/scripts/worktree-teardown.sh" ;;
        workspace-prebuild) echo "_shared/scripts/workspace-prebuild.sh" ;;
        run-tests) echo "_shared/scripts/run-tests.sh" ;;
        pre-commit-hook) echo "_shared/scripts/pre-commit-hook.sh" ;;
        pre-push-hook) echo "_shared/scripts/pre-push-hook.sh" ;;
        pr-iterate-prerun) echo "_shared/scripts/pr-iterate-prerun.sh" ;;
        porcelain-verdict) echo "_shared/scripts/porcelain-verdict.sh" ;;
        test-commands-prepare) echo "_shared/scripts/test-commands-prepare.sh" ;;
        verify-snapshot) echo "_shared/scripts/verify-snapshot.sh" ;;
        devflow-stage) echo "_shared/scripts/devflow-stage.sh" ;;
        check-ci) echo "pr-iterate/scripts/check-ci.sh" ;;
        ci-wait) echo "pr-iterate/scripts/ci-wait.sh" ;;
        analyze-issue) echo "dev-flow/scripts/analyze-issue.sh" ;;
        detect-stack) echo "_lib/scripts/detect-stack.sh" ;;
        dev-flow-prerun) echo "dev-flow/scripts/prerun.sh" ;;
        dev-flow-ready-set) echo "dev-flow/scripts/ready-set.sh" ;;
        pr-push) echo "dev-flow/scripts/pr-push.sh" ;;
        ac-lint) echo "_lib/scripts/ac-lint.sh" ;;
        workflow-step) echo "_lib/scripts/workflow-step.sh" ;;
        issue-triage) echo "issue-triage/scripts/issue-triage.sh" ;;
        *) echo "" ;;
    esac
}


skills_target_for() {
    case "$1" in
        ga-analyzer-fetch) echo "python3 ga-analyzer/scripts/ga_fetch.py" ;;
        generate-thumbnail) echo "bash generate-thumbnail/scripts/generate_thumbnail.sh" ;;
        gmail-cleanup) echo "bash gmail-cleanup/scripts/gmail-cleanup.sh" ;;
        gmail-receipts) echo "bash gmail-receipts/scripts/gmail-receipts.sh" ;;
        mem-triage) echo "bash mem-triage/scripts/mem-triage.sh" ;;
        reply-watch-spec) echo "bash reply-watch/scripts/reply-watch-spec.sh" ;;
        repo-dashboard) echo "bash repo-dashboard/scripts/repo-dashboard.sh" ;;
        skill-creator-init) echo "python3 skill-creator/scripts/init_skill.py" ;;
        sns-announce-check-length) echo "bash sns-announce/scripts/check-length.sh" ;;
        sns-announce-load-config) echo "bash sns-announce/scripts/load-config.sh" ;;
        sns-announce-extract-metadata) echo "bash sns-announce/scripts/extract-metadata.sh" ;;
        sns-announce-get-posting-time) echo "bash sns-announce/scripts/get-posting-time.sh" ;;
        *) echo "" ;;
    esac
}

# 逆参照の検査: <plugins_root>/<plugin>/libexec の各 entry について、名前が plugins_root 配下の
# 非テストファイル（*.bats・*.test.mjs・*.test.sh・bin-sandbox.tsv（全 wrapper を列挙する分類表）・test-helpers/ と tests/ 配下を除く）のうち、
# その plugin の libexec/ と wrapper の実行対象ファイル以外のどれかに語として現れるかを調べ、
# 現れない wrapper を `<plugin>/libexec/<name>` の形で 1 行ずつ出す（1 本でもあれば exit 1）。
# 最後の呼び出し元を消した変更を落とすためのもので、README・docs・tests/ は plugins_root の外なので数えない。
# 語の境界は英数字・`_`・`-` 以外（`ci-wait` が `priterate-ci-wait-loop` に一致しないようにする）。
unreferenced_wrappers() {
    local root="$1"; shift
    local list plugin name file target found=0
    list="$(mktemp "${TMPDIR:-/tmp}/binwrap-files-XXXXXX")"
    # root からの相対パスで絞る（root より上のディレクトリ名が tests でも巻き込まない）
    (cd "$root" && find . -type f \
        ! -name '*.bats' ! -name '*.test.mjs' ! -name '*.test.sh' ! -name 'bin-sandbox.tsv' \
        ! -path '*/test-helpers/*' ! -path '*/tests/*' ! -path '*/node_modules/*') > "$list"
    for plugin in "$@"; do
        for file in "$root/$plugin/libexec"/*; do
            [ -f "$file" ] || continue
            name="$(basename "$file")"
            # exec 行の `$(dirname "$0")/../<target>` から実行対象を取る
            target="$(sed -n 's|.*\$(dirname "\$0")/\.\./\([^"]*\)".*|\1|p' "$file" | head -n 1)"
            if ! grep -v -F -e "./$plugin/libexec/" "$list" \
                | grep -v -x -F -e "./$plugin/$target" \
                | tr '\n' '\0' \
                | (cd "$root" && xargs -0 grep -l -I -E -e "(^|[^A-Za-z0-9_-])${name}(\$|[^A-Za-z0-9_-])" 2>/dev/null) \
                | grep -q .; then
                echo "$plugin/libexec/$name"
                found=1
            fi
        done
    done
    rm -f "$list"
    [ "$found" -eq 0 ]
}

@test "全wrapperの名前が plugins/ 配下の実行経路（非テスト・自 plugin の libexec/ と実行対象以外）から参照されている" {
    run unreferenced_wrappers "$REPO_ROOT/plugins" playpark-core dev-flow playpark-skills
    echo "$output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "逆参照の検査は、どこからも参照されない wrapper の名前を出して失敗し、参照を 1 つ足すと成功する" {
    d="$(mktemp -d "${TMPDIR:-/tmp}/binwrap-ref-XXXXXX")"
    TEST_TMP_DIRS+=("$d")
    mkdir -p "$d/p/libexec" "$d/p/scripts" "$d/p/tests" "$d/p/test-helpers" "$d/q/skill"
    printf '%s\n' '#!/usr/bin/env bash' '# used' 'exec bash "$(dirname "$0")/../scripts/used.sh" "$@"' > "$d/p/libexec/used-tool"
    printf '%s\n' '#!/usr/bin/env bash' '# orphan-tool' 'exec bash "$(dirname "$0")/../scripts/orphan.sh" "$@"' > "$d/p/libexec/orphan-tool"
    printf '%s\n' '# used-tool の本体' > "$d/p/scripts/used.sh"
    printf '%s\n' '# orphan-tool の本体' > "$d/p/scripts/orphan.sh"
    printf '%s\n' 'used-tool --flag' > "$d/q/skill/SKILL.md"
    # 参照に数えないもの: 自 plugin の libexec/（他の wrapper）・実行対象・テスト・名前を含むだけの別の語
    printf '%s\n' '# see orphan-tool' >> "$d/p/libexec/used-tool"
    printf '%s\n' 'orphan-tool' > "$d/p/scripts/orphan.bats"
    printf '%s\n' 'orphan-tool' > "$d/p/scripts/orphan.test.sh"
    printf '%s\n' 'orphan-tool' > "$d/p/scripts/orphan.test.mjs"
    printf '%s\n' 'orphan-tool' > "$d/p/tests/run.sh"
    printf '%s\n' 'orphan-tool' > "$d/p/test-helpers/stub.sh"
    printf '%s\n' 'my-orphan-tool orphan-tool-2 orphan-tool_x' > "$d/q/skill/notes.md"

    run unreferenced_wrappers "$d" p
    [ "$status" -eq 1 ]
    [ "$output" = "p/libexec/orphan-tool" ]

    printf '%s\n' 'run `orphan-tool` first' >> "$d/q/skill/SKILL.md"
    run unreferenced_wrappers "$d" p
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "plugins/playpark-core/libexec の entry は journal 1本と完全一致する" {
    expected="$(core_expected_names)"
    actual="$(/bin/ls -1 "$REPO_ROOT/plugins/playpark-core/libexec" | sort)"
    [ "$actual" = "$expected" ]
}

@test "plugins/dev-flow/libexec の entry は devflow_expected_names の一覧と完全一致する" {
    expected="$(devflow_expected_names)"
    actual="$(/bin/ls -1 "$REPO_ROOT/plugins/dev-flow/libexec" | sort)"
    [ "$actual" = "$expected" ]
}

@test "core: 全wrapperがgit index上でexecutable(100755)である" {
    while IFS= read -r name; do
        run git -C "$REPO_ROOT" ls-files -s "plugins/playpark-core/libexec/$name"
        [ "$status" -eq 0 ]
        case "$output" in
            100755\ *) : ;;
            *)
                echo "not executable in index: plugins/playpark-core/libexec/$name -> $output"
                return 1
                ;;
        esac
    done <<< "$(core_expected_names)"
}

@test "dev-flow: 全wrapperがgit index上でexecutable(100755)である" {
    while IFS= read -r name; do
        run git -C "$REPO_ROOT" ls-files -s "plugins/dev-flow/libexec/$name"
        [ "$status" -eq 0 ]
        case "$output" in
            100755\ *) : ;;
            *)
                echo "not executable in index: plugins/dev-flow/libexec/$name -> $output"
                return 1
                ;;
        esac
    done <<< "$(devflow_expected_names)"
}

@test "core: 全wrapperの本文が3行exec形式に一致し対象ファイルが存在する" {
    plugin_root="$REPO_ROOT/plugins/playpark-core"
    while IFS= read -r name; do
        target="$(target_for "$name")"
        [ -n "$target" ]
        file="$plugin_root/libexec/$name"
        [ -f "$file" ]

        line1=$(sed -n '1p' "$file")
        [ "$line1" = "#!/usr/bin/env bash" ]

        line3=$(sed -n '3p' "$file")
        expected_line3="exec bash \"\$(dirname \"\$0\")/../$target\" \"\$@\""
        [ "$line3" = "$expected_line3" ]

        [ -f "$plugin_root/$target" ]
    done <<< "$(core_expected_names)"
}

# dev-flow の wrapper は exec の前に GIT_OPTIONAL_LOCKS=0 を export する（issue #868）。dev-flow の読み取り系 git
# （status / diff 等）が index の opportunistic な書き戻しで index.lock を取りに行かないようにする — sandbox 内では
# repo によって .git/worktrees/*/index.lock が書けない。必須ロック（commit / worktree add 等）には効かない。
@test "dev-flow: 全wrapperの本文が4行exec形式（GIT_OPTIONAL_LOCKS=0 を export）に一致し対象ファイルが存在する" {
    plugin_root="$REPO_ROOT/plugins/dev-flow"
    while IFS= read -r name; do
        target="$(target_for "$name" dev-flow)"
        [ -n "$target" ]
        file="$plugin_root/libexec/$name"
        [ -f "$file" ]

        line1=$(sed -n '1p' "$file")
        [ "$line1" = "#!/usr/bin/env bash" ]

        line3=$(sed -n '3p' "$file")
        [ "$line3" = "export GIT_OPTIONAL_LOCKS=0" ]

        line4=$(sed -n '4p' "$file")
        expected_line4="exec bash \"\$(dirname \"\$0\")/../$target\" \"\$@\""
        [ "$line4" = "$expected_line4" ]
        [ "$(wc -l < "$file" | tr -d ' ')" = "4" ]

        [ -f "$plugin_root/$target" ]
    done <<< "$(devflow_expected_names)"
}

@test "dev-flow: wrapper 経由で起動したスクリプトに GIT_OPTIONAL_LOCKS=0 が渡る" {
    d="$(mktemp -d)"
    TEST_TMP_DIRS+=("$d")
    mkdir -p "$d/libexec" "$d/_shared/scripts"
    cp "$REPO_ROOT/plugins/dev-flow/libexec/run-tests" "$d/libexec/run-tests"
    printf '%s\n' 'printf "%s" "${GIT_OPTIONAL_LOCKS:-unset}"' > "$d/_shared/scripts/run-tests.sh"
    run env -u GIT_OPTIONAL_LOCKS bash "$d/libexec/run-tests"
    [ "$status" -eq 0 ]
    [ "$output" = "0" ]
}

@test "全wrapperが plugin 境界を跨がない（target 文字列自体に ../ を含まない）" {
    for plugin in playpark-core dev-flow; do
        names="$([ "$plugin" = playpark-core ] && core_expected_names || devflow_expected_names)"
        while IFS= read -r name; do
            target="$(target_for "$name" "$plugin")"
            [ -n "$target" ]
            case "$target" in
                *../*)
                    echo "plugin boundary crossed: plugins/$plugin/libexec/$name -> $target"
                    return 1
                    ;;
            esac
        done <<< "$names"
    done

    while IFS= read -r name; do
        target_pair="$(skills_target_for "$name")"
        [ -n "$target_pair" ]
        target="${target_pair#* }"
        case "$target" in
            *../*)
                echo "plugin boundary crossed: plugins/playpark-skills/libexec/$name -> $target"
                return 1
                ;;
        esac
    done <<< "$(skills_expected_names)"
}

@test "plugins/playpark-skills/libexec の entry は skills_expected_names の一覧と完全一致する" {
    expected="$(skills_expected_names)"
    actual="$(/bin/ls -1 "$REPO_ROOT/plugins/playpark-skills/libexec" | sort)"
    [ "$actual" = "$expected" ]
}

@test "skills: 全wrapperがgit index上でexecutable(100755)である" {
    while IFS= read -r name; do
        run git -C "$REPO_ROOT" ls-files -s "plugins/playpark-skills/libexec/$name"
        [ "$status" -eq 0 ]
        case "$output" in
            100755\ *) : ;;
            *)
                echo "not executable in index: plugins/playpark-skills/libexec/$name -> $output"
                return 1
                ;;
        esac
    done <<< "$(skills_expected_names)"
}

@test "skills: 全wrapperの本文が3行exec形式(interp対応)に一致し対象ファイルが存在しbash -nが通る" {
    plugin_root="$REPO_ROOT/plugins/playpark-skills"
    while IFS= read -r name; do
        target_pair="$(skills_target_for "$name")"
        [ -n "$target_pair" ]
        interp="${target_pair%% *}"
        target="${target_pair#* }"
        file="$plugin_root/libexec/$name"
        [ -f "$file" ]

        line1=$(sed -n '1p' "$file")
        [ "$line1" = "#!/usr/bin/env bash" ]

        line3=$(sed -n '3p' "$file")
        expected_line3="exec $interp \"\$(dirname \"\$0\")/../$target\" \"\$@\""
        [ "$line3" = "$expected_line3" ]

        [ -f "$plugin_root/$target" ]

        run bash -n "$file"
        [ "$status" -eq 0 ]
    done <<< "$(skills_expected_names)"
}

@test "detect-stack が libexec の wrapper 経由で機能透過する（PATH に plugin を足さない）" {
    d="$(mktemp -d "${TMPDIR:-/tmp}/binwrap-XXXXXX")"
    TEST_TMP_DIRS+=("$d")
    run bash "$REPO_ROOT/plugins/dev-flow/libexec/detect-stack" "$d"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.frameworks | type == "array"'
}

@test "ac-lint が libexec の wrapper 経由で引数と exit code を透過する(成功系)" {
    f="$(mktemp "${TMPDIR:-/tmp}/binwrap-ac-XXXXXX")"
    TEST_TMP_DIRS+=("$f")
    printf '## 受け入れ基準\n- [ ] x\n' > "$f"
    run bash "$REPO_ROOT/plugins/dev-flow/libexec/ac-lint" "$f"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.verdict == "t1"'
}

@test "ac-lint が libexec の wrapper 経由でエラー経路を透過する(引数なし)" {
    run bash "$REPO_ROOT/plugins/dev-flow/libexec/ac-lint"
    [ "$status" -eq 1 ]
    echo "$output" | jq -e '.ok == false'
}

