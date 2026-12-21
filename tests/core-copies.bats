#!/usr/bin/env bats
# core-copies.bats - plugin を跨ぐ共有（playpark-core の _lib/common.sh と journal.sh）の読み方を pin する。
#
# plugin は install 時に version ごとの別ディレクトリに置かれ、`../` で他の plugin に届かない。plugin の実行物は
# PATH に載らないので、PATH から core を探すこともできない。そのため dev-flow / playpark-skills は core の正本の
# 生成コピーを自分の `_lib/core/` に持ち（tools/sync-core-copies.mjs。正本との一致は tools/sync-core-copies.test.mjs と
# lint.yml の --check が見る）、script は自分の場所（SCRIPT_DIR）起点の相対パスでそれを source する。
# playpark-core の中の script（journal.sh）は同じ plugin の正本を相対パスで読む。

setup() {
    REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

@test "dev-flow / playpark-skills の common.sh 利用スクリプトは自 plugin の生成コピーを SCRIPT_DIR 起点で source し、その先が実在する" {
    mapfile -t files < <(cd "$REPO_ROOT" && git ls-files 'plugins/dev-flow/*.sh' 'plugins/playpark-skills/*.sh' \
        | grep -v '/_lib/core/' | while IFS= read -r f; do
        grep -qE '^[[:space:]]*source .*common\.sh' "$f" 2>/dev/null && echo "$f"
    done)

    [ "${#files[@]}" -gt 0 ]

    bad=()
    for f in "${files[@]}"; do
        # source "$SCRIPT_DIR/<相対パス>/common.sh" の <相対パス> を取り、自 plugin の生成コピーを指すかを確かめる
        rel="$(sed -n 's|^[[:space:]]*source "\$SCRIPT_DIR/\(.*\)/common\.sh"$|\1|p' "$REPO_ROOT/$f" | head -n 1)"
        if [ -z "$rel" ]; then
            bad+=("$f: source の形が \$SCRIPT_DIR/<相対パス>/common.sh でない")
            continue
        fi
        case "$f" in
            plugins/dev-flow/*) want="$REPO_ROOT/plugins/dev-flow/_lib/core/_lib" ;;
            *) want="$REPO_ROOT/plugins/playpark-skills/_lib/core/_lib" ;;
        esac
        got="$(cd "$REPO_ROOT/$(dirname "$f")/$rel" 2>/dev/null && pwd)"
        if [ "$got" != "$want" ] || [ ! -f "$want/common.sh" ]; then
            bad+=("$f: source の先が自 plugin の生成コピー（$want）でない: ${got:-解決できない}")
        fi
    done

    if [ "${#bad[@]}" -gt 0 ]; then
        printf '  - %s\n' "${bad[@]}"
    fi
    [ "${#bad[@]}" -eq 0 ]
}

@test "dev-flow / playpark-skills / meeting の非テストのファイルは playpark-core を PATH で探さない" {
    run git -C "$REPO_ROOT" grep -n -F -e 'command -v journal' -- \
        'plugins/dev-flow' 'plugins/playpark-skills' 'plugins/meeting' \
        ':!*.bats' ':!*.test.mjs' ':!*.test.sh' ':!*/test-helpers/*'
    echo "$output"
    [ "$status" -eq 1 ]
}

@test "playpark-core/journal/scripts/journal.sh は同一 plugin 相対 source を使う" {
    f="$REPO_ROOT/plugins/playpark-core/journal/scripts/journal.sh"
    [ -f "$f" ]
    run grep -qF '../../_lib/common.sh' "$f"
    [ "$status" -eq 0 ]
}

@test "機能透過: sns-announce/scripts/load-config.sh は PATH に plugin が無くても生成コピーを読んで成功する" {
    case ":$PATH:" in
        *"/plugins/playpark-core/"* | *"/plugins/dev-flow/"*) echo "PATH に plugin が載っている: $PATH"; return 1 ;;
    esac
    run bash "$REPO_ROOT/plugins/playpark-skills/sns-announce/scripts/load-config.sh"
    [ "$status" -eq 0 ]
}

@test "機能透過: dev-flow の libexec/journal は生成コピーの journal.sh を実行する" {
    CLAUDE_JOURNAL_DIR="$BATS_TEST_TMPDIR/journal" run bash "$REPO_ROOT/plugins/dev-flow/libexec/journal" log core-copies-test success
    echo "$output"
    [ "$status" -eq 0 ]
    [ -n "$(find "$BATS_TEST_TMPDIR/journal" -name '*core-copies-test*.json')" ]
}

@test "plugins/*/libexec/* と plugins/**/*.sh に3段以上の ../../../ が無い" {
    mapfile -t offenders < <(cd "$REPO_ROOT" && git ls-files 'plugins/*/libexec/*' 'plugins/**/*.sh' \
        | while IFS= read -r f; do
            grep -qE '(\.\./){3,}' "$f" 2>/dev/null && echo "$f"
        done)
    if [ "${#offenders[@]}" -gt 0 ]; then
        echo "3+ level ../../../ found in:"
        printf '  - %s\n' "${offenders[@]}"
    fi
    [ "${#offenders[@]}" -eq 0 ]
}
