// issue #376 F2: clean-micro-lite 経路の判断系 agent() 呼び出し数を実測し、AC-1 の計数
// スコープを再ピンする routing test。
//
// AC-1 再ピン定義（plan-reviewer critical finding ac-target-infeasible::AC-1 への対応）:
//   AC-1 の計数対象は「判断系 agent」— agentType ∈ {dev-implementer, dev-runner,
//   pr-reviewer} — の呼び出しのみとする。dev-runner-haiku / dev-runner-haiku-ro
//   （exec-proxy: Setup base/worktree/deps・danger-grep・realized-diff・
//   diff-hash・ci-check・post-comment・journal。専用 clock probe は issue #550 F1+F3 で撤去済み）
//   は W7 軸A invariant のゲート/構造呼び出し
//   であり削減禁止のため計数対象外とする。issue の「22→10」はこの判断系スコープへ再定義する。
//   **この再ピンは issue owner の enum/定義確認を要する（ambiguity。plan の
//   architecture_decisions[0] 参照）** — 実測 pin はこのスコープ定義を前提にした暫定値であり、
//   owner が別スコープ（例: 全 substantive agent 呼び出し）を意図していた場合は再校正が必要。
//
// TDD red（F2 作成時点）: dev-flow.js には clean-micro 専用の lite pr-review 経路
// （pr-reviewer を 1 回だけ呼び、blocking findings が無ければ workflow('pr-iterate') を
// 呼ばずに lgtm 終端する経路）が未実装。現行コードは shape に関わらず常に
// `workflow('pr-iterate', ...)`（.claude/workflows/dev-flow.js 3787行目付近）を無条件で呼ぶため、
// (B) clean-lite で pr-reviewer が 1 回だけ呼ばれ workflow('pr-iterate') が呼ばれない、
// および (C) escalate ケースで pr-reviewer 呼び出しが観測される、の各 assert が fail する
// （pr-reviewer は現行コードのどのパスでも呼ばれないため reviewerCalls.length は常に 0）。
// F3 で lite 経路を実装後、`npx vitest run _lib/lite-route-routing.test.mjs` で全 assert 緑化する。
// 実測確認済み（F2 時点）: (A) は現行構成で 3 回（analyze#/plan#trivial/pr#。F3 後は
// pr-review-lite が加わり 4 回想定、いずれも <=10 を満たすため現時点でも green）。
// (D) は danger hit 時に lite をバイパスしてフル pr-iterate（security の解除を持つ review の判定）へ進むことの
// 非退行 control（AC-3）。red は (B)(C) の 2 件のみ。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { devFlowArgs, runDevFlowInSandbox, JS_GLOBALS, makeWorkflowContext, prIterateStub } from './test-helpers/vm-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const devFlowPath = join(repoRoot, '.claude/workflows/dev-flow.js');
const src = readFileSync(devFlowPath, 'utf8');

// AC-1 判断系スコープ（再ピン定義）。dev-runner-haiku / dev-runner-haiku-ro は含めない。
const JUDGEMENT_AGENT_TYPES = new Set([
  'dev-flow:dev-implementer', 'dev-flow:dev-runner', 'dev-flow:pr-reviewer',
]);

// clean-micro-lite が成立する analyzeReq: shape='micro' floor（count<=2, ac<=4）・
// breaking_change:false・issue_type は enum 内。
function makeCleanMicroReq() {
  return {
    summary: 'clean micro fix',
    acceptance_criteria: ['a', 'b'],
    issue_type: 'fix',
    scope: 'src',
    breaking_change: false,
    breaking_keyword_scan: false,
    issue_number: 376,
    issue_title: 'stub-issue-title',
  };
}

/**
 * lite-route-routing 専用の VM sandbox。shape-loop-routing.test.mjs の
 * makeCountingSandbox と同型だが、以下を追加する:
 *   - agentType==='pr-reviewer' の応答を reviewOverride で制御可能にする
 *   - label.startsWith('danger-grep') の hits を dangerHits で制御可能にする
 *   - workflow() 呼び出しを workflowCalls 配列に記録する
 *
 * @param {object} analyzeReq - Analyze phase の agent が返す req（shape 判定に使う）
 * @param {object} [opts]
 * @param {Array<{class: string, file: string, severity: string}>} [opts.dangerHits] - danger-grep stub が返す hits（既定 []）
 * @param {object|null} [opts.reviewOverride] - pr-reviewer stub が返す review（既定 clean review）
 * @returns {{ ctx: vm.Context, calls: Array<{label:string, agentType:string}>, workflowCalls: Array<{name:string, opts:object}> }}
 */
function makeLiteRouteSandbox(analyzeReq, opts = {}) {
  const dangerHits = opts.dangerHits ?? [];
  const reviewOverride = 'reviewOverride' in opts ? opts.reviewOverride : { decision: 'approve', issues: [] };
  // Diff triage の敵対的 security review の対象判定（label 'security-scope'。issue #1063）。既定は対象外
  // （merge-base 基準の diff が許可リストだけ）。関数なら呼び出しごとに評価する（throw の注入用）。
  const securityScope = 'securityScope' in opts ? opts.securityScope : { ok: true, target: false, reasons: [] };

  const calls = [];
  const workflowCalls = [];

  const agentStub = async (prompt, agentOpts) => {
    const label = agentOpts?.label ?? '';
    const agentType = agentOpts?.agentType ?? '';
    calls.push({ label, agentType, prompt: prompt ?? '' });

    if (label === 'worktree') {
      return { worktree: '/tmp/wt', branch: 'feature/issue-376' };
    }
    // Analyze（contract-probe#... は startsWith('analyze') に一致しないため素通りし、
    // req = null のまま analyze#... の分岐へ落ちる）
    if (label.startsWith('analyze')) {
      return analyzeReq;
    }
    // lite pr-review（F3 で追加予定。agentType 判定を label より先に置き、
    // 'pr-review-lite' 等 label.startsWith('pr') とも一致するラベルの誤マッチを避ける）
    if (agentType === 'dev-flow:pr-reviewer') {
      return reviewOverride;
    }
    // lite CI gate（issue #376 F3 fix — 未stub だと ciLite が null のまま非 green 扱いになり、
    // clean lite review でも常に workflow('pr-iterate') へ escalate してしまうため、
    // clean シナリオでは CI green を明示的に返す）。label.startsWith('pr') より先に置く
    // 必要はない（'ci-check-lite' は 'pr' で始まらない）が、明確化のため 'ci-check' 判定を
    // 独立させる。
    if (label.startsWith('ci-check')) {
      // 中継（stdout-relay）は check-ci の stdout の 1 行目を文字列のまま {stdout} で返す
      return { stdout: JSON.stringify({ status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [], waited_seconds: 0, poll_attempts: 0 }) };
    }
    // Diff triage: label 'danger-grep'（issue #544 統合呼び出し）。risk.hits は dangerHits で
    // 可変。files（旧 realized-diff。issue #376 F3 fix — 未stub だと realizedCount が NaN になり
    // classifyShape が fail-safe で complex に倒し、EFFECTIVE_SHAPE!=='micro' となって
    // LITE ゲートを常に無効化してしまうため、clean シナリオでは
    // realized 変更なしを明示的に返す）は [] 固定。
    if (label === 'danger-grep') {
      return { risk: { ok: true, hits: dangerHits }, files: [], diffhash: null };
    }
    if (label === 'security-scope') {
      return typeof securityScope === 'function' ? securityScope() : securityScope;
    }
    // Validate: test runner
    if (label.startsWith('test')) {
      return { tests: 'no_tests', green: true, summary: '' };
    }
    // lite route は review の判定を持たないので、受入条件は evaluator の final-ac-reconcile が判定する
    if (agentType === 'dev-flow:evaluator') {
      return {
        ac_results: analyzeReq.acceptance_criteria.map((_ac, i) => ({ ac_index: i, gist: `AC-${i + 1} の要旨`, satisfied: true, verified_by: 'inspection', evidence: 'ok' })),
      };
    }
    // PR 作成
    if (label.startsWith('pr')) {
      return { pr_url: 'http://x', pr_number: 1, committed: true };
    }
    // implementer
    if (agentType === 'dev-flow:dev-implementer') {
      return { status: 'DONE', task_id: 't', files: [], summary: '', concerns: [] };
    }
    // diff-gate / diff-hash（issue #215）
    if (label.startsWith('diff-gate') || label.startsWith('diff-hash')) {
      return { hash: 'H', empty: false };
    }
    return null;
  };

  const parallelStub = async (fns) => Promise.all((fns || []).map((f) => f()));
  const iterate = prIterateStub();
  const workflowStub = async (name, wfOpts) => {
    workflowCalls.push({ name, opts: wfOpts });
    return iterate(name, wfOpts);
  };

  const sandbox = {
    phase: () => {},
    log: () => {},
    agent: agentStub,
    parallel: parallelStub,
    pipeline: async (items, cb) => Promise.all((items || []).map(async (item, i) => { try { const r = await cb(item, i); return r === undefined ? null : r; } catch { return null; } })),
    workflow: workflowStub,
    args: devFlowArgs('376'),
    ...JS_GLOBALS,
  };

  // 工程の workflow（dev-flow-finalize）は stub に数えず、同じ agent stub で実行する
  const ctx = makeWorkflowContext(sandbox);
  return { ctx, calls, workflowCalls };
}

function failOnStructuralCrash(err) {
  if (err && (err.name === 'ReferenceError' || err.name === 'SyntaxError')) {
    assert.fail(`dev-flow.js が sandbox でクラッシュ: ${err.name}: ${err.message}`);
  }
}

// ============================================================
// (A) AC-1: 判断系 agent 呼び出し数 <= 10（clean-micro-lite 経路）
// ============================================================

test('[lite-route][A] clean-micro-lite: 判断系 agent（dev-implementer/dev-runner/pr-reviewer）呼び出しが 10 以下', async () => {
  const { ctx, calls } = makeLiteRouteSandbox(makeCleanMicroReq());
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);

  const judgementCalls = calls.filter((c) => JUDGEMENT_AGENT_TYPES.has(c.agentType));
  // 実測 pin: F2 時点（lite 未実装）では analyze#(dev-runner) + impl:serial:issue-1(dev-implementer) +
  // pr#(dev-runner) の 3 回。F3 で pr-review-lite（pr-reviewer）が追加されても 4 回で、
  // いずれも AC-1 の 10 以下を満たす。exact 値ではなく上限のみを pin する
  // （F3 が呼び出し数を増減させても他の struct test で検出できるため、ここでは AC-1 の
  // 数値目標そのものを固定する）。
  assert.ok(
    judgementCalls.length <= 10,
    `AC-1: 判断系 agent 呼び出しは 10 以下であるべきだが ${judgementCalls.length} 回だった`
      + ` (labels: ${judgementCalls.map((c) => `${c.agentType}:${c.label}`).join(', ')})`,
  );
  assert.ok(
    judgementCalls.length >= 1,
    'clean-micro-lite でも analyze / PR 等の最小限の判断系呼び出しは発生するはず（0 は sandbox 設定ミスの疑い）',
  );
});

// ============================================================
// (B) clean-lite: pr-reviewer 1 回のみ、workflow('pr-iterate') は呼ばれない
// ============================================================

test('[lite-route][B] clean-micro-lite: pr-reviewer（pr-review-lite）が 1 回のみで workflow(\'pr-iterate\') は呼ばれず、受入条件は final-ac-reconcile が 1 回判定する', async () => {
  const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq(), {
    reviewOverride: { decision: 'approve', issues: [] },
  });
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);

  // lite review は判定を返さないので、PR の後に evaluator が 1 回だけ AC を判定する（PR の前には判定しない）
  const evaluatorCalls = calls.filter((c) => c.agentType === 'dev-flow:evaluator');
  assert.deepEqual(evaluatorCalls.map((c) => c.label), ['final-ac-reconcile'], `clean-micro-lite: evaluator は final-ac-reconcile の 1 回のはず（labels: ${calls.map((c) => c.label).join(', ')}）`);
  assert.ok(
    calls.findIndex((c) => c.label === 'pr-review-lite') < calls.findIndex((c) => c.label === 'final-ac-reconcile'),
    `final-ac-reconcile は pr-review-lite より後に呼ばれるべき（labels: ${calls.map((c) => c.label).join(', ')}）`,
  );
  const reviewerCalls = calls.filter((c) => c.agentType === 'dev-flow:pr-reviewer');
  assert.equal(
    reviewerCalls.length,
    1,
    `clean-micro-lite: pr-reviewer は 1 回（lite 1-pass review）呼ばれるべきだが ${reviewerCalls.length} 回だった`,
  );
  // lite pass の label に 'pr-review-lite' 等、lite 経路であることが分かる語が含まれること
  assert.ok(
    reviewerCalls.length === 0 || /lite/i.test(reviewerCalls[0].label),
    `pr-reviewer の label に lite 経路である旨が含まれること（実際の label: ${reviewerCalls[0]?.label}）`,
  );
  assert.equal(
    workflowCalls.length,
    0,
    `clean-micro-lite: workflow('pr-iterate') は呼ばれないべきだが ${workflowCalls.length} 回呼ばれた`,
  );
});

// ============================================================
// (C) escalate: lite review が blocking（critical/major）を返す → workflow('pr-iterate') が呼ばれる
// ============================================================

test('[lite-route][C] lite review が critical finding を返す → workflow(\'pr-iterate\') へ escalate する', async () => {
  const blockingReview = {
    decision: 'request-changes',
    issues: [{ severity: 'critical', description: 'security issue' }],
  };
  const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq(), {
    reviewOverride: blockingReview,
  });
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);

  const reviewerCalls = calls.filter((c) => c.agentType === 'dev-flow:pr-reviewer');
  assert.equal(
    reviewerCalls.length,
    1,
    `escalate ケース: lite pr-reviewer は 1 回呼ばれるべきだが ${reviewerCalls.length} 回だった`,
  );
  assert.equal(
    workflowCalls.length,
    1,
    `escalate ケース（critical finding）: workflow('pr-iterate') が 1 回呼ばれるべきだが ${workflowCalls.length} 回だった`,
  );
  if (workflowCalls.length > 0) {
    assert.equal(workflowCalls[0].name, 'dev-flow:pr-iterate-run');
  }
});

// ============================================================
// (D) AC-3: danger-grep hit では lite に入らず、security の解除を持つフル review へ進む
// ============================================================

test('[lite-route][D] danger-grep hit（micro でも監査の強制条件）: lite をバイパスし、workflow(\'pr-iterate\') に security_focus を渡す（AC-3）', async () => {
  const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq(), {
    dangerHits: [{ class: 'xss', file: 'src/x.ts', severity: 'critical' }],
  });
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);

  // AC-3 軸A invariant: danger hit 時は security path が働くこと。検出した危険クラスは、解除を判定する review への
  // 依頼（judgement.security_focus）に載る。
  assert.deepEqual(
    JSON.parse(JSON.stringify(workflowCalls[0]?.opts?.judgement?.security_focus ?? null)),
    ['xss'],
    'danger-grep hit（micro）: 検出した危険クラスが review への判定の依頼に載っていない',
  );
  // danger hit 時は lite ゲート条件（danger hit 0 件）が false になり lite に入らない
  // （lite の pr-reviewer 呼び出しは発生しない — 現行 workflow('pr-iterate') フル経路のみ）。
  const reviewerCalls = calls.filter((c) => c.agentType === 'dev-flow:pr-reviewer');
  assert.equal(
    reviewerCalls.length,
    0,
    `danger-grep hit ケース: lite pr-reviewer は呼ばれないべきだが ${reviewerCalls.length} 回だった`
      + '（danger hit は lite をバイパスしフル workflow(\'pr-iterate\') へ委譲するはず）',
  );
  assert.equal(
    workflowCalls.length,
    1,
    `danger-grep hit ケース: workflow('pr-iterate') が 1 回呼ばれるべきだが ${workflowCalls.length} 回だった`,
  );
});

// ============================================================
// (E) ci-check-lite: check-ci --pr の bare 単文 + try/catch 包含（issue #499 F3）
// ============================================================

// prompt 本文は canonical `_lib/ci-check.mjs` にあり両 workflow へ inline 生成される（issue #543）。
// source scan ではなく lite 経路の VM run で実際に組み立てられた ci-check-lite prompt そのものを
// 検査し、呼び出し側が canonical を使っていることを pin する（独自 prompt を書き始める退行の検出）。
test('[lite-route][E] ci-check-lite prompt が check-ci --pr を使い --checks-data・--checks-json/$TMPDIR/ci-checks/リダイレクトを含まない', async () => {
  const { ctx, calls } = makeLiteRouteSandbox(makeCleanMicroReq());
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);

  const ciLiteCall = calls.find((c) => c.label === 'ci-check-lite');
  assert.ok(ciLiteCall, "label 'ci-check-lite' の call が見つからない");
  assert.ok(ciLiteCall.prompt.split('\n').at(-1).startsWith('/plugin/libexec/check-ci --pr '), 'ci-check-lite prompt の最終行は check-ci --pr の単文であるべき');
  assert.ok(!ciLiteCall.prompt.includes('--checks-data'), 'ci-check-lite prompt に旧 --checks-data が残っているべきでない');
  assert.ok(!ciLiteCall.prompt.includes('--checks-json'), 'ci-check-lite prompt に旧 --checks-json が残っているべきでない');
  assert.ok(!ciLiteCall.prompt.includes('$TMPDIR/ci-checks'), 'ci-check-lite prompt に $TMPDIR/ci-checks への言及が残っているべきでない');
  assert.ok(!/[>]\s*\$TMPDIR/.test(ciLiteCall.prompt), 'ci-check-lite prompt に $TMPDIR へのリダイレクト構文が残っているべきでない');
});

test('[lite-route][E] ci-check-lite が throw しても lite 経路は full pr-iterate へ fail-open 委譲する', async () => {
  const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq());
  // ci-check-lite の agentStub を throw するものへ差し替える
  const baseAgent = ctx.agent;
  ctx.agent = async (prompt, agentOpts) => {
    if ((agentOpts?.label ?? '') === 'ci-check-lite') {
      throw new Error('exec-proxy 例外（StructuredOutput 未返却）');
    }
    return baseAgent(prompt, agentOpts);
  };
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);
  assert.equal(err, null, `ci-check-lite が throw しても run 全体が例外終了してはならないが error が発生: ${err?.name}: ${err?.message}`);
  assert.equal(
    workflowCalls.length,
    1,
    `ci-check-lite throw ケース: workflow('pr-iterate') へ fail-open 委譲されるべきだが ${workflowCalls.length} 回呼ばれた`,
  );
});

// ============================================================
// (F) lite に入るのは Diff triage の merge-base 基準の diff が敵対的 security review の対象外判定
//     （_lib/security-review-scope.mjs の許可リスト）に当たるときだけ（issue #1063）
// ============================================================

test('[lite-route][F] clean-micro でも security-scope が対象外を返さなければ lite に入らず、フルの pr-iterate へ委譲する', async () => {
  for (const [name, securityScope] of [
    ['target:true', { ok: true, target: true, reasons: ['not_allowlisted: src/foo.ts'] }],
    ['ok:false（取得失敗）', { ok: false, target: true, reasons: ['scope_unavailable'], error: 'x' }],
    ['null', null],
    ['throw', () => { throw new Error('StructuredOutput 未返却'); }],
    ['target:false でも ok が true でない', { ok: false, target: false, reasons: [] }],
  ]) {
    const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq(), { securityScope });
    const err = await runDevFlowInSandbox(src, ctx);
    failOnStructuralCrash(err);
    assert.equal(err, null, `${name}: run が throw した: ${err?.message}`);
    assert.equal(calls.filter((c) => c.agentType === 'dev-flow:pr-reviewer').length, 0, `${name}: lite の pr-reviewer が呼ばれた`);
    assert.equal(workflowCalls.length, 1, `${name}: フル pr-iterate へ委譲されるべき`);
  }
});

test('[lite-route][F] 対象判定は merge-base 基準（origin/<base> と作業ツリー）の diff で取り、対象外なら lite に入る', async () => {
  const { ctx, calls, workflowCalls } = makeLiteRouteSandbox(makeCleanMicroReq());
  const err = await runDevFlowInSandbox(src, ctx);
  failOnStructuralCrash(err);
  const scope = calls.find((c) => c.label === 'security-scope');
  assert.ok(scope, 'Diff triage で security-scope が呼ばれていない');
  assert.equal(scope.agentType, 'dev-flow:dev-runner-haiku-ro');
  assert.ok(scope.prompt.endsWith('\n/plugin/libexec/security-review-scope /tmp/wt origin/main --working-tree'), `merge-base 基準の判定になっていない:\n${scope.prompt}`);
  assert.equal(calls.filter((c) => c.label === 'pr-review-lite').length, 1, '対象外なら lite に入る');
  assert.equal(workflowCalls.length, 0);
});
