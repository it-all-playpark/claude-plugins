// _lib/pr-body-evidence-prompt-contract.test.mjs
// 「PR 本文に書く」型の AC を判定役が本文テキストで判定するための契約を VM 実行で pin する（issue #815）。
//   (a) PR 作成時の本文（pr#1。review の判定が gh pr view で読む）は、plan の本文材料（pr_notes / design_decisions /
//       pr_sections / out_of_scope / behavior_changes / decisions_needed / post_merge_tasks）を全部載せ、受入条件は全件が未検証・未チェック
//       （見える部分の要約と <details> の判定材料という構成。issue #928）
//   (b) final-ac-reconcile の prompt は PR に載せた本文（pr#1 の PR body）そのものを含み、plan.pr_notes の生 JSON を含まない

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, prIterateStub, recordPrIterate } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', '.claude/workflows/dev-flow.js'), 'utf8');

const STANDARD = ['src/x.ts', 'src/y.ts', 'src/z.ts'];
const NOTE = '512Mi で worker 4 本: app 全体の RSS 合計 380Mi（ローカル計測）';
const DECISION = 'worker 上限は 4';
const TABLE = ['| # | 項目 | 状態 |', '|---|---|---|', ...Array.from({ length: 40 }, (_, i) => `| ${i + 1} | item-${i + 1} | 移植済み |`)].join('\n');
const OOS = 'dotfiles の excludedCommands 更新（worktree 外）';
const CHANGE = { situation: 'worker を増やす', before: '上限なし', after: '4 本まで' };
const DECISION_NEEDED = { viewpoint: 'unverified', question: '512Mi 以外のノードで未計測のまま出してよいか', effect: '大きいノードでも 4 本で止まる', merge_if: '512Mi だけで使う', reject_if: '他でも使う', reject_reply: '他でも計測して' };
const POST_MERGE = '本番の worker 数を 4 に設定する';
const impl = () => ({
  status: 'DONE', task_id: 'issue-1', files: [...STANDARD], summary: 's', concerns: [],
  behavior_changes: [CHANGE],
  decisions_needed: [DECISION_NEEDED],
  post_merge_tasks: [POST_MERGE],
  pr_notes: [{ section: 'measurement', text: NOTE }],
  design_decisions: [{ title: DECISION, rationale: '512Mi に収まる最大数' }],
  pr_sections: [{ heading: '落とした項目が無いことの対応表', markdown: TABLE }],
  out_of_scope: [OOS],
});
const RAW_KEYS = ['"pr_notes"', '"architecture_decisions"', '"pr_sections"', '"out_of_scope"', '"behavior_changes"', '"decisions_needed"', '"post_merge_tasks"'];

function between(text, begin, end) {
  const i = text.indexOf(begin);
  assert.ok(i >= 0, `${begin} が無い`);
  const j = text.indexOf(end, i + begin.length);
  assert.ok(j >= 0, `${end} が無い`);
  return text.slice(i + begin.length, j);
}

const prBodyOf = (calls) => between(calls.find((c) => c.label === 'pr#1').prompt, '<<<PR_BODY_BEGIN>>>\n', '<<<PR_BODY_END>>>');
const previewOf = (prompt) => between(prompt, '<<<PR_BODY_PREVIEW_BEGIN>>>\n', '<<<PR_BODY_PREVIEW_END>>>');
const AC_TABLE_INSTR = /本文の「受入条件の結果」の表は未確定であり、AC の充足・未達の根拠にするな/;

test('[pr-body-evidence] (a) PR 作成時の本文は plan の本文材料を全部載せ、受入条件は全件が未検証のまま review に渡る', async () => {
  const review = recordPrIterate();
  const { ctx, calls } = makeDevFlowSandbox({ workflow: review.workflow, overrides: { 'impl:serial:issue-1': impl() } });
  const { error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'pr-body-evidence pr');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  assert.ok(review.args(), 'review（pr-iterate）が走っていない');
  const body = prBodyOf(calls);
  assert.ok(body.includes(`\n\n## 何が変わるか\n| こんなとき | これまで | これから |\n|---|---|---|\n| worker を増やす | 上限なし | **4 本まで** |\n\n## あなたの判断がほしいこと（1 件）\n### 1. ${DECISION_NEEDED.question}\n- **観点**: まだ確かめていないこと\n- **起きること**: ${DECISION_NEEDED.effect}\n- **判断の目安**: 512Mi だけで使う → このままマージ。他でも使う → 「他でも計測して」と返す\n\n## マージ後にやること\n- ${POST_MERGE}\n\n## この PR に含めなかったもの\n- ${OOS}\n\n## 受入条件の結果\n| AC | 要旨 | 結果 | 根拠 |\n|---|---|---|---|\n| AC-1 | — | ⚠️ 未検証 | — |\n| AC-2 | — | ⚠️ 未検証 | — |\n\n<details><summary>受入条件</summary>\n`), `見える部分の要約が <details> の前に並ぶ: ${body}`);
  assert.ok(body.includes(`<details><summary>設計判断</summary>\n\n- ${DECISION} — 512Mi に収まる最大数\n\n</details>`), body);
  assert.ok(body.includes(`- 計測: ${NOTE}\n\n</details>`), '検証の <details> に pr_notes が載る');
  assert.ok(body.includes(`\n\n${TABLE}\n\n</details>`), '対応表が改行を保って本文に載る');
  assert.ok(body.trimEnd().endsWith('Closes #1'));
  assert.ok(body.includes('- [ ] ') && !body.includes('- [x] '), '受入条件は全件が未チェック（判定は PR の後の review が持つ）');
  // review への依頼に plan の本文材料の生データは載せない（判定役は PR 本文のテキストで判定する）
  const request = JSON.stringify(review.args().judgement);
  for (const text of [NOTE, TABLE.split('\n')[5], OOS]) assert.ok(!request.includes(text), `判定の依頼に本文材料の生データが載っている: ${text}`);
});

test('[pr-body-evidence] (b) final-ac-reconcile の prompt は PR に載せた本文そのものを含み、plan.pr_notes の生 JSON を含まない', async () => {
  const { ctx, calls } = makeDevFlowSandbox({
    workflow: prIterateStub({ result: { iterations: 2, fixes_applied: 1 } }),
    overrides: {
      'impl:serial:issue-1': impl(),
      'reconcile-sync': { ok: true, head: 'a'.repeat(40) },
      'test#final': { tests: 'passed', green: true, summary: '' },
    },
  });
  const { result, error } = await runWorkflowCapture(src, ctx);
  assertNoCrash(error, 'pr-body-evidence final');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  const fac = calls.filter((c) => c.label === 'final-ac-reconcile');
  assert.equal(fac.length, 1, `fixes_applied>0 で final-ac-reconcile が 1 回走る: ${calls.map((c) => c.label).join(', ')}`);
  assert.equal(previewOf(fac[0].prompt), prBodyOf(calls), 'PR に載せた本文と一字一句同じ');
  assert.match(fac[0].prompt, /「PR 本文に書く」型の AC は、この本文テキストに該当内容があるかで判定せよ/);
  assert.match(fac[0].prompt, /チェックボックス（- \[ \] \/ - \[x\]）は未確定であり、AC の充足・未達の根拠にするな/);
  // PR に載せた本文の表は作成時のまま（全件が未検証）— 判定の根拠にさせない
  assert.ok(previewOf(fac[0].prompt).includes('| ⚠️ 未検証 |'), '前提: PR に載せた本文の表は作成時のまま');
  assert.match(fac[0].prompt, AC_TABLE_INSTR);
  for (const k of RAW_KEYS) assert.ok(!fac[0].prompt.includes(k), `final-ac-reconcile prompt に plan の生 JSON ${k} が残っている`);
  assert.equal(result?.final_ac_reconcile, 'reverified');
});
