// _lib/green-fix-routing.test.mjs
// Validate の green-fix（test 1 回目 red → green-fix#1 → test 2 回目 green）が review の判定の依頼に届ける内容を、
// 3 シナリオの共有 run で検査する。各シナリオは 1 回だけ sandbox 実行し、検査ごとに test を分ける。
// green-fix の申告と監査 concern は CONCERN-* の ledger item になり、nested pr-iterate の引数（judgement.concerns）で
// full review の「未解消 concern 一覧」に渡る（review が concern_resolutions で解消・残存を返す）。
//
//   standard: green-fix の申告（files / summary / concerns）が judgement.concerns に echo される
//   micro:    実効 shape micro でも green-fix が 1 回あれば lite route に入らず full review に進み、
//             judgement.concerns に green-fix 監査 concern（`[#n] <summary>` と files の echo）が入る
//             （evalForced の `|| greenFixCount > 0` 分岐の regression guard）
//   zero:     green-fix 0 回の負の制御群 — judgement.concerns に green-fix 監査 concern が入らない
//
// 「テスト弱体化」等の日本語文言は言い回し変更で落ちるため pin しない（issue #636 AC-1）。
// 観測は greenFixAuditEcho（test-helpers/dev-flow-markers.mjs）の構造的な echo で行う。
//
// Run: npx vitest run _lib/green-fix-routing.test.mjs
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runDevFlowInSandbox, assertNoCrash, shapeOverrides, prIterateStub } from './test-helpers/vm-sandbox.mjs';
import { greenFixAuditEcho } from './test-helpers/dev-flow-markers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const devFlowSrc = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const GREEN_FIX_FILE = 'src/foo.test.ts';
const CONCERN_MARKER = 'GREEN_FIX_CONCERN_MARKER';

const failOnce = { 'test#1': { tests: 'failed', green: false, summary: 'assert mismatch in foo.test' } };
const greenFix = (summary, concerns = []) => ({
  'green-fix#1': { status: 'DONE', task_id: 'issue-1', files: [GREEN_FIX_FILE], summary, concerns },
});

const SCENARIOS = {
  standard: {
    ...failOnce,
    ...greenFix('typo修正: 期待値が古いAPIを参照していた', [`${CONCERN_MARKER}: retry ロジックに未検証の race が残る`]),
  },
  micro: { ...shapeOverrides('micro'), ...failOnce, ...greenFix('typo修正') },
  zero: {},
};

const runs = new Map();

async function run(name) {
  if (!runs.has(name)) {
    runs.set(name, (async () => {
      // nested pr-iterate に渡った引数（review の判定の依頼を含む）
      const stub = prIterateStub();
      let prArgs = null;
      const { ctx, calls, logs } = makeDevFlowSandbox({
        overrides: SCENARIOS[name],
        workflow: async (wfName, wargs) => { prArgs = wargs; return stub(wfName, wargs); },
      });
      const error = await runDevFlowInSandbox(devFlowSrc, ctx);
      return { calls, logs, error, prArgs };
    })());
  }
  return runs.get(name);
}

const labels = (calls) => calls.map((c) => c.label).join(', ');
const evaluatorCalls = (calls) => calls.filter((c) => c.agentType === 'dev-flow:evaluator');
// review の「未解消 concern 一覧」に渡る concern の文面
const concernTexts = (prArgs) => (prArgs?.judgement?.concerns ?? []).map((c) => String(c.text));

// ---- 全シナリオ: crash guard と green-fix 回数の sanity ----

for (const [name, expectGreenFix] of [['standard', true], ['micro', true], ['zero', false]]) {
  test(`[green-fix-routing] ${name}: dev-flow.js が sandbox で ReferenceError / SyntaxError を throw しない`, async () => {
    assertNoCrash((await run(name)).error, `green-fix-routing/${name}`);
  });

  test(`[green-fix-routing] ${name}: green-fix call が${expectGreenFix ? ' 1 回以上' : ' 0 件'}発生する`, async () => {
    const { calls } = await run(name);
    const greenFixCalls = calls.filter((c) => c.label.startsWith('green-fix'));
    if (expectGreenFix) {
      assert.ok(greenFixCalls.length >= 1, `green-fix label の call が 1 回以上発生すべきだが ${greenFixCalls.length} 回だった (全 labels: ${labels(calls)})`);
    } else {
      assert.equal(greenFixCalls.length, 0, `green-fix label の call が 0 件であるべきだが ${greenFixCalls.length} 件あった (全 labels: ${labels(calls)})`);
    }
  });

  test(`[green-fix-routing] ${name}: full review（nested pr-iterate）に進み、PR の前後とも evaluator を起動しない`, async () => {
    const { calls, prArgs } = await run(name);
    assert.ok(prArgs != null, `nested pr-iterate が起動していない (全 labels: ${labels(calls)})`);
    assert.equal(evaluatorCalls(calls).length, 0, `review の判定が新しい run で evaluator を起動した (全 labels: ${labels(calls)})`);
  });
}

// ---- standard: review の判定の依頼への echo ----

test('[green-fix-routing] standard: judgement.concerns に green-fix が変更したファイル・summary が含まれる（state→review のデータ echo）', async () => {
  const { prArgs } = await run('standard');
  const texts = concernTexts(prArgs);
  assert.ok(texts.some((t) => t.includes(GREEN_FIX_FILE) && t.includes('typo修正')), `judgement.concerns に green-fix が変更したファイル '${GREEN_FIX_FILE}' と summary 'typo修正' が含まれていない:\n${texts.join('\n')}`);
});

test('[green-fix-routing] standard: judgement.concerns に green-fix の concerns（GREEN_FIX_CONCERN_MARKER）が含まれる（green-fix concerns → review の未解消 concern 一覧に到達）', async () => {
  const { prArgs } = await run('standard');
  const texts = concernTexts(prArgs);
  assert.ok(texts.some((t) => t.includes(CONCERN_MARKER)), `judgement.concerns に '${CONCERN_MARKER}' が含まれていない:\n${texts.join('\n')}`);
  // review が concern_resolutions で返せるよう、各 concern は ledger の id（CONCERN-<n>）と対で渡る
  for (const c of prArgs.judgement.concerns) assert.match(c.id, /^CONCERN-\d+$/);
});

// ---- micro: green-fix による full review の強制と監査 concern の注入 ----

test('[green-fix-routing] micro: 実効 shape が micro で、green-fix 1 回が full review の強制条件になり lite route に入らない', async () => {
  const { logs, calls } = await run('micro');
  assert.equal(calls.filter((c) => c.label === 'pr-review-lite').length, 0, `green-fix のある micro は lite route に入らないはず: ${labels(calls)}`);
  assert.ok(logs.some((l) => l.startsWith('shape: micro')), `実効 shape が micro になっていない:\n${logs.filter((l) => l.startsWith('shape:')).join('\n')}`);
});

test('[green-fix-routing] micro: judgement.concerns に green-fix 監査 concern（files / summary の echo）が入る', async () => {
  const { prArgs } = await run('micro');
  const echo = greenFixAuditEcho(1, 'typo修正');
  const texts = concernTexts(prArgs);
  assert.ok(
    texts.some((t) => t.includes(echo) && t.includes(GREEN_FIX_FILE)),
    `micro + green-fix 発生時: judgement.concerns に green-fix 監査 concern（'${echo}' と変更ファイル ${GREEN_FIX_FILE} の echo）が含まれるべきだが含まれていない:\n${texts.join('\n')}`,
  );
});

// ---- zero: 負の制御群 ----

test('[green-fix-routing] zero: green-fix 0 回経路では judgement.concerns に green-fix 監査 concern が入らない', async () => {
  const { prArgs } = await run('zero');
  const withAudit = concernTexts(prArgs).filter((t) => t.includes(greenFixAuditEcho(1, '')));
  assert.equal(withAudit.length, 0, `green-fix 0 回経路: judgement.concerns に green-fix 監査 concern が含まれてはいけないが ${withAudit.length} 件含まれていた:\n${withAudit.join('\n')}`);
});
