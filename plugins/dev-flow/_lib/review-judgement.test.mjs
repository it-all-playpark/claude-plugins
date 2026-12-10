// review-judgement: dev-flow から起動した pr-iterate の full review が、受入条件ごとの判定と seed の解除も返す配線の test。
//   - 単体: reviewJudgementRequest（args.judgement の検証）/ reviewJudgementBlock（prompt ブロック）/
//     reviewJudgementSchemaProperties / reviewJudgementOf
//   - 配線: pr-iterate.js（判定を求めるのは full review だけ。返り値 judgement）と dev-flow.js（nested 起動の args）
// 判定は review の応答に足すだけで、review ⇄ fix の経路（blocking の件数で決まる）を変えない。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  reviewJudgementRequest, reviewJudgementBlock, reviewJudgementSchemaProperties, reviewJudgementOf, reviewJudgementLogLine,
} from './review-judgement.mjs';
import { SECURITY_CLEARANCE_CONTRACT, TESTSURF_CLEARANCE_CONTRACT, AC_GIST_MAX, EVAL_EVIDENCE_MAX } from './evaluator-contract.mjs';
import { makeDevFlowSandbox, makePrIterateSandbox, runWorkflowCapture, assertNoCrash } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const prIterateSrc = readFileSync(join(repoRoot, '.claude/workflows/pr-iterate.js'), 'utf8');
const devFlowSrc = readFileSync(join(repoRoot, '.claude/workflows/dev-flow.js'), 'utf8');

const AC = ['JUDGE_SENTINEL_A を返す', 'JUDGE_SENTINEL_B を CI で確かめる', 'JUDGE_SENTINEL_C を staging で確かめる'];
const REQUEST_ARG = {
  ac_actors: ['agent', 'ci', 'human'],
  ac_observational: [true, false, false],
  security_focus: ['shell-exec'],
  testsurf_focus: [{ pattern: 'skip-added', file: 'a.test.js' }],
  test_discovery_note: 'test_discovery（DISCOVERY_SENTINEL）\n',
};
const CONTRACTS = { security_clearance: SECURITY_CLEARANCE_CONTRACT, testsurf_clearance: TESTSURF_CLEARANCE_CONTRACT };
const block = (request, scope = 'full') => reviewJudgementBlock({ request, scope, gistMax: AC_GIST_MAX, contracts: CONTRACTS });

// ============================================================
// 単体: reviewJudgementRequest
// ============================================================

test('[review-judgement] args.judgement が無ければ null（単体起動は判定を求めない）', () => {
  assert.equal(reviewJudgementRequest(undefined, AC), null);
  assert.equal(reviewJudgementRequest(null, AC), null);
});

test('[review-judgement] AC を 0 始まりの ac_index・actor・observational つきの一覧に直す', () => {
  const req = reviewJudgementRequest(REQUEST_ARG, AC);
  assert.deepEqual(req.items, [
    { ac_index: 0, text: AC[0], actor: 'agent', observational: true },
    { ac_index: 1, text: AC[1], actor: 'ci', observational: false },
    { ac_index: 2, text: AC[2], actor: 'human', observational: false },
  ]);
  assert.deepEqual(req.securityFocus, ['shell-exec']);
  assert.equal(req.testDiscoveryNote, REQUEST_ARG.test_discovery_note);
});

test('[review-judgement] 形の不正は明示 throw（他形式を受理しない）', () => {
  assert.throws(() => reviewJudgementRequest('yes', AC), /args\.judgement は object が必須/);
  assert.throws(() => reviewJudgementRequest([], AC), /args\.judgement は object が必須/);
  for (const key of ['ac_actors', 'ac_observational', 'security_focus', 'testsurf_focus']) {
    assert.throws(() => reviewJudgementRequest({ ...REQUEST_ARG, [key]: undefined }, AC), new RegExp(`args\\.judgement\\.${key} は array が必須`));
  }
  assert.throws(() => reviewJudgementRequest({ ...REQUEST_ARG, test_discovery_note: null }, AC), /test_discovery_note は string が必須/);
  assert.throws(() => reviewJudgementRequest({ ...REQUEST_ARG, ac_actors: ['agent'] }, AC), /同じ長さが必須/);
  assert.throws(() => reviewJudgementRequest({ ...REQUEST_ARG, ac_observational: [] }, AC), /同じ長さが必須/);
  assert.throws(() => reviewJudgementRequest({ ...REQUEST_ARG, ac_actors: ['agent', 'bot', 'human'] }, AC), /ac_actors\[1\] は agent \/ human \/ ci のいずれか/);
});

// ============================================================
// 単体: reviewJudgementBlock
// ============================================================

test('[review-judgement] request が無い・full 以外の round は空文字', () => {
  const req = reviewJudgementRequest(REQUEST_ARG, AC);
  assert.equal(block(null), '');
  assert.equal(block(req, 'delta'), '');
  assert.equal(block(req, 'remerge'), '');
});

test('[review-judgement] full round は ci 以外の AC を ac_index つきで載せ、ci の AC は載せない', () => {
  const out = block(reviewJudgementRequest(REQUEST_ARG, AC));
  assert.ok(out.includes(JSON.stringify([
    { ac_index: 0, text: AC[0], actor: 'agent', observational: true },
    { ac_index: 2, text: AC[2], actor: 'human', observational: false },
  ])), out);
  assert.ok(!out.includes('JUDGE_SENTINEL_B'), 'ci の AC は review に判定させない');
  assert.ok(out.includes('ac_index は一覧の値をそのまま返す'));
  assert.ok(out.includes(`日本語 ${AC_GIST_MAX} 字以内`));
  assert.ok(out.includes('DISCOVERY_SENTINEL'), 'test_files の受理条件（test_discovery）を渡す');
  assert.ok(out.endsWith('\n'));
});

test('[review-judgement] 未達は issues にも載せさせる（修正に回るのは issues だけ）', () => {
  const out = block(reviewJudgementRequest(REQUEST_ARG, AC));
  assert.ok(out.includes('修正に回るのは issues に載った指摘だけである'));
  assert.ok(out.includes('その未達を issues にも載せよ'));
});

test('[review-judgement] 根拠を PR の記述に置かせない', () => {
  assert.ok(block(reviewJudgementRequest(REQUEST_ARG, AC)).includes('根拠は PR の title・body の記述ではなく、実 diff・実コード・実行したテストに置く'));
});

test('[review-judgement] seed の解除は evaluator と同じ契約文を使い、hit のある種類だけ載せる', () => {
  const full = block(reviewJudgementRequest(REQUEST_ARG, AC));
  assert.ok(full.includes(`security_focus（danger-grep が realized diff で検出した危険クラス）:\n["shell-exec"]\n${SECURITY_CLEARANCE_CONTRACT}\n`));
  assert.ok(full.includes(`${JSON.stringify(REQUEST_ARG.testsurf_focus)}\n${TESTSURF_CLEARANCE_CONTRACT}\n`));
  const none = block(reviewJudgementRequest({ ...REQUEST_ARG, security_focus: [], testsurf_focus: [] }, AC));
  assert.ok(!none.includes('security_focus') && !none.includes('testsurf_focus'), none);
});

test('[review-judgement] 判定する AC も seed も無ければ空文字', () => {
  const req = reviewJudgementRequest({ ...REQUEST_ARG, ac_actors: ['ci'], ac_observational: [false], security_focus: [], testsurf_focus: [] }, ['CI だけの AC']);
  assert.equal(block(req), '');
});

// ============================================================
// 単体: schema / reviewJudgementOf
// ============================================================

test('[review-judgement] schema の項目は 3 つで、長さの上限は渡された値', () => {
  const props = reviewJudgementSchemaProperties({ gistMax: 40, evidenceMax: 200 });
  assert.deepEqual(Object.keys(props), ['ac_results', 'security_clearance', 'testsurf_clearance']);
  assert.equal(props.ac_results.items.properties.gist.maxLength, 40);
  assert.equal(props.ac_results.items.properties.evidence.maxLength, 200);
  assert.deepEqual(props.ac_results.items.required, ['ac_index', 'satisfied', 'gist']);
  assert.deepEqual(props.security_clearance.items.required, ['danger_class', 'cleared']);
  assert.deepEqual(props.testsurf_clearance.items.required, ['pattern', 'cleared']);
});

test('[review-judgement] reviewJudgementOf は返らなかった項目を空配列にし、head が取れなければ null', () => {
  const review = { decision: 'approve', issues: [], summary: 'ok', ac_results: [{ ac_index: 0, satisfied: true, gist: 'g' }] };
  assert.deepEqual(reviewJudgementOf({ review, iteration: 1, headSha: ` ${'a'.repeat(40)} ` }), {
    iteration: 1, head_sha: 'a'.repeat(40), ac_results: review.ac_results, security_clearance: [], testsurf_clearance: [],
  });
  assert.deepEqual(reviewJudgementOf({ review: { decision: 'approve', issues: [], summary: 'ok' }, iteration: 3, headSha: null }), {
    iteration: 3, head_sha: null, ac_results: [], security_clearance: [], testsurf_clearance: [],
  });
});

test('[review-judgement] reviewJudgementLogLine は返った件数を、求めた件数（ci 以外の AC・seed の hit）と並べて出す', () => {
  const request = reviewJudgementRequest(REQUEST_ARG, AC);
  const judgement = reviewJudgementOf({
    review: {
      ac_results: [{ ac_index: 0, satisfied: true, gist: 'g' }, { ac_index: 2, satisfied: false, gist: 'h' }],
      security_clearance: [{ danger_class: 'shell-exec', cleared: true, evidence: 'e' }],
      testsurf_clearance: [{ pattern: 'skip-added', cleared: false }],
    },
    iteration: 1, headSha: null,
  });
  assert.equal(reviewJudgementLogLine({ judgement, request }), 'review#1 の判定（記録のみ）: AC 2/2 件（未達 1）・security 解除 1/1・testsurf 解除 0/1');
});

// ============================================================
// 配線: pr-iterate.js（VM 挙動で観測）
// ============================================================

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const JUDGED = {
  ac_results: [
    { ac_index: 0, satisfied: true, gist: 'A を返す', evidence: 'a.test.js: returns A', verified_by: 'test', test_files: ['a.test.js'], impl_files: ['a.js'] },
    { ac_index: 2, satisfied: false, gist: 'C を staging で確かめる', evidence: 'staging は worktree の外' },
  ],
  security_clearance: [{ danger_class: 'shell-exec', cleared: true, evidence: 'a.js:10 は固定の引数だけを渡す' }],
  testsurf_clearance: [{ pattern: 'skip-added', cleared: false }],
};
const APPROVE = { decision: 'approve', issues: [], summary: 'ok' };
const BLOCKING = {
  decision: 'request-changes', summary: 'ng',
  issues: [{ severity: 'major', topic: 'logic-bug::a.js', file: 'a.js', line: 1, description: 'd', suggestion: 's' }],
};
const NESTED = { caller: 'dev-flow', cwd: '/tmp/wt', head_ref: 'feature/x', head_sha: SHA_A, base_ref: 'main', repo: 'acme/skills' };
const judgedArgs = (judgement = REQUEST_ARG) => ({ pr: 5, acceptance_criteria: AC, judgement, nested: NESTED });

// vm の中で作られた値は prototype が別 realm のものなので、構造の比較は JSON を通してから行う
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

async function runPrIterate({ args, overrides = {} }) {
  const { ctx, calls, logs } = makePrIterateSandbox({ args, overrides });
  const { result, error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  return { result, error, calls, logs };
}

test('[review-judgement][pr-iterate] 判定を求める run の review#1 は判定のブロックと項目つきの schema で起動し、返り値 judgement に判定を載せる', async () => {
  const { result, error, calls, logs } = await runPrIterate({ args: judgedArgs(), overrides: { 'review#1': { ...APPROVE, ...JUDGED } } });
  assertNoCrash(error, 'judged');
  assert.ok(logs.includes('review#1 の判定（記録のみ）: AC 2/2 件（未達 1）・security 解除 1/1・testsurf 解除 0/1'), `判定の log が無い: ${logs.filter((l) => l.includes('判定')).join(' | ')}`);
  const r1 = calls.find((c) => c.label === 'review#1');
  assert.ok(r1, 'review#1 が dispatch されていない');
  assert.ok(r1.prompt.includes(block(reviewJudgementRequest(REQUEST_ARG, AC))), `review#1 prompt に判定のブロックが無い:\n${r1.prompt.slice(-900)}`);
  assert.deepEqual(Object.keys(r1.schema.properties).filter((k) => k.endsWith('_results') || k.endsWith('_clearance')), ['ac_results', 'security_clearance', 'testsurf_clearance']);
  assert.ok(!r1.schema.required.includes('ac_results'), '判定の項目を required にすると、判定の欠けが review の契約違反になる');
  assert.equal(result?.status, 'lgtm');
  assert.deepEqual(plain(result?.judgement), { iteration: 1, head_sha: SHA_A, ...JUDGED });
});

test('[review-judgement][pr-iterate] 判定の未達は経路を変えない（blocking が無ければ fix を起動しない）', async () => {
  const { result, error, calls } = await runPrIterate({ args: judgedArgs(), overrides: { 'review#1': { ...APPROVE, ...JUDGED } } });
  assertNoCrash(error, 'judged-route');
  assert.equal(calls.filter((c) => c.label.startsWith('fix#')).length, 0);
  assert.equal(result?.fixes_applied, 0);
});

test('[review-judgement][pr-iterate] review が判定を返さなくても review は成立し、judgement は空の判定になる', async () => {
  const { result, error } = await runPrIterate({ args: judgedArgs(), overrides: { 'review#1': APPROVE } });
  assertNoCrash(error, 'judged-missing');
  assert.equal(result?.status, 'lgtm');
  assert.deepEqual(plain(result?.judgement), { iteration: 1, head_sha: SHA_A, ac_results: [], security_clearance: [], testsurf_clearance: [] });
});

test('[review-judgement][pr-iterate] fix delta の round には判定を求めず、judgement は直近の full review のまま残る', async () => {
  const { result, error, calls } = await runPrIterate({
    args: judgedArgs(),
    overrides: {
      'review#1': { ...BLOCKING, ...JUDGED },
      'review#2': APPROVE,
      'commit-ensure#1': { dirty: false, committed: false, pushed: false, head_sha: SHA_B, delta_shortstat: '1 file changed, 2 insertions(+)' },
    },
  });
  assertNoCrash(error, 'judged-delta');
  assert.equal(result?.status, 'lgtm', `2 round で lgtm になるべきだが ${result?.status}`);
  const r2 = calls.find((c) => c.label === 'review#2');
  assert.ok(r2?.prompt.includes(`delta_range: ${SHA_A}..${SHA_B}`), 'review#2 は delta review のはず');
  assert.ok(!r2.prompt.includes('受入条件ごとの判定（ac_results）'), 'delta round に判定のブロックを入れてはならない');
  assert.ok(!('ac_results' in r2.schema.properties), 'delta round の schema に判定の項目を入れてはならない');
  assert.deepEqual(plain(result?.judgement), { iteration: 1, head_sha: SHA_A, ...JUDGED });
});

test('[review-judgement][pr-iterate] 単体起動（args.judgement なし）は判定を求めず、返り値に judgement を持たない', async () => {
  const { result, error, calls } = await runPrIterate({ args: { pr: 5, acceptance_criteria: AC } });
  assertNoCrash(error, 'standalone');
  const r1 = calls.find((c) => c.label === 'review#1');
  assert.ok(!r1.prompt.includes('受入条件ごとの判定（ac_results）'));
  assert.ok(!('ac_results' in r1.schema.properties));
  assert.ok(!('judgement' in (result ?? {})), `単体起動の返り値に judgement がある: ${JSON.stringify(result?.judgement)}`);
});

test('[review-judgement][pr-iterate] args.judgement の不正形は起動時に throw する（fail-closed）', async () => {
  const { error } = await runPrIterate({ args: judgedArgs({ ...REQUEST_ARG, ac_actors: ['agent'] }) });
  assert.ok(error, '不正形の args.judgement で throw していない');
  assert.match(String(error.message), /args\.judgement\.ac_actors \/ ac_observational は args\.acceptance_criteria と同じ長さが必須/);
});

// ============================================================
// 配線: dev-flow.js（nested 起動の args）
// ============================================================

test('[review-judgement][dev-flow] nested pr-iterate 起動に judgement（AC ごとの actor・観測型・seed・test_discovery）を渡す', async () => {
  const launches = [];
  const workflow = async (name, args) => {
    launches.push({ name, args });
    return { status: 'lgtm', iterations: 1, fixes_applied: 0, judgement: { iteration: 1, head_sha: SHA_A, ...JUDGED } };
  };
  const { ctx } = makeDevFlowSandbox({ workflow });
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, 'dev-flow-judgement');
  const nested = launches.filter((l) => l.name === 'dev-flow:pr-iterate-run');
  assert.equal(nested.length, 1, `nested pr-iterate は 1 回起動されるはずだが ${nested.length} 回`);
  const { judgement, acceptance_criteria: criteria } = nested[0].args;
  assert.ok(judgement, `nested 起動 args に judgement が無い: ${JSON.stringify(Object.keys(nested[0].args))}`);
  assert.equal(judgement.ac_actors.length, criteria.length);
  assert.equal(judgement.ac_observational.length, criteria.length);
  assert.ok(Array.isArray(judgement.security_focus) && Array.isArray(judgement.testsurf_focus));
  assert.equal(typeof judgement.test_discovery_note, 'string');
  // pr-iterate の検証を通る形であること（親と子で形がずれると nested 起動が throw する）
  assert.doesNotThrow(() => reviewJudgementRequest(judgement, criteria));
});

test('[review-judgement] 上限の定数は evaluator の出力と同じ値を使う', () => {
  assert.ok(prIterateSrc.includes('reviewJudgementSchemaProperties({ gistMax: AC_GIST_MAX, evidenceMax: EVAL_EVIDENCE_MAX })'));
  assert.equal(typeof AC_GIST_MAX, 'number');
  assert.equal(typeof EVAL_EVIDENCE_MAX, 'number');
});
