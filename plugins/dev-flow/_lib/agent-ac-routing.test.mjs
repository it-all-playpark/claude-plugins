// AC の actor（agent / human）で Merge tier の HOLD 理由を分ける経路を VM 実行で pin する。受入条件の判定は nested pr-iterate の
// full review が返し、未達の agent AC を直すのは review ⇄ fix ループ（finalize から実装へは差し戻さない）。
//   (A) 「ローカルで測って PR 本文に書く」型の agent AC が、fix の無いまま satisfied:false → HOLD（ac_agent_unsatisfied = 取りこぼし）
//   (A-final) review で未達だった agent AC も、pr-iterate の fix の後に Final AC reconcile が最終 tree で満たすと確かめれば HOLD しない
//   (B) `（人手）` の AC だけが未達 → HOLD（ac_human_pending = 人手 AC 待ち）
//   (B2) repo 外の作業だけを書いた AC（dotfiles 等）が未達 → (B) と同じく人手 AC 待ち
//   (C) agent AC と人手 AC の両方が未達 → HOLD 理由が actor 別に分かれ、返り値で actor 別に数えられる

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, devFlowArgs, prerunAnalyze, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const MEASURE_AC = '512Mi で、想定する同時生成数の worker を持てることをローカルで測り、PR 本文に書く';
const HUMAN_AC = 'staging で 1 回生成して所要時間を確認する（人手）';
const CODE_AC = 'worker 数の上限を設定で変えられる';

const STANDARD = ['src/x.ts', 'src/y.ts', 'src/z.ts'];
const impl = (extra = {}) => ({ status: 'DONE', task_id: 'issue-1', files: [...STANDARD], summary: 's', concerns: [], ...extra });
// full review が返す受入条件の判定（sat[i] が AC-(i+1) の satisfied）
const reviewWith = (sat) => ({
  ac_results: sat.map((s, i) => ({ ac_index: i, gist: `AC-${i + 1} の要旨`, satisfied: s, verified_by: 'inspection', evidence: s ? 'ok' : '計測値がコードのコメントにしかない' })),
});

async function run(acs, judgement) {
  const { ctx, calls, logs } = makeDevFlowSandbox({
    workflow: prIterateStub({ judgement }),
    extra: { args: devFlowArgs(1, { analyze: prerunAnalyze({ acceptance_criteria: acs }) }) },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'agent-ac');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  return { result, calls, logs };
}

// VM context の配列・object は prototype が別 realm なので、deepStrictEqual の前に JSON で本 realm へ写す
const plain = (v) => JSON.parse(JSON.stringify(v));
const reimplCalls = (calls) => calls.filter((c) => c.label.startsWith('reimpl'));
const evaluatorCalls = (calls) => calls.filter((c) => c.agentType === 'dev-flow:evaluator');

test('[agent-ac] (A) 計測して PR 本文に書く AC が fix の無いまま未達 → 取りこぼし（ac_agent_unsatisfied）で HOLD', async () => {
  const { result, calls } = await run([MEASURE_AC, CODE_AC], reviewWith([false, true]));
  assert.deepEqual(reimplCalls(calls).map((c) => c.label), [], `finalize から実装へ差し戻した: ${calls.map((c) => c.label).join(', ')}`);
  assert.equal(evaluatorCalls(calls).length, 0, 'review の判定が新しい run は evaluator を起動しない');
  assert.equal(result?.ac_judged_by, 'review');
  assert.equal(result?.merge_tier, 'HOLD');
  assert.deepEqual(plain(result.merge_tier_hold_reasons.map((r) => r.code)), ['ac_agent_unsatisfied']);
  assert.deepEqual(plain(result.final_unsatisfied_ac_by_actor), { agent: [0], human: [], ci: [] });
});

test('[agent-ac] (A-final) review で未達の agent AC も、fixes_applied>0 の Final AC reconcile が pr_notes / 設計判断を見て満たすと確かめれば HOLD しない', async () => {
  const MEASURE_NOTE = '512Mi で worker 4 本: app 全体の RSS 合計 380Mi（ローカル計測）';
  const DECISION = 'worker 上限は 4';
  const { ctx, calls } = makeDevFlowSandbox({
    workflow: prIterateStub({ result: { iterations: 2, fixes_applied: 1 }, judgement: reviewWith([false, true]) }),
    overrides: {
      'impl:serial:issue-1': impl({
        design_decisions: [{ title: DECISION, rationale: '512Mi に収まる最大数' }],
        pr_notes: [{ section: 'measurement', text: MEASURE_NOTE }],
      }),
      'reconcile-sync': { ok: true, head: 'a'.repeat(40) },
      'test#final': { tests: 'passed', green: true, summary: '' },
      // evaluator の判定を模す: prompt に計測値（pr_notes）と設計判断が無ければ PR 本文に書く AC は未達
      'final-ac-reconcile': (c) => {
        const seen = c.prompt.includes(MEASURE_NOTE) && c.prompt.includes(DECISION);
        return { ac_results: [
          { ac_index: 0, satisfied: seen, verified_by: 'inspection', evidence: seen ? 'pr_notes に計測値' : '計測値が見当たらない' },
          { ac_index: 1, satisfied: true, verified_by: 'inspection', evidence: 'ok' },
        ] };
      },
    },
    extra: { args: devFlowArgs(1, { analyze: prerunAnalyze({ acceptance_criteria: [MEASURE_AC, CODE_AC] }) }) },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'agent-ac A-final');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.deepEqual(reimplCalls(calls).map((c) => c.label), [], 'finalize から実装へ差し戻した');
  const fac = calls.filter((c) => c.label === 'final-ac-reconcile');
  assert.equal(fac.length, 1, `fixes_applied>0 で final-ac-reconcile が 1 回走る: ${calls.map((c) => c.label).join(', ')}`);
  assert.ok(fac[0].prompt.includes(MEASURE_NOTE), `final-ac-reconcile prompt に pr_notes: ${fac[0].prompt}`);
  assert.ok(fac[0].prompt.includes(DECISION), `final-ac-reconcile prompt に architecture_decisions: ${fac[0].prompt}`);
  assert.equal(result?.final_ac_reconcile, 'reverified');
  assert.equal(result?.merge_tier, 'REVIEW', `reverified で AC を満たすので HOLD しない: ${JSON.stringify(result?.merge_tier_reasons)}`);
  assert.deepEqual(plain(result.final_unsatisfied_ac_by_actor), { agent: [], human: [], ci: [] });
});

test('[agent-ac] (A-ctrl) review が全 AC を満たすと返せば、evaluator を起動せず AC 起因の HOLD を出さない（REVIEW）', async () => {
  const { result, calls } = await run([MEASURE_AC, CODE_AC], reviewWith([true, true]));
  assert.equal(reimplCalls(calls).length, 0);
  assert.equal(evaluatorCalls(calls).length, 0);
  assert.equal(result?.merge_tier, 'REVIEW', `全 AC satisfied:true の standard は REVIEW のはず: ${JSON.stringify(result?.merge_tier_reasons)}`);
});

test('[agent-ac] (B) （人手）の AC だけが未達 → HOLD（人手 AC 待ち）', async () => {
  const { result, calls } = await run([CODE_AC, HUMAN_AC], reviewWith([true, false]));
  assert.equal(reimplCalls(calls).length, 0, `人手 AC で差し戻した: ${calls.map((c) => c.label).join(', ')}`);
  assert.equal(evaluatorCalls(calls).length, 0);
  assert.equal(result?.merge_tier, 'HOLD');
  assert.deepEqual(plain(result.merge_tier_hold_reasons.map((r) => r.code)), ['ac_human_pending']);
  assert.deepEqual(plain(result.final_unsatisfied_ac_by_actor), { agent: [], human: [1], ci: [] });
});

test('[agent-ac] (B2) repo 外の作業だけを書いた AC が未達 → 人手 AC として HOLD（エージェント AC 未達に数えない）', async () => {
  const EXTERNAL_AC = 'dotfiles の excludedCommands に dev-flow-health の起動形を足す';
  const { result, calls } = await run([CODE_AC, EXTERNAL_AC], reviewWith([true, false]));
  assert.equal(reimplCalls(calls).length, 0, `repo 外の AC で差し戻した: ${calls.map((c) => c.label).join(', ')}`);
  assert.equal(result?.merge_tier, 'HOLD');
  assert.deepEqual(plain(result.merge_tier_hold_reasons.map((r) => r.code)), ['ac_human_pending']);
  assert.deepEqual(plain(result.final_unsatisfied_ac_by_actor), { agent: [], human: [1], ci: [] });
});

test('[agent-ac] (C) agent AC と人手 AC の両方が未達 → HOLD 理由は取りこぼし（ac_agent_unsatisfied）と人手待ちに分かれる', async () => {
  const { result, calls } = await run([MEASURE_AC, HUMAN_AC], reviewWith([false, false]));
  assert.deepEqual(reimplCalls(calls).map((c) => c.label), [], `finalize から実装へ差し戻した: ${calls.map((c) => c.label).join(', ')}`);
  assert.equal(evaluatorCalls(calls).length, 0);
  assert.equal(result?.merge_tier, 'HOLD');
  assert.deepEqual(plain(result.merge_tier_hold_reasons.map((r) => r.code)), ['ac_agent_unsatisfied', 'ac_human_pending']);
  assert.ok(
    Array.isArray(result.merge_tier_reasons) && result.merge_tier_reasons.some((x) => /AC 未達/.test(x)),
    `merge_tier_reasons に 'AC 未達' が含まれるべき: ${JSON.stringify(result.merge_tier_reasons)}`,
  );
  assert.deepEqual(plain(result.final_unsatisfied_ac_by_actor), { agent: [0], human: [1], ci: [] });
});
