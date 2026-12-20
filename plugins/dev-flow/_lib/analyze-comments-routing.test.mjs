// _lib/analyze-comments-routing.test.mjs
// Guard test: issue comments を判定に届ける給電元の pin。
//
// comment が本文の要件を変えるかは、prerun（prerun-analyze.sh）が state file に comment を書いて依頼し、analyze ゲートの
// 判定役（issue-intent-judge）が答える。各場合の行き先（進む・止まる）は analyze-contract-routing.test.mjs の (k) と
// dev-flow/scripts/prerun-analyze.bats が持つ。ここは comment と報告者が analyze-issue.sh の出力に載ることだけを見る。
//
//   静的 pin:
//     analyze-issue.sh の gh --json フィールド列に comments / author が含まれる（contract 出力の comments[] /
//     issue_author の給電元）
//   T3: comment の無い issue → implementer 呼び出し >= 1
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

async function run(analyze) {
  const { ctx, calls, logs } = makeDevFlowSandbox({ extra: { args: analyzeArgs(1, analyze) } });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'analyze-comments-routing');
  assert.equal(error, null, `run が throw してはならないが: ${error?.message}`);
  return { calls, logs, result };
}
const implCount = (calls) => calls.filter((c) => c.agentType === 'dev-flow:dev-implementer').length;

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

test('[analyze-comments-routing] T3: comment の無い issue → implementer 呼び出し >= 1', async () => {
  const { calls, result } = await run({});
  assert.notEqual(result?.status, 'needs_clarification');
  assert.ok(implCount(calls) >= 1);
});
