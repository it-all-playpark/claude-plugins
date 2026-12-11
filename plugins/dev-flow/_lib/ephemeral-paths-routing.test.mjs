// ephemeral-paths-routing: VM sandbox routing test for ephemeral path filter behavior.
//
// realized count（実効 shape の入力。issue #676）は filterEphemeralPaths 後の一覧のうち
// plan file_changes に宣言済みの件数のみで数える（diffDeclaredPaths で宣言外を除外）。
// 宣言外の non-ephemeral 変更は shape（size 信号）には混ぜず、
// 「micro でも lite route に入れずフル review + 宣言外 concern を review の判定の依頼へ注入」という
// 監査経路で扱う（宣言外は size 信号ではなく監査信号）。review に渡る concern は nested pr-iterate の引数
// judgement.concerns で観測する。
//
// Tests:
//   (A) ephemeral 込みの一覧（non-ephemeral 2 件は宣言済み）→ shape===micro・lite route（ephemeral で shape も監査も動かない）
//   (B) ephemeral 込み 8 件（non-ephemeral 6 件は宣言済み）→ shape==='complex'
//   (C) AC 5 件（standard）+ 宣言外 ['u1.ts','u2.ts','u3.ts'] → review に渡る concern は 1 件に集約され、全パスを含む
//   (D) ephemeral のみ ['evaluator.staged.md'] → filter 後 0 件 → 宣言外の concern を渡さない
//   (E) porcelain 取得 1 回ピン: danger-grep が 1 回で、その files の宣言外が review に渡る concern に出る
//   (F) non-ephemeral 宣言外 1 件のみ → shape===micro（declared count=0）だが lite route に入らず、宣言外 concern を渡す
//       (宣言外は size 信号ではなく監査信号であることの pin)

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { devFlowArgs, prerunAnalyze, runWorkflowCapture, devFlowResponder, makeWorkflowContext, prIterateStub, assertNoCrash } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const MICRO_REQ = { acceptance_criteria: ['a', 'b'], issue_type: 'fix' };
const STANDARD_REQ = { acceptance_criteria: ['a', 'b', 'c', 'd', 'e'], issue_type: 'feat' };

/**
 * realized files（label 'danger-grep' の統合応答の files。issue #544）と dev-implementer の申告 files を分けて渡して
 * dev-flow.js を走らせる。realized count は宣言済み変更のみで数えるので、shape を realized 件数で動かす (A)(B) は
 * non-ephemeral 分を declaredFiles に渡す。省略時は全て宣言外になる（(C)〜(F) の宣言外監査）。
 *
 * @param {{acceptance_criteria: string[], issue_type: string}} req
 * @param {string[]} realizedFiles
 * @param {string[]} [declaredFiles]
 */
async function run(req, realizedFiles, declaredFiles = []) {
  const calls = [];
  const agent = async (prompt, opts) => {
    const label = opts?.label ?? '';
    const agentType = opts?.agentType ?? '';
    calls.push({ label, agentType, prompt: String(prompt) });
    if (label === 'danger-grep') return { risk: { ok: true, hits: [] }, files: realizedFiles, diffhash: null };
    if (label.startsWith('test')) return { tests: 'no_tests', green: true, summary: '' };
    if (agentType === 'dev-flow:dev-implementer') return { status: 'DONE', task_id: 'issue-1', files: declaredFiles, summary: '', concerns: [] };
    // lite route の CI 判定（stdout-relay の返り値の形）は green にする — error だとフル pr-iterate へ委譲され、route が監査の強制の観測にならない
    return devFlowResponder({
      'commit-hook#1': null, 'isolation-probe': null, 'journal-log': null, 'merge-tier-facts': null, 'post-summary': null,
      'ci-check-lite': { stdout: JSON.stringify({ status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [], waited_seconds: 0, poll_attempts: 0 }) },
    })({ label, agentType, prompt });
  };
  let prArgs = null;
  const stub = prIterateStub();
  const ctx = makeWorkflowContext({
    agent,
    workflow: async (name, wargs) => { prArgs = wargs; return stub(name, wargs); },
    args: devFlowArgs('1', { analyze: prerunAnalyze(req) }),
  });
  const { error, result } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'ephemeral-paths-routing');
  assert.ok(result != null, `workflow は return object を返すべきだが null だった: ${error?.message}`);
  return { calls, result, prArgs, concerns: prArgs?.judgement?.concerns ?? null };
}

test('[ephemeral-paths-routing] (A) realized ephemeral 3 件 non-ephemeral 2 件 → shape===micro・lite route', async () => {
  const { result, prArgs } = await run(MICRO_REQ, ['a.md', 'b.md', 'evaluator.staged.md', 'fm_3821.txt', '.devflow-tmp/handoff.json'], ['a.md', 'b.md']);
  assert.equal(result.shape, 'micro', '(A) ephemeral filter 後 non-ephemeral=2・宣言済みで undeclared=0 → classifyShape(req,2) → micro');
  assert.equal(result.realized_file_count, 2, '(A) ephemeral 3 件は realized count から除外される');
  // 宣言外が無いので監査の強制がかからず、lite route（nested pr-iterate を起動しない）に入る
  assert.equal(result.route, 'lite');
  assert.equal(prArgs, null);
});

test('[ephemeral-paths-routing] (B) realized ephemeral 2 件 non-ephemeral 6 件 → shape===complex', async () => {
  const declared = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];
  const { result, concerns } = await run(MICRO_REQ, [...declared, 'evaluator.staged.md', 'fm_9999.txt'], declared);
  assert.equal(result.shape, 'complex', '(B) declared count=6 → classifyShape(req,6) → complex');
  assert.equal(result.realized_file_count, 6, '(B) ephemeral 2 件は realized count から除外される');
  assert.equal(result.route, 'full');
  assert.deepEqual(JSON.parse(JSON.stringify(concerns)), [], '(B) 宣言外が無い run で concern を渡している');
});

test('[ephemeral-paths-routing] (C) standard + 宣言外 3 件 → review に渡る concern は 1 件に集約され、全パスを含む', async () => {
  const undeclared = ['u1.ts', 'u2.ts', 'u3.ts'];
  const { concerns } = await run(STANDARD_REQ, undeclared);
  assert.ok(Array.isArray(concerns), '(C) nested pr-iterate が起動していない');
  // 宣言外 3 件は 1 item（CONCERN-1）に集約する。文言ではなく、集約されたパス列（構造トークン）と ledger id で観測する
  assert.deepEqual(concerns.map((c) => String(c.id)).join(','), 'CONCERN-1', '(C) 宣言外 3 件が 1 item に集約されていない');
  assert.ok(String(concerns[0].text).includes(undeclared.join(', ')), `(C) 集約されたパス列が concern に無い: ${concerns[0].text}`);
});

test('[ephemeral-paths-routing] (D) realized-diff が ephemeral のみ → 宣言外の concern を review に渡さない', async () => {
  const { concerns } = await run(STANDARD_REQ, ['evaluator.staged.md']);
  assert.ok(Array.isArray(concerns), '(D) AC 5 件は standard なので nested pr-iterate が起動するはず（起動しないと以下の検証が空振りする）');
  assert.deepEqual(JSON.parse(JSON.stringify(concerns)), [], "(D) ephemeral のみ ['evaluator.staged.md'] は filter 後 0 件で、宣言外の concern は出ないはず");
});

test('[ephemeral-paths-routing] (E) porcelain 取得 1 回ピン: danger-grep=1 / 宣言外ファイル→ review に渡る concern に出現', async () => {
  const { calls, concerns } = await run(STANDARD_REQ, ['undeclared-file.ts']);
  // issue #544 統合後は label 'danger-grep' が唯一の呼び出し（shape 判定 + declared-path 監査が同一応答の files を参照）
  assert.equal(calls.filter((c) => c.label === 'danger-grep').length, 1, '(E) danger-grep は 1 回のはず');
  // データ echo: shape 判定と宣言外監査が同一スナップショットを参照している実証
  assert.ok(JSON.stringify(concerns).includes('undeclared-file.ts'), '(E) review に渡る concern に undeclared-file.ts が含まれるはずだが見つからなかった');
});

test('[ephemeral-paths-routing] (F) non-ephemeral 宣言外 1 件 → shape===micro だが lite route に入らず、宣言外 concern を review に渡す', async () => {
  const { result, concerns } = await run(MICRO_REQ, ['leftover-handoff.md']);
  assert.equal(result.shape, 'micro', '(F) declared count=0 → classifyShape(req,0) → micro。宣言外は size 信号にしない');
  // 宣言外は size 信号ではなく監査信号 — shape には混ぜず、フル review の強制 + concern 注入で扱う
  assert.equal(result.route, 'full', '(F) 宣言外のある micro が lite route に入っている');
  assert.ok(JSON.stringify(concerns).includes('leftover-handoff.md'), '(F) review に渡る concern に leftover-handoff.md が含まれるはずだが見つからなかった');
});
