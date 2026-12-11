// ESCALATE-TO-HUMAN producer 実経路テスト（issue #177）。
//
// 人の判断が要る項目の出どころは review の判定の escalations（nested pr-iterate の返り値 judgement.escalations）。
// finalize が ledger の escalate item（ESC-<n>-<topic>）に転写し、merge tier を HOLD にして終端サマリーに出す。
//   AC#1: review が escalations を 1 件返す → merge_tier === 'HOLD' かつ merge_tier_reasons に 'ESCALATE-TO-HUMAN 項目 1 件'
//   AC#2: escalations が空 → merge_tier === 'REVIEW'（HOLD にならない）
//   テスト 3: AC#1 と同じ run で post-summary prompt に 'ESCALATE-TO-HUMAN' を含む

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const ESCALATION = { topic: 'naming preference in api', reason: 'preference', description: 'd' };

async function run(escalations) {
  const { ctx, calls } = makeDevFlowSandbox({ workflow: prIterateStub({ judgement: { escalations } }) });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'escalate-producer');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { result, summary: calls.find((c) => c.label === 'post-summary')?.prompt ?? null };
}

test('[escalate-producer] AC#1: review が escalations を返す → merge_tier === HOLD', async () => {
  const { result } = await run([ESCALATION]);
  assert.equal(result.merge_tier, 'HOLD', `escalations がある場合、merge_tier は 'HOLD' であるべきだが '${result.merge_tier}' だった`);
  assert.ok(
    Array.isArray(result.merge_tier_reasons) && result.merge_tier_reasons.some((x) => /ESCALATE-TO-HUMAN 項目 1 件/.test(x)),
    `merge_tier_reasons に 'ESCALATE-TO-HUMAN 項目 1 件' が含まれるべきだが含まれなかった: ${JSON.stringify(result.merge_tier_reasons)}`,
  );
});

test('[escalate-producer] AC#2: escalations が空 → merge_tier === REVIEW', async () => {
  const { result } = await run([]);
  assert.equal(result.merge_tier, 'REVIEW', `escalations が無い場合、merge_tier は 'REVIEW' であるべきだが '${result.merge_tier}' だった: ${JSON.stringify(result.merge_tier_reasons)}`);
});

test('[escalate-producer] テスト3: review が escalations を返す → post-summary prompt に ESCALATE-TO-HUMAN を含む', async () => {
  const { summary } = await run([ESCALATION]);
  assert.ok(summary !== null, 'post-summary agent が呼ばれなかった');
  assert.ok(summary.includes('ESCALATE-TO-HUMAN'), `post-summary の prompt に 'ESCALATE-TO-HUMAN' が含まれるべきだが含まれなかった。\n${summary.slice(0, 500)}`);
});
