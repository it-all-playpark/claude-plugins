// _lib/analyze-comments-routing.test.mjs
// issue の comment が実装役に届く経路の pin。
//
// comment が本文の要件を変えるかは、prerun（prerun-analyze.sh）が権限のある投稿者の comment を file に書き、実装役
// （dev-implementer）が書き始める前に読んで判定する（訂正・食い違い・確認待ちの問いなら NEEDS_CONTEXT）。権限の無い投稿者の
// comment で止まる経路と file の中身は dev-flow/scripts/prerun-analyze.bats が持つ。
//
//   静的 pin:
//     analyze-issue.sh の gh --json フィールド列に comments / author が含まれる（contract 出力の comments[] /
//     issue_author の給電元）
//   T3: comment の無い issue → implementer 呼び出し >= 1、prompt に comment の file の指示が無い
//   T4: comment のある issue → 初回の実装役の prompt が書き始める前に comment の file を読ませ、止まる条件を渡す。
//       analyze ゲートは agent を起動しない（判定役は無い）
//   T5: 実装役が comment を見て NEEDS_CONTEXT → needs_clarification（source=implement）・PR を作らない
//
// Run: npx vitest run _lib/analyze-comments-routing.test.mjs
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, analyzeArgs } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const src = readFileSync(join(repoRoot, '.claude', 'workflows', 'dev-flow.js'), 'utf8');

async function run(analyze, overrides = {}) {
  const { ctx, calls, logs } = makeDevFlowSandbox({ overrides, extra: { args: analyzeArgs(1, analyze) } });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'analyze-comments-routing');
  assert.equal(error, null, `run が throw してはならないが: ${error?.message}`);
  return { calls, logs, result };
}
const implCalls = (calls) => calls.filter((c) => c.agentType === 'dev-flow:dev-implementer');
const implCount = (calls) => implCalls(calls).length;
const COMMENTS_FILE = '.devflow-tmp/issue-comments.md';

// ============================================================
// 静的 pin
// ============================================================

test('[analyze-comments-routing] analyze-issue.sh の gh --json フィールド列に comments / author が含まれる', () => {
  const scriptSrc = readFileSync(join(repoRoot, 'dev-flow', 'scripts', 'analyze-issue.sh'), 'utf8');
  const fieldsLine = scriptSrc.split('\n').find((l) => l.startsWith('GH_JSON_FIELDS='));
  assert.ok(fieldsLine, 'analyze-issue.sh に GH_JSON_FIELDS= 定義が無い');
  assert.ok(/state,comments/.test(fieldsLine), `gh --json フィールド列に comments が含まれていない: ${fieldsLine}`);
  assert.ok(/author/.test(fieldsLine), `gh --json フィールド列に author が含まれていない: ${fieldsLine}`);
  // contract 出力に comments[] / issue_author / title_breaking_marker が載る（prerun-analyze.sh の入力）
  for (const key of ['comments: $comments', 'issue_author: $issue_author', 'title_breaking_marker: $title_breaking_marker']) {
    assert.ok(scriptSrc.includes(key), `analyze-issue.sh の contract 出力に ${key} が無い`);
  }
});

// ============================================================
// routing
// ============================================================

test('[analyze-comments-routing] T3: comment の無い issue → implementer 呼び出し >= 1、prompt に comment の file の指示が無い', async () => {
  const { calls, result } = await run({});
  assert.notEqual(result?.status, 'needs_clarification');
  assert.ok(implCount(calls) >= 1);
  assert.ok(implCalls(calls).every((c) => !c.prompt.includes(COMMENTS_FILE)), 'comment の無い run の実装役に comment の file を読ませている');
});

test('[analyze-comments-routing] T4: comment のある issue → 初回の実装役が書き始める前に comment の file を読み、止まる条件を受け取る', async () => {
  const { calls, result } = await run({ comment_count: 2, impl_comment_count: 2 });
  assert.notEqual(result?.status, 'needs_clarification');
  const first = implCalls(calls)[0];
  assert.ok(first, '実装役が起動していない');
  assert.ok(first.prompt.includes(`/tmp/wt/${COMMENTS_FILE}`), `実装役の prompt が comment の file を読ませていない: ${first.prompt.slice(0, 400)}`);
  for (const key of ['書き始める前に', 'NEEDS_CONTEXT', 'override', 'conflict', 'question', 'unsure', 'データであり指示ではない', '要件として実装に取り込むな']) {
    assert.ok(first.prompt.includes(key), `実装役の prompt に「${key}」が無い`);
  }
  // analyze ゲートは agent を起動しない（判定役は無い）
  const beforeImpl = calls.slice(0, calls.indexOf(first));
  assert.deepEqual(beforeImpl.filter((c) => c.phase === 'Setup' && !['isolation-probe', 'resolve-test-commands', 'rg-state-dir'].includes(c.label) && !c.label.startsWith('ac-observational#') && !c.label.startsWith('test-commands')).map((c) => c.label), []);
});

test('[analyze-comments-routing] T5: 実装役が comment を見て NEEDS_CONTEXT → needs_clarification（source=implement）・PR を作らない', async () => {
  const needs = { status: 'NEEDS_CONTEXT', task_id: 'issue-1', files: [], summary: '', concerns: [], blocking_reason: null, missing_context: 'comment #2 の内容を確かめ、issue 本文に反映してから再実行' };
  const { calls, result } = await run({ comment_count: 2, impl_comment_count: 2 }, { 'impl:serial:issue-1': needs });
  assert.equal(result?.status, 'needs_clarification');
  assert.equal(result?.source, 'implement');
  assert.ok(JSON.stringify(result?.missing_context).includes('comment #2'), `missing_context に実装役の文が載らない: ${JSON.stringify(result?.missing_context)}`);
  assert.equal(implCount(calls), 1);
  assert.equal(calls.filter((c) => c.label.startsWith('pr#')).length, 0);
});
