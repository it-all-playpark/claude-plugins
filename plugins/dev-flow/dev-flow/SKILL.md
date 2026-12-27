---
name: dev-flow
description: |
  Runs the issue-to-LGTM dev-flow pipeline for a GitHub issue: performs isolation
  preflight (dev-flow-prerun: base resolution, worktree selection, the deterministic issue
  analyze (analyze-issue --contract); EnterWorktree when prerun returns
  enter_required, then prerun again to switch to the work branch; then deps install via
  ensure-worktree-deps --setup as a separate Bash call) then launches the dev-flow-run dynamic workflow
  (analyze gate (no LLM spawn on the normal path) → implement → validate → diff
  triage (effective shape from the realized diff) → evaluate → PR → pr-iterate → merge
  tier). Merge is always human.
  Use when: (1) user asks to implement a GitHub issue end-to-end,
  (2) /dev-flow <issue>, (3) keywords: dev-flow, issue実装, issue→PR, 自動実装.
---

# dev-flow

Issue から LGTM までの pipeline を起動する wrapper skill。orchestration の実体は dynamic
workflow `dev-flow-run`（`plugins/dev-flow/.claude/workflows/dev-flow.js`）が持つ。本 skill は
**isolation preflight**（worktree を先に用意してから Workflow を起動する）を行う。

## なぜ preflight が必要か

bg 起動セッションで、呼び出し元 cwd が共有 checkout のまま `Workflow({ name: 'dev-flow:dev-flow-run' })`
を直接起動すると、Setup phase 直後の isolation probe（worktree 直下 `.devflow-tmp/.isolation-probe`
への Write 検証）が `written:false` となり run 全体が fail-closed abort する。preflight で先に
worktree へ `EnterWorktree` しておくことで probe が成立する。

worktree を作るのは `dev-flow-prerun` ではなく Claude Code（`EnterWorktree`）: sandbox 内の Bash からは起動元 repo の
`.git/worktrees` に書けず、書けるのはこのセッションが作った worktree と `EnterWorktree` で入った worktree だけ。
prerun は入るべき worktree を返し、wrapper が入ってから prerun を再実行する。

## Preflight 手順（issue ごとに 1-5 を実行）

1. **worktree パスの決定**: worktree dir の候補は 2 つ — 既定 `<repo>/.claude/worktrees/df-<N>`、
   repo 外 `<repo>-wt/df-<N>`（`<repo>` の sibling ディレクトリ。例: `/path/to/repo` に対し
   `/path/to/repo-wt/df-<N>`）。既定候補が存在すればそれを使う。既定候補が無ければ repo 外候補が
   存在すればそれを使う。どちらも存在しなければ既定候補を使う。**worktree ディレクトリ名は
   `df-<N>` 固定**（配置が既定/repo 外いずれでも共通）。新しく作られるのは既定候補だけ（`EnterWorktree` は
   repo の外に作れない。repo 外候補は以前の run が残したものを再利用するときだけ使う）。

2. **prerun 実行**: まず作業ブランチ名の `{slug}`（下の `branch_format`）に入れる slug を作る。
   `gh api repos/{owner}/{repo}/issues/<N> --jq .title` で issue タイトルを読み、作業の中身を表す 2〜5 語の英語を小文字・
   ハイフン区切りにした slug（`^[a-z0-9]+(-[a-z0-9]+)*$`・40 文字以内。例: 「ログインのタイムアウトを直す」→
   `fix-login-timeout`）を自分で作る（subagent は起動しない。タイトルが日本語でも訳して作る）。
   次に今の cwd（launch dir。リポジトリルートか、その worktree）で Bash 1 コマンドとして
   `${CLAUDE_PLUGIN_ROOT}/libexec/dev-flow-prerun --issue <N> --worktree <手順1で決めた絶対パス> --slug <slug>` を実行する（`args.base` を
   明示する場合のみ `--base <ref>` を付ける）。`--slug` は書式に `{slug}` があり新しいブランチ名を作るときだけ使われ、
   書式に `{slug}` が無い・書式に合う既存ブランチを使うときは無視される。前置形（`cd X && ...` / `VAR=x ...` /
   `bash <path>` 等）は使わず、上の絶対パス（`${CLAUDE_PLUGIN_ROOT}/libexec/dev-flow-prerun`）を先頭トークンにする。stdout の JSON 1 行で分岐する
   （`{ok, issue, base, worktree, worktree_status, worktree_registered?, stack, analyze, epoch, ...}`）。
   `dev-flow-prerun` は base 解決・使う worktree と作業ブランチの判定・起点一致検証を行い、worktree は作らない
   （worktree を作る・消す・prune する git コマンドを呼ばない）。cwd が使う worktree の中でなければ、worktree の中には何も書かず
   issue analyze もせずに `ok:false`・`worktree_status:"enter_required"`・`worktree`（パス）・`worktree_registered`
   （登録済みか）を返して止まる（下の (b)）。cwd が使う worktree の中なら、Claude Code が作った直後の branch
   `worktree-<ディレクトリ名>`（未コミットの変更が無いもの）を作業ブランチへ `git switch` で付け替え（新しい branch は
   `origin/<base>` から track なしで作り、local の既存 branch はそのまま switch する。`worktree-<ディレクトリ名>` の branch は
   消さずに残る）、独自コミット・未コミット変更の無い再利用 worktree は base へ fast-forward し、worktree 直下への
   書き込み probe・`.devflow-tmp` の clean・issue analyze（`${CLAUDE_PLUGIN_ROOT}/libexec/analyze-issue --contract` の
   決定論 parse。権限のある投稿者の comment は実装役が読むファイルに書く）・framework 検出まで 1 コマンドで行い、`ok:true` なら同じ JSON を
   `<worktree>/.devflow-tmp/prerun-setup.json` にも書く。deps install はしない（手順4）。
   repo 設定（`"dev-flow"` の `ci_verify` / `local_verify` / `visual_snapshots` / `pr_title_format` / `security_reviewer` / `branch_format`）は、すべて
   `pr-iterate-prerun` と共通の `_shared/scripts/devflow-config.sh` で、キーごとに (1) user 設定の repo 別の節
   `"dev-flow".repos["<owner>/<repo>"].<key>` → (2) 解決した base の `origin/<base>` の `skill-config.json` →
   `.claude/skill-config.json` → (3) user 設定の `"dev-flow".<key>` の順に読み、最初に null でない値を使う。user 設定は
   `$SKILL_CONFIG_PATH` → `~/.config/skills/config.json` → `~/.claude/skill-config.json`（(1) と (3) はそれぞれこのファイルの順）。
   worktree（PR head）とメイン checkout の作業ツリーの設定ファイルは読まない（実装が書き換えた設定を次の run の
   判定条件にしない。設定を変える issue の新しい宣言は merge 後の run から効く）。
   repo に設定をコミットしない repo（顧客の repo 等）は、user 設定の repo 別の節に書く（repo に置く gitignore 済みの
   ファイルは作業ツリーにあり PR のコードから書けるので使わない）。`<owner>/<repo>` は起動元の
   メイン checkout の `origin` の URL（`https://github.com/` / `git@github.com:` / `ssh://git@github.com/`）から決め、
   大文字・小文字を区別せずに照合する（決められなければ (1) は読まない）。`repos` と節が object でなければ未設定、
   値の検証は repo に書いたときと同じ:
   ```json
   {"dev-flow": {"repos": {"acme/app": {"security_reviewer": "codex", "pr_title_format": "#{issue} {title}", "branch_format": "issue-{issue}-{slug}",
     "local_verify": {"command": "pnpm test:e2e:local", "db": {"engine": "postgres", "version": "17"}, "env": "E2E_EXTERNAL_DATABASE_URL", "timeout_seconds": 1500}}}}}
   ```
   `visual_snapshots` は画面を持つ repo の opt-in（`"dev-flow".visual_snapshots`。`local_verify` と同じ `command`・`db`・`env`・
   `timeout_seconds` に、基準画像のディレクトリ `paths` を足した宣言）。宣言すると PR を作る前と、pr-iterate で tree が変わった後の
   review の前に基準画像を撮り直し、`paths` の下で変わった PNG を PR に入れる（PR の Files changed の画像差分で画面の変化を見比べる）。不正な宣言は
   `dev-flow-prerun` が `ok:false` で止める。宣言の例・判定・失敗の扱いは `references/visual-snapshots.md`。
   `security_reviewer` は nested pr-iterate の security review を回す CLI の opt-in（`"dev-flow".security_reviewer`。
   無ければ `"claude"`）。`claude` / `codex` 以外は `dev-flow-run` が明示 error で止める。security review の守る要件と境界・経路は
   `references/security-review.md`。
   `pr_title_format` は PR タイトル（= commit subject）のテンプレート（`"dev-flow".pr_title_format`）。既定は `{prefix}: {title} (#{issue})`、例 `"#{issue} {title}"`。差し込みは `{prefix}`
   （`type(scope)` か `type`）・`{type}`・`{scope}`・`{title}`（必須）・`{issue}` で、不正な値は `dev-flow-run` が明示 error で止める。
   `branch_format` は作業ブランチ名の書式（`"dev-flow".branch_format`）。既定は `feature/issue-{issue}`、例
   `"issue-{issue}-{slug}"`（ブランチ名に `issue-<番号>-<名前>` を求める repo 向け）。差し込みは `{issue}`（必須・1 回）と
   `{slug}`（1 回まで。`--slug` の値）で、文字は `A-Za-z0-9._/-`、展開した名前は `git check-ref-format --branch` を
   通らなければならない。不正な値は `dev-flow-prerun` が branch を変えずに `"dev-flow".branch_format` を名指しした
   `ok:false` で止める（手順 (c)）。既存ブランチは名前の完全一致でなく、書式の `{slug}` を任意の名前とみなし issue 番号で
   探して再利用する（slug は run ごとに作り直すので変わりうる）: 書式に合う branch を checkout した worktree は再利用、
   local branch だけあればその branch へ付け替え、origin にだけあれば止める。書式に合う branch が local・origin
   合わせて 2 本以上あればどれも使わずに止める。どれも無いときだけ `--slug` で新しい名前を作り、書式に `{slug}` が
   あるのに `--slug` が無い・不正なら止める（別の名前には切り替えない）。`dev-flow-ready-set` も同じ書式で実行中の
   issue を探す。
   書けないパス（`.githooks` 等）を追跡する repo で `git switch` が失敗したら、HEAD だけを作業ブランチへ向け、
   取り出せるパスだけを取り出して取り出せないパスに skip-worktree を付ける（`skip_worktree` に列挙）。付け替え前の
   commit にだけあって作業ツリーから消せないファイルが残っても付け替えは成功で、そのパスは worktree 専用の git dir の下の
   一覧に載り、検証用の commit と `devflow-stage` が同じ規則で外す（PR に入らず、未コミットの変更にも数えない）。
   HEAD を動かした後に失敗した付け替えは、付け替え前の commit に戻してから `ok:false` を返す。再利用する
   worktree に未ステージの削除（部分 checkout）が残っていれば `ok:false`（手順 (c)）。
   使う worktree の branch が `worktree-<ディレクトリ名>` でも作業ブランチでもない・detached HEAD・
   `worktree-<ディレクトリ名>` に未コミットの変更がある・実体の無い登録（prunable）が残っているときも、付け替えずに
   `ok:false`（手順 (c)）。
   `hooks_not_running` は repo が追跡している git hook のうち worktree で動かない event 名の配列（無ければ `[]`）。
   run を止めず、merge tier にも使わず、終端サマリーの「参考」に載るだけ。
   `analyze` 段が失敗（GitHub 到達不能 / JSON 不正）しても prerun は `ok:true` のまま
   `analyze.ok:false` + `reason` を返し、`dev-flow-run` が needs_clarification（source=analyze_prerun）で
   人間へ返す。権限のある投稿者の comment は prerun が `<worktree>/.devflow-tmp/issue-comments.md` に書き（JSON には件数
   `analyze.impl_comment_count` だけ）、実装役が書き始める前に読む。権限の無い投稿者の comment は `uncertain` に積まれて止まる。
   wrapper は comment のファイルを読まず、中身を Workflow の `args` に写さない（`args.setup` には prerun の JSON だけを渡す）。

   結果に応じて分岐する:

   (a) `ok:true` → 手順4 へ進む。

   (b) `worktree_status:"enter_required"` → 手順3 へ進む（worktree に入ってから prerun を再実行する）。

   (c) それ以外の `ok:false`: `base_error` / `worktree_error` を verbatim で人間に報告して
   停止する（fallback で worktree を自前作成しない）。`worktree_status:"unwritable"` は worktree 直下への書き込み probe の
   失敗（`worktree_error` に `Permission denied` / `Operation not permitted` 等）で、退避先は無い — これも
   そのまま報告して停止する。

   `clean.ok:false` / `stack.error` / `analyze.ok:false` は advisory なので停止しない
   （Workflow 起動後、run 内で implementer への警告 / needs_clarification として扱われる）。

3. **EnterWorktree → prerun の再実行**（手順2 が `enter_required` を返したときだけ）: セッションが別の worktree に
   入っていれば、先に `ExitWorktree({action: "keep"})` で出る（worktree は残す）。続けて prerun 出力の
   `worktree_registered` が true なら `EnterWorktree({ path: '<prerun 出力の worktree>' })`、false なら
   `EnterWorktree({ name: 'df-<N>' })` を実行する（Claude Code が `<repo>/.claude/worktrees/df-<N>` を branch
   `worktree-df-<N>` で作る）。bg 起動セッションからも成立する。
   入ったら、手順2 の `dev-flow-prerun` を**同じ引数で**もう一度実行し、その出力で手順2 の分岐をやり直す
   （2 回目は cwd が worktree の中なので `enter_required` は返らない。返ったら出力を人間に報告して停止する）。
   `EnterWorktree` tool が無いセッションでは、`worktree_registered` が false なら launch dir で
   `git worktree add -b worktree-df-<N> <prerun 出力の worktree>` を実行し（失敗したら stderr を人間に報告して停止する）、
   `cd <prerun 出力の worktree>` で入る。入った後の prerun の再実行は同じ。
   tool がある場合は git で作らない（isolation guard が書き込みを拒否する）。

4. **deps install**: 手順2 とは**別の** Bash 呼び出しで、次の絶対パスを先頭トークンにして
   `${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --setup <prerun 出力の worktree>/.devflow-tmp/prerun-setup.json` を 1 回実行する
   （前置形は使わない。手順2 のコマンドに `&&` / `;` / パイプで繋がない）。stdout の JSON 1 行が prerun の出力に
   `deps`（`{ok, note}`）と `epoch_end`（install 完了後の時刻）を足し、`hooks_not_running` を install 後の状態で
   上書きした **setup** で、手順5 にこれを渡す。
   install は依存の postinstall（対象 repo の任意コード）を走らせるので、`dev-flow-prerun`（repo の
   任意コードを実行しない）の子にせず、この呼び出しで回す。`deps.ok:false` は advisory なので停止しない
   （run 内で implementer への警告になる）。exit 2（stdout 空）は setup ファイルが読めない場合で、
   stderr を verbatim で人間に報告して停止する。

5. **Workflow 起動**: `Workflow({ name: 'dev-flow:dev-flow-run', args: { issue: <N>, plugin_root: '${CLAUDE_PLUGIN_ROOT}', setup: <手順4の
   stdout JSON を parse した object> } })`。`plugin_root` は dev-flow plugin の場所の絶対パスで、上の値をそのまま渡す
   （workflow は実行物を `<plugin_root>/libexec/<name>` で呼ぶ。無い・相対パスなら `dev-flow-run` が即 throw する）。`setup` は加工・要約・キー削除をせずそのまま渡す（手順2 の
   prerun 出力は `deps` / `epoch_end` を持たないので、渡すと `dev-flow-run` が即 throw する）。
   `args.base` は渡さない（base は `dev-flow-prerun` が解決済みで、渡すと `dev-flow-run` が
   即 throw する）。
   `Workflow` tool が無いセッションでは、[Workflow tool が無いときの手順](../_shared/references/no-workflow-tool.md) を
   Read し、上の `Workflow` の引数（`{"name": ..., "args": {...}}`）で同じ `dev-flow-run` を動かす。手順の中の
   `<plugin_root>` は `${CLAUDE_PLUGIN_ROOT}`、worktree は `setup.worktree`。`done` の `result` を `Workflow` の返り値として
   下の節に従って読む。

## 完了後の返り値の読み方

`test_green` は Validate の最終 test 結果の `green` そのもので、テストが起動できず 0 件実行
（`tests:'error'`）の run でも `false` になる。本物の red と区別するには `validate_tests` を併せて読む:

- `validate_tests`: Validate の最終 test 状態（`'passed' | 'failed' | 'no_tests' | 'error' | null`）

Final reconcile が skipped の run で `validate_tests === 'error'` は「テストが 1 件も実行されていない」を意味し、
merge tier は常に HOLD（`validate_tests_not_run`。Setup の deps が `ok:false` ならその note が理由に載る）になる。
Final reconcile が `unavailable`（fix 後の最終 tree を再検証できなかった）の run も常に HOLD
（`final_reconcile_unavailable`）。どちらも PR の CI が success でも解除しない — `pull_request` の CI は PR head の
workflow・スクリプトで動き、PR 自身が書き換えられるため、テストを走らせた証拠にならない。呼び出し元は
その旨を報告し、テストの確認を人間に委ねる。`validate_tests === 'failed'` は本物の red。

`final_test_flaky`（`{files, logs}`）は、全件実行（Final reconcile の test#final、skipped の run では Validate の最終結果）で
落ちたファイルだけを 1 回流し直して green だった flake 候補の記録。`final_test_green` は false のままで、merge tier は
`final_test_red` / `validate_test_red` の HOLD を外さない（単体再実行の green は PR が書いたテストの出力で、HOLD を外す根拠に
ならない）。呼び出し元は HOLD のまま、flake 候補であることと `files` / `logs` を添えて人間に報告する。

`ac_judged_by` は受入条件の判定の出どころ（`'review' | 'final' | 'stale' | null`）。`'review'` は review の判定をそのまま使った run
（判定の後に fix が入っていない）、`'final'` は最終 tree で判定し直した run（fix の入った run・lite 経路・review の判定が欠けた run）。
`'stale'`（fix の前の判定しか無い）と `null`（判定が無い）は、受入条件を最終 tree で確かめられていない run で、merge tier は
確かめられなかった理由（最終 tree のテストの red・取得不能、判定の取得不能）で HOLD にしている。

## PR phase 失敗の扱い（`error_category: "pr_phase_failed"`）

PR phase（commit / push / PR の作成）が失敗した run は throw せず、`status` / `error_category` が
`"pr_phase_failed"` の返り値で終わる（PR は無いか label の付与に失敗したままで、pr-iterate・Merge tier・終端サマリは走っていない）。push は
`${CLAUDE_PLUGIN_ROOT}/libexec/pr-push start <log>` で切り離して `${CLAUDE_PLUGIN_ROOT}/libexec/pr-push wait <log> --wait-sec <n>` で待ち（lock の待ち上限 1800 秒）、待機の累計が 3600 秒に
達したら `${CLAUDE_PLUGIN_ROOT}/libexec/pr-push stop <log>` で止めて同じ終端になる。返り値には
`failed_step`（`commit` / `push` / `pr-create` / `unknown`）・`failure_reason`（失敗コマンドの stderr 末尾 verbatim。push は pr-push が
返した末尾行の verbatim か固定文言）・
`committed`・`head_sha`（取れた場合）・`push_log`（push 失敗時。pr-push が出力全文を残したファイル。proxy が
pr-push を経ずに push した場合は載らず、`failure_reason` が「pr-push not invoked」で始まる固定文言になる）・`branch`・
`worktree`・`shape`・`phase_durations`・`recovery_commands`・`issue_comment` が載る。PR を作成した後の label の付与の失敗も
`pr-create` の失敗で、作成済みの PR の `pr_url`・`pr_number` が載る。

push が pr-push の `failed` で終わった run だけ、workflow が `${CLAUDE_PLUGIN_ROOT}/libexec/pre-push-hook start <worktree>` → `wait` で対象 repo の pre-push hook を
push せずに単体実行する。結果が `failed`（hook が exit 非 0）なら exit code とログのパスを渡して dev-implementer に 1 回だけ差し戻し、
Validate をやり直してから stage → commit → push → PR の作成をもう 1 回行う。2 回目の push が通った run は PR を作って
pr-iterate に進み、`pr_phase_failed` にならない（lite route には入らず、Final reconcile が最終 tree の全件テストと AC の再判定を行う）。
単体実行の結果が `passed` / `none` / `error` / 待機上限の run、差し戻しても未コミットの変更が無い run、2 回目の push も失敗した run は
今までどおり `failed_step: "push"` の `pr_phase_failed` で終わる。push の失敗が待機上限・lock_timeout・pr-push を経ない応答の run と、
commit・PR の作成の失敗は単体実行もしない。単体実行した run の返り値には `push_hook`（`result`: `failed` / `passed` / `none` /
`error` / `wait_capped`、`exit_code`、`log`: hook の出力全文のパス、`reimpl`: 差し戻したか）が載り、`issue_comment` にも同じ内容が載る。

呼び出し元セッションは次の 2 手順で失敗段・理由と回収コマンドを issue に残す:

1. 返り値の `issue_comment` を **Write tool** で `<worktree>/.devflow-tmp/pr-phase-failure-comment.md` へ
   一字一句そのまま保存する（要約・追記・書き換えをしない）
2. top-level の Bash で bare 単文 `gh api -X POST repos/<repo>/issues/<issue>/comments -F body=@<worktree>/.devflow-tmp/pr-phase-failure-comment.md --jq .html_url`
   を実行する（`repo` が null なら `repos/<repo>` を `repos/{owner}/{repo}` と書く — gh が cwd の repo で埋める。`cd X &&` / env 前置 / `bash` 前置は付けない）

`issue_comment` の回収コマンドは `committed` と `failed_step` から決まる。commit 未了なら `devflow-stage`（作業ツリーの変更を stage し、
`.devflow-tmp` とブランチの付け替えで消せなかった残骸を外す）→ `git commit -F .devflow-tmp/commit-msg.txt` から、push で止まった run は `git push origin HEAD` から、
pr-create で止まった run は `gh api -X POST repos/<repo>/pulls ... -F draft=true -F body=@.devflow-tmp/pr-body.md ...` から（PR を作成済みなら作成を省き、
その番号への label の付与から）始まり、最後は `/pr-iterate <N>`。commit message と PR body は run が `.devflow-tmp/` に保存済みのものを使い、再生成しない
（run が決定論で組んだ Closes 行・AC・設計判断と食い違うため）。wrapper は回収コマンドを自分で実行しない —
push / PR 作成を wrapper は再試行せず、run 内の再試行も上の pre-push hook の失敗の差し戻し 1 回だけ（それ以外の失敗は原因を人間が判断する）で、
コメント投稿の後に失敗段・理由と issue コメントの URL を人間に報告して終える。

## Implement 経路（全 shape で dev-implementer 一本）

Setup 末尾の analyze ゲート（固有の phase は持たない）は `args.setup.analyze`（prerun の決定論 analyze）を
whitelist 検証し、ゲート（AC 空 / AC が上限超え / uncertain 非空 / repo 内外が混ざった AC）を判定する
（権限の無い人の comment がある issue はここで止まる。comment の訂正・食い違い・確認待ちは実装役が書き始める前に読んで
NEEDS_CONTEXT で止まり、互換性が本文で決まらない issue は PR のレビュー役が差分で確かめる（確かめられなければ HOLD）。ゲートが引いたときだけ sonnet を 1 spawn（`analyze-clarify#N`）し、人間向けの missing_context を作って
needs_clarification で終端する）。ゲートを通過したら、全 AC を AC の文面と issue タイトルだけを読む分類 agent
（`ac-observational#N`）に 1 回で渡し、観測型の判定と AC が指定した検証コマンドを受け取る（判定できない AC・agent の
失敗は観測型として扱う）。ゲート直後に issue から単一 task の plan を合成するだけ（Plan phase は
持たず、planner 系 agent は起動しない）で、Implement で `dev-implementer`（plan+impl 統合、opus / medium）を
1 spawn する。BLOCKED 再実装（`reimpl-blocked#b`）・Validate の green-fix・パイプラインが実行して確かめた失敗の差し戻し
（`reimpl-ac-verify#n`・`reimpl-local-verify#n`・`reimpl-push-hook`）も同じ agent への再 spawn。受入条件の判定は PR の後の
review が返し、未達や指摘は pr-iterate の fix に回る（PR の前に判定して実装へ差し戻すループは持たない）。
shape（micro / standard / complex）は analyze ゲートでは決めず、Diff triage で
realized diff の file 数 + AC 数 / issue_type / 構造化 breaking_change から決定論に決める
（LITE gate・merge tier の入力）。詳細は `references/pipeline.md` の「Diff triage」節。

## 直列複数 issue 実行時の worktree 切替

複数 issue を直列に処理する場合は、**issue ごとに手順1-5 を繰り返し**、必ず手順3（前 issue の worktree から
`ExitWorktree({action: "keep"})` で出て、`EnterWorktree` で当該 issue の worktree — 既定
`<repo>/.claude/worktrees/df-<N>` または repo 外 `<repo>-wt/df-<N>` — へ入る）で切り替えてから手順5 の
Workflow を起動する。前 issue の worktree に入ったまま次の issue の Workflow を起動すると、
isolation probe が fail-closed abort する。

## 並列実行（dev-flow-ready-set で波を回す）

1 セッションの中では並列にできない（Workflow tool は top-level 専用、EnterWorktree はセッションに 1 つ）。
issue ごとに別セッションで `/dev-flow <N>` を起動すれば、各 run が自分の `df-<N>` worktree と
作業ブランチ（既定 `feature/issue-<N>`。`branch_format` を設定した repo ではその書式の名前）を持つので並列になる。どれを同時に流してよいかは `dev-flow-ready-set` が決める:

```
${CLAUDE_PLUGIN_ROOT}/libexec/dev-flow-ready-set [--repo owner/repo] [--label <label>] [--with-in-flight] [<issue>...]
```

リポジトリルートで上の絶対パスを先頭トークンにして実行する（read-only。issue / PR / label・push・ファイルに
書き込まない）。stdout の 1 行 JSON `{ok, launch, in_flight, waiting}` を次の波で回す:

1. 人間が流すよう指示した issue を、agent が **issue ごとに別セッション**で自分で起動する（人間に起動を頼まない）。
   自分のセッションで Workflow を回す 1 本は `launch[].command`（`/dev-flow <N>`）として上の Preflight 手順で回し、
   残りは repo ルートで各要素の `bg_command`（`claude --bg "/dev-flow <N>"`）を実行して別セッションを起動する。
   起動すると `backgrounded · <id>` が返るので、以後は `claude logs <id>` で進行を、`claude attach <id>` で
   そのセッション自体を追える
   - **起動するのは人間が指示した issue・本数だけ**: `launch[]` は「同時に流しても衝突しにくい集合」であって
     起動の指示ではない。人間が指示した範囲を超えて `launch[]` の残りを起動しない
   - **`waiting[]` の issue は起動しない**。ただし人間が明示的に指名した `path_conflict` の issue は、`detail` の
     相手と merge 時に conflict が出る見込みを伝えたうえで起動してよい（`blocked_by` / `human_task` は指名されても
     起動しない）
   - **sandbox 内の Bash からは起動できない**: `claude --bg` はセッションの状態を `~/.claude/jobs` に作るが、
     sandbox 内の Bash からはそこを作れず `EPERM: operation not permitted, mkdir '<home>/.claude/jobs/<id>'` で
     失敗する（API への通信も拒否される）。その場合は sandbox の外でコマンドを実行できる経路で `bg_command` を
     実行し、それも無ければ `bg_command` を人間に示して起動を頼む
2. 各 run が LGTM に達したら人間が merge する（merge は常に人間）
3. merge 後にもう一度 `dev-flow-ready-set` を実行し、新しい `launch[]` で次の波を起こす。blocker の close や
   in_flight の解消で `waiting[]` / `in_flight[]` にいた issue が launch に上がってくる

分類は closed → 出力しない / `human-task` ラベル → waiting `human_task` / open な blocker → waiting `blocked_by`
（判定は prerun と共有の `_lib/scripts/issue-blockers.sh`）/ open な linked PR・作業ブランチの書式に合う `<N>` の
local branch・worktree → in_flight / それ以外 → ready。作業ブランチの書式は prerun と同じ `"dev-flow".branch_format`
（既定 `feature/issue-{issue}`。`_shared/scripts/devflow-config.sh`）を読み、`{slug}` 部分は任意の名前として照合する
（`"issue-{issue}-{slug}"` なら `issue-12-fix-login` は #12 で、`issue-12`・`feature/issue-12` は拾わない）。ready は番号の昇順に貪欲に選び、in_flight と既に選んだ issue の
変更対象パスと重なるものは waiting `path_conflict` に回す。

- **`--with-in-flight`**: 渡した候補に加え、今走っている他 issue（head が作業ブランチの書式（既定 `feature/issue-<N>`）に
  合う open PR・書式に合う local branch・その branch か `df-<N>` の worktree）を自動で in_flight に入れ、その
  変更対象パスを占有にする。無しでは渡した候補の中しか見ないので、別セッションで実行中の run とのパス衝突は
  検出されない。自動で拾った issue は human-task / blocker を見ずに in_flight とし（実際に走っているので占有
  から漏らさない）、closed は残骸として出力しない。`--with-in-flight` 単独なら実行中の一覧だけを返す
- 相手が `## 変更対象パス` の無い issue で全パスと重なっただけなら、`detail` の番号に `(変更対象パスなし)` が付く。
  その issue に申告を足せば再実行で解ける

- **パス申告は見積もり**: 重なり判定は issue 本文の `## 変更対象パス` だけを見る。実際の diff は申告からはみ出し
  得るので、launch に並んでも衝突しないことの保証にはならない。はみ出しによる衝突は pr-iterate の mergeable
  確認と人間の merge 順で吸収する。判定は誤って並列にするより直列に倒す側に寄せてある（glob は静的 prefix に
  縮めて比べ、`## 変更対象パス` が無い・空の issue は全パスと重なる扱いで、他に何も選ばれていないときだけ単独で
  launch、それ以外は waiting `no_declared_paths`）
- **lockfile は常に衝突扱い**: `package-lock.json` / `pnpm-lock.yaml` / `yarn.lock` / `bun.lockb` / `Cargo.lock` /
  `go.sum` / `flake.lock` / `uv.lock` / `poetry.lock` は repo 内のどこにあっても互いに重なりとみなす（依存追加は
  別 issue でも同じ lockfile を書き換え、merge 時に必ず衝突するため）。依存を足す issue は lockfile を申告に含める
- **読み取り失敗は ok:false**: gh の読み取りに失敗すると `{"ok":false,"error":...}` で非 0 終了する（失敗した
  issue を ready に倒さない）

## needs_clarification の扱い

`source: "blocked_by"` は open な blocker（GitHub の issue dependencies と本文の `Blocked by #N` 行。
人手作業の human-task issue など）が残っているための停止で、`missing_context` に未完了 issue の
番号と URL が並ぶ。AskUserQuestion で要件を聞き直さず、その未完了 issue をそのまま人間に提示し、
「完了・close した後に `/dev-flow` を再起動する」よう案内して終える（worktree は保持したまま。
再起動時は下記と同じく手順2 からやり直す）。blocker の読み取りに失敗した場合は
`source: "analyze_prerun"` で止まる（fail-closed）。

それ以外の `needs_clarification` は、AskUserQuestion で人間に確認したうえで、
**同じ worktree を保持したまま手順2 から**やり直す（`dev-flow-prerun` を同じ `--worktree` で
再実行 → 手順4 の `${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --setup` を再実行 → その新しい stdout JSON を `setup` として
手順5 を起動。その worktree に入ったままなので prerun は `enter_required` を返さず、手順3 は不要）。

`source: "analyze"` の返り値には `missing_context` と並んで `clarify_questions`
（`[{question, interpretations: [{label, description, preview}]}]`）が入る。質問ごとに聞き方を決める:

- **interpretations が 2 件以上**の質問は、AskUserQuestion の options に各候補の label・description・preview を
  載せて選ばせる。preview は ASCII のまま渡す（AskUserQuestion の preview は Mermaid を描画しないので、
  図に描き直すときも ASCII で書く）。候補は見せるだけの選択肢で、人間が選ぶまでどの候補も採用しない
  （選ばれた読み方を issue body に反映してから再起動する）
- **interpretations が 0 件**の質問と、`clarify_questions` が空のとき（analyze-clarify の失敗時・
  `source` が analyze 以外）は、今までどおり `missing_context` の文章で聞く

前回の `setup` object を使い回してはならない: isolation probe の token は `setup.epoch` 固定で、
run 内に前回 probe ファイルの cleanup が無いため、同じ epoch で再起動すると Write-only agent が
既存の `.devflow-tmp/.isolation-probe-<epoch>` へ上書きを試みて `written:false` → fail-closed
abort する。`dev-flow-prerun` は再利用経路で `.devflow-tmp` を clean し新しい `epoch` を返すので
衝突しない。
