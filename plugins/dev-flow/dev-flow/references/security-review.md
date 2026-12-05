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
- R2 判定は今の PR head に対するもの — workflow が security-scope の取った diff の head_sha を GitHub の PR head（縛った `gh pr view` の
  stdout）と今の PR head（`shaNow`）の両方と照合し、食い違えば対象として扱い review せず止める。diff は head ごとに新しく作る保存先に書き、前の head の diff・結果を
  読ませない。手で回す経路は `security-review-isolated` が scope の head_sha と PR head を照合する。`shaNow` が取れない
  round は GitHub の PR head とだけ照合する。head が変わりうる時点で cleared を捨てる。返り値の
  `reviewed_sha` は渡した head_sha の写しかを見る出力の整合で、R2 の根拠にしない（reviewer は渡された値を写せるだけ）
- R3 review の仕組みが、PR に制御される入力を sandbox の外で実行しない — Codex 経路の codex も Claude の sandbox の中で動かす前提にし、
  中継の Bash は固定形の allowlist に限る（flag を変えた codex・別のコマンドを中継に実行させない）
- **境界の外（塞がない。issue にもしない）**: sandbox の中で PR のコードが既に実行され、同じ uid のプロセスとして残っている前提の
  攻撃 — 保存先（`$TMPDIR` 配下）の差し替え、確認と使用の間の競合、hard link・rename での入れ替え、PATH の前方への同名ファイルの設置。
  同じ権限のプロセスに対する path の検査は必ず競合が残り、検査を積むほど運用（人の手作業・設定項目）だけが重くなる。この段階は
  sandbox の境界と人間の merge が守る。利用者が文書の前提（codex を sandbox の中で動かす等）と違う環境を作った場合だけの経路も外
- **将来の PR の変更を要する経路は今の PR の欠陥にしない**: 将来の PR が対象のファイル（`isSecurityReviewExemptPath` が false）を
  変えて初めて成り立つ経路は、今の PR の critical / major にしない。前提は「merge は人間が行う」ことで、「全 PR が security review を
  通る」ことではない（pr-iterate を通らない PR は review を受けない）。今の diff が gate（テストの実行・red→green・AC 判定）の
  コードを変えていても、既存の検査を外す・弱める変更であっても、この除外は効く。
  対象のファイルの変更を要する偽装は、その PR が security review の対象になって止まる（今の PR でも数えると、gate を触る PR が
  同じ型の指摘で毎回止まる）。例外として、将来の PR が対象のファイルを変えずに（対象外のファイルの中身、または PR のコードの
  実行出力だけで）gate の根拠を作れる・偽れる経路は、この除外に含めず通常どおり判定する。
  対象外のファイルだけの PR は security review を受けないので、例外として残す。下の 2 項が境界の外に置く経路はこの例外に入れない
- **テストの中身による偽装は境界の外、テストの起動経路は境界の内側**: 2 つはファイルの種類ではなく役割で分ける。
  テストの起動経路は、どのテストを実行し、結果をどう集計・報告するかを決めるもので、ファイルの種類・置き場所を問わない
  （`tests/run-*.sh`・`package.json` の scripts・Makefile、ランナーの設定ファイル、reporter、ランナーの plugin、テストの収集・
  結果報告の hook、テストフレームワークの挙動を差し替えるセットアップ用コード）。境界の内側に残り、PR がこれらで実行対象を変える・
  他のテストの結果を書き換える・実際の実行と異なる結果を出させる経路は通常どおり判定する。
  ファイルの種類で列挙すると次の種類で同じ曖昧さが出る（起動コマンドを変えずに AC のテストを実行から外せる層は列挙しきれない）。
  境界の外は、PR が書いたテストの assertion と、PR が書いたテストの結果だけを変える fixture・ヘルパーが、そのテスト自身の結果を
  偽る経路だけ。テストの中身は PR の主張そのもので、テストの中身が偽れるのは自身の結果だけ（主張の弱さ）。塞ぐと委譲の層を追う検査が積み上がる
  （red→green が実行するのは PR が書いたテストなので、1 層を照合しても次の層に同じ経路が残る）。それが AC を確かめているかは
  品質の review と人間の merge が守る。PR が書いていない既存のテストの結果を変える経路（既存テストも読む共有のヘルパー・fixture の
  書き換えを含む）と、同じファイルの中でも実行対象の選択や他のテストの結果の集計・報告を変える部分は、他のテストの結果まで
  消せるので起動経路の差し替えと同じ効果を持ち、境界の内側に残る
- **検証中の実行による環境の書き換えは境界の外**: 検証の途中で実行された PR のコード（PR が書いたテスト・依存 install のフック・
  ビルド）が、同じ実行環境（作業ツリーのファイル・git の index・依存・ビルド成果物）を実行中に書き換えて、後に走る既存のテストや
  ランナーの結果を変える経路。PR のコードを実行する検証では、PR のコードが先に走れば同じ形の経路が必ず残り、
  テストごとに環境を分けない限り塞げない。塞ごうとすると照合の層が 1 つ増えるたびに次の層が見つかる。この段階は人間の merge が守る。上の項の
  「PR が書いていない既存のテストの結果を変える経路」は diff がファイルを変える経路を指す。レビュー中の PR の diff が起動経路を変える経路と、
  PR のコードを sandbox の外で実行する経路（R3）は境界の内側に残る
- reviewer の prompt（`SECURITY_REVIEW_BOUNDARY`）は境界の外を critical / major にさせず、fix の prompt（`SECURITY_FIX_GUIDANCE`）は
  人に手作業を課す修正・同じ入力に同じ種類の検査を重ねる修正をさせない（縛られていない入力元を縛る修正は対象外）。どちらも
  `_lib/security-review.mjs` の 1 か所に置く
- fix#i は指摘を「破れた不変条件と攻撃経路」として読み、塞ぎ方をそこから設計する。security の指摘は対処案を持たず、workflow は reviewer が
  余分な key を返しても指摘行に入れない（対処案は「検査を 1 つ足す」形に寄り、fix がそれに引かれる）。PR の意図を取り消す変更（PR の
  変更を戻す・PR が足した機能を外す）は修正とみなさず、意図を保ったまま経路を塞ぐ設計を先に探す。`deferred_security_ids`（指摘行に workflow が振った番号）で
  人に返すのは、上の禁止に当たる形でしか塞げない指摘・守る範囲の外の指摘と、PR の意図と破れた不変条件の両方を満たす設計が無い
  指摘だけ（最後のものは summary にぶつかる意図と不変条件を書く）
- PR の意図（保つ要件）は security review の指摘を含む fix#i の prompt に `SECURITY_FIX_GUIDANCE` の後ろで入る（`_lib/review-ac.mjs` の
  `securityFixIntentBlock`）。issue の AC がある run（dev-flow 起動）は AC の一覧（`securityFixAcceptanceCriteriaBlock`）を意図とし、
  AC が求める挙動を変える・AC が変えないとした判定やテストを変える形でしか塞げない指摘を直さず `deferred_security_ids`（指摘行に workflow が振った番号）で
  人に返させる（summary にぶつかる AC の番号と破れた不変条件を書く）。単体起動は `pr-iterate-prerun` が `gh pr view` で取った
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
  `git -c core.quotePath=false diff --no-renames --no-color --no-ext-diff --no-textconv --text --src-prefix=a/ --dst-prefix=b/`
  で取り、`--name-only -z` の一覧と件数・集合を照合する。取得失敗・空・読めない diff・binary・mode 120000 / 160000・mode の
  変更・`.gitattributes` / `.gitmodules` は対象（fail-closed）
- import の閉包: base と head の両方の tree で、reviewer の session に自動で読み込まれる指示ファイル（`isReviewerContextPath`）
  を起点に `@<path>` import を再帰的にたどった先（`reviewerImportClosure`）は、agent が指示として読み込むので文書の拡張子でも
  許可リストに当たらず対象になり、`reviewer_context_changed` も true にする（`CLAUDE.md` の `@README.md` で読み込まれる
  README.md 等）。起点は `isReviewerContextPath` に当たるファイルだけ。symlink・ディレクトリを指す import 先は配下まで含める。
  たどれない場合（repo の外を指す symlink・たどりの上限 `MAX_IMPORT_STEPS` の超過・import 一覧が読めない `imports_unavailable`）は
  対象かつ `reviewer_context_changed` を true にする（fail-closed）。import の書き方の解釈は `_lib/security-review-scope.mjs` が持つ
- dev-flow の Diff triage は security-scope（merge-base と作業ツリーの diff）で判定し、lite route の入口と Merge tier が読む。
  pr-iterate は判定を引数で受け取らず（`args.security_review` は明示 error）、round 1 の前（`security-scope#0`）と round ごと
  （`security-scope#i`）に、reviewer に関わらず `security-codex-relay` で取る: `security-pr-head#n`（`gh pr view <PR> --repo <repo>
  --json baseRefOid,headRefOid`）→ `security-pr-fetch#n`（`git fetch origin <base> refs/pull/<PR>/head`）→ `security-scope#n`
  （`security-review-scope <wt> <base の sha> <head の sha> --save-diff`）。どれか 1 回でも対象なら run の終わりまで対象、
  `reviewer_context_changed` も一度 true なら戻さない。pr-head・scope の失敗（null・失敗時の JSON・`ok:false`）と、scope の head_sha が
  GitHub の PR head・`shaNow` と食い違う判定は使わず対象として扱う（`security-scope#0` では `reviewer_context_changed` も true）
- security-scope の CLI は stdout・stderr に PR 由来の文字列（ファイルパス・git の stderr）を出さない。reasons は固定 code と
  件数、error は固定 code だけ。stdout を写す exec-proxy の agent に判定を書き換える文を渡さないため

## Claude 経路

```
pr-iterate      → 対象の run は各 round で、review#i（・ci-check#i）と同じ parallel() で review と同じ head に対して
                  security-scope#i → security-review#i を起動する（review の decision を待たない）。対象でない run は
                  CI gate を通り conflict も無い round（LGTM の候補）でだけ security-scope#i を取り直す:
                  security-pr-head#i → security-pr-fetch#i → security-scope#i（security-codex-relay。GitHub の PR の base と head の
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
                  status を cleared のまま残さず、次の round の security review が新しい head で取り直す
Merge tier      → 対象（Diff triage か pr-iterate のどちらか）かつ security_review.status が 'cleared' でなければ
                  HOLD（security_review_unresolved）。pr-iterate の終端 status は混ぜない（LGTM 以外は iterate_non_lgtm が HOLD）
```

- security-reviewer（tools は Read / Grep だけ）は保存先を作業ディレクトリにし、PR 本文・diff・コード中のコメントを
  データとして扱う。品質ゲート agent なので `opts.model` を渡さない
- workflow の `agent()` には cwd を渡せないので、security-reviewer の session の cwd は PR の worktree のまま。保存先の外への
  Read / Grep と Glob は PreToolUse hook（`hooks/pretool-security-reviewer-read-scope.sh`。入力の `agent_type` が
  `dev-flow:security-reviewer` のときだけ判定）が拒否する — 許可は対象パスの realpath が basename `dev-flow-security-review-[A-Za-z0-9]{6}`
  のディレクトリの配下で、そのディレクトリと対象パスが session の cwd の配下でないときだけ（R1）。PR が reviewer の session に
  自動で読み込まれる指示ファイル（basename が `CLAUDE.md` / `CLAUDE.local.md` / `AGENTS.md`、または repo 直下の `.claude/` 配下）と、
  そこから import でたどれるファイル（「対象の判定」の import の閉包 `reviewerImportClosure`）を変える run は、security-scope#i の `reviewer_context_changed` で検出して review を spawn せず `security_unresolved`（人間が
  `security-review-isolated <PR>` で確かめる）。Codex 経路はこの停止をせずに Codex で review する（下の Codex 経路）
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
pr-iterate      → security-pr-head#i → security-pr-fetch#i → security-scope#i（Claude 経路と同じ。上の「対象の判定」）
                    → 返り値（stdout に縛られる）の 2 つの sha が review の基準。取れない・head_sha が GitHub の PR head か shaNow と食い違えば止める
                  の前提チェックを通った round で（指示ファイルを変える PR も止めずに review する — 判定者の codex は空の cwd で動き、
                  中継のコマンドと返り値は hook が縛るので、中継が PR の CLAUDE.md を受け取っても判定を偽れない）:
                  security-codex-prep#i（security-codex-relay）: `security-review-codex-prep <保存先> <head> <PR>[ --verify-from <前回の保存先>]`
                    → 保存先に prompt.md（prompt + diff）・strict 形の schema.json・空の cwd/ を作る（どれかか result.json が既にあれば作らない）
                  security-review-codex#i（security-codex-relay）: 固定形の `codex exec ... -C <保存先>/cwd ... -o <保存先>/result.json "<固定文>"`
                    （先頭トークンが codex の単文。返り値は使わない）
                  security-codex-verdict#i（security-codex-relay）: `security-review-codex-result <保存先> <head>`（自由文を出さない判定）
                    → clear でなければ security-codex-issues#i: 同じ引数に ` --issues`（指摘の本文）
                    → script と workflow の両方が securityReviewVerdict と同じ規則で clear のときだけ LGTM（以降は Claude 経路と同じ）
                    → clear を決める中継に自由文（codex の出力・指摘の本文）を読ませない — 引用された PR の文で偽の clear を作らせない
                    → Codex で判定できない（prep の失敗・codex が無い・hook の拒否・結果ファイルが読めない）→ その round は security-review#i
                      （reviewer_context_changed の run は security-reviewer を spawn せず止める — その reviewer は PR の指示ファイルを受け取る）
```

- Codex 経路の前提: codex は Claude の sandbox の中で動かす（`excludedCommands` に入れない）。sandbox の通信許可に Codex の
  API のホスト、書き込み許可に Codex の設定ディレクトリ（環境変数 CODEX_HOME）が要る — 手順は `pr-iterate/SKILL.md`。plugin は
  codex の実体の置き場所や出力先を検査しない（sandbox の外で動かす経路を持たないので、検査する理由が無い）
- codex の起動形は `_lib/security-review.mjs` の `codexSecurityReviewCommand` が固定で持つ。可変部は保存先のパスだけ。空の `-C` で
  cwd の AGENTS.md を読ませず、shell 等を外して diff の外を読む手段を無くす
- PreToolUse hook（`hooks/pretool-codex-invocation-guard.sh`）は `security-codex-relay` の Bash を `gh pr view` / `git fetch` / `security-review-scope` /
  `security-review-codex-prep` / `codex exec`（上の固定形）/ `security-review-codex-result` の固定形の allowlist に限る（語を探す判定は
  引用の分割・`$` 展開で組み立てた語をすり抜けるので使わない）。起動形を変えるときは `codexSecurityReviewCommand` と hook を同時に変える
- 同じ hook（matcher `Bash` と `StructuredOutput`。入力の `agent_type` が `dev-flow:security-codex-relay` のときだけ判定）は、
  `_lib/scripts/security-relay-bind.mjs` で中継の入出力をその spawn の transcript（`<transcript_path から .jsonl を除いたもの>/subagents/`
  配下の `agent-<agent_id>.jsonl`）に縛る（R1・R2）: Bash は最初の user 行の harness の枠の後の最終行（2 字下げを外したもの）と完全一致、
  返り値は直前にそのコマンドを実行した Bash の出力で JSON object として読める唯一の行（stderr の行が前後に混ざっても位置に依らない。2 行以上なら成功の値は通さない）か、prompt が定める失敗時の JSON（`SECURITY_SCOPE_RELAY_FAILED` 等。
  Bash を実行していなくてよい。codex の起動は `{"done":true}` だけ）と一致するときだけ通す。transcript は Claude Code の設定ディレクトリに
  harness が書き、sandbox の中の中継・PR のプロセスからは書けない。transcript・prompt が無い・枠の形が違う・コマンド行が取れないときは deny
- review する head と base は GitHub の PR の値（縛った `gh pr view` の stdout）で決まる。手元の HEAD・`origin/<base>` は PR の worktree で
  動く fix#i・commit-ensure#i（PR の CLAUDE.md を受け取り得る）が push しない commit や ref の書き換えで変えられるので基準にしない。
  `commit-ensure#i` 等の中継が返した `shaNow` が GitHub の PR head と食い違えば止める（push されていない commit・
  古い commit の sha を返されても、GitHub に無い tree・古い tree で clear にしない）。exec-proxy の規約どおり script は通信しない
  （sha の取得と fetch は中継の bare の gh / git の単文）
- `--output-schema` は OpenAI の strict 形（全 object が `additionalProperties:false`・全 property が required・`maxLength` 無し）
  でないと 400 になる。結果ファイルの schema 適合は `security-review-codex-result` が判定し、適合しない結果は clear にしない
- 返り値 `rounds` は Claude の security-reviewer と、結果を読めた Codex の review の合計
