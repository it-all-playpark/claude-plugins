// _lib/priterate-fix-prompt-contract.test.mjs
// pr-iterate の fix agent prompt（review 指摘の fix_loop と CI 失敗の ci_gate の両経路）が subagent dispatch の
// 必須 5 要素（Objective / Output format / Tools / Boundary / Token cap）を持ち、Boundary が worktree の外・他 repo への
// 書き込み、ブランチ作成、gh api での変更を禁止していることを pin する（issue #793）。Output format は全経路で
// deferred_security_ids を返させる（issue #1121・#1289）。
//   (a) fix_loop の fix#1 prompt（VM で実 prompt を観測）
//   (b) ci_gate の fix#1 prompt（同上）
//   (c) 静的: callFixAgent に渡す prompt は fixPrompt() で組んだものだけ（5 要素を持たない prompt を足させない）
//   (d)(e) fix#1 / commit-ensure#1 の push は pr-push の start / wait だけで行い、timeout: 600000 指定・run_in_background 禁止・再発行禁止
//   (f) AC がある run の security review の指摘を含む fix#1 にだけ、AC の番号付き一覧と AC とぶつかる指摘を人に返させる指示が入る（issue #1163）
//   (g) visual_snapshots の宣言がある run の fix#1 にだけ、撮影シナリオの指示と宣言の paths が入る（issue #1413）

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  makePrIterateSandbox, runWorkflowCapture, assertNoCrash, securityReviewHeadOf, porcelainBaselineResponse, porcelainVerdictResponse,
} from './test-helpers/vm-sandbox.mjs';
import { PR_PUSH_MAX_WAIT_SEC, PR_PUSH_WAIT_SEC, prPushLogPath } from './pr-artifacts.mjs';
import { visualSnapshotsScenarioNote } from './visual-snapshots.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const prIterateSrc = readFileSync(join(here, '..', '.claude/workflows/pr-iterate.js'), 'utf8');

const SECTIONS = ['## Objective', '## Output format', '## Tools', '## Boundary', '## Token cap'];

async function fixPromptOf(overrides, args = { pr: 5 }) {
  const { ctx, calls } = makePrIterateSandbox({ overrides, args });
  const { error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'fix-prompt-contract');
  assert.equal(error, null, `run が throw した: ${error?.message}`);
  const fix = calls.find((c) => c.label === 'fix#1');
  assert.ok(fix, `fix#1 が dispatch されていない: ${calls.map((c) => c.label).join(', ')}`);
  return fix.prompt;
}

function sectionOf(prompt, heading) {
  const start = prompt.indexOf(heading);
  const next = prompt.indexOf('\n## ', start + heading.length);
  return prompt.slice(start, next === -1 ? undefined : next);
}

function assertFiveElements(prompt, label) {
  for (const h of SECTIONS) assert.ok(prompt.includes(`${h}\n`), `${label}: ${h} が無い。prompt: ${prompt}`);
  const order = SECTIONS.map((h) => prompt.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order, `${label}: 5 要素の順序が崩れている`);
  const output = sectionOf(prompt, '## Output format');
  assert.match(output, /"applied": boolean/);
  // security の指摘が無い fix（CI だけの fix を含む）にも deferred_security_ids を返させ、空の配列にさせる（issue #1121）。
  // 人に返した指摘は topic の転写ではなく workflow が振った番号で返させる（issue #1289）
  assert.ok(output.includes('"deferred_security_ids": string[]'), `${label}: Output format に deferred_security_ids が無い: ${output}`);
  assert.ok(!output.includes('deferred_security_topics'), `${label}: Output format に deferred_security_topics が残っている: ${output}`);
  assert.ok(output.includes('security review の指摘が無い fix・全部直した fix では空の配列 [] にする（省略しない）'), `${label}: 空の配列にさせる指示が無い: ${output}`);
  assert.match(sectionOf(prompt, '## Tools'), /使用可:/);
  // 編集は Edit / Write に限る（Bash の script での書き換えは Edit / Write の hook を通らず、権限判定に拒否されると fix_failed で終わる）
  assert.ok(sectionOf(prompt, '## Tools').includes('ファイルの編集は Edit / Write で行い、Bash でその場の script（python・sed・リダイレクトなど）を書いてファイルを書き換えない'), `${label}: Tools に編集の道具の指定が無い: ${sectionOf(prompt, '## Tools')}`);
  assert.match(sectionOf(prompt, '## Token cap'), /summary は \d+ 字以内/);
  const boundary = sectionOf(prompt, '## Boundary');
  assert.ok(boundary.includes('worktree（/tmp/wt）の中だけ'), `${label}: Boundary に worktree の絶対パスが無い: ${boundary}`);
  assert.match(boundary, /他 repo/);
  assert.match(boundary, /ブランチを作らない/);
  assert.match(boundary, /git worktree add/);
  assert.match(boundary, /`gh api` で GitHub 上の状態を変更しない/);
  assert.match(boundary, /worktree の外の変更が要る指摘は直さず/);
}

test('[fix-prompt-contract] (a) fix_loop の fix#1 prompt は必須 5 要素を持ち、Boundary で worktree 外・他 repo・ブランチ作成・gh api を禁止する', async () => {
  const prompt = await fixPromptOf({
    'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'null を握りつぶしている', suggestion: '' }], summary: 'ng' },
    'fix#1': { applied: false, files: [], summary: 'stop' },
  });
  assertFiveElements(prompt, 'fix_loop');
  assert.match(sectionOf(prompt, '## Objective'), /PR #5 のレビュー指摘を修正/);
  assert.ok(prompt.includes('null を握りつぶしている'), '指摘本文が prompt に届いていない');
});

test('[fix-prompt-contract] (b) ci_gate の fix#1 prompt も同じ 5 要素と Boundary を持つ', async () => {
  const prompt = await fixPromptOf({
    'ci-check#1': { status: 'failed', passed: 0, failed: 1, pending: 0, skipped: 0, failed_checks: [{ name: 'bats', bucket: 'fail', state: 'FAILURE' }] },
    'fix#1': { applied: false, files: [], summary: 'stop' },
  });
  assertFiveElements(prompt, 'ci_gate');
  assert.match(sectionOf(prompt, '## Objective'), /PR #5 の CI 失敗を修正/);
  assert.ok(prompt.includes('ci::bats'), 'CI 失敗が prompt に届いていない');
});

// push は pr-push の start / wait だけで行い、Bash timeout: 600000 指定・run_in_background 禁止
const PUSH_LOG = prPushLogPath('/tmp/wt');
const WAIT_COMMAND = `/plugin/libexec/pr-push wait ${PUSH_LOG} --wait-sec ${PR_PUSH_WAIT_SEC}`;
function assertPushRule(prompt, label) {
  assert.ok(prompt.includes(`\`/plugin/libexec/pr-push start ${PUSH_LOG}\` → \`${WAIT_COMMAND}\``), `${label}: push の start / wait が無い: ${prompt}`);
  assert.ok(prompt.includes('git の push サブコマンドを直接実行しない'), `${label}: pr-push 以外で push させない指示が無い`);
  assert.ok(prompt.includes('Bash tool の `timeout: 600000` を指定して実行'), `${label}: timeout: 600000 指定が無い: ${prompt}`);
  assert.ok(prompt.includes('`run_in_background` は使わない（禁止）'), `${label}: run_in_background 禁止が無い`);
  assert.ok(prompt.includes('`--no-verify` は付けない'), `${label}: --no-verify 禁止が無い`);
}

test('[fix-prompt-contract] (d) AC-4: fix_loop / ci_gate の fix#1 prompt は running の間 pr-push wait を繰り返させ、push を再発行させず、failed は読んで直させ、待ち切れなければ applied:false で中断させる', async () => {
  const prompts = {
    fix_loop: await fixPromptOf({
      'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'd', suggestion: '' }], summary: 'ng' },
      'fix#1': { applied: false, files: [], summary: 'stop' },
    }),
    ci_gate: await fixPromptOf({
      'ci-check#1': { status: 'failed', passed: 0, failed: 1, pending: 0, skipped: 0, failed_checks: [{ name: 'bats', bucket: 'fail', state: 'FAILURE' }] },
      'fix#1': { applied: false, files: [], summary: 'stop' },
    }),
  };
  for (const [label, prompt] of Object.entries(prompts)) {
    const steps = sectionOf(prompt, '## Steps');
    assertPushRule(steps, label);
    assert.ok(steps.includes(`\`running\` の間は \`${WAIT_COMMAND}\` を繰り返す`), `${label}: running の間 wait を繰り返す指示が無い: ${steps}`);
    assert.ok(steps.includes('push を再発行しない — start を実行し直さない'), `${label}: push 再発行禁止が無い: ${steps}`);
    assert.ok(steps.includes('push の結果が返るまで次の手順を実行しない'), `${label}: push 完了待ちの指示が無い`);
    assert.ok(steps.includes('`failed` なら JSON の `tail` と `log`（出力全文のファイル）を読み、直せるなら直して commit してから start から実行する'), `${label}: hook の失敗を読んで直す指示が無い: ${steps}`);
    assert.ok(steps.includes(`wait を ${PR_PUSH_MAX_WAIT_SEC / PR_PUSH_WAIT_SEC} 回（待機の累計 ${PR_PUSH_MAX_WAIT_SEC} 秒）`) && steps.includes('applied:false とし、summary に status と `tail` を書く'), `${label}: 待ち切れないときの中断の指示が無い: ${steps}`);
    // 作業ツリーは PR head の branch で用意済み。checkout させず（.git/config に追跡設定を書く）、そのまま修正させる
    assert.ok(steps.includes('作業ツリー（/tmp/wt）は PR ブランチ（`feature/x`）を checkout 済み。branch を切り替えずに、(1) 下記の'), `${label}: checkout 済み前提の手順になっていない: ${steps}`);
    assert.doesNotMatch(prompt, /gh pr checkout/, `${label}: fix prompt が gh pr checkout を指示している`);
  }
});

test('[fix-prompt-contract] (d) AC-4: agents/pr-fixer.md も running の間 pr-push wait を繰り返し、push を再発行しないと指示する', () => {
  const agentDoc = readFileSync(join(here, '..', 'agents', 'pr-fixer.md'), 'utf8');
  assert.ok(agentDoc.includes('`running` の間は `${CLAUDE_PLUGIN_ROOT}/libexec/pr-push wait` を繰り返し、push を再発行しない'), agentDoc);
  assert.ok(agentDoc.includes('`failed` は `tail` と log を読み、'), agentDoc);
  // 編集の道具の指定は fix prompt の Tools と同じ（理由は agent 定義にだけ置く）
  assert.ok(agentDoc.includes('ファイルの編集は Edit / Write で行う。Bash でその場の script（`python3 - <<EOF`・`sed -i`・リダイレクトなど）を書いてファイルを書き換えない'), agentDoc);
  // agent 定義の出力 schema は fix prompt の Output format と同じフィールドを指す（issue #1289）
  assert.ok(agentDoc.includes('（`{applied, files, summary, deferred_security_ids}`）に厳密に従う'), agentDoc);
  assert.ok(!agentDoc.includes('deferred_security_topics'), agentDoc);
});

test('[fix-prompt-contract] (e) commit-ensure#1 prompt の push は最初の wait までで push_result を返させ、wait の反復・push の再発行をさせない', async () => {
  const { ctx, calls } = makePrIterateSandbox({
    overrides: {
      'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'd', suggestion: '' }], summary: 'ng' },
      // 回収の commit・push は基準線を取れ、判定スクリプトが回収可とした round にだけ指示する
      'fix-baseline#1': porcelainBaselineResponse(),
      'commit-ensure-status#1': porcelainVerdictResponse([' M src/a.js'], []),
    },
  });
  const { error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'fix-prompt-contract commit-ensure');
  const ensure = calls.find((c) => c.label === 'commit-ensure#1');
  assert.ok(ensure, `commit-ensure#1 が dispatch されていない: ${calls.map((c) => c.label).join(', ')}`);
  const steps = sectionOf(ensure.prompt, '## Steps');
  assertPushRule(steps, 'commit-ensure');
  assert.ok(steps.includes('stdout の JSON を、キーの追加・削除・値の書き換えをせず push_result に入れる'), `commit-ensure: push_result の verbatim 転写の指示が無い: ${steps}`);
  assert.ok(steps.includes('push_result の status が running でも wait を繰り返さない（待ち続けるのは呼び出し側）。push を再発行しない（timeout・background 化した場合も含む）'), `commit-ensure: wait の反復・再発行の禁止が無い: ${steps}`);
  assert.ok(steps.includes('失敗・timeout・running でも手順 3 へ進む'), `commit-ensure: push の結果によらず手順 3 へ進む指示が無い: ${steps}`);
});

// AC がある run の security review の指摘を含む fix は、AC を書き換えて指摘を塞がず、ぶつかる指摘を人に返す（issue #1163）
const AC = ['AC-1 flake の HOLD を外す', 'AC-2 既存の判定を変えない'];
const AC_LIST = '1. AC-1 flake の HOLD を外す\n2. AC-2 既存の判定を変えない';
const AC_CONFLICT_RULE = 'AC が求める挙動を変える・AC が変えないとした判定やテストを変える形でしか塞げない指摘は直さず、'
  + 'その指摘行の先頭の番号（`[S1]` の S1）を deferred_security_ids に入れ、summary にぶつかる AC の番号と、'
  + '指摘が示す破れた不変条件を書く';
// 修正方針（SECURITY_FIX_GUIDANCE）の人に返す条件。AC は PR の意図なので、AC のブロックの指示と同じ形（両立しない指摘を返し、
// summary にぶつかる AC の番号と不変条件を書く）になる（issue #1196）
const GUIDANCE_DEFER_RULE = 'PR の意図と破れた不変条件の両方を満たす設計が無い指摘';
const GUIDANCE_SUMMARY_RULE = '両方を満たす設計が無くて返した指摘は、summary にぶつかる意図（AC の番号、または PR の意図の該当箇所）と破れた不変条件を書く';
const SECURITY_FINDING = {
  'security-review#1': ({ prompt }) => ({
    reviewed_sha: securityReviewHeadOf(prompt),
    issues: [{ severity: 'major', topic: 'rerun-unhold', file: 'scripts/rerun.sh', line: 3, description: 'PR が書き換えられるテストの再実行で HOLD を外せる', suggestion: '再実行をやめる' }],
    summary: 'review した',
  }),
  'fix#1': { applied: false, files: [], summary: 'stop', deferred_security_ids: [] },
};

test('[fix-prompt-contract] (f) AC がある run の security review の指摘を含む fix#1 にだけ AC の番号付き一覧と、AC とぶつかる指摘を人に返させる指示が入る', async () => {
  const withAc = await fixPromptOf(SECURITY_FINDING, { pr: '5', acceptance_criteria: AC });
  assert.ok(withAc.includes(`この PR の issue の受入条件（AC）:\n${AC_LIST}\n`), `security の指摘を含む fix#1 に AC の一覧が無い: ${withAc}`);
  assert.ok(withAc.includes(AC_CONFLICT_RULE), `AC とぶつかる指摘を人に返させる指示が無い: ${withAc}`);
  assert.ok(withAc.includes('security review の指摘の直し方:'), '修正方針が無い');
  // 修正方針の人に返す条件と AC のブロックの指示が同じ prompt に入り、食い違わない: 方針の「PR の意図」が AC を指し、
  // どちらも両立しない指摘を返させ、summary にぶつかる AC の番号と破れた不変条件を書かせる
  assert.ok(withAc.includes(GUIDANCE_DEFER_RULE) && withAc.includes(GUIDANCE_SUMMARY_RULE), `修正方針の人に返す条件が無い: ${withAc}`);
  assert.ok(withAc.includes('PR の意図（保つ要件）:\nこの run では issue の受入条件（AC）を PR の意図として使う。'), `AC を PR の意図として示していない: ${withAc}`);
  assert.ok(withAc.indexOf(GUIDANCE_SUMMARY_RULE) < withAc.indexOf(AC_CONFLICT_RULE), 'AC のブロックが修正方針より前にある（方針の「下の PR の意図」が指せない）');
  assertFiveElements(withAc, 'security fix with AC');

  // AC が無い・空の run（単体の /pr-iterate）は security の指摘を含む fix でも入れない
  for (const args of [{ pr: '5' }, { pr: '5', acceptance_criteria: [] }]) {
    const noAc = await fixPromptOf(SECURITY_FINDING, args);
    assert.ok(noAc.includes('security review の指摘の直し方:'), `${JSON.stringify(args)}: security の指摘を含む fix#1 ではない`);
    assert.ok(!noAc.includes('受入条件'), `${JSON.stringify(args)}: AC の無い run の fix#1 に AC の区間が入っている`);
    assert.ok(!noAc.includes(AC_CONFLICT_RULE), `${JSON.stringify(args)}: AC の無い run の fix#1 に AC とぶつかる指摘の指示が入っている`);
  }

  // AC がある run でも security の指摘を含まない fix（review の指摘だけ）には入れない
  const reviewOnly = await fixPromptOf({
    'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'd', suggestion: '' }], summary: 'ng' },
    'fix#1': { applied: false, files: [], summary: 'stop' },
  }, { pr: '5', acceptance_criteria: AC });
  assert.ok(!reviewOnly.includes('security review の指摘の直し方:'), 'review の指摘だけの fix に security の修正方針が入っている');
  assert.ok(!reviewOnly.includes('AC-1 flake の HOLD を外す'), `security の指摘を含まない fix#1 に AC の一覧が入っている: ${reviewOnly}`);
  assert.ok(!reviewOnly.includes(AC_CONFLICT_RULE), 'security の指摘を含まない fix#1 に AC とぶつかる指摘の指示が入っている');
});

// repo が visual_snapshots を宣言した run の fix は、画面を変えたら撮影シナリオを足すか直す（issue #1413）。文は dev-implementer と
// 同じ 1 か所（_lib/visual-snapshots.mjs の visualSnapshotsScenarioNote）で組む
const VISUAL_DECL = { command: 'pnpm test:visual', db: { engine: 'postgres', version: '17' }, env: 'E2E_EXTERNAL_DATABASE_URL', timeout_seconds: 900, paths: ['apps/web/e2e/__screenshots__'] };
const SCENARIO_RULE = '画面の表示を変えたら、その画面とその状態を写す撮影シナリオがあるかを確かめ、無ければ足すか直す';
const FIX_ROUTES = {
  fix_loop: {
    'review#1': { decision: 'request-changes', issues: [{ severity: 'major', topic: 't', file: 'src/a.js', line: 1, description: 'd', suggestion: '' }], summary: 'ng' },
    'fix#1': { applied: false, files: [], summary: 'stop' },
  },
  ci_gate: {
    'ci-check#1': { status: 'failed', passed: 0, failed: 1, pending: 0, skipped: 0, failed_checks: [{ name: 'bats', bucket: 'fail', state: 'FAILURE' }] },
    'fix#1': { applied: false, files: [], summary: 'stop' },
  },
};

test('[fix-prompt-contract] (g) visual_snapshots の宣言がある run の fix#1 にだけ、撮影シナリオの指示と宣言の paths が Steps に入る', async () => {
  for (const [label, overrides] of Object.entries(FIX_ROUTES)) {
    const withDecl = await fixPromptOf(overrides, { pr: '5', visual_snapshots: VISUAL_DECL });
    const steps = sectionOf(withDecl, '## Steps');
    assert.ok(steps.includes(SCENARIO_RULE), `${label}: 宣言のある run の fix#1 に撮影シナリオの指示が無い: ${withDecl}`);
    assert.ok(steps.includes('["apps/web/e2e/__screenshots__"] の下の PNG'), `${label}: 宣言の paths が無い: ${steps}`);
    assert.ok(steps.includes('基準画像の PNG は自分で書かない・撮り直さない'), `${label}: PNG を書かせない指示が無い: ${steps}`);
    assert.ok(steps.includes(visualSnapshotsScenarioNote(VISUAL_DECL)), `${label}: 指示が visualSnapshotsScenarioNote の文と違う: ${steps}`);
    assertFiveElements(withDecl, `${label} with visual_snapshots`);

    // 宣言が無い run（引数に無い・null）の fix#1 には入れない
    for (const args of [{ pr: '5' }, { pr: '5', visual_snapshots: null }]) {
      const noDecl = await fixPromptOf(overrides, args);
      assert.ok(!noDecl.includes('撮影シナリオ'), `${label} ${JSON.stringify(args)}: 宣言の無い run の fix#1 に撮影シナリオの指示が入っている: ${noDecl}`);
      assert.ok(!noDecl.includes('visual_snapshots'), `${label} ${JSON.stringify(args)}: 宣言の無い run の fix#1 に visual_snapshots の注記が入っている`);
    }
  }
});

test('[fix-prompt-contract] (c) 静的: callFixAgent に渡す prompt は fixPrompt() で組んだ 2 つだけ', () => {
  const callSites = [...prIterateSrc.matchAll(/await callFixAgent\((\w+), i\)/g)].map((m) => m[1]);
  assert.deepEqual(callSites.sort(), ['ciFixPrompt', 'reviewFixPrompt']);
  for (const name of callSites) {
    assert.match(prIterateSrc, new RegExp(`const ${name} = fixPrompt\\(\\{`), `${name} が fixPrompt() で組まれていない`);
  }
  const def = prIterateSrc.slice(prIterateSrc.indexOf('function fixPrompt('), prIterateSrc.indexOf('const reviewSeen ='));
  for (const h of SECTIONS) assert.ok(def.includes(h), `fixPrompt() の定義に ${h} が無い`);
});
