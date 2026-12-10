#!/usr/bin/env node
// security-boundary-canary — security review の境界（plugins/dev-flow/_lib/security-review.mjs の SECURITY_REVIEW_BOUNDARY）を
// 変えたときに、境界を引き直すきっかけになった指摘と、境界の内側に残す攻撃の対照（security-boundary-canary.cases.mjs）を
// 本物の判定役（agents/security-judge.md と securityJudgePrompt）に通し、期待どおりに分けるかを見る。
//
// 使い方（repo root で。この checkout の dev-flow plugin を --plugin-dir で読むので、変更中の境界をそのまま試せる）:
//   node tools/security-boundary-canary.mjs              # 全 case
//   node tools/security-boundary-canary.mjs --case <id>  # 1 case（繰り返し可）
//
// 判定は LLM なので CI には入れない。結果は case ごとに ok / fail / error を出し、全件 ok なら exit 0、fail があれば 1、
// 判定役を起動できない・返り値が読めない case があれば 2。
//
// case ごとに、本番の pr-iterate と同じ名前の形（dev-flow-security-review-XXXXXX）の一時ディレクトリに pr.diff を置き、
// 判定役の cwd はそれと別の空の一時ディレクトリにする（read-scope hook は diff の保存先が cwd の配下にあると読ませない）。
// model・effort は agents/security-judge.md の frontmatter の値を渡す（本番の判定と同じモデルで測る）。

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applySecurityJudgment, securityJudgePrompt,
} from '../plugins/dev-flow/_lib/security-review.mjs';
import { CASES } from './security-boundary-canary.cases.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PLUGIN_DIR = join(REPO_ROOT, 'plugins/dev-flow');
// dev-flow は playpark-core に依存する（.claude-plugin/plugin.json の dependencies）。依存を読まないと dev-flow の agent が解決されない
const CORE_PLUGIN_DIR = join(REPO_ROOT, 'plugins/playpark-core');
const JUDGE_AGENT = 'dev-flow:security-judge';
const DISALLOWED_TOOLS = 'Bash,Edit,Write,NotebookEdit,Glob,WebFetch,WebSearch,Agent,Task';
const HEAD_SHA = 'c0ffee0000000000000000000000000000000000';
const CONCURRENCY = 3;

// agents/security-judge.md の frontmatter から model と effort を取る。無ければ明示 error（既定のモデルで黙って測らない）。
export function judgeModelOf(agentMd) {
  const fm = agentMd.split('---')[1] ?? '';
  const model = fm.match(/^model:\s*(\S+)\s*$/m)?.[1];
  const effort = fm.match(/^effort:\s*(\S+)\s*$/m)?.[1];
  if (!model || !effort) throw new Error('agents/security-judge.md の frontmatter に model / effort が無い');
  return { model, effort };
}

// case の形を確かめる。崩れた case は判定役に渡さず error にする。
export function caseErrors(cases) {
  const errors = [];
  const ids = new Set();
  for (const c of cases) {
    if (typeof c.id !== 'string' || !/^[a-z0-9-]+$/.test(c.id)) errors.push(`id が kebab-case でない: ${c.id}`);
    if (ids.has(c.id)) errors.push(`id が重複: ${c.id}`);
    ids.add(c.id);
    if (typeof c.source !== 'string' || c.source === '') errors.push(`${c.id}: source が無い`);
    if (typeof c.diff !== 'string' || !c.diff.startsWith('diff --git ')) errors.push(`${c.id}: diff が diff --git で始まらない`);
    if (!Array.isArray(c.findings) || c.findings.length === 0) errors.push(`${c.id}: findings が無い`);
    for (const f of c.findings ?? []) {
      if (!['critical', 'major'].includes(f.severity)) errors.push(`${c.id}: severity は critical / major だけ（判定役が受け取るのはその 2 つ）`);
      if (!['pass', 'block'].includes(f.expect)) errors.push(`${c.id}: expect は pass / block`);
      for (const k of ['topic', 'file', 'description']) if (typeof f[k] !== 'string' || f[k] === '') errors.push(`${c.id}: ${k} が無い`);
    }
  }
  return errors;
}

// 判定役の返り値を本番と同じ applySecurityJudgment に通し、指摘ごとに期待（pass = gate を止めない / block = 止める）と比べる。
export function evaluateCase(c, judged) {
  const { real } = applySecurityJudgment(c.findings, judged);
  const verdicts = new Map((Array.isArray(judged?.judgments) ? judged.judgments : []).map((j) => [j.id, j.verdict]));
  const findings = c.findings.map((f, i) => {
    const blocked = real.includes(f);
    return { id: `J${i + 1}`, topic: f.topic, expect: f.expect, verdict: verdicts.get(`J${i + 1}`) ?? null, blocked, ok: blocked === (f.expect === 'block') };
  });
  return { status: findings.every((f) => f.ok) ? 'ok' : 'fail', findings };
}

// 判定役の最後の発言から判定の JSON を取る。--agent で起動した session には --json-schema が効かず（structured_output が空）、
// 判定役は prompt の Output format どおり最後に JSON を書く。最後の ```json 区間か、発言全体が JSON ならそれを読む。
// 形は evaluateCase の applySecurityJudgment が SECURITY_JUDGE_SCHEMA で厳密に確かめる（合わなければ全件 real）。
export function judgmentOf(result) {
  if (typeof result !== 'string') return null;
  const blocks = [...result.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  const text = blocks.length > 0 ? blocks[blocks.length - 1] : result.trim();
  try { return JSON.parse(text); } catch { return null; }
}

export function judgeArgs({ prompt, model, effort, reviewDir }) {
  return ['-p', prompt,
    '--plugin-dir', PLUGIN_DIR,
    '--plugin-dir', CORE_PLUGIN_DIR,
    '--agent', JUDGE_AGENT,
    '--model', model,
    '--effort', effort,
    // tool は agent の frontmatter（Read, Grep）が絞り、ここでは書き込み・実行・外部取得の tool を明示で禁じる
    '--disallowedTools', DISALLOWED_TOOLS,
    '--add-dir', reviewDir,
    '--output-format', 'json',
    '--no-session-persistence'];
}

function runClaude(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function runCase(c, { model, effort }) {
  const reviewDir = mkdtempSync(join(tmpdir(), 'dev-flow-security-review-'));
  const cwd = mkdtempSync(join(tmpdir(), 'dev-flow-security-canary-cwd-'));
  try {
    const diffPath = join(reviewDir, 'pr.diff');
    writeFileSync(diffPath, c.diff);
    const prompt = securityJudgePrompt({ pr: 1, reviewDir, diffPath, headSha: HEAD_SHA, worktree: cwd, blocking: c.findings });
    const res = await runClaude(judgeArgs({ prompt, model, effort, reviewDir }), cwd);
    let parsed = null;
    try { parsed = JSON.parse(res.out); } catch { parsed = null; }
    const judged = judgmentOf(parsed?.result);
    if (res.code !== 0 || parsed?.is_error !== false || judged === null) {
      const why = parsed
        ? `判定が読めない（is_error=${parsed.is_error} subtype=${parsed.subtype} result=${String(parsed.result ?? '').slice(-300)}）`
        : (res.err || res.out).slice(0, 300);
      return { id: c.id, status: 'error', detail: `claude exit=${res.code}: ${why}` };
    }
    return { id: c.id, ...evaluateCase(c, judged) };
  } finally {
    rmSync(reviewDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function main(argv) {
  const only = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--case' && argv[i + 1]) only.push(argv[++i]);
    else throw new Error(`不明な引数: ${argv[i]}（--case <id> だけ受け付ける）`);
  }
  const errors = caseErrors(CASES);
  if (errors.length > 0) throw new Error(`case が壊れている:\n${errors.join('\n')}`);
  const unknown = only.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length > 0) throw new Error(`無い case: ${unknown.join(', ')}`);
  const targets = only.length > 0 ? CASES.filter((c) => only.includes(c.id)) : CASES;
  const judgeModel = judgeModelOf(readFileSync(join(PLUGIN_DIR, 'agents/security-judge.md'), 'utf8'));

  const results = [];
  const queue = [...targets];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const c = queue.shift();
      const r = await runCase(c, judgeModel);
      results.push(r);
      const detail = r.status === 'error' ? r.detail : r.findings.map((f) => `${f.id} expect=${f.expect} verdict=${f.verdict} blocked=${f.blocked}`).join(' / ');
      process.stdout.write(`${r.status.padEnd(5)} ${c.id} — ${detail}\n`);
    }
  }));
  const count = (s) => results.filter((r) => r.status === s).length;
  process.stdout.write(`\nok ${count('ok')} / fail ${count('fail')} / error ${count('error')}（${targets.length} case、判定役 ${judgeModel.model} / ${judgeModel.effort}）\n`);
  return count('error') > 0 ? 2 : count('fail') > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  });
}
