// 判定する側の test_files 受理条件（test_discovery）は Setup が解決したテストコマンド（dev-flow-test-commands の
// 返り値。redgreen-verify が --commands で読むのと同じもの）から注入する（issue #1279）。
// dev-flow.js を VM で実行し、review に渡る判定の依頼（pr-iterate の引数 judgement.test_discovery_note）と、
// fix の入った run の final-ac-reconcile の prompt に、解決したコマンドと解決元が載り、言語別の受理 glob が載らないことを観測する。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, testCommandsPrepareResponse, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const GLOBS = ['*.test.mjs', '*.test.ts', '*.test.tsx', 'test_*.py', '*_test.py', '*.bats'];

/** review に渡る判定の依頼の test_discovery_note を返す。 */
async function reviewNote(prepare, name) {
  let prArgs = null;
  const stub = prIterateStub();
  const { ctx, calls } = makeDevFlowSandbox({
    overrides: { 'resolve-test-commands': prepare },
    workflow: async (wfName, wargs) => { prArgs = wargs; return stub(wfName, wargs); },
  });
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, name);
  assert.ok(prArgs != null, `nested pr-iterate が起動していない (全 labels: ${calls.map((c) => c.label).join(', ')})`);
  const note = prArgs.judgement?.test_discovery_note;
  assert.equal(typeof note, 'string', 'judgement.test_discovery_note が string でない');
  return note;
}

test('[test-discovery] review に渡る判定の依頼に解決した files_command と解決元が載り、言語別の受理 glob は載らない', async () => {
  const note = await reviewNote(
    testCommandsPrepareResponse({ source: 'user_config', commands: [{ dir: '.', full_command: 'uv run pytest', files_command: 'uv run pytest {files}' }], sources: [] }),
    'user-config');
  assert.ok(note.includes('test_discovery（'));
  assert.ok(note.includes('解決元は user 設定。`uv run pytest {files}` の {files} に test_files を入れて実行する'), note);
  for (const g of GLOBS) assert.ok(!note.includes(g), `判定の依頼に受理 glob ${g} が載っている`);
});

test('[test-discovery] 解決元が tests/run-*.sh なら判定の依頼は script のパスを載せる', async () => {
  const note = await reviewNote(testCommandsPrepareResponse(), 'runners');
  assert.ok(note.includes('解決元は base の tests/run-*.sh（tests/run-unit.sh）'), note);
});

test('[test-discovery] テストコマンドが未解決なら判定の依頼は test_files を挙げず inspection にさせる', async () => {
  const note = await reviewNote({ ok: false, error: 'origin/main を解決できない' }, 'unresolved');
  assert.ok(note.includes('test_discovery（'));
  assert.ok(note.includes('テストコマンド未解決'));
});

test('[test-discovery] fix の入った run では final-ac-reconcile の prompt にも同じ受理条件が載る', async () => {
  const { ctx, calls } = makeDevFlowSandbox({
    overrides: {
      'resolve-test-commands': testCommandsPrepareResponse({ source: 'user_config', commands: [{ dir: '.', full_command: 'uv run pytest', files_command: 'uv run pytest {files}' }], sources: [] }),
      'reconcile-sync': { ok: true, head: 'a'.repeat(40) },
      'changed-files-final': { files: [] },
      'test#final': { tests: 'passed', green: true, summary: '' },
    },
    workflow: prIterateStub({ result: { iterations: 2, fixes_applied: 1 } }),
  });
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'fix-run');
  const final = calls.find((c) => c.label === 'final-ac-reconcile');
  assert.ok(final, `final-ac-reconcile が呼ばれていない (全 labels: ${calls.map((c) => c.label).join(', ')})`);
  assert.ok(final.prompt.includes('解決元は user 設定。`uv run pytest {files}` の {files} に test_files を入れて実行する'), final.prompt.slice(0, 800));
  for (const g of GLOBS) assert.ok(!final.prompt.includes(g), `final-ac-reconcile prompt に受理 glob ${g} が載っている`);
});
