// Guard test: exec-proxy label → agentType routing (issue #323, task F2/F4。issue #636 で VM 化).
//
// Background:
//   dev-flow.js / pr-iterate.js の決定論 exec-proxy 呼び出しは capability 別に 3 agent へ
//   routing される (architecture_decisions 参照):
//     - dev-runner-haiku-ro: read-only 決定論 proxy (danger-grep / diff-hash /
//       changed-files / CI read 系など)
//     - dev-runner-haiku: write 系 proxy 専任 (worktree 作成 / test 実行 /
//       redgreen / journal / PR コメント投稿 (post-summary。issue #392 で
//       per-round post-review#i 投稿は終端 post-summary へ統合済み) など)
//     - dev-runner: 判断寄り (analyze)。pr-iterate の fix は pr-fixer
//     - CI 判定の中継（ci-check# / ci-check-lite / ci-wait-check# / ci-verify#）は hook で実 stdout に縛った stdout-relay
//
//   検証は dev-flow.js / pr-iterate.js を VM で実行し、agent() に実際に渡った
//   {label, agentType} を EXPECTED（label → agentType）と突合する。各 label に到達する
//   scenario を用意し、EXPECTED の全 label が少なくとも 1 scenario で観測されることも要求する
//   （到達しなくなった label は routing が検証されないまま残るため）。
//
// Run: npx vitest run _lib/exec-proxy-routing.test.mjs
// Full CI: bash tests/run-node-tests.sh --strict

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeDevFlowSandbox, makePrIterateSandbox, runWorkflowCapture, assertNoCrash } from './test-helpers/vm-sandbox.mjs';
import { DEV_FLOW_SCENARIOS } from './test-helpers/dev-flow-scenarios.mjs';
import { localVerifyConfigArg } from './local-verify.mjs';
import { CI_RELAY_STDOUT } from './ci-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const workflowDir = join(here, '..', '.claude', 'workflows');
const devFlowSrc = readFileSync(join(workflowDir, 'dev-flow.js'), 'utf8');
const prIterateSrc = readFileSync(join(workflowDir, 'pr-iterate.js'), 'utf8');

const RO = 'dev-flow:dev-runner-haiku-ro';
const RW = 'dev-flow:dev-runner-haiku';
const WO = 'dev-flow:dev-runner-haiku-wo';
const RUNNER = 'dev-flow:dev-runner';
// CI 判定の中継（check-ci の 1 単文）。Bash と返り値は hook が prompt の最終行と実 stdout に縛る
const STDOUT_RELAY = 'dev-flow:stdout-relay';

// label が固定文字列のものは完全一致、`#${i}` / suffix 付きのものは prefix 一致（末尾 '*'）
const EXPECTED_DEV_FLOW = {
  // read-only tier
  'diff-gate': RO,
  'diff-gate-retry': RO,
  'danger-grep': RO,
  // 敵対的 security review の対象判定（security-review-scope。読み取りのみ — 一時 index と worktree の外の一時ディレクトリ）
  'security-scope': RO,
  // local-verify を実行した tree / 最終 tree の diff hash（issue #863。exit 0 を最終 tree と突き合わせる）
  'diff-hash-local-verify#*': RO,
  'diff-hash-local-verify-final': RO,
  // 基準画像の撮影の前後の tree と、PR の差分で変わった PNG の一覧（issue #1410。読み取りのみ）
  'diff-hash-snapshot#*': RO,
  'diff-hash-snapshot-after#*': RO,
  'visual-snapshots-merge-base': RO,
  'visual-snapshots-list': RO,
  // pre-push hook の失敗を差し戻した後に未コミットの変更があるか（issue #1435。worktree-diff-hash を HEAD と比べる）
  'diff-hash-push-hook': RO,
  'merge-tier-facts': RO,
  'changed-files-final': RO,
  // Final reconcile の fix 差分 numstat
  'fix-diff-numstat': RO,
  'issue-labels': RO,
  'cross-repo-artifacts': RO,
  'ci-check-lite': STDOUT_RELAY,
  // Validate red の分類: diff のファイル一覧（read-only）と base tree での再実行（テスト実行のため write tier）
  'validate-diff#*': RO,
  'base-rerun#*': RW,
  // write tier
  'test#*': RW,
  'test#final': RW,
  // Validate の各回の pre-commit hook（hook が working tree を書き換えうる formatter のため write tier）
  'commit-hook#*': RW,
  // push が失敗した run の pre-push hook の単体実行（issue #1435）。hook は repo のコードを実行するので sandbox 内の write tier で動かす
  'push-hook-start': RW,
  'push-hook-wait-*': RW,
  'push-hook-stop': RW,
  // ci の AC のローカル実行（issue #863）。local-verify は worktree のコマンドを実行するので sandbox 内で動かす
  // （excludedCommands に登録しない）。起動形は bin/ の bare 名 `/plugin/libexec/local-verify start|wait|stop`
  'local-verify-start#*': RW,
  'local-verify-wait#*': RW,
  'local-verify-stop#*': RW,
  // 基準画像の撮影（issue #1410）。宣言コマンドは worktree のコードを実行し PNG を書くので、同じく sandbox 内の write tier で動かす
  'visual-snapshots-start#*': RW,
  'visual-snapshots-wait#*': RW,
  'visual-snapshots-stop#*': RW,
  // red→green の実証（issue #1226。redgreen-final は start の spawn）。テストを実行するので sandbox 内で動かす
  'rg-state-dir': RW,
  'redgreen-final': RW,
  'redgreen-final-wait#*': RW,
  'redgreen-final-stop': RW,
  'reconcile-sync': RW,
  'journal-log': RW,
  'journal-log-failure': RW,
  'journal-log-abort': RW,
  'post-summary': RW,
  // write-only probe
  'isolation-probe': WO,
  // PR phase: 決定論本文（pr-artifacts）の verbatim 転写 + bare 単文 git/gh（issue #642）
  'pr#*': RW,
  // Closes 行の再投入・AC checkbox 同期（write。issue #661）。Closes 有無は merge-tier-facts の closes サブ結果（issue #824）
  'closes-reinject': RW,
  'ac-checkbox-sync': RW,
  // 判断寄り（Analyze のゲート後にだけ 1 spawn。通常経路の Analyze spawn は 0。issue #690）
  'analyze-clarify#*': RUNNER,
  // 判断寄り（prerun で観測型判定が確定しない AC があるときだけ analyze ゲート通過後に 1 spawn。issue #859）
  'ac-observational#*': RUNNER,
};

const EXPECTED_PR_ITERATE = {
  'pr-meta': RO,
  // security review の対象判定は reviewer に関わらず hook で縛った中継が取る（issue #1307）
  'security-scope#*': 'dev-flow:security-codex-relay',
  'ci-check#*': STDOUT_RELAY,
  'ci-wait-check#*': STDOUT_RELAY,
  // LGTM 後の ci_verify.checks の待ち（args.ci_verify を渡した run だけ — runPrIterateCiVerify）
  'ci-verify#*': STDOUT_RELAY,
  'isolation-cleanup': RW,
  'isolation-probe': WO,
  'commit-ensure#*': RW,
  'journal-log': RW,
  'post-summary': RW,
  // pr-iterate の fix は専用 agent（maxTurns 100）
  'fix#*': 'dev-flow:pr-fixer',
};

function expectedFor(table, label) {
  if (Object.prototype.hasOwnProperty.call(table, label)) return { key: label, agentType: table[label] };
  // 固定 label を優先し、prefix は長い順に照合する（'test#final' が 'test#*' に吸われないように）
  const prefixes = Object.keys(table).filter((k) => k.endsWith('*')).sort((a, b) => b.length - a.length);
  for (const k of prefixes) {
    if (label.startsWith(k.slice(0, -1))) return { key: k, agentType: table[k] };
  }
  return null;
}

// dev-flow.js scenarios は test-helpers/dev-flow-scenarios.mjs に共有定義（tracked-agent-failure-policy と共用）

async function runDevFlowScenario(name) {
  const sc = DEV_FLOW_SCENARIOS[name];
  const { ctx, calls } = makeDevFlowSandbox({ overrides: sc.overrides ?? {}, workflow: sc.workflow, extra: sc.extra ?? {} });
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, name);
  assert.equal(error !== null, sc.expectError === true, `scenario ${name}: throw の有無が想定と異なる: ${error?.message}`);
  return calls;
}

async function runPrIterate() {
  const { ctx, calls } = makePrIterateSandbox({
    overrides: {
      'review#1': { decision: 'request_changes', issues: [{ severity: 'major', topic: 't', file: 'a.js', line: 1, description: 'd', suggestion: null }], summary: 'ng' },
      // review#2 は approve（既定 responder）→ ci_gate に到達。ci-check#2 を pending にし、
      // 待機 + 再判定を 1 spawn で行う ci-wait-check#2.2 が passed になる script 側ループを踏ませる（issue #663 / #805）。
      'ci-check#2': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] },
      'ci-wait-check#2.2': { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] },
    },
  });
  const { error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'pr-iterate');
  assert.equal(error, null, `pr-iterate run が throw した: ${error?.message}`);
  return calls;
}

// args.ci_verify を渡した run: LGTM 後に ci-verify#1.1（待たない）→ ci-verify#1.2（待つ）を踏ませる
async function runPrIterateCiVerify() {
  const { ctx, calls } = makePrIterateSandbox({
    args: { pr: 5, ci_verify: { label: 'full-ci', checks: ['e2e'], wait_ceiling_seconds: 1500 } },
    overrides: {
      'ci-verify#1.1': { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [], passed_checks: [] },
      'ci-verify#1.2': { slept: true, status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [], passed_checks: [] },
    },
  });
  const { error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'pr-iterate-ci-verify');
  assert.equal(error, null, `pr-iterate（ci_verify）run が throw した: ${error?.message}`);
  assert.deepEqual(calls.filter((c) => c.label.startsWith('ci-verify#')).map((c) => c.label), ['ci-verify#1.1', 'ci-verify#1.2']);
  return calls;
}

function assertRouting(calls, table, where) {
  const observedKeys = new Set();
  for (const c of calls) {
    const exp = expectedFor(table, c.label);
    if (!exp) continue;
    observedKeys.add(exp.key);
    assert.equal(c.agentType, exp.agentType, `${where}: label '${c.label}' は agentType '${exp.agentType}' へ routing されるべきだが '${c.agentType}'`);
  }
  return observedKeys;
}

// ---- (a)(b) dev-flow.js: 全 scenario の観測 call が EXPECTED どおりに routing され、EXPECTED の全 label が到達する ----

test('[exec-proxy-routing] dev-flow.js: 全 scenario で観測される exec-proxy label が EXPECTED の agentType へ routing される', async () => {
  const observed = new Set();
  for (const name of Object.keys(DEV_FLOW_SCENARIOS)) {
    const calls = await runDevFlowScenario(name);
    for (const k of assertRouting(calls, EXPECTED_DEV_FLOW, `dev-flow.js[${name}]`)) observed.add(k);
    // model は agentType の frontmatter で決める。dev-runner* の call に opts.model を渡さない
    const withModel = calls.filter((c) => c.agentType.startsWith('dev-flow:dev-runner') && c.opts?.model !== undefined);
    assert.deepEqual(withModel.map((c) => c.label), [], `dev-flow.js[${name}]: dev-runner* の call に opts.model がある`);
  }
  const unreached = Object.keys(EXPECTED_DEV_FLOW).filter((k) => !observed.has(k));
  assert.deepEqual(unreached, [], `dev-flow.js: EXPECTED の label が全 scenario で観測されなかった（到達 scenario を追加するか、call site 消滅なら EXPECTED から外す）: ${unreached.join(', ')}`);
});

// Guard against the 'dev-runner-haiku' → 'dev-runner-haiku-ro' prefix-match footgun:
// write-tier の観測 agentType は '-ro' で終わらない（EXPECTED の値そのものを完全一致で突合している）。
test("[exec-proxy-routing] dev-flow.js write-tier labels do NOT route to 'dev-runner-haiku-ro'", async () => {
  const calls = await runDevFlowScenario('final-reconcile');
  for (const c of calls) {
    const exp = expectedFor(EXPECTED_DEV_FLOW, c.label);
    if (exp?.agentType !== RW) continue;
    assert.ok(!c.agentType.endsWith('-ro'), `label '${c.label}' は write tier のはずだが '${c.agentType}'`);
  }
});

// local-verify の起動形: bin/ の bare 名 `local-verify` を先頭トークンにした start / wait / stop の単文（issue #863）。
// worktree の宣言コマンドを実行するので sandbox 内で動かす — excludedCommands に一致させる絶対パス・bash 前置の形にしない。
test('[exec-proxy-routing] dev-flow.js: local-verify は bare 名 `/plugin/libexec/local-verify start|wait|stop` で dev-runner-haiku から起動する', async () => {
  const calls = await runDevFlowScenario('local-verify');
  const lv = calls.filter((c) => c.label.startsWith('local-verify-'));
  assert.deepEqual(lv.map((c) => c.label), ['local-verify-start#1', 'local-verify-wait#1.1', 'local-verify-stop#1']);
  const stateDir = "'/tmp/wt/.devflow-tmp/local-verify'";
  // start は Setup 時に検証した宣言を --config-pct（クォート不要な 1 トークン）で渡す
  const configPct = localVerifyConfigArg({ command: 'pnpm test:e2e:local', db: { engine: 'postgres', version: '17' }, env: 'E2E_EXTERNAL_DATABASE_URL', timeout_seconds: 1500 });
  assert.match(configPct, /^[A-Za-z0-9._%-]+$/);
  const forms = [
    `\n/plugin/libexec/local-verify start --worktree '/tmp/wt' --state-dir ${stateDir} --wait-sec 300 --config-pct ${configPct}`,
    `\n/plugin/libexec/local-verify wait --state-dir ${stateDir} --wait-sec 480`,
    `\n/plugin/libexec/local-verify stop --state-dir ${stateDir}`,
  ];
  for (const [i, c] of lv.entries()) {
    assert.equal(c.agentType, RW, c.label);
    // 最終行がコマンドそのもの（先頭トークンが bare 名。bash / cd / 環境変数代入の前置や絶対パスを含まない）
    assert.ok(c.prompt.endsWith(forms[i]), `${c.label} の起動形が bare 名の単文でない:\n${c.prompt}`);
  }
});

// redgreen-verify の起動形: bin/ の bare 名を先頭トークンにした state-dir / start / wait / stop の単文（issue #1226）。
test('[exec-proxy-routing] dev-flow.js: redgreen-verify は bare 名 `/plugin/libexec/redgreen-verify state-dir|start|wait|stop` で dev-runner-haiku から起動する', async () => {
  const calls = await runDevFlowScenario('redgreen-stop');
  const rg = calls.filter((c) => c.label === 'rg-state-dir' || c.label.startsWith('redgreen'));
  assert.deepEqual(rg.map((c) => c.label), ['rg-state-dir', 'redgreen-final', 'redgreen-final-wait#1', 'redgreen-final-stop']);
  const stateDir = '/tmp/rg-state';
  const forms = [
    '\n/plugin/libexec/redgreen-verify state-dir',
    `\n/plugin/libexec/redgreen-verify start --state-dir ${stateDir} --base origin/main --commands /tmp/test-commands-Stub01/commands.json /tmp/wt 't.test.mjs' 'src/x.ts'`,
    `\n/plugin/libexec/redgreen-verify wait --state-dir ${stateDir} --wait-sec 450`,
    `\n/plugin/libexec/redgreen-verify stop --state-dir ${stateDir}`,
  ];
  for (const [i, c] of rg.entries()) {
    assert.equal(c.agentType, RW, c.label);
    assert.ok(c.prompt.endsWith(forms[i]), `${c.label} の起動形が bare 名の単文でない:\n${c.prompt}`);
  }
});

// Validate の差分一覧（validate-diff#i）: 差分は作業ツリーからではなく、verify-snapshot が worktree の今の状態から作る検証用の
// commit から取る（issue #1458）。worktree は HEAD と同じ tree にならないことがあり、作業ツリーを読むと、テストが走った tree
// （検証用の commit の clone）に無いファイルを diff が触ったと数える。
test('[exec-proxy-routing] dev-flow.js: validate-diff#1 は bare 名 `/plugin/libexec/verify-snapshot commit` の commit と base の二点 diff を取り、作業ツリーを読む git を渡さない', async () => {
  const calls = await runDevFlowScenario('base-failing');
  const c = calls.find((x) => x.label === 'validate-diff#1');
  assert.ok(c, `validate-diff#1 が起動されていない: ${calls.map((x) => x.label).join(', ')}`);
  assert.equal(c.agentType, RO);
  // 最後の 2 行がコマンドそのもの（先頭トークンが bare 名。2 つ目の rev は 1 つ目の stdout の commit）
  assert.ok(c.prompt.endsWith('\n/plugin/libexec/verify-snapshot commit /tmp/wt\ngit -C /tmp/wt diff --name-only origin/main <commit>'), c.prompt);
  assert.match(c.prompt, /2 つ目の <commit> は、1 つ目の stdout の commit の値/);
  const gitLines = c.prompt.split('\n').filter((l) => /^git /.test(l));
  assert.deepEqual(gitLines, ['git -C /tmp/wt diff --name-only origin/main <commit>'], '渡す git は検証用の commit との二点 diff の 1 本だけ');
  assert.doesNotMatch(c.prompt, /ls-files|status --porcelain|diff --name-only origin\/main(\n|$)/, '作業ツリーを読む形を渡している');
});

// ---- (c) pr-iterate.js routing ----

test('[exec-proxy-routing] pr-iterate.js: 観測される exec-proxy label が EXPECTED の agentType へ routing され、全 label が到達する', async () => {
  const observed = new Set([
    ...assertRouting(await runPrIterate(), EXPECTED_PR_ITERATE, 'pr-iterate.js'),
    ...assertRouting(await runPrIterateCiVerify(), EXPECTED_PR_ITERATE, 'pr-iterate.js[ci_verify]'),
  ]);
  const unreached = Object.keys(EXPECTED_PR_ITERATE).filter((k) => !observed.has(k));
  assert.deepEqual(unreached, [], `pr-iterate.js: EXPECTED の label が観測されなかった: ${unreached.join(', ')}`);
});

// ---- (c2) CI 判定の中継 5 箇所の返り値 schema ----
//
// 中継に check-ci の stdout を object に組み立て直させると、転写の揺れ（キーの追加・欠落・型の違い）で hook に拒否され、
// CI が通っていても ci_pending / ci_error で終わる。5 箇所すべてが stdout の文字列 1 フィールドの schema を渡す。
// pr-iterate の 4 箇所: review#i と並列の ci-check#i・review の後の直列（firstCiCheck。label 末尾 -serial）・
// ci-wait-check#i.k・ci-verify#i.k。review 開始時の head が 40 桁 sha の run で、並列分が head_sha を持たないと直列に起動し直す。
test('[exec-proxy-routing] stdout-relay の 5 つの起動箇所（pr-iterate の並列 ci-check / 直列 ci-check / ci-wait-check / ci-verify、dev-flow の ci-check-lite）はすべて CI_RELAY_STDOUT を schema に渡す', async () => {
  const head = 'a'.repeat(40);
  const pending = { status: 'pending', passed: 0, failed: 0, pending: 1, skipped: 0, failed_checks: [] };
  const passed = { status: 'passed', passed: 1, failed: 0, pending: 0, skipped: 0, failed_checks: [] };
  const { ctx, calls } = makePrIterateSandbox({
    args: { pr: 5, ci_verify: { label: 'full-ci', checks: ['e2e'], wait_ceiling_seconds: 1500 } },
    overrides: {
      'pr-meta': { url: 'https://github.com/acme/skills/pull/5', head_ref: 'feature/x', base_ref: 'main', cwd: '/tmp/wt', epoch: 999, head_sha: head },
      'ci-check#1': pending,
      'ci-check#1-serial': { ...pending, head_sha: head },
      'ci-wait-check#1.2': { slept: true, ...passed },
      'ci-verify#1.1': { ...pending, passed_checks: [] },
      'ci-verify#1.2': { slept: true, ...passed, passed_checks: [] },
    },
  });
  const { result, error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'pr-iterate-relay-schema');
  assert.equal(error, null, `pr-iterate run が throw した: ${error?.message}`);
  assert.equal(result?.status, 'lgtm');
  const prIterateRelays = calls.filter((c) => c.agentType === STDOUT_RELAY);
  assert.deepEqual(prIterateRelays.map((c) => c.label), ['ci-check#1', 'ci-check#1-serial', 'ci-wait-check#1.2', 'ci-verify#1.1', 'ci-verify#1.2']);

  const lite = (await runDevFlowScenario('lite')).filter((c) => c.agentType === STDOUT_RELAY);
  assert.deepEqual(lite.map((c) => c.label), ['ci-check-lite']);

  for (const c of [...prIterateRelays, ...lite]) {
    assert.equal(JSON.stringify(c.schema), JSON.stringify(CI_RELAY_STDOUT), `${c.label} の schema が CI_RELAY_STDOUT でない: ${JSON.stringify(c.schema)}`);
  }
});

// ---- (d) pr-iterate.js: no more mid-loop post-review#${i} call sites (issue #392) ----
//
// issue #392 AC-1/AC-3 consolidates PR posting to a single terminal `post-summary` call.
// review⇄fix loop を 1 往復させても per-round の post-review#i は発行されない。
test("[exec-proxy-routing] pr-iterate.js emits zero 'post-review#' calls across a review⇄fix round (issue #392 AC-1)", async () => {
  const calls = await runPrIterate();
  const postReview = calls.filter((c) => c.label.startsWith('post-review#'));
  assert.equal(postReview.length, 0, `post-review# は 0 件のはずだが ${postReview.length} 件: ${postReview.map((c) => c.label).join(', ')}`);
  assert.equal(calls.filter((c) => c.label === 'post-summary').length, 1, 'post-summary はちょうど 1 回');
});

// ---- (e) dev-runner* / dev-implementer の prompt は cd を指示しない (issue #1287) ----
//
// subagent の cwd は最初から worktree にあり、agent 定義は prompt の文言にかかわらず cd を前置しない。prompt 側に
// 「cd <wt> で作業」「先頭で cd」「cd <wt> && …」が残ると、同じ prompt・定義の cd 前置禁止と食い違う。
// dev-flow の全 scenario（nested の evaluate / finalize を含む）・pr-iterate の review⇄fix・HOLD 回収の run で
// 捕まえた呼び出しを走査する。reviewer / evaluator 系の agentType は対象外。
const NO_CD_AGENT_TYPES = new Set([RUNNER, RW, RO, WO, 'dev-flow:dev-implementer']);
const CD_INSTRUCTIONS = [/cd \S+ で作業/, /先頭で cd/, /cd \S+ &&/];

function assertNoCdInstruction(calls, where) {
  const offending = calls
    .filter((c) => NO_CD_AGENT_TYPES.has(c.agentType) && CD_INSTRUCTIONS.some((re) => re.test(String(c.prompt))))
    .map((c) => `${c.label}: ${String(c.prompt).slice(0, 120)}`);
  assert.deepEqual(offending, [], `${where}: prompt が cd を指示している`);
}

// Final reconcile で最終 tree が local-verify の exit 0 の tree と異なる → dev-flow-finalize.js が最終 tree で local-verify を再実行する
async function runLocalVerifyFinal() {
  const sc = DEV_FLOW_SCENARIOS['local-verify'];
  const { ctx, calls } = makeDevFlowSandbox({
    overrides: {
      ...sc.overrides,
      'reconcile-sync': { ok: true, head: 'a'.repeat(40) },
      'diff-hash-local-verify-final': { hash: 'BBB', empty: false },
      'local-verify-start#final': sc.overrides['local-verify-start#1'],
      'local-verify-wait#final.1': sc.overrides['local-verify-wait#1.1'],
      'local-verify-stop#final': sc.overrides['local-verify-stop#1'],
    },
    workflow: async () => ({ status: 'lgtm', iterations: 2, fixes_applied: 1 }),
    extra: sc.extra,
  });
  const { error } = await runWorkflowCapture(devFlowSrc, ctx);
  assertNoCrash(error, 'local-verify-final');
  assert.equal(error, null, `local-verify-final run が throw した: ${error?.message}`);
  assert.ok(calls.some((c) => c.label === 'local-verify-start#final'), calls.map((c) => c.label).join(', '));
  return calls;
}

// dev-flow が final_test_red で HOLD にした PR の単体回収（終端 head が HOLD 時の head と違う → hold-test-diff を起動する）
async function runPrIterateHoldRecovery() {
  const { ctx, calls } = makePrIterateSandbox({
    args: {
      pr: 5,
      nested: { caller: 'standalone', cwd: '/repo-wt/pr-5', head_ref: 'feature/x', head_sha: 'b'.repeat(40), base_ref: 'main', repo: 'acme/skills', epoch: 4242 },
      prior_devflow: { tier: 'HOLD', codes: ['final_test_red'], url: null, head_sha: 'a'.repeat(40) },
    },
  });
  const { error } = await runWorkflowCapture(prIterateSrc, ctx, '.claude/workflows/pr-iterate.js');
  assertNoCrash(error, 'pr-iterate-hold-recovery');
  assert.equal(error, null, `pr-iterate HOLD 回収 run が throw した: ${error?.message}`);
  return calls;
}

test('[exec-proxy-routing] dev-runner* / dev-implementer に渡す prompt は cd を指示しない（dev-flow 全 scenario・pr-iterate・HOLD 回収）', async () => {
  for (const name of Object.keys(DEV_FLOW_SCENARIOS)) assertNoCdInstruction(await runDevFlowScenario(name), `dev-flow.js[${name}]`);
  assertNoCdInstruction(await runLocalVerifyFinal(), 'dev-flow.js[local-verify-final]');
  assertNoCdInstruction(await runPrIterate(), 'pr-iterate.js');
  const hold = await runPrIterateHoldRecovery();
  assert.ok(hold.some((c) => c.label === 'hold-test-diff'), `hold-test-diff が起動していない: ${hold.map((c) => c.label).join(', ')}`);
  assertNoCdInstruction(hold, 'pr-iterate.js[hold-recovery]');
});

// ---- (f) verbatim-transcription guard (AC-2, issue #372) ----
//
// post-comment exec-proxy の prompt は workflow 側で確定した本文を bodySaveInstr の delimiter で
// verbatim 転写させる（agent 側の要約・判断を挟まない）。両 workflow の post-summary prompt に
// delimiter ペアと、保存先（.devflow-tmp 固定パス）を指す `-F body=@` 指示があることで観測する。
test('[exec-proxy-routing] dev-flow.js / pr-iterate.js の post-summary prompt は bodySaveInstr の delimiter で本文を verbatim 転写させる', async () => {
  const df = (await runDevFlowScenario('baseline')).find((c) => c.label === 'post-summary');
  assert.ok(df, 'dev-flow.js: post-summary が無い');
  assert.ok(df.prompt.includes('<<<DEV_FLOW_BODY_BEGIN>>>') && df.prompt.includes('<<<DEV_FLOW_BODY_END>>>'), 'dev-flow.js: post-summary prompt に DEV_FLOW_BODY delimiter が無い');
  assert.match(df.prompt, /-F body=@\/\S*\/\.devflow-tmp\/dev-flow-summary\.md/, 'dev-flow.js: post-summary prompt が保存先経由の投稿を指示していない');

  const pi = (await runPrIterate()).find((c) => c.label === 'post-summary');
  assert.ok(pi, 'pr-iterate.js: post-summary が無い');
  assert.ok(pi.prompt.includes('<<<PR_ITERATE_BODY_BEGIN>>>') && pi.prompt.includes('<<<PR_ITERATE_BODY_END>>>'), 'pr-iterate.js: post-summary prompt に PR_ITERATE_BODY delimiter が無い');
  assert.match(pi.prompt, /-F body=@\/\S*\/\.devflow-tmp\/pr-iterate-summary-\d+\.md/, 'pr-iterate.js: post-summary prompt が保存先経由の投稿を指示していない');
});
