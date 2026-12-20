# dev-flow パイプライン

`/dev-flow` と `/pr-iterate` の phase ごとの地図。各 phase の節は、何を判定するか（**判定**）、失敗を fail-closed / fail-safe /
fail-open のどれで扱うかとその理由（**失敗の扱い**）、コードの場所（**コード**）を持つ。回数・秒数・`maxTurns`・enum の値・
label の一覧は書き写さず定数名かファイルで指す（値の正はコード）。

ほかの置き場所:

- 不変条件（軸A・human merge・正当化クラス・exec-proxy の起動形・inline 生成区間）は `.claude/rules/dev-flow.md`
- モデル・harness の能力しだいの判断（model・effort の割り当てを含む）は `capability-bound.md`
- 敵対的 security review の守る要件と境界（R1〜R3）と経路は `security-review.md`
- exec-proxy の一覧と proxy ごとの失敗ポリシー表は `exec-proxy.md`、telemetry キーは `telemetry.md`、analyze の出力は `analyze-issue.md`

本文のパス（`.claude/workflows/`・`agents/`・`_lib/`・`_shared/`・`hooks/`）は `plugins/dev-flow/` 相対。`tools/` と `.claude/rules/` は repo root。

失敗の扱いの語:

- **fail-closed** — 止める（throw・needs_clarification・HOLD を強制）。決定論 gate の入力が分からないことを通過と同一視しない
- **fail-safe** — 安全側の値に倒して続ける（complex floor・inspection 据え置き・HOLD 理由を立てる）。run の成果物と終端サマリーを残す
- **fail-open** — 警告の log だけで続ける。advisory 信号で、gate の入力にしない

## 全体の経路

```
/dev-flow <issue>   → [wrapper preflight] → Setup(末尾で決定論 analyze ゲート)
                      → Implement(dev-implementer 1 spawn) → Validate(test green)
                      → workflow('dev-flow:dev-flow-evaluate-run'): Diff triage → PR
                      → workflow('dev-flow:pr-iterate-run'): review ⇄ fix（review が受入条件・seed・concern の判定も返す）
                      → workflow('dev-flow:dev-flow-finalize-run'): Final reconcile(判定の反映。再テストは fixes_applied>0 のみ) → Merge tier
/pr-iterate <pr>    → [wrapper preflight: pr-iterate-prerun → EnterWorktree → deps]
                      → workflow('dev-flow:pr-iterate-run') で review ⇄ fix (LGTM まで) → 終端サマリー
```

- `dev-flow.js` が持つ phase・起動する工程の workflow と新しい処理の置き場所は `.claude/rules/dev-flow.md`
- 判定役は PR の後の review（pr-iterate の `pr-reviewer`）。見つけた未達と指摘は同じ pr-iterate の fix に回る（PR の前に実装へ差し戻す
  ループは持たない — 直す経路につながっていない判定は HOLD を増やすだけになる）。判定の結果は Final reconcile が ledger と PR 本文に反映する
- 受け渡しは `workflow()` の引数・返り値だけ。形は `_lib/stage-contract.mjs` が検証し、子の throw・不正な返り値は HOLD（fail-closed。
  abort は人に届かない。evaluate は PR を作らず、finalize は終端サマリー未投稿を注記）。journal handoff は親が run ごとに 1 回
- 起動名は namespaced（`dev-flow:` + 各 workflow の `meta.name`）。telemetry handoff の `skill` は `'dev-flow'` / `'pr-iterate'` のまま
- `agent()` の agentType は `nsAgentOpts()`（`_lib/agent-namespace.mjs`）でだけ namespace を付ける。判断系 leaf は `agents/` の subagent
- model・effort は subagent の frontmatter で決め、call site は opts で渡さない。例外は Validate の green-fix の sonnet だけ
  （`_lib/impl-model-default.test.mjs`・`_lib/agent-frontmatter.test.mjs` が pin）。割り当ての判断は `capability-bound.md`
- 決定論処理は `<plugin_root>/libexec/` の script を dev-runner 系 subagent に実行させる（`exec-proxy.md`）
- worktree の後片付けは `_shared/scripts/worktree-teardown.sh`。merge は常に人間

## Setup

- **判定**: wrapper（`dev-flow/SKILL.md`）が `dev-flow-prerun --issue <N> --worktree <path>` で base 解決・worktree の作成/再利用・
  起点検証・書き込み probe・`.devflow-tmp` の clean・issue analyze（`analyze-issue --contract` の決定論 parse）・
  framework 検出を済ませ、別の Bash 呼び出しの `ensure-worktree-deps --setup <worktree>/.devflow-tmp/prerun-setup.json` で deps を入れる
  （install は repo の任意コードを走らせるので prerun の子にしない）。`EnterWorktree` → `Workflow({ args: {issue, plugin_root, setup} })` の順で起動し、
  Setup は `args.setup` を検証して REQ を組み、次を順に行う:
  - blocked_by ゲート — `args.setup.analyze.blockers` に open な issue が 1 つでもあれば止める
  - 判定役 — `judge_requests` があれば Read だけの agent が comment・互換性を判定。失敗・`unsure`・本文の訂正は止める
  - analyze ゲート — AC 空 / AC が上限超え / comment_conflicts 非空 / uncertain 非空 / repo 内外が混ざった AC。引いたら missing_context を書く agent を 1 spawn。
    repo 内外の混在（`classifyAcScope` が決定論で `mixed`）は、repo 外の作業を `human-task` ラベルの別 issue に切り出し、実装 issue の AC を repo 内で検証できるものだけにするよう求める
    （1 issue = 1 PR・単一 worktree では repo 外を満たせず、判定で agent AC の取りこぼしと誤分類されるため）。`Blocked by` の
    向きは `mixedScopeAcReasons` の文言が示す。
    `（人手）` と明記した AC は混在していても human
  - AC の actor — `agent` / `human` / `ci`（`_lib/ac-actor.mjs`）。観測型 AC（実行して観測しないと確かめられない AC）は、全 AC を
    AC の文面と issue タイトルだけを読む分類 agent に 1 回で渡して決める（diff・判定の結果は渡さない — 実装を見た判定は抜け道になる。
    候補を絞らない — 取りこぼしがコード読みで達成扱いになる）。ci AC は repo の `"dev-flow".ci_verify` の宣言に当たる AC（`matchesCiVerify`）
  - isolation probe — ゲート通過後・Implement の前に、tools を Write だけにした `dev-runner-haiku-wo` が worktree 直下
    `.devflow-tmp/.isolation-probe-<token>` に書けるかを確かめる（implementer と同じ Write tool の経路の検証。token は `args.setup.epoch`）
  - テストコマンドの解決 — `dev-flow-test-commands.js` を 1 回起動
- **失敗の扱い**:
  - `args.setup` の欠落・`ok:false`・型不正、analyze の whitelist 不合格は throw（fail-closed。workflow 内に fallback を置かない）
  - analyze 段の失敗・open な blocker・analyze ゲートは needs_clarification で終端（fail-closed。REQ を推測で組まない。理由は `analyze-issue.md`）。
    missing_context を書く agent の失敗は fail-open（ゲート理由をそのまま返す）
  - 分類 agent の null・応答に無い AC・agent の失敗は観測型にする（fail-safe。コード読みで達成扱いにしない側）
  - isolation probe の `written:false` は throw（fail-closed）。回避手順（別の worktree を作る → `EnterWorktree` → prerun からやり直す）は
    `isolationFailureMessage` が throw メッセージに載せる。probe 自体の失敗（null）は fail-open
- **コード**: `phase('Setup')`（`.claude/workflows/dev-flow.js`）、`validatePrerunSetup`（`_lib/prerun-setup.mjs`）、`buildReqFromContract`・
  `analyzeGateReasons`・`blockedByReasons`（`_lib/analyze-contract.mjs`）、`classifyAcScope`・`mixedScopeAcReasons`・`resolveAcObservational`
  （`_lib/ac-actor.mjs`）、`isolationProbePrompt`・`isolationFailureMessage`（`_lib/isolation-probe.mjs`）、prerun は
  `dev-flow/scripts/prerun-analyze.sh` ほか

## Implement

- **判定**: issue から単一 task の plan を合成し（`synthesizeImplPlan`。planner は起動しない）、`dev-implementer`（plan+impl 統合）を
  1 spawn する。入力は issue 本文・AC・`fix_feedback` で、テスト全件・AC 判定・red 証明は後段（Validate / review の判定 / redgreen-verify）が担う。
  返却の `files` を宣言として plan に取り込み（宣言外監査・実効 shape・PR 本文の材料）、PR 本文の材料は `adoptImplPrNotes` が取り込む。
  - BLOCKED（`approach_mismatch`）は累積の findings（過去のアプローチへの回帰禁止）と DONE 成果を付けて同じ agent を再 spawn する
    （上限 `BLOCK_MAX`）。`guard_blocked` は再 spawn せず concern として判定役へ直行する。理由がファイル削除なら、以降の実装 spawn に
    削除手段の固定文を足す（`isDeletionGuardBlock`）
  - NEEDS_CONTEXT は needs_clarification で人間に返す
  - `pr_sections` が `PR_SECTIONS_MAX_CHARS` を超えたら要約を 1 回差し戻し、PR 本文の欄に日本語を含まない項目があれば書き直しを 1 回差し戻す
    （判定する LLM の文脈を薄めないため）
- **失敗の扱い**:
  - `blocking_reason` は閉じた enum の構造化 object で、string・out-of-enum は schema error（fail-closed）
  - implementer の null は再試行せず drop に数え（`implDroppedCount`）、フル経路を強制する（fail-safe。計画した範囲が欠けても diff が
    非空なら後段を素通りするため）
  - 要約・日本語の差し戻し後も残ったものは切らずに載せ、log に警告を出す（fail-open。HOLD 理由にしない）
- **コード**: `execImplementPhase`・`extractGuardBlocked`（`.claude/workflows/dev-flow.js`）、`_lib/implement-loop.mjs`、`normalizeBlockingReason`（`_lib/block-routing.mjs`）、`prSectionsTrimFeedback`・`prBodyLanguageFeedback`
  （`_lib/pr-artifacts.mjs`）

## Validate

- **判定**: test が green か。exec-proxy `run-tests start <WT> --base origin/<base>` → `run-tests wait <WT>` の繰り返し（`runTestsJob`）の stdout の
  転写だけで、解決したコマンドか base の `tests/run-*.sh` 全本が exit 0 なら green（欠落は error、変更は `test_runner_changed`）。
  テストは今の `<WT>` を commit した clone で走る（`verify-snapshot`。失敗は error）。直前に `workspace-prebuild` がビルドし直す
  - ランナーの契約: `DEVFLOW_CHANGED_FILES`（差分と untracked の WT 相対パスを 1 行 1 件で書いた
    ファイルの絶対パス）と `DEVFLOW_BASE`（merge-base の sha）を渡す（未設定は全件実行。選択はランナー側）。`DEVFLOW_FAILED_FILES`
    には exit 非 0 のランナーが落ちたテストファイルを同じ書式で漏れなく書く（漏れは base との切り分けで green に倒しうる）。
    全部を書けないなら書かない
  - 各回の test 前に `pre-commit-hook <WT>` が repo の pre-commit hook を PR phase の commit と同じ stage で回し、exit 非 0 は
    その回を green にせずログのパスだけ green-fix に渡す。hook 無し・結果不明は green-fix に何も足さない
  - red なら green-fix（同じ `dev-implementer` を sonnet で）を `GREEN_MAX` まで回す。その前に失敗を分類し、diff と無関係で base でも
    落ちるテストは ENV 項目（advisory）として green 要件から外す（`_lib/base-failure-triage.mjs`）
  - empty-diff gate — tree が base と同じなら 1 回差し戻し、Validate をやり直す
  - repo が `"dev-flow".local_verify` を宣言していれば、ci AC を green 後・Diff triage の前に pg-broker の使い捨て DB で
    ローカル実行する（`execLocalVerify`）。失敗は dev-implementer に差し戻す（`AGENT_AC_REIMPL_MAX` を AC コマンドの差し戻しと共有）
- **失敗の扱い**:
  - `tests:'error'`（起動失敗。待機の上限・start / wait の null・schema 不一致も stop して同じ）は green-fix せずに抜け、
    `GREEN_MAX` 到達の red は先へ進む（fail-safe。Final reconcile を skip した run は Merge tier の HOLD 理由になる）
  - `tests:'no_tests'`（実行対象 0 本）は通過扱いにせず green-fix もせずに抜ける（コード修正の問題ではない）。Merge tier が `no_tests_run` で HOLD
  - base 失敗の分類材料（`failed_files`・diff の一覧・base 再実行）が欠けた失敗は green-fix の対象（fail-safe。green 要件を緩めない）
  - workspace-prebuild の失敗はテストを実行せず red（fail-safe）
  - 差し戻し後も空 diff なら throw（fail-closed）。例外は人間の cross-repo ラベル opt-in と、worktree 外の dirty な成果物の決定論の証拠が
    揃ったときの graceful 終端（`_lib/cross-repo-gate.mjs`）
  - Validate が red なら local-verify を走らせず pr-iterate の CI 待ちに戻す（fail-open）。proxy の失敗は `exec-proxy.md` の `local-verify` 行
- **コード**: `execValidatePhase`・`execLocalVerify`・`execAcVerify`（`.claude/workflows/dev-flow.js`）、`_lib/implement-loop.mjs`、
  `_lib/run-tests-prompt.mjs`、`_lib/base-failure-triage.mjs`、`_lib/cross-repo-gate.mjs`、`_lib/local-verify.mjs`

## Diff triage

- **判定**: 実装後・PR 前の realized diff を 1 本の exec-proxy（`diff-triage`）で読み、次を決める:
  - danger-grep（security の危険パターン）と test-surface の hit — hit は SEC seed / TESTSURF として ledger に積む
  - 実効 shape — `classifyShape` が realized diff の file 数・行数と issue 由来の決定論特徴量（AC 数・`issue_type`・構造化 `breaking_change`）で
    1 回で決める。数える file は ephemeral・宣言外・基準画像を除いたもの。安全 floor（count 欠損・AC 欠落・out-of-enum の
    `issue_type`・`breaking_change === true` → complex）を通った run だけ、行数で下げ方向にだけ補正する。LLM の事前見積もりは使わない
  - フル経路の強制条件（`evalForced`）— danger-grep / testsurf の hit・green-fix・drop・宣言外変更。micro が lite route に入れるかを決める
  - 宣言外変更 — implementer が申告しなかった変更を concern に積む
  - security review 対象か: lite の入口。pr-iterate は引数で受けず reviewer 不問で hook が縛る `security-codex-relay` が取る
- この phase は判定しない。判定役が確かめる項目（SEC / TESTSURF seed と、implementer の concern・green-fix の監査・宣言外変更・未解消の
  BLOCKED / guard_blocked の concern）を ledger に積み（`seedJudgementItems`）、PR の後の review に渡す。宣言 `visual_snapshots` のある run は
  基準画像を撮り直す（`visual-snapshots.md`）
- **失敗の扱い**:
  - danger-grep の失敗・契約外の形は全 SEC seed を unchecked にして HOLD へ（fail-closed。軸A）。proxy の null・例外は abort せず
    per-field のフォールバックに倒す（abort は終端サマリーと journal を失う）
  - realized の files 欠落は NaN → complex（fail-safe）。行数が 1 file でも欠けた run は補正しない
  - security-scope の取得失敗・形の崩れは対象（fail-closed）
  - diff hash が取れなければ Merge tier で再判定する（fail-open）
- **コード**: `execDiffTriagePhase`・`parseDiffTriageFields`（`.claude/workflows/dev-flow-evaluate.js`）、`classifyShape`（`_lib/triviality.mjs`）、
  `_lib/diff-triage.mjs`、`_lib/testsurf.mjs`、`_lib/declared-paths.mjs`、`_lib/security-scope.mjs`

## PR

- **判定**: commit message と PR 本文を state から純関数で組み（`buildCommitMessage` / `buildPrBody`）、proxy に verbatim で保存・
  commit・push・PR を作成させる。PR 本文の見える部分は人間向けの要約（`behavior_changes` / `review_points` / `out_of_scope` と
  `Closes #N`）に限り、受入条件・設計判断・検証・`pr_sections` は `<details>` に畳む。ci AC がある run は PR に `ci_verify.label` を付ける。
  受入条件の結果は全件「未検証」で作る（Final reconcile が判定の結果で作り直す）
  - push は `pr-push start <log>` → `wait <log> --wait-sec <n>`（lock 上限 1800 秒）
  - push が `failed` で `pre-push-hook`（push しない）も `failed` なら 1 回だけ差し戻し、Validate と PR phase をやり直す（`runPushHookReimpl`）
  - **micro lite route**: `state.EFFECTIVE_SHAPE === 'micro' && !state.evalForced && state.dangerHits.length === 0 && CI_AC_INDEXES.length === 0 && !state.securityReview.target && !state.pushHookReimpl`
    の run は、フル pr-iterate の代わりに `pr-review-lite`（pr-reviewer の 1-pass review）→ `ci-check-lite`（CI の 1 回判定）の 2 spawn で
    終える。review が null・blocking（critical/major）なら CI を読まずに、CI が passed / no_checks でなければフル pr-iterate へ昇格する。
    lite の review は判定を返さない（受入条件は `final-ac-reconcile` が判定する）
  - それ以外の run は nested の `workflow('dev-flow:pr-iterate-run')`（`prIterateArgs()`。`nested.caller: 'dev-flow'`）。`judgement` で
    判定を頼む: AC ごとの actor・観測型、Diff triage が検出した危険クラスと testsurf の hit、未解消の concern、構成の変化の図
- **失敗の扱い**:
  - commit・push・PR 作成の中断（`committed:false`・PR 番号なし）は throw せず `pr_phase_failed` で終える（fail-closed。pr-iterate・Merge tier は
    走らせず、成果物・回収コマンドを返り値と journal に残して wrapper が issue コメントで渡す。同じ tree の再 push・force push はしない）
  - push の待機累計 3600 秒・読めない結果・throw は `pr-push stop`
  - lite の review・CI が判定できないときはフル pr-iterate へ昇格する（fail-safe）
- **コード**: `phase('PR')`・`prPhasePrompt`・`prPhaseFailure`・`prIterateArgs`（`.claude/workflows/dev-flow.js`）、
  `prPhaseJob`（`_lib/pr-artifacts.mjs`）、`classifyLiteReview`（`_lib/lite-route.mjs`）、`ciRelayResult`（`_lib/ci-check.mjs`）

## pr-iterate

- **判定**: review ⇄ fix を LGTM まで回す（上限 `MAX` は `args.max_iterations`。同じ指摘の反復は `REVIEW_STUCK` で stuck）。LGTM は
  review の approve・CI gate（passed / no_checks）・conflict なし・security review の clear（対象の run のみ）がそろった round で確定する。
  終端の status は `STATUS_HEADLINE` が持つ。
  - delta review — review#i（i ≥ 2）は前 round の review 時点の head から今の head までの fix delta だけを読む（`resolveReviewScope`）。sha が確定できない round は full review。full review が critical を 1 件以上返したら、次の round は full review に戻す（`nextCriticalPending`）。critical を返さない full review を経るまで delta review に戻さず LGTM にもしない — critical の fix を delta review が approve しただけでは LGTM にならない（delta 外は指摘されないので、他にも critical がある前提）
  - 判定 — `args.judgement` を受けた run は、full review が指摘と一緒に AC ごとの結果（ci AC を除く）・SEC / TESTSURF seed の解除・
    concern の解消・図の照合・人間が決める論点（`escalations`）を返し、返り値の `judgement` に判定の時点の fix 件数つきで載せる
    （`_lib/review-judgement.mjs`）。delta review は取り直さない。agent AC を未達と判定して critical / major の指摘が無い review には
    未達を major の指摘として足し、fix に回す（`reviewJudgementGapIssues`。human AC・`unreachable_env` は足さない）。`escalations` は fix に
    回さない。単体起動は判定を求めない
  - fix — `pr-fixer` に blocking と CI 失敗をまとめて 1 回で渡す。finding の文は決定論でスクラブして渡す
    （`_lib/review-finding-scrub.mjs`）。worktree の外を指す finding は fix から外し、返り値 `human_followups` と終端サマリーの
    「人間側 follow-up」に載せる（`excludeOutsideWorktree`）
  - push — fix・commit-ensure・conflict-resolve も `pr-push start` → `wait`（`running` は fix が自分で、他は workflow が待つ）
  - ci AC — 宣言された check を各 round の CI 判定から外し、LGTM 後に完了を待つ（`waitCiVerify`。local-verify で決着した run は待たない）
  - base との conflict — LGTM の候補の round で CONFLICTING / DIRTY なら base を merge し、`conflict-autoresolve` が衝突ファイルを型 A
    （全 hunk の base 側が空 → 和集合）/ 型 B（inline 生成区間内だけ → `sync-inlines --write` で再生成）に分類する。全ファイルが A / B なら
    push して次 round の review・CI gate を通してから LGTM。それ以外は merge を戻す — base の行を両側が書き換えた hunk は仕様判断なので LLM に解かせない
  - 敵対的 security review — 対象の run は各 round で review と並べて回す（`securityRound` / `securityGate`。`security-review.md`）
  - 単体起動 — wrapper（`pr-iterate/SKILL.md`）の `pr-iterate-prerun` が PR head の worktree を用意し `args.nested`
    （`caller: 'standalone'`）で渡す。`prior_devflow`（HOLD の dev-flow サマリー）があれば code ごとの回収状況（解消 / 未解消 / 未確認）を出し、
    確かめられない code は未確認で人に返す（`priorHoldRecovery`）。`prior_summary` の head が今の head と違えば、review の前に「再 review 中」コメントを足す（古い LGTM を今の head の根拠にさせない）。`--direction <file>` の修正方針は prerun が PR の worktree の
    外で読み、fix の prompt にだけ入れる（判定者には渡さない）
- **失敗の扱い**:
  - 判定を返さない review も review として成立する（fail-safe。受入条件は `final-ac-reconcile` に回り、seed と concern は未解消のまま）
  - review の null・throw は 1 回再試行し、だめなら `review_contract_error`。fix の null（1 回再試行）と commit・push を保証できない fix は `fix_failed`（fail-closed）
  - その spawn の throw・null・push 未完了・待機累計 3600 秒は `pr-push stop`
  - CI を確定できない・上限まで pending は LGTM にしない（fail-closed）
  - security review を clear にできない run は LGTM にしない（fail-closed）
  - mergeable の取得失敗は conflict の自動解消を試みない（fail-open）。自動解消できない conflict は LGTM で終え、Merge tier の HOLD に任せる（fail-safe）
  - `nested.caller` の欠落・out-of-enum（`NESTED_CALLERS`）、`--direction`・`args.judgement` の不正は throw（fail-closed）
  - isolation probe の `written:false` は throw（fail-closed）。cleanup と「再 review 中」コメントの投稿の失敗は fail-open
- **コード**: `.claude/workflows/pr-iterate.js`（`callReviewAgent`・`callFixAgent`・`ensureFixCommitted`・`applyCiFix`・`waitCiVerify`・
  `autoResolveConflict`・`securityRound`・`buildTerminalSummaryBody`）、`_lib/review-delta.mjs`、`_lib/review-normalize.mjs`、
  `_lib/ci-check.mjs`、`_lib/conflict-autoresolve.mjs`、`_lib/security-review.mjs`、`_lib/pr-comment-format.mjs`

## Final reconcile

- **判定**: review の判定を ledger に反映し、最終 tree の受入条件の判定を確定して、PR 本文を作り直す:
  - seed の解除 — 解除するのは Diff triage が判定役に渡した危険クラス・検出パターンの seed で、`cleared:true` と evidence がそろったものだけ。
    fail-closed の seed と渡していない seed は判定が何を返しても未 checked のまま
  - concern — `concern_resolutions`（`normalizeConcernResolution`）で CONCERN-* だけを更新する。triaged は表示専用で checked にしない
  - `escalations` — 正しさではなく人間が決める論点。`ESC-*` の escalate item として積み、Merge tier が HOLD にする
  - `fixes_applied > 0` か push hook 差し戻しの run は、worktree を PR の最終 HEAD に同期し、Validate と同じ start / wait を 1 回だけ実行する
    （green-fix はしない）。red は Validate と同じ規則で分け（`base-rerun#final`）、既存の失敗だけなら green（材料が欠ければ red）。残りを 1 回
    流し直し（繰り返すと本物の red を通す）、green なら flake 候補として開示（HOLD は外さない。PR が書いたテストの出力。`_lib/final-test-rerun.mjs`）。
    テストを実行できなければ `unavailable`（PR の CI の success では代えない。PR が CI を書き換えうる）。最終の changed-files で宣言外変更を再監査
  - 受入条件の判定の出どころ（返り値 `ac_judged_by`）— review の判定を使うのは、判定の後に fix が入っておらず、ci 以外の全 AC に根拠つきの
    結果が 1 件ずつある run だけ（`reviewJudgementAcSource`）。使えない run（fix が入った・lite route・判定が欠けた）は、
    最終 tree のテストが green（no_tests を含む）のときだけ Final AC reconcile（evaluator の `final-ac-reconcile`）が AC・未解消 item・
    review が解消扱いにした item の全件を判定し直す（`shouldRunFinalAcReconcile`。fix の前の tree で確かめた解消を最終 tree の解消として残さない）。
    どちらも無い run は、fix の前の判定を未達の内訳と終端サマリーにだけ使う
  - 未達 — agent AC の未達は `ac_agent_unsatisfied`、human AC と作り直しで埋まらない gap（`isReimplUnfixableGap`: `unreachable_env`・観測型の
    `proof_missing`）は人手 AC 待ち（`ac_human_pending`）。Final AC reconcile が最終 tree で初めて見つけた未達は `AC-FINAL-*` の critical も積む
  - redgreen-final — test で確かめたと返った AC（`verified_by:'test'` と `test_files` / `impl_files`）は、最終 tree で redgreen-verify
    （impl は `origin/<base>` との merge-base まで戻す）を `start` / `wait` で実行し、red→green が成立すれば deterministic に昇格する
    （`finalRedgreenTargets`）。観測型 AC は昇格したときだけ達成として扱う（`demoteUnprovenObservationalAc`）
  - 最終 tree のテストが green か no_tests なら、Final AC reconcile に `tests` / `green` と各 script のログパスを渡し、
    実行済みのテストを再実行させない（根拠にできるのは最終 diff が変更したファイルだけ）
  - PR 本文 — 最終 tree の判定があればその結果、fix の前の判定しか無ければ全 AC を「修正後に未再評価」で作り直す（`ac-checkbox-sync`）
- 再テストを skip した run の PR tree のテスト状態は Validate の結果のまま: `tests:'failed'` は `validate_test_red`（上と同じ再実行で開示）、
  `tests:'error'` は `validate_tests_not_run`（PR の CI の success では解除しない）、`tests:'no_tests'` は `no_tests_run` で HOLD
- **失敗の扱い**:
  - 同期失敗・throw・`tests:'error'` は `unavailable`（fail-safe → HOLD `final_reconcile_unavailable`）
  - Final AC reconcile の応答が検証に通らなければ `unavailable`（fail-closed → HOLD）
  - `concern_resolutions` の enum 外・形の不正は throw（fail-closed。親が HOLD で受ける）
  - `redgreen-final` の `start` / `wait` の失敗・throw・待機上限（`REDGREEN_WAIT_CAP_SEC`）・結果の欠落は `stop` して昇格しない。red→green 不成立も
    昇格せず、観測型 AC は人手 AC 待ちのまま（fail-safe）
  - changed-files の取得失敗は宣言外の再監査を skip（fail-open。test gate は維持）。PR 本文の更新失敗も fail-open
- **コード**: `phase('Final reconcile')`（`.claude/workflows/dev-flow-finalize.js`）、`_lib/review-judgement.mjs`、
  `_lib/final-test-rerun.mjs`、`_lib/final-ac-reconcile.mjs`、`_lib/redgreen-targets.mjs`、`_lib/post-eval-recheck.mjs`、`_lib/evaluator-contract.mjs`

## Merge tier

- **判定**: fix 後の最終 tree に対して `merge-tier-facts`（danger-grep の再実行・changed-files・PR の mergeable・CI checks・Closes 行）を 1 回で
  読み、danger を reconcile し直して `classifyMergeTier` が tier を決める。2 値で、blocking が残れば HOLD、それ以外は REVIEW。
  HOLD 理由の code は `_lib/merge-tier.mjs` の `pushBlocking` が持つ（一覧は `docs/dev-flow-atlas.md` の HOLD 理由表）。どの tier でも merge は人間
  - 敵対的 security review の対象の run（Diff triage か pr-iterate のどちらかで対象）は、pr-iterate が lgtm かつ security review が
    今の head で cleared でなければ HOLD（`security_review_unresolved`。gate_policy に依らない）
  - PR 本文に `Closes #N` が無ければ、run が決定論で組んだ最新の本文で入れ直す
  - 終端サマリーを PR に投稿する。末尾の marker（`<!-- dev-flow:<tier> head=<sha> -->`、HOLD は code 付き）は単体 pr-iterate の
    `prior_devflow` が読む
- **失敗の扱い**:
  - danger は fail-closed（HOLD を強制。軸A）。他のサブ結果は per-field で続け abort しない: `exec-proxy.md` の `merge-tier-facts` 行
  - 再判定・conflict・CI・Closes・投稿・journal は `exec-proxy.md` の `diff-hash-reuse（Merge tier の再判定 skip）` 行、
    `exec-proxy.md` の `pr-meta（Merge tier の conflict 検出）` 行、`exec-proxy.md` の `ci-checks（ENV item の CI 判定）` 行、
    `exec-proxy.md` の `closes` 行、`exec-proxy.md` の `closes-reinject` 行、`exec-proxy.md` の `post-comment` 行、
    `exec-proxy.md` の `journal-handoff` 行
- **コード**: `phase('Merge tier')`（`.claude/workflows/dev-flow-finalize.js`）、`classifyMergeTier`（`_lib/merge-tier.mjs`）、`_lib/merge-tier-facts.mjs`、
  `_lib/devflow-summary-format.mjs`、`_lib/journal-handoff.mjs`
