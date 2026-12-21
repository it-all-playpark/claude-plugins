#!/usr/bin/env bats
# plugins/ の実行物（スクリプト・.mjs・workflow・agent 定義・SKILL.md）が、GraphQL を使う gh の porcelain
# （`gh pr <sub>` / `gh issue <sub>`）を実行しない・subagent に実行させないことを確かめる。
#
# GraphQL が 403 になる環境（Claude Code の cloud session）では porcelain が動かないので、GitHub の読み書きは REST
# （`gh api`。読み取りは plugins/dev-flow/_shared/scripts/gh-rest.sh）で行う。
#
# 走査の対象: git が追跡する plugins/ の *.sh / *.mjs / *.js / *.py / *.jq / SKILL.md / agents/*.md。
#   テスト（*.bats・*.test.*・tests/・test-helpers/・fixtures/）は対象外（禁止する形そのものを入力に持つ）。
#   スクリプトのコメントだけの行（行頭が # か // か *）は対象外（実行されない）。.md は全行を見る。
# 通す sub:
#   diff           REST で動く（`gh pr diff`）
#   checks / ready 人に向けた案内文（終端サマリー・エラー文に載せる、人が自分の端末で打つコマンド）
# それ以外は ALLOW（<パス>:<sub>）に理由付きで足したものだけを通す。

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

PORCELAIN='(^|[^[:alnum:]_./-])gh[[:space:]]+((-R|--repo)[[:space:]=]+[^[:space:]]+[[:space:]]+)?(pr|issue)[[:space:]]+[a-z][a-z-]*'

# <パス>:<pr か issue> <sub> — 実行させる指示ではない記述
ALLOW=(
    # issue の起票を拒否する hook が、拒否の理由文で「使わないもの」と人が打つコマンドを名指しする
    'plugins/dev-flow/hooks/pretool-bash-issue-create-guard.sh:issue create'
    # 起票は git-issue で行い、素の起票を使わないことを述べる
    'plugins/dev-flow/git-issue/SKILL.md:issue create'
    'plugins/dev-flow/dev-flow-health/SKILL.md:issue create'
    # GraphQL の一覧を使わない理由を docstring で述べる（実行は gh api）
    'plugins/dev-flow/git-issue/scripts/issue_path_history.py:issue list'
    # .git/config を書くので使わないことを述べる
    'plugins/dev-flow/pr-iterate/SKILL.md:pr checkout'
)

# porcelain_lines <repo 相対パス>...: 対象の行を `<パス>:<行番号>:<pr か issue> <sub>` で出す
porcelain_lines() {
    local f
    for f in "$@"; do
        awk -v file="$f" -v re="$PORCELAIN" -v md="$([[ "$f" == *.md ]] && echo 1 || echo 0)" '
            {
                if (!md && $0 ~ /^[[:space:]]*(#|\/\/|\*)/) next
                line = $0
                while (match(line, re)) {
                    hit = substr(line, RSTART, RLENGTH)
                    n = split(hit, w, /[[:space:]]+/)
                    print file ":" NR ":" w[n - 1] " " w[n]
                    line = substr(line, RSTART + RLENGTH)
                }
            }' "$REPO_ROOT/$f"
    done
}

# violations: 通す sub と ALLOW を除いた行
violations() {
    local line path rest sub allowed a
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        path="${line%%:*}"
        rest="${line#*:}"
        sub="${rest#*:}"
        case "$sub" in
            'pr diff' | 'pr checks' | 'pr ready') continue ;;
        esac
        allowed=0
        for a in "${ALLOW[@]}"; do
            [[ "$a" == "$path:$sub" ]] && allowed=1
        done
        (( allowed )) || printf '%s\n' "$line"
    done
}

target_files() {
    git -C "$REPO_ROOT" ls-files -- 'plugins/*.sh' 'plugins/*.mjs' 'plugins/*.js' 'plugins/*.py' 'plugins/*.jq' \
        'plugins/*/SKILL.md' 'plugins/**/SKILL.md' 'plugins/*/agents/*.md' \
        | grep -vE '(\.bats$|\.test\.[a-z]+$|/tests/|/test-helpers/|/fixtures/)' | sort -u
}

@test "plugins/ の実行物に gh pr <sub> / gh issue <sub>（GraphQL の porcelain）が残っていない" {
    local files=()
    while IFS= read -r f; do files+=("$f"); done < <(target_files)
    # 走査が空振りしていない（workflow・agent 定義・SKILL.md・スクリプトを拾えている）
    [ "${#files[@]}" -gt 100 ]
    printf '%s\n' "${files[@]}" | grep -qx 'plugins/dev-flow/.claude/workflows/pr-iterate.js'
    printf '%s\n' "${files[@]}" | grep -qx 'plugins/dev-flow/agents/pr-reviewer.md'
    printf '%s\n' "${files[@]}" | grep -qx 'plugins/dev-flow/dev-flow/SKILL.md'
    printf '%s\n' "${files[@]}" | grep -qx 'plugins/dev-flow/pr-iterate/scripts/check-ci.sh'

    run bash -c "$(declare -f porcelain_lines violations); $(declare -p PORCELAIN ALLOW REPO_ROOT); porcelain_lines \"\$@\" | violations" _ "${files[@]}"
    [ "$status" -eq 0 ]
    if [ -n "$output" ]; then
        echo "GraphQL を使う gh の porcelain が残っている（REST の gh api か gh-rest.sh に置き換える）:"
        echo "$output"
        false
    fi
}

@test "検査は porcelain の実行を拾い、REST・案内文・コメント行は拾わない（陽性対照）" {
    mkdir -p "$BATS_TEST_TMPDIR/plugins/x/agents"
    REPO_ROOT="$BATS_TEST_TMPDIR"
    cat >"$BATS_TEST_TMPDIR/plugins/x/run.sh" <<'EOF'
# gh pr view 1 はコメントなので拾わない
out="$(gh pr view 1 --json body)"
gh --repo o/r issue list --state open
gh -R o/r pr create --draft
gh api repos/o/r/pulls/1
gh pr diff 1
echo "gh pr checks 1 で確認"
EOF
    printf '%s\n' '`gh issue view 3 --json body` で読む' '`gh pr ready 1` して merge' >"$BATS_TEST_TMPDIR/plugins/x/agents/a.md"

    run bash -c "$(declare -f porcelain_lines violations); $(declare -p PORCELAIN ALLOW REPO_ROOT); porcelain_lines plugins/x/run.sh plugins/x/agents/a.md | violations"
    [ "$status" -eq 0 ]
    [ "$output" = "plugins/x/run.sh:2:pr view
plugins/x/run.sh:3:issue list
plugins/x/run.sh:4:pr create
plugins/x/agents/a.md:1:issue view" ]
}
