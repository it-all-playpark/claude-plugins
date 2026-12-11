// post-eval-recheck-routing.test.mjs — review の判定の後に入った変更を run 内で確かめ直す経路を dev-flow.js の VM 実行で pin する。
//
// 解消済み item の再検証: pr-iterate fix が入った run では、LLM 判断の解消済み item を全件（変更ファイル一覧を添えて）
// 最終 tree で再検証し、崩れた・確かめられなかった解消根拠は終端サマリの「解消済み」に残らない。
//
// ハーネス: makeDevFlowSandbox + DEV_FLOW_SCENARIOS['final-recheck']。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash } from './test-helpers/vm-sandbox.mjs';
import { DEV_FLOW_SCENARIOS } from './test-helpers/dev-flow-scenarios.mjs';
import { EVALUATOR_OPERATIONAL_CONTRACT } from './evaluator-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const FINAL_RECHECK = DEV_FLOW_SCENARIOS['final-recheck'];

async function run({ scenario = FINAL_RECHECK, overrides = {}, workflow } = {}) {
  const { ctx, calls, logs } = makeDevFlowSandbox({
    overrides: { ...(scenario.overrides ?? {}), ...overrides },
    workflow: workflow ?? scenario.workflow,
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'post-eval-recheck');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  const labels = calls.map((c) => c.label);
  const call = (label) => calls.find((c) => c.label === label);
  return { calls, logs, result, labels, call, summary: call('post-summary')?.prompt ?? '' };
}

// 一覧の見出し行の直後の行を返す。見出しの語は契約文の「」内にも出るので、見出し行そのものから切り出す
const listLineAfter = (prompt, heading) => {
  const at = prompt.indexOf(heading);
  assert.ok(at >= 0, `見出し「${heading}」が prompt に無い:\n${prompt}`);
  return prompt.slice(at).split('\n')[1];
};

const FINAL_STALE = 'src/x.ts:10 で境界条件を確認済み';
const finalAc = (extra = {}) => ({
  ac_results: [
    { ac_index: 0, satisfied: true, evidence: 'e0', verified_by: 'inspection' },
    { ac_index: 1, satisfied: true, evidence: 'e1', verified_by: 'inspection' },
  ],
  ...extra,
});

test('[post-eval-recheck] pr-iterate fix が触ったファイルに言及する解消済み item は Final AC reconcile で再検証され、崩れた根拠は残らない', async () => {
  const { labels, call, summary } = await run({
    scenario: FINAL_RECHECK,
    overrides: {
      'final-ac-reconcile': finalAc({ recheck_resolutions: [{ id: 'CONCERN-1', resolution: 'unresolved', evidence: 'fix で src/x.ts の境界チェックが消えた' }] }),
    },
  });
  const s = labels.join(', ');
  assert.ok(labels.indexOf('fix-diff-numstat') > labels.indexOf('changed-files-final') && labels.indexOf('fix-diff-numstat') < labels.indexOf('final-ac-reconcile'), `fix-diff-numstat の位置 (labels: ${s})`);
  assert.ok(call('fix-diff-numstat').prompt.includes(`diff --numstat ${'c'.repeat(40)} HEAD`), 'fix 差分は PR 作成時の head commit → 最終 HEAD で取る');
  const fa = call('final-ac-reconcile');
  assert.ok(fa.prompt.includes('再検証対象 resolved item 一覧') && fa.prompt.includes('"id":"CONCERN-1"'), '解消済み CONCERN-1 が Final AC reconcile の再検証対象に無い');
  assert.ok(fa.prompt.includes(EVALUATOR_OPERATIONAL_CONTRACT.resolved_recheck));
  assert.ok(!summary.includes(FINAL_STALE), `崩れた解消根拠が終端サマリに残っている:\n${summary}`);
  assert.ok(summary.includes('fix 後の最終 tree で再検証し解消根拠が不成立'), `取り下げた理由が無い:\n${summary}`);
});

test('[post-eval-recheck] fix が触っていないファイルに言及する解消済み item も Final AC reconcile で再検証し、返事が無ければ解消根拠を取り下げる', async () => {
  const { call, summary } = await run({
    scenario: FINAL_RECHECK,
    overrides: { 'fix-diff-numstat': { ok: true, lines: ['1\t1\tsrc/y.ts'] }, 'final-ac-reconcile': finalAc() },
  });
  const fa = call('final-ac-reconcile');
  const listed = fa.prompt.slice(fa.prompt.indexOf('再検証対象 resolved item 一覧'));
  assert.ok(fa.prompt.includes('再検証対象 resolved item 一覧') && listed.includes('"id":"CONCERN-1"'), 'fix が触っていない src/x.ts に言及する CONCERN-1 が再検証対象に無い');
  assert.equal(listLineAfter(fa.prompt, '後から変更されたファイル一覧（pr-iterate fix の差分'), JSON.stringify(['src/y.ts']), `fix の変更ファイル一覧が prompt に無い:\n${fa.prompt}`);
  assert.ok(!summary.includes(FINAL_STALE), `返事の無い解消根拠が終端サマリに残っている:\n${summary}`);
  assert.ok(summary.includes('fix 後の最終 tree で再検証できず — 解消根拠を取り下げ'), `取り下げの表示が無い:\n${summary}`);
});

test('[post-eval-recheck] Final AC reconcile が走らない（final test red）run では、変更ファイルに言及しない item も含め候補の全件で解消根拠を取り下げる', async () => {
  const { labels, summary, result } = await run({
    scenario: FINAL_RECHECK,
    overrides: { 'test#final': { tests: 'failed', green: false, summary: 'red' }, 'fix-diff-numstat': { ok: true, lines: ['1\t1\tsrc/y.ts'] } },
  });
  assert.equal(labels.includes('final-ac-reconcile'), false, '前提: final test red なら Final AC reconcile は走らない');
  assert.equal(result.merge_tier, 'HOLD');
  assert.ok(!summary.includes(FINAL_STALE), '再検証されなかった解消根拠が残っている');
  assert.ok(summary.includes('fix 後の最終 tree で再検証できず — 解消根拠を取り下げ'), `取り下げの表示が無い:\n${summary}`);
});

// changed-files-final が取れない run（throw / files 無し）。fix-diff-numstat も取れなければ変更ファイルは空で渡す
const CHANGED_FINAL_UNAVAILABLE = {
  'throw': { overrides: { 'changed-files-final': () => { throw new Error('injected') } }, fixFiles: ['src/x.ts'] },
  'files 無し + fix-diff-numstat 失敗': { overrides: { 'changed-files-final': {}, 'fix-diff-numstat': null }, fixFiles: [] },
};
for (const [name, c] of Object.entries(CHANGED_FINAL_UNAVAILABLE)) {
  test(`[post-eval-recheck] changed-files-final が取れない（${name}）run でも解消済み item を Final AC reconcile で再検証し、返事が無ければ解消根拠を取り下げる`, async () => {
    const { call, summary, result } = await run({ scenario: FINAL_RECHECK, overrides: { ...c.overrides, 'final-ac-reconcile': finalAc() } });
    assert.equal(result.finalize_error, undefined, `子が throw した: ${result.finalize_error}`);
    const fa = call('final-ac-reconcile');
    assert.ok(fa, '前提: Final AC reconcile が走っていない');
    const listed = fa.prompt.slice(fa.prompt.indexOf('再検証対象 resolved item 一覧'));
    assert.ok(fa.prompt.includes('再検証対象 resolved item 一覧') && listed.includes('"id":"CONCERN-1"'), '差分が取れない run で解消済み CONCERN-1 が再検証対象に無い');
    assert.equal(listLineAfter(fa.prompt, '後から変更されたファイル一覧（pr-iterate fix の差分'), JSON.stringify(c.fixFiles), `fix の変更ファイル一覧が prompt に無い:\n${fa.prompt}`);
    assert.ok(!summary.includes(FINAL_STALE), `返事の無い解消根拠が終端サマリに残っている:\n${summary}`);
    assert.ok(summary.includes('fix 後の最終 tree で再検証できず — 解消根拠を取り下げ'), `取り下げの表示が無い:\n${summary}`);
  });
}

test('[post-eval-recheck] changed-files-final が throw し Final AC reconcile が走らない（final test red）run でも、候補の全件で解消根拠を取り下げる', async () => {
  const { labels, summary, result } = await run({
    scenario: FINAL_RECHECK,
    overrides: { 'test#final': { tests: 'failed', green: false, summary: 'red' }, 'changed-files-final': () => { throw new Error('injected') } },
  });
  assert.equal(labels.includes('final-ac-reconcile'), false, '前提: final test red なら Final AC reconcile は走らない');
  assert.equal(result.finalize_error, undefined, `子が throw した: ${result.finalize_error}`);
  assert.equal(result.merge_tier, 'HOLD');
  assert.ok(!summary.includes(FINAL_STALE), '再検証されなかった解消根拠が残っている');
  assert.ok(summary.includes('fix 後の最終 tree で再検証できず — 解消根拠を取り下げ'), `取り下げの表示が無い:\n${summary}`);
});
