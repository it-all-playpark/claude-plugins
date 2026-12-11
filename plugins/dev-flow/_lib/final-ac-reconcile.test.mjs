import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  shouldRunFinalAcReconcile,
  validateFinalAcResults,
  FINAL_ITEM_RESOLUTIONS,
  validateFinalItemResolutions,
  finalRedgreenTargets,
} from './final-ac-reconcile.mjs';

// ---- (2) shouldRunFinalAcReconcile ----
// 入力は「review の判定を最終 tree の判定に使えるか」と最終 tree のテスト結果（tree が変わった run は test#final、
// 変わっていない run は Validate）だけ。shape・経路（lite / full）・fix の件数は入力に無い。

const RUN_INPUT = { reviewJudged: false, acCount: 2, testsAvailable: true, testsGreen: true };

test('shouldRunFinalAcReconcile: review の判定を使える run → review_judged（evaluator を起動しない）', () => {
  assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, reviewJudged: true }), { run: false, reason: 'review_judged' });
  // AC 0 件・テスト結果なしより先に判定する（review が判定した run の理由を no_ac / final_test_* にしない）
  assert.deepEqual(shouldRunFinalAcReconcile({ reviewJudged: true, acCount: 0, testsAvailable: false, testsGreen: false }), { run: false, reason: 'review_judged' });
});

test('shouldRunFinalAcReconcile: reviewJudged が true 以外（false / null / 欠落）は review の判定を使わない', () => {
  for (const reviewJudged of [false, null, undefined, 'true', 1]) {
    assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, reviewJudged }), { run: true, reason: 'ok' }, String(reviewJudged));
  }
});

test('shouldRunFinalAcReconcile: acCount が正整数でない（0 / 非整数 / 負数 / 欠落）→ no_ac', () => {
  for (const acCount of [0, 1.5, -1, null, undefined, '2']) {
    assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, acCount }), { run: false, reason: 'no_ac' }, String(acCount));
  }
});

test('shouldRunFinalAcReconcile: 最終 tree のテスト結果が無い（testsAvailable が true 以外）→ testsGreen に依らず final_test_unavailable', () => {
  for (const testsAvailable of [false, null, undefined]) {
    for (const testsGreen of [true, null, false]) {
      assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, testsAvailable, testsGreen }), { run: false, reason: 'final_test_unavailable' }, `${testsAvailable} / ${testsGreen}`);
    }
  }
});

test('shouldRunFinalAcReconcile: testsGreen=false → final_test_red（red の tree の AC を判定しない）', () => {
  assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, testsGreen: false }), { run: false, reason: 'final_test_red' });
});

test('shouldRunFinalAcReconcile: testsGreen が true / null（no_tests）→ run:true', () => {
  assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, testsGreen: true }), { run: true, reason: 'ok' });
  assert.deepEqual(shouldRunFinalAcReconcile({ ...RUN_INPUT, testsGreen: null }), { run: true, reason: 'ok' });
});

// ---- (3) validateFinalAcResults ----

test('validateFinalAcResults: 正常 2 件（順不同入力が sort されて返る + unsatisfiedIndexes 抽出）', () => {
  const input = [
    { ac_index: 1, satisfied: false, evidence: 'not satisfied' },
    { ac_index: 0, satisfied: true, evidence: 'satisfied fully' },
  ];
  const result = validateFinalAcResults(input, 2);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results, [
    { ac_index: 0, satisfied: true, evidence: 'satisfied fully' },
    { ac_index: 1, satisfied: false, evidence: 'not satisfied' },
  ]);
  assert.deepEqual(result.unsatisfiedIndexes, [1]);
});

test('validateFinalAcResults: 入力配列を mutate しない', () => {
  const input = [
    { ac_index: 1, satisfied: false, evidence: 'not satisfied' },
    { ac_index: 0, satisfied: true, evidence: 'satisfied fully' },
  ];
  const inputCopy = JSON.parse(JSON.stringify(input));
  validateFinalAcResults(input, 2);
  assert.deepEqual(input, inputCopy);
});

test('validateFinalAcResults: acResults=null → not_array', () => {
  const result = validateFinalAcResults(null, 2);
  assert.deepEqual(result, { ok: false, reason: 'not_array' });
});

test('validateFinalAcResults: acResults がオブジェクト → not_array', () => {
  const result = validateFinalAcResults({}, 2);
  assert.deepEqual(result, { ok: false, reason: 'not_array' });
});

test('validateFinalAcResults: 件数不足 → count_mismatch', () => {
  const result = validateFinalAcResults(
    [{ ac_index: 0, satisfied: true, evidence: 'ok' }],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'count_mismatch' });
});

test('validateFinalAcResults: 件数過剰 → count_mismatch', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: 'ok' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
      { ac_index: 2, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'count_mismatch' });
});

test('validateFinalAcResults: 要素が object でない → invalid_item', () => {
  const result = validateFinalAcResults(['not-an-object', { ac_index: 1, satisfied: true, evidence: 'ok' }], 2);
  assert.deepEqual(result, { ok: false, reason: 'invalid_item' });
});

test('validateFinalAcResults: 要素が null → invalid_item', () => {
  const result = validateFinalAcResults([null, { ac_index: 1, satisfied: true, evidence: 'ok' }], 2);
  assert.deepEqual(result, { ok: false, reason: 'invalid_item' });
});

test('validateFinalAcResults: ac_index が非整数 → index_out_of_range', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0.5, satisfied: true, evidence: 'ok' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'index_out_of_range' });
});

test('validateFinalAcResults: ac_index が負数 → index_out_of_range', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: -1, satisfied: true, evidence: 'ok' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'index_out_of_range' });
});

test('validateFinalAcResults: ac_index が acCount 以上 → index_out_of_range', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: 'ok' },
      { ac_index: 2, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'index_out_of_range' });
});

test('validateFinalAcResults: ac_index 重複 → index_duplicate', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: 'ok' },
      { ac_index: 0, satisfied: false, evidence: 'dup' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'index_duplicate' });
});

test('validateFinalAcResults: satisfied 欠落 → invalid_satisfied', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, evidence: 'ok' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'invalid_satisfied' });
});

test('validateFinalAcResults: satisfied が boolean でない → invalid_satisfied', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: 'true', evidence: 'ok' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'invalid_satisfied' });
});

test('validateFinalAcResults: evidence 空文字 → empty_evidence', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: '' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'empty_evidence' });
});

test('validateFinalAcResults: evidence 空白のみ → empty_evidence', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: '   ' },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'empty_evidence' });
});

test('validateFinalAcResults: evidence 欠落（非string）→ empty_evidence', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: false },
      { ac_index: 1, satisfied: true, evidence: 'ok' },
    ],
    2,
  );
  assert.deepEqual(result, { ok: false, reason: 'empty_evidence' });
});

test('validateFinalAcResults: satisfied=false でも evidence 必須（空だと empty_evidence）', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: false, evidence: '' },
    ],
    1,
  );
  assert.deepEqual(result, { ok: false, reason: 'empty_evidence' });
});

test('validateFinalAcResults: acCount=0 → invalid_ac_count', () => {
  const result = validateFinalAcResults([], 0);
  assert.deepEqual(result, { ok: false, reason: 'invalid_ac_count' });
});

test('validateFinalAcResults: acCount が非整数 → invalid_ac_count', () => {
  const result = validateFinalAcResults(
    [{ ac_index: 0, satisfied: true, evidence: 'ok' }],
    1.5,
  );
  assert.deepEqual(result, { ok: false, reason: 'invalid_ac_count' });
});

test('validateFinalAcResults: acCount が負数 → invalid_ac_count', () => {
  const result = validateFinalAcResults([], -1);
  assert.deepEqual(result, { ok: false, reason: 'invalid_ac_count' });
});

test('validateFinalAcResults: 全件 satisfied:true → unsatisfiedIndexes は空配列', () => {
  const result = validateFinalAcResults(
    [
      { ac_index: 0, satisfied: true, evidence: 'a' },
      { ac_index: 1, satisfied: true, evidence: 'b' },
      { ac_index: 2, satisfied: true, evidence: 'c' },
    ],
    3,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.unsatisfiedIndexes, []);
});

// ---- (4) FINAL_ITEM_RESOLUTIONS / validateFinalItemResolutions (issue #658) ----

test('FINAL_ITEM_RESOLUTIONS は resolved/unresolved の 2 値配列', () => {
  assert.deepEqual(FINAL_ITEM_RESOLUTIONS, ['resolved', 'unresolved']);
});

test('validateFinalItemResolutions: null 入力 → accepted:[] rejected:[]', () => {
  assert.deepEqual(validateFinalItemResolutions(null, ['A']), { accepted: [], rejected: [] });
});
test('validateFinalItemResolutions: undefined 入力 → accepted:[] rejected:[]', () => {
  assert.deepEqual(validateFinalItemResolutions(undefined, ['A']), { accepted: [], rejected: [] });
});
test('validateFinalItemResolutions: 配列でない → not_array', () => {
  assert.deepEqual(validateFinalItemResolutions({ id: 'A' }, ['A']), {
    accepted: [],
    rejected: [{ index: -1, reason: 'not_array' }],
  });
});
test('validateFinalItemResolutions: 要素が object でない → invalid_item', () => {
  const result = validateFinalItemResolutions(['not-an-object'], ['A']);
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'invalid_item' }] });
});
test('validateFinalItemResolutions: 要素が null → invalid_item', () => {
  const result = validateFinalItemResolutions([null], ['A']);
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'invalid_item' }] });
});
test('validateFinalItemResolutions: 要素が配列 → invalid_item', () => {
  const result = validateFinalItemResolutions([['A', 'resolved', 'e']], ['A']);
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'invalid_item' }] });
});
test('validateFinalItemResolutions: 未知 id → unknown_id', () => {
  const result = validateFinalItemResolutions(
    [{ id: 'ESCALATE-9', resolution: 'resolved', evidence: 'commit abc' }],
    ['ESCALATE-1'],
  );
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'unknown_id' }] });
});
test('validateFinalItemResolutions: 同 id 2 回目以降 → duplicate_id', () => {
  const result = validateFinalItemResolutions(
    [
      { id: 'ESCALATE-1', resolution: 'resolved', evidence: 'commit abc' },
      { id: 'ESCALATE-1', resolution: 'unresolved', evidence: null },
    ],
    ['ESCALATE-1'],
  );
  assert.deepEqual(result.accepted, [{ id: 'ESCALATE-1', resolution: 'resolved', evidence: 'commit abc' }]);
  assert.deepEqual(result.rejected, [{ index: 1, reason: 'duplicate_id' }]);
});
test('validateFinalItemResolutions: enum 外 resolution（撤去した ci_delegated を含む）→ invalid_resolution', () => {
  for (const resolution of ['partially', 'ci_delegated']) {
    const result = validateFinalItemResolutions(
      [{ id: 'A', resolution, evidence: 'PR CI の e2e check' }],
      ['A'],
    );
    assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'invalid_resolution' }] }, resolution);
  }
});
test('validateFinalItemResolutions: resolved で evidence 欠落 → empty_evidence', () => {
  const result = validateFinalItemResolutions([{ id: 'A', resolution: 'resolved' }], ['A']);
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'empty_evidence' }] });
});
test('validateFinalItemResolutions: resolved で evidence 空白のみ → empty_evidence', () => {
  const result = validateFinalItemResolutions(
    [{ id: 'A', resolution: 'resolved', evidence: '   ' }],
    ['A'],
  );
  assert.deepEqual(result, { accepted: [], rejected: [{ index: 0, reason: 'empty_evidence' }] });
});
test('validateFinalItemResolutions: unresolved は evidence 任意（非 string は null に正規化）', () => {
  const result = validateFinalItemResolutions([{ id: 'A', resolution: 'unresolved' }], ['A']);
  assert.deepEqual(result, { accepted: [{ id: 'A', resolution: 'unresolved', evidence: null }], rejected: [] });
});
test('validateFinalItemResolutions: unresolved で evidence に非 string を渡しても null 正規化', () => {
  const result = validateFinalItemResolutions([{ id: 'A', resolution: 'unresolved', evidence: 123 }], ['A']);
  assert.deepEqual(result, { accepted: [{ id: 'A', resolution: 'unresolved', evidence: null }], rejected: [] });
});
test('validateFinalItemResolutions: accepted は入力順（複数件・混在）', () => {
  const result = validateFinalItemResolutions(
    [
      { id: 'B', resolution: 'unresolved', evidence: 'ローカルで e2e を実行できず' },
      { id: 'A', resolution: 'resolved', evidence: 'commit abc revert 済み' },
      { id: 'C', resolution: 'unknown-enum', evidence: 'x' },
    ],
    ['A', 'B', 'C'],
  );
  assert.deepEqual(result.accepted, [
    { id: 'B', resolution: 'unresolved', evidence: 'ローカルで e2e を実行できず' },
    { id: 'A', resolution: 'resolved', evidence: 'commit abc revert 済み' },
  ]);
  assert.deepEqual(result.rejected, [{ index: 2, reason: 'invalid_resolution' }]);
});
test('validateFinalItemResolutions: 入力配列を mutate しない', () => {
  const input = [{ id: 'A', resolution: 'resolved', evidence: 'e' }];
  const inputCopy = JSON.parse(JSON.stringify(input));
  validateFinalItemResolutions(input, ['A']);
  assert.deepEqual(input, inputCopy);
});

// ---- finalRedgreenTargets（issue #1146）----

const byTestAc = (i, extra = {}) => ({ ac_index: i, satisfied: true, verified_by: 'test', evidence: 'ok', test_files: ['t.test.mjs'], impl_files: ['x.mjs'], ...extra });

test('finalRedgreenTargets: 未昇格・ci 以外で satisfied:true + verified_by:test + 空でない test_files / impl_files の要素だけを順に返す', () => {
  const results = [
    byTestAc(0),                                            // 対象
    byTestAc(1),                                            // 対象（観測型かどうかで絞らない）
    byTestAc(2),                                            // 昇格済み
    byTestAc(3),                                            // ci の AC
    byTestAc(4, { verified_by: 'inspection' }),             // inspection
    byTestAc(5, { satisfied: false }),                      // 未達
    byTestAc(6, { test_files: [] }),                        // test_files 空
    byTestAc(7, { impl_files: undefined }),                 // impl_files 欠落
    byTestAc(8),                                            // 対象
  ];
  const out = finalRedgreenTargets({ results, provenIndexes: [2], ciIndexes: [3] });
  assert.deepEqual(out.map((r) => r.ac_index), [0, 1, 8]);
  assert.equal(out[0], results[0], '要素は写さずそのまま返す（buildRedgreenPairs に渡す ac_results 要素）');
});

test('finalRedgreenTargets: results が配列でなければ空。provenIndexes / ciIndexes が配列でなければ除外なし', () => {
  assert.deepEqual(finalRedgreenTargets({ results: null, provenIndexes: [], ciIndexes: [] }), []);
  assert.deepEqual(finalRedgreenTargets({ results: [byTestAc(0)], provenIndexes: null, ciIndexes: undefined }).map((r) => r.ac_index), [0]);
});
