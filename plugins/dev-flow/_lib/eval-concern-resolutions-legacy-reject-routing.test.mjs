// issue #614: concern_resolutions[] の旧 resolved boolean キー / out-of-enum resolution が
// dev-flow の実行経路で silent 無視されず明示 error になることを VM sandbox で固定する。
//
// normalizeConcernResolution（_lib/evaluator-contract.mjs）が throw する 2 パターンを、
// review の判定を ledger に反映する finalize（dev-flow-finalize.js）が素通ししないことを回帰させる。
// 子の throw は親（dev-flow.js）が受け、判定を通ったものとして扱わずに HOLD で終える。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const IMPL_WITH_CONCERN = { status: 'DONE_WITH_CONCERNS', task_id: 'issue-1', files: ['src/x.ts'], summary: 's', concerns: ['CONCERN マーカー: ORDER BY 検証が未実装'] };

async function runWith(concernResolutions) {
  const { ctx, calls } = makeDevFlowSandbox({
    overrides: { 'impl:serial:issue-1': IMPL_WITH_CONCERN },
    workflow: prIterateStub({ judgement: { concern_resolutions: concernResolutions } }),
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assert.equal(error, null, `dev-flow-finalize の throw は親が HOLD で受けるはずが abort した: ${error?.message}`);
  assert.equal(typeof result?.finalize_error, 'string', '明示 error で判定を確定できず HOLD で終わるはずが、判定を通った（silent 無視されている）');
  assert.equal(result.merge_tier, 'HOLD');
  assert.ok(!calls.some((c) => c.label === 'post-summary'), '判定を確定できなかった run で終端サマリーを投稿しようとした');
  assert.doesNotMatch(result.finalize_error, /is not defined|SyntaxError/, `想定外のクラッシュ: ${result.finalize_error}`);
  return result.finalize_error;
}

test('[eval-concern-resolutions][#614] 旧 boolean キー resolved は明示 error で判定を確定できず HOLD になる', async () => {
  const err = await runWith([{ id: 'CONCERN-1', resolved: true, evidence: 'x' }]);
  assert.match(err, /resolved/, `finalize_error に旧キー resolved への言及が無い: ${err}`);
});

test('[eval-concern-resolutions][#614] out-of-enum resolution は明示 error で判定を確定できず HOLD になる', async () => {
  const err = await runWith([{ id: 'CONCERN-1', resolution: 'maybe', evidence: 'x' }]);
  assert.match(err, /out-of-enum|resolution/, `finalize_error が enum 外を示していない: ${err}`);
});
