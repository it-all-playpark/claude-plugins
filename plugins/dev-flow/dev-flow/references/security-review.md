# 敵対的 security review

信頼境界をまたぎうる PR を既定で通す gate。pr-iterate が LGTM を確定する前に回し、Merge tier が結果を読む
（各 phase の中での位置は `pipeline.md` の「Diff triage」「pr-iterate」「Merge tier」節）。正当化クラスは
`.claude/rules/dev-flow.md`「正当化クラス（W7）」（機構の列挙は `justification-classes.md`）、reviewer の cwd の扱いは `capability-bound.md`。
本文のパスは `plugins/dev-flow/` を root とする plugin 相対パス。

## 守る要件と境界

この gate と、それを支える hook・script はこの 3 つだけを守る。足す検査はどれかに対応させる。

- R1 PR の内容（diff・PR 本文・コメント・ファイル名）で判定を誘導させない — reviewer は diff をデータとして読み、PR が書いた
  指示ファイルを読み込まない（read-scope hook・Claude 経路は `reviewer_context_changed` で止める）。clear を決める中継に自由文を
  読ませない。pr-iterate の対象判定（`target` / `reasons` / `reviewer_context_changed`）は reviewer（claude / codex）・呼び出し元に関わらず
  `security-codex-relay` が取り、引数で受け取らない（wrapper の LLM が転記する値は PR の文で書き換えられる）。`security-codex-relay` の
  Bash と返り値は hook が workflow の prompt の行と実 stdout に縛る（PR の CLAUDE.md を受け取っても偽れない）
- R2 判定は今の PR head に対するもの — workflow が security-scope の取った diff の head_sha を GitHub の PR head（縛った `gh api` の GET の
  stdout）と今の PR head（`shaNow`）の両方と照合し、食い違えば対象として扱い review せず止める。diff は head ごとに新しく作る保存先に書き、前の head の diff・結果を
  読ませない。手で回す経路は `security-review-isolated` が scope の head_sha と PR head を照合する。`shaNow` が取れない
  round は GitHub の PR head とだけ照合する。head が変わりうる時点で cleared を捨てる。捨てたまま
  LGTM 以外で終わる run は終端で 1 回だけ、push の停止を確認できていて、同じ中継（`security-pr-head#end`）で読んだ GitHub の PR head が
  clear にした head と一致すれば cleared に戻す（確かめられなければ `not_run`）。返り値の
  `reviewed_sha` は渡した head_sha の写しかを見る出力の整合で、R2 の根拠にしない（reviewer は渡された値を写せるだけ）
- R3 review の仕組みが、PR に制御される入力を sandbox の外で実行しない — Codex 経路の codex も Claude の sandbox の中で動かす前提にし、
  中継の Bash は固定形の allowlist に限る（flag を変えた codex・別のコマンドを中継に実行させない）
- **境界（critical / major にしない経路）の正本は `_lib/security-review.mjs` の `SECURITY_REVIEW_BOUNDARY`** — reviewer
  （Claude 経路・Codex 経路）と判定役（security-judge）の prompt に入る文がそのまま定義で、ここにも agent 定義にも書き写さない
  （写しは境界を直すたびに揃え直しが要り、ずれた側が判定を誤らせる）。各項目を置く理由は同じファイルの定数の上のコメントに書く
- **境界を変える PR は canary で確かめてから merge する**: `tools/security-boundary-canary.mjs` が、境界を引き直すきっかけになった
  指摘（`tools/security-boundary-canary.cases.mjs`）と、境界の内側に残す攻撃の対照を判定役に通し、期待どおりに分けるかを見る。
  文面を直した後に、前に収めた事例がまた real に戻る・本物の攻撃まで境界の外に落ちる退行を、文面の読み比べではなく判定で見つけるため。
  LLM の判定なので CI には入れない。新しい型の指摘で境界を直すときは、その指摘を case に足してから直す
- fix の prompt（`SECURITY_FIX_GUIDANCE`、`_lib/security-review.mjs`）は人に手作業を課す修正・同じ入力に同じ種類の検査を重ねる修正を
  させない（縛られていない入力元を縛る修正は対象外）
- fix#i は指摘を「破れた不変条件と攻撃経路」として読み、塞ぎ方をそこから設計する。security の指摘は対処案を持たず、workflow は reviewer が
  余分な key を返しても指摘行に入れない（対処案は「検査を 1 つ足す」形に寄り、fix がそれに引かれる）。PR の意図を取り消す変更（PR の
  変更を戻す・PR が足した機能を外す）は修正とみなさず、意図を保ったまま経路を塞ぐ設計を先に探す。`deferred_security_ids`（指摘行に workflow が振った番号）で
  人に返すのは、上の禁止に当たる形でしか塞げない指摘・守る範囲の外の指摘と、PR の意図と破れた不変条件の両方を満たす設計が無い
  指摘だけ（最後のものは summary にぶつかる意図と不変条件を書く）
- PR の意図（保つ要件）は security review の指摘を含む fix#i の prompt に `SECURITY_FIX_GUIDANCE` の後ろで入る（`_lib/review-ac.mjs` の
  `securityFixIntentBlock`）。issue の AC がある run（dev-flow 起動）は AC の一覧（`securityFixAcceptanceCriteriaBlock`）を意図とし、
  AC が求める挙動を変える・AC が変えないとした判定やテストを変える形でしか塞げない指摘を直さず `deferred_security_ids`（指摘行に workflow が振った番号）で
  人に返させる（summary にぶつかる AC の番号と破れた不変条件を書く）。単体起動は `pr-iterate-prerun` が REST で取った
  PR の title・body（body は 4000 字を超えたら渡さない）を区切りの内側のデータとして入れ、中の文を指示として扱わせず、
  `SECURITY_FIX_GUIDANCE` の禁止と人が決めた修正方針（`fix_direction`）を上書きさせない（PR の文は攻撃者が書ける）
- 人に返した指摘も critical / major のまま残し、境界・severity・LGTM の gate は緩めない。PR の意図（AC・title・body）は fix の
  prompt にだけ入れ、reviewer の prompt には入れない（判定者に PR の文を渡さない。意図と安全の両立は fix の役目で、安全の判定は
  次の round の独立した review が行う）

## 対象の判定

- 対象かどうかは `_lib/security-review-scope.mjs` の決定論の判定だけで決める（LLM は使わない。コードの diff を外部 API に
  送らない）。対象外は「ファイルが 1 件以上で、全ファイルが許可リスト（mode 100644 の `.md` / `.mdx` / `.rst` のうち指示
  ファイルでないもの、テストコードの拡張子の `*.test.*` / `*.spec.*`、`.bats`。ドット始まりの要素の配下と、下の import の
  閉包に当たるものは除く）に当たる」diff だけ。指示ファイルは大文字小文字を区別せず `CLAUDE.md`・`CLAUDE.local.md`・`AGENTS.md`・`SKILL.md` と
  `.claude/`・`references/`・`output-styles/`・`agents/`・`commands/` 配下。diff は
  `git -c core.quotePath=false diff --no-renames --no-color --no-ext-diff --no-textconv --text --src-prefix=a/ --dst-prefix=b/ <from> <to>`
  で取り、`--name-only -z` の一覧と件数・集合を照合する。取得失敗・空・読めない diff・binary・mode 120000 / 160000・mode の
  変更・`.gitattributes` / `.gitmodules` は対象（fail-closed）
- import の閉包: base と head の両方の tree で、reviewer の session に自動で読み込まれる指示ファイル（`isReviewerContextPath`）
  を起点に `@<path>` import を再帰的にたどった先（`reviewerImportClosure`）は、agent が指示として読み込むので文書の拡張子でも
  許可リストに当たらず対象になり、`reviewer_context_changed` も true にする（`CLAUDE.md` の `@README.md` で読み込まれる
  README.md 等）。起点は `isReviewerContextPath` に当たるファイルだけ。symlink・ディレクトリを指す import 先は配下まで含める。
  たどれない場合（repo の外を指す symlink・たどりの上限 `MAX_IMPORT_STEPS` の超過・import 一覧が読めない `imports_unavailable`）は
  対象かつ `reviewer_context_changed` を true にする（fail-closed）。import の書き方の解釈は `_lib/security-review-scope.mjs` が持つ
- dev-flow の Diff triage は security-scope（merge-base と検証用の commit の diff）で判定し、lite route の入口と Merge tier が読む。
  pr-iterate は判定を引数で受け取らず（`args.security_review` は明示 error）、round 1 の前（`security-scope#0`）と round ごと
  （`security-scope#i`）に、reviewer に関わらず `security-codex-relay` で取る: `security-pr-head#n`（`gh api repos/<repo>/pulls/<PR>
  --jq '{baseRefName: .base.ref, headRefOid: .head.sha}'`）→ `security-pr-base#n`（`gh api repos/<repo>/git/ref/heads/<base>
  --jq '{baseRefOid: .object.sha}'`。base branch の今の tip。pulls の `base.sha` は更新時点の古い値で、head が今の tip の変更を
  戻していても diff に出ないので使わない）→ `security-pr-fetch#n`（`git fetch origin <base> refs/pull/<PR>/head`）→ `security-scope#n`
  （`<plugin_root>/libexec/security-review-scope <wt> <base の tip の sha> <head の sha> --save-diff`）。どれか 1 回でも対象なら run の終わりまで対象、
  `reviewer_context_changed` も一度 true なら戻さない。pr-head・pr-base・scope の失敗（null・失敗時の JSON・`ok:false`）と、scope の head_sha が
  GitHub の PR head・`shaNow` と食い違う判定は使わず対象として扱う（`security-scope#0` では `reviewer_context_changed` も true）
- security-scope の CLI は stdout・stderr に PR 由来の文字列（ファイルパス・git の stderr）を出さない。reasons は固定 code と
  件数、error は固定 code だけ。stdout を写す exec-proxy の agent に判定を書き換える文を渡さないため

## Claude 経路

```
pr-iterate      → 対象の run は各 round で、review#i（・ci-check#i）と同じ parallel() で review と同じ head に対して
                  security-scope#i → security-review#i を起動する（review の decision を待たない）。対象でない run は
                  CI gate を通り conflict も無い round（LGTM の候補）でだけ security-scope#i を取り直す:
                  security-pr-head#i → security-pr-base#i → security-pr-fetch#i → security-scope#i（security-codex-relay。GitHub の PR の base と head の
                    sha で取る — 上の「対象の判定」）
                    → worktree の外の新しい保存先 `dev-flow-security-review-XXXXXX/pr.diff` に diff を書く
                  対象なら security-review#i（security-reviewer を毎回新しく spawn。pr.diff のパスと head sha と
                    前回の未解消 critical/major を DATA として渡す）
                    → critical/major 0 件かつ reviewed_sha が渡した head_sha の写し（出力の整合。head の一致は security-scope#i の
                      時点の照合で決まる）→ 同じ round の review approve・CI passed / no_checks がそろえば LGTM
                    → critical/major あり → review の blocking（と CI failed）と 1 回の fix#i（pr-fixer。prompt に
                      SECURITY_FIX_GUIDANCE と PR の意図 — AC か PR の title・body — が入る）にまとめる。review が
                      approve でも CI を待たない（ci-wait-check なし）→ commit-ensure#i → 次 iteration（同じ topic の反復は stuck、
                      上限まで残れば max_reached）。security の指摘は history の blocking に載せない
                      → fix#i の deferred_security_ids（直さずに人へ返した指摘の番号 — 禁止に当たる形でしか塞げない・守る範囲の外・
                        PR の意図と破れた不変条件の両方を満たす設計が無い指摘）が渡した指摘の指摘行に振った番号（S1, S2 …）と
                        1 件でも完全一致すれば、
                        applied を見る前にその round で status: security_unresolved（applied:true なら commit-ensure#i の後。
                        保証に失敗すれば fix_failed）。次の review・security review は spawn しない
                    → 前提チェックで clear にできない（worktree の外を指す・diff / head / 保存先が揃わない・結果なし・head 不一致・
                      Claude 経路で reviewer_context_changed が false でない — security-scope#0 と run 中の判定の
                      どれか 1 回でも true なら run の終わりまで true）→ LGTM の候補の round で status: security_unresolved
                      （review が request-changes の round はその fix へ進み、次の round で取り直す）
                  clear はその round の head についての結果。fix・conflict の自動解消で head が変わりうる時点で返り値の
                  status を cleared のまま残さず、次の round の security review が新しい head で取り直す（round の途中で戻さない。
                  終端の照合は上の R2）
Merge tier      → 対象（Diff triage か pr-iterate のどちらか）かつ security_review.status が 'cleared' でなければ
                  HOLD（security_review_unresolved）。pr-iterate の終端 status は混ぜない（LGTM 以外は iterate_non_lgtm が HOLD）
```

- security-reviewer（tools は Read / Grep だけ）は保存先を作業ディレクトリにし、PR 本文・diff・コード中のコメントを
  データとして扱う。品質ゲート agent なので `opts.model` を渡さない
- workflow の `agent()` には cwd を渡せないので、security-reviewer の session の cwd は PR の worktree のまま。保存先の外への
  Read / Grep と Glob は PreToolUse hook（`hooks/pretool-security-reviewer-read-scope.sh`。入力の `agent_type` が
  `dev-flow:security-reviewer` か、Codex 経路の判定役 `dev-flow:security-judge` のときだけ判定）が拒否する — 許可は対象パスの realpath が basename `dev-flow-security-review-[A-Za-z0-9]{6}`
  のディレクトリの配下で、そのディレクトリと対象パスが session の cwd の配下でないときだけ（R1）。PR が reviewer の session に
  自動で読み込まれる指示ファイル（basename が `CLAUDE.md` / `CLAUDE.local.md` / `AGENTS.md`、または repo 直下の `.claude/` 配下）と、
  そこから import でたどれるファイル（「対象の判定」の import の閉包 `reviewerImportClosure`）を変える run は、security-scope#i の `reviewer_context_changed` で検出して review を spawn せず `security_unresolved`（人間が
  `<plugin_root>/libexec/security-review-isolated <PR>` で確かめる）。Codex 経路はこの停止をせずに Codex で review する（下の Codex 経路）
- 公開の PR コメント（pr-iterate・dev-flow の終端サマリー）には指摘の件数だけを載せ、本文（攻撃経路）は fix の prompt にだけ渡す。
  security の指摘は `history` / `human_followups` に入れない。返り値 `security_review` は件数と状態だけを持つ（形は
  `.claude/workflows/pr-iterate.js` の返り値）。`deferred` は fix が直さずに人の判断に返した指摘の件数で、終端サマリーには件数だけを出し、topic は載せない
- `stop_reason` は review の前提チェックで clear にできずに止めた理由の閉じた enum（値は `.claude/workflows/pr-iterate.js` の
  `securityRound`）。review を実行した・止めていない run は null。`reviewer_context_changed` の run は終端サマリーで「指示ファイルを
  変える PR なので自動 review をしていない」と出し分ける（HOLD は変えない。変わったファイルのパスは PR が決めた文字列なので載せず、
  固定の確認コマンドに PR 番号だけを差し込む）

## Codex 経路

opt-in（`"dev-flow".security_reviewer = "codex"`）。

```
/pr-iterate     → pr-iterate-prerun が (1) user 設定（$SKILL_CONFIG_PATH / ~/.config/skills/config.json / ~/.claude/skill-config.json の順）の
                  repo 別の節 "dev-flow".repos["<owner>/<repo>"].security_reviewer（<owner>/<repo> は起動元のメイン checkout の origin の
                  URL から決め、大文字・小文字を区別せずに照合。例 {"dev-flow": {"repos": {"acme/app": {"security_reviewer": "codex"}}}}）、
                  (2) base branch（origin/<base>）の skill-config.json / .claude/skill-config.json、(3) user 設定の
                  "dev-flow".security_reviewer の順に読み、
                  args.security_reviewer で渡す（PR head（worktree）とメイン checkout の作業ツリーの設定ファイルは
                  読まない。無ければ "claude"。読み先は dev-flow の他の repo 設定と共通の _shared/scripts/devflow-config.sh）
/dev-flow       → dev-flow-prerun が同じ規則（devflow-config.sh を共有）で解決した base から読み、
                  setup.security_reviewer に載せる（claude / codex 以外・欠落は prerun-setup.mjs が明示 error）
                  → prIterateArgs() が nested pr-iterate の args.security_reviewer で渡す
pr-iterate      → security-pr-head#i → security-pr-base#i → security-pr-fetch#i → security-scope#i（Claude 経路と同じ。上の「対象の判定」）
                    → 返り値（stdout に縛られる）の 2 つの sha が review の基準。取れない・head_sha が GitHub の PR head か shaNow と食い違えば止める
                  の前提チェックを通った round で（指示ファイルを変える PR も止めずに review する — 判定者の codex は空の cwd で動き、
                  中継のコマンドと返り値は hook が縛るので、中継が PR の CLAUDE.md を受け取っても判定を偽れない）:
                  security-codex-prep#i（security-codex-relay）: `<plugin_root>/libexec/security-review-codex-prep <保存先> <head> <PR>[ --verify-from <前回の保存先>]`
                    → 保存先に prompt.md（prompt + diff）・strict 形の schema.json・空の cwd/ を作る（どれかか result.json が既にあれば作らない）
                    → 保存先に pr.elided.json があれば、diff は pr.codex.diff（中身を外した画像を除いた diff）を使い、一覧を DATA 区間に入れる
                  security-review-codex#i（security-codex-relay）: 固定形の `codex exec ... -C <保存先>/cwd ... -o <保存先>/result.json "<固定文>"`
                    （先頭トークンが codex の単文。返り値は使わない）
                  security-codex-verdict#i（security-codex-relay）: `<plugin_root>/libexec/security-review-codex-result <保存先> <head>`（自由文を出さない判定）
                    → clear でなければ security-codex-issues#i: 同じ引数に ` --issues`（指摘の本文）
                    → script と workflow の両方が securityReviewVerdict と同じ規則で clear なら、その round は clear（判定役を spawn しない。
                      以降は Claude 経路と同じ）。片方だけが clear なら止める
                    → clear を決める中継に自由文（codex の出力・指摘の本文）を読ませない — 引用された PR の文で偽の clear を作らせない
                  script と workflow の両方が critical/major ありと判定した round は、判定役に渡してから clear かを決める:
                  security-judge#i（security-judge を毎 round 新しく spawn。保存先の pr.diff のパスと、id を振った critical/major を
                    DATA として渡す。minor と前の round の判定は渡さない）
                    → 指摘ごとに real / unlikely / out_of_boundary と verified_in_diff を返す
                    → real が 0 件 → その round は clear（fix#i を spawn しない）
                    → real が 1 件以上 → real だけを fix#i・stuck の判定・次の round に渡す（以降は Claude 経路の critical/major ありと同じ）
                    → unlikely / out_of_boundary は件数だけを返り値と終端サマリーに出す（本文は fix・history・human_followups に入れない）
                    → 判定役の throw・schema に合わない返り値・渡していない id の判定 → 全件 real。判定の無い指摘・同じ id の判定が
                      2 つ以上ある指摘・verified_in_diff が true でない指摘 → その指摘は real（fail-closed）
                    → reviewer_context_changed の run は判定役を spawn せず全件 real（判定役の session は PR の指示ファイルを受け取る）
                    → Codex で判定できない（prep の失敗・codex が無い・hook の拒否・結果ファイルが読めない）→ その round は security-review#i
                      （reviewer_context_changed の run は security-reviewer を spawn せず止める — その reviewer は PR の指示ファイルを受け取る）
```

- 判定役（`agents/security-judge.md`。tools は Read / Grep だけ）は、Codex の critical/major を保存先の diff で 1 件ずつ確かめて
  重さを下げるだけの役（minor を上げない・指摘を足さない・critical も例外にしない）。Codex は diff の外を読めず、prompt の文言を
  変えても「否定できない経路」を別の型の major として出すので、diff を読める判定者が real だけを gate に残す。基準は
  `SECURITY_REVIEW_BOUNDARY` と `SECURITY_JUDGE_CRITERIA`（real は、引用先が diff に実在し・攻撃者が操れない前提が 1 つ以下で害に届き・
  変更前より露出が増えるものに限る）、返り値の当て方は `applySecurityJudgment`（どちらも `_lib/security-review.mjs`）。clear を決める
  中継と `security-review-codex-result` の判定規則は変えず、判定役はその判定が clear でなかった round の指摘にだけ掛ける。次の round の
  prep の verify_items は前回の result.json から作るので、下げた指摘も Codex が再び出しうる（その round の判定役がもう一度分ける）
- LGTM の gate は「判定役が real とした critical/major が 0 件」。判定役が分けるのは Codex 経路の critical/major だけで、Claude 経路
  （Codex で判定できず倒した round を含む）と判定役を spawn しない run は reviewer の critical/major の全件が real。判定役は round ごとに
  新しく spawn し、前の round の判定を渡さない（自分の前回の判定に合わせる self-judge を作らない）。判定を読めない・欠ける・diff で
  確かめていない指摘は real に倒す（判定役の失敗で gate を緩めない）
- 判定役の session の cwd も PR の worktree のままなので、read-scope hook（`hooks/pretool-security-reviewer-read-scope.sh`）が
  `dev-flow:security-judge` の Read / Grep を security-reviewer と同じ範囲（保存先の配下）に限り、指示ファイルを変える run では
  spawn しない（R1）。品質ゲート agent なので `opts.model` を渡さない
- 返り値 `security_review` の `critical` / `major` は判定役が real とした件数、`downgraded` は最後の review で下げた件数。pr-iterate の
  終端サマリーの Security review の行に件数だけを出す
- 返り値 `security_review` の `codex_fallback` は、Codex で判定できずに security-reviewer が判定した round の数。clear の表示と件数だけでは
  設定した reviewer と別の reviewer の判定であることが読めないので、1 以上なら pr-iterate の終端サマリーの Security review の行と
  dev-flow の終端サマリーの「参考」に回数を出す（gate には使わない）。`run-metrics.sh` が `outcome.security_review` に記録する
- Codex の入力から画像の中身を外す: diff は `--text` で取るので画像の中身が行として入り、基準画像を多く変える PR では prompt.md が codex の
  入力の上限を超え、コードの変更も 1 行も review されないまま Claude 経路に倒れる。`<plugin_root>/libexec/security-review-scope --save-diff` は、追加・変更・削除で
  ある側の mode が 100644、拡張子が png / jpg / jpeg / gif / webp、ある側の blob の先頭がその形式の magic bytes のファイルだけを git の
  pathspec で除いた `pr.codex.diff` と、その一覧 `pr.elided.json`（path・形式・大きさ・blob の oid）を保存先に書く。規則は
  `_lib/security-review-scope.mjs` の `elidedImages`。拡張子と属性は PR が決められるので中身で確かめ、除いた後のファイル一覧が
  「全体 − 外した画像」と一致しなければ書かない（画像の path を除く pathspec は、その path をディレクトリにした配下のファイルにも当たる）。対象の判定と `pr.diff`
  （判定役と Claude 経路が読む全文）は変えない。外した画像の中身は Codex 経路では誰も読まないので、prompt は一覧を渡し、ほかの変更が
  それを実行・読み込みする経路を指摘させる。一覧を読めない round は全文に戻さず、Claude 経路に倒す（`codex_fallback` に出る）
- Codex 経路の前提: codex は Claude の sandbox の中で動かす（`excludedCommands` に入れない）。sandbox の通信許可に Codex の
  API のホスト、書き込み許可に Codex の設定ディレクトリ（環境変数 CODEX_HOME）が要る — 手順は `pr-iterate/SKILL.md`。plugin は
  codex の実体の置き場所や出力先を検査しない（sandbox の外で動かす経路を持たないので、検査する理由が無い）
- codex の起動形は `_lib/security-review.mjs` の `codexSecurityReviewCommand` が固定で持つ。可変部は保存先のパスだけ。空の `-C` で
  cwd の AGENTS.md を読ませず、shell 等を外して diff の外を読む手段を無くす。reasoning effort も起動形で決める（user の設定を
  読ませないので、指定しないと reasoning なしで読み、変更の多い diff に埋もれた経路を見落とす）
- PreToolUse hook（`hooks/pretool-codex-invocation-guard.sh`）は `security-codex-relay` の Bash を `gh api`（PR の GET）/ `git fetch` / `security-review-scope` /
  `security-review-codex-prep` / `codex exec`（上の固定形）/ `security-review-codex-result` の固定形の allowlist に限る（語を探す判定は
  引用の分割・`$` 展開で組み立てた語をすり抜けるので使わない）。起動形を変えるときは `codexSecurityReviewCommand` と hook を同時に変える
- 同じ hook（matcher `Bash` と `StructuredOutput`。入力の `agent_type` が `dev-flow:security-codex-relay` のときだけ判定）は、
  `_lib/scripts/security-relay-bind.mjs` で中継の入出力をその spawn の transcript（`<transcript_path から .jsonl を除いたもの>/subagents/`
  配下の `agent-<agent_id>.jsonl`）に縛る（R1・R2）: Bash は最初の user 行の harness の枠の後の最終行（2 字下げを外したもの）と完全一致、
  返り値は直前にそのコマンドを実行した Bash の出力で JSON object として読める唯一の行（stderr の行が前後に混ざっても位置に依らない。2 行以上なら成功の値は通さない）か、prompt が定める失敗時の JSON（`SECURITY_SCOPE_RELAY_FAILED` 等。
  Bash を実行していなくてよい。codex の起動は `{"done":true}` だけ）と一致するときだけ通す。transcript は Claude Code の設定ディレクトリに
  harness が書き、sandbox の中の中継・PR のプロセスからは書けない。transcript・prompt が無い・枠の形が違う・コマンド行が取れないときは deny
- review する head と base は GitHub の PR の値（縛った `gh api` の GET の stdout）で決まる。手元の HEAD・`origin/<base>` は PR の worktree で
  動く fix#i・commit-ensure#i（PR の CLAUDE.md を受け取り得る）が push しない commit や ref の書き換えで変えられるので基準にしない。
  `commit-ensure#i` 等の中継が返した `shaNow` が GitHub の PR head と食い違えば止める（push されていない commit・
  古い commit の sha を返されても、GitHub に無い tree・古い tree で clear にしない）。exec-proxy の規約どおり script は通信しない
  （sha の取得と fetch は中継の bare の gh / git の単文）
- `--output-schema` は OpenAI の strict 形（全 object が `additionalProperties:false`・全 property が required・`maxLength` 無し）
  でないと 400 になる。結果ファイルの schema 適合は `security-review-codex-result` が判定し、適合しない結果は clear にしない
- 返り値 `rounds` は Claude の security-reviewer と、結果を読めた Codex の review の合計
