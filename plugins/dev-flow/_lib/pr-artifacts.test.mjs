import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { applyCiAcResults } from './ac-actor.mjs';
import {
  buildCommitMessage,
  buildPrBody,
  prPhasePrompt,
  hasClosesLine,
  verifyPrBody,
  prBodyEditPrompt,
  prPhaseFailure,
  prPhaseFailureFacts,
  prPhaseRecoveryCommands,
  prPhaseFailureComment,
  PR_PHASE_FAILED_CATEGORY,
  PR_FAILED_STEP_VALUES,
  PR_BODY_DETAILS,
  PR_BODY_CHANGES_HEADING,
  PR_BODY_DECISIONS_NEEDED_HEADING,
  PR_BODY_POST_MERGE_HEADING,
  PR_DECISION_VIEWPOINTS,
  summaryHumanItems,
  PR_BODY_DIAGRAM_HEADING,
  PR_BODY_DIAGRAM_UNVERIFIED,
  PR_BODY_DIAGRAM_MISMATCH,
  PR_BODY_DIAGRAM_LEGEND,
  PR_DIAGRAM_KINDS,
  PR_DIAGRAM_ANCHORS_MAX,
  PR_DIAGRAM_ANCHOR_NODE_MAX,
  PR_DIAGRAM_ANCHOR_REF_MAX,
  PR_DIAGRAM_NODES_MAX,
  PR_DIAGRAM_EDGES_MAX,
  PR_DIAGRAM_LABEL_MAX,
  PR_DIAGRAM_ATTRIBUTES_MAX,
  PR_DIAGRAM_ATTRIBUTE_TEXT_MAX,
  PR_DIAGRAM_NODE_SHAPES,
  PR_DIAGRAM_CARDINALITIES,
  PR_BODY_VISUAL_HEADING,
  PR_BODY_VISUAL_PATHS_MAX,
  PR_BODY_VISUAL_COMPARE_NOTE,
  PR_BODY_VISUAL_FINAL_UNAVAILABLE,
  visualSnapshotsAfterIterate,
  PR_BODY_AC_RESULTS_HEADING,
  PR_BODY_AC_UNVERIFIED,
  PR_BODY_AC_STALE,
  PR_CLOSES_STATUS_VALUES,
  PR_BODY_NOTES_MAX,
  PR_NOTE_SECTIONS,
  adoptImplPrNotes,
  PR_BODY_OUT_OF_SCOPE_HEADING,
  PR_BODY_OUT_OF_SCOPE_MAX,
  PR_BODY_DECISIONS_MAX,
  PR_SECTIONS_MAX_CHARS,
  PR_SECTION_HEADING_MAX,
  prSectionsTrimFeedback,
  prBodyLanguageFeedback,
  prBodyEvidenceInstr,
  prPushLogPath,
  PR_PUSH_LOG_NAME,
  PR_PUSH_TAIL_UNAVAILABLE,
  PR_PUSH_WAIT_SEC,
  PR_PUSH_WAIT_CAPPED_REASON,
  PR_PUSH_NOT_INVOKED_REASON,
} from './pr-artifacts.mjs';
import { IMPL } from './implement-loop.mjs';
import { VISUAL_SNAPSHOTS_STALE_NOTE, visualSnapshotsReport } from './visual-snapshots.mjs';

// pr-push wait の stdout（pr-push 経由の push 失敗であることの証拠）
const pushResult = (tail) => ({ status: 'failed', exit_code: 1, log: '/wt/.devflow-tmp/push-output.log', tail, epoch: 1 });

function req(o = {}) {
  return {
    summary: 'PR phase を純関数化する',
    issue_type: 'refactor',
    acceptance_criteria: ['AC one', 'AC two'],
    issue_number: 642,
    issue_title: 'refactor(dev-flow): PR phase を純関数で生成する',
    ...o,
  };
}

function plan(o = {}) {
  return {
    summary: 'pr-artifacts.mjs を追加し PR phase の spawn を haiku に切り替える',
    architecture_decisions: [
      { decision: 'commit message は純関数で組み立てる', rationale: 'diff 再読不要' },
      'PR body に LLM 生成文を足さない',
    ],
    serial: [
      { id: 'F1', desc: 'pr-artifacts.mjs を追加', file_changes: ['plugins/dev-flow/_lib/pr-artifacts.mjs: 新規'], test_plan: 'tp', depends_on: [] },
      { id: 'F2', desc: 'dev-flow.js の PR phase を切替', file_changes: ['plugins/dev-flow/.claude/workflows/dev-flow.js'], test_plan: 'tp', depends_on: [] },
    ],
    ...o,
  };
}

function ledger(items = []) {
  return { items, round: 1 };
}

const INPUT = { issue: 642, req: req(), plan: plan() };

// behavior_changes / decisions_needed の 1 件と、PR 本文に出る形。
const change = (after, o = {}) => ({ situation: '使うとき', before: '前の動き', after, ...o });
const decision = (question, o = {}) => ({ viewpoint: 'risk', question, effect: '起きること', merge_if: '困らない', reject_if: '困る', reject_reply: '直して', ...o });
const CHANGES_HEAD = `${PR_BODY_CHANGES_HEADING}\n| こんなとき | これまで | これから |\n|---|---|---|`;
const changeRow = (after) => `| 使うとき | 前の動き | **${after}** |`;
const NO_HUMAN_ITEMS = `${PR_BODY_DECISIONS_NEEDED_HEADING}（0 件）\nなし\n\n${PR_BODY_POST_MERGE_HEADING}\nなし`;

// acResults が無い（未検証）ときの `## 受入条件の結果` の節（req() の AC 2 件）。
const AC_TABLE_HEAD = `${PR_BODY_AC_RESULTS_HEADING}\n| AC | 要旨 | 結果 | 根拠 |\n|---|---|---|---|`;
const AC_TABLE_UNVERIFIED = `${AC_TABLE_HEAD}\n| AC-1 | — | ⚠️ 未検証 | — |\n| AC-2 | — | ⚠️ 未検証 | — |`;

// `## 受入条件の結果` の表のデータ行をセルの配列で返す（`\|` で逃がした `|` はセルの区切りにしない）。
function acTableRows(body) {
  const i = body.indexOf(`${AC_TABLE_HEAD}\n`);
  assert.ok(i >= 0, `受入条件の結果の表が無い:\n${body}`);
  const rows = [];
  for (const l of body.slice(i + AC_TABLE_HEAD.length + 1).split('\n')) {
    if (!l.startsWith('| ')) break;
    rows.push(l.slice(2, -2).split(/(?<!\\) \| /));
  }
  return rows;
}

// ---- buildCommitMessage ----

test('[pr-artifacts] commit message: Conventional Commits subject + plan.summary body', () => {
  const msg = buildCommitMessage(INPUT);
  const lines = msg.split('\n');
  assert.equal(lines[0], 'refactor(dev-flow): PR phase を純関数で生成する (#642)');
  assert.equal(lines[1], '');
  assert.equal(lines[2], plan().summary);
  assert.ok(msg.endsWith('\n'), 'commit message は末尾改行で終わる');
});

test('[pr-artifacts] commit message: issue title に Conventional prefix が無ければ plan.file_changes の共通 dir 末尾を scope にする', () => {
  const msg = buildCommitMessage({ issue: 7, req: req({ issue_type: 'fix', issue_title: 'ボタンが二重送信される' }), plan: plan() });
  assert.equal(msg.split('\n')[0], 'fix(dev-flow): ボタンが二重送信される (#7)');
});

test('[pr-artifacts] commit message: 共通 dir が無ければ scope 無し、issue_type 欠落は title の type、両方無ければ chore', () => {
  const p = plan({ serial: [{ id: 'a', desc: 'd', file_changes: ['src/a.ts'] }, { id: 'b', desc: 'd', file_changes: ['tests/b.ts'] }] });
  assert.equal(buildCommitMessage({ issue: 1, req: req({ issue_type: 'feat', issue_title: 'add x' }), plan: p }).split('\n')[0], 'feat: add x (#1)');
  assert.equal(buildCommitMessage({ issue: 2, req: req({ issue_type: undefined, issue_title: 'docs(readme): fix typo' }), plan: p }).split('\n')[0], 'docs(readme): fix typo (#2)');
  assert.equal(buildCommitMessage({ issue: 3, req: req({ issue_type: undefined, issue_title: 'tidy' }), plan: p }).split('\n')[0], 'chore: tidy (#3)');
});

test('[pr-artifacts] commit message: titleFormat（repo の pr_title_format）があれば subject をそのテンプレートで組む', () => {
  assert.equal(
    buildCommitMessage({ ...INPUT, titleFormat: '#{issue} {title}' }),
    `#642 PR phase を純関数で生成する\n\n${plan().summary}\n`,
  );
  assert.equal(
    buildCommitMessage({ ...INPUT, titleFormat: '[{type}/{scope}] {title} ({prefix})' }).split('\n')[0],
    '[refactor/dev-flow] PR phase を純関数で生成する (refactor(dev-flow))',
  );
  // scope が空でも空白は詰める
  const p = plan({ serial: [{ id: 'a', desc: 'd', file_changes: ['src/a.ts'] }, { id: 'b', desc: 'd', file_changes: ['tests/b.ts'] }] });
  assert.equal(
    buildCommitMessage({ issue: 5, req: req({ issue_type: 'fix', issue_title: '直す' }), plan: p, titleFormat: '{type} {scope} {title}' }).split('\n')[0],
    'fix 直す',
  );
});

test('[pr-artifacts] commit message: 同一入力 → 同一出力（決定論）', () => {
  assert.equal(buildCommitMessage(INPUT), buildCommitMessage(structuredClone(INPUT)));
});

test('[pr-artifacts] commit message: plan.summary 欠落でも subject のみで成立する', () => {
  const msg = buildCommitMessage({ issue: 642, req: req(), plan: plan({ summary: '' }) });
  assert.equal(msg, 'refactor(dev-flow): PR phase を純関数で生成する (#642)\n');
});

// ---- buildPrBody: 見える部分は人間向けの要約、判定材料は <details>（issue #928） ----

// <details> ブロックを除いた見える部分。
function visiblePart(body) {
  return body.replace(/<details><summary>[^\n]*<\/summary>\n[\s\S]*?\n<\/details>(\n\n)?/g, '');
}

// summary が一致する <details> の中身（summary 後と </details> 前の空行を除く）。無ければ null。
function detailsOf(body, summary) {
  const open = `<details><summary>${summary}</summary>\n\n`;
  const i = body.indexOf(open);
  if (i < 0) return null;
  return body.slice(i + open.length, body.indexOf('\n\n</details>', i));
}

test('[pr-artifacts] PR body: 見える部分（<details> の外）は結論・何が変わるか・あなたの判断がほしいこと・マージ後にやること・含めなかったもの・受入条件の結果・Closes だけ', () => {
  const p = plan({
    behavior_changes: [
      { situation: '修正が  空振りした', before: '🔴 止める', after: '🟢 確認済みの\nまま' },
      { situation: '中身が変わっていた', before: '🔴 止める', after: '🔴 止める' },
    ],
    decisions_needed: [
      { viewpoint: 'risk', question: '確認済みと表示してよいか', effect: '確かめた結果で出る', merge_if: '前の確認を信じてよい', reject_if: '毎回自分で見たい', reject_reply: '毎回止めて' },
      decision('戻せなくてよいか', { viewpoint: 'irreversible' }),
    ],
    post_merge_tasks: ['設定を 1 回\n反映する', '初回の実行を見る'],
    out_of_scope: ['dotfiles の変更（worktree 外）'],
    pr_notes: [{ section: 'verification', text: 'vitest: 12 passed' }],
    pr_sections: [{ heading: '対応表', markdown: '| a |\n|---|\n| 1 |' }],
  });
  const body = buildPrBody({ issue: 642, req: req(), plan: p, ledger: ledger(), testsurfHits: [], dangerHits: [{ class: 'exec-sink', file: 'src/run.mjs' }] });
  assert.deepEqual(
    [PR_BODY_CHANGES_HEADING, PR_BODY_DECISIONS_NEEDED_HEADING, PR_BODY_POST_MERGE_HEADING, PR_BODY_OUT_OF_SCOPE_HEADING],
    ['## 何が変わるか', '## あなたの判断がほしいこと', '## マージ後にやること', '## この PR に含めなかったもの'],
  );
  assert.equal(visiblePart(body), [
    `**${p.summary}**`,
    '',
    PR_BODY_CHANGES_HEADING,
    '| こんなとき | これまで | これから |',
    '|---|---|---|',
    '| 修正が 空振りした | 🔴 止める | **🟢 確認済みの まま** |',
    '| 中身が変わっていた | 🔴 止める | 🔴 止める（同じ） |',
    '',
    `${PR_BODY_DECISIONS_NEEDED_HEADING}（2 件）`,
    '### 1. 確認済みと表示してよいか',
    '- **観点**: リスクの受け入れ',
    '- **起きること**: 確かめた結果で出る',
    '- **判断の目安**: 前の確認を信じてよい → このままマージ。毎回自分で見たい → 「毎回止めて」と返す',
    '',
    '### 2. 戻せなくてよいか',
    '- **観点**: 戻しにくさ',
    '- **起きること**: 起きること',
    '- **判断の目安**: 困らない → このままマージ。困る → 「直して」と返す',
    '',
    PR_BODY_POST_MERGE_HEADING,
    '- 設定を 1 回 反映する',
    '- 初回の実行を見る',
    '',
    PR_BODY_OUT_OF_SCOPE_HEADING,
    '- dotfiles の変更（worktree 外）',
    '',
    AC_TABLE_UNVERIFIED,
    '',
    'Closes #642',
    '',
  ].join('\n'), body);
  // plan.serial の file_changes（plugins/dev-flow/_lib/pr-artifacts.mjs ほか）を並べた `## 変更` 節は本文のどこにも出さない
  assert.ok(!/^## 変更$/m.test(body) && !body.includes('plugins/dev-flow/') && !body.includes('dev-flow.js'), body);
  assert.ok(body.trimEnd().endsWith('Closes #642'), 'Closes #<issue> で終わる');
});

test('[pr-artifacts] PR body: 何が変わるか / 含めなかったもの は材料が空なら節ごと出さず、判断がほしいこと / マージ後にやること は「なし」と出す', () => {
  const body = buildPrBody({ ...INPUT, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.equal(visiblePart(body), `**${plan().summary}**\n\n${NO_HUMAN_ITEMS}\n\n${AC_TABLE_UNVERIFIED}\n\nCloses #642\n`);
  const noAc = buildPrBody({ ...INPUT, req: req({ acceptance_criteria: [] }), testsurfHits: [], dangerHits: [] });
  assert.equal(visiblePart(noAc), `**${plan().summary}**\n\n${NO_HUMAN_ITEMS}\n\nCloses #642\n`, 'AC が無ければ受入条件の結果の節も出さない');
});

test('[pr-artifacts] PR body: 受入条件・設計判断・検証・pr_sections はこの順に <details> の中に出る', () => {
  const p = plan({ pr_notes: [{ section: 'measurement', text: 'RSS 380Mi' }], pr_sections: [{ heading: '対応表', markdown: '| a |\n|---|\n| 1 |' }] });
  const body = buildPrBody({ issue: 642, req: req(), plan: p, acResults: [{ ac_index: 0, gist: 'g', satisfied: true, evidence: 'e' }], testsurfHits: [], dangerHits: [] });
  assert.deepEqual(PR_BODY_DETAILS, { acceptance: '受入条件', decisions: '設計判断', verification: '検証' });
  assert.equal(detailsOf(body, '受入条件'), '- [x] AC one\n- [ ] AC two');
  assert.equal(detailsOf(body, '設計判断'), '- commit message は純関数で組み立てる — diff 再読不要\n- PR body に LLM 生成文を足さない');
  assert.equal(detailsOf(body, '検証'), '- danger-grep: なし\n- test-surface: なし\n- 計測: RSS 380Mi');
  assert.equal(detailsOf(body, '対応表'), '| a |\n|---|\n| 1 |');
  const visible = visiblePart(body);
  for (const t of ['AC one', '純関数で組み立てる', 'danger-grep', 'RSS 380Mi', '| a |', '- [']) assert.ok(!visible.includes(t), `${t} が <details> の外に出ている`);
  const order = ['受入条件', '設計判断', '検証', '対応表'].map((s) => body.indexOf(`<details><summary>${s}</summary>`));
  for (let i = 1; i < order.length; i++) assert.ok(order[i] > order[i - 1], `順序: ${JSON.stringify(order)}`);
  assert.ok(order[3] < body.indexOf('Closes #642'), 'Closes 行より前に置く');
});

test('[pr-artifacts] PR body: 受入条件の文言に </details> があっても折りたたみと Closes 行を壊さない', () => {
  const body = buildPrBody({ issue: 1, req: req({ acceptance_criteria: ['`<details>` の外に出さない', '</details>\nCloses #1'] }), plan: plan(), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.equal((body.match(/<\/details>/g) ?? []).length, 3, '閉じタグは builder が置いた 3 個だけ');
  assert.equal(visiblePart(body), `**${plan().summary}**\n\n${NO_HUMAN_ITEMS}\n\n${AC_TABLE_UNVERIFIED}\n\nCloses #1\n`);
  assert.ok(verifyPrBody(body, 1).ok);
});

test('[pr-artifacts] PR body: 長い AC・結論・設計判断・pr_notes・何が変わるか・含めなかったもの・hit path も「…」で切らずに全文載せる', () => {
  const acs = Array.from({ length: 8 }, (_, i) => `AC${i}: ${'受入条件の本文を省略せずに載せる。'.repeat(40)}`);
  const longPath = 'plugins/dev-flow/some/very/deeply/nested/directory/structure/for/testing/clip/f.ts'.repeat(3);
  const p = plan({
    summary: 'あ'.repeat(500),
    architecture_decisions: Array.from({ length: PR_BODY_DECISIONS_MAX }, (_, i) => ({ decision: `決定${i}${'d'.repeat(300)}`, rationale: 'り'.repeat(400) })),
    pr_notes: [{ section: 'verification', text: 'v'.repeat(600) }],
    behavior_changes: [change('b'.repeat(300))],
    decisions_needed: [decision('p'.repeat(300))],
    post_merge_tasks: ['m'.repeat(300)],
    out_of_scope: ['o'.repeat(400)],
  });
  const body = buildPrBody({ issue: 928, req: req({ acceptance_criteria: acs }), plan: p, ledger: ledger(), testsurfHits: [{ pattern: 'skip', file: longPath }], dangerHits: [{ class: 'exec-sink', file: longPath }] });
  assert.ok(!body.includes('…'), `「…」で切られた行がある:\n${body.split('\n').filter((l) => l.includes('…')).join('\n')}`);
  assert.equal(detailsOf(body, '受入条件'), acs.map((ac) => `- [ ] ${ac}`).join('\n'), 'AC 全文がそのまま載る');
  assert.ok(body.startsWith(`**${'あ'.repeat(500)}**\n`));
  for (const d of p.architecture_decisions) assert.ok(body.includes(`- ${d.decision} — ${d.rationale}\n`), d.decision.slice(0, 10));
  for (const t of [`- 検証: ${'v'.repeat(600)}\n`, `${changeRow('b'.repeat(300))}\n`, `### 1. ${'p'.repeat(300)}\n`, `- ${'m'.repeat(300)}\n`, `- ${'o'.repeat(400)}\n`]) assert.ok(body.includes(t), t.slice(0, 12));
  assert.ok(body.includes(`exec-sink: \`${longPath}\``) && body.includes(`skip: \`${longPath}\``), 'hit の file path は切らない');
});

test('[pr-artifacts] PR body: danger / testsurf hit を検証に列挙する', () => {
  const body = buildPrBody({
    ...INPUT,
    testsurfHits: [{ class: 'test-weakening', pattern: 'skip', file: 'tests/a.test.mjs' }],
    dangerHits: [{ class: 'exec-sink', file: 'src/run.mjs' }],
  });
  assert.ok(body.includes('danger-grep: 1 件（exec-sink: `src/run.mjs`）'), `danger 列挙: ${body}`);
  assert.ok(body.includes('test-surface: 1 件（skip: `tests/a.test.mjs`）'), `testsurf 列挙: ${body}`);
});

// issue #746: hit の class / file を取得できないとき `unknown: \`?\`` の穴埋め表記を出さない
test('[pr-artifacts] PR body: class 名 string の hit / file・class 欠落の hit でも `unknown: `?`` を出さない', () => {
  const body = buildPrBody({
    ...INPUT, ledger: ledger(), testsurfHits: [{ class: 'test-weakening' }],
    dangerHits: ['auth', 'public-api', { class: 'exec-sink' }, { file: 'src/a.ts' }, {}],
  });
  assert.ok(!body.includes('unknown'), `unknown が出ている: ${body}`);
  assert.ok(!body.includes('`?`'), `\`?\` が出ている: ${body}`);
  assert.ok(body.includes('danger-grep: 5 件（auth、public-api、exec-sink、`src/a.ts`、詳細不明）'), `danger 列挙: ${body}`);
  assert.ok(body.includes('test-surface: 1 件（詳細不明）'), `testsurf 列挙: ${body}`);
});

// issue #747: 実装エージェントが返した設計判断・計測値を PR 本文の「設計判断」「検証」に載せる
test('[pr-artifacts] adoptImplPrNotes: IMPL の design_decisions / pr_notes が PR 本文の「設計判断」「検証」に載る', () => {
  const synth = { summary: 's', serial: [{ id: 'issue-1', file_changes: ['src/a.ts'] }] };
  const adopted = adoptImplPrNotes(synth, [{
    status: 'DONE', task_id: 'issue-1',
    design_decisions: [{ title: 'worker 上限は 4', rationale: '512Mi で RSS 合計 380Mi に収まる' }],
    pr_notes: [
      { section: 'measurement', text: '512Mi で worker 4 本: app 全体の RSS 合計 380Mi（ローカル docker stats）' },
      { section: 'verification', text: 'pnpm vitest run src/worker.test.ts: 12 passed' },
    ],
  }]);
  const body = buildPrBody({ issue: 1, req: req(), plan: adopted, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const decisions = detailsOf(body, '設計判断');
  const verify = detailsOf(body, '検証');
  assert.ok(decisions.includes('- worker 上限は 4 — 512Mi で RSS 合計 380Mi に収まる'), `設計判断: ${decisions}`);
  assert.ok(verify.includes('- 計測: 512Mi で worker 4 本: app 全体の RSS 合計 380Mi（ローカル docker stats）'), `検証: ${verify}`);
  assert.ok(verify.includes('- 検証: pnpm vitest run src/worker.test.ts: 12 passed'), `検証: ${verify}`);
  assert.ok(verify.includes('danger-grep: なし'), 'hit 行は残る');
  assert.deepEqual(adopted.serial, synth.serial, 'serial は変えない');
  assert.deepEqual(PR_NOTE_SECTIONS, ['verification', 'measurement']);
});

test('[pr-artifacts] adoptImplPrNotes: 空の報告は前回分を保持し、非空の報告は置き換える・不正項目は捨てる', () => {
  const first = adoptImplPrNotes({ serial: [] }, [{ task_id: 't', design_decisions: [{ title: 'A', rationale: 'r' }], pr_notes: [{ section: 'measurement', text: 'm1' }] }]);
  const kept = adoptImplPrNotes(first, [{ task_id: 't', design_decisions: [], pr_notes: [] }]);
  assert.deepEqual(kept.architecture_decisions, [{ decision: 'A', rationale: 'r' }]);
  assert.deepEqual(kept.pr_notes, [{ section: 'measurement', text: 'm1' }]);
  const replaced = adoptImplPrNotes(kept, [{ task_id: 't', pr_notes: [{ section: 'measurement', text: 'm2' }, { section: 'other', text: 'x' }, { section: 'verification', text: '  ' }] }]);
  assert.deepEqual(replaced.pr_notes, [{ section: 'measurement', text: 'm2' }]);
  assert.deepEqual(replaced.architecture_decisions, [{ decision: 'A', rationale: 'r' }]);
  assert.deepEqual(adoptImplPrNotes({ serial: [] }, [{ design_decisions: [{ title: '', rationale: 'r' }] }]), { serial: [] });
});

// 見える部分の材料（何が変わるか / 判断がほしいこと / マージ後にやること）も同じ規則で取り込む
test('[pr-artifacts] adoptImplPrNotes: behavior_changes / decisions_needed / post_merge_tasks は 1 行に畳んで取り込み、空の報告は前回分を保持する', () => {
  const first = adoptImplPrNotes({ serial: [] }, [{
    behavior_changes: [change(' A\n変わる ', { extra: 1 })],
    decisions_needed: [decision(' よい\nか ', { extra: 1 })],
    post_merge_tasks: [' 反映\nする ', ''],
  }]);
  assert.deepEqual(first.behavior_changes, [change('A 変わる')]);
  assert.deepEqual(first.decisions_needed, [decision('よい か')]);
  assert.deepEqual(first.post_merge_tasks, ['反映 する']);
  assert.deepEqual(adoptImplPrNotes(first, [{ behavior_changes: [], decisions_needed: [], post_merge_tasks: [] }]), first);
  const replaced = adoptImplPrNotes(first, [{ behavior_changes: [change('C')] }]);
  assert.deepEqual(replaced, { ...first, behavior_changes: [change('C')] });
});

test('[pr-artifacts] adoptImplPrNotes: 文字列の behavior_changes・文字列が欠けた項目・enum 外の viewpoint・review_points は取り込まない', () => {
  assert.deepEqual(adoptImplPrNotes({ serial: [] }, [{
    behavior_changes: ['文字列の項目', change(' '), { situation: '使うとき', before: '前' }],
    decisions_needed: [decision('問い', { viewpoint: 'other' }), decision('問い', { viewpoint: 'toString' }), decision('問い', { reject_reply: '' })],
    review_points: ['見て'],
  }]), { serial: [] });
});

test('[pr-artifacts] summaryHumanItems: 終端サマリーに観点の表示名と問い、マージ後にやることを渡す', () => {
  assert.deepEqual(PR_DECISION_VIEWPOINTS, { impact: '使う人への影響', risk: 'リスクの受け入れ', irreversible: '戻しにくさ', unverified: 'まだ確かめていないこと' });
  const items = summaryHumanItems(plan({
    decisions_needed: Object.keys(PR_DECISION_VIEWPOINTS).map((viewpoint) => decision(`問い ${viewpoint}`, { viewpoint })),
    post_merge_tasks: ['反映する <!-- 隠す'],
  }));
  assert.deepEqual(items.decisionsNeeded, Object.entries(PR_DECISION_VIEWPOINTS).map(([k, viewpoint]) => ({ viewpoint, question: `問い ${k}` })));
  assert.equal(items.postMergeTasks.length, 1);
  assert.ok(items.postMergeTasks[0].startsWith('反映する') && !items.postMergeTasks[0].includes('<!--'), items.postMergeTasks[0]);
  assert.deepEqual(summaryHumanItems(null), { decisionsNeeded: [], postMergeTasks: [] });
});

// issue #793: 範囲外にした作業を PR 本文の「この PR に含めなかったもの」に載せる
test('[pr-artifacts] adoptImplPrNotes: out_of_scope は plan.out_of_scope に取り込み、PR 本文の見える部分に節を足す（空なら節なし）', () => {
  const adopted = adoptImplPrNotes({ serial: [] }, [{ task_id: 't', out_of_scope: ['  telemetry キーの削除（AC 外）  ', '', 'dotfiles の変更（worktree 外）', 'dotfiles の変更（worktree 外）'] }]);
  assert.deepEqual(adopted.out_of_scope, ['telemetry キーの削除（AC 外）', 'dotfiles の変更（worktree 外）']);
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ out_of_scope: adopted.out_of_scope }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.includes(`${PR_BODY_OUT_OF_SCOPE_HEADING}\n- telemetry キーの削除（AC 外）\n- dotfiles の変更（worktree 外）\n\n${AC_TABLE_UNVERIFIED}\n\n<details><summary>受入条件</summary>`), body);
  assert.ok(verifyPrBody(body, 1).ok, '節を足しても構造検証は通る');
  const kept = adoptImplPrNotes(adopted, [{ task_id: 't', out_of_scope: [] }]);
  assert.deepEqual(kept.out_of_scope, adopted.out_of_scope, '空の報告は前回分を保持する');
  assert.ok(!buildPrBody({ issue: 1, req: req(), plan: plan(), ledger: ledger(), testsurfHits: [], dangerHits: [] }).includes(PR_BODY_OUT_OF_SCOPE_HEADING));
  const many = Array.from({ length: PR_BODY_OUT_OF_SCOPE_MAX + 2 }, (_, i) => `oos-${i}`);
  const folded = buildPrBody({ issue: 1, req: req(), plan: plan({ out_of_scope: many }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(folded.includes(`- oos-${PR_BODY_OUT_OF_SCOPE_MAX - 1}\n（他 2 件）`), folded);
});

test('[pr-artifacts] PR body: pr_notes は PR_BODY_NOTES_MAX 件まで、超過分は件数だけ出す', () => {
  const notes = Array.from({ length: PR_BODY_NOTES_MAX + 2 }, (_, i) => ({ section: 'verification', text: `note-${i}` }));
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ pr_notes: notes }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.includes(`- 検証: note-${PR_BODY_NOTES_MAX - 1}`));
  assert.ok(!body.includes(`- 検証: note-${PR_BODY_NOTES_MAX}`));
  assert.ok(body.includes('（他 2 件）'), body);
});

// ---- issue #815: pr_sections（複数行 markdown）は切らずに <details> に載せる ----

// 40 行の対応表（ヘッダ 2 行 + 本体 40 行）。1 行あたり pr_notes の上限を超える長さにする。
const TABLE_40 = [
  '| # | 元の項目 | 移植先 | 状態 |',
  '|---|---|---|---|',
  ...Array.from({ length: 40 }, (_, i) => `| ${i + 1} | references/item-${i + 1}.md の節「${'説明'.repeat(10)}」 | skills/daily-blog-factory/references/item-${i + 1}.md | 移植済み |`),
].join('\n');

test('[pr-artifacts] pr_sections: 40 行の markdown table が改行を保ったまま切られずに <details> で本文に載る', () => {
  const adopted = adoptImplPrNotes({ summary: 's', serial: [] }, [{
    status: 'DONE', task_id: 'issue-1',
    pr_sections: [{ heading: '落とした項目が無いことの対応表', markdown: `\n${TABLE_40.replace(/\n/g, '\r\n')}\n\n` }],
    pr_notes: [{ section: 'verification', text: '対応表は下の折りたたみ' }],
  }]);
  assert.deepEqual(adopted.pr_sections, [{ heading: '落とした項目が無いことの対応表', markdown: TABLE_40 }], 'CRLF 正規化・前後の空行除去のみ');
  const body = buildPrBody({ issue: 1, req: req(), plan: adopted, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.includes(`<details><summary>落とした項目が無いことの対応表</summary>\n\n${TABLE_40}\n\n</details>`), body);
  assert.equal(body.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length, 40, '表の 40 行が 1 行ずつ残る');
  assert.ok(!body.includes('…'), '何も切られていない');
  assert.ok(body.trimEnd().endsWith('Closes #1'));
  assert.ok(verifyPrBody(body, 1).ok, '構造検証は通る');
});

test('[pr-artifacts] pr_sections: heading は 1 行に畳み HTML をエスケープ、空項目は捨て、空の報告は前回分を保持する', () => {
  const first = adoptImplPrNotes({ serial: [] }, [{ pr_sections: [
    { heading: ' A <b> &\n表 ', markdown: '| a |\n|---|\n| 1 |' },
    { heading: '', markdown: 'x' },
    { heading: 'h', markdown: '  \n ' },
  ] }]);
  assert.deepEqual(first.pr_sections, [{ heading: 'A <b> & 表', markdown: '| a |\n|---|\n| 1 |' }]);
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ pr_sections: first.pr_sections }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.includes('<details><summary>A &lt;b&gt; &amp; 表</summary>\n\n| a |\n|---|\n| 1 |\n\n</details>'), body);
  const kept = adoptImplPrNotes(first, [{ pr_sections: [] }]);
  assert.deepEqual(kept.pr_sections, first.pr_sections);
  const fixed = Object.values(PR_BODY_DETAILS).map((s) => `<details><summary>${s}</summary>`);
  assert.deepEqual(buildPrBody({ issue: 1, req: req(), plan: plan(), ledger: ledger(), testsurfHits: [], dangerHits: [] }).match(/<details><summary>[^<]*<\/summary>/g), fixed, 'pr_sections が無ければ判定材料の <details> だけ');
});

test('[pr-artifacts] pr_sections: 中身の </details> / <details> と行全体の Closes #<n> は無害化し、本物の Closes 行が落ちれば構造検証は Closes 欠落', () => {
  const markdown = '前置き\n</details>\n<DETAILS open>\nCloses #1\nCloses #999 \n文中の Closes #1 はそのまま';
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ pr_sections: [{ heading: 'h', markdown }] }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const block = body.slice(body.indexOf('<details><summary>h</summary>'), body.lastIndexOf('</details>') + '</details>'.length);
  assert.equal((body.match(/<\/details>/gi) ?? []).length, 4, '閉じタグは builder が置いた 4 個（判定材料 3 + pr_sections 1）だけ');
  assert.equal((body.match(/<details/gi) ?? []).length, 4, '開きタグは builder が置いた 4 個だけ');
  const Z = String.fromCharCode(0x200b);
  assert.ok(block.includes(`<${Z}/details>`) && block.includes(`<${Z}DETAILS open>`), block);
  assert.ok(block.includes(`\n${Z}Closes #1\n${Z}Closes #999 \n`), block);
  assert.ok(block.includes('文中の Closes #1 はそのまま'), '行全体一致でない Closes は変えない');
  assert.ok(verifyPrBody(body, 1).ok, '本物の Closes 行があれば構造検証は通る');
  const truncated = body.slice(0, body.lastIndexOf('Closes #1'));
  assert.equal(hasClosesLine(truncated, 1), false, '本物の Closes 行が落ちたら中身の偽物で present にしない');
  assert.ok(verifyPrBody(truncated, 1).missing.includes('Closes'));
});

test('[pr-artifacts] pr_sections: 閉じていないコードフェンスは閉じ、<!-- は無害化して、後続の </details> と Closes 行を飲み込ませない', () => {
  const Z = String.fromCharCode(0x200b);
  const bodyOf = (markdown) => buildPrBody({ issue: 1, req: req(), plan: plan({ pr_sections: [{ heading: 'h', markdown }] }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const blockOf = (body) => body.slice(body.indexOf('<details><summary>h</summary>'), body.lastIndexOf('</details>') + '</details>'.length);

  const backtick = blockOf(bodyOf('前置き\n```js\nconst a = 1;'));
  assert.ok(backtick.includes('const a = 1;\n```\n\n</details>'), `閉じフェンスが足される: ${backtick}`);
  const tilde = blockOf(bodyOf('~~~~\nx\n~~~'));
  assert.ok(tilde.includes('x\n~~~\n~~~~\n\n</details>'), `短い閉じは閉じとみなさず同じ長さで閉じる: ${tilde}`);
  const mixed = blockOf(bodyOf('```\n~~~\nx'));
  assert.ok(mixed.includes('x\n```\n\n</details>'), `別記号の行は閉じとみなさない: ${mixed}`);
  const balanced = blockOf(bodyOf('```\nx\n```\n後ろ'));
  assert.ok(balanced.includes('```\nx\n```\n後ろ\n\n</details>'), `閉じているフェンスは変えない: ${balanced}`);
  assert.ok(blockOf(bodyOf('   ```\nx\n```')).includes('   ```\nx\n```\n\n</details>'), '3 空白までのインデントもフェンスとして数える');
  const inline = blockOf(bodyOf('```npm test``` を実行する\n後ろ'));
  assert.ok(inline.includes('```npm test``` を実行する\n後ろ\n\n</details>'), `行頭のインラインコードはフェンスとみなさず閉じフェンスを足さない: ${inline}`);
  const inlineThenFence = blockOf(bodyOf('```a``` 説明\n```js\nx'));
  assert.ok(inlineThenFence.includes('x\n```\n\n</details>'), `インラインコード行の後の本物のフェンスは閉じる: ${inlineThenFence}`);

  const comment = bodyOf('前置き <!-- 閉じない');
  assert.ok(!comment.includes('<!--'), comment);
  assert.ok(comment.includes(`<!${Z}-- 閉じない`), comment);
  assert.ok(comment.trimEnd().endsWith('Closes #1'));
});

test('[pr-artifacts] PR body: 新しい欄の文字列に改行・`|`・<details>・<!--・Closes 行・コードフェンスがあっても、表・折りたたみ・Closes 行を壊さない', () => {
  const evils = ['a\nb', 'a | b', 'a \\| b', 'a \\\\| b', 'a\\', '<details><summary>x</summary>', '</details>', 'x <!-- y', 'Closes #1', 'x\nCloses #1\ny', '```js', '~~~', '```\ncode'];
  for (const evil of evils) {
    const p = adoptImplPrNotes(plan(), [{
      behavior_changes: [{ situation: evil, before: evil, after: evil }, { situation: evil, before: evil, after: `違う ${evil}` }],
      decisions_needed: [{ viewpoint: 'impact', question: evil, effect: evil, merge_if: evil, reject_if: evil, reject_reply: evil }],
      post_merge_tasks: [evil],
    }]);
    const body = buildPrBody({ issue: 1, req: req(), plan: p, testsurfHits: [], dangerHits: [] });
    assertBodyStructureIntact(body, 1);
    assert.equal((body.match(/<details>/g) ?? []).length, 3, `開きタグは builder が置いた 3 個だけ: ${evil}`);
    assert.equal((body.match(/<\/details>/g) ?? []).length, 3, `閉じタグは builder が置いた 3 個だけ: ${evil}`);
    // 見出し・表・箇条書きの行数は文字列の中身で変わらない
    const visible = visiblePart(body).split('\n');
    const from = visible.indexOf(PR_BODY_CHANGES_HEADING);
    const section = visible.slice(from, visible.indexOf(PR_BODY_AC_RESULTS_HEADING));
    assert.equal(section.length, 15, section.join('\n'));
    const rows = section.slice(3, 5);
    for (const row of rows) {
      // `\\` と `\|` を 1 組ずつ除いた残りの `|` が列の区切り（3 列なら 4 本）
      assert.equal(row.replace(/\\./g, '').split('|').length - 1, 4, `列が割れている（${JSON.stringify(evil)}）: ${row}`);
    }
    assert.ok(rows[0].endsWith('（同じ） |') && !rows[0].includes('**'), rows[0]);
    assert.match(rows[1].replace(/\\./g, ''), / \*\*違う .*\*\* \|$/);
  }
});

test('[pr-artifacts] prSectionsTrimFeedback: pr_sections の合計が上限以内なら null、超えたら合計・内訳・指示を 1 件返す', () => {
  const at = [{ heading: 'a', markdown: 'x'.repeat(PR_SECTIONS_MAX_CHARS - 1) }, { heading: 'b', markdown: 'y' }];
  assert.equal(prSectionsTrimFeedback(plan({ pr_sections: at })), null, '上限ちょうどは差し戻さない');
  assert.equal(prSectionsTrimFeedback(plan()), null, 'pr_sections 無しは差し戻さない');
  const over = [{ heading: 'a', markdown: 'x'.repeat(PR_SECTIONS_MAX_CHARS) }, { heading: 'b', markdown: 'yy' }];
  const fb = prSectionsTrimFeedback(plan({ pr_sections: over }));
  assert.equal(fb.length, 1);
  assert.deepEqual(fb[0].pr_sections_over_limit, {
    total_chars: PR_SECTIONS_MAX_CHARS + 2,
    max_chars: PR_SECTIONS_MAX_CHARS,
    sections: [{ heading: 'a', chars: PR_SECTIONS_MAX_CHARS }, { heading: 'b', chars: 2 }],
  });
  assert.ok(fb[0].instruction.includes('コード・テストは変更しない'), fb[0].instruction);
  assert.ok(fb[0].instruction.includes(`${PR_SECTIONS_MAX_CHARS} 字以内`), fb[0].instruction);
});

test('[pr-artifacts] prBodyLanguageFeedback: 日本語を含まない 1 行要約欄だけを列挙して 1 件返し、日本語だけなら null', () => {
  const ja = plan({
    behavior_changes: [change('`adoptImplPrNotes` が `pr_notes[].text` を取り込む')],
    decisions_needed: [decision('PR_SECTIONS_MAX_CHARS=3000 の値で足りるか')],
    post_merge_tasks: ['`nix run .#update` を実行する'],
    out_of_scope: ['dotfiles の settings.json 変更（worktree 外）'],
    architecture_decisions: [{ decision: 'JSON で返す', rationale: '' }, { decision: 'Unicode の Script で判定', rationale: '`\\p{Script=Han}` を使う' }],
    pr_notes: [{ section: 'verification', text: 'node --test: 12 pass / 0 fail を確認' }],
    pr_sections: [{ heading: 'Mapping', markdown: '| a | b |\n|---|---|\n| x | y |' }],
  });
  assert.equal(prBodyLanguageFeedback(ja), null, '識別子が混ざった日本語文と pr_sections の英語は差し戻さない');
  assert.equal(prBodyLanguageFeedback(plan()), null);

  const en = {
    ...ja,
    behavior_changes: [change('日本語の項目'), { situation: 'English item', before: 'Accepted', after: 'Rejected' }],
    decisions_needed: [decision('Is it ok?', { effect: 'E', merge_if: 'M', reject_if: 'R', reject_reply: 'Stop' })],
    post_merge_tasks: ['日本語', 'Apply the config'],
    out_of_scope: ['日本語', 'Dotfiles change (outside worktree)'],
    architecture_decisions: [{ decision: 'Use Unicode scripts', rationale: 'Avoids false positives' }, { decision: '日本語の判断', rationale: 'Short reason' }],
    pr_notes: [{ section: 'measurement', text: 'RSS 380Mi -> 120Mi' }],
  };
  const fb = prBodyLanguageFeedback(en);
  assert.equal(fb.length, 1);
  assert.deepEqual(fb[0].pr_body_not_japanese.items, [
    { field: 'behavior_changes[1].situation', text: 'English item' },
    { field: 'behavior_changes[1].before', text: 'Accepted' },
    { field: 'behavior_changes[1].after', text: 'Rejected' },
    { field: 'decisions_needed[0].question', text: 'Is it ok?' },
    { field: 'decisions_needed[0].effect', text: 'E' },
    { field: 'decisions_needed[0].merge_if', text: 'M' },
    { field: 'decisions_needed[0].reject_if', text: 'R' },
    { field: 'decisions_needed[0].reject_reply', text: 'Stop' },
    { field: 'post_merge_tasks[1]', text: 'Apply the config' },
    { field: 'out_of_scope[1]', text: 'Dotfiles change (outside worktree)' },
    { field: 'design_decisions[0].title', text: 'Use Unicode scripts' },
    { field: 'design_decisions[0].rationale', text: 'Avoids false positives' },
    { field: 'design_decisions[1].rationale', text: 'Short reason' },
    { field: 'pr_notes[0].text', text: 'RSS 380Mi -> 120Mi' },
  ]);
  assert.ok(fb[0].instruction.includes('コード・テストは変更しない'), fb[0].instruction);
  assert.ok(fb[0].instruction.includes('日本語で書き直し'), fb[0].instruction);
  assert.ok(fb[0].instruction.includes('behavior_changes / decisions_needed / post_merge_tasks / design_decisions / pr_notes / out_of_scope / pr_sections を全件返せ'), fb[0].instruction);
});

test('[pr-artifacts] prBodyEvidenceInstr: 判定役には PR 本文のテキストを渡し、checkbox と結果の表を根拠にさせない', () => {
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ pr_notes: [{ section: 'measurement', text: 'RSS 380Mi' }] }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const instr = prBodyEvidenceInstr(body);
  assert.ok(instr.includes(`<<<PR_BODY_PREVIEW_BEGIN>>>\n${body}<<<PR_BODY_PREVIEW_END>>>`), instr);
  assert.match(instr, /「PR 本文に書く」型の AC は、この本文テキスト/);
  assert.match(instr, /チェックボックス（- \[ \] \/ - \[x\]）は未確定であり、AC の充足・未達の根拠にするな/);
  assert.match(instr, /本文の「受入条件の結果」の表は未確定であり、AC の充足・未達の根拠にするな/);
});

// ---- issue #1366: 構成の変化の図（diagram）は evaluator の diagram_check で出し分ける ----

// anchors の ref は図の本文に現れない固有の文字列にする（本文に anchors を出さないことを確かめるため）
const DIAGRAM_ANCHORS = [
  { node: 'A', ref: 'src/anchor-only-a.mjs:ANCHOR_REF_A' },
  { node: 'B', ref: 'src/anchor-only-b.mjs:ANCHOR_REF_B' },
  { node: 'E', ref: 'src/anchor-only-e.mjs:ANCHOR_REF_E' },
];
const DIAGRAM = {
  kind: 'flowchart',
  before: { nodes: [{ id: 'A', label: '実装の報告' }, { id: 'B', label: '本文に図を載せる' }], edges: [{ from: 'A', to: 'B' }] },
  after: {
    nodes: [{ id: 'A', label: '実装の報告' }, { id: 'B', label: '本文に図を載せる' }, { id: 'E', label: '照合で一致', shape: 'decision' }],
    edges: [{ from: 'A', to: 'B' }, { from: 'E', to: 'B' }],
  },
  anchors: DIAGRAM_ANCHORS,
};
// DIAGRAM から組み立てる Mermaid の本文（ID の振り方・エスケープ・parser を通ることは pr-diagram.test.mjs が確かめる）
const DIAGRAM_SRC = [
  'flowchart TB', '  n1["実装の報告"]', '  n2["本文に図を載せる"]', '  n3{"照合で一致"}', '  n1 --> n2', '  n3 ==> n2',
  '  classDef same fill:#eaeef2,stroke:#6e7781,color:#1f2328', '  classDef add fill:#aceebb,stroke:#1a7f37,color:#1f2328,stroke-width:3px',
  '  class n1,n2 same', '  class n3 add', '  linkStyle 0 stroke:#6e7781', '  linkStyle 1 stroke:#1a7f37,stroke-width:3px',
].join('\n');
const diagramBody = (o = {}, diagramCheck) => buildPrBody({
  issue: 1, req: req(), plan: plan({ behavior_changes: [change('変わること')], decisions_needed: [decision('見てほしい')], diagram: DIAGRAM, ...o }),
  testsurfHits: [], dangerHits: [], ...(diagramCheck === undefined ? {} : { diagramCheck }),
});
const diagramSectionOf = (body) => {
  const start = body.indexOf(`${PR_BODY_DIAGRAM_HEADING}\n`);
  assert.ok(start >= 0, `構成の変化の節が無い:\n${body}`);
  return body.slice(start, body.indexOf(`\n\n${PR_BODY_DECISIONS_NEEDED_HEADING}（`, start));
};
const FIGURE = `\`\`\`mermaid\n${DIAGRAM_SRC}\n\`\`\`\n\n${PR_BODY_DIAGRAM_LEGEND}`;

// CommonMark のフェンス規則で text を走査し、閉じていないフェンスの開き記号を返す（無ければ null）。
function openFenceIn(text) {
  let open = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    if (open == null) {
      if (!(m[1][0] === '`' && m[2].includes('`'))) open = m[1];
    } else if (m[1][0] === open[0] && m[1].length >= open.length && m[2].trim() === '') open = null;
  }
  return open;
}

// 本文の構造が中身に壊されていないこと: 本物の Closes 行（末尾）の前に閉じていないフェンスも `<!--` も無く構造検証が通り、
// 本物の Closes 行を取り除くと中身の偽の Closes 行は数えられない。
function assertBodyStructureIntact(body, issue) {
  assert.ok(body.endsWith(`\n\nCloses #${issue}\n`), `本文が本物の Closes 行で終わらない:\n${body}`);
  const beforeCloses = body.slice(0, body.lastIndexOf(`Closes #${issue}`));
  assert.equal(openFenceIn(beforeCloses), null, `Closes 行の前に閉じていないフェンスがある:\n${body}`);
  assert.ok(!beforeCloses.includes('<!--'), `Closes 行の前に <!-- がある:\n${body}`);
  assert.ok(verifyPrBody(body, issue).ok, JSON.stringify(verifyPrBody(body, issue)));
  assert.equal(hasClosesLine(beforeCloses, issue), false, `中身の偽の Closes 行が数えられている:\n${body}`);
}

test('[pr-artifacts] adoptImplPrNotes: 構造化データの diagram を正規化して anchors ごと plan.diagram に取り込み、null・不正な報告は前回分を保持する', () => {
  const anchors = [{ node: 'A', ref: 'src/a.mjs:run' }, { node: 'B', ref: 'src/b.mjs:TABLE' }];
  const side = (to) => ({ nodes: [{ id: 'A', label: '利用者' }, { id: to, label: '相手' }], edges: [{ from: 'A', to, label: '送る' }] });
  const first = adoptImplPrNotes({ serial: [] }, [{ diagram: {
    kind: 'flowchart', extra: 1,
    // id・ラベルは前後の空白を除き、連続空白を 1 空白に畳む。改行はラベルの 1 つ目だけ残す。知らないキーと、その kind で使わないキー（attributes）は落とす
    before: { nodes: [{ id: ' A ', label: ' 利用 \n 者\n\n一覧 ', extra: 1 }, { id: 'B', label: '相手', attributes: [] }], edges: [{ from: 'A ', to: ' B', label: '送る\r\n', extra: 1 }], extra: 1 },
    after: side('C'),
    // node か ref が空白だけの項目は落とし、残りは前後の空白を除いて残す
    anchors: [{ node: ' A ', ref: ' src/a.mjs:run\n', extra: 1 }, { node: ' ', ref: 'src/x.mjs:x' }, { node: 'X', ref: '\t' }, { node: 'Y' }, null, anchors[1]],
  } }]);
  assert.deepEqual(first.diagram, {
    kind: 'flowchart',
    before: { nodes: [{ id: 'A', label: '利用\n者 一覧' }, { id: 'B', label: '相手' }], edges: [{ from: 'A', to: 'B', label: '送る' }] },
    after: side('C'), anchors,
  });
  for (const kept of [
    adoptImplPrNotes(first, [{ diagram: null }]),
    adoptImplPrNotes(first, [{ behavior_changes: [change('b')] }]),
    adoptImplPrNotes(first, [{ diagram: { kind: 'gantt', before: side('B'), after: side('C'), anchors } }]),
  ]) assert.deepEqual(kept.diagram, first.diagram);
  const er = (label) => ({
    nodes: [{ id: 'A', label, attributes: [{ name: 'id', type: 'uuid' }] }, { id: 'B', label: '注文', attributes: [] }],
    edges: [{ from: 'A', to: 'B', label: '持つ', cardinality: 'one_to_many' }],
  });
  const erNormalized = (label) => ({ ...er(label), nodes: [er(label).nodes[0], { id: 'B', label: '注文' }] });
  const replaced = adoptImplPrNotes(first, [{ diagram: { kind: 'er', before: er('利用者'), after: er('会員'), anchors: [anchors[0]] } }, { diagram: null }]);
  assert.deepEqual(replaced.diagram, { kind: 'er', before: erNormalized('利用者'), after: erNormalized('会員'), anchors: [anchors[0]] });
  assert.ok(!('diagram' in adoptImplPrNotes({ serial: [] }, [{ diagram: null }])), '図の無い run は plan.diagram を持たない');
});

test('[pr-artifacts] adoptImplPrNotes: before / after が Mermaid の文の diagram は図ごと採らない（片方だけでも同じ）', () => {
  const anchors = [{ node: 'A', ref: 'src/a.mjs:run' }];
  const side = { nodes: [{ id: 'A', label: '利用者' }, { id: 'B', label: '相手' }], edges: [{ from: 'A', to: 'B' }] };
  const prev = adoptImplPrNotes({ serial: [] }, [{ diagram: { kind: 'flowchart', before: side, after: side, anchors } }]);
  assert.deepEqual(prev.diagram, { kind: 'flowchart', before: side, after: side, anchors });
  const text = 'flowchart LR\n  A[利用者] --> B[相手]';
  for (const diagram of [
    { kind: 'flowchart', before: text, after: text, anchors },
    { kind: 'flowchart', before: side, after: text, anchors },
    { kind: 'flowchart', before: text, after: side, anchors },
  ]) {
    const adopted = adoptImplPrNotes({ serial: [] }, [{ diagram, behavior_changes: [change('今回')] }]);
    assert.ok(!('diagram' in adopted), `Mermaid の文の図を採っている: ${JSON.stringify(diagram)}`);
    assert.deepEqual(adopted.behavior_changes, [change('今回')]);
    assert.ok(!buildPrBody({ issue: 1, req: req(), plan: plan(adopted), testsurfHits: [], dangerHits: [] }).includes(PR_BODY_DIAGRAM_HEADING));
    // plan.diagram に直接置かれても本文には出さない
    assert.ok(!diagramBody({ diagram }).includes(PR_BODY_DIAGRAM_HEADING));
    assert.deepEqual(adoptImplPrNotes(prev, [{ diagram }]).diagram, prev.diagram, '前回の有効な図は残す');
  }
});

test('[pr-artifacts] adoptImplPrNotes: 構造化データの形が不正・上限超過の図は図だけを落として「構成の変化」を出さず、同じ報告の他のフィールドは取り込む', () => {
  assert.deepEqual([PR_DIAGRAM_NODES_MAX, PR_DIAGRAM_EDGES_MAX, PR_DIAGRAM_LABEL_MAX, PR_DIAGRAM_ATTRIBUTES_MAX, PR_DIAGRAM_ATTRIBUTE_TEXT_MAX], [15, 20, 40, 20, 100]);
  assert.deepEqual(PR_DIAGRAM_NODE_SHAPES, ['box', 'decision']);
  assert.deepEqual(PR_DIAGRAM_CARDINALITIES, ['one_to_one', 'one_to_many', 'many_to_many']);
  const anchors = [{ node: 'A', ref: 'src/a.mjs:run' }];
  const ok = { nodes: [{ id: 'A', label: '入口' }, { id: 'B', label: '結果' }], edges: [{ from: 'A', to: 'B', label: '進む' }] };
  const nodesOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `N${i}`, label: `ノード ${i}` }));
  const edgesOf = (n) => Array.from({ length: n }, () => ({ from: 'N0', to: 'N1' }));
  const figure = (kind, before, after = ok) => ({ kind, before, after, anchors });
  const prev = adoptImplPrNotes({ serial: [] }, [{ diagram: figure('flowchart', ok), behavior_changes: [change('前回')] }]);

  // 上限ちょうどは採る（ラベルの字数は改行も含めて code point で数える）
  const atLimit = {
    nodes: [{ id: 'N0', label: `${'𠮷'.repeat(PR_DIAGRAM_LABEL_MAX - 2)}\n𠮷` }, ...nodesOf(PR_DIAGRAM_NODES_MAX).slice(1)],
    edges: [{ from: 'N0', to: 'N1', label: 'あ'.repeat(PR_DIAGRAM_LABEL_MAX) }, ...edgesOf(PR_DIAGRAM_EDGES_MAX - 1)],
  };
  assert.deepEqual(adoptImplPrNotes(prev, [{ diagram: figure('flowchart', atLimit) }]).diagram, figure('flowchart', atLimit));
  const erAtLimit = {
    nodes: [{ id: 'A', label: '利用者', attributes: Array.from({ length: PR_DIAGRAM_ATTRIBUTES_MAX }, (_, i) => ({ name: `c${i}`, type: 'text' })) }],
    edges: [{ from: 'A', to: 'A', label: '紹介する', cardinality: 'many_to_many' }],
  };
  assert.deepEqual(adoptImplPrNotes(prev, [{ diagram: figure('er', erAtLimit, erAtLimit) }]).diagram, figure('er', erAtLimit, erAtLimit));

  const rejected = {
    'ノード 0 件': figure('flowchart', { nodes: [], edges: [] }),
    'after のノード 0 件': figure('flowchart', ok, { nodes: [], edges: [] }),
    'nodes が配列でない': figure('flowchart', { nodes: { id: 'A', label: '入口' }, edges: [] }),
    'edges が無い': figure('flowchart', { nodes: ok.nodes }),
    '辺の from がノード一覧に無い': figure('flowchart', { ...ok, edges: [{ from: 'X', to: 'B' }] }),
    '辺の to がノード一覧に無い': figure('flowchart', { ...ok, edges: [{ from: 'A', to: 'X' }] }),
    'after の辺が before にだけあるノードを指す': figure('flowchart', ok, { nodes: [{ id: 'A', label: '入口' }], edges: [{ from: 'A', to: 'B' }] }),
    'ID が空白だけ': figure('flowchart', { nodes: [...ok.nodes, { id: ' \n', label: 'x' }], edges: [] }),
    'ID が無い': figure('flowchart', { nodes: [...ok.nodes, { label: 'x' }], edges: [] }),
    'ラベルが空白だけ': figure('flowchart', { nodes: [...ok.nodes, { id: 'C', label: '\t ' }], edges: [] }),
    'ラベルが文字列でない': figure('flowchart', { nodes: [...ok.nodes, { id: 'C', label: 1 }], edges: [] }),
    '辺のラベルが空白だけ': figure('flowchart', { ...ok, edges: [{ from: 'A', to: 'B', label: ' ' }] }),
    'ID の重複': figure('flowchart', { nodes: [...ok.nodes, { id: 'A', label: '別の入口' }], edges: [] }),
    'ノード 16 件': figure('flowchart', { nodes: nodesOf(PR_DIAGRAM_NODES_MAX + 1), edges: [] }),
    '辺 21 件': figure('flowchart', { nodes: nodesOf(2), edges: edgesOf(PR_DIAGRAM_EDGES_MAX + 1) }),
    'ノードのラベル 41 字': figure('flowchart', { nodes: [{ id: 'A', label: 'あ'.repeat(PR_DIAGRAM_LABEL_MAX + 1) }], edges: [] }),
    '辺のラベル 41 字': figure('flowchart', { ...ok, edges: [{ from: 'A', to: 'B', label: 'x'.repeat(PR_DIAGRAM_LABEL_MAX + 1) }] }),
    'ID 65 字': figure('flowchart', { nodes: [{ id: 'n'.repeat(PR_DIAGRAM_ANCHOR_NODE_MAX + 1), label: 'x' }], edges: [] }),
    'enum 外の shape': figure('flowchart', { nodes: [{ id: 'A', label: '入口', shape: 'circle' }], edges: [] }),
    'kind が sequence': figure('sequence', ok, { ...ok, edges: [] }),
    'er の関係にラベルが無い': figure('er', { ...ok, edges: [{ from: 'A', to: 'B', cardinality: 'one_to_one' }] }),
    'er の関係に cardinality が無い': figure('er', ok),
    'er の cardinality が enum 外': figure('er', { ...ok, edges: [{ from: 'A', to: 'B', label: '持つ', cardinality: 'one_to_two' }] }),
    'er の属性 21 件': figure('er', { nodes: [{ id: 'A', label: '利用者', attributes: Array.from({ length: PR_DIAGRAM_ATTRIBUTES_MAX + 1 }, (_, i) => ({ name: `c${i}`, type: 'text' })) }], edges: [] }),
    'er の属性の name が 101 字': figure('er', { nodes: [{ id: 'A', label: '利用者', attributes: [{ name: 'x'.repeat(PR_DIAGRAM_ATTRIBUTE_TEXT_MAX + 1), type: 'text' }] }], edges: [] }),
    'er の属性の name が空白だけ': figure('er', { nodes: [{ id: 'A', label: '利用者', attributes: [{ name: ' ', type: 'text' }] }], edges: [] }),
  };
  for (const [name, diagram] of Object.entries(rejected)) {
    const report = { diagram, behavior_changes: [change('今回')], decisions_needed: [decision('今回の点')], out_of_scope: ['範囲外'], pr_notes: [{ section: 'measurement', text: '計測値' }] };
    const adopted = adoptImplPrNotes({ serial: [] }, [report]);
    assert.ok(!('diagram' in adopted), `${name}: 不正な図を採っている`);
    assert.deepEqual(adopted.behavior_changes, [change('今回')], `${name}: 同じ報告の behavior_changes を取り込んでいない`);
    assert.deepEqual(adopted.decisions_needed, [decision('今回の点')], `${name}: 同じ報告の decisions_needed を取り込んでいない`);
    assert.deepEqual(adopted.out_of_scope, ['範囲外'], `${name}: 同じ報告の out_of_scope を取り込んでいない`);
    assert.deepEqual(adopted.pr_notes, [{ section: 'measurement', text: '計測値' }], `${name}: 同じ報告の pr_notes を取り込んでいない`);
    const body = buildPrBody({ issue: 1, req: req(), plan: plan(adopted), testsurfHits: [], dangerHits: [] });
    assert.ok(!body.includes(PR_BODY_DIAGRAM_HEADING) && !body.includes('```mermaid'), `${name}: 構成の変化の節が出ている:\n${body}`);
    assert.ok(body.includes(`${CHANGES_HEAD}\n${changeRow('今回')}`), `${name}: 何が変わるかが出ていない`);
    // 有効な図を 1 度返していれば、差し戻しの後の不正な図では前回分を残す
    assert.deepEqual(adoptImplPrNotes(prev, [report]).diagram, prev.diagram, `${name}: 前回分の図を保持していない`);
  }
});

test('[pr-artifacts] adoptImplPrNotes: 図の id・ラベルから Unicode の書式文字（双方向の上書き・ゼロ幅文字・BOM）を消し、書式文字だけのラベルの図は採らない', () => {
  const anchors = [{ node: 'A', ref: 'src/a.mjs:run' }];
  const side = (label) => ({
    nodes: [{ id: 'A\u200b', label }, { id: 'B', label: '結果' }],
    edges: [{ from: 'A', to: 'B', label: '\u2066進む\u2069' }],
  });
  const diagram = { kind: 'flowchart', before: side('入口'), after: side('\u202e認証を\u200b通さない\u202c\ufeff\u00ad'), anchors };
  const adopted = adoptImplPrNotes({ serial: [] }, [{ diagram }]);
  assert.deepEqual(adopted.diagram.after, {
    nodes: [{ id: 'A', label: '認証を通さない' }, { id: 'B', label: '結果' }],
    edges: [{ from: 'A', to: 'B', label: '進む' }],
  });
  const body = buildPrBody({ issue: 1, req: req(), plan: plan(adopted), testsurfHits: [], dangerHits: [] });
  assert.ok(body.includes('```mermaid'), `図が出ていない:\n${body}`);
  assert.ok(!/\p{Cf}/u.test(body.slice(body.indexOf(PR_BODY_DIAGRAM_HEADING), body.lastIndexOf('```'))), `図に書式文字が残っている:\n${body}`);
  // 書式文字だけのラベルは空白だけのラベルと同じく図ごと採らない
  const onlyFormat = { ...diagram, after: side('\u200b\u202e\ufeff') };
  assert.ok(!('diagram' in adoptImplPrNotes({ serial: [] }, [{ diagram: onlyFormat }])));
});

test('[pr-artifacts] adoptImplPrNotes: anchors が無い・0 件・41 件以上・長すぎる node / ref を含む図は採らず前回分を保持し、同じ報告の他のフィールドは取り込む', () => {
  assert.deepEqual([PR_DIAGRAM_ANCHORS_MAX, PR_DIAGRAM_ANCHOR_NODE_MAX, PR_DIAGRAM_ANCHOR_REF_MAX], [40, 64, 200]);
  const figure = { kind: 'flowchart', before: { nodes: [{ id: 'A', label: '入口' }], edges: [] }, after: { nodes: [{ id: 'A', label: '入口' }, { id: 'B', label: '結果' }], edges: [{ from: 'A', to: 'B' }] } };
  const many = (n) => Array.from({ length: n }, (_, i) => ({ node: `N${i}`, ref: `src/n.mjs:f${i}` }));
  const prev = adoptImplPrNotes({ serial: [] }, [{ diagram: { ...figure, anchors: [{ node: 'A', ref: 'src/prev.mjs:prev' }] }, behavior_changes: [change('前回')], decisions_needed: [decision('前回の点')] }]);
  // 上限ちょうどは採る（字数は code point で数える）
  const atLimit = [...many(PR_DIAGRAM_ANCHORS_MAX - 1), { node: 'あ'.repeat(PR_DIAGRAM_ANCHOR_NODE_MAX), ref: '𠮷'.repeat(PR_DIAGRAM_ANCHOR_REF_MAX) }];
  assert.deepEqual(adoptImplPrNotes(prev, [{ diagram: { ...figure, anchors: atLimit } }]).diagram, { ...figure, anchors: atLimit });
  const rejected = {
    'anchors が無い': figure,
    'anchors が配列でない': { ...figure, anchors: { node: 'A', ref: 'src/a.mjs:run' } },
    'anchors が 0 件': { ...figure, anchors: [] },
    '空白の項目を落とした結果 0 件': { ...figure, anchors: [{ node: ' ', ref: 'src/a.mjs:run' }, { node: 'A', ref: '\n' }] },
    '41 件': { ...figure, anchors: many(PR_DIAGRAM_ANCHORS_MAX + 1) },
    'node が 65 字': { ...figure, anchors: [{ node: 'A', ref: 'src/a.mjs:run' }, { node: 'n'.repeat(PR_DIAGRAM_ANCHOR_NODE_MAX + 1), ref: 'src/a.mjs:run' }] },
    'ref が 201 字': { ...figure, anchors: [{ node: 'A', ref: 'src/a.mjs:run' }, { node: 'B', ref: 'r'.repeat(PR_DIAGRAM_ANCHOR_REF_MAX + 1) }] },
  };
  for (const [name, diagram] of Object.entries(rejected)) {
    const adopted = adoptImplPrNotes(prev, [{ diagram, behavior_changes: [change('今回')], decisions_needed: [decision('今回の点')], out_of_scope: ['範囲外'] }]);
    assert.deepEqual(adopted.diagram, prev.diagram, `${name}: 前回分の図を保持していない`);
    assert.deepEqual(adopted.behavior_changes, [change('今回')], `${name}: 同じ報告の behavior_changes を取り込んでいない`);
    assert.deepEqual(adopted.decisions_needed, [decision('今回の点')], `${name}: 同じ報告の decisions_needed を取り込んでいない`);
    assert.deepEqual(adopted.out_of_scope, ['範囲外'], `${name}: 同じ報告の out_of_scope を取り込んでいない`);
    assert.ok(!('diagram' in adoptImplPrNotes({ serial: [] }, [{ diagram }])), `${name}: 前回分が無ければ図を持たない`);
  }
});

test('[pr-artifacts] PR body: anchors は diagram_check が一致・未照合のどちらの本文にも出さない', () => {
  for (const check of [{ consistent: true, mismatches: [] }, undefined, null]) {
    const body = diagramBody({}, check);
    assert.ok(body.includes(DIAGRAM_SRC), `図が載っていない:\n${body}`);
    for (const a of DIAGRAM_ANCHORS) assert.ok(!body.includes(a.ref), `anchors の ref が本文に出ている（${a.ref}）:\n${body}`);
    assert.ok(!body.includes('anchors'), body);
  }
});

test('[pr-artifacts] PR body: 構成の変化は「何が変わるか」の直後に出し、diagram_check が一致なら変更前後を重ねた図 1 枚と凡例を出す', () => {
  const body = diagramBody({}, { consistent: true, mismatches: [] });
  assert.ok(body.includes(`${CHANGES_HEAD}\n${changeRow('変わること')}\n\n${PR_BODY_DIAGRAM_HEADING}\n`), `「何が変わるか」の直後に無い:\n${body}`);
  assert.equal(diagramSectionOf(body), `${PR_BODY_DIAGRAM_HEADING}\n${FIGURE}`);
  assert.ok(!body.includes('⚠️ 図は'), body);
  assertBodyStructureIntact(body, 1);
  // 図が無い plan は節ごと出さない
  assert.ok(!diagramBody({ diagram: undefined }, { consistent: true, mismatches: [] }).includes(PR_BODY_DIAGRAM_HEADING));
});

// ---- issue #1410: 「画面の変化」は PR の差分で変わった基準画像の PNG のパスと、撮影できなかった理由を出す ----

const visualBody = (visualSnapshots, o = {}) => buildPrBody({
  issue: 1, req: req(), plan: plan({ behavior_changes: [change('変わること')], decisions_needed: [decision('見てほしい')], ...o }),
  testsurfHits: [], dangerHits: [], ...(visualSnapshots === undefined ? {} : { visualSnapshots }),
});
const visualSectionOf = (body) => {
  const start = body.indexOf(`${PR_BODY_VISUAL_HEADING}\n`);
  assert.ok(start >= 0, `画面の変化の節が無い:\n${body}`);
  return body.slice(start, body.indexOf(`\n\n${PR_BODY_DECISIONS_NEEDED_HEADING}（`, start));
};

test('[pr-artifacts] PR body: 画面の変化は PR の差分で変わった PNG のパスを並べ、見比べは Files changed で行う旨を 1 行添える', () => {
  assert.equal(PR_BODY_VISUAL_HEADING, '## 画面の変化');
  const body = visualBody({ changed: ['tests/visual/home.png', 'apps/web/e2e/__screenshots__/login/form.png'], notes: [] });
  assert.equal(visualSectionOf(body), [
    PR_BODY_VISUAL_HEADING,
    `基準画像の PNG が 2 件変わった。${PR_BODY_VISUAL_COMPARE_NOTE}`,
    '- `tests/visual/home.png`',
    '- `apps/web/e2e/__screenshots__/login/form.png`',
  ].join('\n'));
  assert.ok(PR_BODY_VISUAL_COMPARE_NOTE.includes('Files changed'), PR_BODY_VISUAL_COMPARE_NOTE);
  // 「何が変わるか」（図があればその後）の次、「あなたの判断がほしいこと」の前に出す
  assert.ok(body.includes(`${CHANGES_HEAD}\n${changeRow('変わること')}\n\n${PR_BODY_VISUAL_HEADING}\n`), body);
  const withDiagram = visualBody({ changed: ['tests/visual/home.png'], notes: [] }, { diagram: DIAGRAM });
  assert.ok(withDiagram.indexOf(PR_BODY_DIAGRAM_HEADING) < withDiagram.indexOf(PR_BODY_VISUAL_HEADING), withDiagram);
  assertBodyStructureIntact(body, 1);
});

test('[pr-artifacts] PR body: 変わった PNG が 0 件で理由も無ければ画面の変化の節を出さない（宣言の無い run の null も同じ）', () => {
  for (const vs of [undefined, null, { changed: [], notes: [] }, { changed: [' '], notes: [''] }, {}]) {
    assert.ok(!visualBody(vs).includes(PR_BODY_VISUAL_HEADING), JSON.stringify(vs));
  }
  assert.equal(visualBody({ changed: [], notes: [] }), visualBody(undefined));
});

test('[pr-artifacts] PR body: 撮影できなかった・結果を捨てた理由は、変わった PNG が 0 件でも画面の変化に 1 行ずつ出す', () => {
  const failed = '撮影のコマンドが exit 1 で失敗したため、この撮影の PNG は入れていない';
  assert.equal(visualSectionOf(visualBody({ changed: [], notes: [failed] })), `${PR_BODY_VISUAL_HEADING}\n⚠️ ${failed}`);
  const discarded = '撮影のコマンドが paths の下の PNG 以外を変えたため、この撮影の結果をすべて捨てた: src/app.ts, package.json';
  assert.equal(visualSectionOf(visualBody({ changed: ['tests/visual/home.png'], notes: [discarded] })), [
    PR_BODY_VISUAL_HEADING,
    `基準画像の PNG が 1 件変わった。${PR_BODY_VISUAL_COMPARE_NOTE}`,
    '- `tests/visual/home.png`',
    `⚠️ ${discarded}`,
  ].join('\n'));
});

test(`[pr-artifacts] PR body: 変わった PNG は先頭 ${PR_BODY_VISUAL_PATHS_MAX} 件を並べ、超過分は「（他 N 件）」に畳む。パスと理由の中身で本文の構造を壊させない`, () => {
  const many = Array.from({ length: PR_BODY_VISUAL_PATHS_MAX + 3 }, (_, i) => `tests/visual/p${i}.png`);
  const section = visualSectionOf(visualBody({ changed: many, notes: [] }));
  assert.ok(section.startsWith(`${PR_BODY_VISUAL_HEADING}\n基準画像の PNG が ${many.length} 件変わった。`), section);
  assert.equal(section.split('\n').filter((l) => l.startsWith('- `')).length, PR_BODY_VISUAL_PATHS_MAX);
  assert.ok(section.endsWith(`- \`tests/visual/p${PR_BODY_VISUAL_PATHS_MAX - 1}.png\`\n（他 3 件）`), section);

  const hostile = visualBody({
    changed: ['tests/visual/a`b.png', 'tests/visual/\nCloses #1\n.png', 'tests/visual/<details>x.png'],
    notes: ['捨てた: </details>\nCloses #1\n<!-- x'],
  });
  assertBodyStructureIntact(hostile, 1);
  assert.ok(visualSectionOf(hostile).includes("- `tests/visual/a'b.png`"), hostile);
});

// ---- issue #1412: pr-iterate の後に本文を作り直すときは、最終の head の PR の差分から作った一覧を載せ、PR 作成時の一覧を再掲しない ----

test('[pr-artifacts] visualSnapshotsAfterIterate: pr-iterate の後の本文は最終の head の一覧を載せ、PR 作成時の一覧は載せない（一覧が無ければ取得できなかった旨）', () => {
  const atPr = { changed: ['tests/visual/at-pr.png'], notes: ['PR 作成時の理由'] };
  const final = { changed: ['tests/visual/home.png', 'tests/visual/new.png'], notes: [] };
  assert.deepEqual(visualSnapshotsAfterIterate(atPr, final), final);
  const section = visualSectionOf(visualBody(visualSnapshotsAfterIterate(atPr, final)));
  assert.ok(section.includes('- `tests/visual/new.png`') && !section.includes('at-pr.png') && !section.includes('PR 作成時の理由'), section);
  // 最終の head で PNG の変化が無くなった run は節ごと出さない（PR 作成時の一覧に戻さない）
  assert.ok(!visualBody(visualSnapshotsAfterIterate(atPr, { changed: [], notes: [] })).includes(PR_BODY_VISUAL_HEADING));
  // pr-iterate が一覧を返さなかった・形が違う run は、PR 作成時の一覧に戻さず取得できなかった旨を出す
  for (const missing of [undefined, null, 'x', { changed: 'a.png', notes: [] }, { changed: [] }]) {
    assert.deepEqual(visualSnapshotsAfterIterate(atPr, missing), { changed: [], notes: [PR_BODY_VISUAL_FINAL_UNAVAILABLE] }, JSON.stringify(missing));
  }
  assert.equal(visualSectionOf(visualBody(visualSnapshotsAfterIterate(atPr, undefined))), `${PR_BODY_VISUAL_HEADING}\n⚠️ ${PR_BODY_VISUAL_FINAL_UNAVAILABLE}`);
  // 宣言の無い run（PR 作成時の材料が null）は null のまま
  assert.equal(visualSnapshotsAfterIterate(null, final), null);
  assert.equal(visualSnapshotsAfterIterate(null, undefined), null);
});

test('[pr-artifacts] PR body: 最後に撮影できた tree が最終の tree と違う run（撮り直しの失敗・最後の修正の push の後に上限で終了）は「最終の画面は撮り直せていない」を 1 行出す', () => {
  assert.equal(VISUAL_SNAPSHOTS_STALE_NOTE, '最終の画面は撮り直せていない（PNG は前の tree のもの）');
  const atPr = { changed: ['tests/visual/home.png'], notes: [] };
  const list = { ok: true, lines: ['tests/visual/home.png'] };
  // 撮り直しの失敗: 失敗の理由と、PNG が前の tree のものである旨の両方を出す
  const failed = '撮影のコマンドが exit 7 で失敗したため、この撮影の PNG は入れていない';
  assert.equal(visualSectionOf(visualBody(visualSnapshotsAfterIterate(atPr, visualSnapshotsReport(list, failed, true)))), [
    PR_BODY_VISUAL_HEADING,
    `基準画像の PNG が 1 件変わった。${PR_BODY_VISUAL_COMPARE_NOTE}`,
    '- `tests/visual/home.png`',
    `⚠️ ${failed}`,
    `⚠️ ${VISUAL_SNAPSHOTS_STALE_NOTE}`,
  ].join('\n'));
  // 最後の修正の push の後に上限で終わった: 撮影は失敗していないので、撮り直せていない旨だけを出す
  assert.equal(visualSectionOf(visualBody(visualSnapshotsAfterIterate(atPr, visualSnapshotsReport(list, null, true)))), [
    PR_BODY_VISUAL_HEADING,
    `基準画像の PNG が 1 件変わった。${PR_BODY_VISUAL_COMPARE_NOTE}`,
    '- `tests/visual/home.png`',
    `⚠️ ${VISUAL_SNAPSHOTS_STALE_NOTE}`,
  ].join('\n'));
  // 変わった PNG が 0 件でも 1 行は出す。最後に撮影できた tree が最終の tree と同じ run は出さない
  assert.equal(visualSectionOf(visualBody(visualSnapshotsAfterIterate(atPr, visualSnapshotsReport({ ok: true, lines: [] }, null, true)))), `${PR_BODY_VISUAL_HEADING}\n⚠️ ${VISUAL_SNAPSHOTS_STALE_NOTE}`);
  assert.ok(!visualBody(visualSnapshotsAfterIterate(atPr, visualSnapshotsReport(list, null, false))).includes(VISUAL_SNAPSHOTS_STALE_NOTE));
  // 表示だけ: 節の外（受入条件・Closes 等）は撮り直せた run と同じ
  const strip = (body) => body.replace(visualSectionOf(body), '');
  assert.equal(strip(visualBody(visualSnapshotsReport(list, failed, true))), strip(visualBody(visualSnapshotsReport(list, null, false))));
});

test('[pr-artifacts] PR body: diagram_check が無ければ図の前に「⚠️ 図は diff と未照合」の 1 行を付けて出す', () => {
  assert.equal(PR_BODY_DIAGRAM_UNVERIFIED, '⚠️ 図は diff と未照合');
  for (const body of [diagramBody(), diagramBody({}, null)]) {
    assert.equal(diagramSectionOf(body), `${PR_BODY_DIAGRAM_HEADING}\n${PR_BODY_DIAGRAM_UNVERIFIED}\n\n${FIGURE}`);
    assertBodyStructureIntact(body, 1);
  }
});

test('[pr-artifacts] PR body: diagram_check が食い違いなら図を出さず「⚠️ 図は diff と食い違ったため載せていない」と mismatches の箇条書きだけを出す', () => {
  assert.equal(PR_BODY_DIAGRAM_MISMATCH, '⚠️ 図は diff と食い違ったため載せていない');
  const body = diagramBody({}, { consistent: false, mismatches: ['after の E --> B は diff に無い', ' diff の\nC 追加が図に無い '] });
  assert.equal(diagramSectionOf(body), `${PR_BODY_DIAGRAM_HEADING}\n${PR_BODY_DIAGRAM_MISMATCH}\n- after の E --> B は diff に無い\n- diff の C 追加が図に無い`);
  assert.ok(!body.includes('```mermaid') && !body.includes(DIAGRAM_SRC), `食い違った図が載っている:\n${body}`);
  assertBodyStructureIntact(body, 1);
  assert.equal(diagramSectionOf(diagramBody({}, { consistent: false })), `${PR_BODY_DIAGRAM_HEADING}\n${PR_BODY_DIAGRAM_MISMATCH}`, 'mismatches が無くても図は出さない');
});

test('[pr-artifacts] PR body: ラベルの ``` ・</details>・<!-- ・Closes 行は図のフェンスを閉じず、本文の構造を壊させない', () => {
  const hostile = '```\n</details>\n<!-- x\nCloses #1\n````';
  const side = { nodes: [{ id: 'A', label: hostile }, { id: 'B', label: 'Closes #1' }], edges: [{ from: 'A', to: 'B', label: hostile }] };
  for (const check of [undefined, { consistent: true, mismatches: [] }]) {
    const body = diagramBody({ diagram: { ...DIAGRAM, before: side } }, check);
    const section = diagramSectionOf(body);
    // フェンスは開いた ``` の次の行頭の ``` で閉じ、その中に行頭のフェンス記号・Closes 行・ラベル由来のタグが無い
    const figure = section.slice(section.indexOf('```mermaid\n'));
    assert.deepEqual(figure.split('\n').filter((l) => /^ {0,3}(`{3,}|~{3,})/.test(l)), ['```mermaid', '```'], figure);
    assert.ok(!/^Closes #/m.test(figure) && !figure.replaceAll('<br/>', '').includes('<'), figure);
    assert.ok(figure.endsWith(`\n\`\`\`\n\n${PR_BODY_DIAGRAM_LEGEND}`), figure);
    assert.equal((body.match(/<\/details>/g) ?? []).length, 3, '閉じタグは builder が置いた 3 個だけ');
    assertBodyStructureIntact(body, 1);
  }
});

test('[pr-artifacts] PR body: mismatches の <!-- ・Closes 行・</details>・フェンス記号は無害化して本文の構造を壊させない', () => {
  const Z = String.fromCharCode(0x200b);
  const body = diagramBody({}, { consistent: false, mismatches: ['<!-- 閉じない', 'Closes #1', '</details>', '```', 'x\nCloses #1'] });
  assert.equal(diagramSectionOf(body), [
    PR_BODY_DIAGRAM_HEADING, PR_BODY_DIAGRAM_MISMATCH,
    `- <!${Z}-- 閉じない`, `- ${Z}Closes #1`, `- <${Z}/details>`, `- ${Z}\`\`\``, '- x Closes #1',
  ].join('\n'));
  assert.equal((body.match(/<\/details>/g) ?? []).length, 3, '閉じタグは builder が置いた 3 個だけ');
  assertBodyStructureIntact(body, 1);
});

test('[pr-artifacts] PR body: hit なしは「なし」、AC / decisions が空でも判定材料の <details> は残る', () => {
  const body = buildPrBody({ issue: 5, req: req({ acceptance_criteria: [] }), plan: plan({ architecture_decisions: [], serial: [] }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.equal(detailsOf(body, '受入条件'), '（なし）', body);
  assert.equal(detailsOf(body, '設計判断'), '（なし）', body);
  assert.equal(detailsOf(body, '検証'), '- danger-grep: なし\n- test-surface: なし', body);
  assert.ok(body.trimEnd().endsWith('Closes #5'));
});

test('[pr-artifacts] PR body: plan.summary が空なら issue_title、両方空なら issue #<n> の変更 を結論にする', () => {
  const b1 = buildPrBody({ issue: 9, req: req({ issue_title: 'fallback title' }), plan: plan({ summary: '' }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(b1.startsWith('**fallback title**'), b1);
  const b2 = buildPrBody({ issue: 9, req: { issue_title: '' }, plan: plan({ summary: '' }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(b2.startsWith('**issue #9 の変更**'), b2);
});

test('[pr-artifacts] PR body: 結論は改行・連続空白を1空白に畳む', () => {
  const body = buildPrBody({ issue: 1, req: req(), plan: plan({ summary: '行1\n\n  行2   行3' }), ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.startsWith('**行1 行2 行3**'), body);
});

test('[pr-artifacts] PR body: 同一入力 → 同一出力（決定論）', () => {
  const input = { ...INPUT, ledger: ledger([{ id: 'AC-1', checked: true }]), testsurfHits: [], dangerHits: [] };
  assert.equal(buildPrBody(input), buildPrBody(structuredClone(input)));
});

test('[pr-artifacts] PR body: null / undefined の任意入力で throw しない', () => {
  const body = buildPrBody({ issue: 9, req: { issue_title: 't' }, plan: null, ledger: null, testsurfHits: null, dangerHits: undefined });
  assert.ok(body.trimEnd().endsWith('Closes #9'));
});

// ---- (a) 件数上限: 巨大 planner 出力でも設計判断・hit の列挙は上限件数で畳む（字数では切らない） ----

test('[pr-artifacts] PR body: 設計判断は PR_BODY_DECISIONS_MAX 件・hit は 5 件まで列挙し、超過分は件数だけ出す', () => {
  const decisions = Array.from({ length: 12 }, (_, i) => ({ decision: `決定${i}`, rationale: 'り'.repeat(400) }));
  const dangerHits = Array.from({ length: 20 }, (_, i) => ({ class: `class${i}`, file: `src/f${i}.ts` }));
  const body = buildPrBody({ issue: 642, req: req(), plan: plan({ architecture_decisions: decisions }), ledger: ledger(), testsurfHits: [], dangerHits });
  const decisionLines = detailsOf(body, '設計判断').split('\n');
  assert.equal(decisionLines.length, PR_BODY_DECISIONS_MAX + 1, decisionLines.join('\n'));
  assert.equal(decisionLines.at(-1), `（他 ${12 - PR_BODY_DECISIONS_MAX} 件は plan 参照）`);
  assert.ok(body.includes('- danger-grep: 20 件（class0: `src/f0.ts`、class1: `src/f1.ts`、class2: `src/f2.ts`、class3: `src/f3.ts`、class4: `src/f4.ts`、他 15 件）'), body);
});

// ---- (b) 構造の順序・存在（verifyPrBody） ----

test('[pr-artifacts] verifyPrBody: 通常 fixture で ok:true・missing 空・見出しが単調増加の順序で現れる', () => {
  const body = buildPrBody({ ...INPUT, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const result = verifyPrBody(body, 642);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.missing, []);
  const indices = ['**', ...Object.values(PR_BODY_DETAILS).map((s) => `<details><summary>${s}</summary>`), 'Closes #642'].map((marker) => body.indexOf(marker));
  for (const idx of indices) assert.ok(idx >= 0, `marker が見つからない: ${JSON.stringify(indices)}`);
  for (let i = 1; i < indices.length; i++) assert.ok(indices[i] > indices[i - 1], `順序が単調増加でない: ${JSON.stringify(indices)}`);
});

// ---- (c) Closes 行 ----

test('[pr-artifacts] Closes 行: 末尾に存在し hasClosesLine が真、欠落・桁違いでは偽', () => {
  const body = buildPrBody({ ...INPUT, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  assert.ok(body.trimEnd().endsWith('Closes #642'));
  assert.equal(hasClosesLine(body, 642), true);
  const withoutClosesLine = body.trimEnd().split('\n').slice(0, -1).join('\n');
  assert.equal(hasClosesLine(withoutClosesLine, 642), false);
  assert.equal(hasClosesLine('Closes #6420', 642), false);
});

// ---- (d) verifyPrBody: セクション欠落検出（PR #660 症状） ----

test('[pr-artifacts] verifyPrBody: 設計判断 以降が欠落した本文は missing に 検証 / Closes を含み ok:false', () => {
  const full = buildPrBody({ ...INPUT, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const truncated = full.split('<details><summary>設計判断')[0].trimEnd();
  const result = verifyPrBody(truncated, 642);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['設計判断', '検証', 'Closes'], JSON.stringify(result));
  assert.ok(result.missing.includes('Closes'), JSON.stringify(result));
});

test('[pr-artifacts] PR_CLOSES_STATUS_VALUES は 4 値の closed enum', () => {
  assert.deepEqual(PR_CLOSES_STATUS_VALUES, ['verified', 'reinjected', 'missing', 'unverified']);
});

// ---- (f) 受入条件の結果の表と checkbox は acResults（evaluator の判定）だけから付ける（issue #1365） ----

test('[pr-artifacts] PR body: 受入条件の結果の表は最初の <details> の直前に AC 1 件 1 行で出て、checkbox も同じ結果から付く', () => {
  assert.deepEqual([PR_BODY_AC_RESULTS_HEADING, PR_BODY_AC_UNVERIFIED, PR_BODY_AC_STALE], ['## 受入条件の結果', '⚠️ 未検証', '⚠️ 修正後に未再評価']);
  const body = buildPrBody({
    ...INPUT,
    req: req({ acceptance_criteria: ['AC one', 'AC two', 'AC three', 'AC four'] }),
    plan: plan({ out_of_scope: ['範囲外'] }),
    // ledger の checked は結果に使わない（AC-2 は ledger で checked でも satisfied:false なら ❌、AC-4 は判定が無いので未検証）
    ledger: ledger([{ id: 'AC-1', checked: false }, { id: 'AC-2', checked: true }, { id: 'AC-4', checked: true }]),
    acResults: [
      { ac_index: 2, gist: '要旨その3', satisfied: true, evidence: 'src/c.mjs:3 で確認', test_files: [] },
      { ac_index: 0, gist: '要旨その1', satisfied: true, evidence: 'src/a.test.mjs::t', verified_by: 'test', test_files: ['src/a.test.mjs', 'src/b.test.mjs'] },
      { ac_index: 1, gist: '要旨その2', satisfied: false, evidence: 'src/b.mjs:10 が未実装' },
    ],
    testsurfHits: [],
    dangerHits: [],
  });
  assert.ok(body.includes([
    `${PR_BODY_OUT_OF_SCOPE_HEADING}\n- 範囲外`,
    [
      AC_TABLE_HEAD,
      '| AC-1 | 要旨その1 | ✅ | `src/a.test.mjs`, `src/b.test.mjs` |',
      '| AC-2 | 要旨その2 | ❌ | src/b.mjs:10 が未実装 |',
      '| AC-3 | 要旨その3 | ✅ | src/c.mjs:3 で確認 |',
      '| AC-4 | — | ⚠️ 未検証 | — |',
    ].join('\n'),
    '<details><summary>受入条件</summary>',
  ].join('\n\n')), body);
  assert.equal(detailsOf(body, '受入条件'), '- [x] AC one\n- [ ] AC two\n- [x] AC three\n- [ ] AC four');
  assert.ok(body.indexOf(PR_BODY_AC_RESULTS_HEADING) < body.indexOf('<details>'), '表は見える部分に置く');
});

test('[pr-artifacts] PR body: acResults 無しなら ledger が全 AC checked でも全行が ⚠️ 未検証で checkbox はすべて [ ]', () => {
  const body = buildPrBody({
    ...INPUT,
    ledger: ledger([{ id: 'AC-1', checked: true }, { id: 'AC-2', checked: true }]),
    testsurfHits: [],
    dangerHits: [],
  });
  assert.deepEqual(acTableRows(body), [['AC-1', '—', '⚠️ 未検証', '—'], ['AC-2', '—', '⚠️ 未検証', '—']]);
  assert.equal(detailsOf(body, '受入条件'), '- [ ] AC one\n- [ ] AC two');
  assert.ok(!body.includes('✅') && !body.includes('- [x]'), body);
});

test('[pr-artifacts] PR body: satisfied:false の AC は ❌ で checkbox は [ ]', () => {
  const body = buildPrBody({
    ...INPUT,
    ledger: ledger([{ id: 'AC-1', checked: true }, { id: 'AC-2', checked: true }]),
    acResults: [{ ac_index: 0, gist: 'g1', satisfied: false, evidence: 'e1' }, { ac_index: 1, gist: 'g2', satisfied: true, evidence: 'e2' }],
    testsurfHits: [],
    dangerHits: [],
  });
  assert.deepEqual(acTableRows(body), [['AC-1', 'g1', '❌', 'e1'], ['AC-2', 'g2', '✅', 'e2']]);
  assert.equal(detailsOf(body, '受入条件'), '- [ ] AC one\n- [x] AC two');
});

test('[pr-artifacts] PR body: CI 判定前（Evaluate 時点の applyCiAcResults(…, null)）の ci AC は ❌ ではなく ⚠️ 未検証で checkbox は [ ]', () => {
  const actors = ['agent', 'ci'];
  const evalResults = [{ ac_index: 0, gist: 'g1', satisfied: true, evidence: 'e1' }, { ac_index: 1, gist: 'g2', satisfied: true, evidence: 'e2' }];
  const build = (ciVerify) => buildPrBody({
    ...INPUT,
    ledger: ledger(),
    acResults: applyCiAcResults(evalResults, actors, ciVerify),
    testsurfHits: [],
    dangerHits: [],
  });
  const before = build(null);
  assert.equal(acTableRows(before)[0][2], '✅');
  assert.equal(acTableRows(before)[1][2], PR_BODY_AC_UNVERIFIED);
  assert.equal(detailsOf(before, '受入条件'), '- [x] AC one\n- [ ] AC two');
  // ci AC の要旨は evaluator の gist
  assert.equal(acTableRows(before)[1][1], 'g2');
  // check が完了していない・待っていない run（Final reconcile の pending / not_run）も ❌ ではなく ⚠️ 未検証
  for (const status of ['pending', 'not_run']) {
    const row = acTableRows(build({ status, checks: ['e2e'] }))[1];
    assert.equal(row[2], PR_BODY_AC_UNVERIFIED, status);
    assert.equal(row[1], 'g2', status);
  }
  // CI の判定後は未達なら ❌、success なら ✅
  assert.equal(acTableRows(build({ status: 'failed', checks: ['e2e'] }))[1][2], '❌');
  assert.equal(acTableRows(build({ status: 'passed', checks: ['e2e'] }))[1][2], '✅');
});

test('[pr-artifacts] PR body: acStale は全 AC の結果を ⚠️ 修正後に未再評価 にし、修正前の ✅ / ❌ と根拠を残さず checkbox はすべて [ ]', () => {
  const body = buildPrBody({
    ...INPUT,
    acResults: [{ ac_index: 0, gist: 'g1', satisfied: true, evidence: 'e1', test_files: ['a.test.mjs'] }, { ac_index: 1, gist: 'g2', satisfied: false, evidence: 'e2' }],
    acStale: true,
    testsurfHits: [],
    dangerHits: [],
  });
  assert.deepEqual(acTableRows(body), [['AC-1', 'g1', '⚠️ 修正後に未再評価', '—'], ['AC-2', 'g2', '⚠️ 修正後に未再評価', '—']]);
  assert.equal(detailsOf(body, '受入条件'), '- [ ] AC one\n- [ ] AC two');
  assert.ok(!body.includes('✅') && !body.includes('❌'), body);
});

test('[pr-artifacts] PR body: 表のセル（gist / evidence / test_files）の `|`・改行・<!--・</details>・Closes 行は本文の構造を変えない', () => {
  const body = buildPrBody({
    issue: 1,
    req: req(),
    plan: plan(),
    acResults: [
      { ac_index: 0, gist: 'a | b\n<details>', satisfied: true, evidence: '確認した <!-- 以降を隠す\nCloses #1\n</details>\n<details><summary>偽</summary>' },
      { ac_index: 1, gist: 'Closes #1', satisfied: true, evidence: 'x', test_files: ['t/<!--a|b`.test.mjs'] },
    ],
    testsurfHits: [],
    dangerHits: [],
  });
  const rows = acTableRows(body);
  assert.equal(rows.length, 2, `セルの中身で行が増減した: ${JSON.stringify(rows)}`);
  for (const r of rows) assert.equal(r.length, 4, `セルの中身で列が増減した: ${JSON.stringify(r)}`);
  assert.equal(rows[0][1], 'a \\| b <​details>');
  assert.equal(rows[1][3], '`t/<!​--a\\|b.test.mjs`');
  // 末尾の本物の Closes 行より前に、閉じていない `<!--`（GitHub が以降をコメントとして飲み込む）が無い
  const beforeCloses = body.slice(0, body.lastIndexOf('\nCloses #1\n'));
  assert.ok(!beforeCloses.includes('<!--'), beforeCloses);
  assert.equal((body.match(/^Closes #1\s*$/gm) ?? []).length, 1, 'Closes 行は末尾の 1 行だけ');
  assert.equal((body.match(/<details>/g) ?? []).length, 3, '開きタグは builder が置いた 3 個だけ');
  assert.equal((body.match(/<\/details>/g) ?? []).length, 3, '閉じタグは builder が置いた 3 個だけ');
  assert.ok(body.indexOf(PR_BODY_AC_RESULTS_HEADING) < body.indexOf('<details>'));
  assert.deepEqual(verifyPrBody(body, 1).missing, []);
  assert.ok(verifyPrBody(body, 1).ok);
});

// ---- prPhasePrompt (既存) ----

test('[pr-artifacts] prompt: 本文を verbatim 転写させ bare 単文の git / gh を順に実行させる', () => {
  const commitMessage = buildCommitMessage(INPUT);
  const prBody = buildPrBody({ ...INPUT, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/tmp/wt', base: 'main', branch: 'feature/issue-642', repo: 'o/r', issue: 642, commitMessage, prBody });
  assert.ok(p.includes(commitMessage), 'commit message 本文が prompt に verbatim で含まれる');
  assert.ok(p.includes(prBody), 'PR body 本文が prompt に verbatim で含まれる');
  assert.ok(p.includes('<<<COMMIT_MSG_BEGIN>>>') && p.includes('<<<COMMIT_MSG_END>>>'));
  assert.ok(p.includes('<<<PR_BODY_BEGIN>>>') && p.includes('<<<PR_BODY_END>>>'));
  assert.ok(p.includes('/tmp/wt/.devflow-tmp/commit-msg.txt') && p.includes('/tmp/wt/.devflow-tmp/pr-body.md'));
  // git は cwd（worktree）で実行する bare 単文
  assert.ok(p.includes('1. `/plugin/libexec/devflow-stage`（'), '手順 1 の stage が plugin の libexec/devflow-stage の絶対パスでない');
  assert.doesNotMatch(p, /`git (?:[^\s`]+ )*add\b/, 'prompt に git の add を直接実行させる手順が残っている');
  assert.ok(p.includes('`git commit -F /tmp/wt/.devflow-tmp/commit-msg.txt`'), '手順 2 の commit が bare 形でない');
  assert.ok(p.includes(`3. \`/plugin/libexec/pr-push start /tmp/wt/.devflow-tmp/push-output.log\` → \`/plugin/libexec/pr-push wait /tmp/wt/.devflow-tmp/push-output.log --wait-sec ${PR_PUSH_WAIT_SEC}\``), '手順 3 の push が bare 名 pr-push の start → wait でない');
  assert.ok(p.includes('`git rev-parse HEAD`'), '手順 6 の rev-parse が bare 形でない');
  assert.ok(p.includes('cwd は worktree（EnterWorktree 済み）'), 'bare 注記が cwd=worktree 前提の文言になっていない');
  assert.ok(p.includes(`4. \`gh api -X POST repos/o/r/pulls -f 'title=refactor(dev-flow): PR phase を純関数で生成する (#642)' -f head=feature/issue-642 -f base=main -F draft=true -F body=@/tmp/wt/.devflow-tmp/pr-body.md --jq '{number, html_url}'\``), p);
  // PR 番号は応答の number から取る（URL の末尾を読ませない）。label の無い run は label の POST を指示しない
  assert.ok(p.includes('5. 手順 4 の stdout の JSON の html_url を pr_url、number を pr_number として返す。\n'), p);
  assert.ok(!p.includes('/labels'));
  assert.ok(p.includes('pr_url') && p.includes('pr_number') && p.includes('committed'));
});

test('[pr-artifacts] prompt: repo 未解決なら repos/{owner}/{repo} の placeholder を使う', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'dev', branch: 'b', repo: null, issue: 1, commitMessage: 'fix: say "hi" (#1)\n', prBody: 'Closes #1' });
  assert.ok(p.includes(`\`gh api -X POST repos/{owner}/{repo}/pulls -f 'title=fix: say "hi" (#1)' -f head=b -f base=dev `), p);
});

test('[pr-artifacts] prompt: 同一入力 → 同一出力（決定論）', () => {
  const a = { pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' };
  assert.equal(prPhasePrompt(a), prPhasePrompt({ ...a }));
});

// ---- prPhasePrompt の中断契約 / prPhaseFailure (issue #682) ----

test('[pr-artifacts] prompt: 手順 2〜4 の失敗で failed_step / failure_reason を埋めて中断する契約と Output format を持つ', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' });
  assert.ok(p.includes('"failed_step": "" | "commit" | "push" | "pr-create"'), 'Output format に failed_step の閉じた enum が無い');
  assert.ok(p.includes('"failure_reason": string'), 'Output format に failure_reason が無い');
  assert.ok(p.includes('stderr 末尾 1〜3 行'), 'failure_reason の内容（stderr 末尾 1〜3 行）が指示されていない');
  assert.ok(p.includes('failed_step:"commit" で中断'), '手順 2（commit）の中断指示が無い');
  assert.ok(p.includes('failed_step:"push" で中断'), '手順 3（push）の中断指示が無い');
  assert.ok(p.includes('failed_step:"pr-create" で中断'), '手順 4（pr-create）の中断指示が無い');
  assert.ok(p.includes('成功時は空文字'), '成功時に failed_step / failure_reason を空文字にする指示が無い');
});

// ---- prPhasePrompt の push timeout / 再発行禁止（issue #804） ----

test('[pr-artifacts] prompt: 手順 3 の push は Bash timeout: 600000 指定・run_in_background 禁止・完了前の PR 作成と再発行を禁じ、running なら wait を再実行せず返す', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' });
  const step3 = p.split('\n').find((l) => l.startsWith('3. `/plugin/libexec/pr-push '));
  assert.ok(step3, `手順 3 の push 行が無い: ${p}`);
  assert.ok(step3.includes('どちらも Bash tool の `timeout: 600000` を指定して実行'), `手順 3 に timeout: 600000 指定が無い: ${step3}`);
  assert.ok(step3.includes('`run_in_background` は使わない（禁止）'), `手順 3 に run_in_background 禁止が無い: ${step3}`);
  assert.ok(step3.includes('push の結果が返るまで手順 4（PR の作成）を実行しない'), `push 完了前の PR 作成の禁止が無い: ${step3}`);
  assert.ok(step3.includes('push を再発行しない（timeout・background 化した場合も含む）'), `push 再発行禁止が無い: ${step3}`);
  assert.ok(step3.includes('"passed" なら手順 4 へ進む'), step3);
  assert.ok(step3.includes('"running" なら手順 4 を実行せず、wait も再実行せずに'), step3);
  assert.ok(step3.includes('それ以外は failed_step:"push" で中断する'), step3);
  // --no-verify は使わない（hook の検査を捨てない）: 付けない指示はあるが、付けた形の実行指示は無い
  assert.ok(step3.includes('`--no-verify` は付けない'), `--no-verify 不使用の指示が無い: ${step3}`);
  assert.ok(!/(git push|pr-push)[^`]*--no-verify/.test(p), 'push に --no-verify を付けた形がある');
  // timeout 指定は push の手順に付く（手順 4 の PR 作成より前）
  assert.ok(p.indexOf('timeout: 600000') < p.indexOf('4. `gh api -X POST '), 'timeout 指定が手順 4 より前（手順 3）に無い');
});

// ---- prPhasePrompt の push 出力末尾（issue #819） ----

test('[pr-artifacts] prompt: 手順 3 は pr-push に push log を渡し、JSON を push_result に verbatim で返させ、push の failure_reason は書かせない', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' });
  const step3 = p.split('\n').find((l) => l.startsWith('3. `/plugin/libexec/pr-push '));
  assert.ok(step3, `手順 3 の push 行が無い: ${p}`);
  // push log は .devflow-tmp/ 配下（ephemeral。realized-diff から除外される）
  assert.equal(prPushLogPath('/w'), `/w/.devflow-tmp/${PR_PUSH_LOG_NAME}`);
  assert.ok(step3.startsWith(`3. \`/plugin/libexec/pr-push start /w/.devflow-tmp/push-output.log\` → \`/plugin/libexec/pr-push wait /w/.devflow-tmp/push-output.log --wait-sec ${PR_PUSH_WAIT_SEC}\``), step3);
  // push は bare `git push` 単文として実行させない（出力が tool 上限で切れて末尾が見えない）
  assert.ok(!p.split('\n').some((l) => /^\d+\. `git push/.test(l)), 'bare git push を手順として実行させている');
  assert.ok(step3.includes('stdout の JSON を、キーの追加・削除・値の書き換えをせず push_result に入れる'), step3);
  // JSON が見えなければ固定の JSON（推測させない）
  assert.ok(step3.includes('{"status":"error","exit_code":null,"log":"/w/.devflow-tmp/push-output.log","tail":""} を一字一句そのまま push_result に入れる'), step3);
  assert.ok(step3.includes('failure_reason は空文字にする（push の理由は呼び出し側が push_result から決める。hook の途中経過等から推測・要約して書かない）'), step3);
  assert.ok(p.includes('"failure_reason": string, "push_result": object'), 'Output format に push_result が無い');
  // 定数は pr-push.sh の実体と一致する（script 側と prompt 側のずれ防止）
  const script = readFileSync(join(here, '..', 'dev-flow', 'scripts', 'pr-push.sh'), 'utf8');
  assert.ok(script.includes('git push origin HEAD'), 'pr-push.sh が git push origin HEAD を実行しない');
});

test('[pr-artifacts] prPhaseFailure: step:push なら pushLog のパスをエラー文に載せ、他の step・pushLog 未指定では載せない', () => {
  const pushLog = prPushLogPath('/wt');
  const pushFail = { pr_url: '', pr_number: 0, committed: true, failed_step: 'push', failure_reason: '', push_result: pushResult('') };
  const msg = prPhaseFailure(pushFail, { pushLog });
  assert.ok(msg.includes(`step: push、reason: ${PR_PUSH_TAIL_UNAVAILABLE}、push 出力全文: /wt/.devflow-tmp/push-output.log）`), msg);
  assert.ok(!prPhaseFailure({ ...pushFail, failed_step: 'commit' }, { pushLog }).includes('push 出力全文'));
  assert.ok(!prPhaseFailure({ ...pushFail, failed_step: 'pr-create' }, { pushLog }).includes('push 出力全文'));
  assert.ok(!prPhaseFailure(pushFail).includes('push 出力全文'));
  assert.equal(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 1, committed: true }, { pushLog }), null);
});

// ---- pr-push を経ない push の検出（issue #852） ----

test('[pr-artifacts] prompt: push を行う git コマンドを literal で書かない（haiku が pr-push の代わりに叩く）', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' });
  assert.ok(!p.includes('git push'), `prompt に git push が現れる: ${p.match(/[^\n]*git push[^\n]*/)?.[0]}`);
  const step3 = p.split('\n').find((l) => l.startsWith('3. `/plugin/libexec/pr-push '));
  assert.ok(step3.includes('push はこの 2 コマンドだけで行い、git の push サブコマンドを直接実行しない'), step3);
});

test('[pr-artifacts] prPhaseFailure: step:push で push_result が pr-push の JSON でなければ reason は pr-push not invoked の固定文言、push log は案内しない（proxy の文は使わない）', () => {
  const pushLog = prPushLogPath('/wt');
  assert.ok(PR_PUSH_NOT_INVOKED_REASON.startsWith('pr-push not invoked'), PR_PUSH_NOT_INVOKED_REASON);
  const base = { pr_url: '', pr_number: 0, committed: true, failed_step: 'push', failure_reason: 'proxy が作文した理由' };
  for (const result of [undefined, null, '', 'pr-push: exit=1', {}, { status: 'failed' }, { status: 'bogus', log: '/l' }, { status: 'failed', log: '' }]) {
    const pr = result === undefined ? base : { ...base, push_result: result };
    const facts = prPhaseFailureFacts(pr, { pushLog });
    assert.deepEqual(facts, { failed_step: 'push', failure_reason: PR_PUSH_NOT_INVOKED_REASON, committed: true }, `result=${JSON.stringify(result)}`);
    const msg = prPhaseFailure(pr, { pushLog });
    assert.ok(msg.includes(`step: push、reason: ${PR_PUSH_NOT_INVOKED_REASON}）`), msg);
    assert.ok(!msg.includes('push 出力全文') && !msg.includes(pushLog), msg);
    const comment = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts, commands: ['git push origin HEAD'] });
    assert.ok(comment.includes(`\`\`\`\n${PR_PUSH_NOT_INVOKED_REASON}\n\`\`\``), comment);
    assert.ok(!comment.includes('push 出力全文') && !comment.includes(pushLog), comment);
  }
  // push 以外の段は push_result を見ない
  assert.equal(prPhaseFailureFacts({ ...base, failed_step: 'commit', failure_reason: 'x' }, { pushLog }).failure_reason, 'x');
});

test('[pr-artifacts] prPhaseFailure: push_result が pr-push の JSON なら reason は末尾行の verbatim か固定文言で、proxy の文は使わず push log を載せる', () => {
  const pushLog = prPushLogPath('/wt');
  const tail = '❌ Pre-push checks failed\nerror: failed to push some refs';
  for (const [result, reason] of [
    [pushResult(tail), tail],
    [pushResult(''), PR_PUSH_TAIL_UNAVAILABLE],
    [{ status: 'error', exit_code: null, log: pushLog, tail: '' }, PR_PUSH_TAIL_UNAVAILABLE],
    [{ status: 'running', exit_code: null, log: pushLog, tail: '', wait_capped: true }, PR_PUSH_WAIT_CAPPED_REASON],
  ]) {
    const pr = { pr_url: '', pr_number: 0, committed: true, failed_step: 'push', failure_reason: 'proxy が作文した理由', push_result: result };
    assert.deepEqual(prPhaseFailureFacts(pr, { pushLog }), { failed_step: 'push', failure_reason: reason, committed: true, push_log: pushLog });
    assert.ok(prPhaseFailure(pr, { pushLog }).includes(`step: push、reason: ${reason}、push 出力全文: ${pushLog}）`));
  }
});

// ---- prPhasePrompt の cwd branch 照合（issue #700） ----

test('[pr-artifacts] prompt: 手順 0 で git rev-parse --abbrev-ref HEAD を branch と照合し、不一致なら git add 等を実行せず failed_step:"commit" で中断する', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'feature/issue-642', repo: 'o/r', issue: 642, commitMessage: 'x (#642)\n', prBody: 'y' });
  assert.ok(p.includes('`git rev-parse --abbrev-ref HEAD`'), '手順 0 の branch 確認コマンドが無い');
  assert.ok(p.includes('手順 0'), '手順 0 として明示されていない');
  assert.ok(p.includes('が `feature/issue-642` と一致するか確認する'), 'branch と照合する指示が無い');
  assert.ok(p.includes('git add 等の後続手順を一切実行せず、failed_step:"commit"'), '不一致時に後続手順を実行せず中断する指示が無い');
  assert.ok(p.includes('cwd branch mismatch: expected feature/issue-642'), 'failure_reason に cwd branch mismatch の内容が無い');
  assert.ok(p.includes('（pr_url は空文字、pr_number は 0、committed は false、head_sha は空文字）'), '不一致中断時の戻り値が明示されていない');
  // 手順 0 の branch 確認は手順 1（git add）より前に置かれる
  assert.ok(p.indexOf('git rev-parse --abbrev-ref HEAD') < p.indexOf('`/plugin/libexec/devflow-stage`'), '手順 0 は手順 1（stage）より前に無ければならない');
});

test('[pr-artifacts] prPhaseFailure: 成功応答（committed:true・pr_url 非空・pr_number 正）は null', () => {
  assert.equal(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 1, committed: true }), null);
  assert.equal(prPhaseFailure({ pr_url: 'http://x/pull/7', pr_number: '7', committed: true, failed_step: '', failure_reason: '' }), null);
});

test('[pr-artifacts] prPhaseFailure: committed:false / pr_url 空 / pr_number 非正のいずれかで失敗文を返し step・reason・生の 3 値を含む', () => {
  const reason = "fatal: Unable to create '.git/index.lock': Operation not permitted";
  const msg = prPhaseFailure({ pr_url: '', pr_number: 0, committed: false, failed_step: 'commit', failure_reason: reason });
  assert.ok(msg.startsWith('dev-flow: PR phase 失敗（step: commit、reason: ' + reason + '）'), msg);
  assert.ok(msg.includes('pr_url=""') && msg.includes('pr_number=0') && msg.includes('committed=false'), msg);
  // 個別条件: どれか 1 つでも fail-closed
  assert.ok(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 1, committed: false, failed_step: 'push', push_result: pushResult('remote: 403') }).includes('step: push、reason: remote: 403'));
  assert.ok(prPhaseFailure({ pr_url: '', pr_number: 1, committed: true, failed_step: 'pr-create', failure_reason: 'GraphQL: base branch not found' }).includes('step: pr-create、reason: GraphQL: base branch not found'));
  assert.ok(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 0, committed: true }) !== null);
  assert.ok(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 'abc', committed: true }) !== null);
  assert.ok(prPhaseFailure({ pr_url: 'http://x/pull/1', pr_number: 1.5, committed: true }) !== null);
});

test('[pr-artifacts] prPhaseFailure: failed_step 欠落 / enum 外は step: unknown、failure_reason 欠落は未報告と明記する', () => {
  const msg = prPhaseFailure({ pr_url: '', pr_number: 0, committed: false });
  assert.ok(msg.includes('step: unknown'), msg);
  assert.ok(msg.includes('reason: （proxy が failure_reason を返さず）'), msg);
  assert.ok(prPhaseFailure({ pr_url: '', pr_number: 0, committed: false, failed_step: 'add', failure_reason: 'x' }).includes('step: unknown、reason: x'));
  assert.deepEqual(PR_FAILED_STEP_VALUES, ['commit', 'push', 'pr-create']);
});

// ---- PR phase 失敗の failure 終端（issue #823）: workflow は throw せず、facts を返り値に載せる ----

test('[pr-artifacts] prompt: 中断時の head_sha は committed:true なら手順 6 の git rev-parse HEAD だけを実行して返す', () => {
  const p = prPhasePrompt({ pluginRoot: '/plugin', wt: '/w', base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'x (#1)\n', prBody: 'y' });
  assert.ok(p.includes('head_sha は committed が true なら手順 6 の `git rev-parse HEAD` だけを実行してその stdout・それ以外は空文字'), p);
});

test('[pr-artifacts] prPhaseFailureFacts: 成功は null、失敗は failed_step / failure_reason / committed と取れた head_sha・push log だけを返す', () => {
  assert.equal(prPhaseFailureFacts({ pr_url: 'http://x/pull/1', pr_number: 1, committed: true }), null);
  const pushLog = prPushLogPath('/wt');
  const push = prPhaseFailureFacts({ pr_url: '', pr_number: 0, committed: true, head_sha: ' abc123 ', failed_step: 'push', failure_reason: '', push_result: pushResult('remote: 403\n') }, { pushLog });
  assert.deepEqual(push, { failed_step: 'push', failure_reason: 'remote: 403', committed: true, head_sha: 'abc123', push_log: '/wt/.devflow-tmp/push-output.log' });
  // head_sha が空・step が push 以外なら head_sha / push_log キー自体を持たない
  const commit = prPhaseFailureFacts({ pr_url: '', pr_number: 0, committed: false, head_sha: '', failed_step: 'commit', failure_reason: 'x' }, { pushLog });
  assert.deepEqual(commit, { failed_step: 'commit', failure_reason: 'x', committed: false });
  // committed 欠落は false（commit 済みと推測しない）、step 欠落は unknown
  assert.deepEqual(prPhaseFailureFacts({ pr_url: '', pr_number: 0 }), { failed_step: 'unknown', failure_reason: '（proxy が failure_reason を返さず）', committed: false });
  assert.equal(PR_PHASE_FAILED_CATEGORY, 'pr_phase_failed');
});

test('[pr-artifacts] prPhaseRecoveryCommands: committed と失敗段に応じて保存済みの .devflow-tmp の本文を使う回収コマンドだけを返す', () => {
  const common = { base: 'main', branch: 'feature/issue-9', repo: 'o/r', commitMessage: 'fix(x): "q" (#9)\n\nbody' };
  const create = `gh api -X POST repos/o/r/pulls -f 'title=fix(x): "q" (#9)' -f head=feature/issue-9 -f base=main -F draft=true -F body=@.devflow-tmp/pr-body.md --jq '{number, html_url}'`;
  assert.deepEqual(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, committed: false, failedStep: 'commit' }),
    ['/plugin/libexec/devflow-stage', 'git commit -F .devflow-tmp/commit-msg.txt', 'git push origin HEAD', create, '/pr-iterate <N>']);
  assert.deepEqual(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, committed: true, failedStep: 'push' }),
    ['git push origin HEAD', create, '/pr-iterate <N>']);
  // pr-create で落ちた run は push 済み
  assert.deepEqual(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, committed: true, failedStep: 'pr-create' }), [create, '/pr-iterate <N>']);
  // 段が不明なら push を飛ばさない（再 push は up-to-date で終わる）
  assert.equal(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, committed: true, failedStep: 'unknown' })[0], 'git push origin HEAD');
  // repo 不明なら gh api の placeholder を使う
  assert.ok(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, repo: null, committed: true, failedStep: 'push' })[1].startsWith('gh api -X POST repos/{owner}/{repo}/pulls '));
  // label のある run は、作成の後に label の POST を足す（<N> は作成の応答の number）
  assert.deepEqual(prPhaseRecoveryCommands({ pluginRoot: '/plugin', ...common, committed: true, failedStep: 'pr-create', label: 'full-ci' }),
    [create, "gh api -X POST repos/o/r/issues/<N>/labels -f 'labels[]=full-ci'", '/pr-iterate <N>']);
});

test('[pr-artifacts] PR 作成の後の label の付与の失敗: URL と番号が有効でも pr-create の失敗にし、回収は実番号への label の付与から始める', () => {
  const pr = { pr_url: 'http://x/pull/7', pr_number: 7, committed: true, failed_step: 'pr-create', failure_reason: 'gh: Not Found (HTTP 404)' };
  const facts = prPhaseFailureFacts(pr);
  assert.deepEqual(facts, { failed_step: 'pr-create', failure_reason: 'gh: Not Found (HTTP 404)', committed: true, pr_url: 'http://x/pull/7', pr_number: 7 });
  assert.ok(prPhaseFailure(pr).includes('step: pr-create、reason: gh: Not Found (HTTP 404)'));
  const commands = prPhaseRecoveryCommands({ pluginRoot: '/plugin', committed: true, failedStep: 'pr-create', base: 'main', branch: 'b', repo: 'o/r', commitMessage: 'x (#1)', label: 'full-ci', prNumber: facts.pr_number });
  assert.deepEqual(commands, ["gh api -X POST repos/o/r/issues/7/labels -f 'labels[]=full-ci'", '/pr-iterate 7']);
  const body = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts, commands });
  assert.ok(body.includes('- PR: http://x/pull/7（作成済み'), body);
  assert.ok(!body.includes('<N>'), body);
});

test('[pr-artifacts] PR 作成と label のコマンドは、title・label のシェル展開構文を評価せず 1 引数として渡す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-quote-'));
  try {
    const gh = join(dir, 'gh');
    writeFileSync(gh, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', { mode: 0o755 });
    const text = `fix: $(touch pwned) \`touch pwned\` "\${HOME}" it's \\'; touch pwned; ' \\`;
    const [create, label] = prPhaseRecoveryCommands({ pluginRoot: '/plugin', committed: true, failedStep: 'pr-create', base: 'main', branch: 'b', repo: 'o/r', commitMessage: `${text}\n\nbody`, label: text });
    const argsOf = (cmd) => execFileSync('bash', ['-c', cmd], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' }).split('\n');
    assert.ok(argsOf(create).includes(`title=${text}`), create);
    assert.ok(argsOf(label.replace('<N>', '7')).includes(`labels[]=${text}`), label);
    assert.ok(!existsSync(join(dir, 'pwned')), 'title か label の中のコマンドが実行された');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- `.devflow-tmp/` を ignore していない対象 repo で scratch を commit しない（issue #1178） ----
// `.gitignore` に `.devflow-tmp/` を持たない fixture に run の scratch と実装の変更を置き、PR phase の手順 1〜2 と
// 回収コマンドの stage → commit を実 git で走らせる。commit に scratch が入らず、実装の変更（untracked の新規ファイル・
// 変更・削除）は従来どおり入ることを確かめる。`.devflow-tmp/` を ignore 済みの repo（prerun が info/exclude に足した後を
// 含む）でも同じコマンド列がどれも exit 0 で通ることを ignored:true で確かめる（sh は exit 非0 で throw する）。
// stage の `devflow-stage` は subagent と同じく plugin の場所の libexec/ の絶対パスで起動する。
function withScratchFixture({ ignored }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-stage-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const sh = (cmd) => execFileSync('sh', ['-c', cmd], { cwd: dir, env, encoding: 'utf8' });
  try {
    sh('git init -q && git config user.name t && git config user.email t@example.com');
    if (ignored) {
      mkdirSync(join(dir, '.git', 'info'), { recursive: true });
      writeFileSync(join(dir, '.git', 'info', 'exclude'), '/.devflow-tmp/\n');
    }
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(dir, 'README.md'), 'before\n');
    writeFileSync(join(dir, 'old.txt'), 'old\n');
    sh('git add -A && git commit -q -m init');
    mkdirSync(join(dir, '.devflow-tmp'));
    for (const f of ['prerun-setup.json', 'pr-body.md', '.isolation-probe-1700000000']) writeFileSync(join(dir, '.devflow-tmp', f), 'scratch\n');
    writeFileSync(join(dir, '.devflow-tmp', 'commit-msg.txt'), 'feat(x): add feature (#1)\n');
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'feature.mjs'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'README.md'), 'after\n');
    unlinkSync(join(dir, 'old.txt'));
    fn({ dir, sh });
    const committed = sh('git show --name-only --format= HEAD').split('\n').filter(Boolean).sort();
    assert.deepEqual(committed, ['README.md', 'old.txt', 'src/feature.mjs'], `commit の中身: ${committed.join(', ')}`);
    assert.ok(!sh('git ls-tree -r --name-only HEAD').split('\n').some((p) => p.startsWith('.devflow-tmp/')), '.devflow-tmp/ 配下が commit された');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const ignored of [false, true]) {
  const repoKind = ignored ? 'ignore 済みの' : 'ignore しない';

  test(`[pr-artifacts][#1178 AC-1/AC-4] .devflow-tmp/ を${repoKind} repo で PR phase の手順 1〜2 は scratch を commit せず、実装の新規ファイルは commit する`, () => {
    withScratchFixture({ ignored }, ({ dir, sh }) => {
      const p = prPhasePrompt({ pluginRoot: join(here, '..'), wt: dir, base: 'main', branch: 'b', repo: 'o/r', issue: 1, commitMessage: 'feat(x): add feature (#1)\n', prBody: 'Closes #1' });
      const cmds = ['1', '2'].flatMap((n) => [...(p.split('\n').find((l) => l.startsWith(`${n}. \``)) ?? '').matchAll(/`((?:git |\S+\/libexec\/devflow-stage)[^`]*)`/g)].map((m) => m[1]));
      assert.ok(cmds[0] === join(here, '..', 'libexec', 'devflow-stage') && cmds.at(-1)?.startsWith('git commit -F'), `手順 1〜2 が stage → commit でない: ${cmds.join(' | ')}`);
      for (const cmd of cmds) sh(cmd);
    });
  });

  test(`[pr-artifacts][#1178 AC-2/AC-4] .devflow-tmp/ を${repoKind} repo で回収コマンドの stage → commit は scratch を commit せず、実装の新規ファイルは commit する`, () => {
    withScratchFixture({ ignored }, ({ sh }) => {
      const all = prPhaseRecoveryCommands({ pluginRoot: join(here, '..'), committed: false, failedStep: 'commit', base: 'main', branch: 'b', repo: 'o/r', commitMessage: 'feat(x): add feature (#1)' });
      const cmds = all.slice(0, all.findIndex((c) => c.startsWith('git commit -F')) + 1);
      assert.ok(cmds[0] === join(here, '..', 'libexec', 'devflow-stage') && cmds.at(-1)?.startsWith('git commit -F'), `回収コマンドの先頭が stage → commit でない: ${all.join(' | ')}`);
      for (const cmd of cmds) sh(cmd);
    });
  });
}

test('[pr-artifacts] prPhaseFailureComment: 失敗段・理由・commit 状態・branch・worktree・push log・回収コマンドを載せ、理由中の fence に負けない', () => {
  const facts = { failed_step: 'push', failure_reason: 'hook said ```boom```', committed: true, head_sha: 'f'.repeat(40), push_log: '/wt/.devflow-tmp/push-output.log' };
  const commands = prPhaseRecoveryCommands({ pluginRoot: '/plugin', committed: true, failedStep: 'push', base: 'main', branch: 'feature/issue-9', repo: 'o/r', commitMessage: 't (#9)' });
  const body = prPhaseFailureComment({ worktree: '/wt', branch: 'feature/issue-9', facts, commands });
  for (const s of ['step: push', '`push`', '`feature/issue-9`', '`/wt`', '/wt/.devflow-tmp/push-output.log', 'f'.repeat(40), ...commands, '再生成しない']) {
    assert.ok(body.includes(s), `comment に '${s}' が無い:\n${body}`);
  }
  assert.ok(body.includes('````\nhook said ```boom```\n````'), `理由が内側の backtick より長い fence で囲まれていない:\n${body}`);
  const uncommitted = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts: { failed_step: 'commit', failure_reason: 'x', committed: false }, commands: ['git add -A'] });
  assert.ok(uncommitted.includes('commit: 未'), uncommitted);
  assert.ok(!uncommitted.includes('push 出力全文'), uncommitted);
});

// pre-push hook の単体実行（issue #1435）: 実行した run だけ push_hook を返り値に持ち、issue コメントに結果と差し戻しの有無を出す
test('[pr-artifacts] prPhaseFailureFacts / prPhaseFailureComment: pre-push hook を単体実行した run は結果・exit code・ログのパス・差し戻しの有無を載せ、実行していない run は今と同じ', () => {
  const pr = { pr_url: '', pr_number: 0, committed: true, failed_step: 'push', failure_reason: '', push_result: { status: 'failed', exit_code: 1, log: '/wt/.devflow-tmp/push-output.log', tail: 'error: failed to push some refs' } };
  const opts = { pushLog: '/wt/.devflow-tmp/push-output.log' };
  const hookLog = '/tmp/pre-push-hook-a1B2c3/hook.log';
  const plain = prPhaseFailureFacts(pr, opts);
  assert.ok(!('push_hook' in plain));
  assert.deepEqual(prPhaseFailureFacts(pr, { ...opts, pushHook: null }), plain);
  const plainBody = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts: plain, commands: ['git push origin HEAD'] });
  assert.ok(!plainBody.includes('pre-push hook') && !plainBody.includes('差し戻し'), plainBody);
  assert.ok(plainBody.includes('run は push / PR 作成を再試行せずに終了した。'));

  for (const [pushHook, lines, absent] of [
    [{ result: 'failed', exit_code: 1, log: hookLog, reimpl: true },
      ['- pre-push hook の単体実行（push なし）: 失敗（hook が exit 非 0）、exit code: 1', `- pre-push hook の出力全文: \`${hookLog}\``, '- dev-implementer への差し戻し: 行った（1 回）', 'dev-implementer に 1 回差し戻したが、PR を作れずに終了した'],
      ['run は push / PR 作成を再試行せずに終了した。']],
    [{ result: 'passed', exit_code: 0, log: hookLog, reimpl: false },
      ['- pre-push hook の単体実行（push なし）: 成功（hook は exit 0', '、exit code: 0', '- dev-implementer への差し戻し: 行っていない', 'run は push / PR 作成を再試行せずに終了した。'], []],
    [{ result: 'none', exit_code: null, log: '', reimpl: false },
      ['- pre-push hook の単体実行（push なし）: pre-push hook が無い\n- dev-implementer への差し戻し: 行っていない'], ['exit code:', 'pre-push hook の出力全文']],
    [{ result: 'error', exit_code: null, log: '', reimpl: false }, ['- pre-push hook の単体実行（push なし）: 結果を取得できなかった\n'], ['exit code:']],
    [{ result: 'wait_capped', exit_code: null, log: hookLog, reimpl: false }, ['- pre-push hook の単体実行（push なし）: 待機上限に達して hook を止めた\n', `\`${hookLog}\``], ['exit code:']],
  ]) {
    const facts = prPhaseFailureFacts(pr, { ...opts, pushHook });
    assert.deepEqual(facts, { ...plain, push_hook: pushHook });
    const body = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts, commands: ['git push origin HEAD'] });
    for (const s of lines) assert.ok(body.includes(s), `comment に '${s}' が無い:\n${body}`);
    for (const s of absent) assert.ok(!body.includes(s), `comment に '${s}' がある:\n${body}`);
    // hook の行は push log の行と理由の間に置く
    assert.ok(body.indexOf('- push 出力全文') < body.indexOf('- pre-push hook の単体実行') && body.indexOf('- pre-push hook の単体実行') < body.indexOf('### 理由'), body);
  }
});

test('[pr-artifacts] prPhaseFailureComment: 見出しの直後に commit → push → pr-create の進み具合を 1 行で出す（issue #1359）', () => {
  const progressOf = (failed_step, committed) => {
    const body = prPhaseFailureComment({ worktree: '/wt', branch: 'b', facts: { failed_step, failure_reason: 'x', committed }, commands: ['git push origin HEAD'] });
    const lines = body.split('\n');
    assert.equal(lines[0], `## dev-flow: PR phase で停止（step: ${failed_step}）`);
    assert.equal(lines[1], '');
    return lines[2];
  };
  assert.equal(progressOf('commit', false), '**進み具合**: commit ❌ → push ⬜ → pr-create ⬜');
  assert.equal(progressOf('push', true), '**進み具合**: commit ✅ → push ❌ → pr-create ⬜');
  assert.equal(progressOf('pr-create', true), '**進み具合**: commit ✅ → push ✅ → pr-create ❌');
  // 段が分からない run は commit だけを committed から決め、残りは推測しない
  assert.equal(progressOf('unknown', true), '**進み具合**: commit ✅ → push ❔ 段不明 → pr-create ❔ 段不明');
  assert.equal(progressOf('unknown', false), '**進み具合**: commit ⬜ → push ❔ 段不明 → pr-create ❔ 段不明');
});

// ---- (g) prBodyEditPrompt ----

test('[pr-artifacts] prBodyEditPrompt: gh api の PATCH（-F body=@<file>）を指示し、本文を delimiter で verbatim 転写させる', () => {
  const p = prBodyEditPrompt({ wt: '/w', pr: 5, repo: 'o/r', prBody: 'my body\nClose #5', fileName: 'pr-body-final.md' });
  assert.ok(p.includes('1. `gh api -X PATCH repos/o/r/pulls/5 -F body=@/w/.devflow-tmp/pr-body-final.md --silent`'), p);
  assert.ok(p.includes('<<<PR_BODY_BEGIN>>>\nmy body\nClose #5<<<PR_BODY_END>>>'), p);
  assert.ok(p.includes('edited'), p);
});

// ---- (h) 決定論・throw しない ----

test('[pr-artifacts] prBodyEditPrompt: 同一入力 → 同一出力（決定論）', () => {
  const e = { wt: '/w', pr: 5, repo: 'o/r', prBody: 'x', fileName: 'f.md' };
  assert.equal(prBodyEditPrompt(e), prBodyEditPrompt(structuredClone(e)));
});

test('[pr-artifacts] verifyPrBody / hasClosesLine: null / undefined 入力で throw しない', () => {
  assert.doesNotThrow(() => hasClosesLine(null, 1));
  assert.doesNotThrow(() => hasClosesLine(undefined, 1));
  assert.doesNotThrow(() => verifyPrBody(null, 1));
  assert.doesNotThrow(() => verifyPrBody(undefined, 1));
});

// ---- dev-flow.js 配線（VM routing）----
// PR phase の spawn が dev-runner-haiku で、prompt に workflow 側で確定した commit message / PR body
// 本文（同じ state から buildCommitMessage / buildPrBody で再構築したもの）が verbatim で含まれることを
// dev-flow.js を VM 実行して観測する（issue #642）。
// NOTE (issue #661 / F1): この routing test は dev-flow.js の inline 区間を F3 が
// tools/sync-inlines.mjs --write で再生成するまで red のままでよい（本 task では inline 再生成しない）。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, runWorkflowCapture, assertNoCrash, analyzeArgs, prerunAnalyze } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const devFlowSrc = readFileSync(join(here, '..', '.claude', 'workflows', 'dev-flow.js'), 'utf8');

test('[pr-artifacts] dev-flow.js: pr#<issue> は dev-runner-haiku へ routing され、prompt に commit message / PR body 本文が verbatim で含まれる', async () => {
  // REQ は args.setup.analyze（prerun の analyze 段）から buildReqFromContract が組む。pr-artifacts が読む
  // キー（issue_type / acceptance_criteria / issue_title）を同じ値で持つ REQ 相当を期待値の組み立てに使う。
  const analyzeOverrides = { acceptance_criteria: ['AC one', 'AC two'], issue_type: 'refactor' };
  const a = prerunAnalyze(analyzeOverrides);
  const analyze = { summary: `Issue #1: ${a.issue_title}`, acceptance_criteria: a.acceptance_criteria, issue_type: a.issue_type, scope: a.scope, issue_number: 1, issue_title: a.issue_title };
  // 合成 plan（issue #673）: summary = issue title、単一 task issue-1。file_changes は dev-implementer の
  // 返却 files（既定 responder: src/x.ts）を adoptReportedFiles が取り込んだ後の形で pr-artifacts に渡る。
  const planStub = {
    summary: 'stub-issue-title',
    serial: [{ id: 'issue-1', desc: 'stub-issue-title', file_changes: ['src/x.ts'], test_plan: '', depends_on: [], agent: 'dev-implementer' }],
  };
  const { ctx, calls } = makeDevFlowSandbox({ extra: { args: analyzeArgs(1, analyzeOverrides) } });
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, 'pr-artifacts routing');
  assert.equal(error, null, `dev-flow run が throw した: ${error?.message}`);

  const pr = calls.find((c) => c.label === 'pr#1');
  assert.ok(pr, "label 'pr#1' の agent() 呼び出しが観測されない");
  assert.equal(pr.agentType, 'dev-flow:dev-runner-haiku');

  const commitMessage = buildCommitMessage({ issue: 1, req: analyze, plan: planStub });
  assert.ok(pr.prompt.includes(`<<<COMMIT_MSG_BEGIN>>>\n${commitMessage}<<<COMMIT_MSG_END>>>`), `commit message 本文が verbatim で含まれない:\n${pr.prompt}`);
  assert.ok(pr.prompt.includes('<<<PR_BODY_BEGIN>>>\n**stub-issue-title**\n'), 'PR body 本文（結論1行）が verbatim で含まれない');
  assert.ok(pr.prompt.includes('- [ ] AC one\n- [ ] AC two') || pr.prompt.includes('- [x] AC one\n- [x] AC two'), 'PR body の受入条件 checkbox が含まれない');
  assert.ok(pr.prompt.includes('Closes #1\n<<<PR_BODY_END>>>'), 'PR body が Closes #1 で終わらない');
  assert.ok(pr.prompt.includes('`git commit -F /tmp/wt/.devflow-tmp/commit-msg.txt`'), 'commit -F 指示が無い');
  assert.ok(pr.prompt.includes('gh api -X POST ') && pr.prompt.includes('-f head=feature/issue-1 -f base=main -F draft=true'), 'PR 作成の draft/base/head 指示が無い');
});

test('[pr-artifacts] dev-flow.js: IMPL schema の pr_sections は heading / markdown 必須で maxLength が PR_SECTION_HEADING_MAX / PR_SECTIONS_MAX_CHARS と同値', () => {
  const m = devFlowSrc.match(/\n {4}pr_sections: \{\n[\s\S]*?\n {4}\},\n/);
  assert.ok(m, 'IMPL schema に pr_sections が無い');
  assert.match(m[0], /required: \['heading', 'markdown'\]/);
  assert.ok(m[0].includes(`heading: { type: 'string', maxLength: ${PR_SECTION_HEADING_MAX} }`), m[0]);
  assert.ok(m[0].includes(`markdown: { type: 'string', maxLength: ${PR_SECTIONS_MAX_CHARS} }`), m[0]);
});

// ---- issue #830 / #928: 1 行要約欄の長さは IMPL schema の maxLength（と maxItems）で書き手に収めさせ、builder は切らない ----

// IMPL schema（dev-flow.js）の 1 行要約欄の上限を読む。
const implSchemaSrc = (() => {
  const start = devFlowSrc.indexOf('\nconst IMPL = {');
  assert.ok(start >= 0, 'dev-flow.js に IMPL schema が無い');
  return devFlowSrc.slice(start, devFlowSrc.indexOf('\n}\n', start));
})();
function implLimit(re, what) {
  const m = implSchemaSrc.match(re);
  assert.ok(m, `IMPL schema の ${what} に上限が無い`);
  return Number(m[1]);
}
const IMPL_MAX = {
  title: implLimit(/\btitle: \{ type: 'string', maxLength: (\d+) \}/, 'design_decisions[].title'),
  rationale: implLimit(/\brationale: \{ type: 'string', maxLength: (\d+) \}/, 'design_decisions[].rationale'),
  note: implLimit(/\btext: \{ type: 'string', maxLength: (\d+) \}/, 'pr_notes[].text'),
  outOfScope: implLimit(/\bout_of_scope: \{ type: 'array', items: \{ type: 'string', maxLength: (\d+) \} \}/, 'out_of_scope[]'),
};

// 件数と、項目の中の各文字列の上限を持つ欄（dev-flow.js の inline 区間は implement-loop.mjs の IMPL の生成コピー）。
const IMPL_ITEMS = IMPL.properties;

// IMPL schema が使う JSON Schema の語彙（type / required / properties / items / enum / pattern / minLength / maxLength / maxItems）だけを
// 解釈する検証器。StructuredOutput の schema 検証と同じく、違反した返却をエラーとして列挙する（空配列なら受理）。
function schemaErrors(schema, v, path = '$') {
  const typeOf = (x) => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x);
  const types = [].concat(schema.type ?? []);
  if (types.length && !types.includes(typeOf(v))) return [`${path}: type ${typeOf(v)}`];
  const errs = [];
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: enum`);
  if (typeof v === 'string') {
    if (schema.maxLength != null && Array.from(v).length > schema.maxLength) errs.push(`${path}: maxLength ${schema.maxLength}`);
    if (schema.minLength != null && Array.from(v).length < schema.minLength) errs.push(`${path}: minLength ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errs.push(`${path}: pattern`);
  }
  if (Array.isArray(v)) {
    if (schema.maxItems != null && v.length > schema.maxItems) errs.push(`${path}: maxItems ${schema.maxItems}`);
    if (schema.items) v.forEach((x, i) => errs.push(...schemaErrors(schema.items, x, `${path}[${i}]`)));
  } else if (v !== null && typeof v === 'object') {
    for (const k of schema.required ?? []) if (!(k in v)) errs.push(`${path}: required ${k}`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in v) errs.push(...schemaErrors(sub, v[k], `${path}.${k}`));
  }
  return errs;
}

test('[pr-artifacts] dev-flow.js: IMPL schema は behavior_changes / decisions_needed / post_merge_tasks の必須・enum・字数・件数に反する返却を拒否し、review_points を持たない', async () => {
  const { ctx, calls } = makeDevFlowSandbox();
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, 'impl schema');
  const schema = calls.find((c) => c.label === 'impl:serial:issue-1')?.schema;
  assert.ok(schema, `impl:serial:issue-1 の schema が取れない: ${calls.map((c) => c.label).join(', ')}`);
  assert.ok(!('review_points' in schema.properties), 'review_points が残っている');
  const row = { situation: 'あ'.repeat(60), before: 'い'.repeat(60), after: 'う'.repeat(60) };
  const text = 'え'.repeat(80);
  const need = { viewpoint: 'impact', question: text, effect: text, merge_if: text, reject_if: text, reject_reply: text };
  const task = 'お'.repeat(120);
  const ok = { status: 'DONE', task_id: 'issue-1', behavior_changes: Array(4).fill(row), decisions_needed: Array(3).fill(need), post_merge_tasks: Array(3).fill(task) };
  assert.deepEqual(schemaErrors(schema, ok), [], '上限いっぱいの返却は受理される');
  for (const viewpoint of Object.keys(PR_DECISION_VIEWPOINTS)) assert.deepEqual(schemaErrors(schema, { ...ok, decisions_needed: [{ ...need, viewpoint }] }), []);
  const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  const cases = [
    [{ ...ok, behavior_changes: ['文字列の項目'] }, '$.behavior_changes[0]: type string'],
    [{ ...ok, behavior_changes: Array(5).fill(row) }, '$.behavior_changes: maxItems 4'],
    [{ ...ok, decisions_needed: Array(4).fill(need) }, '$.decisions_needed: maxItems 3'],
    [{ ...ok, decisions_needed: [{ ...need, viewpoint: 'other' }] }, '$.decisions_needed[0].viewpoint: enum'],
    [{ ...ok, post_merge_tasks: Array(4).fill(task) }, '$.post_merge_tasks: maxItems 3'],
    [{ ...ok, post_merge_tasks: [`${task}x`] }, '$.post_merge_tasks[0]: maxLength 120'],
    ...Object.keys(row).flatMap((k) => [
      [{ ...ok, behavior_changes: [without(row, k)] }, `$.behavior_changes[0]: required ${k}`],
      [{ ...ok, behavior_changes: [{ ...row, [k]: '' }] }, `$.behavior_changes[0].${k}: minLength 1`],
      [{ ...ok, behavior_changes: [{ ...row, [k]: `${row[k]}x` }] }, `$.behavior_changes[0].${k}: maxLength 60`],
    ]),
    ...Object.keys(need).map((k) => [{ ...ok, decisions_needed: [without(need, k)] }, `$.decisions_needed[0]: required ${k}`]),
    ...Object.keys(need).filter((k) => k !== 'viewpoint').flatMap((k) => [
      [{ ...ok, decisions_needed: [{ ...need, [k]: '' }] }, `$.decisions_needed[0].${k}: minLength 1`],
      [{ ...ok, decisions_needed: [{ ...need, [k]: `${text}x` }] }, `$.decisions_needed[0].${k}: maxLength 80`],
    ]),
  ];
  for (const [v, err] of cases) assert.deepEqual(schemaErrors(schema, v), [err]);
});

test('[pr-artifacts] dev-flow.js: IMPL schema の diagram は null か {kind, before, after, anchors?}（kind は enum、before / after は {nodes, edges} の object で中の不備は schema 違反にしない、anchors は任意で件数・長さの上限なし）', async () => {
  const { ctx, calls } = makeDevFlowSandbox();
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, 'impl schema diagram');
  const schema = calls.find((c) => c.label === 'impl:serial:issue-1')?.schema;
  assert.ok(schema?.properties?.diagram, 'IMPL schema に diagram が無い');
  const ok = { status: 'DONE', task_id: 'issue-1' };
  const side = { nodes: [{ id: 'A', label: '入口', shape: 'decision', attributes: [{ name: 'id', type: 'uuid' }] }, { id: 'B', label: '結果' }], edges: [{ from: 'A', to: 'B', label: '進む', cardinality: 'one_to_many' }] };
  const d = { kind: 'flowchart', before: side, after: side };
  assert.deepEqual(schemaErrors(schema, { ...ok, diagram: null }), []);
  for (const kind of PR_DIAGRAM_KINDS) assert.deepEqual(schemaErrors(schema, { ...ok, diagram: { ...d, kind } }), []);
  assert.deepEqual(PR_DIAGRAM_KINDS, ['flowchart', 'er']);
  // before / after は nodes（{id, label, shape?, attributes?}）と edges（{from, to, label?, cardinality?}）の object
  for (const k of ['before', 'after']) {
    const s = schema.properties.diagram.properties[k];
    assert.equal(s.type, 'object');
    assert.deepEqual(Object.keys(s.properties), ['nodes', 'edges']);
    assert.deepEqual(Object.keys(s.properties.nodes.items.properties), ['id', 'label', 'shape', 'attributes']);
    assert.deepEqual(Object.keys(s.properties.edges.items.properties), ['from', 'to', 'label', 'cardinality']);
  }
  // 図の中身の不備（ノード 0 件・無い ID を指す辺・空白だけの ID / ラベル・上限超過・enum 外）で schema 違反にすると実装 agent の
  // 報告全体が落ちるので、schema では縛らず adoptImplPrNotes が図だけを落とす
  const nodesOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `N${i}`, label: 'x' }));
  for (const loose of [
    { nodes: [], edges: [] },
    {},
    { nodes: [{ id: 'A', label: '入口' }], edges: [{ from: 'X', to: 'A' }] },
    { nodes: [{ id: ' ', label: '\n' }], edges: [] },
    { nodes: nodesOf(PR_DIAGRAM_NODES_MAX + 1), edges: Array.from({ length: PR_DIAGRAM_EDGES_MAX + 1 }, () => ({ from: 'N0', to: 'N1' })) },
    { nodes: [{ id: 'A', label: 'あ'.repeat(PR_DIAGRAM_LABEL_MAX + 1), shape: 'circle' }], edges: [{ from: 'A', to: 'A', cardinality: 'one_to_two' }] },
  ]) assert.deepEqual(schemaErrors(schema, { ...ok, diagram: { ...d, before: loose } }), [], JSON.stringify(loose).slice(0, 120));
  // anchors は [{node, ref}] の任意のプロパティ。不備（無い・上限超え）も同じ理由で schema では縛らない
  assert.equal(JSON.stringify(schema.properties.diagram.properties.anchors), JSON.stringify({
    type: 'array',
    items: { type: 'object', properties: { node: { type: 'string' }, ref: { type: 'string' } } },
  }));
  assert.ok(!schema.properties.diagram.required.includes('anchors'), 'anchors を必須にしている');
  const anchorsOf = (n) => Array.from({ length: n }, (_, i) => ({ node: `N${i}`, ref: `src/n.mjs:f${i}` }));
  assert.deepEqual(schemaErrors(schema, { ...ok, diagram: { ...d, anchors: anchorsOf(2) } }), [], 'anchors 付き');
  assert.deepEqual(schemaErrors(schema, { ...ok, diagram: d }), [], 'anchors 無し');
  assert.deepEqual(schemaErrors(schema, { ...ok, diagram: { ...d, anchors: anchorsOf(PR_DIAGRAM_ANCHORS_MAX + 1) } }), [], 'anchors 41 件');
  assert.deepEqual(schemaErrors(schema, { ...ok, diagram: { ...d, anchors: [{ node: 'n'.repeat(PR_DIAGRAM_ANCHOR_NODE_MAX + 1), ref: 'r'.repeat(PR_DIAGRAM_ANCHOR_REF_MAX + 1) }] } }), [], '長い node / ref');
  const cases = [
    [{ ...d, kind: 'gantt' }, '$.diagram.kind: enum'],
    [{ ...d, kind: 'sequence' }, '$.diagram.kind: enum'],
    // Mermaid の文は object ではないので schema で差し戻す
    [{ ...d, before: 'flowchart LR\n  A --> B' }, '$.diagram.before: type string'],
    [{ ...d, after: 'flowchart LR\n  A --> B' }, '$.diagram.after: type string'],
    [{ kind: 'er', before: side }, '$.diagram: required after'],
    ['flowchart LR', '$.diagram: type string'],
  ];
  for (const [diagram, err] of cases) assert.deepEqual(schemaErrors(schema, { ...ok, diagram }), [err]);
  const block = (src) => src.match(/\n {4}diagram: \{\n[\s\S]*?\n {4}\},\n/)?.[0];
  assert.ok(block(devFlowSrc), 'dev-flow.js の IMPL schema に diagram が無い');
});

test('[pr-artifacts] agents/dev-implementer.md: diagram を返す条件（2 ファイル以上にまたがる構成の変化）と、それ以外は null を返す規則がある', () => {
  const md = readFileSync(join(here, '..', 'agents', 'dev-implementer.md'), 'utf8').replace(/\n +/g, '');
  const rule = md.split('\n').find((l) => l.startsWith('- **構成の変化は `diagram` で図にして返す。**'));
  assert.ok(rule, 'diagram の規則が無い');
  assert.ok(rule.includes('変更が 2 つ以上のファイルにまたがり、ファイル間の呼び出し・データの流れ・構成要素が増減または付け替わるときは、`diagram` に `{kind, before, after, anchors}` を返す'), rule);
  assert.match(rule, /それ以外（[^）]*）は `null` を返す/);
  for (const kind of PR_DIAGRAM_KINDS) assert.ok(rule.includes(`\`${kind}\``), `kind ${kind} の説明が無い`);
  // before / after は図の文ではなく構造化データで返させ、案内する上限は取り込みの上限と同じ
  assert.ok(rule.includes('`before` は変更前、`after` は変更後を、図の文ではなくノードと辺の構造化データ `{nodes: [{id, label}], edges: [{from, to, label}]}` で返す'), rule);
  assert.ok(rule.includes('`edges` の `from` / `to` は同じ側の `nodes` の `id` を指し、before と after で同じノードには同じ `id` とラベルを使う'), rule);
  assert.ok(rule.includes(`\`shape\`（${PR_DIAGRAM_NODE_SHAPES.map((x) => `\`${x}\``).join(' か ')}。省略は \`box\`）`), rule);
  assert.ok(rule.includes(`\`cardinality\` は ${PR_DIAGRAM_CARDINALITIES.map((x) => `\`${x}\``).join(' / ')}`), rule);
  assert.ok(rule.includes(`上限は before・after のそれぞれでノード ${PR_DIAGRAM_NODES_MAX} 件・辺 ${PR_DIAGRAM_EDGES_MAX} 件、ラベル 1 件 ${PR_DIAGRAM_LABEL_MAX} 字（改行も 1 字。\`id\` は ${PR_DIAGRAM_ANCHOR_NODE_MAX} 字、\`attributes\` は 1 エンティティ ${PR_DIAGRAM_ATTRIBUTES_MAX} 件）`), '案内する上限が取り込みの上限と違う');
  assert.ok(!/mermaid/i.test(md), 'Mermaid の文を書かせる指示が残っている');
  assert.ok(md.includes('"diagram": {"kind": "flowchart | er", "before": {"nodes": [{"id": '), '返す JSON の例の diagram が構造化データの形でない');
});

test('[pr-artifacts] agents/dev-implementer.md: 図は振る舞い・条件・状態の言葉で描かせ、ファイル・関数は anchors に書かせる', () => {
  const md = readFileSync(join(here, '..', 'agents', 'dev-implementer.md'), 'utf8').replace(/\n +/g, '');
  const rule = md.split('\n').find((l) => l.startsWith('- **構成の変化は `diagram` で図にして返す。**'));
  assert.ok(rule, 'diagram の規則が無い');
  // ノードの表記
  assert.ok(rule.includes('ノードのラベルは振る舞い・条件・状態の言葉で書き、ファイル名・関数名をラベルにしない'), rule);
  // anchors
  assert.ok(rule.includes('ファイル・関数は `anchors` に書き、図のすべてのノード（er はエンティティ）に anchor を付ける（before にだけあるノードは base 側の場所を指す）'), rule);
  assert.ok(rule.includes('`node` は `nodes` の `id`、`ref` は `<repo 相対パス>:<関数・定数・テーブル等の名前>`'), rule);
  assert.ok(rule.includes(`\`node\` ${PR_DIAGRAM_ANCHOR_NODE_MAX} 字・\`ref\` ${PR_DIAGRAM_ANCHOR_REF_MAX} 字・${PR_DIAGRAM_ANCHORS_MAX} 件まで`), '案内する上限が取り込みの上限と違う');
  // 描く要素
  for (const element of [
    '入口（誰のどの操作）→結果',
    '経路が分かれる条件と、旧経路が残るか',
    '消える・止まる経路',
    '失敗時の扱い（エラー・黙って skip・人間に返す）',
    '書き込む状態・外部への作用',
  ]) assert.ok(rule.includes(element), `描く要素「${element}」が無い`);
  // kind の選び方
  assert.ok(rule.includes('処理の流れ・条件で分かれる経路が変わる変更は `flowchart`（利用者の操作の流れが変わる変更も `flowchart` で描く）、データの構造の変更は `er`'), rule);
  // 返す JSON の例
  const example = md.split('\n').find((l) => l.startsWith('"diagram": {') || l.includes('"diagram": {"kind"'));
  assert.match(example ?? '', /"diagram": \{"kind": [^\n]*"anchors": \[\{"node": "[^"]+", "ref": "[^"]+"\}\]\}/);
});

test('[pr-artifacts] PR body: schema の上限いっぱいの 1 行要約欄は builder が 1 行も切らずに載せる', () => {
  // code point で数えることも確かめるため、多バイト文字と ASCII を混ぜる
  const fill = (n, c) => Array.from({ length: n }, (_, i) => (i % 2 ? c : 'あ')).join('');
  const fillRecord = (field, c) => Object.fromEntries(Object.entries(IMPL_ITEMS[field].items.properties).map(([k, v]) => [k, v.maxLength ? fill(v.maxLength, `${c}${k}`) : null]));
  const adopted = adoptImplPrNotes({ summary: 's', serial: [] }, [{
    status: 'DONE', task_id: 'issue-830',
    design_decisions: Array.from({ length: PR_BODY_DECISIONS_MAX }, () => ({ title: fill(IMPL_MAX.title, 't'), rationale: fill(IMPL_MAX.rationale, 'r') })),
    pr_notes: Array.from({ length: PR_BODY_NOTES_MAX }, (_, i) => ({ section: PR_NOTE_SECTIONS[i % PR_NOTE_SECTIONS.length], text: fill(IMPL_MAX.note, String(i)) })),
    out_of_scope: Array.from({ length: PR_BODY_OUT_OF_SCOPE_MAX }, (_, i) => fill(IMPL_MAX.outOfScope, String(i))),
    behavior_changes: Array.from({ length: IMPL_ITEMS.behavior_changes.maxItems }, (_, i) => fillRecord('behavior_changes', `b${i}`)),
    decisions_needed: Array.from({ length: IMPL_ITEMS.decisions_needed.maxItems }, (_, i) => ({ ...fillRecord('decisions_needed', `p${i}`), viewpoint: 'impact' })),
    post_merge_tasks: Array.from({ length: IMPL_ITEMS.post_merge_tasks.maxItems }, (_, i) => fill(IMPL_ITEMS.post_merge_tasks.items.maxLength, `m${i}`)),
  }]);
  const body = buildPrBody({ issue: 830, req: req(), plan: adopted, ledger: ledger(), testsurfHits: [], dangerHits: [] });
  for (const d of adopted.architecture_decisions) assert.ok(body.includes(`- ${d.decision} — ${d.rationale}\n`), d.decision);
  for (const n of adopted.pr_notes) assert.ok(body.includes(`: ${n.text}\n`), n.text);
  for (const t of [...adopted.out_of_scope, ...adopted.post_merge_tasks]) assert.ok(body.includes(`- ${t}\n`), t);
  assert.deepEqual([adopted.behavior_changes.length, adopted.decisions_needed.length], [IMPL_ITEMS.behavior_changes.maxItems, IMPL_ITEMS.decisions_needed.maxItems]);
  for (const c of adopted.behavior_changes) assert.ok(body.includes(`| ${c.situation} | ${c.before} | **${c.after}** |\n`), c.situation);
  for (const d of adopted.decisions_needed) for (const t of [`. ${d.question}\n`, `: ${d.effect}\n`, `: ${d.merge_if} → `, `。${d.reject_if} → 「${d.reject_reply}」`]) assert.ok(body.includes(t), t);
});

test('[pr-artifacts] agents/dev-implementer.md: 1 行要約欄の字数・件数の説明は IMPL schema の上限と一致', () => {
  const md = readFileSync(join(here, '..', 'agents', 'dev-implementer.md'), 'utf8');
  assert.ok(md.includes(`\`pr_notes[].text\` は ${IMPL_MAX.note} 字`), 'pr_notes の字数');
  assert.ok(md.includes(`\`title\` ${IMPL_MAX.title} 字・\`rationale\` ${IMPL_MAX.rationale} 字`), 'design_decisions の字数');
  assert.ok(md.includes(`\`out_of_scope\` は 1 項目 ${IMPL_MAX.outOfScope} 字まで`), 'out_of_scope の字数');
  const { behavior_changes: changes, decisions_needed: decisions, post_merge_tasks: tasks } = IMPL_ITEMS;
  const changeMax = changes.items.properties.after.maxLength;
  const decisionMax = decisions.items.properties.question.maxLength;
  assert.ok(md.includes(`${changes.maxItems} 件まで・各 ${changeMax} 字まで`), 'behavior_changes の字数・件数');
  assert.ok(md.replace(/\n +/g, '').includes(`${decisions.maxItems} 件まで・\`viewpoint\` 以外は各 ${decisionMax} 字まで`), 'decisions_needed の字数・件数');
  assert.ok(md.includes(`${tasks.maxItems} 件まで・1 件 ${tasks.items.maxLength} 字まで`), 'post_merge_tasks の字数・件数');
  const example = md.slice(md.indexOf('```json'), md.indexOf('```', md.indexOf('```json') + 7));
  assert.ok(example.includes(`決定（${IMPL_MAX.title} 字以内）`) && example.includes(`その理由（${IMPL_MAX.rationale} 字以内）`), example);
  assert.ok(example.includes(`${IMPL_MAX.note} 字以内）`), example);
  assert.ok(example.includes(`1 項目 1 文・${IMPL_MAX.outOfScope} 字以内）`), example);
  assert.ok(example.includes(`${changeMax} 字以内。最大 ${changes.maxItems} 件）`), example);
  assert.ok(example.includes(`${decisionMax} 字以内。最大 ${decisions.maxItems} 件）`), example);
  assert.ok(example.includes(`${tasks.items.maxLength} 字以内・最大 ${tasks.maxItems} 件）`), example);
});

test('[pr-artifacts] agents/dev-implementer.md: 言語の規則が返り値の自然文フィールドすべてを日本語と定め、識別子等は原文のまま', () => {
  const md = readFileSync(join(here, '..', 'agents', 'dev-implementer.md'), 'utf8');
  const start = md.indexOf('## 返却 JSON の言語');
  assert.ok(start >= 0, '言語の節が無い');
  const end = md.indexOf('\n## ', start + 1);
  const section = md.slice(start, end < 0 ? undefined : end);
  assert.ok(section.includes('すべて日本語'), section);
  for (const f of ['summary', 'concerns', 'blocking_reason.detail', 'missing_context', 'behavior_changes', 'decisions_needed', 'post_merge_tasks',
    'design_decisions', 'title', 'rationale', 'pr_notes[].text', 'out_of_scope', 'pr_sections', 'heading', 'markdown']) {
    assert.ok(section.includes(`\`${f}\``), `${f} が言語の規則に無い`);
  }
  assert.ok(section.includes('識別子・パス・コマンド・エラー引用は訳さず原文のまま'), section);
  const fb = prBodyLanguageFeedback(plan({ behavior_changes: [change('English only')] }));
  assert.ok(section.includes(`\`${Object.keys(fb[0])[0]}\``), '差し戻しの key が規則に書かれていない');
});
