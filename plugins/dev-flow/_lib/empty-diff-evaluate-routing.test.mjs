// empty-diff gate と、pr-iterate の終了状態ごとの受入条件の判定の出どころ（ac_judged_by）・merge tier の VM sandbox routing テスト
// （issue #215）。_lib/realized-shape-routing.test.mjs と同型の makeCountingSandbox / runWorkflowCapture パターン。
//
// stub に label==='diff-gate' / 'diff-gate-retry' の分岐を追加しテストごとに可変の {hash, empty} を返す。
// 受入条件の判定は nested pr-iterate の full review が返す（既定は全 AC 達成）。review の判定の後に fix が入った run は
// final-ac-reconcile（evaluator）が最終 tree で判定する。
//
// 実効 shape は realized diff の file 数で決まる（issue #676）: 既定の realized 3 件（REALIZED_FILES）+
// AC 2 件 + issue_type:'fix' で standard になる。micro ケースは realizedFiles を 1 件にする。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { devFlowArgs, runWorkflowCapture, devFlowResponder, makeWorkflowContext, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const devFlowPath = join(repoRoot, '.claude/workflows/dev-flow.js');
const src = readFileSync(devFlowPath, 'utf8');

const REALIZED_FILES = ['src/foo.ts', 'src/bar.ts', 'src/baz.ts'];

function makeCountingSandbox(diffHashConfig) {
  const calls = [];
  const {
    gateEmpty = false,
    retryEmpty = false,
    iterateResult = { status: 'lgtm', iterations: 1, fixes_applied: 0 },
    realizedFiles = REALIZED_FILES,
    reconcileSync = null,
  } = diffHashConfig || {};

  const agentStub = async (prompt, opts) => {
    const label = opts?.label ?? '';
    const agentType = opts?.agentType ?? '';
    calls.push({ label, agentType, prompt: String(prompt ?? ''), phase: opts?.phase ?? null });

    if (label === 'diff-gate') return { hash: gateEmpty ? 'EMPTY' : 'H', empty: gateEmpty };
    if (label === 'diff-gate-retry') return { hash: retryEmpty ? 'EMPTY' : 'H', empty: retryEmpty };
    // Diff triage の敵対的 security review の対象判定（issue #1063）: この test の関心外なので対象外を返す
    if (label === 'security-scope') return { ok: true, target: false, reasons: [] };
    // label 'danger-grep'（issue #544 統合呼び出し）: risk/files を 1 応答で返す。
    if (label === 'danger-grep') return { risk: { ok: true, hits: [] }, files: [...realizedFiles], diffhash: null };
    if (label === 'reconcile-sync' && reconcileSync) return reconcileSync;
    if (label.startsWith('test')) return { tests: 'passed', green: true, summary: '' };
    // evaluator は Final reconcile の final-ac-reconcile だけ（review の判定の後に fix が入った run）
    if (agentType === 'dev-flow:evaluator') {
      return { ac_results: [0, 1].map((i) => ({ ac_index: i, gist: `AC-${i + 1} の要旨`, satisfied: true, verified_by: 'inspection', evidence: 'ok' })), item_resolutions: [] };
    }
    if (agentType === 'dev-flow:dev-implementer') return { status: 'DONE', task_id: 'issue-1', files: [...realizedFiles], summary: '', concerns: [] };
    return devFlowResponder({ 'commit-hook#1': null, 'commit-hook#retry-1': null, 'isolation-probe': null, 'journal-log-failure': null, 'post-summary': null })({ label, agentType, prompt });
  };

  const ctx = makeWorkflowContext({
    agent: agentStub,
    workflow: prIterateStub({ result: iterateResult }), args: devFlowArgs('1'),
  });
  return { ctx, calls };
}

// (A) diff-gate empty:false → reimpl-empty-diff 0 件・diff-gate-retry 0 件・正常完了
test('[empty-diff] (A) diff-gate empty:false → reimpl-empty-diff 0 件・diff-gate-retry 0 件・正常完了', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: false });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  const reimplCalls = calls.filter((c) => c.label.startsWith('reimpl-empty-diff'));
  assert.strictEqual(reimplCalls.length, 0, `(A) empty:false なら reimpl-empty-diff 0 件のはずだが ${reimplCalls.length} 件`);
  const retryGateCalls = calls.filter((c) => c.label === 'diff-gate-retry');
  assert.strictEqual(retryGateCalls.length, 0, `(A) empty:false なら diff-gate-retry 0 件のはずだが ${retryGateCalls.length} 件`);
  if (error) assert.fail(`(A) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(A) return object を返すべき');
});

// (B) diff-gate empty:true / diff-gate-retry empty:false → reimpl-empty-diff >= 1・diff-gate-retry 1 件・正常完了
test('[empty-diff] (B) diff-gate empty:true / diff-gate-retry empty:false → reimpl-empty-diff >= 1・diff-gate-retry 1 件・正常完了', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: true, retryEmpty: false });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  const reimplCalls = calls.filter((c) => c.label.startsWith('reimpl-empty-diff'));
  assert.ok(reimplCalls.length >= 1, `(B) reimpl-empty-diff >= 1 件のはずだが ${reimplCalls.length} 件`);
  const retryGateCalls = calls.filter((c) => c.label === 'diff-gate-retry');
  assert.strictEqual(retryGateCalls.length, 1, `(B) diff-gate-retry は 1 件のはずだが ${retryGateCalls.length} 件（無限ループ禁止）`);
  // (B+) empty-diff gate 後に test#retry が呼ばれること（issue #219 fix 3 の確認）
  const retryTestCalls = calls.filter((c) => c.label.startsWith('test#retry'));
  assert.ok(retryTestCalls.length >= 1, `(B) empty-diff gate 後に test#retry が >= 1 件呼ばれるはずだが ${retryTestCalls.length} 件（issue #219: validate 再実行）`);
  if (error) assert.fail(`(B) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(B) return object を返すべき');
});

// (C) diff-gate empty:true / diff-gate-retry empty:true → throw・evaluator 0 件（fail-fast）
test('[empty-diff] (C) diff-gate empty:true / diff-gate-retry empty:true → throw し evaluator 0 件（fail-fast）', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: true, retryEmpty: true });
  const { error } = await runWorkflowCapture(src, ctx);
  assert.ok(error !== null, '(C) 両方 empty:true なら workflow が throw すべきだが error が null だった');
  assert.ok(typeof error?.message === 'string' && error.message.includes('empty-diff gate'), `(C) error.message に 'empty-diff gate' を含むべきだが: ${error?.message}`);
  const evaluatorCalls = calls.filter((c) => c.agentType === 'dev-flow:evaluator');
  assert.strictEqual(evaluatorCalls.length, 0, `(C) evaluator は 0 件のはずだが ${evaluatorCalls.length} 件（fail-fast であること）`);
});

// (F) diff-gate empty:true / diff-gate-retry empty:false → test#retry >= 1・Diff triage と PR へ進むこと（issue #219）
test('[empty-diff] (F) empty-diff gate retry 後に validate 再実行 → test#retry >= 1 かつ Diff triage と PR へ進むこと', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: true, retryEmpty: false });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  // test#retry-N が呼ばれて validate が再実行されること（issue #219 fix 3）
  const retryTestCalls = calls.filter((c) => c.label.startsWith('test#retry'));
  assert.ok(retryTestCalls.length >= 1, `(F) test#retry >= 1 件のはずだが ${retryTestCalls.length} 件（validate 再実行確認）`);
  // Diff triage と PR も通常通り進むこと
  assert.ok(calls.some((c) => c.label === 'danger-grep' && c.phase === 'Diff triage'), '(F) retry 後に Diff triage が実行されること');
  assert.ok(calls.some((c) => c.label === 'pr#1'), '(F) retry 後に PR を作ること');
  if (error) assert.fail(`(F) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(F) return object を返すべき');
});

// (G) empty-diff gate retry 後に danger-grep が retry 後 tree を見ること（issue #219 major fix）
// gate 移動により Diff triage が retry 後に実行される → danger-grep は reimpl-empty-diff より後に呼ばれる invariant。
// もし gate が Diff triage の後にあれば danger-grep は reimpl-empty-diff より前に来る（旧バグ）。
test('[empty-diff] (G) retry 後に danger-grep が reimpl-empty-diff より後に呼ばれること（Diff triage が retry 後 tree を見る）', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: true, retryEmpty: false });
  const { error } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(G) 想定外エラー: ${error.message}`);
  const reimplIdx = calls.findIndex((c) => c.label.startsWith('reimpl-empty-diff'));
  assert.ok(reimplIdx >= 0, `(G) reimpl-empty-diff が呼ばれていない`);
  const dangerGrepIdx = calls.findIndex((c) => c.label.startsWith('danger-grep'));
  assert.ok(dangerGrepIdx >= 0, `(G) danger-grep が呼ばれていない`);
  assert.ok(
    dangerGrepIdx > reimplIdx,
    `(G) danger-grep（calls[${dangerGrepIdx}]）は reimpl-empty-diff（calls[${reimplIdx}]）より後に呼ばれるべき。`
    + `danger-grep が retry 前の空 tree を見ると dangerHits が空のまま security path 強制が不発になる（issue #219）。`
    + `実際の順序: reimpl-empty-diff=${reimplIdx}, danger-grep=${dangerGrepIdx}`,
  );
});

// (H) lgtm + fixes_applied=2 → review の判定は古いので final-ac-reconcile が最終 tree で判定し（ac_judged_by==='final'）、
// 終端サマリーに fix 適用の情報行が出る（⚠️ の stale 警告は出ない。issue #233/#288）
test('[empty-diff] (H) lgtm + fixes_applied=2 → ac_judged_by===final + ℹ️ 情報行あり・⚠️ stale 警告なし', async () => {
  const { ctx, calls } = makeCountingSandbox({
    iterateResult: { status: 'lgtm', iterations: 3, fixes_applied: 2 },
    reconcileSync: { ok: true, head: 'a'.repeat(40) },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(H) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(H) return object を返すべき');
  assert.strictEqual(returned?.ac_judged_by, 'final', `(H) fixes_applied=2 なら ac_judged_by==='final' のはずだが ${JSON.stringify(returned?.ac_judged_by)}`);
  assert.strictEqual(calls.filter((c) => c.label === 'final-ac-reconcile').length, 1, '(H) final-ac-reconcile が 1 回走る');
  const post = calls.find((c) => c.label === 'post-summary');
  assert.ok(post !== undefined, '(H) post-summary の agent 呼び出しが存在すべき');
  assert.ok(post.prompt.includes('> ℹ️ **pr-iterate が 2 件の fix を適用して LGTM 終端**'), `(H) fix 適用の情報行が無い: ${post.prompt}`);
  assert.ok(post.prompt.includes('AC は最終 tree で再検証済み'), post.prompt);
  assert.ok(!post.prompt.includes('⚠️ AC 判定は stale'), '(H) 最終 tree で判定した run に stale 警告を出さない');
});

// (I) status='stuck' + fix あり + 最終 tree を同期できない → 最終 tree の判定は無く、fix の前の review の判定を stale として出す
test('[empty-diff] (I) status=stuck + fix あり + 最終 tree の判定なし → ac_judged_by===stale + stale 警告あり・HOLD', async () => {
  const { ctx, calls } = makeCountingSandbox({
    iterateResult: { status: 'stuck', iterations: 5, fixes_applied: 3 },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(I) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(I) return object を返すべき');
  assert.strictEqual(returned?.ac_judged_by, 'stale', `(I) 最終 tree の判定が無ければ ac_judged_by==='stale' のはずだが ${JSON.stringify(returned?.ac_judged_by)}`);
  assert.strictEqual(returned?.merge_tier, 'HOLD');
  assert.strictEqual(calls.filter((c) => c.label === 'final-ac-reconcile').length, 0, '(I) 最終 tree を同期できない run で final-ac-reconcile を起動しない');
  assert.ok(calls.find((c) => c.label === 'post-summary')?.prompt.includes('⚠️ AC 判定は stale'), '(I) stale 警告が無い');
  const journalCall = calls.find((c) => c.label === 'journal-log');
  assert.ok(journalCall !== undefined, '(I) journal-log の agent 呼び出しが存在すべき');
  assert.ok(journalCall?.prompt?.includes('"iterate_status":"stuck"'), `(I) journal-log prompt に "iterate_status":"stuck" を含むべきだが: ${journalCall?.prompt?.slice(0, 500)}`);
});

// (K) empty-diff gate retry 経路の phase タグが 'Validate'（'Diff triage' でない）こと（issue #253）
// runValidateLoop('retry') は empty-diff gate 内（phase('Diff triage') 呼び出し前）で実行されるため、
// test#retry-N / green-fix#retry-N の agent 呼び出しに付く phase タグは 'Validate' が正しい。
test('[empty-diff] (K) retry 経路の test#retry / green-fix#retry call の phase タグが Validate であること（issue #253）', async () => {
  const { ctx, calls } = makeCountingSandbox({ gateEmpty: true, retryEmpty: false });
  const { error } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(K) 想定外エラー: ${error.message}`);
  // test#retry-N calls の phase が全て 'Validate' であること
  const retryTestCalls = calls.filter((c) => c.label.startsWith('test#retry'));
  assert.ok(retryTestCalls.length >= 1, `(K) test#retry-N が 1 件以上呼ばれるはず（gateEmpty:true で retry 経路が発火）`);
  for (const c of retryTestCalls) {
    assert.strictEqual(c.phase, 'Validate', `(K) test#retry call（label=${c.label}）の phase は 'Validate' のはずだが '${c.phase}'（Diff triage タグ誤帰属）`);
  }
  // green-fix#retry-N calls の phase が全て 'Validate' であること（green が false になりうる場合は呼ばれる）
  const retryGreenFixCalls = calls.filter((c) => c.label.startsWith('green-fix#retry'));
  for (const c of retryGreenFixCalls) {
    assert.strictEqual(c.phase, 'Validate', `(K) green-fix#retry call（label=${c.label}）の phase は 'Validate' のはずだが '${c.phase}'（Diff triage タグ誤帰属）`);
  }
});

// (J) status=lgtm + fixes_applied=0 → review の判定が最終 tree の判定（ac_judged_by==='review'）。evaluator は起動しない
test('[empty-diff] (J) status=lgtm + fixes_applied=0 → ac_judged_by===review・evaluator 0 件', async () => {
  const { ctx, calls } = makeCountingSandbox({ iterateResult: { status: 'lgtm', iterations: 1, fixes_applied: 0 } });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(J) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(J) return object を返すべき');
  assert.strictEqual(returned?.ac_judged_by, 'review', `(J) fix が無ければ ac_judged_by==='review' のはずだが ${JSON.stringify(returned?.ac_judged_by)}`);
  assert.strictEqual(calls.filter((c) => c.agentType === 'dev-flow:evaluator').length, 0, '(J) review の判定が新しい run は evaluator を起動しない');
  assert.ok(!calls.find((c) => c.label === 'post-summary')?.prompt.includes('⚠️ AC 判定は stale'), '(J) stale 警告を出さない');
});

// (M) micro でも受入条件は判定するので、iterate fix があれば Final AC reconcile を起動する
test('[empty-diff] (M) micro + iterate fix あり → ac_judged_by===final・final-ac-reconcile が走る', async () => {
  // realized 1 件 → micro
  const { ctx, calls } = makeCountingSandbox({
    gateEmpty: false,
    iterateResult: { status: 'lgtm', iterations: 2, fixes_applied: 2 },
    realizedFiles: ['docs/a.md'],
    reconcileSync: { ok: true, head: 'a'.repeat(40) },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(M) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(M) return object を返すべき');
  assert.strictEqual(returned?.shape, 'micro');
  assert.strictEqual(returned?.ac_judged_by, 'final', `(M) micro でも iterate fix があれば ac_judged_by==='final' のはずだが ${JSON.stringify(returned?.ac_judged_by)}`);
  assert.strictEqual(calls.filter((c) => c.label === 'final-ac-reconcile').length, 1, '(M) micro でも fix 適用時は Final AC reconcile が 1 回走る');
});

// (P) iterate_status ごとの merge_tier routing（reviewer 指摘の代替ケース）
test('[empty-diff] (P-1) iterate status=max_reached → merge_tier===HOLD かつ journal-log prompt が "iterate_status":"max_reached" を含む', async () => {
  const { ctx, calls } = makeCountingSandbox({
    gateEmpty: false,
    iterateResult: { status: 'max_reached', iterations: 10, fixes_applied: 2 },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(P-1) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(P-1) return object を返すべき');
  assert.strictEqual(returned?.merge_tier, 'HOLD', `(P-1) status=max_reached なら merge_tier==='HOLD' のはずだが ${JSON.stringify(returned?.merge_tier)}`);
  const journalCall = calls.find((c) => c.label === 'journal-log');
  assert.ok(journalCall !== undefined, '(P-1) journal-log の agent 呼び出しが存在すべき');
  assert.ok(journalCall?.prompt?.includes('"iterate_status":"max_reached"'), `(P-1) journal-log prompt に "iterate_status":"max_reached" を含むべきだが: ${journalCall?.prompt?.slice(0, 500)}`);
});

test('[empty-diff] (P-2) status=lgtm + fixes_applied=0 → merge_tier===REVIEW', async () => {
  const { ctx } = makeCountingSandbox({
    gateEmpty: false,
    iterateResult: { status: 'lgtm', iterations: 1, fixes_applied: 0 },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(P-2) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(P-2) return object を返すべき');
  assert.strictEqual(returned?.merge_tier, 'REVIEW', `(P-2) status=lgtm + fix なしなら merge_tier==='REVIEW' のはずだが ${JSON.stringify(returned?.merge_tier)}`);
});

// (P-3) pr-iterate 非 LGTM 終端の history が post-summary へ配線される（iterateHistory / iterateIterations の配線切れ検出）
test('[empty-diff] (P-3) iterate status=fix_failed + history → HOLD、post-summary に HOLD marker と history 末尾 round の file パス', async () => {
  const history = [{
    iteration: 3,
    decision: 'request_changes',
    summary: 's',
    blocking: [{ severity: 'major', topic: 't', file: 'src/wired-by-history.ts', line: 7, description: 'd', suggestion: null }],
    minor: [],
  }];
  const { ctx, calls } = makeCountingSandbox({
    gateEmpty: false,
    iterateResult: { status: 'fix_failed', iterations: 3, fixes_applied: 1, history },
  });
  const { error, result: returned } = await runWorkflowCapture(src, ctx);
  if (error && (error.name === 'ReferenceError' || error.name === 'SyntaxError')) assert.fail(`dev-flow.js crash: ${error.name}: ${error.message}`);
  if (error) assert.fail(`(P-3) 想定外エラー: ${error.message}`);
  assert.ok(returned !== null, '(P-3) return object を返すべき');
  assert.strictEqual(returned?.iterate_status, 'fix_failed');
  assert.strictEqual(returned?.merge_tier, 'HOLD', `(P-3) merge_tier: ${JSON.stringify(returned?.merge_tier)}`);
  assert.ok((returned?.merge_tier_reasons ?? []).some((r) => r.includes('fix_failed')), `(P-3) merge_tier_reasons に iterate status を含む理由が無い: ${JSON.stringify(returned?.merge_tier_reasons)}`);
  const journalCall = calls.find((c) => c.label === 'journal-log');
  assert.ok(journalCall?.prompt?.includes('"iterate_status":"fix_failed"'), `(P-3) telemetry に iterate_status が無い: ${journalCall?.prompt?.slice(0, 500)}`);
  const post = calls.find((c) => c.label === 'post-summary');
  assert.ok(post, '(P-3) post-summary が呼ばれていない');
  const holdCodes = post.prompt.match(/<!-- dev-flow:HOLD codes=([a-z_,]*) head=[0-9a-f]{40} -->/)?.[1];
  assert.ok(holdCodes != null, '(P-3) post-summary に HOLD marker が無い');
  assert.ok(holdCodes.split(',').includes('iterate_non_lgtm'), `(P-3) HOLD marker の codes に iterate_non_lgtm が無い: ${holdCodes}`);
  assert.ok(post.prompt.includes('src/wired-by-history.ts'), '(P-3) post-summary に iterateHistory 末尾 round の file パスが無い（iterateHistory / iterateIterations の配線切れ）');
});
