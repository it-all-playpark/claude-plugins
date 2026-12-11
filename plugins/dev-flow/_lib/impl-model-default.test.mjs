// dev-implementer の既定 model が frontmatter（fable）であることを dev-flow.js 全体の VM 実行で pin する（issue #705）。
//
//   (b) call site: Implement（impl）・BLOCKED 再実装（reimpl-blocked#b）・local-verify の差し戻し（reimpl-local-verify#i）・
//       empty-diff 差し戻し（reimpl-empty-diff）の dev-implementer call は opts に model キーを持たない
//       （frontmatter 既定で起動）。model を渡すのは green-fix#i / green-fix#retry-i の 'sonnet' だけ
//   (c) implementer の null は再試行されず 1 回で drop に計上される
//   (d) micro / standard / complex の spawn 数・evaluator の spawn 数が shape 別経路の実測値と一致する
//   (e) telemetry: impl_model_config は成功 / failure / abort の 3 経路で 'fable'
//
// frontmatter 値（model: fable / effort: medium）と impl_model_config リテラルの一致は review-model-frontmatter.test.mjs (d)。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, analyzeArgs, MICRO_FILES } from './test-helpers/vm-sandbox.mjs';
import { DEV_FLOW_SCENARIOS } from './test-helpers/dev-flow-scenarios.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const src = readFileSync(join(pluginRoot, '.claude', 'workflows', 'dev-flow.js'), 'utf8');

const IMPLEMENTER = 'dev-flow:dev-implementer';

// ============================================================
// (b)(c) call site の model 指定
// ============================================================

const IMPL_DONE = (files = ['src/x.ts']) => ({ status: 'DONE', task_id: 'issue-1', files: [...files], summary: 's', concerns: [] });
const BLOCKED = { status: 'BLOCKED', task_id: 'issue-1', files: [], summary: '', concerns: [], blocking_reason: { block_class: 'approach_mismatch', detail: 'R1: approach failed' } };
const COMPLEX_ARGS = analyzeArgs(1, { acceptance_criteria: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], issue_type: 'feat' });

async function runFlow(overrides = {}, extra = {}) {
  const journalPrompts = [];
  const { ctx, calls, logs } = makeDevFlowSandbox({
    overrides: {
      'journal-log': ({ prompt }) => { journalPrompts.push(prompt); return { saved: true, logged: true }; },
      'journal-log-failure': ({ prompt }) => { journalPrompts.push(prompt); return { saved: true, logged: true }; },
      'journal-log-abort': ({ prompt }) => { journalPrompts.push(prompt); return { saved: true, logged: true }; },
      ...overrides,
    },
    extra,
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'impl-model-default');
  return { calls, logs, result, error, journalPrompts };
}

const byLabel = (calls, label) => calls.filter((c) => c.label === label);
const implCalls = (calls) => calls.filter((c) => c.agentType === IMPLEMENTER);
const hasModelKey = (c) => 'model' in (c.opts ?? {});

// 各経路の implementer call を 1 run ずつ起こす（label → 起動条件）
const IMPL_ROUTES = {
  'impl:serial:issue-1': { overrides: {} },
  'reimpl-blocked#1:serial:issue-1': { overrides: { 'impl:serial:issue-1': BLOCKED, 'reimpl-blocked#1:serial:issue-1': IMPL_DONE() } },
  'reimpl-local-verify#1:serial:issue-1': DEV_FLOW_SCENARIOS['local-verify-reimpl'],
  'reimpl-empty-diff:serial:issue-1': { overrides: { 'diff-gate': { hash: 'H', empty: true }, 'diff-gate-retry': { hash: 'H2', empty: false } } },
};

for (const [label, route] of Object.entries(IMPL_ROUTES)) {
  test(`[impl-model-default] (b) ${label} は dev-implementer を model 指定なし（frontmatter 既定 fable）で spawn する`, async () => {
    const { calls, error } = await runFlow(route.overrides, route.extra ?? {});
    assert.equal(error, null, `run が throw した: ${error?.message}`);
    const hit = byLabel(calls, label);
    assert.equal(hit.length, 1, `${label} は 1 回のはず: ${implCalls(calls).map((c) => c.label).join(', ')}`);
    assert.equal(hit[0].agentType, IMPLEMENTER);
    assert.equal(hasModelKey(hit[0]), false, `${label} の opts に model キーがある: ${hit[0].model}`);
    const withModel = implCalls(calls).filter(hasModelKey);
    assert.deepEqual(withModel.map((c) => c.label), [], 'green-fix 以外の implementer call に model キーがある');
  });
}

test('[impl-model-default] (b) green-fix#1 / green-fix#retry-1 だけが model:sonnet を明示する', async () => {
  const red = { tests: 'failed', green: false, summary: 'assert mismatch' };
  const first = await runFlow({ 'test#1': red, 'green-fix#1': IMPL_DONE() });
  assert.equal(first.error, null, `run が throw した: ${first.error?.message}`);
  const retry = await runFlow({ 'diff-gate': { hash: 'H', empty: true }, 'diff-gate-retry': { hash: 'H2', empty: false }, 'test#retry-1': red });
  assert.equal(retry.error, null, `run が throw した: ${retry.error?.message}`);
  for (const [calls, label] of [[first.calls, 'green-fix#1'], [retry.calls, 'green-fix#retry-1']]) {
    const gf = byLabel(calls, label);
    assert.equal(gf.length, 1, `${label} は 1 回のはず`);
    assert.equal(gf[0].agentType, IMPLEMENTER, `${label} の agent 定義は dev-implementer のはず`);
    assert.equal(gf[0].model, 'sonnet', `${label} は model:sonnet のはず`);
    const others = implCalls(calls).filter((c) => !c.label.startsWith('green-fix'));
    assert.ok(others.length >= 1, 'Implement の call が観測されない');
    assert.deepEqual(others.filter(hasModelKey).map((c) => c.label), [], `${label} の run で green-fix 以外の implementer call に model キーがある`);
  }
});

test('[impl-model-default] (c) impl:serial:issue-1 の null は再試行されず 1 回で drop に計上される', async () => {
  const { calls, logs, error } = await runFlow({ 'impl:serial:issue-1': null });
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  const impl = byLabel(calls, 'impl:serial:issue-1');
  assert.equal(impl.length, 1, `impl:serial:issue-1 は 1 回のはず（fallback 再試行なし）: ${impl.length}`);
  assert.equal(hasModelKey(impl[0]), false);
  assert.ok(logs.some((l) => l.includes('impl: dev-implementer 1 件が失敗(null)')), 'drop の log が無い');
  assert.ok(logs.some((l) => l.includes('implement drop 1 件')), 'implDroppedCount=1 の log が無い');
});

// ============================================================
// (d) shape 別 spawn 数・evaluator の spawn 数（既定の stub での実測値。nested pr-iterate は stub なので、その中の spawn は数えない）。
// evaluator を呼ぶのは review の判定が無い lite route（micro）の final-ac-reconcile だけ
// ============================================================

const SHAPES = {
  micro: {
    args: analyzeArgs(1, { acceptance_criteria: ['a', 'b'], issue_type: 'fix' }),
    overrides: {
      'impl:serial:issue-1': IMPL_DONE(MICRO_FILES),
      'danger-grep': { risk: { ok: true, hits: [] }, files: [...MICRO_FILES], diffhash: { hash: 'AAA', empty: false } },
      'ci-check-lite': { status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [], waited_seconds: 0, poll_attempts: 0 },
    },
    total: 17,
    evaluators: 1,
    byType: { 'dev-flow:dev-runner': 1, 'dev-flow:dev-runner-haiku-wo': 1, 'dev-flow:dev-implementer': 1, 'dev-flow:evaluator': 1, 'dev-flow:dev-runner-haiku': 7, 'dev-flow:dev-runner-haiku-ro': 4, 'dev-flow:stdout-relay': 1, 'dev-flow:pr-reviewer': 1 },
  },
  standard: {
    args: analyzeArgs(1, { acceptance_criteria: ['a', 'b', 'c', 'd'], issue_type: 'feat' }),
    overrides: {},
    total: 14,
    evaluators: 0,
    byType: { 'dev-flow:dev-runner': 1, 'dev-flow:dev-runner-haiku-wo': 1, 'dev-flow:dev-implementer': 1, 'dev-flow:dev-runner-haiku': 7, 'dev-flow:dev-runner-haiku-ro': 4 },
  },
  complex: {
    args: COMPLEX_ARGS,
    overrides: {},
    total: 14,
    evaluators: 0,
    byType: { 'dev-flow:dev-runner': 1, 'dev-flow:dev-runner-haiku-wo': 1, 'dev-flow:dev-implementer': 1, 'dev-flow:dev-runner-haiku': 7, 'dev-flow:dev-runner-haiku-ro': 4 },
  },
};

for (const [shape, exp] of Object.entries(SHAPES)) {
  test(`[impl-model-default] (d) ${shape}: spawn 数 ${exp.total}・evaluator ${exp.evaluators} 回`, async () => {
    const { ctx, calls } = makeDevFlowSandbox({ overrides: exp.overrides, extra: { args: exp.args } });
    const { result, error } = await runWorkflowCapture(src, ctx);
    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(result?.shape, shape, `実効 shape が ${shape} でない: ${result?.shape}`);
    const byType = {};
    for (const c of calls) byType[c.agentType] = (byType[c.agentType] ?? 0) + 1;
    assert.equal(calls.length, exp.total, `spawn 数: ${calls.map((c) => c.label).join(', ')}`);
    assert.deepEqual(calls.filter((c) => c.agentType === 'dev-flow:evaluator').map((c) => c.label), exp.evaluators === 0 ? [] : ['final-ac-reconcile'], 'evaluator の spawn');
    assert.deepEqual(byType, exp.byType, 'agentType 別 spawn 数');
    assert.deepEqual(calls.filter(hasModelKey).map((c) => c.label), [], 'model override を持つ call がある');
  });
}

// ============================================================
// (e) telemetry
// ============================================================

function lastTelemetry(journalPrompts) {
  const m = journalPrompts.at(-1)?.match(/<<<JOURNAL_HANDOFF_BODY_BEGIN>>>\n([\s\S]*?)\n<<<JOURNAL_HANDOFF_BODY_END>>>/);
  assert.ok(m, 'journal-log prompt に JOURNAL_HANDOFF_BODY が無い');
  return JSON.parse(m[1]);
}

const TELEMETRY_ROUTES = {
  success: { overrides: {}, throws: false },
  failure: { overrides: { 'diff-gate': { hash: 'H', empty: true }, 'diff-gate-retry': { hash: 'H', empty: true }, 'issue-labels': null }, throws: true },
  abort: { overrides: { 'pr#1': null }, throws: true },
};

for (const [route, cfg] of Object.entries(TELEMETRY_ROUTES)) {
  test(`[impl-model-default] (e) ${route} run の telemetry: impl_model_config は fable`, async () => {
    const { journalPrompts, error } = await runFlow(cfg.overrides);
    assert.equal(error != null, cfg.throws, `throw の有無が想定と違う: ${error?.message}`);
    const payload = lastTelemetry(journalPrompts);
    if (route === 'failure') assert.equal(payload.outcome, 'failure');
    if (route === 'abort') assert.equal(payload.error_category, 'abort');
    assert.equal(payload.telemetry.impl_model_config, 'fable');
  });
}
