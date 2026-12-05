#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for _shared/scripts/verify-snapshot.sh (issue #1457)
#
# commit が作る tree が PR phase の stage（git add -A）と同じであること、worktree を書き換えないことを見る。
# clone を cwd に走るテストから見た中身（skip-worktree・.worktreeinclude・呼び出しごとの作り直し）は、clone を使う側の
# run-tests.bats / redgreen-verify.bats が見る。

setup() {
    SCRIPT="$BATS_TEST_DIRNAME/verify-snapshot.sh"
    TMP_DIR="$(mktemp -d)"
    WT="$(cd "$TMP_DIR" && pwd)/wt"
    mkdir -p "$WT"
    git -C "$WT" init -q
    echo base > "$WT/tracked.txt"
    git -C "$WT" add -A
    git -C "$WT" -c user.name=t -c user.email=t@example.com commit -q -m base
}

teardown() {
    rm -rf "$TMP_DIR"
}

# worktree の HEAD・refs・index・status を 1 つの文字列にする（NUL 区切りの出力は hash にして比べる）
worktree_state() {
    git -C "$WT" rev-parse HEAD
    git -C "$WT" for-each-ref
    git -C "$WT" ls-files --stage -z | shasum
    git -C "$WT" status --porcelain -z | shasum
}

@test "commit: tree は PR phase の git add -A が作る tree と同じで、親は HEAD、stdout は「<sha> <tree>」の 1 行" {
    # prerun と同じく .devflow-tmp を ignore する（add の除外 pathspec が exit 1 になる形）
    echo '.devflow-tmp/' >> "$WT/.git/info/exclude"
    echo changed > "$WT/tracked.txt"
    mkdir -p "$WT/src" "$WT/.devflow-tmp"
    echo new > "$WT/src/new.txt"
    echo "with space" > "$WT/src/a b*.txt"
    echo tmp > "$WT/.devflow-tmp/pr-body.md"
    # 実 index を触らない一時 index で、git add -A が作る tree を算出する
    tmp_index="$TMP_DIR/expected.index"
    GIT_INDEX_FILE="$tmp_index" git -C "$WT" read-tree HEAD
    GIT_INDEX_FILE="$tmp_index" git -C "$WT" add -A
    expected=$(GIT_INDEX_FILE="$tmp_index" git -C "$WT" write-tree)
    before="$(worktree_state)"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "${#lines[@]}" -eq 1 ]
    sha="${output%% *}"
    tree="${output##* }"
    [ "$tree" = "$expected" ]
    [ "$(git -C "$WT" rev-parse "$sha^{tree}")" = "$tree" ]
    [ "$(git -C "$WT" rev-parse "$sha^")" = "$(git -C "$WT" rev-parse HEAD)" ]
    [ "$(worktree_state)" = "$before" ]
}

@test "commit: ignore していない .devflow-tmp も tree に入れず、HEAD か index に .devflow-tmp の追跡パスがある worktree は exit 1 で作らない" {
    mkdir -p "$WT/.devflow-tmp"
    echo tmp > "$WT/.devflow-tmp/note.txt"
    echo new > "$WT/new.txt"
    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "$(git -C "$WT" ls-tree -r --name-only "${output%% *}" | LC_ALL=C sort | tr '\n' ' ')" = "new.txt tracked.txt " ]

    # index にだけある
    git -C "$WT" add .devflow-tmp/note.txt
    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 1 ]
    [ -z "$output" ]
    [[ "$stderr" == *".devflow-tmp"* ]]

    # HEAD にある（index・作業ツリーからは外した）
    git -C "$WT" -c user.name=t -c user.email=t@example.com commit -q -m "tracked tmp"
    git -C "$WT" rm -q --cached .devflow-tmp/note.txt
    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 1 ]
    [ -z "$output" ]
}

@test "digest / recheck: 追跡ファイルの書き換え・削除・symlink への差し替えと、控えのファイルの書き換えを検出する（filter は通さない）" {
    echo a > "$WT/a.txt"
    echo b > "$WT/b.txt"
    ln -s a.txt "$WT/link"
    git -C "$WT" add -A
    git -C "$WT" -c user.name=t -c user.email=t@example.com commit -q -m files
    out="$TMP_DIR/tree.digest"
    run --separate-stderr bash "$SCRIPT" digest "$WT" HEAD "$out"
    [ "$status" -eq 0 ]
    sum="$output"
    run --separate-stderr bash "$SCRIPT" recheck "$WT" "$out" "$sum"
    [ "$status" -eq 0 ]
    # ignore 済み・untracked のファイルが増えても同じ
    echo x > "$WT/untracked.txt"
    run --separate-stderr bash "$SCRIPT" recheck "$WT" "$out" "$sum"
    [ "$status" -eq 0 ]

    echo changed > "$WT/a.txt"
    rm "$WT/b.txt"
    rm "$WT/link"
    ln -s b.txt "$WT/link"
    run --separate-stderr bash "$SCRIPT" recheck "$WT" "$out" "$sum"
    [ "$status" -eq 1 ]
    [ "$output" = "$(printf 'a.txt\nb.txt\nlink')" ]

    # 控えを今の中身で書き直しても、呼び出し側が持つ hash と合わない
    git -C "$WT" checkout -q -- a.txt b.txt link
    echo changed > "$WT/a.txt"
    bash "$SCRIPT" digest "$WT" HEAD "$TMP_DIR/forged.digest" > /dev/null
    cp "$TMP_DIR/forged.digest" "$out"
    run --separate-stderr bash "$SCRIPT" recheck "$WT" "$out" "$sum"
    [ "$status" -eq 1 ]
}

@test "commit: ignore していない .devflow-tmp は走査しない（読めないファイル・書いては rename されるファイルがあっても作れる）" {
    mkdir -p "$WT/.devflow-tmp/run-tests"
    echo secret > "$WT/.devflow-tmp/unreadable"
    chmod 000 "$WT/.devflow-tmp/unreadable"
    echo new > "$WT/new.txt"
    # bg-job の heartbeat と同じ形（.tmp に書いて rename）を commit の間じゅう繰り返す
    ( while :; do
        echo beat > "$WT/.devflow-tmp/run-tests/heartbeat.tmp"
        mv -f "$WT/.devflow-tmp/run-tests/heartbeat.tmp" "$WT/.devflow-tmp/run-tests/heartbeat"
    done ) 3>&- &
    churn=$!

    rc=0
    for _ in $(seq 1 20); do
        out=$(bash "$SCRIPT" commit "$WT" 2>"$TMP_DIR/commit.err") || { rc=1; break; }
    done
    kill "$churn" 2>/dev/null
    wait "$churn" 2>/dev/null || true
    chmod 600 "$WT/.devflow-tmp/unreadable"
    [ "$rc" -eq 0 ] || { cat "$TMP_DIR/commit.err"; false; }
    [ "$(git -C "$WT" ls-tree -r --name-only "${out%% *}" | LC_ALL=C sort | tr '\n' ' ')" = "new.txt tracked.txt " ]
}

@test "commit: 利用者の除外ファイル（core.excludesFile）で ignore しているファイルは tree に入れない" {
    echo '*.local' > "$TMP_DIR/global-ignore"
    git -C "$WT" config core.excludesFile "$TMP_DIR/global-ignore"
    echo x > "$WT/secret.local"
    echo new > "$WT/new.txt"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "$(git -C "$WT" ls-tree -r --name-only "${output%% *}" | LC_ALL=C sort | tr '\n' ' ')" = "new.txt tracked.txt " ]
}

@test "commit: skip-worktree が付き作業ツリーに無いパスは、削除ではなく index の中身で tree に入る" {
    echo staged > "$WT/tracked.txt"
    git -C "$WT" add tracked.txt
    git -C "$WT" update-index --skip-worktree tracked.txt
    rm "$WT/tracked.txt"

    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    [ "$(git -C "$WT" cat-file blob "${output%% *}:tracked.txt")" = staged ]
}

@test "commit: git の work tree でない・commit が無い worktree は exit 1 で stdout に何も出さない" {
    mkdir "$TMP_DIR/plain" "$TMP_DIR/unborn"
    git -C "$TMP_DIR/unborn" init -q
    for dir in "$TMP_DIR/plain" "$TMP_DIR/unborn" "$TMP_DIR/missing"; do
        run --separate-stderr bash "$SCRIPT" commit "$dir"
        [ "$status" -eq 1 ]
        [ -z "$output" ]
    done
}

@test "clone: HEAD・index は worktree と同じ、作業ツリーは commit の tree（git diff・--cached・HEAD の各形で worktree と同じ差分が出る）" {
    echo two > "$WT/other.txt"
    echo hidden > "$WT/hidden.txt"
    git -C "$WT" add -A
    git -C "$WT" -c user.name=t -c user.email=t@example.com commit -q -m more
    echo staged > "$WT/tracked.txt"
    git -C "$WT" add tracked.txt
    echo unstaged > "$WT/other.txt"
    echo new > "$WT/new.txt"
    echo hidden-staged > "$WT/hidden.txt"
    git -C "$WT" add hidden.txt
    git -C "$WT" update-index --skip-worktree hidden.txt
    rm "$WT/hidden.txt"
    run --separate-stderr bash "$SCRIPT" commit "$WT"
    [ "$status" -eq 0 ]
    sha="${output%% *}"
    before="$(worktree_state)"
    run --separate-stderr env VERIFY_SNAPSHOT_CLONE_ROOT="$TMP_DIR" bash "$SCRIPT" clone "$WT" "$sha"
    [ "$status" -eq 0 ]
    clone="$output"
    [ "$(worktree_state)" = "$before" ]
    [ "$(git -C "$clone" rev-parse HEAD)" = "$(git -C "$WT" rev-parse HEAD)" ]
    [ "$(cat "$clone/other.txt")" = unstaged ]
    [ "$(cat "$clone/hidden.txt")" = hidden-staged ]
    [ "$(git -C "$clone" diff --cached --name-only | LC_ALL=C sort | tr '\n' ' ')" = "hidden.txt tracked.txt " ]
    [ "$(git -C "$clone" diff --name-only | LC_ALL=C sort | tr '\n' ' ')" = "new.txt other.txt " ]
    [ "$(git -C "$clone" diff --name-only HEAD | LC_ALL=C sort | tr '\n' ' ')" = "hidden.txt new.txt other.txt tracked.txt " ]
    [ "$(git -C "$clone" ls-files new.txt)" = new.txt ]
}

@test "remove: clone が作った名前のディレクトリ（書き込み不可の中身も）だけを消し、他のパスは消さない" {
    mkdir -p "$TMP_DIR/devflow-verify.abcd1234/cache" "$TMP_DIR/other"
    : > "$TMP_DIR/devflow-verify.abcd1234/cache/x"
    chmod 555 "$TMP_DIR/devflow-verify.abcd1234/cache"
    ln -s "$TMP_DIR/other" "$TMP_DIR/devflow-verify.link"

    run bash "$SCRIPT" remove "$TMP_DIR/devflow-verify.abcd1234"
    [ "$status" -eq 0 ]
    [ ! -e "$TMP_DIR/devflow-verify.abcd1234" ]

    bash "$SCRIPT" remove "$TMP_DIR/other"
    bash "$SCRIPT" remove "$TMP_DIR/devflow-verify.link"
    bash "$SCRIPT" remove "$WT"
    [ -d "$TMP_DIR/other" ] && [ -d "$WT" ] && [ -L "$TMP_DIR/devflow-verify.link" ]
}
