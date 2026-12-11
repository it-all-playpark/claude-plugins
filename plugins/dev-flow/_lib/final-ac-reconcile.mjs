// dev-flow Final AC reconcile: review の判定を最終 tree の受入条件の判定に使えない run で、Setup 末尾の analyze ゲートで
// freeze した既存 AC を最終 PR tree に対して one-shot で判定するための決定論 helper 群（skip/run 判定 + ac_results
// 完全性検証）。判断（evaluator の起動・prompt 構築・agent 呼び出し）は workflow 側が担い、本ファイルは pure 関数のみを提供する。
//
// INLINE COPY POLICY: workflow から参照される最上位宣言だけが tools/sync-inlines.mjs --write で inline 生成される。
// 直接 workflow 側を編集しない。一致は _lib/workflow-inlines.sync.test.mjs が検証する。

// Final AC reconcile（evaluator の final-ac-reconcile）を実行すべきかを判定する純粋関数。
//
// 判定順（最初に該当した reason を返す）:
//   1. reviewJudged === true      → review_judged（review の判定を最終 tree の判定に使える。evaluator を起動しない）
//   2. acCount が正整数でない     → no_ac（AC 0 件で agent を起動しない）
//   3. testsAvailable !== true    → final_test_unavailable（最終 tree のテスト結果が無い — 同期・全件テストの失敗、起動失敗）
//   4. testsGreen === false       → final_test_red（red の tree の AC を判定しない。red 自体が HOLD 理由になる）
//   5. それ以外（true または null=no_tests） → run:true
// testsAvailable / testsGreen は最終 tree のテスト結果（tree が変わった run は test#final、変わっていない run は Validate）。
export function shouldRunFinalAcReconcile({ reviewJudged, acCount, testsAvailable, testsGreen }) {
  if (reviewJudged === true) {
    return { run: false, reason: 'review_judged' };
  }
  if (!(Number.isInteger(acCount) && acCount > 0)) {
    return { run: false, reason: 'no_ac' };
  }
  if (testsAvailable !== true) {
    return { run: false, reason: 'final_test_unavailable' };
  }
  if (testsGreen === false) {
    return { run: false, reason: 'final_test_red' };
  }
  return { run: true, reason: 'ok' };
}

// Final AC reconcile agent の出力（ac_results 配列）を fail-closed で検証する純粋関数。
// 入力を mutate しない。
//
// 検証規則（最初に落ちた規則の reason を返す）:
//   (a) acCount が 1 以上の整数でない       → invalid_ac_count
//   (b) acResults が配列でない              → not_array
//   (c) acResults.length !== acCount        → count_mismatch
//   (d) 各要素が object でない/null         → invalid_item
//   (e) ac_index が非整数/範囲外            → index_out_of_range
//   (f) ac_index 重複                       → index_duplicate
//   (g) satisfied が boolean でない         → invalid_satisfied
//   (h) evidence が非空文字列でない         → empty_evidence
//
// 成功時は ac_index 昇順に sort した shallow copy 配列と、satisfied!==true の
// ac_index 昇順配列（unsatisfiedIndexes）を返す。
export function validateFinalAcResults(acResults, acCount) {
  if (!(Number.isInteger(acCount) && acCount >= 1)) {
    return { ok: false, reason: 'invalid_ac_count' };
  }
  if (!Array.isArray(acResults)) {
    return { ok: false, reason: 'not_array' };
  }
  if (acResults.length !== acCount) {
    return { ok: false, reason: 'count_mismatch' };
  }

  const seenIndexes = new Set();
  for (const item of acResults) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: 'invalid_item' };
    }
    const { ac_index: acIndex, satisfied, evidence } = item;
    if (!(Number.isInteger(acIndex) && acIndex >= 0 && acIndex < acCount)) {
      return { ok: false, reason: 'index_out_of_range' };
    }
    if (seenIndexes.has(acIndex)) {
      return { ok: false, reason: 'index_duplicate' };
    }
    seenIndexes.add(acIndex);
    if (typeof satisfied !== 'boolean') {
      return { ok: false, reason: 'invalid_satisfied' };
    }
    if (typeof evidence !== 'string' || evidence.trim().length === 0) {
      return { ok: false, reason: 'empty_evidence' };
    }
  }

  const results = acResults
    .map((item) => ({ ...item }))
    .sort((a, b) => a.ac_index - b.ac_index);
  const unsatisfiedIndexes = results
    .filter((item) => item.satisfied !== true)
    .map((item) => item.ac_index);

  return { ok: true, results, unsatisfiedIndexes };
}

// 最終 tree で redgreen-verify（label 'redgreen-final'）にかける ac_results 要素を返す純粋関数。入力を mutate しない。
//
// test で確かめたと返した AC は、テストが実装なしで落ちて実装ありで通ること（red→green）を決定論で実証できたときだけ
// deterministic に昇格する。観測型 AC はこの実証でしか達成扱いにしない（判定役のコード読みで観測型 AC を達成扱いにしない）。
//
// 対象（全条件を満たす要素。入力の順を保つ）:
//   - ac_index が整数で ciIndexes に含まれない（ci の AC は CI の結果で決める）
//   - provenIndexes に含まれない（昇格済みの AC は再実行しない）
//   - satisfied === true・verified_by === 'test'・test_files / impl_files が空でない配列
export function finalRedgreenTargets({ results, provenIndexes, ciIndexes }) {
  const proven = Array.isArray(provenIndexes) ? provenIndexes : [];
  const ci = Array.isArray(ciIndexes) ? ciIndexes : [];
  return (Array.isArray(results) ? results : []).filter((r) => r
    && Number.isInteger(r.ac_index) && !ci.includes(r.ac_index)
    && !proven.includes(r.ac_index)
    && r.satisfied === true && r.verified_by === 'test'
    && Array.isArray(r.test_files) && r.test_files.length > 0
    && Array.isArray(r.impl_files) && r.impl_files.length > 0);
}

// goal-ledger item の final_resolution の 2 値 enum（issue #658）。PR の CI に委ねたことを解消扱いにする値は
// 持たない — PR の CI は PR 自身が書き換えられ、検証を走らせた証拠にならない。
export const FINAL_ITEM_RESOLUTIONS = ['resolved', 'unresolved'];

// Final AC reconcile evaluator が返す item_resolutions[]（ESCALATE / advisory item の「最終 tree
// での再評価結果」）を fail-open で要素ごとに検証する純粋関数。入力を mutate しない。
//
// ac_results（validateFinalAcResults）は fail-closed（1 件でも不正なら全体 unavailable）だが、
// item_resolutions は表示専用（ledger の checked / merge tier / HOLD 判定を変えない）のため、
// 不正な要素だけを reject して有効な要素は採用する fail-open にする。表示のための任意情報が
// 1 件不正なだけで再評価結果全体を捨てる理由がない。
//
// 返り値 { accepted: Array<{id, resolution, evidence}>, rejected: Array<{index, reason}> }
// accepted は入力順。
export function validateFinalItemResolutions(resolutions, targetIds) {
  if (resolutions === null || resolutions === undefined) {
    return { accepted: [], rejected: [] };
  }
  if (!Array.isArray(resolutions)) {
    return { accepted: [], rejected: [{ index: -1, reason: 'not_array' }] };
  }

  const accepted = [];
  const rejected = [];
  const seenIds = new Set();

  resolutions.forEach((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      rejected.push({ index, reason: 'invalid_item' });
      return;
    }
    const { id, resolution, evidence } = item;
    if (typeof id !== 'string' || !targetIds.includes(id)) {
      rejected.push({ index, reason: 'unknown_id' });
      return;
    }
    if (seenIds.has(id)) {
      rejected.push({ index, reason: 'duplicate_id' });
      return;
    }
    seenIds.add(id);
    if (!FINAL_ITEM_RESOLUTIONS.includes(resolution)) {
      rejected.push({ index, reason: 'invalid_resolution' });
      return;
    }
    const hasEvidence = typeof evidence === 'string' && evidence.trim().length > 0;
    if (resolution === 'resolved' && !hasEvidence) {
      rejected.push({ index, reason: 'empty_evidence' });
      return;
    }
    accepted.push({ id, resolution, evidence: hasEvidence ? evidence : null });
  });

  return { accepted, rejected };
}
