#!/usr/bin/env bats
# bin-sandbox.bats - 各 plugin の bin-sandbox.tsv が libexec/ の全エントリを過不足なく分類していることを確かめる。
#
# bin-sandbox.tsv は、Claude Code の sandbox を有効にした環境で sandbox.excludedCommands を決める正典
# （inside = 入れない / outside = plugin の場所の絶対パス `<plugin の場所>/libexec/<name>` と、その後ろに ` *` を付けた形を入れる）。設定側（dotfiles 等）はこのファイルを読んで
# excludedCommands と突き合わせるので、実行物を足した PR で分類も一緒に足せば、設定側に後追いの変更は要らない。
# 分類の無い実行物は、設定側で sandbox の外に出してよいかを判断できないので CI で落とす。

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

# <plugin_dir> の libexec/ と bin-sandbox.tsv のずれ・書式の誤りを 1 行ずつ出す。ずれが無ければ 0
bin_sandbox_errors() {
    local dir="$1" tsv="$1/bin-sandbox.tsv" errs=0 listed actual p
    # 中身・ファイル名を出力するので、repo の外を指しうる symlink は読まずに落とす
    for p in "$dir" "$dir/libexec" "$tsv"; do
        if [ -L "$p" ]; then
            echo "$p: symlink は使えない"
            return 1
        fi
    done
    if [ ! -f "$tsv" ]; then
        echo "$dir: bin-sandbox.tsv がない"
        return 1
    fi
    while IFS= read -r line; do
        case "$line" in '' | '#'*) continue ;; esac
        if ! awk -F'\t' 'NF == 3 && $1 ~ /^[a-z0-9-]+$/ && ($2 == "inside" || $2 == "outside") && $3 != "" { ok = 1 } END { exit !ok }' <<<"$line"; then
            echo "$tsv: 書式の誤り（<name> TAB inside|outside TAB <理由>）: $line"
            errs=1
        fi
    done <"$tsv"
    listed="$(grep -vE '^(#|$)' "$tsv" | cut -f1 | sort)"
    actual="$(/bin/ls -1 "$dir/libexec" | sort)"
    if [ -n "$(uniq -d <<<"$listed")" ]; then
        echo "$tsv: 重複: $(uniq -d <<<"$listed" | tr '\n' ' ')"
        errs=1
    fi
    while IFS= read -r n; do
        [ -n "$n" ] && { echo "$tsv: 分類が無い実行物: $n"; errs=1; }
    done < <(comm -13 <(sort -u <<<"$listed") <(echo "$actual"))
    while IFS= read -r n; do
        [ -n "$n" ] && { echo "$tsv: libexec/ に無い: $n"; errs=1; }
    done < <(comm -23 <(sort -u <<<"$listed") <(echo "$actual"))
    return "$errs"
}

@test "libexec/ を持つ全 plugin の bin-sandbox.tsv は libexec/ の全エントリを過不足なく分類する" {
    found=0
    for dir in "$REPO_ROOT"/plugins/*/; do
        [ -d "$dir/libexec" ] || continue
        found=1
        run bin_sandbox_errors "${dir%/}"
        echo "$output"
        [ "$status" -eq 0 ]
    done
    [ "$found" -eq 1 ]
}

# 記録先は sandbox の中から書けるので、外で読むと置かれた symlink の先（sandbox が読ませないファイル）が stdout に出る
@test "journal はどの plugin でも inside に分類する" {
    run awk -F'\t' '$1 == "journal" { n++; if ($2 != "inside") { print FILENAME; bad = 1 } } END { exit (bad || n < 1) }' "$REPO_ROOT"/plugins/*/bin-sandbox.tsv
    echo "$output"
    [ "$status" -eq 0 ]
}

@test "libexec/ の無い plugin は bin-sandbox.tsv を持たない" {
    for dir in "$REPO_ROOT"/plugins/*/; do
        [ -d "$dir/libexec" ] && continue
        [ ! -e "$dir/bin-sandbox.tsv" ]
    done
}

@test "fixture: 分類の無い実行物・libexec/ に無い行・書式の誤り・重複を検出する" {
    d="$BATS_TEST_TMPDIR/p"
    mkdir -p "$d/libexec"
    touch "$d/libexec/a" "$d/libexec/b"
    printf '# header\n\na\tinside\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 1 ]
    [[ "$output" == *"分類が無い実行物: b"* ]]

    printf 'a\tinside\tok\nb\toutside\tok\nc\tinside\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 1 ]
    [[ "$output" == *"libexec/ に無い: c"* ]]

    printf 'a\tinside\tok\nb\tmaybe\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 1 ]
    [[ "$output" == *"書式の誤り"* ]]

    printf 'a\tinside\t\nb\tinside\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 1 ]

    printf 'a\tinside\tok\na\tinside\tok\nb\tinside\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 1 ]
    [[ "$output" == *"重複: a"* ]]

    printf 'a\tinside\tok\nb\toutside\tok\n' >"$d/bin-sandbox.tsv"
    run bin_sandbox_errors "$d"
    [ "$status" -eq 0 ]
}

@test "fixture: plugin・libexec/・bin-sandbox.tsv が symlink なら、リンク先を出力せずに落とす" {
    outside="$BATS_TEST_TMPDIR/outside"
    mkdir -p "$outside/libexec"
    touch "$outside/libexec/SECRET"
    printf 'SECRET\n' >"$outside/bin-sandbox.tsv"

    mkdir -p "$BATS_TEST_TMPDIR/tsv/libexec" "$BATS_TEST_TMPDIR/libexec"
    ln -s "$outside/bin-sandbox.tsv" "$BATS_TEST_TMPDIR/tsv/bin-sandbox.tsv"
    printf 'a\tinside\tok\n' >"$BATS_TEST_TMPDIR/libexec/bin-sandbox.tsv"
    ln -s "$outside/libexec" "$BATS_TEST_TMPDIR/libexec/libexec"
    ln -s "$outside" "$BATS_TEST_TMPDIR/plugin"

    for d in tsv libexec plugin; do
        run bin_sandbox_errors "$BATS_TEST_TMPDIR/$d"
        echo "$output"
        [ "$status" -eq 1 ]
        [[ "$output" == *"symlink は使えない"* ]]
        [[ "$output" != *SECRET* ]]
    done
}
