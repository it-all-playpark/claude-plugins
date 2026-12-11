// Issue #362: TESTSURF seeding + clearance の workflow レベル統合テスト。
//
// danger-grep が検出したテストの弱体化（class 'test-weakening'）は TESTSURF-* の seed になり、解除できるのは
// review の判定の testsurf_clearance（cleared:true + 根拠）だけ。検出した pattern は review への判定の依頼
// （nested pr-iterate の引数 judgement.testsurf_focus）に載る。契約文が review の prompt に載ることは
// review-judgement.test.mjs が見る。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, mergeTierFacts, runWorkflowCapture, assertNoCrash, prIterateStub, recordPrIterate } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const FILES = ['_lib/foo.test.mjs'];

// test-weakening hit（pattern:'skip'）。SEC 7 クラスとは別系統。
const RISK_TESTSURF_HIT = {
  ok: true,
  hits: [{ file: '_lib/foo.test.mjs', class: 'test-weakening', severity: 'critical', pattern: 'skip' }],
};
const NO_CLEARANCE = [];
const CLEARED = [{ pattern: 'skip', cleared: true, evidence: 'refactor: 同等テストを bar.test.mjs へ移設' }];

/**
 * Diff triage（label 'danger-grep'）と Merge tier（label 'merge-tier-facts' の risk）に同じ risk を返し、review の判定の
 * testsurf_clearance を差し替えて dev-flow.js を走らせる。変更は宣言済みの 1 ファイルだけ（実効 shape は micro）。
 *
 * @param {object} risk
 * @param {Array<{pattern: string, cleared: boolean, evidence?: string}>} testsurfClearance
 */
async function run(risk, testsurfClearance) {
  const review = recordPrIterate(prIterateStub({ judgement: { testsurf_clearance: testsurfClearance } }));
  const { ctx } = makeDevFlowSandbox({
    workflow: review.workflow,
    overrides: {
      'impl:serial:issue-1': { status: 'DONE', task_id: 'issue-1', files: [...FILES], summary: 's', concerns: [] },
      'danger-grep': { risk, files: [...FILES], diffhash: null },
      'merge-tier-facts': mergeTierFacts({ risk, files: [...FILES] }),
    },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error);
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { result, review };
}

test('[testsurf] (a) TESTSURF hit + clearance 無し → merge tier HOLD、reasons に test-weakening / TESTSURF-SKIP、返り値 testsurf_hits に skip', async () => {
  const { result } = await run(RISK_TESTSURF_HIT, NO_CLEARANCE);

  assert.equal(result.merge_tier, 'HOLD', `TESTSURF hit が未クリアなら merge tier は HOLD になるべきだが '${result.merge_tier}' だった（reasons: ${JSON.stringify(result.merge_tier_reasons)}）`);
  const reasons = result.merge_tier_reasons ?? [];
  assert.ok(reasons.some((x) => x.includes('test-weakening')), `reasons に 'test-weakening' を含むべきだが: ${JSON.stringify(reasons)}`);
  assert.ok(reasons.some((x) => x.includes('TESTSURF-SKIP')), `reasons に 'TESTSURF-SKIP' を含むべきだが: ${JSON.stringify(reasons)}`);

  assert.ok(Array.isArray(result.testsurf_hits) && result.testsurf_hits.includes('skip'), `return object の testsurf_hits に 'skip' を含むべきだが: ${JSON.stringify(result.testsurf_hits)}`);
  assert.ok(!(result.danger_hits ?? []).includes('test-weakening'), `danger_hits に test-weakening が混入してはならないが: ${JSON.stringify(result.danger_hits)}`);
});

test('[testsurf] (b) TESTSURF hit + review の clearance あり → item checked で HOLD にならない（他条件 clean 前提）', async () => {
  const { result } = await run(RISK_TESTSURF_HIT, CLEARED);

  assert.notEqual(result.merge_tier, 'HOLD', `review が evidence 付きで clearance すれば HOLD にならないべきだが '${result.merge_tier}'（reasons: ${JSON.stringify(result.merge_tier_reasons)}）`);
  const reasons = result.merge_tier_reasons ?? [];
  assert.ok(!reasons.some((x) => x.includes('test-weakening')), `clearance 済みなら reasons に test-weakening 文言を含まないべきだが: ${JSON.stringify(reasons)}`);
});

test('[testsurf] (c) micro shape + testsurf hit → lite route に入らず、解除を判定するフル review に進む', async () => {
  const { result, review } = await run(RISK_TESTSURF_HIT, CLEARED);

  assert.equal(result.shape, 'micro');
  assert.equal(result.route, 'full', 'micro shape でも testsurf hit があれば lite route に入らないはず');
  assert.ok(review.args() != null, 'nested pr-iterate が起動していない');
});

test('[testsurf] (d) TESTSURF hit があっても返り値の danger_hits（SEC 系）には混入しない', async () => {
  const { result } = await run(RISK_TESTSURF_HIT, NO_CLEARANCE);

  assert.ok(Array.isArray(result.danger_hits) && result.danger_hits.length === 0, `danger_hits は空であるべきだが: ${JSON.stringify(result.danger_hits)}`);
});

test('[testsurf] (e) review への判定の依頼に、検出した pattern が testsurf_focus として載る', async () => {
  const { review } = await run(RISK_TESTSURF_HIT, NO_CLEARANCE);

  const focus = JSON.parse(JSON.stringify(review.args()?.judgement?.testsurf_focus ?? null));
  assert.ok(Array.isArray(focus) && focus.length === 1, `testsurf_focus は検出した 1 件のはず: ${JSON.stringify(focus)}`);
  assert.equal(focus[0].pattern, 'skip');
  assert.equal(focus[0].file, '_lib/foo.test.mjs');
});
