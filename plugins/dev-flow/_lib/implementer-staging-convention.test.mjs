// dev-implementer.md は sandbox write-deny（issue #216 リトライで実証）のため、配置規約は dev-flow.js が
// 全実装 spawn prompt（Implement / green-fix / 差し戻し）に注入する。本テストはその注入を VM 挙動で
// pin する（issue #636 で自然言語文言 pin を VM 挙動へ置換、issue #673 で dev-implementer 一本に追随）。
//
// 問題: 実装 agent が evaluator.staged.md / fm_*.txt 等の一時ファイルを worktree 直下に残すと
//       `git status --porcelain --untracked-files=all` ベースの realized-diff が膨張し、
//       realized count の膨張による shape 誤判定や 30 件超の CONCERN スパムが起きる（issue #216）。
//
// このテストは:
//   (2b) 実装 prompt が一時ファイルの削除を指示しない（否定側 pin。AC-3 許可）
//   (3) routing: 標準経路の dev-implementer 呼び出し全件の prompt に規約トークンが含まれる
//   (4) routing: green-fix#1（Validate red→green-fix 経路）の prompt にも規約トークンが含まれる
//   (5) routing: 差し戻し（pre-push hook の失敗 → reimpl-push-hook）の prompt にも規約トークンが含まれる
// を assert する。agent 定義ファイルは一切読まない。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash } from './test-helpers/vm-sandbox.mjs';
import { DEV_FLOW_SCENARIOS } from './test-helpers/dev-flow-scenarios.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const IMPLEMENTER = 'dev-flow:dev-implementer';

// ============================================================
// Part 1: 否定側 pin（VM 挙動）
// ============================================================

// (2b) .devflow-tmp/ の後始末を指示しない（isEphemeralPath が realized-diff から除外するため不要）。
// 削除を指示すると agent が一時 dir の削除コマンドを組み立て、実行制御に弾かれて turn を失う。
test('[staging-convention] 実装 prompt が一時ファイルの削除を指示しない', async () => {
  const { ctx, calls } = makeDevFlowSandbox();
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, '2b');
  const implCalls = calls.filter((c) => c.agentType === IMPLEMENTER);
  assert.ok(implCalls.length >= 1, 'dev-implementer が呼ばれていない');
  for (const c of implCalls) {
    for (const forbidden of ['削除せよ', '削除する', '完了前に削除']) {
      assert.ok(!c.prompt.includes(forbidden), `prompt (label=${c.label}) に削除指示 "${forbidden}" が含まれている（.devflow-tmp/ は realized-diff から除外済みで後始末は不要）`);
    }
  }
});

// ============================================================
// Part 2: behavioral routing pin（VM sandbox、共有 helper 使用）
// 規約トークン（'.devflow-tmp' / 'TMPDIR' / 'staged'）が実際に injected な prompt へ
// verbatim 到達することを、標準経路・green-fix 経路・差し戻し経路の 3 通りで検証する。
// ============================================================

function assertTokens(call, label) {
  assert.ok(call != null, `label === '${label}' の call が見つからない`);
  assert.equal(call.agentType, IMPLEMENTER, `${label} の agentType が ${call.agentType}（dev-implementer のはず）`);
  for (const token of ['.devflow-tmp', 'TMPDIR', 'staged']) {
    assert.ok(call.prompt.includes(token), `${label} prompt に '${token}' が含まれない。STAGING_CONVENTION が注入されていない`);
  }
}

// (3) routing: 標準経路の dev-implementer 呼び出し全件に規約トークンが含まれる
test('[staging-convention] routing: 標準経路の dev-implementer prompt 全件に規約トークンが含まれる', async () => {
  const { ctx, calls } = makeDevFlowSandbox();
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'staging-convention-standard');
  const implCalls = calls.filter((c) => c.agentType === IMPLEMENTER);
  assert.ok(implCalls.length >= 1, 'dev-implementer が呼ばれていない（0 件）');
  for (const c of implCalls) assertTokens(c, c.label);
});

// (4) routing: Validate red→green-fix 経路（green-fix#1）の prompt にも規約トークンが含まれる
test('[staging-convention] routing: green-fix#1 prompt に規約トークンが含まれる', async () => {
  const { ctx, calls } = makeDevFlowSandbox({
    overrides: { 'test#1': { tests: 'failed', green: false, summary: 'assert mismatch' } },
  });
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'staging-convention-greenfix');
  assertTokens(calls.find((c) => c.label === 'green-fix#1'), 'green-fix#1');
});

// (5) routing: 差し戻し経路の prompt にも規約トークンが含まれる（PR phase の push が pre-push hook で失敗 → reimpl-push-hook）
test('[staging-convention] routing: 差し戻し（reimpl-push-hook）prompt に規約トークンが含まれる', async () => {
  const { ctx, calls } = makeDevFlowSandbox({ overrides: DEV_FLOW_SCENARIOS['push-hook-reimpl'].overrides });
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'staging-convention-reimpl');
  assertTokens(calls.find((c) => c.label === 'reimpl-push-hook:serial:issue-1'), 'reimpl-push-hook:serial:issue-1');
});
