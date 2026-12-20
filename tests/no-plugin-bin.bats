#!/usr/bin/env bats
# no-plugin-bin.bats - plugin が top-level の bin/ を持たないことを確かめる。
#
# claude.ai の plugin 配布は top-level bin/ を持つ plugin を拒否する。実行物は plugins/<plugin>/libexec/ に置き、
# 呼び出し側は plugin の場所からの絶対パス（<plugin_root>/libexec/<name>）で起動する（tests/libexec-wrappers.bats・
# tests/no-bare-plugin-exec.bats）。bin/ を足した PR はここで落とす。

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

# <plugins_root> 直下の各 plugin が持つ bin（ディレクトリ・ファイル・symlink）を 1 行ずつ出す。1 つでもあれば 1
plugin_bins() {
    local root="$1" dir found=0
    for dir in "$root"/*/; do
        if [ -e "${dir}bin" ] || [ -L "${dir}bin" ]; then
            echo "${dir}bin"
            found=1
        fi
    done
    return "$found"
}

@test "plugins/*/bin が存在しない" {
    run plugin_bins "$REPO_ROOT/plugins"
    echo "$output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "plugins/*/bin は git の追跡対象にも無い" {
    run git -C "$REPO_ROOT" ls-files 'plugins/*/bin' 'plugins/*/bin/*'
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}

@test "fixture: bin ディレクトリ・libexec への symlink の bin を検出し、libexec だけの plugin は通す" {
    d="$BATS_TEST_TMPDIR/plugins"
    mkdir -p "$d/a/libexec" "$d/b/libexec" "$d/c/bin"
    ln -s libexec "$d/b/bin"
    run plugin_bins "$d"
    [ "$status" -eq 1 ]
    [[ "$output" == *"/b/bin"* ]]
    [[ "$output" == *"/c/bin"* ]]
    [[ "$output" != *"/a/"* ]]

    rm -r "$d/c/bin"
    rm "$d/b/bin"
    run plugin_bins "$d"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
}
