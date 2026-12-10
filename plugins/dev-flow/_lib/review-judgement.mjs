// review-judgement: dev-flow から起動した pr-iterate の full review に、受入条件ごとの判定（ac_results）と
// SEC / TESTSURF seed の解除（security_clearance / testsurf_clearance）も返させるための、入力の検証・schema・prompt ブロック・
// 返り値の取り出し。I/O なし、gh なし、Date.now() 非決定性なし。
//
// INLINE COPY POLICY: workflow から参照される最上位宣言だけが tools/sync-inlines.mjs --write で inline 生成される。
// 直接 workflow 側を編集しない。一致は _lib/workflow-inlines.sync.test.mjs が検証する。
//
// なぜ review に判定を返させるか: review の指摘は pr-fixer が直す。判定役が review ⇄ fix の外にいると、判定役だけが見つけた
// 未達は直されずに人へ返るだけになる。review が判定すれば、未達は同じ round の issues として fix に回る。
//
// full review の round にだけ入れる: delta / remerge の round は PR 全体を読まないので、全 AC の判定と seed の解除を返せない。
// 単体起動（/pr-iterate <pr>）は issue の文脈も seed も持たないので args.judgement を渡さず、ブロックは空文字になる。
//
// ac_index は req.acceptance_criteria の 0 始まりの位置で、一覧の値をそのまま返させる。acceptanceCriteriaBlock の番号（空要素を
// 除いて 1 から振る）から引き直させると、空要素のある issue で 1 つずれた AC に判定が付く。
//
// 判定の項目は schema で required にしない: 欠けた判定を理由に review の応答そのものを契約違反にすると、review ⇄ fix が
// review_contract_error で終わる。欠け・不正は判定を使う側が扱う。

function reviewJudgementArrayArg(raw, key) {
  if (!Array.isArray(raw[key])) {
    throw new Error(`pr-iterate: args.judgement.${key} は array が必須（受信: ${JSON.stringify(raw[key])}）`);
  }
  return raw[key];
}

/**
 * args.judgement を検証して、判定の入力に直す。
 *
 * @param {unknown} raw - args.judgement。未指定（null / undefined）は判定を求めない run。
 * @param {unknown} acceptanceCriteria - args.acceptance_criteria（req.acceptance_criteria と同じ並び）。
 * @returns {null | {items: Array<{ac_index: number, text: string, actor: string, observational: boolean}>,
 *   securityFocus: unknown[], testsurfFocus: unknown[], testDiscoveryNote: string}}
 * @throws 形が不正なとき（legacy fallback や他形式の受理はしない）。
 */
export function reviewJudgementRequest(raw, acceptanceCriteria) {
  if (raw == null) return null;
  // 関数の中に置く: pr-iterate.js は args の正規化（script の先頭）でこの関数を呼ぶ。最上位の const にすると、inline 区間が
  // 呼び出しより後ろにあるので初期化前の参照になる（関数宣言は巻き上がるが const は巻き上がらない）。
  const actorEnum = ['agent', 'human', 'ci'];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`pr-iterate: args.judgement は object が必須（受信: ${JSON.stringify(raw)}）`);
  }
  const actors = reviewJudgementArrayArg(raw, 'ac_actors');
  const observational = reviewJudgementArrayArg(raw, 'ac_observational');
  const securityFocus = reviewJudgementArrayArg(raw, 'security_focus');
  const testsurfFocus = reviewJudgementArrayArg(raw, 'testsurf_focus');
  if (typeof raw.test_discovery_note !== 'string') {
    throw new Error(`pr-iterate: args.judgement.test_discovery_note は string が必須（受信: ${JSON.stringify(raw.test_discovery_note)}）`);
  }
  const criteria = Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [];
  if (actors.length !== criteria.length || observational.length !== criteria.length) {
    throw new Error('pr-iterate: args.judgement.ac_actors / ac_observational は args.acceptance_criteria と同じ長さが必須'
      + `（AC ${criteria.length} 件 / ac_actors ${actors.length} 件 / ac_observational ${observational.length} 件）`);
  }
  const items = criteria.map((text, i) => {
    if (!actorEnum.includes(actors[i])) {
      throw new Error(`pr-iterate: args.judgement.ac_actors[${i}] は ${actorEnum.join(' / ')} のいずれか（受信: ${JSON.stringify(actors[i])}）`);
    }
    return { ac_index: i, text: typeof text === 'string' ? text.trim() : '', actor: actors[i], observational: observational[i] === true };
  });
  return { items, securityFocus, testsurfFocus, testDiscoveryNote: raw.test_discovery_note };
}

// ci の AC は PR の CI の check が判定するので、review には判定させない。空の要素は判定の対象が無い。
function reviewJudgementTargets(request) {
  return request.items.filter((it) => it.actor !== 'ci' && it.text !== '');
}

/**
 * REVIEW schema に足す判定の項目。長さの上限は呼び出し側が持つ定数（evaluator の出力と同じ値）を渡す。
 *
 * @param {{gistMax: number, evidenceMax: number}} limits
 * @returns {Record<string, object>} REVIEW.properties へ展開する項目。
 */
export function reviewJudgementSchemaProperties({ gistMax, evidenceMax }) {
  return {
    ac_results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['ac_index', 'satisfied', 'gist'],
        properties: {
          ac_index: { type: 'number' },
          gist: { type: 'string', maxLength: gistMax },
          satisfied: { type: 'boolean' },
          evidence: { type: 'string', maxLength: evidenceMax },
          verified_by: { type: 'string', enum: ['test', 'inspection'] },
          test_files: { type: 'array', items: { type: 'string' } },
          impl_files: { type: 'array', items: { type: 'string' } },
          unreachable_env: { type: 'boolean' },
        },
      },
    },
    security_clearance: {
      type: 'array',
      items: {
        type: 'object',
        required: ['danger_class', 'cleared'],
        properties: {
          danger_class: { type: 'string' },
          cleared: { type: 'boolean' },
          evidence: { type: 'string', maxLength: evidenceMax },
        },
      },
    },
    testsurf_clearance: {
      type: 'array',
      items: {
        type: 'object',
        required: ['pattern', 'cleared'],
        properties: {
          pattern: { type: 'string' },
          cleared: { type: 'boolean' },
          evidence: { type: 'string', maxLength: evidenceMax },
        },
      },
    },
  };
}

/**
 * full review の prompt に足す、判定の依頼ブロックを組み立てる純粋関数。
 *
 * @param {{request: ReturnType<typeof reviewJudgementRequest>, scope: string, gistMax: number,
 *   contracts: {security_clearance: string, testsurf_clearance: string}}} input
 *   scope は round の review scope（'full' のときだけ入れる）。contracts は seed の解除の契約文（evaluator-contract と同じ文）。
 * @returns {string} prompt へ連結するブロック（末尾改行つき）。判定を求めない round は空文字。
 */
export function reviewJudgementBlock({ request, scope, gistMax, contracts }) {
  if (request == null || scope !== 'full') return '';
  const targets = reviewJudgementTargets(request);
  let block = '';
  if (targets.length > 0) {
    block += '受入条件ごとの判定（ac_results）: 下の一覧の全件を、issues とは別に判定して返せ。ac_index は一覧の値をそのまま返す'
      + '（actor は agent: worktree 内で満たせる / human: 人手・staging・本番など worktree の外の作業が要る）。\n'
      + `${JSON.stringify(targets)}\n`
      + `- 各件に satisfied・gist（その AC が何を求めているかの要旨を日本語 ${gistMax} 字以内。識別子・パスは原文のまま。判定結果や根拠は書かない）・`
      + 'evidence（file:line・テスト名）を返す。根拠は PR の title・body の記述ではなく、実 diff・実コード・実行したテストに置く。\n'
      + '- verified_by: テストで実証できるなら "test"、コードを読んでしか判断できないなら "inspection"。"test" のときは test_files / impl_files'
      + '（その AC を守るテストと対象実装。worktree 相対パス）を挙げる。red→green の証明は呼び出し側が別に行うので、申告だけでよい。\n'
      + '- observational が true の AC（実行して出力・記録を観測しないと確かめられない）は、verified_by:"test" と test_files / impl_files を'
      + '挙げたときだけ達成として扱われる。\n'
      + '- 未達の理由が実装ではなく実行環境（DB コンテナ・ブラウザ等が sandbox 内で動かず、ここでは確かめられない。コード上に未達の根拠が無い）'
      + 'なら unreachable_env:true を付ける。\n'
      + '- 修正に回るのは issues に載った指摘だけである。actor が agent の AC を satisfied:false（unreachable_env:true を除く）にしたときは、'
      + 'その未達を issues にも載せよ。\n'
      + request.testDiscoveryNote;
  }
  if (request.securityFocus.length > 0) {
    block += `security_focus（danger-grep が realized diff で検出した危険クラス）:\n${JSON.stringify(request.securityFocus)}\n`
      + `${contracts.security_clearance}\n`;
  }
  if (request.testsurfFocus.length > 0) {
    block += 'testsurf_focus（決定論 test-weakening 検出。test-surface 縮小の疑い — 正当な refactor なら evidence 付きで clear せよ）:\n'
      + `${JSON.stringify(request.testsurfFocus)}\n`
      + `${contracts.testsurf_clearance}\n`;
  }
  return block;
}

/**
 * full review の応答から判定を取り出す。
 *
 * @param {{review: unknown, iteration: number, headSha: unknown}} input - headSha はその review が見た PR head（取れなければ null）。
 * @returns {{iteration: number, head_sha: string|null, ac_results: unknown[], security_clearance: unknown[], testsurf_clearance: unknown[]}}
 *   review が返さなかった項目は空配列（判定が欠けたことは、使う側が件数で分かる）。
 */
export function reviewJudgementOf({ review, iteration, headSha }) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    iteration,
    head_sha: typeof headSha === 'string' && headSha.trim() !== '' ? headSha.trim() : null,
    ac_results: arr(review?.ac_results),
    security_clearance: arr(review?.security_clearance),
    testsurf_clearance: arr(review?.testsurf_clearance),
  };
}

/**
 * 判定を log に出す 1 行（何件の判定が返り、いくつが未達・未解除か）。
 *
 * @param {{judgement: ReturnType<typeof reviewJudgementOf>, request: NonNullable<ReturnType<typeof reviewJudgementRequest>>}} input
 * @returns {string}
 */
export function reviewJudgementLogLine({ judgement, request }) {
  const targets = reviewJudgementTargets(request).length;
  const unsatisfied = judgement.ac_results.filter((r) => r?.satisfied === false).length;
  const cleared = (list) => list.filter((c) => c?.cleared === true).length;
  return `review#${judgement.iteration} の判定（記録のみ）: AC ${judgement.ac_results.length}/${targets} 件（未達 ${unsatisfied}）・`
    + `security 解除 ${cleared(judgement.security_clearance)}/${request.securityFocus.length}・`
    + `testsurf 解除 ${cleared(judgement.testsurf_clearance)}/${request.testsurfFocus.length}`;
}
