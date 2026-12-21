// _lib/analyze-contract.test.mjs
// buildReqFromContract（args.setup.analyze → REQ の whitelist 検証）と analyzeGateReasons（3 条件ゲート）、
// 互換性が本文で決まらない run の HOLD（compatEscalationItem）
// の pin テスト（issue #690: Analyze を prerun の script 段へ移し、Workflow 側は検証とゲートだけ）。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildReqFromContract, analyzeGateReasons, blockedByReasons, ANALYZE_PATH_INPUT, BLOCKER_SOURCES, ACCEPTANCE_CRITERIA_MAX,
  compatEscalationItem, COMPAT_CONCERN_ID,
} from './analyze-contract.mjs';
import { classifyShape } from './triviality.mjs';
import { makeLedger, appendItem, checkItem } from './goal-ledger.mjs';

// prerun-analyze.sh の ok:true 出力と同形
function baseAnalyze(overrides = {}) {
  return {
    ok: true,
    analyze_path: 'contract',
    issue_title: 'feat: add --contract mode to analyze-issue.sh',
    issue_type: 'feat',
    acceptance_criteria: ['AC1: parse t1/t2 contracts', 'AC2: fallback preserved'],
    breaking_keyword_scan: false,
    breaking_change: false,
    breaking_evidence: '',
    breaking_undecided: false,
    comment_count: 0,
    impl_comment_count: 0,
    uncertain: [],
    blockers: [],
    contract: 't1',
    ac_heading_near_miss: [],
    duration_seconds: 4,
    ...overrides,
  };
}

// (1) 正常系 → REQ 全キー検証
test('[analyze-contract] (1) contract 経路の正常系 → REQ 全キー検証', () => {
  const req = buildReqFromContract(baseAnalyze(), 690);
  assert.ok(req !== null);
  assert.equal(req.summary, 'Issue #690: feat: add --contract mode to analyze-issue.sh');
  assert.equal(req.issue_number, 690);
  assert.equal(req.issue_title, 'feat: add --contract mode to analyze-issue.sh');
  assert.equal(req.issue_type, 'feat');
  assert.deepEqual(req.acceptance_criteria, ['AC1: parse t1/t2 contracts', 'AC2: fallback preserved']);
  assert.equal(req.breaking_change, false);
  assert.equal(req.breaking_keyword_scan, false);
  assert.equal(req.breaking_evidence, '');
  assert.equal(req.breaking_undecided, false);
  assert.equal(req.impl_comment_count, 0);
  assert.deepEqual(req.uncertain, []);
  assert.equal(req.analyze_path, 'contract');
  assert.equal(req.comment_count, 0);
  assert.deepEqual(Object.keys(req).sort(), [
    'acceptance_criteria', 'analyze_path', 'blockers', 'breaking_change', 'breaking_evidence', 'breaking_keyword_scan',
    'breaking_undecided', 'comment_count', 'impl_comment_count', 'issue_number', 'issue_title', 'issue_type', 'summary', 'uncertain',
  ]);
});

test('[analyze-contract] (1b) issue_number は文字列で渡っても number になる（Workflow の ISSUE は string）', () => {
  const req = buildReqFromContract(baseAnalyze(), '690');
  assert.equal(req.issue_number, 690);
});

test('[analyze-contract] (1c) 未知キー（contract / ac_heading_near_miss / duration_seconds / ok / 本文・scope）は REQ に混入しない', () => {
  const req = buildReqFromContract(baseAnalyze({ shape: 'complex', estimated_change_file_count: 9, issue_body: 'b', issue_body_truncated: false, scope: 's', scope_truncated: false, scope_total_chars: 1 }), 690);
  for (const k of ['ok', 'contract', 'ac_heading_near_miss', 'duration_seconds', 'shape', 'estimated_change_file_count', 'issue_body', 'issue_body_truncated', 'scope', 'scope_truncated', 'scope_total_chars']) {
    assert.equal(Object.prototype.hasOwnProperty.call(req, k), false, `REQ に ${k} が混入している`);
  }
});

// (2) comment と互換性: 実装役が読む comment の件数とレビュー役に回す互換性が REQ に運ばれる
test('[analyze-contract] (2) impl_comment_count / breaking_undecided / uncertain が REQ に運ばれる', () => {
  const req = buildReqFromContract(baseAnalyze({
    breaking_keyword_scan: true, breaking_undecided: true, impl_comment_count: 2, comment_count: 3,
    uncertain: ['comment #3 by mallory（NONE, t）: 権限の無い人の comment'],
  }), 690);
  assert.ok(req !== null);
  assert.equal(req.breaking_undecided, true);
  assert.equal(req.breaking_change, false);
  assert.equal(req.impl_comment_count, 2);
  assert.equal(req.uncertain.length, 1);
  assert.equal(req.comment_count, 3);
});

test('[analyze-contract] (2b) REQ の配列は入力と別インスタンス（呼び出し側の mutate が setup に漏れない）', () => {
  const analyze = baseAnalyze({ uncertain: ['x'] });
  const req = buildReqFromContract(analyze, 690);
  req.uncertain.push('y');
  req.acceptance_criteria.push('z');
  assert.deepEqual(analyze.uncertain, ['x']);
  assert.equal(analyze.acceptance_criteria.length, 2);
});

// (3) whitelist 不合格 → null
test('[analyze-contract] (3a) 非 object / 配列 / null / undefined → null', () => {
  for (const v of [null, undefined, 'str', 42, [], [baseAnalyze()]]) {
    assert.equal(buildReqFromContract(v, 690), null, `入力 ${JSON.stringify(v)} で null になっていない`);
  }
});

test('[analyze-contract] (3b) ok が true でない → null（ok:false は Workflow 側で needs_clarification に倒す）', () => {
  assert.equal(buildReqFromContract(baseAnalyze({ ok: false, reason: 'gh failed' }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ ok: 'true' }), 690), null);
});

test('[analyze-contract] (3c) analyze_path が contract 以外（judge / jev / 欠落 / 空）→ null', () => {
  assert.deepEqual(ANALYZE_PATH_INPUT, ['contract']);
  for (const v of ['judge', 'jev', '', undefined, null, 'contract ']) {
    assert.equal(buildReqFromContract(baseAnalyze({ analyze_path: v }), 690), null, `analyze_path=${JSON.stringify(v)} で null になっていない`);
  }
});

test('[analyze-contract] (3d) issue_title が空 / 非 string → null', () => {
  assert.equal(buildReqFromContract(baseAnalyze({ issue_title: '' }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ issue_title: 12 }), 690), null);
});

test('[analyze-contract] (3e) issue_type が空 / 非 string → null、enum 外は受理（classifyShape が floor=complex）', () => {
  assert.equal(buildReqFromContract(baseAnalyze({ issue_type: '' }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ issue_type: null }), 690), null);
  const req = buildReqFromContract(baseAnalyze({ issue_type: 'wip' }), 690);
  assert.ok(req !== null);
  assert.equal(classifyShape(req, 1).shape, 'complex');
});

test('[analyze-contract] (3f) acceptance_criteria が非配列 / 空文字要素 / 非 string 要素 → null、空配列は受理', () => {
  assert.equal(buildReqFromContract(baseAnalyze({ acceptance_criteria: 'a' }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ acceptance_criteria: ['a', ''] }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ acceptance_criteria: ['a', 1] }), 690), null);
  const req = buildReqFromContract(baseAnalyze({ acceptance_criteria: [] }), 690);
  assert.ok(req !== null);
  assert.deepEqual(req.acceptance_criteria, []);
});

test('[analyze-contract] (3g) acceptance_criteria は切らずに全件を入力と同じ順序で REQ に写す（上限超えはゲートで止める）', () => {
  const ac = Array.from({ length: 25 }, (_, i) => `AC${i}`);
  const req = buildReqFromContract(baseAnalyze({ acceptance_criteria: ac }), 690);
  assert.equal(req.acceptance_criteria.length, 25);
  assert.deepEqual(req.acceptance_criteria, ac);
});

test('[analyze-contract] (3h) breaking_change / breaking_keyword_scan / breaking_undecided が非 boolean → null', () => {
  for (const k of ['breaking_change', 'breaking_keyword_scan', 'breaking_undecided']) {
    assert.equal(buildReqFromContract(baseAnalyze({ [k]: 'true' }), 690), null, `${k}: 'true'`);
    assert.equal(buildReqFromContract(baseAnalyze({ [k]: 1 }), 690), null, `${k}: 1`);
    const a = baseAnalyze(); delete a[k];
    assert.equal(buildReqFromContract(a, 690), null, `${k}: 欠落`);
  }
});

test('[analyze-contract] (3i) uncertain が string 配列でない → null', () => {
  assert.equal(buildReqFromContract(baseAnalyze({ uncertain: 'x' }), 690), null);
  assert.equal(buildReqFromContract(baseAnalyze({ uncertain: [1] }), 690), null);
  const a = baseAnalyze(); delete a.uncertain;
  assert.equal(buildReqFromContract(a, 690), null);
});

test('[analyze-contract] (3j) impl_comment_count が 0 以上の整数でない（欠落・負・小数・文字列）→ null', () => {
  const a = baseAnalyze(); delete a.impl_comment_count;
  assert.equal(buildReqFromContract(a, 690), null, '欠落');
  for (const v of [-1, 1.5, '1', null]) {
    assert.equal(buildReqFromContract(baseAnalyze({ impl_comment_count: v }), 690), null, `impl_comment_count=${JSON.stringify(v)}`);
  }
});

test('[analyze-contract] (3k) 旧い判定役の field（judge_requests / comment_conflicts）は REQ に運ばない', () => {
  const req = buildReqFromContract(baseAnalyze({ judge_requests: [{ id: 'comment-1', state_file: '/x' }], comment_conflicts: ['conflict: injected'] }), 690);
  assert.equal(Object.prototype.hasOwnProperty.call(req, 'judge_requests'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(req, 'comment_conflicts'), false);
});

// (4) optional キー
test('[analyze-contract] (4a) comment_count は非負整数のときだけ REQ に載る', () => {
  const req = buildReqFromContract(baseAnalyze({ comment_count: 'x' }), 690);
  assert.equal(Object.prototype.hasOwnProperty.call(req, 'comment_count'), false);
});

test('[analyze-contract] (4c) breaking_evidence が非 string → 空文字', () => {
  const req = buildReqFromContract(baseAnalyze({ breaking_evidence: null }), 690);
  assert.equal(req.breaking_evidence, '');
});

// (5) classifyShape との接続（REQ が triviality.mjs の入力契約を満たす）
test('[analyze-contract] (5) REQ は classifyShape の入力として動く（realized 3 / AC 2 / feat → standard、breaking → complex）', () => {
  const req = buildReqFromContract(baseAnalyze(), 690);
  assert.equal(classifyShape(req, 3).shape, 'standard');
  const breaking = buildReqFromContract(baseAnalyze({ breaking_change: true, breaking_evidence: 'e' }), 690);
  assert.equal(classifyShape(breaking, 1).shape, 'complex');
});

// (6) analyzeGateReasons: 3 条件ゲート
test('[analyze-gate] (6a) 正常系（AC 非空 / uncertain 空）→ 空配列（ゲートは引かない）', () => {
  const req = buildReqFromContract(baseAnalyze(), 690);
  assert.deepEqual(analyzeGateReasons(req), []);
});

test('[analyze-gate] (6b) AC 空 → 1 行（受け入れ基準の書き方を案内）', () => {
  const req = buildReqFromContract(baseAnalyze({ acceptance_criteria: [] }), 690);
  const reasons = analyzeGateReasons(req);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /acceptance_criteria が空/);
});

test('[analyze-gate] (6d) uncertain 非空 → 各項目が 1 行ずつ', () => {
  const req = buildReqFromContract(baseAnalyze({ uncertain: ['breaking_keyword_scan: u1', 'comment #1 by a: u2'] }), 690);
  const reasons = analyzeGateReasons(req);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /確定できない判定: breaking_keyword_scan: u1$/);
  assert.match(reasons[1], /comment #1 by a: u2$/);
});

test('[analyze-gate] (6e) AC 空と uncertain が同時 → 全部積まれる（AC 空が先頭）', () => {
  const req = buildReqFromContract(baseAnalyze({ acceptance_criteria: [], uncertain: ['u'] }), 690);
  const reasons = analyzeGateReasons(req);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /acceptance_criteria が空/);
});

test('[analyze-gate] (6e2) AC 上限超えと uncertain が同時 → 全部積まれる（上限超えが先頭）', () => {
  const ac = Array.from({ length: ACCEPTANCE_CRITERIA_MAX + 1 }, (_, i) => `AC${i}`);
  const req = buildReqFromContract(baseAnalyze({ acceptance_criteria: ac, uncertain: ['u'] }), 690);
  const reasons = analyzeGateReasons(req);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /上限/);
  assert.match(reasons[1], /確定できない判定: u$/);
});

test('[analyze-gate] (6h) 互換性が決まらない・実装役に渡す comment がある だけではゲートを引かない（後ろの役が判定する）', () => {
  const req = buildReqFromContract(baseAnalyze({ breaking_keyword_scan: true, breaking_undecided: true, impl_comment_count: 3 }), 690);
  assert.deepEqual(analyzeGateReasons(req), []);
});

test('[analyze-gate] (6g) AC 件数の上限は 20 件で、上限ちょうどは通し、上限 + 1 件は件数と上限を含む 1 行で止める', () => {
  assert.equal(ACCEPTANCE_CRITERIA_MAX, 20);
  const atMax = buildReqFromContract(baseAnalyze({ acceptance_criteria: Array.from({ length: 20 }, (_, i) => `AC${i}`) }), 690);
  assert.deepEqual(analyzeGateReasons(atMax), []);
  const over = buildReqFromContract(baseAnalyze({ acceptance_criteria: Array.from({ length: 21 }, (_, i) => `AC${i}`) }), 690);
  const reasons = analyzeGateReasons(over);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /21 件/);
  assert.match(reasons[0], /上限 20 件/);
  assert.match(reasons[0], /AC を減らすか issue を分けてから再起動せよ/);
});

test('[analyze-gate] (6f) null / undefined 入力でも throw せず AC 空として扱う', () => {
  assert.equal(analyzeGateReasons(null).length, 1);
  assert.equal(analyzeGateReasons(undefined).length, 1);
});

// (7) blockers（issue #744）: whitelist と blocked_by ゲート
const OPEN_API = { repo: 'acme/skills', number: 12, state: 'OPEN', source: 'api', url: 'https://github.com/acme/skills/issues/12' };
const CLOSED_BODY = { repo: 'other/lib', number: 5, state: 'CLOSED', source: 'body', url: 'https://github.com/other/lib/issues/5' };

test('[analyze-contract] (7a) blockers は各キーを copy して REQ に載る（未知キーは落ちる・別インスタンス）', () => {
  const analyze = baseAnalyze({ blockers: [{ ...OPEN_API, extra: 'x' }, CLOSED_BODY] });
  const req = buildReqFromContract(analyze, 744);
  assert.ok(req !== null);
  assert.deepEqual(req.blockers, [OPEN_API, CLOSED_BODY]);
  req.blockers.push(OPEN_API);
  assert.equal(analyze.blockers.length, 2);
});

test('[analyze-contract] (7b) blockers が欠落 / 非配列 / 要素不正 → null', () => {
  assert.deepEqual(BLOCKER_SOURCES, ['api', 'body']);
  const missing = baseAnalyze(); delete missing.blockers;
  assert.equal(buildReqFromContract(missing, 744), null, '欠落で null になっていない');
  for (const bad of [
    'x',
    [null],
    [{ ...OPEN_API, repo: null }],
    [{ ...OPEN_API, number: 0 }],
    [{ ...OPEN_API, number: '12' }],
    [{ ...OPEN_API, state: '' }],
    [{ ...OPEN_API, source: 'comment' }],
    [{ ...OPEN_API, url: undefined }],
  ]) {
    assert.equal(buildReqFromContract(baseAnalyze({ blockers: bad }), 744), null, `blockers=${JSON.stringify(bad)} で null になっていない`);
  }
});

test('[analyze-gate] (7c) blockedByReasons は state=OPEN の blocker だけを repo#number と URL 付きで 1 行ずつ返す', () => {
  const req = buildReqFromContract(baseAnalyze({ blockers: [OPEN_API, CLOSED_BODY, { ...CLOSED_BODY, number: 6, state: 'OPEN', url: 'https://github.com/other/lib/issues/6' }] }), 744);
  const reasons = blockedByReasons(req);
  assert.equal(reasons.length, 2);
  assert.ok(reasons[0].includes('acme/skills#12') && reasons[0].includes('https://github.com/acme/skills/issues/12') && reasons[0].includes('source=api'));
  assert.ok(reasons[1].includes('other/lib#6') && reasons[1].includes('https://github.com/other/lib/issues/6') && reasons[1].includes('source=body'));
});

test('[analyze-gate] (7d) blocker なし / closed のみ → blockedByReasons は空（ゲートは引かない）', () => {
  assert.deepEqual(blockedByReasons(buildReqFromContract(baseAnalyze(), 744)), []);
  assert.deepEqual(blockedByReasons(buildReqFromContract(baseAnalyze({ blockers: [CLOSED_BODY] }), 744)), []);
});

// (8) compatEscalationItem: 互換性が本文で決まらない run は、レビュー役が「壊さない」と確かめた（CONCERN-COMPAT が checked）
// ときだけ HOLD にしない
const compatLedger = (checked) => {
  let ledger = appendItem(makeLedger(), { id: COMPAT_CONCERN_ID, text: 'compat', dimension: 'concern', severity: 'major', source: 'concern', check: { kind: 'inspection' } }).ledger;
  if (checked) ledger = checkItem(ledger, COMPAT_CONCERN_ID, 'concern resolved: src/x.ts:1 は追加だけ');
  return ledger;
};

test('[compat] (8a) breaking_undecided でない run は何も積まない', () => {
  assert.equal(compatEscalationItem(compatLedger(false), { breaking_undecided: false }), null);
  assert.equal(compatEscalationItem(makeLedger(), null), null);
});

test('[compat] (8b) レビュー役が resolved を返した（checked）run は HOLD にしない', () => {
  assert.equal(compatEscalationItem(compatLedger(true), { breaking_undecided: true }), null);
});

test('[compat] (8c) 未 checked（壊す・判定できない・答えが無い）・concern が無い（review が走らない）run は escalate を返す（fail-closed）', () => {
  for (const ledger of [compatLedger(false), makeLedger()]) {
    const item = compatEscalationItem(ledger, { breaking_undecided: true });
    assert.ok(item, 'escalate 項目が返らない');
    assert.equal(item.escalate, true);
    assert.equal(item.escalate_reason, 'accountability');
    assert.equal(item.id, 'ESC-COMPAT');
    // 積めること（round が進んだ ledger でも escalate は受け付ける）
    const appended = appendItem({ ...ledger, round: 3 }, item);
    assert.equal(appended.accepted, true);
  }
});
