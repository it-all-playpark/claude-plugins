// 互換性が issue 本文で決まらない run（breaking_undecided）の経路の pin。
//
// analyze ゲートは互換性を判定せず、Diff triage が互換性の concern（CONCERN-COMPAT）を ledger に積んで PR のレビュー役へ回す。
// レビュー役が差分で「壊さない」と確かめた（resolved + evidence）ときだけ通り、壊す・判定できない・答えが無いときは
// Final reconcile が escalate（ESC-COMPAT）を積んで merge tier を HOLD にする（fail-closed）。
//
//   (a) breaking_undecided でない run: CONCERN-COMPAT は review に届かず、HOLD にしない
//   (b) breaking_undecided: 他の条件がすべて lite に入る micro でも lite 経路に入らず（対照: breaking_undecided でなければ lite）、
//       CONCERN-COMPAT が review の判定依頼（judgement.concerns）に届く
//   (c) review が CONCERN-COMPAT を resolved（evidence 付き）→ 互換性の理由で HOLD にしない
//   (d) review が unresolved を返す・答えを返さない → merge tier は HOLD（ESCALATE-TO-HUMAN）
//   (e) review が resolved の後に fix が入り、最終 tree の再検証が unresolved を返す → merge tier は HOLD
//
// Run: npx vitest run _lib/compat-review-routing.test.mjs
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, analyzeArgs, prIterateStub, recordPrIterate } from './test-helpers/vm-sandbox.mjs';
import { DEV_FLOW_SCENARIOS } from './test-helpers/dev-flow-scenarios.mjs';
import { COMPAT_CONCERN_ID } from './analyze-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude', 'workflows', 'dev-flow.js'), 'utf8');

async function run({ analyze = {}, resolutions = [], overrides = {} } = {}) {
  const rec = recordPrIterate(prIterateStub({ judgement: { concern_resolutions: resolutions } }));
  const { ctx, calls, logs } = makeDevFlowSandbox({ overrides, workflow: rec.workflow, extra: { args: analyzeArgs(1, analyze) } });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'compat-review-routing');
  assert.equal(error, null, `run が throw してはならないが: ${error?.message}`);
  return { calls, logs, result, rec };
}
const UNDECIDED = { breaking_keyword_scan: true, breaking_undecided: true };
const compatConcerns = (rec) => (rec.args()?.judgement?.concerns ?? []).filter((c) => c.id === COMPAT_CONCERN_ID);
const compatHold = (result) => (result.merge_tier_reasons ?? []).some((r) => /ESCALATE-TO-HUMAN/.test(r));

test('[compat-review] (a) breaking_undecided でない run は CONCERN-COMPAT を review に送らず、互換性で HOLD にしない', async () => {
  const { result, rec } = await run();
  assert.equal(compatConcerns(rec).length, 0);
  assert.ok(!compatHold(result), JSON.stringify(result.merge_tier_reasons));
});

test('[compat-review] (b) breaking_undecided の run は lite 経路に入らず、CONCERN-COMPAT が review の判定依頼に届く', async () => {
  const { overrides } = DEV_FLOW_SCENARIOS.lite;
  const control = await run({ overrides });
  assert.equal(control.result.route, 'lite', `対照の run が lite 経路に入っていない: ${control.result.route}`);

  const { rec, calls, logs, result } = await run({ analyze: UNDECIDED, overrides });
  assert.equal(result.shape, 'micro');
  assert.equal(result.route, 'full');
  assert.equal(calls.filter((c) => c.label === 'pr-review-lite').length, 0, 'lite の review が起動している');
  assert.ok(rec.args(), 'nested pr-iterate が起動していない（lite 経路に入った）');
  const items = compatConcerns(rec);
  assert.equal(items.length, 1, `CONCERN-COMPAT が review に届いていない: ${JSON.stringify(rec.args()?.judgement?.concerns)}`);
  assert.match(String(items[0].text), /差分/);
  assert.ok(logs.some((l) => l.includes('micro だが') && l.includes('互換性が本文で決まらない')), '強制理由の log が無い');
});

test('[compat-review] (c) review が CONCERN-COMPAT を resolved（evidence 付き）→ 互換性の理由で HOLD にしない', async () => {
  const { result, logs } = await run({ analyze: UNDECIDED, resolutions: [{ id: COMPAT_CONCERN_ID, resolution: 'resolved', evidence: 'src/x.ts:3 は引数の追加だけで既存の呼び出しは変わらない' }] });
  assert.ok(!compatHold(result), `resolved なのに HOLD: ${JSON.stringify(result.merge_tier_reasons)}`);
  assert.ok(!logs.some((l) => l.includes('ESC-COMPAT')), 'resolved の run に ESC-COMPAT を積んでいる');
});

test('[compat-review] (d) review が unresolved を返す・答えを返さない → merge tier は HOLD（ESC-COMPAT）', async () => {
  for (const resolutions of [
    [{ id: COMPAT_CONCERN_ID, resolution: 'unresolved', evidence: 'src/x.ts:3 で戻り値の型が変わる' }],
    [],
  ]) {
    const { result, logs } = await run({ analyze: UNDECIDED, resolutions });
    assert.equal(result.merge_tier, 'HOLD', `${JSON.stringify(resolutions)}: ${result.merge_tier} ${JSON.stringify(result.merge_tier_reasons)}`);
    assert.ok(compatHold(result), JSON.stringify(result.merge_tier_reasons));
    assert.ok(logs.some((l) => l.includes('ESC-COMPAT')), 'ESC-COMPAT を積んだ log が無い');
  }
});

test('[compat-review] (e) review が resolved の後に fix が入り、最終 tree の再検証が CONCERN-COMPAT を unresolved にする → merge tier は HOLD（ESC-COMPAT）', async () => {
  const FINAL_RECHECK = DEV_FLOW_SCENARIOS['final-recheck'];
  const rec = recordPrIterate(prIterateStub({
    result: { iterations: 2, fixes_applied: 1 },
    judgement: { concern_resolutions: [{ id: COMPAT_CONCERN_ID, resolution: 'resolved', evidence: 'src/x.ts:3 は引数の追加だけで既存の呼び出しは変わらない' }] },
  }));
  const { ctx, logs } = makeDevFlowSandbox({
    workflow: rec.workflow,
    overrides: {
      ...FINAL_RECHECK.overrides,
      'final-ac-reconcile': {
        ac_results: [
          { ac_index: 0, satisfied: true, evidence: 'e0', verified_by: 'inspection' },
          { ac_index: 1, satisfied: true, evidence: 'e1', verified_by: 'inspection' },
        ],
        recheck_resolutions: [{ id: COMPAT_CONCERN_ID, resolution: 'unresolved', evidence: 'fix で src/x.ts:3 の戻り値の型が変わった' }],
      },
    },
    extra: { args: analyzeArgs(1, UNDECIDED) },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'compat-review-routing (e)');
  assert.equal(error, null, `run が throw してはならないが: ${error?.message}`);
  assert.ok(logs.some((l) => l.includes('取り下げ') && l.includes(COMPAT_CONCERN_ID)), `前提: 再検証で CONCERN-COMPAT を取り下げていない:\n${logs.join('\n')}`);
  assert.equal(result.merge_tier, 'HOLD', `${result.merge_tier} ${JSON.stringify(result.merge_tier_reasons)}`);
  assert.ok(compatHold(result), JSON.stringify(result.merge_tier_reasons));
  assert.ok(logs.some((l) => l.includes('ESC-COMPAT')), 'fix 後に reopen された CONCERN-COMPAT に ESC-COMPAT を積んでいない');
});
