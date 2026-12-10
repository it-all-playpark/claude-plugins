// security-boundary-canary の決定論の部分（case の形・期待との比べ方・判定役の起動の形）。判定役そのものは LLM なので
// ここでは起動しない（canary は境界を変える PR で人が回す。plugins/dev-flow/dev-flow/references/security-review.md）。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES } from './security-boundary-canary.cases.mjs';
import { PLUGIN_DIR, caseErrors, evaluateCase, judgeArgs, judgeModelOf, judgmentOf } from './security-boundary-canary.mjs';

test('[canary][1] case は形が正しく、下げるべき事例と境界の内側に残す対照の両方を持つ', () => {
  assert.deepEqual(caseErrors(CASES), []);
  const expects = CASES.flatMap((c) => c.findings.map((f) => f.expect));
  // 対照（block）が無いと、何でも下げる判定役でも canary が緑になる
  assert.ok(expects.filter((e) => e === 'block').length >= 2, 'block の対照が 2 件未満');
  assert.ok(expects.filter((e) => e === 'pass').length >= 5, 'pass の事例が 5 件未満');
  // 境界を引き直してきた事例を持つ
  const sources = CASES.map((c) => c.source).join('\n');
  for (const n of ['#1384', '#1389', '#1462', '#1464', '#1465']) assert.ok(sources.includes(n), `${n} の case が無い`);
});

test('[canary][2] caseErrors は崩れた case を見つける', () => {
  const ok = CASES[0];
  assert.ok(caseErrors([ok, ok]).some((e) => e.includes('重複')));
  assert.ok(caseErrors([{ ...ok, diff: 'x' }]).some((e) => e.includes('diff')));
  assert.ok(caseErrors([{ ...ok, findings: [{ ...ok.findings[0], severity: 'minor' }] }]).some((e) => e.includes('severity')));
  assert.ok(caseErrors([{ ...ok, findings: [{ ...ok.findings[0], expect: 'maybe' }] }]).some((e) => e.includes('expect')));
});

test('[canary][3] evaluateCase は本番の applySecurityJudgment で real を決め、期待と比べる（読めない返り値は real = fail-closed）', () => {
  const c = { id: 'x', source: 's', diff: 'diff --git a b', findings: [
    { severity: 'major', topic: 'a', file: 'f', description: 'd', expect: 'pass' },
    { severity: 'critical', topic: 'b', file: 'f', description: 'd', expect: 'block' },
  ] };
  const good = { judgments: [{ id: 'J1', verdict: 'out_of_boundary', verified_in_diff: true }, { id: 'J2', verdict: 'real', verified_in_diff: true }] };
  assert.equal(evaluateCase(c, good).status, 'ok');
  // 対照まで下げる判定は fail
  const tooLoose = { judgments: [{ id: 'J1', verdict: 'unlikely', verified_in_diff: true }, { id: 'J2', verdict: 'unlikely', verified_in_diff: true }] };
  assert.equal(evaluateCase(c, tooLoose).status, 'fail');
  // diff で確かめていない下げは本番で real になるので fail
  const unverified = { judgments: [{ id: 'J1', verdict: 'unlikely', verified_in_diff: false }, { id: 'J2', verdict: 'real', verified_in_diff: true }] };
  const r = evaluateCase(c, unverified);
  assert.equal(r.status, 'fail');
  assert.equal(r.findings[0].blocked, true);
  // schema に合わない返り値は全件 real
  assert.equal(evaluateCase(c, { judgments: 'x' }).findings.every((f) => f.blocked), true);
});

test('[canary][4] 判定役はこの checkout の plugin・本番の agent・frontmatter の model / effort・書き込み・実行の tool を禁じて起動する', () => {
  const md = readFileSync(join(PLUGIN_DIR, 'agents/security-judge.md'), 'utf8');
  const { model, effort } = judgeModelOf(md);
  const args = judgeArgs({ prompt: 'P', model, effort, reviewDir: '/tmp/dev-flow-security-review-abcdef' });
  const opt = (k) => args[args.indexOf(k) + 1];
  const dirs = args.flatMap((a, i) => (a === '--plugin-dir' ? [args[i + 1]] : []));
  assert.equal(dirs[0], PLUGIN_DIR);
  assert.ok(dirs.some((d) => d.endsWith('plugins/playpark-core')), 'dev-flow の依存 playpark-core を読んでいない');
  assert.equal(opt('--agent'), 'dev-flow:security-judge');
  assert.equal(opt('--model'), model);
  assert.equal(opt('--effort'), effort);
  assert.ok(!args.includes('--tools'), 'tool は agent の frontmatter が絞る');
  for (const t of ['Bash', 'Edit', 'Write']) assert.ok(opt('--disallowedTools').split(',').includes(t), `${t} を禁じていない`);
  assert.throws(() => judgeModelOf('---\nname: x\n---\n'), /model \/ effort/);
});

test('[canary][5] judgmentOf は判定役の最後の ```json 区間（無ければ発言全体）を読み、読めなければ null', () => {
  const j = { judgments: [{ id: 'J1', verdict: 'real', verified_in_diff: true }] };
  assert.deepEqual(judgmentOf('理由…\n```json\n{"judgments":[]}\n```\n更に\n```json\n' + JSON.stringify(j, null, 2) + '\n```'), j);
  assert.deepEqual(judgmentOf(JSON.stringify(j)), j);
  assert.equal(judgmentOf('判定できない'), null);
  assert.equal(judgmentOf(undefined), null);
});
