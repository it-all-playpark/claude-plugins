// review の判定を Final reconcile が ledger と受入条件の判定に反映する経路を VM 実行で pin する。
//   - SEC seed の解除: Diff triage が判定役に渡した危険クラスだけを、cleared:true と evidence がそろったときに解除する。
//     evidence の無い解除・cleared:false・渡していないクラスへの解除は受け取らず、seed は未 checked のまま HOLD になる
//     （判定役が自分の判定だけで決定論の検出を消せないようにする。軸A）
//   - 判定の鮮度: review の判定を最終 tree の受入条件の判定に使うのは、判定の後に fix が入っておらず全 AC の判定がそろう run だけ。
//     fix の後の full review が返した判定は使い、AC の欠けた判定・判定の無い run は final-ac-reconcile が最終 tree で判定する
// fail-closed の seed は danger-fail-closed-loop-routing、TESTSURF は testsurf-routing、escalations は escalate-producer が持つ。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, mergeTierFacts, runWorkflowCapture, assertNoCrash, recordPrIterate, prIterateStub, devFlowArgs, prerunAnalyze } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const FILES = ['src/x.ts', 'src/y.ts', 'src/z.ts'];
const RISK_CONFIG = { ok: true, hits: [{ class: 'config', file: 'src/x.ts', pattern: 'p' }] };
const ACS = ['設定の上限値を変えられる', '上限を超えた入力はエラーになる'];
const acResults = (indexes) => indexes.map((i) => ({ ac_index: i, gist: `AC-${i + 1} の要旨`, satisfied: true, verified_by: 'inspection', evidence: 'ok' }));

// VM context の配列・object は prototype が別 realm なので、比べる前に JSON で本 realm へ写す
const plain = (v) => JSON.parse(JSON.stringify(v));
const evaluatorLabels = (calls) => calls.filter((c) => c.agentType === 'dev-flow:evaluator').map((c) => c.label);
const holdCodes = (result) => plain((result?.merge_tier_hold_reasons ?? []).map((r) => r.code));

async function run({ risk = { ok: true, hits: [] }, result = {}, judgement = {}, overrides = {} } = {}) {
  const review = recordPrIterate(prIterateStub({ result, judgement }));
  const { ctx, calls } = makeDevFlowSandbox({
    workflow: review.workflow,
    overrides: {
      'danger-grep': { risk, files: FILES, diffhash: null },
      'merge-tier-facts': mergeTierFacts({ risk, files: FILES }),
      ...overrides,
    },
    extra: { args: devFlowArgs(1, { analyze: prerunAnalyze({ acceptance_criteria: ACS }) }) },
  });
  const { result: returned, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'review-judgement-finalize');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { result: returned, calls, review };
}

// fix の入った run が final-ac-reconcile まで届くための応答（最終 tree の同期・変更ファイル・テスト）
const FIX_RUN = {
  'reconcile-sync': { ok: true, head: 'deadbeef' },
  'changed-files-final': { files: [] },
  'test#final': { tests: 'passed', green: true, summary: '' },
};

test('[review-judgement-finalize] Diff triage が渡した危険クラスを review が evidence 付きで解除 → SEC seed は checked で、evaluator を起動せず HOLD にならない', async () => {
  const { result, calls, review } = await run({ risk: RISK_CONFIG });
  assert.deepEqual(plain(review.args()?.judgement?.security_focus), ['config'], '検出した危険クラスが判定の依頼に載る');
  assert.deepEqual(evaluatorLabels(calls), [], 'review の判定で足りる run は evaluator を起動しない');
  assert.notEqual(result?.merge_tier, 'HOLD', `reasons: ${JSON.stringify(result?.merge_tier_reasons)}`);
  assert.equal(result?.ac_judged_by, 'review');
});

for (const [name, clearance] of [
  ['cleared:true でも evidence が空', [{ danger_class: 'config', cleared: true, evidence: '  ' }]],
  ['cleared:false', [{ danger_class: 'config', cleared: false, evidence: '平文の secret を書き込んでいる' }]],
  ['渡していないクラスへの解除だけ', [{ danger_class: 'xss', cleared: true, evidence: '問題なし' }]],
  ['解除を返さない', []],
]) {
  test(`[review-judgement-finalize] SEC seed は ${name} では解除されず HOLD（danger_unresolved）`, async () => {
    const { result } = await run({ risk: RISK_CONFIG, judgement: { security_clearance: clearance } });
    assert.equal(result?.merge_tier, 'HOLD', `reasons: ${JSON.stringify(result?.merge_tier_reasons)}`);
    assert.ok(holdCodes(result).includes('danger_unresolved'), `hold codes: ${JSON.stringify(holdCodes(result))}`);
    assert.deepEqual(plain(result?.danger_hits), ['config']);
  });
}

test('[review-judgement-finalize] fix の後の full review が返した判定（fixes_applied_at が返り値の fixes_applied と同じ）は最終 tree の判定に使う', async () => {
  const { result, calls } = await run({
    result: { iterations: 2, fixes_applied: 1 },
    judgement: { iteration: 2, fixes_applied_at: 1 },
    overrides: FIX_RUN,
  });
  assert.equal(result?.ac_judged_by, 'review', '判定の後に fix が入っていない');
  assert.ok(!evaluatorLabels(calls).includes('final-ac-reconcile'), `evaluator: ${evaluatorLabels(calls).join(', ')}`);
  assert.notEqual(result?.merge_tier, 'HOLD', `reasons: ${JSON.stringify(result?.merge_tier_reasons)}`);
});

test('[review-judgement-finalize] 判定の後に fix が入った run は review の判定を使わず、final-ac-reconcile が最終 tree で判定する', async () => {
  const { result, calls } = await run({ result: { iterations: 2, fixes_applied: 1 }, overrides: FIX_RUN });
  assert.equal(result?.ac_judged_by, 'final');
  assert.deepEqual(evaluatorLabels(calls), ['final-ac-reconcile']);
});

test('[review-judgement-finalize] AC の判定が欠けた review の判定は fix が無くても使わず、final-ac-reconcile が全 AC を判定する', async () => {
  const { result, calls } = await run({ judgement: { ac_results: acResults([0]) } });
  assert.equal(result?.ac_judged_by, 'final', 'AC-2 の判定が無い');
  assert.deepEqual(evaluatorLabels(calls), ['final-ac-reconcile']);
});

test('[review-judgement-finalize] 判定を返さなかった run（full review の判定が欠けた）も final-ac-reconcile が判定する', async () => {
  const { result, calls } = await run({ judgement: null });
  assert.equal(result?.ac_judged_by, 'final');
  assert.deepEqual(evaluatorLabels(calls), ['final-ac-reconcile']);
});
