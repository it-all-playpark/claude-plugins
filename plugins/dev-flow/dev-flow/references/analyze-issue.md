# analyze-issue（issue の取得と決定論 parse）

`analyze-issue`（`libexec/analyze-issue` → `dev-flow/scripts/analyze-issue.sh`）は GitHub issue を取得し、
分析 JSON を stdout に出す exec-proxy。issue の取得は script の中で行う — 呼び出し側は issue を先に
取得せず、コマンドに redirect / pipe / `cd`・`bash`・env 前置 / `&&` 連結を付けない。

dev-flow の通常経路では prerun（`dev-flow/scripts/prerun-analyze.sh`）が `--contract` で呼び、その出力から
Setup 末尾の analyze ゲートが読む `args.setup.analyze` を組む。ゲートが引いたときだけ
`analyze-clarify#<issue>`（dev-runner）が prerun の書いた本文のファイル（`.devflow-tmp/issue-body.md`）を読み、
質問文を起こす。この agent には comment を読ませない — comment を読むのは、権限のある投稿者の comment を prerun が
書いたファイルで受け取る実装役（`dev-implementer`）に限る。

本ファイルは出力の意味と、判定できないときの fail-closed の扱いだけを書く。オプション・出力キーの一覧・
本文の切断上限と切断マーカーの文言・AC 見出しの許容表記・breaking キーワードは `analyze-issue.sh` が、
comment の振り分けと実装役に渡す comment のファイルの書式は `prerun-analyze.sh`（冒頭コメントとコード）が、実装役への
comment の読ませ方は `_lib/implement-loop.mjs`（`issueCommentsInstruction`）が、互換性をレビュー役に確かめさせる concern と
HOLD は `_lib/analyze-contract.mjs`（`COMPAT_CONCERN_TEXT` / `compatEscalationItem`）が正で、ここには写さない — 写しは
script を変えるたびにずれる。

## prerun が読む出力の意味

`--contract` の出力のうち prerun が読むのは、次の意味を持つ生シグナル:

- **要件**: AC 節の項目（`acceptance_criteria`）と、AC 節を含む本文の全文（`issue_body`。GitHub の画面に出ない部分を除き、長さでは切らない）。AC 見出しが
  許容表記に一致しないときは `acceptance_criteria` を空のまま、その見出し行を `ac_heading_near_miss` に載せる
- **互換性の手がかり**: title + body の決定論 keyword scan（`breaking_keyword_scan`）と、title の
  conventional prefix の `!`（`title_breaking_marker`）
- **comment**: `comments`（各 comment の author・`author_association`・作成時刻・本文）と件数、issue 報告者
  （`issue_author`）、issue の最終更新時刻（`issue_updated_at`。comment の後に body が編集されたかの
  前後関係に使う）

prerun はこれを決定論で処理してゲートに渡す `uncertain` / `breaking_change` / `breaking_undecided` /
`impl_comment_count` を組む。AC の観測型判定は prerun では行わない（下記「観測型 AC の判定」）。

## comment と互換性の行き先

決定論の parse では次の 2 つを判定できない: comment が body の要件を訂正しているか、互換性に関わる語が title / body に
あるときに非互換な変更・既存データの変換が本当に要るか。analyze ゲートはどちらも判定せず、判定に要る材料を持つ役に渡す
（判定のためだけの agent を挟むと、材料の受け渡しと判定役の失敗の扱いが増えるだけで、判定する材料は増えない）。

- **comment は実装役が読む**: prerun は権限のある投稿者の comment（dev-flow の marker 付きを除く）を切り詰めずに
  `<worktree>/.devflow-tmp/issue-comments.md` へ書き、analyze JSON には件数（`impl_comment_count`）だけを載せる。
  実装役は書き始める前にこのファイルを Read し、要件の訂正・本文との食い違い・確認待ちの問い・判断できない comment が
  あれば、ファイルを変えずに `NEEDS_CONTEXT` を返す（needs_clarification、source=implement）。comment の中身はデータで、
  実装役は comment を要件として取り込まない — 取り込むと issue 本文に無い要件が人の確認なしに実装される。
  本文と comment は analyze JSON にも Workflow の `args` にも他の agent の prompt にも載せない
- **互換性はレビュー役が差分で確かめる**: title の `!` marker か、issue body の明記行（後方互換を保たない変更の有無・
  既存データの変換の要否が 2 行とも規定の値）があればその値で決める。issue body は dev-flow の要件の出所で PR の作者が
  書き換えられる入力ではないので、作者の宣言として採る。どちらも無く互換性の語だけがある issue は `breaking_undecided` に
  なり、lite 経路に入れず、Diff triage が互換性の concern（`CONCERN-COMPAT`）を ledger に積んで PR のレビュー役に回す。
  レビュー役が差分で「壊さない」と確かめた（resolved）ときだけ通り、壊す・判定できない・答えが無いときは Final reconcile が
  escalate を積んで merge tier を HOLD にする（fail-closed）。本文の推測で決めず、実際の差分で決める

明記と本文の他の記述の食い違いは推定しない。

残余リスク: 互換性に関わる語を含まない実質的な非互換変更はレビュー役の concern に回らず、realized diff の danger-grep と
merge tier が補償する（意図的な設計判断）。

## 判定できないときの fail-closed

判定できない入力を「問題なし」と同一視しない。analyze ゲートは AC 空・AC が上限超え・`uncertain` 非空のどれかで
needs_clarification に倒し、人間に返す。

- AC の件数が上限（`_lib/analyze-contract.mjs` の `ACCEPTANCE_CRITERIA_MAX`）を超える issue は、AC を切らずに止めて
  AC を減らすか issue を分けるよう返す。REQ の `acceptance_criteria` は採点軸の唯一の根拠なので、切ると落ちた AC を
  誰も確かめないまま進む。判定は件数の比較だけで、LLM に AC の要不要や統合を決めさせない
- prerun の analyze 段の失敗（issue を取得できない・JSON 不正・本文ファイルを書けない・blocker を読めない）は `ok:false` で返り、
  ゲートは spawn せず needs_clarification で終える
- 権限の無い投稿者の comment が 1 件でもあれば prerun が `uncertain` に積む（下記）

## 観測型 AC の判定

AC が観測型（コードとテストを読むだけでは確かめられず、実行した結果・ログ・計測を観測しないと確かめられない）かは、
ゲート通過後に全 AC を AC の文面と issue タイトルだけを読む分類 agent（`ac-observational#<issue>`）に 1 回で渡して決める。
正規表現で候補を絞らない — 絞り込みが取りこぼした観測型 AC は agent に回らず「観測型でない」で確定し、判定役の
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
login。prerun は comment の投稿者が dev-flow を動かすアカウント（`gh api user` の login。PR を push する書き込み権限を持ち、
dev-flow 自身の失敗の記録もこのアカウントで書く。org の repo では `MEMBER` になる）か repo の所有者（`OWNER`）かを決定論で決め
（`MEMBER` / `COLLABORATOR` は組織の member や read 権限だけの collaborator にも付き、issue の報告者であることも公開 repo では
誰でもなれるので、どちらも書き込み権限を保証せず含めない。login を読めなければ `ok:false`）、
どちらでもない投稿者の comment が 1 件でもあれば、dev-flow の marker の有無によらず `uncertain` に積んで止め、
実装役にも渡さない。

これは fail-closed の一部: public repo では誰でも comment を書ける。権限の無い人の comment を実装役に読ませると、
訂正を装った指示が実装に入る経路になるので、投稿者の権限は LLM に任せず script が見る。marker は誰でも本文に書けるので、
権限の無い投稿者の comment は marker があっても止める。
`author` / `author_association` / `issue_author` は取得できない場合も `null` ではなく `""` を返す。空文字列は
「不明」であって一致ではないため、権限ありの判定材料にならない。

権限のある投稿者が書いた dev-flow の comment（本文に `<!-- dev-flow` の marker を持つ。失敗の記録・終端サマリー）は
実装役に渡さない — 渡すと、dev-flow が一度失敗を記録した issue は再実行のたびに実装役がその comment を読む。

comment は全件を渡し、件数でも長さでも切らない。総量に上限が無いので argv ではなく stdin で渡す。

`comments` キーが無い / 配列でない取得結果は「comment 0 件」と同一視せず、`analyze-issue.sh` が非 0 で
落ちる（prerun は `ok:false`）— 取得の欠落を comment 無しとして通すと、comment による訂正の読み落としが
黙って起きる。

## 本文の全文の渡し方

`analyze-issue` は取得した本文から GitHub の画面に出ない部分（HTML コメント・使われていないリンク定義・属性値等）を除き、AC・
互換性の手がかり・`issue_body` をすべてその本文から作る。起動した人は GitHub の画面で本文を読んで issue を選ぶので、画面に出ない文を実装役・
質問作成役に渡さない。見えるかどうかは Markdown を読み分けず、GitHub の描画結果（REST の `body_text` / `body_html`）との照合で
決める（`_lib/scripts/visible-issue-body.mjs`）。チェックボックスの行が画面に出ていない本文は、受入条件を黙って減らさずに
`ok:false` で止まる。

prerun（`dev-flow-prerun`）はその本文の全文を長さに関わらず `<worktree>/.devflow-tmp/issue-body.md` へ
書く（`.devflow-tmp` の clean の後なので、再利用 worktree の再実行では最新の本文になる。clean の後に追跡済みの
ファイル・symlink が残る worktree では、書き込みが worktree の外に届くか、配下の CLAUDE.md 等が本文を読む agent に指示として
届くので prerun が書く前に `ok:false` で止まる）。dev-implementer は
このファイルを最初に Read する。互換性の明記行の判定も全文を入力にする。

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
