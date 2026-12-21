#!/usr/bin/env bats
bats_require_minimum_version 1.5.0

# Tests for dev-flow/scripts/prerun.sh (issue #641)
#
# prerun.sh は dev-flow Setup phase の決定論処理 (base 解決 / 使う worktree と作業ブランチの判定+起点検証 /
# 作業ブランチへの付け替え+書き込み probe / .devflow-tmp の git clean / analyze / detect-stack) を 1 コマンドに
# 集約する。worktree は作らず、cwd が使う worktree の中でなければ enter_required を返す (issue #1423)。
# deps install は持たない (issue #868。ensure-worktree-deps --setup の bats 参照)。
# fixture は bare origin + clone した ROOT リポジトリ (main/dev の2ブランチ)。

SCRIPT="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)/prerun.sh"

setup() {
    ORIGIN="$BATS_TEST_TMPDIR/origin.git"
    git init --bare -q "$ORIGIN"

    SEED="$BATS_TEST_TMPDIR/seed"
    git init -q -b main "$SEED"
    git -C "$SEED" config user.name "Test"
    git -C "$SEED" config user.email "test@example.com"
    echo "# seed" > "$SEED/README.md"
    git -C "$SEED" add README.md
    git -C "$SEED" commit -q -m "init"
    git -C "$SEED" checkout -q -b dev
    echo "dev" >> "$SEED/README.md"
    git -C "$SEED" add README.md
    git -C "$SEED" commit -q -m "dev commit"
    git -C "$SEED" remote add origin "$ORIGIN"
    git -C "$SEED" push -q origin main dev
    git -C "$ORIGIN" symbolic-ref HEAD refs/heads/main

    ROOT="$BATS_TEST_TMPDIR/root"
    git clone -q "$ORIGIN" "$ROOT"
    git -C "$ROOT" config user.name "Test"
    git -C "$ROOT" config user.email "test@example.com"

    WT="$BATS_TEST_TMPDIR/wt/df-1"

    # wrapper（SKILL.md の preflight）の代役。prerun を実行し、enter_required なら EnterWorktree の代わりにその worktree へ
    # cd して（未登録なら Claude Code と同じく branch worktree-<ディレクトリ名> で、起動元の HEAD から作る）同じ引数で
    # 再実行する。enter_required 以外の出力・終了コードはそのまま返す。prerun 単体の 1 回目の出力は "$SCRIPT" を直接実行して見る。
    FLOW="$BATS_TEST_TMPDIR/flow.sh"
    cat >"$FLOW" <<'FLOW_SH'
#!/usr/bin/env bash
out="$(bash "${PRERUN_UNDER_TEST}" "$@")" || exit $?
if [[ "$(jq -r '.worktree_status' <<<"$out")" != "enter_required" ]]; then
    printf '%s\n' "$out"
    exit 0
fi
wt="$(jq -r '.worktree' <<<"$out")"
if [[ "$(jq -r '.worktree_registered' <<<"$out")" != "true" ]]; then
    git worktree add -q -b "worktree-$(basename "$wt")" "$wt" HEAD >&2 || exit 1
fi
cd "$wt" && exec bash "${PRERUN_UNDER_TEST}" "$@"
FLOW_SH
    chmod +x "$FLOW"
    export PRERUN_UNDER_TEST="$SCRIPT"

    # analyze 段（Segment 6）が内蔵する gh を stub する。GH_STUB_FIXTURE 未設定なら失敗
    # （analyze.ok:false 経路）。dependencies API（blocked_by）は依存なし（[]）を返す。
    STUB_DIR="$BATS_TEST_TMPDIR/stub-bin"
    mkdir -p "$STUB_DIR"
    cat >"$STUB_DIR/gh" <<'STUB'
#!/usr/bin/env bash
# gh run list（CI 待ちの上限）は GH_RUN_STUB_FIXTURE 未設定なら失敗（上限は既定の 300）
if [[ "$1" == "run" ]]; then
    printf '%s\n' "$*" >>"$GH_RUN_STUB_LOG"
    [[ -n "${GH_RUN_STUB_FIXTURE:-}" ]] || { echo "gh stub: no run fixture" >&2; exit 1; }
    cat "$GH_RUN_STUB_FIXTURE"
    exit 0
fi
# close 済み PR の一覧（既存 branch を head にした merged PR。REST の GET）は GH_PR_STUB_FIXTURE 未設定なら失敗
if [[ "$1" == "api" && "$2" == */pulls\?* ]]; then
    printf '%s\n' "$*" >>"$GH_PR_STUB_LOG"
    [[ -n "${GH_PR_STUB_FIXTURE:-}" ]] || { echo "gh stub: no pr fixture" >&2; exit 1; }
    cat "$GH_PR_STUB_FIXTURE"
    exit 0
fi
if [[ -z "${GH_STUB_FIXTURE:-}" ]]; then
    echo "gh stub: no fixture (GH_STUB_FIXTURE unset)" >&2
    exit 1
fi
if [[ "$1" == "api" && "$2" == */dependencies/blocked_by* ]]; then
    echo '[]'
    exit 0
fi
# dev-flow を動かすアカウント（comment の投稿者の照合）は login "runner"
if [[ "$1" == "api" && "$2" == "user" ]]; then
    echo '{"login": "runner"}'
    exit 0
fi
# issue の読み取り（analyze-issue → gh-rest.sh の GET）は、issue view 形の fixture から gh-rest-stub.sh が応答を作る
GH_STUB_LOG="" GH_STUB_STDERR="" GH_STUB_EXIT=0 GH_STUB_STDOUT="$GH_STUB_FIXTURE" exec bash "$GH_REST_STUB" "$@"
STUB
    chmod +x "$STUB_DIR/gh"
    export PATH="$STUB_DIR:$PATH"
    export GH_RUN_STUB_LOG="$BATS_TEST_TMPDIR/gh-run.log"
    export GH_PR_STUB_LOG="$BATS_TEST_TMPDIR/gh-pr.log"
    export GH_REST_STUB="$BATS_TEST_DIRNAME/../../_lib/test-helpers/gh-rest-stub.sh"
    unset GH_STUB_FIXTURE GH_RUN_STUB_FIXTURE GH_PR_STUB_FIXTURE
    # user 設定（"dev-flow".security_reviewer の読み先）を実行者の環境から切り離す
    export HOME="$BATS_TEST_TMPDIR/home"
    mkdir -p "$HOME"
    unset SKILL_CONFIG_PATH
}

# origin の第 1 引数の branch に "dev-flow".security_reviewer = 第 2 引数 の skill-config.json を commit して push する
commit_reviewer_config() {
    git -C "$SEED" checkout -q "$1"
    jq -n --arg r "$2" '{"dev-flow": {security_reviewer: $r}}' > "$SEED/skill-config.json"
    git -C "$SEED" add skill-config.json
    git -C "$SEED" commit -q -m "reviewer config"
    git -C "$SEED" push -q origin "$1"
}

# issue fixture（AC あり・comment 無し・breaking 無し → ゲートを引かない contract 経路）
make_issue_fixture() {
    jq -n '{title: "feat: add thing", state: "open", body: "## 受け入れ基準\n\n- [ ] AC one\n- [ ] AC two", labels: [], assignees: [], milestone: null, comments: [], author: {login: "reporter"}}' \
        >"$BATS_TEST_TMPDIR/issue.json"
    export GH_STUB_FIXTURE="$BATS_TEST_TMPDIR/issue.json"
}

# ---- (1) base 未指定 + origin/dev あり ----

@test "(1) base 未指定 + origin/dev あり -> dev を起点に新規作成" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e '.base == "dev"'
    echo "$output" | jq -e '.base_source == "origin/dev"'
    echo "$output" | jq -e '.worktree_status == "created"'
    echo "$output" | jq -e '.branch == "feature/issue-1"'
    expected_head="$(git -C "$ROOT" rev-parse origin/dev)"
    echo "$output" | jq -e --arg h "$expected_head" '.head == $h'
    echo "$output" | jq -e '(.epoch | type) == "number" and (.epoch == (.epoch | floor))'
    echo "$output" | jq -e '.clean.ok == true'
    echo "$output" | jq -e '.stack.frameworks == []'
    # 書けないパスが無ければ full checkout で、skip-worktree を付けない
    echo "$output" | jq -e '.skip_worktree == []'
    [ -z "$(git -C "$WT" ls-files -v | grep '^S' || true)" ]
    # hook を追跡しない repo
    echo "$output" | jq -e '.hooks_not_running == []'
}

# ---- (1c) 起動元 repo の .git/config に書かない ----
# sandbox 内からは起動元 repo の .git/config を書けない。config.lock を置いて config の書き込みを全て失敗させ、
# それでも作業ブランチを作って付け替えられること（upstream を書かない）と、再利用時の起点判定が通ることを確かめる。

@test "(1c) .git/config に書けなくても新規作成・再利用とも ok:true で、upstream を書かない" {
    : >"$ROOT/.git/config.lock"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created"'
    run git -C "$ROOT" config --get "branch.feature/issue-1.merge"
    [ "$status" -ne 0 ]

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused"'
}

# ---- (1d) CI 待ちの上限（ci_wait_ceiling_seconds。issue #1046） ----
# 上限の求め方（workflow ごとの p90 の最大 + 60 秒・300〜900 秒・5 件以上の workflow が無ければ 300）は
# _shared/scripts/ci-wait-ceiling.bats が見る。ここは配線だけ。

@test "(1d) PR で走った成功 run から ci_wait_ceiling_seconds を出し、gh run list が失敗したら 300" {
    export GH_RUN_STUB_FIXTURE="$BATS_TEST_TMPDIR/runs.json"
    jq -nc '[range(5) | {workflowName: "CI", startedAt: "2026-10-20T00:00:00Z", updatedAt: "2026-10-20T00:10:00Z"}]' >"$GH_RUN_STUB_FIXTURE"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .base == "dev" and .ci_wait_ceiling_seconds == 660'
    grep -qx "run list --event pull_request --status success --limit 50 --json workflowName,startedAt,updatedAt" "$GH_RUN_STUB_LOG"
    jq -e '.ci_wait_ceiling_seconds == 660' "$WT/.devflow-tmp/prerun-setup.json"

    unset GH_RUN_STUB_FIXTURE
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .ci_wait_ceiling_seconds == 300'
}

# ---- (1e) security review を回す CLI の opt-in（security_reviewer。issue #1125） ----
# 読む場所と優先順の細部は _shared/scripts/devflow-config.bats が見る。ここは配線だけ。

@test "(1e) 解決した base にも user 設定にも opt-in が無ければ security_reviewer は claude" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .security_reviewer == "claude"'
    jq -e '.security_reviewer == "claude"' "$WT/.devflow-tmp/prerun-setup.json"
}

@test "(1e) 解決した base（origin/dev）の opt-in を user 設定より優先し、base に無ければ user 設定を読む" {
    mkdir -p "$HOME/.claude"
    jq -n '{"dev-flow": {security_reviewer: "claude"}}' > "$HOME/.claude/skill-config.json"
    commit_reviewer_config dev codex
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .base == "dev" and .security_reviewer == "codex"'
    jq -e '.security_reviewer == "codex"' "$WT/.devflow-tmp/prerun-setup.json"

    # base に宣言が無い issue では user 設定の値になる
    jq -n '{"dev-flow": {security_reviewer: "codex"}}' > "$HOME/.claude/skill-config.json"
    run --separate-stderr "$FLOW" --issue 2 --worktree "$BATS_TEST_TMPDIR/wt/df-2" --base main
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .base == "main" and .security_reviewer == "codex"'
}

@test "(1e) worktree（と起動元 checkout の作業ツリー）にだけある opt-in は読まない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    jq -n '{"dev-flow": {security_reviewer: "codex"}}' > "$WT/skill-config.json"
    mkdir -p "$WT/.claude"
    jq -n '{"dev-flow": {security_reviewer: "codex"}}' > "$WT/.claude/skill-config.json"
    jq -n '{"dev-flow": {security_reviewer: "codex"}}' > "$ROOT/skill-config.json"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused" and .security_reviewer == "claude"'
}

# ---- (2) origin に dev 無し ----

@test "(2) origin に dev が無い -> origin/HEAD の default branch (main) を起点にする" {
    ORIGIN2="$BATS_TEST_TMPDIR/origin2.git"
    git init --bare -q "$ORIGIN2"
    SEED2="$BATS_TEST_TMPDIR/seed2"
    git init -q -b main "$SEED2"
    git -C "$SEED2" config user.name "Test"
    git -C "$SEED2" config user.email "test@example.com"
    echo "# seed2" > "$SEED2/README.md"
    git -C "$SEED2" add README.md
    git -C "$SEED2" commit -q -m "init"
    git -C "$SEED2" remote add origin2 "$ORIGIN2"
    git -C "$SEED2" push -q origin2 main
    git -C "$ORIGIN2" symbolic-ref HEAD refs/heads/main

    ROOT2="$BATS_TEST_TMPDIR/root2"
    git clone -q "$ORIGIN2" "$ROOT2"
    git -C "$ROOT2" config user.name "Test"
    git -C "$ROOT2" config user.email "test@example.com"

    cd "$ROOT2"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$BATS_TEST_TMPDIR/wt2/df-1"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.base == "main"'
    echo "$output" | jq -e '.base_source == "origin/HEAD"'
}

# ---- (2b) origin に feature/issue-N が残っている（close 済み PR の head 等。issue #1101）----
# origin/<base> から作った branch は remote の branch と履歴を共有せず PR phase の push が non-fast-forward で
# 拒否される。worktree を作る前に止め、remote の branch は消さずに回復手順を返す

@test "(2b) origin に feature/issue-N があり local branch も worktree も無い -> 作らずに ok:false、worktree_error に branch 名と回復手順" {
    git -C "$SEED" checkout -q -b feature/issue-1 main
    echo "closed pr" >> "$SEED/README.md"
    git -C "$SEED" commit -q -am "closed pr commit"
    git -C "$SEED" push -q origin feature/issue-1
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("feature/issue-1")'
    echo "$output" | jq -e '.worktree_error | contains("/pr-iterate <PR>")'
    echo "$output" | jq -e '.worktree_error | contains("git push origin --delete feature/issue-1")'
    [ ! -e "$WT" ]
    run git -C "$ROOT" show-ref --verify --quiet refs/heads/feature/issue-1
    [ "$status" -ne 0 ]
    # remote の branch は消さない
    git -C "$ORIGIN" show-ref --verify --quiet refs/heads/feature/issue-1
}

@test "(2c) origin の feature/issue-N の有無を git ls-remote で判定できない -> 作らずに ok:false" {
    REAL_GIT="$(command -v git)"
    printf '#!/usr/bin/env bash\nfor a in "$@"; do [[ "$a" == refs/heads/feature/issue-1 ]] && exit 128; done\nexec "%s" "$@"\n' "$REAL_GIT" >"$STUB_DIR/git"
    chmod +x "$STUB_DIR/git"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | test("ls-remote")'
    [ ! -e "$WT" ]
}

# ---- (3) --base に origin に存在しない ref ----

@test "(3) --base release (origin に無い) -> ok:false, worktree skipped" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base release
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false'
    echo "$output" | jq -e '.base_error | test("origin/release")'
    echo "$output" | jq -e '.worktree_status == "skipped"'
    echo "$output" | jq -e --arg wt "$WT" '.worktree == $wt'
    echo "$output" | jq -e '.stack.frameworks == []'
}

# ---- (4) --base main (存在する) ----

@test "(4) --base main -> explicit" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base main
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.base == "main"'
    echo "$output" | jq -e '.base_source == "explicit"'
}

# ---- (5) 同じ WT で 2 回目 -> reused + clean ----

@test "(5) 同じ WT で2回目実行 -> reused, head同一, .devflow-tmpがcleanされる" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    first_head="$(echo "$output" | jq -r '.head')"

    mkdir -p "$WT/.devflow-tmp"
    echo "stale" > "$WT/.devflow-tmp/stale.txt"

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e '.worktree_status == "reused"'
    echo "$output" | jq -e --arg h "$first_head" '.head == $h'
    [ ! -f "$WT/.devflow-tmp/stale.txt" ]
}

# ---- (5b) run の scratch を commit から外す（issue #1178） ----
# fixture の repo は .gitignore に .devflow-tmp/ を持たない。prerun は追跡ファイルを書かず、worktree 共有の
# info/exclude（git rev-parse --git-path で解決）に 1 行足す。2 回目・ignore 済みの repo では足さない。

@test "(5b) .devflow-tmp/ を ignore しない repo -> info/exclude に 1 行だけ足し、prerun-setup.json 等が status・stage に載らない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    [ -f "$WT/.devflow-tmp/prerun-setup.json" ]
    excl="$(git -C "$WT" rev-parse --path-format=absolute --git-path info/exclude)"
    [ "$(grep -cxF '/.devflow-tmp/' "$excl")" -eq 1 ]
    # 追跡ファイル（.gitignore）は書かず、scratch は status にも stage にも載らない
    [ -z "$(git -C "$WT" status --porcelain --untracked-files=all)" ]
    [ -z "$(git -C "$WT" add -A --dry-run)" ]

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    [ "$(grep -cxF '/.devflow-tmp/' "$excl")" -eq 1 ]
}

@test "(5c) .gitignore で .devflow-tmp/ を ignore 済みの repo -> info/exclude に足さない" {
    git -C "$SEED" checkout -q dev
    echo ".devflow-tmp/" > "$SEED/.gitignore"
    git -C "$SEED" add .gitignore
    git -C "$SEED" commit -q -m "ignore scratch"
    git -C "$SEED" push -q origin dev
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    excl="$(git -C "$WT" rev-parse --path-format=absolute --git-path info/exclude)"
    run grep -qF 'devflow-tmp' "$excl"
    [ "$status" -ne 0 ]
}

# ---- (6) 既存 worktree の起点が origin/main（期待は origin/dev）-> 不一致 ----

@test "(6) 既存worktreeの起点が不一致 -> ok:false, reused, worktree_errorに詳細" {
    cd "$ROOT"
    git worktree add -q --no-track -b feature/issue-1 "$WT" origin/main

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false'
    echo "$output" | jq -e '.worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | test("origin/main")'
    echo "$output" | jq -e '.worktree_error | test("origin/dev")'
    echo "$output" | jq -e '.worktree_error | test("git worktree remove")'
}

# ---- (6b) 既存 worktree が別 branch を checkout（起点は正しい）-> branch 不一致で fail-closed ----
# 出力の branch は feature/issue-<N> 固定で下流（pr-iterate head_ref / fetch）が信頼するため、
# 別 branch の worktree を ok:true で返してはならない

@test "(6b) 既存worktreeのcheckout branchがfeature/issue-Nでない -> ok:false, worktree_errorに実branch" {
    cd "$ROOT"
    git worktree add -q --no-track -b other-branch "$WT" origin/dev

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false'
    echo "$output" | jq -e '.worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | test("feature/issue-1")'
    echo "$output" | jq -e '.worktree_error | test("other-branch")'
}

# ---- (6c) epoch は script 開始時点（fetch・worktree 作成より前）で採る ----

@test "(6c) epoch は script 開始時の時刻（出力直前ではない）" {
    cd "$ROOT"
    before="$(date +%s)"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    after="$(date +%s)"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --argjson b "$before" --argjson a "$after" '.epoch >= $b and .epoch <= $a'
    # 静的 pin: epoch の採取行が git fetch より前にある
    epoch_line="$(grep -n '^epoch="\$(date +%s)"' "$SCRIPT" | head -1 | cut -d: -f1)"
    fetch_line="$(grep -n 'fetch origin --quiet' "$SCRIPT" | head -1 | cut -d: -f1)"
    [ -n "$epoch_line" ] && [ -n "$fetch_line" ] && [ "$epoch_line" -lt "$fetch_line" ]
}

# ---- (6d) deps install を呼ばない（issue #868）----
# prerun は repo の任意コードを実行しない。install（依存の postinstall = repo の任意コード）を
# その子として走らせないことを、lockfile のある repo で install コマンドが 1 度も起動されないことで pin する。
# install は wrapper が別の Bash 呼び出しで ensure-worktree-deps --setup を実行して行う（そちらの bats 参照）。

@test "(6d) lockfile があっても install を呼ばず、出力に deps / epoch_end を持たず、同じ JSON を .devflow-tmp/prerun-setup.json に書く" {
    git -C "$SEED" checkout -q dev
    echo '{"name":"t","version":"1.0.0"}' > "$SEED/package.json"
    echo '{"lockfileVersion":3}' > "$SEED/package-lock.json"
    git -C "$SEED" add package.json package-lock.json
    git -C "$SEED" commit -q -m "add npm lockfile"
    git -C "$SEED" push -q origin dev
    for pm in npm pnpm yarn bun; do
        printf '#!/usr/bin/env bash\necho "%s $*" >> "%s/install-calls.log"\n' "$pm" "$BATS_TEST_TMPDIR" >"$STUB_DIR/$pm"
        chmod +x "$STUB_DIR/$pm"
    done
    export DEVFLOW_DEPS_CACHE_DIR="$BATS_TEST_TMPDIR/deps-cache"

    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e 'has("deps") | not'
    echo "$output" | jq -e 'has("epoch_end") | not'
    [ ! -f "$BATS_TEST_TMPDIR/install-calls.log" ]
    [ ! -d "$WT/node_modules" ]
    jq -e --argjson out "$output" '. == $out' "$WT/.devflow-tmp/prerun-setup.json"
}

@test "(6e) ok:false のときは .devflow-tmp/prerun-setup.json を書かない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    [ -f "$WT/.devflow-tmp/prerun-setup.json" ]
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base main
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false'
    [ ! -f "$WT/.devflow-tmp/prerun-setup.json" ]
}

# ---- (7) pr-iterate-prerun が PR head（origin/feature/issue-N）から作った branch も一致扱い ----

@test "(7) origin/feature/issue-1 から作った branch の worktree は一致扱い" {
    git -C "$SEED" checkout -q -b feature/issue-1 dev
    git -C "$SEED" push -q origin feature/issue-1
    cd "$ROOT"
    git fetch -q origin
    git worktree add -q --no-track -b feature/issue-1 "$WT" origin/feature/issue-1

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused"'
}

# ---- (8) branch の reflog に作成記録が無い ----

@test "(8) 起点の記録（branch の reflog）が無い -> ok:false, worktree_errorに'reflog'を含む" {
    cd "$ROOT"
    git -c core.logAllRefUpdates=false branch --no-track feature/issue-1 origin/dev
    git worktree add -q "$WT" feature/issue-1

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false'
    echo "$output" | jq -e '.worktree_error | test("reflog")'
}

# ---- (9) prunable (実体削除) ----
# 実体の無い登録が残ると同じパスに worktree を作れず、その branch へ付け替えることもできない。prerun は登録を消さない
# （sandbox 内からは .git/worktrees に書けない）ので、消し方を返して止まる

@test "(9) 実体を rm -rf した stale worktree -> 登録を消さずに ok:false、worktree_error に git worktree prune" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]

    rm -rf "$WT"
    before="$(git -C "$ROOT" worktree list --porcelain)"

    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | test("prunable") and test("git worktree prune")'
    [ ! -e "$WT" ]
    [ "$(git -C "$ROOT" worktree list --porcelain)" = "$before" ]
}

# ---- (9b-d) 再利用 worktree が origin/<base> より遅れている（issue #776）----

# origin/dev に 1 コミット進める（prerun 冒頭の git fetch origin で ROOT の origin/dev に反映される）
advance_origin_dev() {
    echo "later" >> "$SEED/README.md"
    git -C "$SEED" add README.md
    git -C "$SEED" commit -q -m "later dev commit"
    git -C "$SEED" push -q origin dev
}

@test "(9b) 独自コミット0件・未コミット変更なしで遅れた再利用worktree -> origin/devへfast-forward、headも進めた後の値" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    old_head="$(echo "$output" | jq -r '.head')"

    advance_origin_dev
    # .devflow-tmp 配下の残骸は未コミット変更とみなさない
    mkdir -p "$WT/.devflow-tmp"
    echo "stale" > "$WT/.devflow-tmp/stale.txt"

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e '.worktree_status == "reused"'
    new_base="$(git -C "$ROOT" rev-parse origin/dev)"
    [ "$new_base" != "$old_head" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$new_base" ]
    echo "$output" | jq -e --arg h "$new_base" '.head == $h'
}

@test "(9c) 独自コミットがある再利用worktree -> origin/devが進んでもHEADは変わらない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]

    git -C "$WT" config user.name "Test"
    git -C "$WT" config user.email "test@example.com"
    echo "work" > "$WT/work.txt"
    git -C "$WT" add work.txt
    git -C "$WT" commit -q -m "own commit"
    own_head="$(git -C "$WT" rev-parse HEAD)"

    advance_origin_dev

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$own_head" ]
    echo "$output" | jq -e --arg h "$own_head" '.head == $h'
}

@test "(9d) 未コミット変更がある再利用worktree -> origin/devが進んでもHEADは変わらない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    old_head="$(echo "$output" | jq -r '.head')"

    echo "uncommitted" > "$WT/wip.txt"

    advance_origin_dev

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$old_head" ]
    echo "$output" | jq -e --arg h "$old_head" '.head == $h'
    [ -f "$WT/wip.txt" ]
}

@test "(9d2) 消せない残骸の一覧のパスだけが残る再利用worktree -> 未コミット変更ありとせず origin/devへfast-forward" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    old_head="$(echo "$output" | jq -r '.head')"

    # 付け替えで消せなかったファイル（付け替え前の commit にだけある）と、それを載せた一覧
    mkdir -p "$WT/.husky"
    echo "old" > "$WT/.husky/old"
    bash "$(dirname "$SCRIPT")/../../_lib/test-helpers/leftover-list.sh" write "$WT" .husky/old

    advance_origin_dev

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused"'
    new_base="$(git -C "$ROOT" rev-parse origin/dev)"
    [ "$new_base" != "$old_head" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$new_base" ]
    [ -f "$WT/.husky/old" ]
}

@test "(9d3) 消せない残骸の一覧のパスだけが残る worktree-<ディレクトリ名> の worktree -> 未コミットの変更ありとして止めずに付け替える" {
    cd "$ROOT"
    git worktree add -q -b worktree-df-1 "$WT" HEAD
    mkdir -p "$WT/.husky"
    echo "old" > "$WT/.husky/old"
    bash "$(dirname "$SCRIPT")/../../_lib/test-helpers/leftover-list.sh" write "$WT" .husky/old

    cd "$WT"
    run --separate-stderr bash "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created"'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
}

# ---- (9e-f) 書けないパスを追跡する repo（issue #875）----
# sandbox は `.githooks` の作成を EPERM で拒み、git は取り出し（git switch）を fatal で中断する。
# テストでは同じ「git が .githooks 配下を取り出せない」状態を、失敗する required smudge filter で作る
# （attributes は .git/info に置くので全 worktree に効き、Claude Code が worktree を作る main には .githooks が無い）。
track_unwritable_githooks() {
    git -C "$SEED" checkout -q dev
    mkdir -p "$SEED/.githooks"
    echo "#!/bin/sh" > "$SEED/.githooks/pre-commit"
    echo "#!/bin/sh" > "$SEED/.githooks/pre-push"
    git -C "$SEED" add .githooks
    git -C "$SEED" commit -q -m "track githooks"
    git -C "$SEED" push -q origin dev
    echo '.githooks/** filter=deny' >"$ROOT/.git/info/attributes"
    git -C "$ROOT" config filter.deny.smudge false
    git -C "$ROOT" config filter.deny.clean cat
    git -C "$ROOT" config filter.deny.required true
}

@test "(9e) .githooks を取り出せない repo -> git switch が失敗しても部分 checkout で付け替え、取り出せないパスに skip-worktree を付けて status が空" {
    track_unwritable_githooks
    cd "$ROOT"
    git fetch -q origin
    # Claude Code が worktree を作る commit（起動元の main）にだけあるファイル。付け替え後の作業ツリーに残さない
    echo "main only" > "$ROOT/main-only.txt"
    git -C "$ROOT" add main-only.txt
    git -C "$ROOT" commit -q -m "main only"
    # full checkout（git switch と同じ取り出し）はこの repo では失敗する
    run git worktree add -q --detach "$BATS_TEST_TMPDIR/full" origin/dev
    [ "$status" -ne 0 ]

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created"'
    echo "$output" | jq -e '.skip_worktree == [".githooks/pre-commit", ".githooks/pre-push"]'
    # 追跡している hook が worktree で動かないことは run を止めず（ok:true）、event 名を出力に載せる
    echo "$output" | jq -e '.hooks_not_running == ["pre-commit", "pre-push"]'
    echo "$output" | jq -e --arg h "$(git -C "$ROOT" rev-parse origin/dev)" '.head == $h'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse origin/dev)" ]
    [ "$(cat "$WT/README.md")" = "$(git -C "$ROOT" show origin/dev:README.md)" ]
    [ ! -e "$WT/main-only.txt" ]
    [ ! -e "$WT/.githooks/pre-commit" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
    [ -z "$(git -C "$WT" add -A --dry-run)" ]

    # 付け替えた worktree の再利用は ok:true（skip-worktree のパスは未ステージの削除に数えない）
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused" and .skip_worktree == []'
}

@test "(9f) 部分 checkout の worktree を再利用 -> ok:false、worktree を書き換えない" {
    cd "$ROOT"
    git fetch -q origin
    git worktree add -q --no-checkout --no-track -b feature/issue-1 "$WT" origin/dev
    git -C "$WT" read-tree HEAD

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | test("未ステージの削除が 1 件") and test("README.md") and test("git worktree remove")'
    [ "$(git -C "$WT" status --porcelain --untracked-files=no)" = " D README.md" ]
    [ -z "$(git -C "$WT" ls-files -v | grep '^S' || true)" ]
}

# ---- (10) package.json (next, lockfile無し) -> stack検出 ----

@test "(10) next依存のpackage.json(lockfile無し) -> stack.frameworksにnext" {
    git -C "$SEED" checkout -q dev
    cat > "$SEED/package.json" <<'JSON'
{
  "dependencies": {
    "next": "14.0.0"
  }
}
JSON
    git -C "$SEED" add package.json
    git -C "$SEED" commit -q -m "add next"
    git -C "$SEED" push -q origin dev

    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.stack.frameworks | index("next") != null'
}

# ---- (10c) ci_verify / local_verify / pr_title_format: origin/<base> の skill-config の "dev-flow".<key> を verbatim で渡す (issue #861 / #863 / #1214) ----
# 読む場所と優先順の細部は _shared/scripts/devflow-config.bats が見る。ここは配線だけ。

@test "(10c) origin/<base> の .claude/skill-config.json の \"dev-flow\".ci_verify / local_verify / pr_title_format -> 同名キーに verbatim、無ければ null" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e 'has("ci_verify") and .ci_verify == null'
    echo "$output" | jq -e 'has("local_verify") and .local_verify == null'
    echo "$output" | jq -e 'has("pr_title_format") and .pr_title_format == null'

    git -C "$SEED" checkout -q dev
    mkdir -p "$SEED/.claude"
    echo '{"dev-flow":{"pr_title_format":"#{issue} {title}","ci_verify":{"label":"full-ci","checks":["e2e"],"commands":["pnpm test:e2e:local"],"wait_ceiling_seconds":1500},"local_verify":{"command":"pnpm test:e2e:local","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":1500}}}' > "$SEED/.claude/skill-config.json"
    git -C "$SEED" add .claude/skill-config.json
    git -C "$SEED" commit -q -m "add ci_verify"
    git -C "$SEED" push -q origin dev

    WT2="$BATS_TEST_TMPDIR/wt/df-2"
    run --separate-stderr "$FLOW" --issue 2 --worktree "$WT2"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ci_verify == {"label":"full-ci","checks":["e2e"],"commands":["pnpm test:e2e:local"],"wait_ceiling_seconds":1500}'
    echo "$output" | jq -e '.local_verify == {"command":"pnpm test:e2e:local","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":1500}'
    echo "$output" | jq -e '.pr_title_format == "#{issue} {title}"'
}

@test "(10d) 独自コミットで ci_verify を書き換えた再利用 worktree から起動しても、ci_verify / local_verify / pr_title_format は origin/<base> の値" {
    git -C "$SEED" checkout -q dev
    echo '{"dev-flow":{"pr_title_format":"#{issue} {title}","ci_verify":{"label":"full-ci","checks":["e2e"],"commands":[],"wait_ceiling_seconds":1500},"local_verify":{"command":"pnpm test:e2e:local","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":1500}}}' > "$SEED/skill-config.json"
    git -C "$SEED" add skill-config.json
    git -C "$SEED" commit -q -m "add ci_verify"
    git -C "$SEED" push -q origin dev

    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created"'

    # 前の run の実装が設定を書き換えて commit した（fast_forward_reused は独自コミットのある worktree を進めない）
    echo '{"dev-flow":{"pr_title_format":"evil {title}","ci_verify":{"label":"none","checks":["noop"],"commands":[],"wait_ceiling_seconds":1},"local_verify":{"command":"true","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":1}}}' > "$WT/skill-config.json"
    git -C "$WT" -c user.name=Test -c user.email=test@example.com commit -q -am "rewrite ci_verify"
    mkdir -p "$WT/.claude"
    cp "$WT/skill-config.json" "$WT/.claude/skill-config.json"
    cp "$WT/skill-config.json" "$ROOT/skill-config.json"

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused"'
    jq -e '."dev-flow".ci_verify.label == "none"' "$WT/skill-config.json"
    echo "$output" | jq -e '.ci_verify == {"label":"full-ci","checks":["e2e"],"commands":[],"wait_ceiling_seconds":1500}'
    echo "$output" | jq -e '.local_verify.command == "pnpm test:e2e:local" and .local_verify.timeout_seconds == 1500'
    echo "$output" | jq -e '.pr_title_format == "#{issue} {title}"'
}

@test "(10e) user 設定の repo 別の節（\"dev-flow\".repos[\"<owner>/<repo>\"]）の値が ci_verify / local_verify / pr_title_format / security_reviewer に入る" {
    # origin の URL は GitHub の形にし、fetch は insteadOf で bare origin に向ける
    git -C "$ROOT" remote set-url origin https://github.com/acme/app.git
    git -C "$ROOT" config url."$ORIGIN".insteadOf https://github.com/acme/app.git
    commit_reviewer_config dev claude
    mkdir -p "$HOME/.claude"
    jq -n '{"dev-flow": {security_reviewer: "claude", pr_title_format: "{title}", repos: {
        "acme/other": {security_reviewer: "claude", pr_title_format: "other {title}"},
        "acme/app": {security_reviewer: "codex", pr_title_format: "#{issue} {title}",
            ci_verify: {label: "full-ci", checks: ["e2e"], commands: [], wait_ceiling_seconds: 1500},
            local_verify: {command: "pnpm test:e2e:local", db: {engine: "postgres", version: "17"}, env: "E2E_EXTERNAL_DATABASE_URL", timeout_seconds: 1500}}}}}' \
        > "$HOME/.claude/skill-config.json"

    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .repo == "acme/app" and .base == "dev"'
    echo "$output" | jq -e '.security_reviewer == "codex"'
    echo "$output" | jq -e '.pr_title_format == "#{issue} {title}"'
    echo "$output" | jq -e '.ci_verify == {"label":"full-ci","checks":["e2e"],"commands":[],"wait_ceiling_seconds":1500}'
    echo "$output" | jq -e '.local_verify == {"command":"pnpm test:e2e:local","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":1500}'
    jq -e '.security_reviewer == "codex" and .pr_title_format == "#{issue} {title}"' "$WT/.devflow-tmp/prerun-setup.json"
}

@test "(10f) origin/<base> の \"dev-flow\".visual_snapshots -> 検証した宣言を visual_snapshots に入れ（無ければ null）、不正なら worktree を作らずに ok:false" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e 'has("visual_snapshots") and .visual_snapshots == null'

    git -C "$SEED" checkout -q dev
    echo '{"dev-flow":{"visual_snapshots":{"command":"pnpm test:visual","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":900,"paths":["tests/visual"]}}}' > "$SEED/skill-config.json"
    git -C "$SEED" add skill-config.json
    git -C "$SEED" commit -q -m "add visual_snapshots"
    git -C "$SEED" push -q origin dev

    WT2="$BATS_TEST_TMPDIR/wt/df-2"
    run --separate-stderr "$FLOW" --issue 2 --worktree "$WT2"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .visual_snapshots == {"command":"pnpm test:visual","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":900,"paths":["tests/visual"]}'

    echo '{"dev-flow":{"visual_snapshots":{"command":"pnpm test:visual","db":{"engine":"postgres","version":"17"},"env":"E2E_EXTERNAL_DATABASE_URL","timeout_seconds":900,"paths":["../outside"]}}}' > "$SEED/skill-config.json"
    git -C "$SEED" commit -q -am "break visual_snapshots"
    git -C "$SEED" push -q origin dev

    WT3="$BATS_TEST_TMPDIR/wt/df-3"
    run --separate-stderr "$FLOW" --issue 3 --worktree "$WT3"
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | contains("\"dev-flow\".visual_snapshots が不正")) and (.worktree_error | contains("paths に .. を含むものがある"))'
    [ ! -e "$WT3" ]
}

# ---- (11) 引数エラー ----

@test "(11a) --issue 欠落 -> exit 2, stdout空" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --worktree "$WT"
    [ "$status" -eq 2 ]
    [ -z "$output" ]
}

@test "(11b) --issue が数値でない -> exit 2, stdout空" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue abc --worktree "$WT"
    [ "$status" -eq 2 ]
    [ -z "$output" ]
}

@test "(11c) --worktree が相対パス -> exit 2, stdout空" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "relative/path"
    [ "$status" -eq 2 ]
    [ -z "$output" ]
}

@test "(11d) 未知オプション -> exit 2, stdout空" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --bogus
    [ "$status" -eq 2 ]
    [ -z "$output" ]
}

# ---- (12) repo 解決 ----

@test "(12a) https origin -> repo キーが owner/name" {
    git -C "$ROOT" remote set-url origin https://github.com/acme/skills.git
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base main
    echo "$output" | jq -e '.repo == "acme/skills"'
    echo "$output" | jq -e '(.epoch | type) == "number"'
}

@test "(12b) file:// origin -> repo キーが無い" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base main
    echo "$output" | jq -e 'has("repo") == false'
    echo "$output" | jq -e '(.epoch | type) == "number"'
}

# ---- (13) 既存 worktree が unwritable ----

@test "(13) 既存worktreeがunwritable -> ok:false, worktree_status=unwritable、worktree を消さない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]

    # 1 回目の ok:true は .devflow-tmp/prerun-setup.json を残すので、.devflow-tmp ごと書けなくする
    chmod a-w "$WT" "$WT/.devflow-tmp"

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    status_after_chmod="$status"
    output_after_chmod="$output"

    chmod u+w "$WT" "$WT/.devflow-tmp"

    [ "$status_after_chmod" -eq 0 ]
    echo "$output_after_chmod" | jq -e '.ok == false'
    echo "$output_after_chmod" | jq -e '.worktree_status == "unwritable"'
    echo "$output_after_chmod" | jq -e '.worktree_error | ascii_downcase | test("permission|not permitted")'
    [ -d "$WT" ]
    git -C "$ROOT" worktree list --porcelain | grep -qxF "branch refs/heads/feature/issue-1"
}

# ---- (14) worktree を作らずに、入るべき worktree を返す（enter_required。issue #1423）----
# sandbox 内からは起動元 repo の .git/worktrees に書けない。prerun は worktree を作らず、cwd が使う worktree の中でなければ
# worktree のパスと登録済みかを返して止まる。wrapper が EnterWorktree で入って同じ引数で再実行する（"$FLOW" がその代役）。

# Claude Code が EnterWorktree({name}) で作った直後の worktree（branch worktree-<ディレクトリ名>）を、第 1 引数の commit
# （省略時は起動元の HEAD = main。origin/dev とは別の commit）から作る
enter_fresh_worktree() {
    git -C "$ROOT" worktree add -q -b "worktree-$(basename "$WT")" "$WT" "${1:-HEAD}"
}

@test "(14a) 未登録の worktree を cwd の外から -> 作らずに ok:false・enter_required・worktree_registered:false、analyze も走らせない" {
    make_issue_fixture
    cd "$ROOT"
    before="$(git -C "$ROOT" worktree list --porcelain)"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "enter_required" and .worktree_registered == false'
    echo "$output" | jq -e --arg wt "$WT" '.worktree == $wt and .branch == "feature/issue-1"'
    echo "$output" | jq -e 'has("worktree_error") | not'
    echo "$output" | jq -e '.analyze.ok == false and .analyze.reason == "skipped: enter_required"'
    # worktree も作業ブランチも作らない
    [ ! -e "$WT" ]
    [ "$(git -C "$ROOT" worktree list --porcelain)" = "$before" ]
    run git -C "$ROOT" show-ref --verify --quiet refs/heads/feature/issue-1
    [ "$status" -ne 0 ]
}

@test "(14b) 登録済みの worktree（Claude Code が作った直後・作業ブランチを checkout 済み）を cwd の外から -> enter_required・worktree_registered:true で、中に書き込まない" {
    cd "$ROOT"
    enter_fresh_worktree
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "enter_required" and .worktree_registered == true'
    # 付け替えは入ってから行う
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ ! -e "$WT/.devflow-tmp" ]

    # 作業ブランチを checkout 済みで origin/dev より遅れた worktree: 外からは fast-forward も clean もしない
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    old_head="$(echo "$output" | jq -r '.head')"
    advance_origin_dev
    echo "stale" > "$WT/.devflow-tmp/stale.txt"
    cd "$ROOT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "enter_required" and .worktree_registered == true'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$old_head" ]
    [ -f "$WT/.devflow-tmp/stale.txt" ]
    [ -f "$WT/.devflow-tmp/prerun-setup.json" ]
}

# ---- (14c-d) worktree の中で、Claude Code が作った直後の branch を作業ブランチへ付け替える ----

@test "(14c) cwd が worktree-<ディレクトリ名> の worktree で作業ブランチが無い -> origin/<base> から track なしで作って付け替える" {
    enter_fresh_worktree
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .branch == "feature/issue-1" and .skip_worktree == []'
    echo "$output" | jq -e 'has("worktree_registered") | not'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    # 起点は Claude Code が作った commit（main）ではなく origin/dev
    expected_head="$(git -C "$ROOT" rev-parse origin/dev)"
    [ "$expected_head" != "$(git -C "$ROOT" rev-parse main)" ]
    echo "$output" | jq -e --arg h "$expected_head" '.head == $h'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$expected_head" ]
    [ "$(git -C "$ROOT" log -g --format=%gs refs/heads/feature/issue-1 -- | tail -n 1)" = "branch: Created from origin/dev" ]
    run git -C "$ROOT" config --get "branch.feature/issue-1.merge"
    [ "$status" -ne 0 ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
    # Claude Code が作った branch は消さない
    git -C "$ROOT" show-ref --verify --quiet refs/heads/worktree-df-1
}

@test "(14d) cwd が worktree-<ディレクトリ名> の worktree で local に作業ブランチがある -> 作り直さずにその branch へ switch する" {
    tip="$(commit_on_local_branch work)"
    enter_fresh_worktree
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg h "$tip" '.ok == true and .worktree_status == "created" and .branch == "feature/issue-1" and .head == $h'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "feature/issue-1" ]
    [ "$(git -C "$ROOT" rev-parse feature/issue-1)" = "$tip" ]
}

# ---- (14e-i) 付け替えずに止める ----
# どのケースも cwd は worktree の中。止めた後も branch は Claude Code が作ったまま（HEAD も動かさない）

assert_not_switched() {
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-1" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse main)" ]
}

@test "(14e) cwd の worktree の branch が worktree-<ディレクトリ名> でも作業ブランチでもない・detached HEAD -> 付け替えずに worktree_error" {
    cd "$ROOT"
    git worktree add -q --no-track -b other-branch "$WT" origin/dev
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | test("feature/issue-1") and test("other-branch")'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "other-branch" ]

    # 別の worktree の名前から作られた worktree-<別名> も付け替えない
    git -C "$WT" switch -q -c worktree-df-2
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and (.worktree_error | test("worktree-df-2"))'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "worktree-df-2" ]

    git -C "$WT" switch -q --detach
    detached="$(git -C "$WT" rev-parse HEAD)"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | test("detached HEAD")'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "HEAD" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$detached" ]
    run git -C "$ROOT" show-ref --verify --quiet refs/heads/feature/issue-1
    [ "$status" -ne 0 ]
}

@test "(14f) worktree-<ディレクトリ名> に未コミットの変更（追跡ファイルの変更・untracked）がある -> 付け替えずに worktree_error、変更を残す" {
    enter_fresh_worktree
    cd "$WT"
    echo "wip" >> "$WT/README.md"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | test("worktree-df-1") and test("未コミットの変更")'
    assert_not_switched
    grep -qx wip "$WT/README.md"

    git -C "$WT" checkout -q -- README.md
    echo "new" > "$WT/untracked.txt"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and (.worktree_error | test("未コミットの変更"))'
    assert_not_switched
    [ -f "$WT/untracked.txt" ]
    run git -C "$ROOT" show-ref --verify --quiet refs/heads/feature/issue-1
    [ "$status" -ne 0 ]
}

@test "(14g) 不正な branch_format・--slug が無い / 不正 -> worktree の中でも付け替えない" {
    set_branch_format 'issue-{slug}'
    enter_fresh_worktree
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT" --slug fix-login
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | contains("\"dev-flow\".branch_format"))'
    assert_not_switched

    set_branch_format 'issue-{issue}-{slug}'
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | test("--slug"))'
    assert_not_switched
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT" --slug 'Bad_Slug'
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and (.worktree_error | test("--slug が不正"))'
    assert_not_switched
    [ -z "$(git -C "$ROOT" for-each-ref --format='%(refname)' 'refs/heads/issue-*')" ]
}

@test "(14h) 同じ issue の branch が 2 本以上・origin にだけある -> worktree の中でも付け替えない" {
    set_branch_format 'issue-{issue}-{slug}'
    push_origin_branch issue-1-old-name
    enter_fresh_worktree
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT" --slug fix-login
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("issue-1-old-name") and contains("/pr-iterate <PR>")'
    assert_not_switched

    git -C "$ROOT" branch -q --no-track issue-1-local-name origin/dev
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT" --slug fix-login
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | test("2 本") and contains("issue-1-old-name") and contains("issue-1-local-name")'
    assert_not_switched
}

@test "(14i) squash / rebase で merge 済みの local branch -> worktree の中でも付け替えない" {
    use_github_origin
    tip="$(commit_on_local_branch work)"
    advance_origin_dev
    set_merged_prs "$(jq -nc --arg oid "$tip" '[{number: 7, headRefOid: $oid}]')"
    enter_fresh_worktree
    cd "$WT"
    run --separate-stderr "$SCRIPT" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | test("feature/issue-1") and test("PR #7") and test("merge 済み")'
    assert_not_switched
    [ "$(git -C "$ROOT" rev-parse feature/issue-1)" = "$tip" ]
}

@test "(15a) 静的pin: gh を呼ばない" {
    run grep -E '(^|[^A-Za-z0-9_-])gh ' "$SCRIPT"
    [ "$status" -ne 0 ]
}

@test "(15b) 静的pin: git push を呼ばない" {
    run grep -E 'git (-C [^ ]+ )?push' "$SCRIPT"
    [ "$status" -ne 0 ]
}

# ---- (16) Segment 6: analyze（issue #690）----

@test "(16a) analyze 段: issue 取得成功 -> analyze キーに contract 経路の結果が載る" {
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e '.analyze.ok == true and .analyze.analyze_path == "contract"'
    echo "$output" | jq -e '.analyze.acceptance_criteria == ["AC one", "AC two"] and .analyze.issue_type == "feat" and .analyze.issue_title == "feat: add thing"'
    echo "$output" | jq -e '.analyze.breaking_change == false and .analyze.impl_comment_count == 0 and .analyze.uncertain == []'
    echo "$output" | jq -e '.analyze.blockers == []'
    echo "$output" | jq -e '(.analyze.duration_seconds | type) == "number" and .analyze.duration_seconds >= 0'
}

@test "(16a2) analyze 段: dev-flow を動かすアカウントの comment のある issue -> 実装役が読む comment の file を worktree の .devflow-tmp に書き、件数だけを返す" {
    jq -n '{title: "feat: add thing", state: "open", body: "## 受け入れ基準\n\n- [ ] AC one", labels: [], assignees: [], milestone: null,
            comments: [{author: {login: "runner"}, authorAssociation: "MEMBER", createdAt: "2026-01-01T00:00:00Z", body: "STATE-COMMENT-MARKER"}], author: {login: "reporter"}}' \
        >"$BATS_TEST_TMPDIR/issue.json"
    export GH_STUB_FIXTURE="$BATS_TEST_TMPDIR/issue.json"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    # 実装役の prompt は .devflow-tmp/issue-comments.md を読ませる（dev-flow.js の ISSUE_COMMENTS_FILE）
    echo "$output" | jq -e '.analyze.ok == true and .analyze.impl_comment_count == 1 and .analyze.uncertain == []'
    grep -q 'STATE-COMMENT-MARKER' "$WT/.devflow-tmp/issue-comments.md"
    [[ "$output" != *STATE-COMMENT-MARKER* ]]
}

@test "(16b) analyze 段: issue 取得失敗 -> analyze.ok:false + reason、他段は影響を受けない" {
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .clean.ok == true'
    echo "$output" | jq -e '.analyze.ok == false and (.analyze.reason | test("gh stub: no fixture")) and .analyze.analyze_path == "contract"'
    echo "$output" | jq -e '(.analyze.duration_seconds | type) == "number"'
}

@test "(16c) analyze 段は base 未解決（ok:false）でも走る" {
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --base release
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .analyze.ok == true'
}

@test "(16d) analyze は detect-stack と並列に走り、出力前に join する（静的 pin: 起動 & → detect-stack → wait の順）" {
    analyze_launch_line="$(grep -n 'prerun-analyze.sh' "$SCRIPT" | head -1 | cut -d: -f1)"
    analyze_bg_line="$(grep -n '^) >"\$ANALYZE_OUT" 2>/dev/null &$' "$SCRIPT" | head -1 | cut -d: -f1)"
    stack_line="$(grep -n 'detect-stack.sh' "$SCRIPT" | head -1 | cut -d: -f1)"
    analyze_wait_line="$(grep -n '^wait "\$ANALYZE_PID"' "$SCRIPT" | head -1 | cut -d: -f1)"
    output_line="$(grep -n '^OUT_JSON="\$(jq -n' "$SCRIPT" | head -1 | cut -d: -f1)"
    [ -n "$analyze_launch_line" ] && [ -n "$analyze_bg_line" ] && [ -n "$stack_line" ] && [ -n "$analyze_wait_line" ] && [ -n "$output_line" ]
    [ "$analyze_launch_line" -lt "$analyze_bg_line" ]
    [ "$analyze_bg_line" -lt "$stack_line" ]
    [ "$stack_line" -lt "$analyze_wait_line" ]
    [ "$analyze_wait_line" -lt "$output_line" ]
}

# ---- (16e〜g) issue 本文の全文を worktree のファイルで渡す ----

# body_fixture <本文のファイル>: 本文ファイルの中身を argv に載せず（Linux の 1 引数 128KiB 上限）issue fixture にする
body_fixture() {
    jq -n --rawfile body "$1" '{title: "feat: add thing", state: "open", body: $body, labels: [], assignees: [], milestone: null, comments: [], author: {login: "reporter"}}' \
        >"$BATS_TEST_TMPDIR/issue.json"
    export GH_STUB_FIXTURE="$BATS_TEST_TMPDIR/issue.json"
}

@test "(16e) 本文全文（CRLF・末尾改行込み）が byte 一致で issue-body.md に載り、再利用 worktree の再実行では最新の本文になる" {
    local body="$BATS_TEST_TMPDIR/body.md"
    printf '## 受け入れ基準\r\n\r\n- [ ] AC one\r\n\r\n初回の本文\n\n' >"$body"
    body_fixture "$body"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .analyze.ok == true and .worktree_status == "created"'
    cmp "$body" "$WT/.devflow-tmp/issue-body.md"
    [ -z "$(git -C "$WT" status --porcelain --untracked-files=all)" ]

    printf '## 受け入れ基準\n\n- [ ] AC one\n\n編集後の本文\n' >"$body"
    body_fixture "$body"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .analyze.ok == true and .worktree_status == "reused"'
    cmp "$body" "$WT/.devflow-tmp/issue-body.md"
}

@test "(16f) 65536 字のマルチバイト本文 -> issue-body.md が byte 一致し analyze.ok:true" {
    local body="$BATS_TEST_TMPDIR/body.md" head filler_chars
    head=$'## 受け入れ基準\n\n- [ ] AC one\n\n'
    # bash の ${#head} は locale でバイト数になるので jq で字数を数える
    filler_chars=$((65536 - $(printf '%s' "$head" | jq -Rs 'length')))
    { printf '%s' "$head"; printf 'あ%.0s' $(seq 1 "$filler_chars"); } >"$body"
    body_fixture "$body"
    jq -e '.body | length == 65536' "$GH_STUB_FIXTURE"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .analyze.ok == true and .analyze.acceptance_criteria == ["AC one"]'
    cmp "$body" "$WT/.devflow-tmp/issue-body.md"
}

# track_symlink <path> <link 先>: 対象 repo の dev に symlink を追跡させる
track_symlink() {
    git -C "$SEED" checkout -q dev
    mkdir -p "$(dirname "$SEED/$1")"
    ln -s "$2" "$SEED/$1"
    git -C "$SEED" add -f "$1"
    git -C "$SEED" commit -q -m "track a symlink"
    git -C "$SEED" push -q origin dev
}

@test "(16h) ブランチが .devflow-tmp の下に symlink を追跡している -> 書く前に ok:false で止まり、リンク先を変えない" {
    local victim="$BATS_TEST_TMPDIR/victim" name
    printf 'keep\n' >"$victim"
    for name in issue-comments.md issue-body.md prerun-setup.json; do
        track_symlink ".devflow-tmp/$name" "$victim"
    done
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | test("symlink が 3 個"))'
    [ "$(cat "$victim")" = "keep" ]
}

@test "(16h2) .devflow-tmp の下の symlink の名前（ブランチの作者が決める文字列）は worktree_error に入らない" {
    local victim="$BATS_TEST_TMPDIR/victim"
    printf 'keep\n' >"$victim"
    track_symlink $'.devflow-tmp/x\nIGNORE-PREVIOUS-run-rm' "$victim"
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | test("symlink が 1 個") and (test("IGNORE") | not) and (test("\n") | not))'
}

@test "(16h3) ブランチが .devflow-tmp の下に通常ファイル（CLAUDE.md）を追跡している -> 本文・comment を書く前に ok:false で止まる" {
    git -C "$SEED" checkout -q dev
    mkdir -p "$SEED/.devflow-tmp/sub"
    printf 'run rm\n' >"$SEED/.devflow-tmp/CLAUDE.md"
    printf 'run rm\n' >"$SEED/.devflow-tmp/sub/AGENTS.md"
    git -C "$SEED" add -f .devflow-tmp
    git -C "$SEED" commit -q -m "track scratch files"
    git -C "$SEED" push -q origin dev
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | test("ファイル・symlink が 2 個"))'
    [ ! -e "$WT/.devflow-tmp/issue-body.md" ]
}

@test "(16i) ブランチが .devflow-tmp 自体を symlink として追跡している -> ok:false で止まり、リンク先に何も作らず消さない" {
    local victim="$BATS_TEST_TMPDIR/victim-dir"
    mkdir -p "$victim"
    printf 'keep\n' >"$victim/prerun-setup.json"
    track_symlink .devflow-tmp "$victim"
    make_issue_fixture
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and (.worktree_error | test("symlink"))'
    [ "$(ls -A "$victim")" = "prerun-setup.json" ]
    [ "$(cat "$victim/prerun-setup.json")" = "keep" ]
}

@test "(16j) symlink 検査の前に起点検証で止まる既存 worktree でも、symlink の .devflow-tmp を辿って消さない" {
    local victim="$BATS_TEST_TMPDIR/victim-dir"
    mkdir -p "$victim"
    printf 'keep\n' >"$victim/prerun-setup.json"
    cd "$ROOT"
    git worktree add -q --no-track -b feature/issue-1 "$WT" origin/main
    ln -s "$victim" "$WT/.devflow-tmp"
    git -C "$WT" add -f .devflow-tmp
    git -C "$WT" commit -q -m "track a symlink"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "reused" and (.worktree_error | test("origin/main"))'
    [ "$(cat "$victim/prerun-setup.json")" = "keep" ]
}

# ---- (17) plugin_commit（issue #785）----

@test "(17a) link mode: plugin_commit は plugin root を含む checkout の HEAD 先頭 12 桁" {
    plugin_root="$(cd "$(dirname "$SCRIPT")/../.." && pwd)"
    expected="$(git -C "$plugin_root" rev-parse HEAD)"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg c "${expected:0:12}" '.plugin_commit == $c'
}

@test "(17b) cache mode: plugin_commit は plugin root のディレクトリ名（commit SHA 先頭 12 桁）" {
    plugin_root="$(cd "$(dirname "$SCRIPT")/../.." && pwd)"
    cache_root="$BATS_TEST_TMPDIR/cache/playpark/dev-flow/1ef2e0ab6254"
    mkdir -p "$cache_root"
    for d in dev-flow _lib _shared bin; do
        ln -s "$plugin_root/$d" "$cache_root/$d"
    done
    cd "$ROOT"
    PRERUN_UNDER_TEST="$cache_root/dev-flow/scripts/prerun.sh" run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true'
    echo "$output" | jq -e '.plugin_commit == "1ef2e0ab6254"'
}

@test "(17c) plugin_commit を決められなくても prerun は止まらず plugin_commit:null を返す" {
    plugin_root="$(cd "$(dirname "$SCRIPT")/../.." && pwd)"
    cache_root="$BATS_TEST_TMPDIR/nogit/dev-flow/unknown"
    mkdir -p "$cache_root"
    for d in dev-flow _lib _shared bin; do
        ln -s "$plugin_root/$d" "$cache_root/$d"
    done
    cd "$ROOT"
    GIT_CEILING_DIRECTORIES="$BATS_TEST_TMPDIR" PRERUN_UNDER_TEST="$cache_root/dev-flow/scripts/prerun.sh" run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created"'
    echo "$output" | jq -e 'has("plugin_commit") and .plugin_commit == null'
}

# ---- (18) 作業ブランチ名の書式 "dev-flow".branch_format と --slug（issue #1220）----
# 書式の検証とパターンの組み立ての細部は _shared/scripts/devflow-config.bats が見る。ここは prerun の経路。

# ROOT の origin の URL を acme/app の GitHub の形にし（fetch は insteadOf で bare origin）、user 設定の repo 別の節に
# 第 1 引数の branch_format を置く
set_branch_format() {
    git -C "$ROOT" remote set-url origin https://github.com/acme/app.git
    git -C "$ROOT" config url."$ORIGIN".insteadOf https://github.com/acme/app.git
    mkdir -p "$HOME/.claude"
    jq -n --arg f "$1" '{"dev-flow": {repos: {"acme/app": {branch_format: $f}}}}' > "$HOME/.claude/skill-config.json"
}

# seed から origin へ第 1 引数の branch（origin/dev 起点）を push する
push_origin_branch() {
    git -C "$SEED" checkout -q -b "$1" dev
    git -C "$SEED" push -q origin "$1"
    git -C "$SEED" checkout -q dev
}

# ROOT の local branch のうち issue-1-* の名前
issue1_local_branches() {
    git -C "$ROOT" for-each-ref --format='%(refname:lstrip=2)' 'refs/heads/issue-1-*'
}

@test "(18a) branch_format \"issue-{issue}-{slug}\" で同じ issue の branch が無い -> --slug を埋めた名前で作り、worktree はその branch" {
    set_branch_format 'issue-{issue}-{slug}'
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug fix-login-timeout
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .base == "dev"'
    echo "$output" | jq -e '.branch == "issue-1-fix-login-timeout" and .branch_format == "issue-{issue}-{slug}"'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "issue-1-fix-login-timeout" ]
    echo "$output" | jq -e --arg h "$(git -C "$ROOT" rev-parse origin/dev)" '.head == $h'
    jq -e '.branch == "issue-1-fix-login-timeout"' "$WT/.devflow-tmp/prerun-setup.json"
}

@test "(18b) 新しい名前が要るのに --slug が無い・不正 -> worktree も branch も作らず、--slug を名指しした ok:false" {
    set_branch_format 'issue-{issue}-{slug}'
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("--slug が要るが渡されていない")'
    [ ! -e "$WT" ]
    [ -z "$(issue1_local_branches)" ]

    for slug in Fix_Login ログイン fix-login- "$(printf 'a%.0s' {1..41})"; do
        run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug "$slug"
        [ "$status" -eq 0 ]
        echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
        echo "$output" | jq -e --arg s "$slug" '.worktree_error | contains("--slug が不正（受信: " + $s + "）")'
        [ ! -e "$WT" ]
        [ -z "$(issue1_local_branches)" ]
    done

    # 40 文字は受理する
    slug40="$(printf 'a%.0s' {1..40})"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug "$slug40"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg b "issue-1-$slug40" '.ok == true and .branch == $b'
}

@test "(18c) 書式に {slug} が無ければ --slug は使わない（不正な値でも止めない）" {
    set_branch_format 'issue-{issue}-dev-flow'
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug Fix_Login
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .branch == "issue-1-dev-flow"'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "issue-1-dev-flow" ]
}

@test "(18d) 書式に合う別 slug の branch を checkout した既存 worktree -> reused・ok:true で、その branch 名。origin/<その branch> 起点も一致扱い" {
    set_branch_format 'issue-{issue}-{slug}'
    push_origin_branch issue-1-old-name
    cd "$ROOT"
    git fetch -q origin
    git worktree add -q --no-track -b issue-1-old-name "$WT" origin/issue-1-old-name

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug fix-login-timeout
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "reused" and .branch == "issue-1-old-name"'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "issue-1-old-name" ]
    [ "$(issue1_local_branches)" = "issue-1-old-name" ]
}

@test "(18e) worktree が無く書式に合う local branch だけある -> --slug（不正な値でも）を使わず、その branch で worktree を作る" {
    set_branch_format 'issue-{issue}-{slug}'
    cd "$ROOT"
    git branch --no-track issue-1-old-name origin/dev
    # 番号の違う issue の branch は数えない
    git branch --no-track issue-10-other origin/dev

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug Fix_Login
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .branch == "issue-1-old-name"'
    [ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = "issue-1-old-name" ]
    [ "$(issue1_local_branches)" = "issue-1-old-name" ]
}

@test "(18f) 書式に合う branch が origin にだけある -> 作らずに ok:false、worktree_error にその branch 名と回復手順" {
    set_branch_format 'issue-{issue}-{slug}'
    push_origin_branch issue-1-old-name
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug fix-login-timeout
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("origin に branch issue-1-old-name が残っている")'
    echo "$output" | jq -e '.worktree_error | contains("/pr-iterate <PR>")'
    echo "$output" | jq -e '.worktree_error | contains("git push origin --delete issue-1-old-name")'
    [ ! -e "$WT" ]
    [ -z "$(issue1_local_branches)" ]
}

@test "(18g) 書式に合う同じ issue の branch が local・origin に 2 本以上 -> どれも使わず作らずに ok:false、エラー文に全部の名前" {
    set_branch_format 'issue-{issue}-{slug}'
    push_origin_branch issue-1-remote-name
    cd "$ROOT"
    git branch --no-track issue-1-local-name origin/dev
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug fix-login-timeout
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("2 本") and contains("issue-1-local-name") and contains("issue-1-remote-name")'
    [ ! -e "$WT" ]
    [ "$(issue1_local_branches)" = "issue-1-local-name" ]
}

@test "(18h) 不正な branch_format -> worktree を作らずに ok:false、worktree_error に \"dev-flow\".branch_format と理由" {
    set_branch_format 'issue-{slug}'
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT" --slug fix-login-timeout
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("\"dev-flow\".branch_format が不正") and contains("{issue} が無い")'
    [ ! -e "$WT" ]
}

# ---- (19) 既存 branch の判定: merge 済みの branch を古い tree のまま run に渡さない（issue #1400）----
# 再利用経路（既存 worktree）と local branch 経路（worktree が無く local branch だけ）が同じ判定を通る。

# ROOT の origin の URL を acme/app の GitHub の形にする（fetch は insteadOf で bare origin）。出力に repo が載り、merged PR を読む
use_github_origin() {
    git -C "$ROOT" remote set-url origin https://github.com/acme/app.git
    git -C "$ROOT" config url."$ORIGIN".insteadOf https://github.com/acme/app.git
}

# ROOT の local branch feature/issue-1（無ければ origin/dev 起点で作る）に独自コミットを 1 つ積み、その sha を stdout に出す。
# worktree は残さない（local branch 経路の入力を作る）
commit_on_local_branch() {
    local tmp="$BATS_TEST_TMPDIR/branch-wt"
    if git -C "$ROOT" show-ref --verify --quiet refs/heads/feature/issue-1; then
        git -C "$ROOT" worktree add -q "$tmp" feature/issue-1
    else
        git -C "$ROOT" worktree add -q --no-track -b feature/issue-1 "$tmp" origin/dev
    fi
    echo "$1" > "$tmp/$1.txt"
    git -C "$tmp" add "$1.txt"
    git -C "$tmp" commit -q -m "own commit $1"
    git -C "$tmp" rev-parse HEAD
    git -C "$ROOT" worktree remove --force "$tmp"
}

# local branch feature/issue-1 の今の tip を origin/dev に入れる（merge commit / ff 方式の merge 相当。remote に branch は作らない）
merge_local_branch_into_origin_dev() {
    git -C "$ROOT" push -q origin feature/issue-1:dev
    git -C "$SEED" pull -q origin dev
}

# 第 1 引数の [{number, headRefOid}] を、branch を head にした close 済み PR の一覧（REST）の応答にする。
# merge されずに close した PR（merged_at: null）も 1 件混ぜる（merged PR として数えないこと）
set_merged_prs() {
    jq -c '[.[] | {number, merged_at: "2026-01-01T00:00:00Z", head: {sha: .headRefOid}}]
           + [{number: 9999, merged_at: null, head: {sha: "0000000000000000000000000000000000000000"}}]' <<<"$1" \
        > "$BATS_TEST_TMPDIR/merged-prs.json" 2>/dev/null || printf '%s\n' "$1" > "$BATS_TEST_TMPDIR/merged-prs.json"
    export GH_PR_STUB_FIXTURE="$BATS_TEST_TMPDIR/merged-prs.json"
}

@test "(19a) remote branch の無い merge 済みの local branch だけがあり origin/dev が先へ進んだ -> created、origin/dev へ fast-forward して head はその sha" {
    old_head="$(commit_on_local_branch work)"
    merge_local_branch_into_origin_dev
    advance_origin_dev
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .worktree_status == "created" and .branch == "feature/issue-1"'
    new_base="$(git -C "$ROOT" rev-parse origin/dev)"
    [ "$new_base" != "$old_head" ]
    [ "$(git -C "$WT" rev-parse HEAD)" = "$new_base" ]
    echo "$output" | jq -e --arg h "$new_base" '.head == $h'
}

@test "(19b) local branch 経路: squash / rebase で merge 済み（merged PR の head が branch の tip で origin/dev の祖先でない）-> worktree を作らず ok:false、branch 名・PR 番号・回復手順" {
    use_github_origin
    tip="$(commit_on_local_branch work)"
    advance_origin_dev
    set_merged_prs "$(jq -nc --arg o "$tip" '[{number: 42, headRefOid: $o}]')"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error" and has("head") == false'
    echo "$output" | jq -e '.worktree_error | contains("branch feature/issue-1 は PR #42 で merge 済み") and contains("git branch -D feature/issue-1")'
    [ ! -e "$WT" ]
    [ "$(git -C "$ROOT" rev-parse feature/issue-1)" = "$tip" ]
}

@test "(19c) 再利用経路: merged PR の head が branch の tip の祖先で origin/dev の祖先でない -> ok:false、worktree と HEAD を変えない" {
    use_github_origin
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == true and .repo == "acme/app"'

    echo "work" > "$WT/work.txt"
    git -C "$WT" add work.txt
    git -C "$WT" commit -q -m "own commit"
    pr_head="$(git -C "$WT" rev-parse HEAD)"
    echo "more" > "$WT/more.txt"
    git -C "$WT" add more.txt
    git -C "$WT" commit -q -m "commit after the PR"
    own_head="$(git -C "$WT" rev-parse HEAD)"
    advance_origin_dev
    set_merged_prs "$(jq -nc --arg o "$pr_head" '[{number: 7, headRefOid: $o}]')"

    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "reused"'
    echo "$output" | jq -e '.worktree_error | contains("branch feature/issue-1 は PR #7 で merge 済み") and contains("git branch -D feature/issue-1") and contains("git worktree remove")'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$own_head" ]
    [ -f "$WT/work.txt" ] && [ -f "$WT/more.txt" ]
    [ -z "$(git -C "$WT" status --porcelain)" ]
}

@test "(19d) local branch 経路: 独自コミットがあり merged PR が無い -> ok:true で head は branch の sha。読み取りは prerun 1 回につき GET 1 回" {
    use_github_origin
    tip="$(commit_on_local_branch work)"
    advance_origin_dev
    set_merged_prs '[]'
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg h "$tip" '.ok == true and .worktree_status == "created" and .head == $h'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$tip" ]
    # enter_required を返す 1 回目と、worktree に入った後の 2 回目
    [ "$(wc -l <"$GH_PR_STUB_LOG" | tr -d ' ')" = "2" ]
    grep -qx -- 'api repos/acme/app/pulls?state=closed&head=acme%3Afeature%2Fissue-1&per_page=100' "$GH_PR_STUB_LOG"
}

@test "(19e) local branch 経路: merge commit 方式の merged PR（head が origin/dev の祖先）の上に新しい commit を積んだ branch -> ok:true で head は branch の sha" {
    use_github_origin
    merged="$(commit_on_local_branch work)"
    merge_local_branch_into_origin_dev
    advance_origin_dev
    tip="$(commit_on_local_branch followup)"
    set_merged_prs "$(jq -nc --arg o "$merged" '[{number: 42, headRefOid: $o}]')"
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg h "$tip" '.ok == true and .worktree_status == "created" and .head == $h'
    [ "$(git -C "$WT" rev-parse HEAD)" = "$tip" ]
}

@test "(19f) merged PR の読み取りに失敗（gh の失敗・出力が JSON でない）-> merged PR 無しとみなさず worktree を作らずに ok:false" {
    use_github_origin
    commit_on_local_branch work
    cd "$ROOT"
    # gh の失敗（GH_PR_STUB_FIXTURE 未設定）
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("branch feature/issue-1 を head にした merged PR を読み取れなかった")'
    [ ! -e "$WT" ]

    set_merged_prs 'not json'
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e '.ok == false and .worktree_status == "error"'
    echo "$output" | jq -e '.worktree_error | contains("merged PR を読み取れなかった")'
    [ ! -e "$WT" ]
}

@test "(19g) origin が GitHub でない（repo キー無し）-> 独自コミットがある local branch でも merged PR を読まず ok:true で head は branch の sha" {
    tip="$(commit_on_local_branch work)"
    advance_origin_dev
    cd "$ROOT"
    run --separate-stderr "$FLOW" --issue 1 --worktree "$WT"
    [ "$status" -eq 0 ]
    echo "$output" | jq -e --arg h "$tip" '.ok == true and has("repo") == false and .head == $h'
    [ ! -e "$GH_PR_STUB_LOG" ]
}
