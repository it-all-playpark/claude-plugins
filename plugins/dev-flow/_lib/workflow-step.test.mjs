// workflow-step（Workflow tool の無いセッションの実行役）のテスト。実行役は自分の場所から plugin の root を決めるので、
// 必要なディレクトリだけを写した plugin に小さな workflow を置いて動かす。
import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prIterateResponder } from './test-helpers/vm-sandbox.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HEAD = 'a'.repeat(40);
let tmp;
let plugin;
let binDir;

function step(runDir, root = plugin) {
  const r = spawnSync(join(root, 'libexec', 'workflow-step'), [runDir], {
    encoding: 'utf8', cwd: tmp, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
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
