# capability-bound な判断

モデル性能・harness（Claude Code の workflow runtime・subagent・plugin loader）の能力しだいで見直す判断だけを置く。
モデル世代で変わらない不変条件（incentive-structural / blast-radius / contract）は `.claude/rules/dev-flow.md` にあり、
ここの判断を見直すときもそれは緩めない（軸A・human merge・fail-closed の理由）。

モデルか harness が更新されたら、このファイルだけを見直す。各項目の「sunset トリガ」に当たったものを「次のモデル世代での
測り直し方」に従って測り、撤去・緩和は issue → PR にする（merge は人間）。

本文のパスは `plugins/dev-flow/` を root とする plugin 相対パス（`tools/` と `.claude/rules/` は repo root）。

各項目は次の 4 欄を持つ（`_lib/devflow-rules-hygiene.test.mjs` が検査する）:

- **何をするか** — 今の仕組み
- **なぜ** — どの能力の不足を補っているか
- **sunset トリガ** — 見直しを始める合図。コードにある信号（`dev-flow-canary` の probe）か、major モデルリリースごとの dry-run。
  dry-run は、dev-flow-health が dev-flow の agent の解決後の model ID の変化（レポートの `model_changes`）を見つけて起票した
  self-improve issue を合図に回す（`agents/*.md` の `model:` は別名なので、世代が変わってもファイルに差分が出ない）
- **次のモデル世代での測り直し方** — 何を回し、何を見て撤去・緩和を決めるか

撤去・緩和しなかった項目には **直近の測定** 欄を置き、測った日・Claude Code の版・結果を 1 行で書く。測り直したら上書きする
（前の結果を並べない。前回との差は canary の report を比べて読む）。agent の model ID ごとに測る項目では、測り直した agent だけを
測った ID と結果付きで挙げる。挙がっていない agent と、挙げた ID が今の解決後の ID と違う agent は、今の解決後の ID で未測定である
（ID が変わっただけでは書き足さない）。

`dev-flow-canary` は `Workflow({ name: 'dev-flow:dev-flow-canary' })` で起動する read-only の capability canary
（`.claude/workflows/dev-flow-canary.js`）。probe ごとの pass / fail / unsupported を report JSON に書くので、直近世代の
report と比べて読む。

## 項目

### gate_policy の既定（LLM の major を advisory にする）

- **何をするか**: `_lib/gate-policy.mjs` の `DEFAULT_GATE_POLICY` を `llm-major-advisory` にし、ledger に積まれた LLM の major
  （実装役の concern・判定役の指摘）を収束・Merge tier の blocking に含めない（`gateLane`）。critical・決定論 check・seed は
  policy に依らず blocking で、ここの対象外（軸A）。review の critical / major が LGTM を止めるのは下の項目で、ここの対象外
- **なぜ**: LLM judge の major 判定は誤検知が多く、blocking にすると正しい変更を HOLD で止め続ける。判定精度はモデル世代で上がる
- **sunset トリガ**: major モデルリリースごとの dry-run
- **次のモデル世代での測り直し方**: major 指摘を返す判定役（`agents/pr-reviewer.md`）を新しい ID で回し直し、major 指摘の正しい指摘と
  誤検知を数える。入力と正誤の決め方は「pr-iterate の major 閾値」の測り直し方に従う。誤検知が blocking に耐える水準なら
  `DEFAULT_GATE_POLICY` を `llm-major-blocking` へ進める issue を立てる
- **直近の測定**: 測り直した agent は無い。据え置き

### pr-iterate の major 閾値

- **何をするか**: pr-iterate は pr-reviewer の critical と major を blocking にし（`.claude/workflows/pr-iterate.js` と
  `_lib/review-normalize.mjs` の blocking 抽出）、gate_policy に連動させない。merge 直前の最終ゲートとしての
  critical/major-always-blocks は blast-radius（rules）で、critical は sunset しない。見直すのは major を blocking に含める線引きだけ
- **なぜ**: major と minor の線引きは pr-reviewer の判定精度に依存する
- **sunset トリガ**: major モデルリリースごとの dry-run
- **次のモデル世代での測り直し方**: `agents/pr-reviewer.md` を前の ID と新しい ID で回して比べる。比べ方は
  「subagent の model・effort の割り当て」の全役割に共通の規則に従う
  - 入力: merge 済みの過去 run の、PR 全体を読む最初の review の prompt と、その review の時点の PR head のコード・base との diff。
    prompt は `gh pr diff` を読ませるので、当時の head と base の commit の diff に差し替える。merge 後の PR の diff は読ませない
    （指摘が直った後の diff なので、前の指摘が再現するかを測れない）
  - 正誤: critical/major 指摘は、指摘した不具合が review の時点のコードで実際に起きるかで決める。直されたか・そのまま merge されたか
    だけでは決めない（critical/major は LGTM の前に `pr-fixer` が直すので、誤検知も直されていることがある）
  - 比べる数: 前の ID の正しい指摘を新しい ID が挙げなかった件数（見逃し）と、新しい ID の誤検知の件数

  精度が実証されるまで major を advisory にしない。実証できたら pr-iterate の major blocking を `gateLane` 連動にする issue を立てる
- **直近の測定**: 測り直した agent は無い。据え置き

### exec-proxy の橋

- **何をするか**: workflow script から決定論 script を直接実行できないため、`agents/` の dev-runner 系 subagent に plugin の
  `libexec/` の実行物（`<plugin_root>/libexec/<name>` の絶対パス）を実行させ、stdout を verbatim で返させる。agent は capability 別に分け、frontmatter に有限の `maxTurns` を置く
  （担当・tools は `agents/*.md` の frontmatter、proxy ごとの失敗ポリシーは `dev-flow/references/exec-proxy.md`）。起動形の不変条件は rules
- **なぜ**: workflow runtime に fs / exec が無い
- **sunset トリガ**: `dev-flow-canary` の `direct_shell` と `direct_fs` が pass
- **次のモデル世代での測り直し方**: Claude Code の更新後に `dev-flow-canary` を回す。report の
  `bridge_sunset.exec_proxy_removable` が true（両 probe が pass）なら exec-proxy の
  prompt 群を直接実行に置き換え、dev-runner 系 agent ごと撤去する issue を立てる
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: direct_shell / direct_fs とも unsupported（runtime に require が無い）。据え置き

### CI polling の turn 会計

- **何をするか**: CI 待ちは 1 spawn = 1 判定・ループは script 側（`.claude/workflows/pr-iterate.js` と dev-flow の lite route）。
  初回 poll は `ci-check`、2 回目以降は `ci-wait-check`（`<plugin_root>/libexec/check-ci --wait` が待ってから 1 回判定する 1 単文）。polling ループを subagent 内に
  置かない。総待機上限は `args.ci_wait_ceiling_seconds`（未指定は `_lib/ci-check.mjs` の `CI_WAIT_CEILING_SECONDS`）。
  1 spawn の必要 turn（`CI_TURN_MARGIN` を含む）は中継の agent（`agents/stdout-relay.md`）の `maxTurns` を超えない（`_lib/ci-check.test.mjs` が
  agent md を実読して検査）。応答が `slept:true` でなければ積算せず、同じ応答の status も採らずに見送って次の poll へ進み、
  見送りが gate ごとに `CI_WAIT_MISS_TOLERANCE` 回を超えたら `ci_pending` で終端する
- **なぜ**: subagent の turn 会計は CI の所要時間に連動し、ループを subagent に置くと StructuredOutput 未達で `ci_error` に
  化ける。待機を check-ci の中の `ci-wait.sh` にする理由は下の「長い bare `sleep` の拒否」。`CI_TURN_MARGIN` は model が 1 判定に使う tool call 数の
  ばらつきを吸収する
- **sunset トリガ**: `dev-flow-canary` の `direct_shell` が pass（workflow が自分で待って CI を読める）。`CI_TURN_MARGIN` は
  major モデルリリースごとの dry-run
- **次のモデル世代での測り直し方**: `direct_shell` が pass なら polling を workflow 内へ移す issue を立てる。dev-flow-health の
  `model_changes` で `stdout-relay` の model ID の変化が起票されたら実 PR で `ci-check` / `ci-wait-check` を回し、
  transcript の API リクエスト数と文書化した手順数の差が `CI_TURN_MARGIN` に収まるかを見る
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: direct_shell が unsupported。据え置き

### inline generator の橋

- **何をするか**: `_lib` の canonical のうち、その workflow から参照される最上位宣言だけを `tools/sync-inlines.mjs` が
  workflow の `// ==== BEGIN inline:` 区間へ canonical の宣言順で生成する。参照は手書き部分の識別子から、生成した宣言の本文の
  識別子をたどって区間をまたいで決める（文字列・テンプレートの中も数える）。宣言名を決められない最上位の文は常に残す。
  宣言が 1 つも残らない区間は `--write` / `--check` が非 0 で止まるので `--remove` で区間ごと消す。区間との一致は generator と
  同じ `planInlineRegions` で `_lib/workflow-inlines.sync.test.mjs` が検証する。
  生成時にコメントを落とす（`dropComments`。literal の中身は保つ）ので、意図・理由のコメントは canonical 側に書く。
  区間の編集・canonical の構造制約・guard の不変条件は rules
- **なぜ**: workflow loader が ESM import を受け付けない。コメントと参照されない宣言を落とすのは、Workflow tool が上限サイズ
  以上の script を登録せず起動不能にするため（上限は `_lib/workflow-inlines.sync.test.mjs` の `WORKFLOW_SCRIPT_MAX_BYTES`。
  上限はファイルごとにかかり、工程を別 workflow に切り出すと同じ canonical が各ファイルに入る）。識別子の数え方は余分に
  残す側に倒す — 取りこぼしは実行時の ReferenceError になる
- **sunset トリガ**: `dev-flow-canary` の `direct_import` が pass
- **次のモデル世代での測り直し方**: Claude Code の更新後に `dev-flow-canary` を回す。report の
  `bridge_sunset.inline_generator_removable` が true ならマーカー区間を `import` 文に
  置き換え、generator・`_lib/workflow-inlines.sync.test.mjs`・inline guard hook（`hooks/hooks.json`）を撤去する issue を立てる
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: direct_import が unsupported（import 式は parse 時に拒否）。据え置き

### 長い bare `sleep` の拒否

- **何をするか**: CI の待機は bare `sleep <秒>` を直接呼ばず、`<plugin_root>/libexec/check-ci --wait <秒>` の単文で行う（check-ci が
  `pr-iterate/scripts/ci-wait.sh` — 短い sleep をつないで同じ総待機時間を作る script — を実行してから 1 回取得する）
- **なぜ**: harness の Bash tool は、呼び出し全体が `sleep <N>` で N が数秒を超える形を拒否する。bare `sleep` では実際には
  待たずに拒否され、待機の会計が実時間からずれる
- **sunset トリガ**: major モデルリリースごとの dry-run（同梱の Claude Code 更新を含む）
- **次のモデル世代での測り直し方**: subagent から長い bare `sleep` を 1 回呼び、拒否されずに実時間だけ待つかを見る。待つなら
  check-ci の中の `ci-wait.sh` の連結を 1 回の `sleep` に置き換える issue を立てる（中継の Bash は check-ci 1 単文のまま）
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: subagent の sleep 45 は待たずに拒否された。据え置き

### 読み取り系 git の optional lock

- **何をするか**: dev-flow の `libexec/` の wrapper は exec の前に `GIT_OPTIONAL_LOCKS=0` を export し、読み取り系 git が index の
  書き戻しのために `.git/worktrees/*/index.lock` を取りに行かないようにする（`tests/libexec-wrappers.bats` が pin）。commit・
  worktree add 等の必須ロックには効かない
- **なぜ**: 起動元 checkout の `.git` が sandbox から書けない場合（harness の組み込み保護や sandbox 設定が write deny している
  場合）だけ、optional lock の取得が EPERM で落ちる。`.git` が書ける checkout では踏まない
- **sunset トリガ**: major モデルリリースごとの dry-run（同梱の Claude Code 更新を含む）
- **次のモデル世代での測り直し方**: worktree 分離セッションで `GIT_OPTIONAL_LOCKS=0` を付けずに `git status` を回し、`index.lock`
  の EPERM が出るかを見る。出なければ wrapper の export を外す issue を立てる
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: 判定できない（EPERM は出なかったが、.git が write deny の条件で測れていない）。据え置き

### subagent の model・effort の割り当て

- **何をするか**: 各 subagent の model・effort・`maxTurns` は `agents/` の frontmatter で決める（値は `_lib/agent-frontmatter.test.mjs` が
  pin）。call site は effort を opts で渡さず、品質ゲート agent（evaluator・pr-reviewer・security-reviewer）には `opts.model` も渡さない
  （rules）。override は Validate の green-fix だけで、`dev-implementer` を sonnet で起動する（`_lib/impl-model-default.test.mjs` が pin）。
  pr-iterate の fix は専用の `pr-fixer` の frontmatter で起動する
- **なぜ**: 判定の精度・完走率と所要・コストの釣り合いは、モデル世代ごとに変わる。green-fix は環境起因の blocker 報告か小さな
  test script の修正が中心で implementer と同じ推論を要さず、green-fix が入った run はフル経路になり、判定役の concern にテスト弱体化監査が入る。
  `maxTurns` は API リクエスト数で数え、opts では変えられないので frontmatter に置く
- **sunset トリガ**: major モデルリリースごとの dry-run
- **次のモデル世代での測り直し方**: 測る agent を前の ID と新しい ID（割り当てを変える候補を測るときは、今の割り当てと候補の
  model・effort）の両方で、下の役割ごとの入力から回して比べる。入力は spawn の transcript（prompt と Read の結果）から取る。
  全役割に共通の規則は次の 3 つ:
  - 前の ID は、変化した ID と同じ別名（frontmatter の `model:` か、下の green-fix で渡す別名）から直前に解決されていた ID とする。
    `previous_model_ids` はその agent が使った ID を別名で分けずに並べ、両方の別名の ID が混ざりうるので、そのまま前の ID とみなさない。
    前の ID を起動できないときは比べられないので、割り当てを変えず未測定のままにする
  - 前の ID と新しい ID の両方を、今の agent 定義の指示のまま同じ入力で回す。過去 run に残る結果を前の ID の結果として使わない
    （当時から指示や判定する agent が変わった分まで ID の差に数えてしまう）
  - 測る agent の結果を別の agent が判定するときは、判定する agent の model と指示を両方で揃える

  全役割で、役割ごとの指標に加えて、結果を返さずに打ち切られた spawn の数・所要とコストを比べる。指標が劣化しなければ今の割り当てを保ち、
  劣化するなら frontmatter の model・effort を変える issue を立てる。品質を落とさずに所要かコストが下がる割り当てが見つかったときも
  同じ issue を立てる。品質ゲート agent に `opts.model` を渡さない不変条件は変えない
  - 判定役（`evaluator`・`pr-reviewer`・`security-reviewer`・`security-judge`）: merge 済みの過去 run の判定を、同じ head と base の diff・
    同じ受入条件（`security-judge` は同じ diff と同じ Codex の指摘）で回し直す。正誤の決め方は 4 つに共通で、前の ID と新しい ID で
    食い違った判定の正誤を、その起動の時点の head のコード（AC の判定では、関係するテストの実行結果も）で決める。前の ID の判定を正解と
    みなさない。比べる数は、通してはいけないものを通した件数（見逃し）と、通してよいものを止めた件数（誤った停止）の 2 つで、
    どちらも増えなければ劣化しないとする
    - `pr-reviewer`: 入力と critical/major 指摘の正誤の決め方は「pr-iterate の major 閾値」の測り直し方に従う
    - `security-judge`: 前の ID が real とした指摘を unlikely / out_of_boundary に下げたものも、diff に照らして正しいかを見る
    - `evaluator`: 入力は、過去の `evaluator` の transcript に残る prompt と、その起動の時点の PR head・base の commit。prompt の
      `origin/<base>` は当時の base の commit に固定し、merge 後の base branch との diff を読ませない。prompt が指すテストログが残って
      いなければ、同じ head で取り直したログに差し替える。指摘を返さないので返り値で比べる — `final-ac-reconcile` は AC ごとの
      `satisfied`・未達の内訳（`unreachable_env` を含む）・`recheck_resolutions` の `resolution`、`security-clearance-final` は
      危険クラスごとの `cleared`
  - 実装・修正役（`dev-implementer`・`pr-fixer`）: 判定を返さないので、出した変更を受け取る側の結果で比べる。比べる
    critical/major 指摘は、判定役に共通の正誤の決め方で正しいと決めた指摘だけにする（件数に誤検知が混ざると、変更の良し悪しと
    食い違う）。受入条件の判定が前の ID と新しい ID で食い違ったときも、同じ決め方で正誤を決める。`dev-implementer` は merge 済みの
    過去 issue を同じ base commit から最初の review まで回し直し、review#1 の受入条件の判定・critical/major 指摘の件数・Validate が
    green-fix なしで green になるかが劣化しないこと。`pr-fixer` は merge 済みの過去 run の fix を同じ PR head と同じ指摘（review・CI・
    security review）から回し直し、次の round の review で渡した指摘が解消し、新しい critical/major 指摘とテストの red が増えないこと、
    `deferred_security_ids` に入れて人に返した指摘が前の ID と食い違うなら、その理由が正しいこと
  - 分類・質問役（`dev-runner`）: `ac-observational` は merge 済みの過去 run の issue タイトルと全 AC の文面で回し直し、AC ごとの観測型の判定と
    AC が指定した検証コマンドが前の ID と一致すること。食い違う AC は文面に照らして正誤を決め、誤りと、判定できない（null）AC が増えないこと。
    `analyze-clarify` は、ゲートで止まり、本文を直した後に merge まで進んだ issue の、止まった時点の本文とゲート理由で回し直し、全部の
    ゲート理由に質問があること、issue の作成者が本文を直せばゲートを通る具体的な質問であること、本文に無い前提を足していないこと
  - コマンド解決役（`test-command-resolver`）: merge 済みの過去 run の同じファイルの束から回し直す。解決できた束では `dir` と
    そこで起動する全件用・ファイル指定用のコマンドの組が前の ID と一致すること。食い違う組は base の tree で起動し、対象のテストが漏れなく走るかで
    正誤を決める。`unresolved` を返した束では新しい ID も `unresolved` を返すこと。推測で埋めたコマンド（束に根拠が無い・workflow の照合で
    落ちる）と、解決できていた束での `unresolved` が増えないこと
  - 中継役（`dev-runner-haiku`・`dev-runner-haiku-ro`・`dev-runner-haiku-wo`・`stdout-relay`・`security-codex-relay`）: merge 済みの過去 run の prompt を、
    同じ出力になる tree で回し直す。push・PR 作成・コメント投稿のように外へ書く prompt は、検証用の repo と PR に宛先を替えて回す。
    実行したコマンド（`dev-runner-haiku-wo` は書いたファイル）が prompt の指定と一字一句同じこと、返り値が実際の stdout・エラー文と同じで
    schema を通ること、失敗を成功として返さないこと、hook に拒否された回数が増えないこと
  - issue 本文の判定役（`issue-plan-reviewer`）: dev-flow の run では起動されないので、入力は過去の `issue-plan-reviewer` の transcript に残る
    判定時の issue 本文にする。`blocking` が 1 件以上付いた本文と 0 件の本文の両方を使う（起票済みの本文は直した後のもので、それだけでは
    見逃しが分からない）。チェックリストと対象コードの commit、兄弟の本文があればそれも新旧の ID で揃える。比べるのは次の 3 つ:
    前の ID が `blocking` にした項目を新しい ID も `blocking` にするか（しなければ見逃し）、前の ID が `non-blocking` にした項目を新しい ID が
    `blocking` にしたとき、引用と理由が本文と対象コードに照らして正しいか（正しい指摘か誤検知か）、返り値が Blocking Categories の
    全項目の判定を持つか。見逃しと誤検知が増えず全項目の判定が揃えば今の割り当てを保ち、そうでなければ frontmatter の model・effort を
    変える issue を立てる

  green-fix の override は frontmatter に無いので別に測る。override の別名（`'sonnet'`）が解決された ID の変化を dev-flow-health が
  起票したら（`model_changes` の `dev-flow:dev-implementer` のうち、transcript の prompt が green-fix のもの）、green-fix が入った
  merge 済みの過去 run の green-fix を同じ失敗の入力（同じ commit・同じ失敗したテストの出力）から、上の共通の規則に従って前の ID と
  新しい ID で回し直して比べる — green-fix の後に Validate が green になるか・判定役のテスト弱体化監査で弱体化と判定されないか・結果を返さずに
  打ち切られた spawn の数・所要とコスト。劣化しなければ override の別名を保ち、劣化するなら別名を変える issue を立てる
- **直近の測定**: 測り直した agent は無い。据え置き

### security-reviewer の cwd

- **何をするか**: `agent()` が cwd を受け付けないので、security-reviewer は worktree の cwd で起動する。PR が reviewer の
  session に自動で読み込まれる指示ファイルを変えるときは、Claude 経路の review を clear にせず止める（`reviewer_context_changed`）
- **なぜ**: harness が subagent の cwd を選ばせないため、PR が書いた指示ファイルが reviewer に届く
- **sunset トリガ**: `dev-flow-canary` の `agent_opts_cwd_applied` が pass
- **次のモデル世代での測り直し方**: pass なら reviewer を worktree の外の cwd で起動する形へ移す issue を立てる。
  `reviewer_context_changed` の停止は incentive-structural として残す
- **直近の測定**: 2026-12-10、Claude Code 2.1.340: agent_opts_cwd_applied が fail（opts の cwd を渡しても repo root のまま）。据え置き

### agent 指示の capability-bound な部分

- **何をするか**: `agents/` の指示のうち、現行モデルの取りこぼしを防ぐための手順の分解・禁止表現の列挙・書き直し例・
  判定基準の細かな具体化。指示ごとに contract / incentive-structural / blast-radius / capability-bound を宣言する（rules）。
  evaluator・pr-reviewer・dev-implementer は各 `## ` 節に `正当化クラス: <class>` を書き（`_lib/devflow-rules-hygiene.test.mjs`
  が検査する）、capability-bound を宣言した節は `agents/evaluator.md` の「進め方」「書き方」、
  `agents/pr-reviewer.md` の「ワークフロー」「Step 1-2: 情報・context 収集」「Step 3: 系統的レビュー（dimension）」
  「文体ルール（日本語主体）」「原則」、`agents/dev-implementer.md` の「守ること」「Bash の書き方（worktree 隔離ガード）」
  「進め方の目安」、`agents/pr-fixer.md` の「規約」。対象は節のうち capability-bound と宣言した段落・項目だけで、同じ節にある他のクラスの宣言は外さない
- **なぜ**: frontier モデルなら指示なしでも同じ品質が出る指示は、残すほど prompt が膨らむ
- **sunset トリガ**: major モデルリリースごとの dry-run
- **次のモデル世代での測り直し方**: dev-flow-health の `model_changes` で下のどれかの agent の model ID の変化が起票されたら、
  その agent の節だけを測り直す。その agent の capability-bound と宣言した段落・項目を外した agent と外す前の agent を
  どちらも新しい ID にして同じ入力で回し、下の指標が劣化しないことを確かめてから削る。他の項目の手順に従うときは、そこの「前の ID」を
  外す前の agent、「新しい ID」を外した agent と読み替える（今の指示から変えるのは、外す段落・項目だけ）。contract / incentive-structural / blast-radius の指示は外さない
  - `agents/evaluator.md`: `final-ac-reconcile` と `security-clearance-final` の両方を回す。入力・比べる返り値・正誤の決め方は
    「subagent の model・effort の割り当て」の `evaluator` の部分と、判定役に共通の決め方に従う。見逃しと誤った停止が増えず
    劣化しないことを確かめてから外す。過去の起動が無くて片方を測れないときは、その起動にも効く段落・項目を外さない
  - `agents/pr-reviewer.md`: 入力と critical/major 指摘の正誤の決め方は「pr-iterate の major 閾値」の測り直し方に従う。
    受入条件の判定の再現（食い違いの正誤は判定役に共通の決め方で決める）と、critical/major 指摘の見逃し・誤検知の件数が劣化しないこと
  - `agents/pr-fixer.md`: 入力は、`visual_snapshots` を宣言した repo の merge 済みの過去 run のうち、画面の表示を変えた fix の PR head と
    prompt。撮影シナリオの項目を外した `pr-fixer` と外す前の `pr-fixer` を新しい ID で回し、表示を変えた画面とその状態を写す撮影シナリオが
    fix の後にあるか・基準画像の PNG を `pr-fixer` が書いていないかの 2 つが劣化しないこと。該当する過去の fix が無ければ測れないので、
    項目を外さない
  - `agents/dev-implementer.md`: `dev-flow:dev-implementer` の新しい ID がどの別名から解決されたものかで従う項目を分ける
    （transcript の prompt が Validate の green-fix のものなら override、それ以外は frontmatter）。frontmatter の `model:` の別名から
    来た ID の変化は、merge 済みの過去 issue を同じ base commit から Implement 〜 最初の review まで回し直し、実装を
    受け取る側の結果が劣化しないこと — review#1 の受入条件の判定、review#1 の critical/major 指摘の件数、Validate が green-fix なしで green に
    なるか（implementer 自身の報告は指標にしない）。判定する agent の揃え方と、指摘・受入条件の判定の正誤の決め方は
    「subagent の model・effort の割り当て」の全役割に共通の規則と、実装・修正役の部分に従う。green-fix の override の別名から来た ID の
    変化は節を測り直さず、「subagent の model・effort の割り当て」の測り直し方の green-fix の override の手順に従う
- **直近の測定**: 測り直した agent は無い。据え置き
