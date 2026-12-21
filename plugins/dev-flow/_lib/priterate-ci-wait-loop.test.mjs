// pr-iterate.js の CI gate が script 側 poll ループで、2 回目以降の poll を待機 + 判定の 1 spawn
// （ci-wait-check）で行うことの検証（issue #663 / #805）。
//
// - CI 待ちが script 側ループで、総待機の上限は args.ci_wait_ceiling_seconds（prerun が base branch の CI 所要時間から
//   決めた値。未指定は CI_WAIT_CEILING_SECONDS=300）で決まり、poll 回数の上限もそこから導く（issue #1046）。
//   nested（dev-flow）・単体起動（wrapper の caller:'standalone'）で同じ扱い。
// - ci_wait_seconds / ci_poll_attempts が script 側積算で現行と同じキー・意味（(N-1)×M / N）で return 値に載る。
// - ceiling 到達時は ci_pending 終端（ci_error にならない）。CI failed は現行どおり fix loop へ。
// - 1 回目の poll は ci-check 単体（待機なし）、2 回目以降は `/plugin/libexec/check-ci --wait <秒>` の 1 単文を
//   1 spawn（stdout-relay）で行い、独立した ci-wait spawn は無い。
// - 中継の返り値は check-ci の stdout の 1 行目を写した文字列 1 フィールド（{stdout}）。workflow が parse するので、
//   ci-wait-check が slept:true・status:passed の stdout を返せば ci_pending で終わらず CI gate を passed で抜ける
//   （object を組み立て直させる形では、転写の揺れで hook に拒否されて待機 0 秒の ci_pending になった。issue #1392）。
// - ci-wait-check の実待機不成立（{stdout: ""} / null / throw / slept:false の stdout）は待機にも poll にも数えず、同じ応答の
//   status も採らずに見送って次の ci-wait-check へ進む。見送りが gate ごとに CI_WAIT_MISS_TOLERANCE 回を超えたら
//   ci_pending で終端する（GitHub の一時的な失敗 1 回で、通る CI を ci_pending にしない）。
// - review が request-changes の round・security review が critical/major を返した round は ci-wait-check を起動せず fix へ進む
//   （issue #1100）。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makePrIterateSandbox, runWorkflowCapture, assertNoCrash, securityReviewHeadOf } from './test-helpers/vm-sandbox.mjs';
import { CI_RELAY_STDOUT, CI_WAIT_MISS_TOLERANCE, checkCiCommand, ciWaitCheckPrompt } from './ci-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const prIteratePath = join(here, '..', '.claude', 'workflows', 'pr-iterate.js');
const src = readFileSync(prIteratePath, 'utf8');

async function run(overrides, args) {
  const { ctx, calls } = makePrIterateSandbox({ overrides, ...(args ? { args } : {}) });
  const { result, error } = await runWorkflowCapture(src, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'priterate-ci-wait-loop');
  return { result, error, calls };
}

const ciPending = { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] };
const waitedPending = { slept: true, ...ciPending };
const waitedPassed = { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] };
const waitLabels = (calls) => calls.filter((c) => c.label.startsWith('ci-wait-check#')).map((c) => c.label);

test('[ci-wait-loop] pending → passed: ci-check#1 が pending、ci-wait-check#1.2（待機 + 判定の 1 spawn）が passed → lgtm、ci_wait_seconds=45 / ci_poll_attempts=2', async () => {
  const { result, error, calls } = await run({
    'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] },
    'ci-wait-check#1.2': { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] },
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'lgtm', `pending→passed で lgtm へ進むべきだが '${result?.status}' だった`);
  assert.equal(result?.ci_wait_seconds, 45, `ci_wait_seconds は 45 であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 2, `ci_poll_attempts は 2 であるべきだが ${result?.ci_poll_attempts} だった`);

  const ciCheck1 = calls.find((c) => c.label === 'ci-check#1');
  assert.ok(ciCheck1 != null, "1 回目の poll は label==='ci-check#1' の ci-check 単体であるべき");
  assert.ok(!ciCheck1.prompt.includes('ci-wait'), `1 回目の poll（ci-check#1）は待機しないべき。prompt: ${ciCheck1.prompt.slice(0, 500)}`);

  const wc = calls.find((c) => c.label === 'ci-wait-check#1.2');
  assert.ok(wc != null, "label==='ci-wait-check#1.2' の呼び出しが存在するべき");
  assert.equal(wc.agentType, 'dev-flow:stdout-relay', `ci-wait-check#1.2 の agentType が想定と異なる: ${wc.agentType}`);
  assert.equal(wc.prompt, ciWaitCheckPrompt({ pluginRoot: '/plugin', pr: 5, repo: 'acme/skills', seconds: 45 }), 'ci-wait-check の呼び出し側は canonical の ciWaitCheckPrompt() をそのまま使うべき');
  assert.equal(JSON.stringify(wc.schema), JSON.stringify(CI_RELAY_STDOUT), 'ci-wait-check の schema は canonical の CI_RELAY_STDOUT であるべき');
  assert.ok(wc.prompt.endsWith(`\n${checkCiCommand({ pluginRoot: '/plugin', pr: 5, repo: 'acme/skills', wait: 45 })}`), `1 spawn 内で待機と取得を check-ci --wait の 1 単文で行わせるべき。prompt: ${wc.prompt.slice(-300)}`);

  assert.equal(calls.filter((c) => c.label.startsWith('ci-wait#')).length, 0, '独立した ci-wait spawn を出さないべき');
});

// check-ci --wait が実際に出す形の stdout（全キー）。中継はこの 1 行を文字列のまま {stdout} に入れて返す
const WAIT_PASSED_STDOUT = JSON.stringify({
  slept: true, passed: 3, failed: 0, pending: 0, skipped: 1, failed_checks: [], pending_checks: [], status: 'passed',
  head_sha: 'a'.repeat(40), waited_seconds: 0, poll_attempts: 1, epoch: 1700000000, next_action: 'done',
});

test('[ci-wait-loop] ci-check#1 が pending・ci-wait-check#1.2 が slept:true, status:passed の stdout の文字列を返すと、ci_pending で終わらず CI gate を passed で抜け ci_wait_seconds=45', async () => {
  const { result, error, calls } = await run({
    'ci-check#1': { stdout: JSON.stringify({ passed: 2, failed: 0, pending: 1, skipped: 1, failed_checks: [], pending_checks: [{ name: 'e2e', state: 'IN_PROGRESS' }], status: 'pending', head_sha: 'a'.repeat(40), waited_seconds: 0, poll_attempts: 1, epoch: 1699999955, next_action: 'poll' }) },
    'ci-wait-check#1.2': { stdout: WAIT_PASSED_STDOUT },
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.notEqual(result?.status, 'ci_pending', 'CI が通っているのに ci_pending で終わってはならない');
  assert.equal(result?.status, 'lgtm', `CI gate を passed で抜けて lgtm になるべきだが '${result?.status}' だった`);
  assert.equal(result?.ci_last_status, 'passed');
  assert.equal(result?.ci_wait_seconds, 45, `ci_wait_seconds は 45 であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 2);
  assert.equal(calls.filter((c) => c.label.startsWith('ci-wait-check#')).length, 1);
});

test('[ci-wait-loop] ceiling: 常に pending なら ci-check 1 回 + ci-wait-check 6 回で ci_pending 終端（ci_error にならない）、ci_wait_seconds=270 / ci_poll_attempts=7', async () => {
  const overrides = { 'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] } };
  for (let k = 2; k <= 7; k++) overrides[`ci-wait-check#1.${k}`] = waitedPending;

  const { result, error, calls } = await run(overrides);

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'ci_pending', `ceiling 到達で ci_pending 終端すべきだが '${result?.status}' だった`);
  assert.notEqual(result?.status, 'ci_error', 'ceiling 到達は ci_error であってはならない');
  assert.equal(result?.ci_wait_seconds, 270, `ci_wait_seconds は 270 であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 7, `ci_poll_attempts は 7 であるべきだが ${result?.ci_poll_attempts} だった`);

  const ciCheckCalls = calls.filter((c) => c.label.startsWith('ci-check#'));
  const waitCheckCalls = calls.filter((c) => c.label.startsWith('ci-wait-check#'));
  assert.equal(ciCheckCalls.length, 1, `ci-check# 呼び出しは 1 回目の poll だけであるべきだが ${ciCheckCalls.length} 回だった`);
  assert.equal(waitCheckCalls.length, 6, `ci-wait-check# 呼び出しは 6 回であるべきだが ${waitCheckCalls.length} 回だった`);
  assert.equal(ciCheckCalls.length + waitCheckCalls.length, 7, 'poll 1 回 = spawn 1 本（判定 spawn 合計は ciMaxPolls(300)=7）');
  assert.equal(result?.ci_wait_ceiling_seconds, 300, `上限が渡されないときは 300 秒であるべきだが ${result?.ci_wait_ceiling_seconds} だった`);
});

// ---- 上限を args.ci_wait_ceiling_seconds で受ける（issue #1046） ----

const NESTED_DEVFLOW = { caller: 'dev-flow', cwd: '/tmp/wt', head_ref: 'feature/x', base_ref: 'main', repo: 'acme/skills' };
const NESTED_STANDALONE = { ...NESTED_DEVFLOW, caller: 'standalone' };

for (const [name, nested] of [['nested（dev-flow）', NESTED_DEVFLOW], ['単体起動（standalone）', NESTED_STANDALONE]]) {
  test(`[ci-wait-loop] ${name}: 上限 600 秒なら 300 秒を超えて待ち、9 回目の poll（360 秒待機後）の passed で lgtm`, async () => {
    const overrides = { 'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] } };
    for (let k = 2; k <= 8; k++) overrides[`ci-wait-check#1.${k}`] = waitedPending;
    overrides['ci-wait-check#1.9'] = { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] };

    const { result, error, calls } = await run(overrides, { pr: 5, ci_wait_ceiling_seconds: 600, nested });

    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(result?.status, 'lgtm', `上限 600 秒では 360 秒待った後の passed で lgtm になるべきだが '${result?.status}' だった`);
    assert.equal(result?.ci_wait_seconds, 360, `ci_wait_seconds は 360（300 超）であるべきだが ${result?.ci_wait_seconds} だった`);
    assert.equal(result?.ci_poll_attempts, 9);
    assert.equal(result?.ci_wait_ceiling_seconds, 600);
    assert.equal(calls.filter((c) => c.label.startsWith('ci-wait-check#')).length, 8);
  });

  test(`[ci-wait-loop] ${name}: 上限 600 秒で常に pending なら ci-check 1 回 + ci-wait-check 13 回（585 秒）で ci_pending 終端`, async () => {
    const overrides = { 'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] } };
    // 上限を超えて poll したら passed を返す（打ち切らずに 14 回目以降の待機へ進むと lgtm に化けて検出できる）
    for (let k = 2; k <= 14; k++) overrides[`ci-wait-check#1.${k}`] = waitedPending;
    for (let k = 15; k <= 30; k++) overrides[`ci-wait-check#1.${k}`] = { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] };

    const { result, error, calls } = await run(overrides, { pr: 5, ci_wait_ceiling_seconds: 600, nested });

    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(result?.status, 'ci_pending', `上限到達で ci_pending 終端すべきだが '${result?.status}' だった`);
    assert.equal(result?.ci_wait_seconds, 585, `次の 45 秒で 600 を超える 585 秒で打ち切るべきだが ${result?.ci_wait_seconds} だった`);
    assert.equal(result?.ci_poll_attempts, 14, `poll 回数の上限は ciMaxPolls(600)=14 であるべきだが ${result?.ci_poll_attempts} だった`);
    assert.equal(calls.filter((c) => c.label.startsWith('ci-wait-check#')).length, 13);
    assert.equal(result?.ci_wait_ceiling_seconds, 600);
  });
}

test('[ci-wait-loop] args.ci_wait_ceiling_seconds が正の整数でなければ CI を待つ前に明示 throw する', async () => {
  const { ctx, calls } = makePrIterateSandbox({ args: { pr: 5, ci_wait_ceiling_seconds: '600', nested: NESTED_DEVFLOW } });
  const { error } = await runWorkflowCapture(src, ctx, '.claude/workflows/pr-iterate.js');
  assert.match(error?.message ?? '', /args\.ci_wait_ceiling_seconds は正の整数/);
  assert.equal(calls.filter((c) => c.label.startsWith('ci-')).length, 0, 'CI の判定 spawn を起動しないべき');
});

for (const [name, response] of [
  // 中継が check-ci の stdout を返せないとき（exit 非0・hook の拒否を含む）の固定の返り値
  ['{"stdout": ""}', { stdout: '' }],
  ['null', null],
  ['throw', () => { throw new Error('injected'); }],
  // 待機が成立しなかったときに check-ci --wait が出す stdout
  ['slept:false の stdout', { stdout: JSON.stringify({ slept: false, status: 'pending', passed: 0, failed: 0, pending: 0, skipped: 0 }) }],
  ['slept:false なのに status=passed の stdout', { stdout: JSON.stringify({ slept: false, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] }) }],
  // slept:true・passed に見えても check-ci の stdout の形でなければ採らない
  ['JSON として読めない stdout', { stdout: `${WAIT_PASSED_STDOUT.slice(0, 40)}` }],
  ['件数の無い slept:true, status:passed の stdout', { stdout: '{"slept":true,"status":"passed"}' }],
]) {
  test(`[ci-wait-loop] ci-wait-check が ${name} を返し続けるなら、nominal 加算せず判定も採らず、見送りの上限を超えた回で ci_pending 終端する`, async () => {
    const overrides = { 'ci-check#1': ciPending };
    for (let k = 2; k <= CI_WAIT_MISS_TOLERANCE + 2; k++) overrides[`ci-wait-check#1.${k}`] = response;
    const { result, error, calls } = await run(overrides);

    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(result?.status, 'ci_pending', `実待機不成立が続けば ci_pending 終端すべきだが '${result?.status}' だった`);
    assert.equal(result?.ci_wait_seconds, 0, `ci_wait_seconds は 0（実待機不成立を nominal 加算で隠さない）であるべきだが ${result?.ci_wait_seconds} だった`);
    assert.equal(result?.ci_poll_attempts, 1, `ci_poll_attempts は 1（判定を返したのは ci-check#1 だけ）であるべきだが ${result?.ci_poll_attempts} だった`);
    assert.deepEqual(waitLabels(calls), ['ci-wait-check#1.2', 'ci-wait-check#1.3', 'ci-wait-check#1.4'],
      `見送り ${CI_WAIT_MISS_TOLERANCE} 回 + 上限を超えた 1 回で打ち切るべき`);
  });

  test(`[ci-wait-loop] ci-wait-check が 1 回だけ ${name} を返しても、次の ci-wait-check の passed で lgtm（見送った回は待機に数えない）`, async () => {
    const { result, error, calls } = await run({
      'ci-check#1': ciPending,
      'ci-wait-check#1.2': response,
      'ci-wait-check#1.3': waitedPassed,
    });

    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(result?.status, 'lgtm', `1 回の実待機不成立で ci_pending にせず、次の判定で lgtm へ進むべきだが '${result?.status}' だった`);
    assert.equal(result?.ci_wait_seconds, 45, `待機に数えるのは実待機を報告した 1 回だけであるべきだが ${result?.ci_wait_seconds} だった`);
    assert.equal(result?.ci_poll_attempts, 2, `ci_poll_attempts は判定を返した 2 回であるべきだが ${result?.ci_poll_attempts} だった`);
    assert.deepEqual(waitLabels(calls), ['ci-wait-check#1.2', 'ci-wait-check#1.3']);
  });
}

test('[ci-wait-loop] 見送りは gate の合計で数える: 間に判定を挟んだ 2 回は見送り、3 回目で ci_pending 終端する', async () => {
  const twoMisses = {
    'ci-check#1': ciPending,
    'ci-wait-check#1.2': { stdout: '' },
    'ci-wait-check#1.3': waitedPending,
    'ci-wait-check#1.4': { stdout: '' },
  };
  const passed = await run({ ...twoMisses, 'ci-wait-check#1.5': waitedPassed });
  assert.equal(passed.result?.status, 'lgtm', `見送り 2 回までは次の判定を採るべきだが '${passed.result?.status}' だった`);
  assert.equal(passed.result?.ci_wait_seconds, 90);
  assert.equal(passed.result?.ci_poll_attempts, 3);

  const third = await run({ ...twoMisses, 'ci-wait-check#1.5': waitedPending, 'ci-wait-check#1.6': { stdout: '' }, 'ci-wait-check#1.7': waitedPassed });
  assert.equal(third.result?.status, 'ci_pending', `3 回目の見送りで ci_pending 終端すべきだが '${third.result?.status}' だった`);
  assert.equal(third.result?.ci_wait_seconds, 90);
  assert.equal(third.result?.ci_poll_attempts, 3);
  assert.deepEqual(waitLabels(third.calls), ['ci-wait-check#1.2', 'ci-wait-check#1.3', 'ci-wait-check#1.4', 'ci-wait-check#1.5', 'ci-wait-check#1.6'],
    '上限を超えた回の後に ci-wait-check を起動しないべき');
});

test('[ci-wait-loop] 見送りは待機上限を延ばさない: 常に pending なら判定 7 回（270 秒）で ci_pending 終端し、spawn は見送りの分だけ増える', async () => {
  const overrides = { 'ci-check#1': ciPending, 'ci-wait-check#1.2': { stdout: '' }, 'ci-wait-check#1.5': null };
  for (const k of [3, 4, 6, 7, 8, 9, 10]) overrides[`ci-wait-check#1.${k}`] = waitedPending;
  const { result, calls } = await run(overrides);

  assert.equal(result?.status, 'ci_pending');
  assert.equal(result?.ci_wait_seconds, 270, `待機の積算は上限 300 秒に収まる 270 秒であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 7, `判定の回数は ciMaxPolls(300)=7 であるべきだが ${result?.ci_poll_attempts} だった`);
  assert.equal(waitLabels(calls).length, 6 + CI_WAIT_MISS_TOLERANCE, 'ci-wait-check の spawn は判定 6 回 + 見送り 2 回');
});

test('[ci-wait-loop] 見送りの回数は gate ごとに数え直す: round 1 で 2 回見送った後でも round 2 の gate は 2 回まで見送る', async () => {
  const { result, error, calls } = await run({
    'ci-check#1': ciPending,
    'ci-wait-check#1.2': { stdout: '' },
    'ci-wait-check#1.3': { stdout: '' },
    'ci-wait-check#1.4': { slept: true, status: 'failed', passed: 0, failed: 1, pending: 0, skipped: 0, failed_checks: [{ name: 'bats', bucket: 'fail', state: 'FAILURE' }] },
    'ci-check#2': ciPending,
    'ci-wait-check#2.2': { stdout: '' },
    'ci-wait-check#2.3': { stdout: '' },
    'ci-wait-check#2.4': waitedPassed,
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'lgtm', `round 2 の gate も 2 回まで見送って lgtm へ進むべきだが '${result?.status}' だった`);
  assert.equal(result?.iterations, 2);
  assert.equal(result?.ci_wait_seconds, 90);
  assert.deepEqual(waitLabels(calls), ['ci-wait-check#1.2', 'ci-wait-check#1.3', 'ci-wait-check#1.4', 'ci-wait-check#2.2', 'ci-wait-check#2.3', 'ci-wait-check#2.4']);
});

test('[ci-wait-loop] ci-wait-check が slept:true かつ error なら従来どおり ci_error で終端し、待機は積算する', async () => {
  const { result, error } = await run({
    'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] },
    'ci-wait-check#1.2': { slept: true, status: 'error', passed: 0, failed: 0, pending: 0, skipped: 0, failed_checks: [] },
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'ci_error', `slept:true の error 判定は ci_error であるべきだが '${result?.status}' だった`);
  assert.equal(result?.ci_wait_seconds, 45);
  assert.equal(result?.ci_poll_attempts, 2);
});

test('[ci-wait-loop] failed は待たずに即 fix loop へ（ci-wait-check 0 回）', async () => {
  const { result, error, calls } = await run({
    'ci-check#1': { status: 'failed', passed: 0, failed: 1, pending: 0, skipped: 0, failed_checks: [{ name: 'bats', bucket: 'fail', state: 'FAILURE' }] },
    'ci-check#2': { status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] },
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'lgtm', `failed→fix→passed で lgtm へ進むべきだが '${result?.status}' だった`);
  assert.equal(result?.iterations, 2, `2 iteration で終端するべきだが ${result?.iterations} だった`);

  const waitCheckCalls = calls.filter((c) => c.label.startsWith('ci-wait-check#'));
  assert.equal(waitCheckCalls.length, 0, `failed 応答直後は待機を挟まないべきだが ${waitCheckCalls.length} 回呼ばれた`);
  assert.equal(result?.ci_wait_seconds, 0, `ci_wait_seconds は 0 であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 2, `ci_poll_attempts は 2 であるべきだが ${result?.ci_poll_attempts} だった`);
});

// review が request-changes の round・security review が critical/major を返した round は CI を待たずに fix へ進む（issue #1100）。
// security-scope#0 が対象の単体起動（sandbox の既定）なので、security-review#1 は review#1 と並列に走る
const SECURITY_MAJOR = { severity: 'major', topic: 'cmd-injection', file: 'scripts/x.sh', line: 3, description: 'argv を eval に渡している' };
for (const [name, overrides, fixText] of [
  ['review が request-changes', { 'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'null を握りつぶしている', suggestion: '' }], summary: 'ng' } }, 'null を握りつぶしている'],
  ['review は approve で security review が major', { 'security-review#1': ({ prompt }) => ({ reviewed_sha: securityReviewHeadOf(prompt), issues: [SECURITY_MAJOR], summary: 'ng' }) }, 'argv を eval に渡している'],
]) {
  test(`[ci-wait-loop] ${name}の round は CI が pending でも ci-wait-check を起動せずに fix#1 へ進む`, async () => {
    const { result, error, calls } = await run({
      ...overrides,
      'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] },
    });

    assert.equal(error, null, `run が throw した: ${error?.message}`);
    assert.equal(calls.filter((c) => c.label.startsWith('ci-wait-check#')).length, 0, 'CI を待たずに fix へ進むべき');
    const fix1 = calls.find((c) => c.label === 'fix#1');
    assert.ok(fix1?.prompt.includes(fixText), `fix#1 に指摘が無い: ${fix1?.prompt}`);
    assert.ok(calls.indexOf(fix1) < calls.findIndex((c) => c.label === 'review#2'), 'round 1 のうちに fix へ進むべき');
    assert.equal(result?.status, 'lgtm', 'round 2 は CI passed・security clear で lgtm');
    assert.equal(result?.ci_wait_seconds, 0);
  });
}

test('[ci-wait-loop] agent 報告値 waited_seconds/poll_attempts は積算に使われない（script 側積算）', async () => {
  const { result, error } = await run({
    'ci-check#1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [], waited_seconds: 999, poll_attempts: 99 },
    'ci-wait-check#1.2': { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [], waited_seconds: 888, poll_attempts: 88 },
  });

  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.equal(result?.ci_wait_seconds, 45, `agent 報告値を無視し script 側積算 45 であるべきだが ${result?.ci_wait_seconds} だった`);
  assert.equal(result?.ci_poll_attempts, 2, `agent 報告値を無視し script 側積算 2 であるべきだが ${result?.ci_poll_attempts} だった`);
});

// ci-check prompt にループ・sleep 指示が無いことは ci-check.test.mjs（canonical ciCheckPrompt）が、
// dispatch された prompt が canonical と一致することは priterate-ci-failopen.test.mjs (c) が見る。
