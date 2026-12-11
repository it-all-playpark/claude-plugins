// PR 前に判定役（evaluator）を起動せず、実装へ差し戻すループも持たないことを、全 shape の VM 実行の呼び出しカウントで pin する。
// 直すループは PR 後の review ⇄ fix（pr-iterate）だけで、review の判定で未達のまま残った受入条件は HOLD に出る。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, shapeOverrides, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const AC4 = ['a', 'b', 'c', 'd'];
// review の判定: AC-2 だけ未達（fix ループを抜けても残った未達）
const ACR = AC4.map((_, i) => ({ ac_index: i, gist: `AC-${i + 1} の要旨`, satisfied: i !== 1, verified_by: 'inspection', evidence: i !== 1 ? 'ok' : '未実装' }));
// 実効 shape は realized diff の file 数で決まる（issue #676）。req 側は AC 4 件 / type=feat で共通。
const REQ4 = { summary: 's', acceptance_criteria: AC4, issue_type: 'feat', scope: 'src', issue_number: 1, issue_title: 'stub-issue-title' };
// standard: 既定 responder の realized 3 件（STANDARD_FILES）+ AC 4 → 'standard'
const STANDARD_OVERRIDES = { 'analyze#1': REQ4 };
// complex: realized 7 件（shapeOverrides — dev-implementer も同じ 7 件を申告 → 宣言外 0 件）→ 'complex'
const COMPLEX_OVERRIDES = { 'analyze#1': REQ4, ...shapeOverrides('complex') };

async function run(overrides) {
  const { ctx, calls } = makeDevFlowSandbox({ overrides, workflow: prIterateStub({ judgement: { ac_results: ACR } }) });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'shape-loop');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { calls, result };
}

for (const [shape, overrides] of [['standard', STANDARD_OVERRIDES], ['complex', COMPLEX_OVERRIDES]]) {
  test(`[shape-loop] SHAPE=${shape}: 判定役の起動 0 回・差し戻し 0 回で PR を作り、review の判定で未達の AC は HOLD に出る`, async () => {
    const { calls, result } = await run(overrides);
    assert.deepEqual(calls.filter((c) => c.agentType === 'dev-flow:evaluator').map((c) => c.label), [], `SHAPE=${shape}: 判定役を起動した`);
    assert.deepEqual(calls.filter((c) => c.label.startsWith('reimpl')).map((c) => c.label), [], `SHAPE=${shape}: 実装へ差し戻した`);
    assert.deepEqual(calls.filter((c) => /^test#/.test(c.label)).map((c) => c.label), ['test#1'], `SHAPE=${shape}: Validate の後にテストを再実行した`);
    assert.ok(calls.some((c) => c.label === 'pr#1'), `SHAPE=${shape}: PR は作る（判定は PR の後の review が持つ）`);
    assert.equal(result?.ac_judged_by, 'review', `SHAPE=${shape}: 受入条件の判定の出どころ: ${result?.ac_judged_by}`);
    assert.equal(result?.merge_tier, 'HOLD', `SHAPE=${shape}: 未達の AC が残れば HOLD のはず: ${result?.merge_tier}`);
    assert.ok((result?.merge_tier_hold_reasons ?? []).some((r) => r.code === 'ac_agent_unsatisfied'), `SHAPE=${shape}: HOLD 理由に ac_agent_unsatisfied が無い: ${JSON.stringify(result?.merge_tier_reasons)}`);
    assert.equal(calls.filter((c) => c.agentType === 'dev-flow:plan-reviewer' || c.agentType === 'dev-flow:dev-planner').length, 0, 'plan review 系 agent が起動した');
  });
}
