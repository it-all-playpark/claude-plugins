// danger-grep が fail-closed（risk.ok !== true）に倒れた run の経路を VM 実行で pin する（issue #271）。
//   - 全 SEC seed が fail_closed 付きで未 checked のまま残り、merge tier は HOLD になる（軸A invariant: danger-grep の fail-closed は緩めない）
//   - review の判定が security_clearance を返しても fail-closed の seed は解除しない（判定役に危険クラスを渡していない）
//   - 返り値の danger_fail_closed（真偽値）と danger_hits（実 hit のクラス）は別軸で判別できる

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, mergeTierFacts, runWorkflowCapture, assertNoCrash, recordPrIterate, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const FILES = ['src/x.ts', 'src/y.ts', 'src/z.ts'];
const DANGER_FAIL_CLOSED = { ok: false, hits: [], error: 'stub fail-closed' };
const DANGER_CLEAN = { ok: true, hits: [] };
// 判定役が頼まれていない危険クラスを cleared で返す応答。fail-closed の seed はこれでも解除されない
const UNASKED_CLEARANCE = ['xss', 'sqli', 'secrets'].map((cls) => ({ danger_class: cls, cleared: true, evidence: '問題なし' }));

async function run(risk, judgement = {}) {
  const review = recordPrIterate(prIterateStub({ judgement }));
  const { ctx, calls } = makeDevFlowSandbox({
    workflow: review.workflow,
    overrides: {
      'danger-grep': { risk, files: FILES, diffhash: null },
      'merge-tier-facts': mergeTierFacts({ risk, files: FILES }),
    },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'danger-fail-closed');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { result, calls, review };
}

test('[danger-fail-closed] fail-closed の run は判定役に危険クラスを渡さず、review が cleared を返しても SEC seed を解除しない → HOLD', async () => {
  const { result, calls, review } = await run(DANGER_FAIL_CLOSED, { security_clearance: UNASKED_CLEARANCE });
  assert.equal(JSON.stringify(review.args()?.judgement?.security_focus), '[]', 'fail-closed では検出クラスが無いので判定役に渡すクラスも無い');
  assert.deepEqual(calls.filter((c) => c.agentType === 'dev-flow:evaluator').map((c) => c.label), [], '判定役の追加起動は無い');
  assert.equal(result?.merge_tier, 'HOLD', `fail-closed の SEC seed は未 checked のまま HOLD を強制する: ${JSON.stringify(result?.merge_tier_reasons)}`);
  assert.ok((result?.merge_tier_hold_reasons ?? []).some((r) => r.code === 'danger_fail_closed' && r.kind === 'human_judgment'), JSON.stringify(result?.merge_tier_hold_reasons));
});

test('[danger-fail-closed] 返り値の danger_fail_closed と danger_hits は別軸で判別できる', async () => {
  const { result } = await run(DANGER_FAIL_CLOSED);
  assert.equal(result?.danger_fail_closed, true);
  assert.equal(JSON.stringify(result?.danger_hits), '[]', 'fail-closed は実 hit を検出していない');
});

test('[danger-fail-closed] danger-grep が clean の run は danger 起因で HOLD にならず danger_fail_closed:false', async () => {
  const { result } = await run(DANGER_CLEAN);
  assert.notEqual(result?.merge_tier, 'HOLD', `reasons: ${JSON.stringify(result?.merge_tier_reasons)}`);
  assert.equal(result?.danger_fail_closed, false);
});
