// diffhash-failopen-routing: VM sandbox routing test for dev-flow の Merge tier の diff-hash
// （merge-tier-facts の diffhash）の fail-open 配線（issue #605）。
//
// `failOpenAgent`（`retryOnContractViolation: true`）経由で起動し、proxy agent が throw（StructuredOutput 未返却・
// 実行失敗）しても run 全体が abort せず、既存の null 経路（Merge tier の risk・changed を facts で再判定）へ
// 合流して journal handoff まで完走することを実証する。
//
// ハーネスは _lib/merge-tier-diffhash-reuse-routing.test.mjs の createResponder を
// 踏襲し、_lib/test-helpers/vm-sandbox.mjs の makeRecordingSandbox / runDevFlowInSandbox を使う。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeRecordingSandbox, runDevFlowInSandbox, devFlowArgs, mergeTierFacts, assertNoCrash, devFlowResponder } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const devFlowPath = join(repoRoot, '.claude/workflows/dev-flow.js');
const devFlowSrc = readFileSync(devFlowPath, 'utf8');

// StructuredOutput 契約違反メッセージ（trackedAgent の retryOnContractViolation 判定文字列を含む）
const CV = 'agent({schema}): subagent completed without calling StructuredOutput';

// ============================================================
// responder factory: merge-tier-diffhash-reuse-routing.test.mjs の createResponder を複製
// （danger-grep の diffhash が既定で SAMEHASH を返す — state.secDiffHash が non-null になり
// merge-tier-facts の diffhash が参照される条件を満たす）。
// ============================================================
function createResponder(overrides = {}) {
  return function ({ label, agentType, prompt }) {
    if (Object.prototype.hasOwnProperty.call(overrides, label)) {
      const v = overrides[label];
      if (typeof v === 'function') return v({ prompt, agentType, label });
      return v;
    }
    if (label === 'danger-grep') {
      return { risk: { ok: true, hits: [] }, files: ['src/x.ts'], diffhash: { hash: 'SAMEHASH', empty: false } };
    }
    if (label === 'merge-tier-facts') return mergeTierFacts({ hash: 'SAMEHASH', files: ['src/x.ts'] });
    if (label === 'post-summary') return { posted: true, method: 'gh pr comment', url: 'http://x' };
    return devFlowResponder({ 'commit-hook#1': null, 'isolation-probe': null, 'security-scope': null })({ label, agentType, prompt });
  };
}

function makeSandbox({ overrides = {} } = {}) {
  const logs = [];
  const { ctx, calls } = makeRecordingSandbox(createResponder(overrides), {
    args: devFlowArgs('605'),
    log: (m) => logs.push(String(m)),
  });
  return { ctx, calls, logs };
}

// ============================================================
// (c) merge-tier-facts が契約違反で throw → 継続 + リトライ2回 + risk fail-closed（HOLD）+ handoff 到達
// ============================================================

test('[diffhash-failopen] (c) merge-tier-facts が契約違反で throw → run 完走・2 回呼ばれ吸収・risk fail-closed で HOLD・journal-log 到達', async () => {
  const { ctx, calls, logs } = makeSandbox({
    overrides: {
      'merge-tier-facts': () => { throw new Error(CV) },
    },
  });
  const err = await runDevFlowInSandbox(devFlowSrc, ctx);
  assertNoCrash(err, 'c');
  assert.equal(err, null, `(c) run は abort せず完走するはずだが error: ${err?.name}: ${err?.message}`);

  const factCalls = calls.filter((c) => c.label === 'merge-tier-facts');
  assert.equal(factCalls.length, 2, `(c) 契約違反リトライで merge-tier-facts は 2 回呼ばれるはずだが ${factCalls.length} 回`);

  assert.ok(logs.some((l) => l.includes('diff-hash-merge') && l.includes('fail-safe')), '(c) diffhash 取得失敗 → Diff triage 結果の再利用 skip の警告 log が無い');
  assert.ok(logs.some((l) => l.includes('merge-tier-facts') && l.includes('fail-closed')), '(c) risk fail-closed の警告 log が無い');
  assert.ok(calls.some((c) => c.label === 'journal-log'), '(c) journal-log まで到達しているはず（handoff 到達）');
});

// ============================================================
// (c2) merge-tier-facts の diffhash サブ結果だけ失敗 → reuse skip し facts の risk で再判定（他サブ結果は無傷）
// ============================================================

test('[diffhash-failopen] (c2) merge-tier-facts の diffhash だけ ok:false → reuse skip・risk は facts の値で clean・run 完走', async () => {
  const { ctx, calls, logs } = makeSandbox({
    overrides: {
      'merge-tier-facts': mergeTierFacts({ hash: null, files: ['src/x.ts'] }),
    },
  });
  const err = await runDevFlowInSandbox(devFlowSrc, ctx);
  assertNoCrash(err, 'c2');
  assert.equal(err, null, `(c2) run は完走するはずだが error: ${err?.name}: ${err?.message}`);
  assert.ok(logs.some((l) => l.includes('diff-hash-merge の取得に失敗')), '(c2) diffhash 取得失敗の fail-safe 警告 log が無い');
  assert.ok(!logs.some((l) => l.includes('risk fail-closed')), '(c2) diffhash 失敗は risk に波及してはならない');
  assert.ok(calls.some((c) => c.label === 'journal-log'), '(c2) journal-log まで到達しているはず');
});

// ============================================================
// (d) merge-tier-facts が契約違反リトライ opt-in（opts.retryOnContractViolation: true）で dispatch される
//     ことを VM の agent() 呼び出し opts で観測する（issue #636: ソース regex pin から置換）
// ============================================================

test('[diffhash-failopen] (d) merge-tier-facts の dispatch が retryOnContractViolation: true を持つ', async () => {
  const { ctx, calls } = makeSandbox();
  const err = await runDevFlowInSandbox(devFlowSrc, ctx);
  assertNoCrash(err, 'd');
  const dispatches = calls.filter((c) => c.label === 'merge-tier-facts');
  assert.equal(dispatches.length, 1, `(d) merge-tier-facts は 1 回 dispatch されるはずだが ${dispatches.length} 回`);
  assert.equal(dispatches[0].opts?.retryOnContractViolation, true, `(d) opts.retryOnContractViolation が true でない: ${JSON.stringify(dispatches[0].opts)}`);
  assert.equal(dispatches[0].agentType, 'dev-flow:dev-runner-haiku-ro', `(d) agentType: ${dispatches[0].agentType}`);
  // PR の前後で tree の hash を取り直す call（判定役の評価と PR の tree を照合していた）は無い
  assert.deepEqual(calls.filter((c) => c.label === 'diff-hash-eval' || c.label === 'diff-hash-pr').map((c) => c.label), []);
});

// ============================================================
// (e) 対照: override なし（merge-tier-facts が hash を返す）→ 正常完走・fail-safe / fail-closed の警告なし
// ============================================================

test('[diffhash-failopen] (e) 対照: diff-hash が正常応答 → run 完走・diff-hash の警告なし', async () => {
  const { ctx, calls, logs } = makeSandbox();
  const err = await runDevFlowInSandbox(devFlowSrc, ctx);
  assertNoCrash(err, 'e');
  assert.equal(err, null, `(e) run は完走するはずだが error: ${err?.name}: ${err?.message}`);

  assert.ok(!logs.some((l) => l.includes('diff-hash-merge の取得に失敗') || l.includes('risk fail-closed')), '(e) 正常応答時は diff-hash の警告が出ないはず');
  assert.ok(calls.some((c) => c.label === 'journal-log'), '(e) journal-log まで到達しているはず（handoff 到達）');
});
