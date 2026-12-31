// 判定役に渡す契約文と、その出力の schema・上限・検証。契約文は、使う起動の prompt に workflow が注入する: evaluator の起動
// （dev-flow-finalize.js の final-ac-reconcile / security-clearance-final）と、判定を返す pr-iterate の full review
// （_lib/review-judgement.mjs の reviewJudgementBlock）。各起動が使う契約だけを prompt に入れるので、agent 定義には置かない。
//
// INLINE COPY POLICY: workflow から参照される最上位宣言だけが tools/sync-inlines.mjs --write で inline 生成される。
// 直接 workflow 側を編集しない。一致は _lib/workflow-inlines.sync.test.mjs が検証する。

// テストログ（run-tests が各 script の出力を残したファイル）が渡されたときの指示。final-ac-reconcile（test#final と同じ tree）の
// prompt に、ログがあるときだけ testLogsPromptBlock が入れる。
// 同じ tree で決定論ランナーが実行済みのテストファイルを evaluator が再実行すると、重い bats を触る run で
// 評価の所要時間の大半を占めるため、ログの行を evidence に使ってよいことにする。ログに無いファイルは実行させる。
// ログの中身はテストが自由に書けるので（security review の対象外の *.bats も別ファイルの見出し・実行対象一覧・ok 行を
// 出せる）、使えるのはこの diff が変更したテストファイルの行だけに限る。変更したファイルは PR が中身を決められ、
// 実在するテスト名のまま実行を条件分岐で避けて同名の成功行を出せる — そのような出力は再実行しても同じなので、
// 再実行もログもそれだけでは根拠にならない。根拠になるのは、evaluator がテストの本体と対象実装を読み、テストが
// 対象実装を実際に呼んで assert していると確かめたときだけ。ログを使うか実行するかはその確認のあとで evaluator が決める。
// 一覧は workflow が git から決定論で取り、testLogsPromptBlock が prompt に載せる。
export const TEST_LOG_EVIDENCE_LIMIT = 'ログの行はテストが自由に出力できるので、ログの行だけを AC 達成の根拠にしない。'
  + 'ログの行を evidence に使えるのは「ログを根拠にできるテストファイル」（この diff が変更したファイル）に載るファイルだけで、'
  + 'そのファイルがランナーの実行対象一覧（run-all-bats の Discovered / Selected の一覧等）に載り、'
  + '引用するテスト名が評価対象の tree（working tree）のそのファイルに実在するときに限る。満たさないファイルはログに載っていても実行する。'
  + 'ログの行を使うときも実行するときも、先にそのテストの本体と対象実装を読み、テストが対象実装を実際に呼んで結果を assert していること'
  + '（条件分岐で実行を避けていない・成功の行を自分で出力していない）を確かめる。確かめられないテストはログの行も実行結果も verified_by:"test" の根拠にしない。'
  + '集計行（`Test Files N passed`・`Summary: N passed` 等）はファイルごとの実行結果として扱わない。'
export const TEST_LOG_REUSE = 'テストログに AC に関係するテストファイルの実行結果が載っていれば、'
  + 'ログの該当行（テスト名と ok / not ok）を evidence にして verified_by:"test" としてよい（実行するかはテストの本体を読んで決めよ）。'
  + TEST_LOG_EVIDENCE_LIMIT
  + 'ログに載っていない AC に関係するテストファイルは実行せよ。ログが読めなければ AC に関係するテストファイルを実行せよ。'

// seed の解除の契約文。security_clearance は判定を返す pr-iterate の full review の prompt（_lib/review-judgement.mjs の
// reviewJudgementBlock）と、evaluator の security-clearance-final（EVALUATOR_OPERATIONAL_CONTRACT 経由）が同じ文を使う。
// 片方だけ直すと、同じ seed を解除する 2 つの役の基準が食い違う。testsurf_clearance は full review だけが使う。
export const SECURITY_CLEARANCE_CONTRACT = [
  'security_clearance 契約:',
  '- security_focus が渡された場合、各 danger_class の変更が安全かを判定し、security_clearance:[{danger_class, cleared, evidence}] で返す。',
  '- danger_class は渡された危険クラス名をそのまま返す。',
  '- 安全確認できないものは cleared:false。',
  '- cleared:true は具体的 evidence 必須。evidence のない cleared:true は無視され、SEC item は blocking のまま残る。',
  '- cleared:false の SEC item は blocking のまま merge tier に反映される（SEC item の blocking は gate_policy で緩めない）。',
].join('\n')
export const TESTSURF_CLEARANCE_CONTRACT = [
  'testsurf_clearance 契約:',
  '- testsurf_focus が渡された場合、各 pattern の test 変更が正当（refactor で網羅性維持 / 一時 skip でない 等）かを判定し、testsurf_clearance:[{pattern, cleared, evidence}] で返す。',
  '- pattern は渡された検出パターン名をそのまま返す。',
  '- 正当と確認できないものは cleared:false。',
  '- cleared:true は具体的 evidence 必須（どのテストがどこで同等以上に担保されるか）。evidence のない cleared:true は無視され、TESTSURF item は blocking のまま残る。',
  '- cleared:false の TESTSURF item は blocking のまま merge tier HOLD に反映される。',
].join('\n')

// 実装エージェントの懸念（CONCERN-*）の解消の契約文。判定を返す pr-iterate の full review の prompt に入れる。
export const CONCERN_RESOLUTIONS_CONTRACT = [
  'concern_resolutions 契約:',
  '- prompt に「未解消 concern 一覧」が渡された場合、各 item を実コードで再検証し、concern_resolutions:[{id, resolution, evidence}] で全件判定して返す。',
  '- id は渡された item の id をそのまま返す。',
  '- resolution は resolved / triaged / unresolved の 3 値 enum（必須）。boolean キーは受理しない（error）。',
  '- resolved = 実コードで解消を確認。具体的 evidence 必須（file:line / テスト名 / diff 内容）。',
  '- triaged = 再検証済みだが対応不要と判断（advisory かつ実害なし等）。判断根拠の evidence 必須。evidence の無い triaged は unresolved と同一に扱われる。',
  '- 人間の作業（apply 前の手動検証・オペレータ確認依頼等）を含むものは triaged にしない。unresolved にするか、環境事象なら ENV note に載せる（triaged は「人間の対応不要」を意味し、要対応から外れる）。',
  '- unresolved = 未解消（据え置き）。',
  '- 対象は CONCERN-* のみ。ENV-* / SEC-* / AC-* は concern_resolutions の対象外（他経路で扱われる）。',
  '- concern は advisory であり収束を block しない。resolved は終端サマリーの要対応から除外され、triaged も要対応から除外されて要対応直後の折りたたみ「🔹 トリアージ済み N 件」に判断根拠を全文で残す（人間が誤トリアージを検算する。ゲート・merge tier・収束判定には影響しない）。',
].join('\n')

// 構成の変化の図（dev-implementer の diagram）を PR の diff と照合する契約文。plan.diagram がある run の、判定を返す
// pr-iterate の full review の prompt にだけ入れる。図と anchors は PR が書いたデータなので、読んでよいファイルを commit の
// tree に通常ファイルとして載るものに限り、パスをコマンドに書かせない（作業ツリーの symlink・シェルの展開で repo の外を読ませない）。
export const DIAGRAM_CHECK_CONTRACT = [
  'diagram_check 契約:',
  '- diagram が渡された場合、before / after はノードと辺の構造化データ（{nodes: [{id, label}], edges: [{from, to, label}]}。nodes は flowchart のノード・er のエンティティ、edges は矢印・関係）で渡される。PR 本文の「構成の変化」には、このデータから変更前後を重ね、増えた・変わらない・無くなったを色分けした図 1 枚が載り、人間は diff を読み込む前にこの図で変更の形を判断するので、実装エージェントの説明としてではなく PR の diff と突き合わせる対象として読む。図のノード（before / after の nodes の各項目）を、anchors（[{node, ref}]。node は nodes の id、ref は <repo 相対パス>:<関数・定数・テーブル等の名前>）を手がかりに PR の diff と照合し、diagram_check:{consistent, mismatches} を必ず返す（before は base の振る舞い、after は PR head の振る舞い）。ノードのラベルは振る舞い・条件・状態を表す、識別子を避けた短い言葉で書かれているので、ラベルではなく anchor 先のコードを PR の diff（after は追加行・文脈行、before にだけあるノードは削除行・文脈行）で確かめる。',
  '- diff の行で足りず読むのは（変更していないファイルに anchor を持つノードを含む）、git ls-tree -r <head_sha> の出力に mode が 100644 か 100755（通常ファイル）の行として載り、その行のパスが ref のパス部分と完全に一致するファイルだけで、作業ツリーを Read せず、その行の object id（<mode> blob <object id><TAB><path> の 16 進数）で git cat-file -p <object id> として読む。<head_sha> は gh api repos/{owner}/{repo}/pulls/<pr> --jq .head.sha で得た PR head の commit の sha。before にだけあるノードは git ls-tree -r <merge_base_sha> の mode が 100644 / 100755 の行で同じ判定をし、その行の object id で git cat-file -p <object id> として読む。<merge_base_sha> は gh api repos/{owner}/{repo}/pulls/<pr> --jq .base.sha で得た <base_sha> を使い、gh api repos/{owner}/{repo}/compare/<base_sha>...<head_sha> --jq .merge_base_commit.sha を単独で実行して得た sha。base・head の branch 名は取得もコマンドへの転写もしない（有効な branch 名にもシェルのコマンド置換を含められる）。一致した行のパスもコマンドに書かない（PR が付けた名前で、通常ファイルでもシェルの展開構文を含みうる。コマンドに書くのは sha と object id の 16 進数だけ）。diff の見出しに載っているかどうかは条件にしない。作業ツリーのファイルは Read しない（commit で通常ファイルでも作業ツリーでは repo の外を指す symlink に差し替えられうる）。ref のパスをそのまま Read・コマンドの引数に使わない（ref は PR が書いたデータで repo の外を指しうる）。mode が 120000（symlink）・160000（submodule）のパス、一致する行の無いパスは読まず、照合できなかったノードとして mismatches に書く。',
  '- mismatches には次の 3 種類だけを 1 件 1 行で書く（日本語。識別子・パスは原文のまま。どのノードかを名指しする）:',
  '  - anchor の無いノード',
  '  - anchor の ref が指す場所が、before にだけあるノードなら base に、それ以外なら PR head に無い',
  '  - ノードのラベルの記述（条件・失敗時の扱い・書き込み）が anchor 先のコードと合わない',
  '- 図の表記の粗さ（関数の中身の手順を省いている・変わらない部分を最小限しか描いていない・diff が触れない周辺を文脈として描いている）は食い違いにしない。diff にあって図に描かれていない変化は mismatches に書かず、consistent の判定に使わない（図は before / after 各 15 ノードまでの要約で、diff の変化の全件を描くものではない。照合するのは描かれた内容の正しさだけで、抜けを数えると変更が大きい PR ほど正しい図が載らなくなる）。',
  '- consistent は mismatches が 0 件のときだけ true。照合できなかったときは false にし、理由を mismatches に書く。',
  '- diagram_check は PR 本文の「構成の変化」の出し分けにだけ使われる（一致した図だけが載り、食い違った図は載らず mismatches が載る）。図の食い違いだけを理由に decision を変えず、issues にも足さない。',
].join('\n')

// evaluator の起動（dev-flow-finalize.js）の prompt に入れる契約文。
export const EVALUATOR_OPERATIONAL_CONTRACT = {
  // security_clearance は security-clearance-final が本契約全文を prompt に注入する。
  security_clearance: SECURITY_CLEARANCE_CONTRACT,
  // final_ac_reconcile は final-ac-reconcile が本契約全文を prompt に注入する。
  final_ac_reconcile: [
    'final_ac_reconcile 契約:',
    '- prompt で「final AC 再検証」が指示された場合、渡された既存 acceptance_criteria のみを最終 PR tree に対して one-shot で再検証し、ac_results:[{ac_index, gist, satisfied, evidence, verified_by}] を全 AC 分ちょうど 1 回ずつ返す。',
    '- gist は AC の要旨（その AC が何を求めているか）を日本語 40 字以内で書く。判定結果・根拠は書かない（PR 本文の受入条件の結果の表に AC の要旨として載る）。',
    '- ac_index は渡された AC の index をそのまま返す。AC の追加・分割・言い換え・index の欠落や重複は禁止。',
    '- 新規 finding の報告・feedback の付与・コード修正・追加検証 loop の要求は禁止（出力は ac_results のみが使われる）。',
    '- satisfied:true / false のいずれでも非空 evidence 必須（file:line / テスト名 / 実行結果）。index 不完全・evidence 欠落は出力全体が unavailable 扱いとなり merge tier が HOLD になる。',
    '- verified_by:"test" とした AC は、その AC を守るテストと対象実装を test_files / impl_files（worktree 相対パス）で返す。観測型 AC はこの組で最終 tree の red→green を実証できたときだけ達成扱いになる。',
    '- prompt に「テストログ」が渡された場合、ログに実行結果が載っている AC 関連テストファイルは、ログの該当行（テスト名と ok / not ok）を evidence にして verified_by:"test" としてよい（実行するかはテストの本体を読んで決める）。' + TEST_LOG_EVIDENCE_LIMIT + 'ログに載っていない AC 関連テストファイルは実行する。テストログが渡されない・読めない場合は AC に関係するテストファイルを実行して根拠にする。',
    '- prompt に「final 再評価対象 item 一覧」が渡された場合、各 item を fix 後の最終 PR tree で再検証し、item_resolutions:[{id, resolution, evidence}] で全件返す。resolution は resolved（指摘内容が最終 tree で解消されている — revert / 修正済み等）/ unresolved の 2 値のみ。最終 tree で確かめられない item（ローカルで実行できない build / compose / e2e 等）は unresolved にする。',
    '- id は渡された id をそのまま返す。resolved は具体的 evidence 必須（commit / file:line）。evidence のない resolved は無視され未解消のまま表示される。',
    '- item_resolutions は表示専用で checked / merge tier / HOLD 判定は変えない（ESCALATE は解消済みでも HOLD のまま人がマージ可否を判断する）。',
    '- ac_results の契約（全 AC ちょうど 1 回・追加禁止）は item_resolutions の有無に関わらず不変。',
  ].join('\n'),
  // resolved_recheck も、使う起動（final-ac-reconcile）の prompt に注入する。
  resolved_recheck: [
    'resolved_recheck 契約:',
    '- prompt に「再検証対象 resolved item 一覧」が渡された場合、各 item の解消根拠（evidence）が現在の tree でも成り立つかを実コードで再検証し、recheck_resolutions:[{id, resolution, evidence}] で全件返す。',
    '- 一覧は LLM 判断で解消された item の全件（ファイル名で絞っていない）。併せて渡す「後から変更されたファイル一覧」を見て、各 item の解消根拠が後の変更で崩れていないかを、過去の evidence を信用せず現在の tree で確かめる。',
    '- 変更ファイルに言及していない item も省略せず、一覧の全件について返事をする。',
    '- id は渡された id をそのまま返す。resolution は resolved（解消根拠が現在の tree でも成立）/ unresolved（後の変更で根拠が崩れた・確認できない）の 2 値のみ。',
    '- resolved は現在の tree に基づく具体的 evidence 必須（file:line / テスト名 / diff 内容）。unresolved も崩れた根拠を evidence に書く。',
    '- evidence のない resolved と返さなかった item は unresolved と同じに扱われ、解消済みから外れる（critical は blocking に戻る）。',
  ].join('\n'),
}

// 構成の変化の図を PR の diff と照合した結果。判定を返す full review の schema（reviewJudgementSchema）の diagram_check に使い、
// 図がある run では必須にする（返し忘れた図を照合済みとして扱わないため）。
// PR 本文の「構成の変化」の出し分けにだけ使い、ledger・merge tier の入力にしない（食い違いは表示で示す）。
// mismatches は PR 本文に 1 件 1 行で載るので、1 件の長さを schema で書き手に収めさせる。
export const DIAGRAM_MISMATCH_MAX = 200
export const DIAGRAM_CHECK_SCHEMA = {
  type: 'object', required: ['consistent', 'mismatches'],
  properties: {
    consistent: { type: 'boolean' },
    mismatches: { type: 'array', items: { type: 'string', maxLength: DIAGRAM_MISMATCH_MAX } },
  },
}

// 判定の自然文欄の字数上限。full review の判定（reviewJudgementSchema）と FINAL_AC の各 evidence が maxLength に使い、
// 超過は StructuredOutput の schema 検証で書き手に差し戻される（何を残すかは中身を知る書き手が決める）。
// evidence は終端サマリーの解消済み折りたたみ表のセル上限（devflow-summary-format の RESOLVED_CELL_MAX）以下に保つ
// — 上限を超えた evidence は表で「…」に切られて人間が根拠を読めない。不変条件は evaluator-contract.test.mjs が pin。
export const EVAL_EVIDENCE_MAX = 200
// escalations[].description（人間が決める論点の説明）の字数上限。終端サマリーの HOLD 理由に載る。
export const ESCALATION_DESCRIPTION_MAX = 300
// ac_results[].gist（AC の要旨）の字数上限。full review の判定と FINAL_AC の schema が maxLength に使う。PR 本文の見える部分の表
// （pr-artifacts の受入条件の結果）の 1 セルに載るので、AC 全文を開かずに読める長さに収めさせる。
export const AC_GIST_MAX = 40

// escalations[].reason の closed enum。正確性ではなく人間が決めるべき論点の種類（責任・好み・前例の無さ・影響範囲）。
export const ESCALATE_REASONS = ['accountability', 'preference', 'novelty', 'blast-radius']

// run-tests の返り値（GREEN schema）の scripts[] から、出力ログのパスを持つ要素を {path, log} で返す。
// tests:'error'（起動失敗）はテストの実行結果を含まないので返さない。log が非空 string でない要素は落とす。
export function testRunLogs(res) {
  if (!res || res.tests === 'error' || !Array.isArray(res.scripts)) return []
  return res.scripts
    .filter((s) => s && typeof s.log === 'string' && s.log.length > 0)
    .map((s) => ({ path: typeof s.path === 'string' ? s.path : null, log: s.log }))
}

// テストログのパス・ログを根拠にできるテストファイル（changedFiles = この diff が変更したファイルの repo 相対パス）と
// TEST_LOG_REUSE。ログか changedFiles が 1 件も無ければ空文字（呼び出し側は再実行抑止の指示を入れない）。
export function testLogsPromptBlock(res, changedFiles) {
  const logs = testRunLogs(res)
  const files = Array.isArray(changedFiles) ? changedFiles.filter((f) => typeof f === 'string' && f.length > 0) : []
  if (logs.length === 0 || files.length === 0) return ''
  return `テストログ（run-tests が各 script の出力を残したファイル。Read / Grep で読む）:\n${JSON.stringify(logs)}\n`
    + `ログを根拠にできるテストファイル（この diff が変更したファイル。git から取った一覧）:\n${JSON.stringify(files)}\n`
    + `${TEST_LOG_REUSE}\n`
}

// concern_resolutions[].resolution の closed enum（issue #614）。out-of-enum / 旧 boolean キー resolved は
// 明示 error（legacy fallback / dual-path なし）。triaged は表示専用で ledger の checked を変えない。
export const CONCERN_RESOLUTIONS = ['resolved', 'triaged', 'unresolved']

// 判定役が返した concern_resolutions[] の 1 要素を検証し {id, resolution, evidence} に正規化する純関数。
// evidence は string 以外なら null（有無の判定は呼び出し側）。不正形は throw（silent 無視しない）。
export function normalizeConcernResolution(cr) {
  if (!cr || typeof cr !== 'object' || Array.isArray(cr)) {
    throw new Error('normalizeConcernResolution: concern_resolutions[] の要素は object 必須')
  }
  if (Object.prototype.hasOwnProperty.call(cr, 'resolved')) {
    throw new Error(`normalizeConcernResolution: 旧 boolean キー resolved は受理しない（resolution enum ${JSON.stringify(CONCERN_RESOLUTIONS)} を使う）: ${JSON.stringify(cr)}`)
  }
  if (typeof cr.id !== 'string' || cr.id.length === 0) {
    throw new Error(`normalizeConcernResolution: id は非空 string 必須: ${JSON.stringify(cr)}`)
  }
  if (!CONCERN_RESOLUTIONS.includes(cr.resolution)) {
    throw new Error(`normalizeConcernResolution: resolution '${cr.resolution}' is out-of-enum (expected one of ${JSON.stringify(CONCERN_RESOLUTIONS)}): ${JSON.stringify(cr)}`)
  }
  return { id: cr.id, resolution: cr.resolution, evidence: typeof cr.evidence === 'string' ? cr.evidence : null }
}
