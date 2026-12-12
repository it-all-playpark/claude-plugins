#!/usr/bin/env bats
# Tests for git-issue/scripts/issue_path_history.py
#
# gh stub を PATH の先頭に置き（create_issue.bats の use_gh_stub と同じ形）、REST の窓の取得・直近 N 日の窓・
# 本文の照合・パスをシェルにも gh にも渡さないこと・失敗を 0 件として返さないことを確かめる。

setup() {
    command -v python3 >/dev/null || skip "python3 not available"
    command -v jq >/dev/null || skip "jq not available"

    SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)/issue_path_history.py"
    PATH_FILE="$BATS_TEST_TMPDIR/paths.txt"
}

# ---- gh stub ----
# 呼び出しを $GH_LOG に 1 行ずつ記録する。`api repos/<repo>/issues?...page=N` に REST の issue 配列を返す:
# $GH_STUB_FIXTURE の `<number>\t<何日前に close したか>\t<本文>` 行（closed_at は実行時刻から作る）を
# 1 ページ $GH_STUB_PER_PAGE 件（既定 100）で区切った N ページ目。`pr` で始まる本文の行は PR として返す。
# GH_STUB_EXIT を設定すると stderr にエラーを出してその値で終わる。
use_gh_stub() {
    local bin="$BATS_TEST_TMPDIR/bin"
    mkdir -p "$bin"
    cat >"$bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [[ -n "${GH_STUB_EXIT:-}" ]]; then
    echo "HTTP 502: Bad Gateway" >&2
    exit "$GH_STUB_EXIT"
fi
[[ "$1" == "api" && "$2" == repos/*/issues\?* ]] || { echo "unexpected gh call: $*" >&2; exit 1; }
page="$(sed -nE 's/.*[?&]page=([0-9]+).*/\1/p' <<<"$2")"
if [[ -n "${GH_STUB_ALWAYS_FULL:-}" ]]; then
    jq -cn '[range(100) | {number: ., title: "t", closed_at: "2099-01-01T00:00:00Z", body: "x"}]'
    exit 0
fi
closed_at() {
    date -u -d "$1 days ago" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-"$1"d +%Y-%m-%dT%H:%M:%SZ
}
i=0
while IFS=$'\t' read -r number days body; do
    i=$((i + 1))
    (( i > (page - 1) * 100 && i <= page * 100 )) || continue
    jq -cn --argjson n "$number" --arg c "$(closed_at "$days")" --arg b "$body" \
        '{number: $n, title: "issue \($n)", closed_at: $c, body: $b} + (if $b | startswith("pr:") then {pull_request: {}} else {} end)'
done <"$GH_STUB_FIXTURE" | jq -cs '.'
STUB
    chmod +x "$bin/gh"
    export PATH="$bin:$PATH"
    export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
    export GH_STUB_FIXTURE="$BATS_TEST_TMPDIR/fixture.tsv"
    : >"$GH_LOG"
    : >"$GH_STUB_FIXTURE"
}

fixture() {
    printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$GH_STUB_FIXTURE"
}

@test "(1) 2 つのパスに当たった同じ issue は 1 件にまとまり、両方のパスを持つ。取得は REST の窓 1 回だけ" {
    use_gh_stub
    printf '%s\n' "src/a.py" "" "src/b.py" >"$PATH_FILE"
    fixture 10 5 "fix src/a.py and src/b.py"
    fixture 11 3 "touch src/b.py"
    fixture 12 3 "unrelated"

    run python3 "$SCRIPT" --path-file "$PATH_FILE" --repo acme/app

    [ "$status" -eq 0 ]
    jq -e '.ok == true and .window_days == 30' <<<"$output"
    [ "$(jq -c '[.issues[].number] | sort' <<<"$output")" = '[10,11]' ]
    [ "$(jq -c '.issues[] | select(.number == 10) | .matched_paths' <<<"$output")" = '["src/a.py","src/b.py"]' ]
    [ "$(jq -c '.issues[] | select(.number == 11) | .matched_paths' <<<"$output")" = '["src/b.py"]' ]
    [ "$(jq -r '.issues[] | select(.number == 11) | .closedAt | type' <<<"$output")" = 'string' ]
    [ "$(wc -l <"$GH_LOG" | tr -d ' ')" -eq 1 ]
    grep -qE -- '^api repos/acme/app/issues\?state=closed&since=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9A-F%]+Z&per_page=100&page=1$' "$GH_LOG"
}

@test "(2) closed_at が 29 日前の issue は含まれ、31 日前の issue は含まれない（既定 30 日）" {
    use_gh_stub
    printf '%s\n' "src/a.py" >"$PATH_FILE"
    fixture 20 29 "src/a.py"
    fixture 21 31 "src/a.py"

    run python3 "$SCRIPT" --path-file "$PATH_FILE"

    [ "$status" -eq 0 ]
    [ "$(jq -c '[.issues[].number]' <<<"$output")" = '[20]' ]
    grep -qF -- 'api repos/{owner}/{repo}/issues?' "$GH_LOG"
}

@test "(3) --days で窓を変えられる" {
    use_gh_stub
    printf '%s\n' "src/a.py" >"$PATH_FILE"
    fixture 20 29 "src/a.py"
    fixture 21 31 "src/a.py"

    run python3 "$SCRIPT" --path-file "$PATH_FILE" --days 60

    [ "$status" -eq 0 ]
    jq -e '.window_days == 60' <<<"$output"
    [ "$(jq -c '[.issues[].number] | sort' <<<"$output")" = '[20,21]' ]
}

@test "(4) \$(…)・二重引用符・バッククォートを含むパスはシェルに評価されず、gh にも渡らずに本文照合で拾う" {
    use_gh_stub
    MARKER="$BATS_TEST_TMPDIR/marker"
    P='src/$(touch '"$MARKER"')/a"b`touch '"$MARKER"'2`.ts'
    printf '%s\n' "$P" >"$PATH_FILE"
    fixture 40 1 "fix $P"

    run python3 "$SCRIPT" --path-file "$PATH_FILE"

    [ "$status" -eq 0 ]
    [ "$(jq -c '[.issues[].number]' <<<"$output")" = '[40]' ]
    [ ! -e "$MARKER" ]
    [ ! -e "${MARKER}2" ]
    ! grep -qF -- 'touch' "$GH_LOG"
}

@test "(4b) 100 件で埋まったページの次のページまで取り、PR は除く" {
    use_gh_stub
    printf '%s\n' "src/a.py" >"$PATH_FILE"
    for n in $(seq 1 99); do fixture "$n" 1 "nothing"; done
    fixture 100 1 "pr: src/a.py"
    fixture 101 1 "src/a.py on page 2"

    run python3 "$SCRIPT" --path-file "$PATH_FILE"

    [ "$status" -eq 0 ]
    [ "$(jq -c '[.issues[].number]' <<<"$output")" = '[101]' ]
    [ "$(wc -l <"$GH_LOG" | tr -d ' ')" -eq 2 ]
    grep -q 'page=2$' "$GH_LOG"
}

@test "(4c) 窓の取得がページ数の上限に達したら欠けうるので ok:false を出して非 0 で終わる" {
    use_gh_stub
    printf '%s\n' 'src/a.py' >"$PATH_FILE"

    GH_STUB_ALWAYS_FULL=1 run python3 "$SCRIPT" --path-file "$PATH_FILE"

    [ "$status" -ne 0 ]
    jq -e '.ok == false and (.error | contains("limit"))' <<<"$output"
}

@test "(5) gh が非 0 で終わると ok:false を出して非 0 で終わる" {
    use_gh_stub
    export GH_STUB_EXIT=1
    printf '%s\n' "src/a.py" >"$PATH_FILE"

    run python3 "$SCRIPT" --path-file "$PATH_FILE"

    [ "$status" -ne 0 ]
    jq -e '.ok == false and (.error | contains("HTTP 502"))' <<<"$output"
    jq -e 'has("issues") | not' <<<"$output"
}

@test "(6) --path-file が無いと ok:false を出して非 0 で終わる" {
    use_gh_stub

    run python3 "$SCRIPT"

    [ "$status" -ne 0 ]
    jq -e '.ok == false and (.error | contains("--path-file"))' <<<"$output"
    [ ! -s "$GH_LOG" ]
}

@test "(7) --path-file が読めない（存在しない・ディレクトリ）と ok:false を出して非 0 で終わる" {
    use_gh_stub

    for f in "$BATS_TEST_TMPDIR/missing.txt" "$BATS_TEST_TMPDIR"; do
        run python3 "$SCRIPT" --path-file "$f"

        [ "$status" -ne 0 ]
        jq -e '.ok == false and (.error | contains("cannot read --path-file"))' <<<"$output"
    done
    [ ! -s "$GH_LOG" ]
}
