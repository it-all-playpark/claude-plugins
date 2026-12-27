// workflow-step（Workflow tool の無いセッションの実行役）のテスト。実行役は自分の場所から plugin の root を決めるので、
// 必要なディレクトリだけを写した plugin に小さな workflow を置いて動かす。
import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devFlowArgs, devFlowResponder, prIterateResponder, reviewJudgementStub } from './test-helpers/vm-sandbox.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HEAD = 'a'.repeat(40);
let tmp;
let plugin;
let binDir;

function step(runDir, root = plugin, cwd = tmp) {
  const r = spawnSync(join(root, 'libexec', 'workflow-step'), [runDir], {
    encoding: 'utf8', cwd, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function newRun(name, args) {
  const dir = mkdtempSync(join(tmp, 'run-'));
  writeFileSync(join(dir, 'input.json'), JSON.stringify({ name, args }));
  return dir;
}
function defineWorkflow(name, body) {
  writeFileSync(join(plugin, '.claude', 'workflows', `${name}.js`), `export const meta = {\n  name: '${name}',\n}\n${body}\n`);
  return `dev-flow:${name}`;
}
const answer = (call, value) => writeFileSync(call.result_file, typeof value === 'string' ? value : JSON.stringify(value));

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'workflow-step-'));
  plugin = join(tmp, 'plugin');
  binDir = join(tmp, 'bin');
  for (const d of ['_lib', 'hooks', 'libexec']) cpSync(join(ROOT, d), join(plugin, d), { recursive: true });
  mkdirSync(join(plugin, '.claude', 'workflows'), { recursive: true });
  mkdirSync(binDir);
  // 実物の GitHub には出ない
  writeFileSync(join(binDir, 'gh'), `#!/bin/sh\necho "$@" >> "${join(tmp, 'gh.log')}"\ncase "$*" in *"pulls/5 "*) echo '{"baseRefName":"main","headRefOid":"${HEAD}"}';; *) exit 1;; esac\n`);
  chmodSync(join(binDir, 'gh'), 0o755);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('並列の agent をまとめて出し、結果がそろうと先へ進んで返り値を出す', () => {
  const dir = newRun(defineWorkflow('par', `
    const got = await parallel([() => agent('p1', { label: 'a#1', agentType: 'dev-flow:x' }), () => agent('p2', { label: 'b#1', agentType: 'dev-flow:y' }), async () => { throw new Error('x') }])
    log('並列が済んだ')
    const last = await agent('p3 ' + got[0], { label: 'c', agentType: 'dev-flow:x' })
    return { got, last, n: args.n }`), { n: 3 });
  const first = step(dir);
  assert.deepEqual(first.calls.map((c) => [c.label, c.agent_type]), [['a#1', 'dev-flow:x'], ['b#1', 'dev-flow:y']]);
  assert.equal(readFileSync(first.calls[0].prompt_file, 'utf8'), 'p1');
  answer(first.calls[0], '"one"');
  assert.deepEqual(step(dir).calls.map((c) => c.label), ['b#1'], '結果の無い方だけをもう一度出す');
  answer(first.calls[1], 'null');
  const second = step(dir);
  assert.deepEqual(second.calls.map((c) => c.label), ['c']);
  answer(second.calls[0], '"end"');
  assert.deepEqual(step(dir), { status: 'done', result: { got: ['one', null, null], last: 'end', n: 3 } });
  assert.equal(readFileSync(join(dir, 'log.txt'), 'utf8'), '並列が済んだ\n');
});

test('同じ prompt の 2 回目の呼び出しに 1 回目の結果を使い回さない', () => {
  const dir = newRun(defineWorkflow('twice', `
    const o = { label: 's', agentType: 'dev-flow:x' }
    return [await agent('same', o), await agent('same', o)]`), {});
  answer(step(dir).calls[0], '1');
  answer(step(dir).calls[0], '2');
  assert.deepEqual(step(dir).result, [1, 2]);
});

test('agent() に渡した model だけを calls に載せる', () => {
  const dir = newRun(defineWorkflow('model', `
    return await parallel([() => agent('p1', { label: 'a', agentType: 'dev-flow:x', model: 'sonnet' }), () => agent('p2', { label: 'b', agentType: 'dev-flow:x' })])`), {});
  const { calls } = step(dir);
  assert.equal(calls[0].model, 'sonnet');
  assert.equal(Object.hasOwn(calls[1], 'model'), false);
});

test('渡された worktree の外で起動すると、中継も agent も起動せずに入るべき worktree を書いて止まる', () => {
  const wt = join(tmp, 'wt');
  const link = join(tmp, 'wt-link');
  const sub = join(wt, 'sub');
  const sibling = join(tmp, 'wt-other');
  for (const d of [sub, sibling]) mkdirSync(d, { recursive: true });
  symlinkSync(wt, link);
  const name = defineWorkflow('cwd', `
    await agent("実行せよ:\\ngh api repos/acme/skills/pulls/5 --jq '{baseRefName: .base.ref, headRefOid: .head.sha}'", { agentType: 'dev-flow:security-codex-relay', label: 'r' })
    return await agent('p', { label: 'a', agentType: 'dev-flow:x' })`);
  const ghLog = join(tmp, 'gh.log');
  for (const args of [{ setup: { worktree: wt } }, { nested: { cwd: wt } }, { setup: { worktree: link } }]) {
    const given = args.setup?.worktree ?? args.nested.cwd;
    for (const outside of [tmp, sibling]) {
      rmSync(ghLog, { force: true });
      const out = step(newRun(name, args), plugin, outside);
      assert.deepEqual(Object.keys(out), ['status', 'error']);
      assert.equal(out.status, 'error');
      assert.ok(out.error.includes(`${given} に入って`), out.error);
      assert.equal(existsSync(ghLog), false, '中継を実行しない');
    }
    for (const inside of [wt, link, sub]) {
      assert.equal(step(newRun(name, args), plugin, inside).status, 'agents', `${given} ← ${inside}`);
      assert.equal(existsSync(ghLog), true);
    }
  }
  assert.equal(step(newRun(name, {}), plugin, sibling).status, 'agents', '値の無い workflow は cwd を問わない');
  assert.equal(step(newRun(name, { setup: { worktree: join(tmp, 'nai') } })).status, 'error', '無い worktree は中とみなさない');
});

test('schema に合わない結果は理由つきで差し戻し、上限を超えたら Workflow tool と同じ文言で throw する', () => {
  const dir = newRun(defineWorkflow('schema', `
    try { return await agent('p', { label: 's', agentType: 'dev-flow:x', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } }) }
    catch (e) { return String(e.message) }`), {});
  let out = step(dir);
  assert.match(readFileSync(out.calls[0].prompt_file, 'utf8'), /JSON Schema に合う JSON 1 個だけ/);
  for (const bad of ['{"ok":"yes"}', '{', '{}']) {
    answer(out.calls[0], bad);
    out = step(dir);
    assert.equal(out.calls[0].errors.length, 1);
  }
  answer(out.calls[0], '{}');
  assert.match(step(dir).result, /StructuredOutput retry cap/);
});

test('中継の agent は LLM に渡さず、hook が通す形のコマンドだけを自分で実行する', () => {
  const dir = newRun(defineWorkflow('relay', `
    const o = { agentType: 'dev-flow:security-codex-relay' }
    const get = (path, label) => agent("実行せよ:\\ngh api repos/acme/skills/" + path, { ...o, label })
    return {
      ok: await get("pulls/5 --jq '{baseRefName: .base.ref, headRefOid: .head.sha}'", 'ok'),
      injected: await get("git/ref/heads/x;touch \${PWNED} --jq '{baseRefOid: .object.sha}'", 'injected'),
      write: await get("pulls/5/merge -X PUT", 'write'),
      ci: await agent("実行せよ:\\ntouch pwned", { agentType: 'dev-flow:stdout-relay', label: 'ci' }),
    }`), {});
  rmSync(join(tmp, 'gh.log'), { force: true });
  assert.deepEqual(step(dir), { status: 'done', result: { ok: { baseRefName: 'main', headRefOid: HEAD }, injected: null, write: null, ci: { stdout: '' } } });
  assert.equal(readFileSync(join(tmp, 'gh.log'), 'utf8').trim().split('\n').length, 1, 'gh は許した 1 回だけ');
  assert.equal(existsSync(join(tmp, 'pwned')), false);
});

test('schema に合わない中継の値は、初回も再生でも null になる', () => {
  const dir = newRun(defineWorkflow('relay-schema', `
    const got = await agent("実行せよ:\\ngh api repos/acme/skills/pulls/5 --jq '{baseRefName: .base.ref, headRefOid: .head.sha}'", {
      agentType: 'dev-flow:security-codex-relay', label: 'r', schema: { type: 'object', required: ['nai'], properties: { nai: { type: 'string' } } } })
    return [got, await agent('p', { agentType: 'dev-flow:x', label: 'x' })]`), {});
  answer(step(dir).calls[0], '1');
  for (let i = 0; i < 2; i += 1) assert.deepEqual(step(dir), { status: 'done', result: [null, 1] });
});

test('workflow() は子を同じ実行役で動かし、2 段目は throw する', () => {
  defineWorkflow('child', `const v = await agent('c', { label: 'c', agentType: 'dev-flow:x' })
    try { await workflow('dev-flow:child', {}) } catch (e) { return [args.k, v, e.message.includes('ネスト')] }`);
  const dir = newRun(defineWorkflow('parent', `return await workflow('dev-flow:child', { k: 'v' })`), {});
  answer(step(dir).calls[0], '7');
  assert.deepEqual(step(dir).result, ['v', 7, true]);
});

test('workflow の throw と未知の workflow は status:error', () => {
  assert.deepEqual(step(newRun(defineWorkflow('boom', `throw new Error('だめ')`), {})), { status: 'error', error: 'だめ' });
  assert.equal(step(newRun('dev-flow:nai', {})).status, 'error');
});

test('実物の pr-iterate-run を書き換えずに終端まで動かせる', () => {
  const dir = newRun('dev-flow:pr-iterate-run', {
    pr: 5, plugin_root: ROOT,
    nested: { caller: 'standalone', cwd: tmp, head_ref: 'feature/x', head_sha: HEAD, base_ref: 'main', repo: 'acme/skills', epoch: 999 },
  });
  const respond = prIterateResponder({}, null, { initialHead: HEAD });
  const labels = [];
  let out;
  for (let i = 0; i < 40; i += 1) {
    out = step(dir, ROOT);
    if (out.status !== 'agents') break;
    for (const c of out.calls) {
      assert.equal(c.errors, undefined, `${c.label}: ${c.errors}`);
      assert.doesNotMatch(c.agent_type, /relay/);
      labels.push(c.label);
      answer(c, respond({ label: c.label, agentType: c.agent_type, prompt: readFileSync(c.prompt_file, 'utf8') }) ?? null);
    }
  }
  assert.equal(out.status, 'done', JSON.stringify(out));
  // gh の stub は CI と base の tip を返さないので、LGTM にならずに終わる（中継の失敗を成功にしない）
  assert.notEqual(out.result.status, 'lgtm');
  assert.ok(labels.includes('isolation-probe') && labels.includes('review#1') && labels.includes('post-summary'), labels.join(','));
}, 120_000);

test('実物の dev-flow-run を書き換えずに、工程の workflow を含めて終端まで動かせる', () => {
  const args = { ...devFlowArgs(1, { worktree: tmp }), plugin_root: ROOT };
  const dir = newRun('dev-flow:dev-flow-run', args);
  const { ac_results } = reviewJudgementStub({ acceptance_criteria: args.setup.analyze.acceptance_criteria });
  const devFlow = devFlowResponder({
    'danger-grep': { ...devFlowResponder()({ label: 'danger-grep' }), lines: null },
    'pr#1': { pr_url: 'https://github.com/acme/skills/pull/5', pr_number: 5, committed: true },
  });
  const prIterate = prIterateResponder({
    'review#1': { decision: 'approve', issues: [], summary: 'ok', ac_results },
  }, null, { initialHead: HEAD });
  const labels = [];
  let out;
  for (let i = 0; i < 60; i += 1) {
    out = step(dir, ROOT);
    if (out.status !== 'agents') break;
    for (const c of out.calls) {
      assert.equal(c.errors, undefined, `${c.label}: ${c.errors}`);
      labels.push(c.label);
      const call = { label: c.label, agentType: c.agent_type, prompt: readFileSync(c.prompt_file, 'utf8') };
      answer(c, devFlow(call) ?? prIterate(call) ?? null);
    }
  }
  assert.equal(out.status, 'done', JSON.stringify(out));
  assert.equal(out.result.pr_number, 5);
  // 工程の workflow がそれぞれ agent を起動している（テストコマンドの決定・evaluate・pr-iterate・finalize）
  for (const label of ['resolve-test-commands', 'impl:serial:issue-1', 'danger-grep', 'pr#1', 'review#1', 'merge-tier-facts', 'post-summary']) {
    assert.ok(labels.includes(label), `${label}: ${labels.join(',')}`);
  }
  // gh の stub は CI と base の tip を返さないので、LGTM にも merge 可にもならない（中継の失敗を成功にしない）
  assert.notEqual(out.result.iterate_status, 'lgtm');
  assert.equal(out.result.merge_tier, 'HOLD');
}, 240_000);
