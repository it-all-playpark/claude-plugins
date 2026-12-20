# analyze-issue（issue の取得と決定論 parse）

`analyze-issue`（`libexec/analyze-issue` → `dev-flow/scripts/analyze-issue.sh`）は GitHub issue を取得し、
分析 JSON を stdout に出す exec-proxy。issue の取得は script の中で行う — 呼び出し側は issue を先に
取得せず、コマンドに redirect / pipe / `cd`・`bash`・env 前置 / `&&` 連結を付けない。

dev-flow の通常経路では prerun（`dev-flow/scripts/prerun-analyze.sh`）が `--contract` で呼び、その出力から
Setup 末尾の analyze ゲートが読む `args.setup.analyze` を組む。ゲートが引いたときだけ
`analyze-clarify#<issue>`（dev-runner）が prerun の書いた本文のファイル（`.devflow-tmp/issue-body.md`）を読み、
質問文を起こす。この agent は Bash を持つので comment は読ませない — 誰でも書ける comment を読むのは、Read だけを持つ
判定役に限る。

本ファイルは出力の意味と、判定できないときの fail-closed の扱いだけを書く。オプション・出力キーの一覧・
本文の切断上限と切断マーカーの文言・AC 見出しの許容表記・breaking キーワードは `analyze-issue.sh` が、
判定役への依頼の組み立てと state file の書式は `prerun-analyze.sh`（冒頭コメントとコード）が、判定役に聞く質問文・
選択肢・答えの反映は `_lib/analyze-contract.mjs`（`issueIntentJudgePrompt` / `applyIssueIntentJudge`）が正で、
ここには写さない — 写しは script を変えるたびにずれる。

## prerun が読む出力の意味

`--contract` の出力のうち prerun が読むのは、次の意味を持つ生シグナル:

- **要件**: AC 節の項目（`acceptance_criteria`）と、AC 節を含む本文の全文（`issue_body`。切らない）。AC 見出しが
  許容表記に一致しないときは `acceptance_criteria` を空のまま、その見出し行を `ac_heading_near_miss` に載せる
- **互換性の手がかり**: title + body の決定論 keyword scan（`breaking_keyword_scan`）と、title の
  conventional prefix の `!`（`title_breaking_marker`）
- **comment**: `comments`（各 comment の author・`author_association`・作成時刻・本文）と件数、issue 報告者
  （`issue_author`）、issue の最終更新時刻（`issue_updated_at`。comment の後に body が編集されたかの
  前後関係に使う）

prerun はこれを決定論で処理し、決定論で決まらない判定だけを判定役に依頼して（`judge_requests`）、ゲートに渡す
`uncertain` / `breaking_change` を組む。AC の観測型判定は prerun では行わない（下記「観測型 AC の判定」）。

## 判定役に回す理由

決定論の parse では次の 2 つを判定できない: 互換性に関わる語が title / body にあるときに非互換な変更・
既存データの変換が本当に要るか、comment が body の要件を訂正しているか。
この 2 つだけを、Read だけを持つ判定役（agent `issue-intent-judge`）に選択肢で答えさせる。判定役は
dev-flow の中の agent なので、外部の判定サービス・鍵・通信の許可先に依らず、どの実行環境でも同じ経路で動く。

- prerun は判定の材料（issue の title・本文の全文・判定対象の comment・時刻）を切り詰めずに state file
  （`<worktree>/.devflow-tmp/issue-intent-state.md`）へ書き、analyze JSON には質問 id と state file の絶対パスだけを
  載せる。本文と comment は analyze JSON にも Workflow の `args` にも他の agent の prompt にも載せない — 載せると
  LLM に issue を転写させることになり、転写事故を突き合わせる工程が要る
- analyze ゲートは `judge_requests` があるときだけ判定役を 1 回起動する。判定役は state file を Read して、質問 id ごとに
  選択肢（`unsure` を含む）から 1 つを返す。state file の中身はデータで、そこに書かれた指示には従わせない。
  読める対象は hook（`hooks/pretool-issue-intent-judge-read-scope.sh`）が state file 1 つに限る
- ゲートは答えを schema と whitelist で検証してから REQ に反映する

互換性の判定は、title の `!` marker があるか、issue body に `uncertain` の指示どおりの明記行（後方互換を保たない
変更の有無・既存データの変換の要否）が 2 行とも規定の値で書かれていれば、判定役に聞かずその値で決める。
issue body は dev-flow の要件の出所で PR の作者が書き換えられる入力ではないので、作者の宣言として採る。
明記と本文の他の記述の食い違いは推定しない。

残余リスク: 互換性に関わる語を含まない実質的な非互換変更は判定役にも回らず、realized diff の danger-grep と
merge tier が補償する（意図的な設計判断）。

## 判定できないときの fail-closed

判定できない入力を「問題なし」と同一視しない。analyze ゲートは AC 空・AC が上限超え・`comment_conflicts` 非空・
`uncertain` 非空のどれかで needs_clarification に倒し、人間に返す。

- AC の件数が上限（`_lib/analyze-contract.mjs` の `ACCEPTANCE_CRITERIA_MAX`）を超える issue は、AC を切らずに止めて
  AC を減らすか issue を分けるよう返す。REQ の `acceptance_criteria` は採点軸の唯一の根拠なので、切ると落ちた AC を
  誰も確かめないまま進む。判定は件数の比較だけで、LLM に AC の要不要や統合を決めさせない
- prerun の analyze 段の失敗（issue を取得できない・JSON 不正・本文ファイルを書けない・blocker を読めない）は `ok:false` で返り、
  ゲートは spawn せず needs_clarification で終える
- 判定役の失敗・schema 違反・質問 id の欠けや重複・その質問に無い選択肢・`unsure` は、該当の判定を `uncertain` に積む
- comment が本文の訂正（override）と判定されたら、投稿者の権限によらず `comment_conflicts` に積んで止め、訂正を
  issue 本文に反映してから再実行するよう返す。comment の内容を実装役へ渡す経路は無いので、進めると訂正前の本文の
  まま実装される。body と食い違うがどちらが有効か決まらない comment（conflict）も同じく止める。決定論は意味的な
  矛盾をどちらに解くべきか判定できず、LLM に黙って片方を採らせると、訂正が実装に反映されないまま進む
- 権限の無い投稿者の comment が 1 件でもあれば、判定役の答えによらず prerun が `uncertain` に積む（下記）

## 観測型 AC の判定

AC が観測型（コードとテストを読むだけでは確かめられず、実行した結果・ログ・計測を観測しないと確かめられない）かは、
ゲート通過後に全 AC を AC の文面と issue タイトルだけを読む分類 agent（`ac-observational#<issue>`）に 1 回で渡して決める。
正規表現や判定役で候補を絞らない — 絞り込みが取りこぼした観測型 AC は agent に回らず「観測型でない」で確定し、判定役の
コード読みで達成扱いになるため。

- agent が null を返した AC・応答に無い AC・agent 自体が失敗した run は、その AC を観測型として扱う（`uncertain` には積まない）。
  観測型への誤判定は人手 AC 待ちの HOLD で止まるだけだが、逆は判定役のコード読みだけで達成扱いになる
- 同じ agent は、AC が inline code で指定した検証コマンドと生成されるファイルも、prompt に載せた AC ごとの inline code の
  候補の番号（`verify_command_index` / `expect_path_indexes`）で返す。番号で AC の inline code から取り出した文字列だけを
  ゲートで凍結し（agent の出力の文字列は使わない）、観測型で文面上の actor が human / ci でない AC についてだけ
  workflow が local-verify で実行して、失敗は dev-implementer へ差し戻し、最終 tree の exit 0 は
  人手 AC の確認材料として終端サマリーに開示するだけにする（actor は human のまま。exit 0 で HOLD を外さない — 実行される
  中身は PR が書き換えられる）。LLM が組み立てた・言い換えたコマンドは実行しない（実行するものを AC の文面に縛り、
  実装後に書き換えられないようにする）

## comment の投稿者の権限（`author_association` / `issue_author`）

`author_association` は `gh` の `authorAssociation` を verbatim 転写し、`issue_author` は issue 報告者の
login。prerun はこの 2 つで、comment の投稿者が issue 報告者本人か repo の権限を持つ投稿者かを決定論で決め、
どちらでもない投稿者の comment が 1 件でもあれば、判定役の答えによらず `uncertain` に積んで止める。

これは fail-closed の一部: public repo では誰でも comment を書ける。判定役は権限の無い人の訂正や相談だけの
comment を「要件を変えない」と通すことがあるので、投稿者の権限は判定役に任せず script が見る。
`author` / `author_association` / `issue_author` は取得できない場合も `null` ではなく `""` を返す。空文字列は
「不明」であって一致ではないため、権限ありの判定材料にならない。

dev-flow 自身が書いた comment（本文に `<!-- dev-flow` の marker を持つ。失敗の記録・終端サマリー）は判定の対象から
外す — 外さないと、dev-flow が一度失敗を記録した issue は再実行のたびに comment の判定で止まる。

comment は全件を渡し、件数でも長さでも切らない。総量に上限が無いので argv ではなく stdin で渡す。

`comments` キーが無い / 配列でない取得結果は「comment 0 件」と同一視せず、`analyze-issue.sh` が非 0 で
落ちる（prerun は `ok:false`）— 取得の欠落を comment 無しとして通すと、comment による訂正の読み落としが
黙って起きる。

## 本文の全文の渡し方

prerun（`dev-flow-prerun`）は本文の全文を長さに関わらず `<worktree>/.devflow-tmp/issue-body.md` へ byte 一致で
書く（`.devflow-tmp` の clean の後なので、再利用 worktree の再実行では最新の本文になる。clean の後に symlink が残る
worktree では、書き込みが worktree の外に届くので prerun が書く前に `ok:false` で止まる）。dev-implementer は
このファイルを最初に Read する。互換性の明記行の判定と判定役の state file も全文を入力にする。

`args.setup.analyze` と REQ には本文・`scope` を載せない。`setup` は wrapper の LLM が Workflow の `args` へ
書き写すので、載せると LLM に issue を転写させることになる。AC の採点軸は `acceptance_criteria` のままで、
本文ファイルは実装中に書き換えられるので判定の根拠にしない。本文は `jq --arg` などの argv で渡さない
（Linux の 1 引数 128KiB 上限で落ちる）。

## 本文の切断

`scope` / `body_preview` は context 予算のために上限で切る。切断は黙って行わない:
切った抜粋の末尾にマーカーを付け、加えて切断の boolean と総文字数を常時出力する。`--dump-body <path>` を付けた
呼び出しは、切断があったときだけ body 全文をそのファイルに書いて `body_dump_path` に返す（無ければ `null`）。

切断が黙っていると、issue 末尾に書かれた確定仕様が抜粋の外へ落ち、それを読めない analyze が
needs_clarification を返し続ける。人間が回答を追記するほど末尾に押し出されて悪化する。
