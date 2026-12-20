# i dev-flow Pipeline Atlas

GitHub issue から LGTM までを 7 phase で駆動する `dev-flow` の実処理を図で示す。
すべて実装ソース（`plugins/dev-flow/.claude/workflows/dev-flow.js` /
`plugins/dev-flow/.claude/workflows/dev-flow-evaluate.js` /
`plugins/dev-flow/.claude/workflows/dev-flow-finalize.js` /
`plugins/dev-flow/.claude/workflows/pr-iterate.js` /
`.claude/rules/dev-flow.md`）から起こしたもので、要約や理想形ではない。

規約・設計判断の正典は [`.claude/rules/dev-flow.md`](../.claude/rules/dev-flow.md)。
本ドキュメントはその視覚的な索引であり、両者が食い違う場合は rules 側が正しい。

## 不変条件

どのモデル世代でも緩めない。

- **merge は常に人間。** LGTM 後にユーザーが merge する。全 tier で例外なし
- **1 issue = 1 PR。** Implement は全 shape で `dev-implementer` を単一 worktree に 1 spawn する
  （parallel fan-out は持たない）。issue 分割も integration branch も使わない
- **軸A invariant。** 決定論オラクル・danger-grep の fail-closed・critical アイテムはどの `gate_policy` でも
  blocking。policy で緩めない
- **後方互換 scaffolding を作らない。** enum 外の値は legacy fallback ではなく明示 error にする

---

## 1. パイプライン全体

wrapper skill が worktree へ `EnterWorktree` で入り（無ければ Claude Code が作る）、その中で `dev-flow-prerun` が
作業ブランチへ付け替えた上で、dynamic workflow `dev-flow-run` を起動する。phase 遷移とループは workflow script が JS で保持し、中間 state は外部 JSON ではなく
script 変数と `workflow()` の引数・返り値に持つ。`dev-flow.js` が持つ phase・起動する工程の workflow と新しい処理の
置き場所は [`.claude/rules/dev-flow.md`](../.claude/rules/dev-flow.md) に従う。4（Diff triage）は
`workflow('dev-flow:dev-flow-evaluate-run')`（`dev-flow-evaluate.js`）が持ち、親はその返り値の state で 5 に進む。
pr-iterate の後の 6〜7 と終端サマリーの投稿は `workflow('dev-flow:dev-flow-finalize-run')`（`dev-flow-finalize.js`）が持ち、
その返り値が dev-flow の返り値になる。

受入条件・危険クラス・concern の判定は PR の後の review（pr-iterate の `pr-reviewer`）が持つ。review が見つけた未達と指摘は
同じ pr-iterate の fix に回り、PR の前に実装へ差し戻すループは持たない。判定の結果は Final reconcile が ledger と PR 本文に反映する。

まず概観を示し、続いて 7 phase を 1 phase 1 節で展開する。

### 1.1 概観

```mermaid
flowchart TD
    U["/dev-flow ISSUE"] --> PF["wrapper preflight<br/>dev-flow-prerun → enter_required なら EnterWorktree → 同じ引数で再実行<br/>（base → worktree → clean → analyze ‖ stack）<br/>→ ensure-worktree-deps --setup（deps install）"]
    PF --> W["Workflow: dev-flow-run<br/>args.setup = ensure-worktree-deps の JSON<br/>（prerun の出力 + deps / epoch_end）"]
    W --> S["1. Setup"]
    S --> I["2. Implement"]
    I --> V["3. Validate"]
    V --> SF["4. Diff triage"]
    SF --> R["5. PR"]
    R --> FR["6. Final reconcile"]
    FR --> MT["7. Merge tier"]
    MT --> HU["merge は常に人間"]

    S -.->|"fail-closed"| AB["throw / workflow abort"]
    V -.->|"空 diff が 2 回連続"| AB
    S -.->|"analyze ゲート（Setup 末尾）:<br/>prerun analyze 失敗 / AC 空 /<br/>comment の訂正・矛盾 / 判定役が未確定"| NC["needs_clarification<br/>worktree は保持"]
    I -.->|"NEEDS_CONTEXT"| NC
    SF -.->|"risk 欠落・実行不能"| FC["fail-closed<br/>merge tier HOLD 強制"]
    SF -.->|"dev-flow-evaluate-run の throw /<br/>返り値の形が不正"| EH["HOLD・PR は作らない<br/>(handoff は親が 1 回)"]
```

破線は正常系から外れる経路。`needs_clarification` は worktree を保持したまま返るので、
人間が確認して `dev-flow-prerun` から再起動すれば同じ worktree が再利用される（`setup` は
再取得する — 前回の epoch を使い回すと isolation probe のファイル名が衝突して abort する）。

### 1.2 Setup

決定論処理（base 解決・使う worktree と作業ブランチの判定と起点検証・作業ブランチへの付け替え・`.devflow-tmp` clean・
issue analyze・stack 検出）は run 前に wrapper skill が top-level の Bash 1 コマンド
`dev-flow-prerun` で済ませる。prerun は worktree を作らない（sandbox 内からは起動元 repo の `.git/worktrees` に書けない）。
cwd が使う worktree の中でなければ `worktree_status:"enter_required"` と worktree のパス・登録済みか
（`worktree_registered`）を返して止まり、wrapper が `EnterWorktree`（登録済みなら path、未登録なら name。Claude Code が
branch `worktree-<ディレクトリ名>` で作る）で入ってから同じ引数で再実行する。prerun は deps install をしない。install は依存の postinstall（対象 repo の
任意コード）を走らせるので、repo の任意コードを実行しない prerun の子にせず、wrapper が別の Bash 呼び出し
`ensure-worktree-deps --setup <worktree>/.devflow-tmp/prerun-setup.json` で回す。その stdout JSON（prerun の出力に
`deps` / `epoch_end` を足したもの）を `args.setup` として渡す。analyze 段（`prerun-analyze.sh`:
`analyze-issue --contract` の決定論 parse。決定論で決まらない判定は state file に材料を書いて判定役への依頼にする）は
stack 検出（detect-stack）と並列に走る。
Setup phase の spawn は末尾の analyze ゲートだけ: prerun が判定を依頼した issue は `issue-intent-judge#N` を 1 本、
ゲートが引いたときは `analyze-clarify#N` 1 本で終端し、
通過したときは全 AC を渡す `ac-observational#N` を 1 本、続けて isolation probe を 1 本。

```mermaid
flowchart TD
    P0["wrapper: dev-flow-prerun<br/>（起動元の cwd）"] -->|"enter_required"| EW["EnterWorktree<br/>登録済みなら path / 未登録なら name"]
    EW --> PR
    P0 -->|"cwd が worktree の中"| PR["dev-flow-prerun（worktree の中）<br/>base → worktree → clean → analyze ‖ stack<br/>→ 別の Bash 呼び出しで ensure-worktree-deps --setup（deps install）<br/>JSON 1 行を args.setup へ"]
    PR --> IN["Workflow 起動"]
    IN --> S1["validatePrerunSetup(args.setup)<br/>純関数・spawn なし"]
    S1 --> OUT["Setup 末尾の analyze ゲートへ（下図）"]

    P0 -.->|"それ以外の ok:false"| STOP["wrapper が停止し人間へ報告"]
    PR -.->|"ok:false"| STOP
    S1 -.->|"setup 欠落 / ok:false<br/>必須キー欠落"| AB["throw / abort"]
```

`dev-flow-prerun` の各段は独立に `ok:false` を報告し後続段を巻き込まない。base は明示指定なら
origin に存在するか検証、未指定なら `origin/dev` → `origin/HEAD` の順。Claude Code が作った直後の branch
`worktree-<ディレクトリ名>`（未コミットの変更が無いもの）は、作業ブランチへ `git switch` で付け替える。新しい作業ブランチは
`origin/BASE` から `--no-track` で作り（upstream を持たない）、local の既存 branch はそのまま switch する。それ以外の
branch・detached HEAD・未コミットの変更がある `worktree-<ディレクトリ名>` は付け替えずに `ok:false`。
既存 worktree を再利用するときは、branch の reflog の作成記録
（`branch: Created from <ref>`）が `origin/BASE`（または pr-iterate-prerun が作った `origin/feature/issue-N`）かで
起点を検証する。`args.setup` が無い・`ok:false`・必須キー欠落は workflow が
即 throw し、workflow 内 proxy への fallback は置かない（後方互換 scaffolding 禁止）。
新しく作られる worktree は repo 内 `.claude/worktrees/df-N` だけで（`EnterWorktree` は repo の外に作れない）、書き込めない
（`worktree_status:"unwritable"`）場合は `ok:false` で人間に返す。
isolation probe は wrapper で代替しない — subagent の Write 経路が通ることの検証であり、
top-level の Bash では意味が変わる。

**Setup 末尾: analyze ゲート**

```mermaid
flowchart TD
    PA["prerun（stack 検出と並列）: prerun-analyze.sh<br/>analyze-issue --contract → 決定論 parse<br/>breaking keyword hit（明記行なし）・comments present →<br/>state file を書き judge_requests に載せる<br/>権限の無い人の comment → uncertain"] --> IN["args.setup.analyze"]
    IN --> A0{"analyze.ok ?"}
    A0 -->|no| NC["needs_clarification<br/>source=analyze_prerun<br/>spawn 0"]
    A0 -->|yes| A1["buildReqFromContract<br/>whitelist 検証 → REQ"]
    A1 -->|"不合格"| AB["throw（prerun 出力の契約違反）"]
    A1 --> AJ{"judge_requests 非空 ?"}
    AJ -->|yes| AJ1["issue-intent-judge（sonnet・Read だけ）1 spawn<br/>state file を読み選択肢で答える<br/>失敗・無効・unsure → uncertain<br/>override・conflict → comment_conflicts"]
    AJ1 --> A2
    AJ -->|no| A2
    A2{"AC 空 / comment_conflicts 非空 /<br/>uncertain 非空 / repo 内外が混ざった AC ?"}
    A2 -->|yes| A3["analyze-clarify（dev-runner）1 spawn<br/>人間向け missing_context を生成"]
    A3 --> NC2["needs_clarification<br/>source=analyze<br/>isolation-probe / 実装 agent は spawn しない"]
    A2 -->|no| AOA["ac-observational（dev-runner）1 spawn<br/>全 AC を AC の文面だけで観測型か判定<br/>失敗・判定不能・応答なしは観測型"]
    AOA --> A4["isolation probe<br/>Write tool で書けるか<br/>token = setup.epoch"]
    A4 -->|"written:false"| AB
    A4 --> OUT["Implement へ"]
```

analyze ゲートは Workflow 内では純関数の検証と上図のゲート判定で、prerun が判定を依頼しなかった issue ではゲート自体の spawn は 0。
issue を LLM が転写する工程が無いので provenance 突合・comment_count 突合も無い。決定論で解けない 2 理由だけを、prerun が
state file（`.devflow-tmp/issue-intent-state.md`。title・本文の全文・判定対象の comment・時刻を切り詰めずに書く）と
`judge_requests` で依頼し、ゲートが Read だけを持つ判定役 `issue-intent-judge#N`（sonnet）を 1 回起動して聞く:
breaking keyword hit（title の `!` marker と本文の明記行で決まらないとき）は 2 問（後方互換を保たない API / 形式の変更か・
既存データの変換を要するか。どちらかが yes で `breaking_change=true`、両方 no で false、unsure を含めば `uncertain`）、
comments present は comment ごとに `override` / `conflict` / `resolved` / `unrelated` / `unsure`（進むのは resolved と
unrelated だけ。override は投稿者の権限によらず止めて、訂正を本文に反映してから再実行するよう返す）。判定役の失敗・
schema 違反・質問 id の欠け・選択肢外は `uncertain` に倒す（fail-closed）。issue 報告者でも OWNER / MEMBER / COLLABORATOR でも
ない人の comment は、判定役の答えによらず prerun が `uncertain` に積む。dev-flow 自身の comment（`<!-- dev-flow` の marker）は
判定の対象から外す。ゲートが引いたときだけ sonnet を
1 spawn（`analyze-clarify#N`）して人間向けの質問文を作る。ゲートを通過した run は、全 AC を AC の文面と issue タイトルだけを読む
`ac-observational#N`（dev-runner）に 1 回で渡して観測型かを判定する（正規表現・判定役で候補を絞らない。失敗・判定不能・
応答に無い AC は観測型として扱う）。telemetry の `analyze_path` は `contract` / `judge` /
`sonnet`（ゲート後のみ）の 3 値。

### 1.3 Implement

Setup 末尾の analyze ゲート直後に issue から単一 task の plan を合成する（planner 0 回、`implement#synth-plan`。
shape はこの時点では決まっていない — Diff triage で realized diff から決める）。
合成 task の `file_changes` は空で始まり、Implement の返却 `files` を宣言として取り込む。

`dev-implementer`（plan+impl 統合、frontmatter fable）を単一 worktree に 1 spawn する。parallel fan-out・
issue 分割・integration branch は使わない。

```mermaid
flowchart TD
    IN["plan 確定"] --> I1["dev-implementer を 1 spawn<br/>impl:serial:issue-N"]
    I1 --> I3{"status"}
    I3 -->|OK| OUT["Validate へ"]
    I3 -->|BLOCKED| I4["累積 findings を付けて再 spawn<br/>reimpl-blocked#b / BLOCK_MAX"]
    I4 --> I3
    I3 -->|NEEDS_CONTEXT| NC["needs_clarification<br/>source=implement（再分析はしない）"]
```

### 1.4 Validate

```mermaid
flowchart TD
    IN["実装完了"] --> V1["test 実行"]
    V1 --> V2{"green ?"}
    V2 -->|no| V3["green-fix（sonnet）<br/>テスト弱体化は禁止"]
    V3 --> V1
    V2 -->|"yes / no_tests<br/>GREEN_MAX 到達"| V4{"empty-diff gate<br/>origin/BASE と一致 ?"}
    V4 -->|"差分あり"| OUT["Diff triage へ"]
    V4 -->|"空 diff"| V5["cross-repo probe<br/>差し戻し 1 回"]
    V5 -->|"差分あり"| OUT
    V5 -->|"再度空"| AB["throw / abort"]
```

format / lint はこの phase の責務外で、test の結果だけを見る。
`GREEN_MAX` 到達時は red のまま次へ進むが、未解消の状態は merge tier が HOLD で受け止める。

4 は `dev-flow-evaluate-run` の中で走る。親は Validate までの state を引数で渡し
（`_lib/stage-contract.mjs` の `EVALUATE_ARGS_SPEC`。子は形が違えば throw）、子の返り値（`EVALUATE_RESULT_SPEC`）を確かめてから
PR へ進む。子の throw・形の不正な返り値は Diff triage を通ったものとして扱わず、PR を作らずに HOLD で終える
（返り値の `status: evaluate_failed` と log に出し、journal handoff は親が 1 回だけ行う）。

### 1.5 Diff triage

```mermaid
flowchart TD
    IN["test green"] --> C1["diff-triage.sh<br/>統合 exec-proxy・1 呼び出し"]
    C1 --> C2["ephemeral・宣言外を count から除外"]
    C2 --> C3["classifyShape(req, realizedCount, lineStats)<br/>EFFECTIVE_SHAPE 確定"]
    C3 --> C4["判定役が確かめる項目を ledger に積む<br/>SEC / TESTSURF seed・concern"]
    C4 --> C5{"micro かつ<br/>evalForced=false ?"}
    C5 -->|no| OUT["PR へ<br/>フル経路（pr-iterate）"]
    C5 -->|yes| ONE["PR へ<br/>lite route の候補"]

    C1 -.->|"risk 欠落・実行不能"| FC["fail-closed<br/>SEC 全 unchecked → HOLD"]
```

`diff-triage.sh` は risk（danger-grep）/ files（realized diff）/
diffhash / lines（ファイルごとの追加・削除行数。untracked は `wc -l`）を 1 回で返す。フィールドごとに失敗セマンティクスが分かれており、**risk の欠落だけは
fail-closed** で SEC seed を全 unchecked にして merge tier を HOLD へ倒す（軸A invariant）。

`evalForced`（フル経路の強制条件）が true になる条件は次のいずれか。micro は `evalForced` が true だと lite route に
入らず、PR の後に pr-iterate（review ⇄ fix と security review）を通る。

- danger-grep hit / test-weakening 検出 / plan 宣言外の変更
- green-fix が発生した / dev-implementer が null を返して task を落とした

この phase は判定をしない。判定役（PR の後の review）が確かめる項目を ledger に積むだけで、積んだ項目は nested pr-iterate の
引数 `judgement`（AC ごとの actor・観測型・危険クラス・test-weakening の検出・concern）で review に渡る。危険クラスと
test-weakening の seed を解除できるのは、ここで判定役に渡したものだけ（fail-closed の seed は判定が何を返しても解除しない）。
宣言 `visual_snapshots` のある run は、この phase が基準画像を撮り直す。

### 1.6 PR

```mermaid
flowchart TD
    IN["Diff triage 完了"] --> R2["pr-artifacts で commit message / PR body 確定<br/>（受入条件は全件「未検証」）<br/>haiku が verbatim 転写 + git commit / push / gh pr create"]
    R2 --> R4{"LITE ?<br/>micro かつ evalForced=false<br/>かつ danger clean<br/>かつ ci の AC なし<br/>かつ security review 対象外"}
    R4 -->|yes| LITE["lite route<br/>pr-reviewer 1-pass → ci-check"]
    R4 -->|no| FULL["workflow: pr-iterate<br/>full review が判定も返す"]
    LITE -->|"clean かつ CI green"| OUT["Final reconcile へ"]
    LITE -->|"blocking finding<br/>CI 非 green"| FULL
    FULL --> OUT
```

nested 起動する `pr-iterate` には issue の acceptance criteria と、判定の依頼（`judgement`: AC ごとの actor・観測型、
Diff triage が検出した危険クラスと test-weakening、未解消の concern、構成の変化の図）と、
nested context（cwd / head_ref / repo / epoch）と、security review を回す CLI の opt-in（`security_reviewer`）を渡す。
full review（round 1 と、critical を直した後の取り直し）は指摘に加えて判定（AC ごとの結果・seed の解除・concern の解消・
図の照合・人間が決める論点）を返し、pr-iterate の返り値の `judgement` で親に戻る。PR 作成時の本文は受入条件を全件「未検証」で
作り、Final reconcile が判定の結果で作り直す。lite route の 1-pass review は判定を返さない。
対象判定は渡さない（pr-iterate が自分で取る）。Diff triage は merge-base と作業ツリーの diff を `security-review-scope --working-tree`
で判定し、全ファイルが決定論の許可リスト（指示ファイルでない文書・テスト）に当たる run だけが対象外 — lite route に
入れるのもこの run だけ。

### 1.7 Final reconcile

```mermaid
flowchart TD
    IN["pr-iterate 終端"] --> J0["review の判定を ledger へ<br/>SEC / TESTSURF seed の解除・concern の解消・<br/>人間が決める論点（escalate）"]
    J0 --> F0{"fixes_applied が 1 以上 ?"}
    F0 -->|no| FSKIP["tree は Validate のまま<br/>Validate red なら落ちたファイルだけ 1 回再実行<br/>(flake 候補の開示のみ。HOLD は外さない)"]
    F0 -->|yes| F1["worktree を PR 最終 HEAD へ ff-sync"]
    F1 --> F2["test suite 再実行<br/>red なら落ちたファイルだけ 1 回再実行<br/>(flake 候補の開示のみ。HOLD は外さない)"]
    F2 --> F3["changed-files-final で<br/>宣言外を再判定"]
    FSKIP --> A0{"review の判定が<br/>fix の後のもので全 AC そろう ?"}
    F3 --> A0
    A0 -->|yes| A1["review の判定を最終 tree の判定に使う"]
    A0 -->|"no（fix が入った・lite route・判定が欠けた）<br/>かつ最終 tree のテストが green"| A2["final-ac-reconcile（evaluator）"]
    A0 -->|"no かつテストが red / 取れない"| A3["最終 tree の判定なし<br/>fix の前の判定があれば未達の内訳にだけ使う"]
    A1 --> RG["redgreen-final<br/>test で確かめた AC を最終 tree で red→green 実証"]
    A2 --> RG
    RG --> SY["PR 本文を判定の結果で作り直す（ac-checkbox-sync）"]
    A3 --> SY
    SY --> OUT["Merge tier へ"]
```

受入条件の判定の出どころは返り値の `ac_judged_by`（`review` / `final` / `stale` / `null`）に残る。review の判定を
最終 tree の判定に使うのは、判定の後に fix が入っておらず、ci 以外の全 AC に根拠つきの結果が 1 件ずつある run だけ
（`_lib/review-judgement.mjs` の `reviewJudgementAcSource`）。agent AC（`_lib/ac-actor.mjs` が `（人手）`・staging・本番・
外部サービス・issue へのコメント以外と分類した AC）の未達は merge tier の `ac_agent_unsatisfied`、human AC の未達は
`ac_human_pending`（人手 AC 待ち）で HOLD にする。観測型 AC と test で確かめたと返した AC は、最終 tree で red→green を
実証できたときだけ達成として扱う。

`changed-files-final` の結果は Merge tier へ持ち越され、同一 tree に対する再実行を skip する。

### 1.8 Merge tier

```mermaid
flowchart TD
    IN["Final reconcile 完了"] --> M0["merge-tier-facts<br/>(diff-hash / danger-grep / changed-files /<br/>gh pr view / gh pr checks を 1 spawn)"]
    M0 --> M1["danger 再 reconcile<br/>one-shot security clearance"]
    M1 --> M2["classifyMergeTier"]
    M2 --> M3["終端サマリを PR へ投稿"]
    M3 --> RET["dev-flow-run へ返す<br/>(返り値 + handoff の値)"]
    RET --> M4["journal telemetry 記録<br/>(dev-flow-run が run ごとに 1 回)"]
    M4 --> HU["merge は常に人間"]
    IN -.->|"dev-flow-finalize-run の throw /<br/>返り値の形が不正"| FH["HOLD + 終端サマリー未投稿の注記<br/>(handoff は HOLD の値で 1 回)"]
```

`merge-tier-facts` の diffhash が Diff triage 時点の tree OID と一致すれば、facts の risk / changed
を使わず Diff triage の結果を再利用する。tier の判定ロジックは [4. merge tier 判定](#4-merge-tier-判定) を参照。
Final reconcile と Merge tier は `dev-flow-finalize-run` の中で走るので、その throw や形の不正な返り値は
`dev-flow-run` が受けて HOLD にする（受け渡しの形は `_lib/stage-contract.mjs` が検証する）。

---

## 2. shape 判定

shape は Setup 末尾の analyze ゲートでは決めない。Implement 後の Diff triage で `classifyShape(req, realizedCount, lineStats)` が
realized diff のファイル数（ephemeral・宣言外を除外した数）・ファイルごとの追加/削除行数と issue 由来の決定論特徴量
（AC 数 / `issue_type` / 構造化 `breaking_change`）で **1 回で** 決め、その返り値が `EFFECTIVE_SHAPE`
になる。LLM の事前見積もりは入力にならない。入力が欠けていたり（realized count 取得不能）enum 外だったり
した場合は例外なく complex へ落ちる安全弁が効く。floor を通過した run だけ、行数が全ファイル分取れていれば
差分の中身で下げ方向に補正する（docs と対応本番ありのテストを数えない / 削除主体なら 1 段下げ / complex は
追加 100 行超のときだけ。テストだけの run は補正しない）。micro の LITE 経路に対する意味的リスクの安全網は
フル経路の強制条件（danger-grep / testsurf / green-fix / dropped task / 宣言外変更）が担う。

```mermaid
flowchart TD
    START["Diff triage: req + realized diff"] --> F1{"realized file count<br/>が有限の数値 ?"}
    F1 -->|"no（取得不能 NaN）"| CX["shape = complex"]
    F1 -->|yes| F2{"acceptance_criteria<br/>が配列 ?"}
    F2 -->|no| CX
    F2 -->|yes| F3{"issue_type が<br/>feat/fix/docs/refactor/chore/test/perf/ci ?"}
    F3 -->|no| CX
    F3 -->|yes| F4{"breaking_change が true ?"}
    F4 -->|yes| CX
    F4 -->|no| F5{"realized count と AC 数"}
    F5 -->|"count ≤ 2 かつ AC ≤ 4"| MI["shape = micro"]
    F5 -->|"count ≤ 5 かつ AC ≤ 6"| ST["shape = standard"]
    F5 -->|"それ以外"| CX2["shape = complex"]

    MI --> F6{"全ファイルの行数あり<br/>かつ test だけの run でない ?"}
    ST --> F6
    CX2 --> F6
    F6 -->|no| ES["EFFECTIVE_SHAPE 確定"]
    F6 -->|yes| CR["重み（docs・対応本番ありの test を除外）<br/>+ 追加行数（complex は > 100 行）<br/>+ 削除主体（追加 < 削除×0.3）で 1 段下げ<br/>（file 数判定より上げない）"]
    CR --> ES
    CX --> ES
```

### shape による経路の差

Implement は全 shape で同じ（Setup 末尾の analyze ゲート直後に issue から単一 task の plan を合成し
（`implement#synth-plan`）、`dev-implementer` を 1 spawn）。PR の前の工程にも shape による差は無く、merge tier は
どの shape でも `REVIEW` / `HOLD`。shape が変えるのは PR phase の経路だけ。

micro のうち `evalForced=false` かつ danger clean かつ ci の AC（`ci_verify` の check で判定する AC。
`CI_AC_INDEXES`）を持たず、敵対的 security review の対象外（merge-base 基準の diff が許可リストだけ）のものだけが
PR phase で **lite route** に入り、
pr-reviewer 1-pass と CI green だけで終端する。blocking finding か CI 非 green を検出した時点で
通常の pr-iterate へ自動昇格する。

---

## 3. pr-iterate ループ

`pr-iterate`（workflow 名 `pr-iterate-run`）は dev-flow から入れ子で呼ばれるほか、`/pr-iterate` の wrapper skill
（`pr-iterate-prerun` が PR head の worktree を決める → `enter_required` なら EnterWorktree → 同じ引数で再実行して
head branch へ付け替え → 別の Bash 呼び出しの `ensure-worktree-deps` で deps を入れる）から単体でも起動できる。どちらも `args.nested` を
渡すので pr-meta / isolation-cleanup は起動しない（終端サマリーの投稿は単体起動だけ）。approve が出ても
CI gate を通らなければ LGTM にならず、**CI pending を成功扱いすることは決してない**。
同じ topic が `REVIEW_STUCK` 回繰り返された時点で stuck と判定して人間へ渡す。

CI gate を通った round でも、LGTM を確定する前に **敵対的 security review** の gate がある。今の PR head の
`<base>...<head>` の diff を `security-scope#i` が決定論の許可リストで判定し、round 1 の前の判定（`security-scope#0`）か
run 中の判定のどれか 1 回でも対象なら run の終わりまで対象のまま。判定は reviewer に関わらず hook で縛った `security-codex-relay` が
GitHub の PR の base / head の sha で取り、引数では受け取らない。対象なら `security-reviewer` を
毎回新しく spawn して PR 全 diff（worktree の外に保存した file）を読ませ、critical / major が 0 件かつ `reviewed_sha` が
今の head と一致したときだけ LGTM にする。critical / major は fix に回し（同じ指摘の反復は stuck）、worktree の外を
指す指摘・diff を取れない・review が結果を返さない・head 不一致は `security_unresolved` で終端する。終端サマリーには
指摘の件数だけを載せる。

dev-flow からの nested 起動で `args.judgement` を受けた run は、full review（round 1 と、critical を直した後の取り直し）が
指摘に加えて判定を返す（単体起動は判定を求めない。fix delta の round は取り直さない）。agent AC を未達と判定したのに
critical / major の指摘が無い review には、未達を major の指摘として足して fix に回す。human AC の未達と、実行環境に
届かない未達（`unreachable_env`）は fix に回さない。正確性ではなく人間が決める論点（`escalations`）も fix に回さず、
dev-flow が HOLD にする。

```mermaid
flowchart TD
    IN["pr-iterate PR 番号<br/>MAX / REVIEW_STUCK<br/>nested 起動時（dev-flow / /pr-iterate wrapper）は<br/>pr-meta / isolation-cleanup を skip<br/>（isolation probe 本体は不変で実行）"] --> LOOP["iteration i"]
    LOOP --> REV["pr-reviewer が実 diff を宣言意図に照合<br/>issue の acceptance criteria も判定に含める"]
    REV --> BL{"blocking findings<br/>（critical / major）あり ?<br/>decision は表示・記録専用で経路に効かない"}
    REV -.->|"schema-retry 後も<br/>結果を返さない"| RCE["status: review_contract_error"]

    CI --> CS{"status"}
    CS -->|"passed / no_checks"| SEC{"security review<br/>対象 ?"}
    SEC -->|"対象外"| LGTM["status: lgtm"]
    SEC -->|"対象: critical / major 0 件<br/>かつ reviewed_sha が今の head"| LGTM
    SEC -->|"対象: critical / major あり"| STK3{"同一 topic が反復 ?"}
    STK3 -->|yes| STUCK
    STK3 -->|no| FIX
    SEC -->|"worktree の外を指す /<br/>diff・結果・head が揃わない"| SECU["status: security_unresolved"]
    CS -->|error| ERR["status: ci_error<br/>CI 状態を確定できない<br/>（proxy が結果を返さない / gh 取得失敗 /<br/>中継が stdout を返せない）"]
    CS -->|pending| PEND["status: ci_pending<br/>ceiling 到達・never auto-approve"]
    CS -->|failed| CIF["CI failure を findings 化"]

    CIF --> STK1{"同一 topic が反復 ?"}
    STK1 -->|yes| STUCK["status: stuck"]
    STK1 -->|no| FIX

    BL -->|no| CI["ci-check 1 spawn = 1 判定<br/>stdout-relay が check-ci.sh を実行<br/>pending なら script 側 check-ci --wait ループ（上限 CI_WAIT_CEILING_SECONDS）"]
    BL -->|yes| STK2{"同一 topic が反復 ?"}
    STK2 -->|yes| STUCK
    STK2 -->|no| FIX["fix agent が修正適用"]

    FIX --> AP{"applied が true ?"}
    AP -->|no| FF["status: fix_failed"]
    AP -->|yes| CM{"ensureFixCommitted<br/>commit + push 成功 ?"}
    CM -->|no| FF
    CM -->|yes| NEXT{"i が MAX 未満 ?"}
    NEXT -->|yes| LOOP
    NEXT -->|no| MAXR["status: max_reached"]
```

### 終端 status

| status | 意味 | dev-flow 側の扱い |
| --- | --- | --- |
| `lgtm` | review clean かつ CI passed / no_checks（security review の対象なら今の head で clear） | Final reconcile へ。`fixes_applied` が 1 以上なら最終 tree を再検証 |
| `stuck` | 同一 topic が反復（review / CI failure） | merge tier `HOLD` |
| `fix_failed` | fix 未適用、または commit / push の保証に失敗 | merge tier `HOLD` |
| `max_reached` | `MAX` iteration で収束せず | merge tier `HOLD` |
| `ci_error` | CI 状態を確定できない（ci-check の proxy が結果を返さない / check-ci の gh 取得失敗 / 中継が stdout を返せず `{"stdout": ""}` を返した・返した stdout が check-ci の形でない）。`gh pr checks` で実状態を確認する | merge tier `HOLD` |
| `ci_pending` | checks 未完了。自動承認しない | merge tier `HOLD` |
| `review_contract_error` | pr-reviewer が schema-retry 後も結果を返さない（StructuredOutput 契約違反） | merge tier `HOLD` |
| `security_unresolved` | 敵対的 security review を今の head で clear にできない（worktree の外を指す critical / major・diff を取れない・review が結果を返さない・review した head が今の head と違う） | merge tier `HOLD`（`security_review_unresolved`） |

---

## 4. merge tier 判定

`classifyMergeTier` は純関数で、tier は HOLD / REVIEW の 2 値。HOLD 理由の配列が空でなければ無条件に HOLD、
空なら REVIEW を返す。どちらでも **merge 操作そのものは人間が行う**。

```mermaid
flowchart TD
    IN["classifyMergeTier の入力<br/>ledger / danger / AC / iterate status / mergeable ほか"] --> H{"HOLD 理由が<br/>1 つでも成立 ?<br/>（下表）"}

    H -->|"1 つでも成立"| HOLD["HOLD<br/>人間 review 必須"]
    H -->|"すべて不成立"| REVIEW["REVIEW<br/>標準 — 人間が LGTM"]

    HOLD --> D["開示行を reasons に追記<br/>tier 判定値は不変"]
    REVIEW --> D
    D --> M["merge 操作は常に人間<br/>全 tier 共通の不変条件"]
```

### HOLD 理由（1 つでも成立すれば HOLD）

`_lib/merge-tier.mjs` の `HOLD_REASON_CODES` と 1 対 1 に対応する（`_lib/devflow-docs-counts.test.mjs` が照合する）。

| code | 条件 | 備考 |
| --- | --- | --- |
| `ledger_unconverged` | ledger 未収束（未 checked の blocking item が残る） | |
| `danger_unresolved` | danger-grep hit 未解消 | |
| `breaking_structured` | `breaking_change=true`（構造化判定） | keyword 単独 hit は不採用 |
| `escalate` | ESCALATE-TO-HUMAN 項目あり | |
| `ac_agent_unsatisfied` | agent AC が review ⇄ fix を抜けても未達（取りこぼし）。local-verify・AC コマンドが差し戻し上限後も失敗した run を含む | |
| `ac_human_pending` | 人手 AC 待ち（worktree 外作業・実行環境に届かない検証を要する AC が未達） | |
| `ac_ci_pending` | ci の AC が pr-iterate の LGTM 後の待ちで success にならない（CI 判定待ち） | |
| `merge_facts_dropped` | merge-tier-facts の応答から danger-grep の結果（`risk.value`）が落ちた | danger-grep 自体は実行済みの可能性あり。security 未検証として扱う |
| `danger_fail_closed` | danger-grep 実行不能 | fail-closed |
| `final_reconcile_unavailable` | Final reconcile 再検証不能（同期失敗・test の null・`tests:'error'`） | PR の CI の success では解除しない |
| `final_test_red` | final test red | 落ちたファイルだけの 1 回の再実行で green でも HOLD のまま（flake 候補として `final_test_flaky` に記録・開示するだけ） |
| `validate_test_red` | Validate test red のまま PR へ進行し、pr-iterate の fix が 0 件で Final reconcile が skip された | PR tree のテスト状態は Validate の結果のまま。gate_policy に依らず人間確認。落ちたファイルだけの 1 回の再実行で green なら flake 候補として開示する |
| `validate_tests_not_run` | Validate が `tests:'error'`（テストが 1 件も実行されていない）で Final reconcile が skip された | PR の CI の success では解除しない。Setup(deps) が `ok:false` なら note を理由に載せる |
| `no_tests_run` | Validate か Final reconcile の test#final が `tests:'no_tests'`（実行対象のテストが 0 本） | gate_policy に依らず人間確認。green に読み替えず、opt-out も持たない |
| `test_runner_changed` | Validate か Final reconcile の test#final の `run-tests` が `changed_runners`（中身が base と違う・base に無い `tests/run-*.sh`）を返した | gate_policy に依らず人間確認。reason にパスを載せる。opt-out を持たない |
| `final_ac_unavailable` | Final AC reconcile 判定不能 | |
| `iterate_non_lgtm` | pr-iterate が `lgtm` 以外で終端 | |
| `testsurf_uncleared` | test-weakening 未クリア | |
| `mergeable_conflicting` | base branch と conflict（`CONFLICTING` / `DIRTY`） | `UNKNOWN` は fail-open |
| `pr_closes_missing` | PR body に `Closes #<issue>` 行が無く、本文の再投入も失敗 | 決定論再チェックで解消しうる |
| `ci_checks_failed` | PR head の CI checks が red（bucket が fail / cancel / 未知値） | pending・取得不能は HOLD にせず開示行だけ |
| `security_review_unresolved` | 敵対的 security review の対象の run で、pr-iterate が今の PR head で clear にしていない（LGTM 以外で終端した run を含む） | 指摘の本文は公開しない。件数だけを出す |

### gate_policy に依らず常に blocking

軸A invariant により、以下は `gate_policy` の設定に関係なく blocking のまま。

| 理由 | なぜ緩めないか |
| --- | --- |
| AC 未達 | `acceptance_criteria` が `satisfied:false` |
| Final AC reconcile 判定不能 | agent null / schema 不一致 / evidence 不足 |
| pr-iterate 非 LGTM 終端 | review ⇄ fix loop が LGTM 未到達 |
| base branch conflict | `mergeStateStatus=DIRTY` / `mergeable=CONFLICTING` |
| danger-grep 実行不能 | security 未検証のまま出荷しない fail-closed |
| 敵対的 security review 未 clear | 信頼境界をまたぎうる変更を critical / major が残ったまま出荷しない。対象判定できない入力は対象 |

`mergeable` が `UNKNOWN` の場合や proxy 失敗は fail-open で、definitive な `CONFLICTING` / `DIRTY` の
ときだけ HOLD する。breaking の keyword scan 単独ヒットは HOLD 理由に採用せず、構造化判定
`breaking_change=true` と組み合わさったときだけ blocking になる（単独ヒットは可視化のみ）。

---

## 5. 定数と担当 agent

### ループ上限

<!-- atlas:loop-constants:begin -->

| 定数 | 値 | 効く場所 |
| --- | --- | --- |
| `GREEN_MAX` | 3 | Validate の test green 差し戻し |
| `BLOCK_MAX` | 2 | BLOCKED 由来の再計画 |
| `AGENT_AC_REIMPL_MAX` | 2 | Validate の local-verify・AC コマンドの失敗を理由にした差し戻し（両者で共有） |
| `REVIEW_STUCK` | 2 | pr-iterate の同一 topic 反復での stuck 判定 |
| `CI_WAIT_CEILING_SECONDS` | 300 | pr-iterate の CI pending 待ち（script 側 check-ci --wait ループ）の nominal 総待機上限（秒）の既定値。prerun が base branch の CI 所要時間から決めた `args.ci_wait_ceiling_seconds`（300〜900）があればそちらを使う |

<!-- atlas:loop-constants:end -->

この表の値は `plugins/dev-flow/_lib/atlas-constants.test.mjs` が実装ソースと照合する。
ソース側の定数を変えたらこの表も更新しないと CI が落ちる。

pr-iterate の `MAX`（review ⇄ fix 反復、既定 10）は `args.max_iterations` で上書きできるため
上表には含めない。

### subagent の役割分担

| agent | 役割 | model / effort |
| --- | --- | --- |
| `dev-implementer` | plan+impl 統合実装（全 shape の唯一の実装 agent。Implement・BLOCKED 再実装・green-fix・Validate と PR phase の差し戻しを担う） | opus / high |
| `evaluator` | 最終 tree の判定（`final-ac-reconcile`: review の判定を使えない run の受入条件 / `security-clearance-final`: Merge tier の danger 再 reconcile） | opus / medium |
| `pr-reviewer` | PR レビューと、dev-flow から頼まれた判定（受入条件・seed の解除・concern・図の照合・人間が決める論点） | opus / high |
| `security-reviewer` | 敵対的 security review（LGTM の前。PR 全 diff を worktree の外で読み取り専用に読む） | opus / high |
| `pr-fixer` | pr-iterate の fix（`fix#i` / `fix#i-retry`。maxTurns 100） | opus / medium |
| `issue-intent-judge` | Setup 末尾の analyze ゲートの判定役（`issue-intent-judge#N`。comment が本文の要件を変えるか・互換性を壊す変更かを、prerun が書いた state file だけを読んで選択肢で答える。prerun が依頼した issue だけ 1 回） | sonnet / medium |
| `dev-runner` | Setup 末尾の analyze ゲート後の `analyze-clarify#N`（missing_context 生成。ゲートが引いたときだけ）と `ac-observational#N`（全 AC の観測型の分類。ゲート通過後に毎 run 1 回） | sonnet / high |
| `dev-runner-haiku` | 書き込み・Skill 呼び出しを伴う exec-proxy | haiku / low |
| `dev-runner-haiku-ro` | read-only exec-proxy | haiku / low |
| `stdout-relay` | CI 判定の中継（`ci-check#i` / `ci-wait-check#i.k` / `ci-verify#i.k` / `ci-check-lite`）。hook が Bash を prompt の最終行の check-ci 1 単文に、返り値を `stdout` の 1 フィールド（その実 stdout の 1 行目と同じ文字列か空文字）に縛る | haiku / low |
| `dev-runner-haiku-wo` | isolation probe 専任（Write のみ） | haiku / low |

model は subagent の frontmatter で決める。品質ゲート agent の call site は `opts.model` を渡さない
（evaluator / pr-reviewer の model を変えるなら `agents/*.md` の frontmatter を変える）。

effort も subagent の frontmatter で決める。`agent()` の `opts.effort` は frontmatter より優先して
実効値に反映される（transcript で確認済み。`dev-flow-canary` の `agent_opts_effort_accepted` probe は
受理可否だけを測る）が、dev-flow.js / pr-iterate.js の call site は opts で effort を渡さない。

---

## 補足

dev-flow は Workflow に依存するため **Claude 専用**で、cross-vendor portability を放棄する
唯一の例外扱いである。

本ドキュメントは実装ソースから起こした図であり、仕様書ではない。
dev-flow 本体（`plugins/dev-flow/.claude/workflows/` / `plugins/dev-flow/.claude/agents/` /
`plugins/dev-flow/_lib/` / `tools/`）を変更したら、
この図も同じ PR で更新すること。変更の経緯は git log を参照。
