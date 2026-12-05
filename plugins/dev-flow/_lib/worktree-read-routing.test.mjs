// _lib/worktree-read-routing.test.mjs
// 作業ツリーを読むのは `verify-snapshot` だけにする（issue #1458）。変更の判定（diff-hash・Diff triage・danger・security scope・
// dirty 判定・Validate の差分一覧・evaluator）は verify-snapshot が worktree の今の状態から作る検証用の commit を読む。
// worktree は HEAD と同じ tree にならないことがあり（取り出せないパスの残骸）、作業ツリーを直接読む判定は commit される
// tree と違うものを見る。
//
// plugins/dev-flow/ のテスト以外のファイルを走査し、作業ツリーを直接読む git の形（文字列と argv 配列）が verify-snapshot と
// 下の許可リストの外にあれば落とす。新しく作業ツリーを読む箇所を足すときは、検証用の commit から読めないかを先に確かめ、
// 読めない理由があるものだけを許可リストに理由付きで足す。
//
// Run: npx vitest run _lib/worktree-read-routing.test.mjs
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');

// 作業ツリーを読む唯一の場所（検証用の commit を作る）
const SNAPSHOT_SCRIPT = '_shared/scripts/verify-snapshot.sh';

// ---- 検出 ----
// 形: status-porcelain（`status --porcelain`）/ ls-files（`--others` `-o` `--modified` `-m` `--deleted` `-d`）/
//     add-all（`add -A`）/ diff-files / diff-worktree（`--cached` も 2 つ目の rev も無い `git diff`）

const SUBCOMMANDS = ['status', 'ls-files', 'add', 'diff-files', 'diff'];
const isShortFlag = (t, letters) => /^-[A-Za-z]+$/.test(t) && [...letters].some((c) => t.includes(c));

/** サブコマンドと引数（option と rev。`--` 以降の pathspec は含めない）から、作業ツリーを読む形の名前を返す（読まなければ null）。 */
function classify(sub, args) {
  if (sub === 'diff-files') return 'diff-files';
  if (sub === 'status') return args.some((a) => a.kind === 'opt' && /^--porcelain(=|$)/.test(a.text)) ? 'status-porcelain' : null;
  if (sub === 'ls-files') {
    return args.some((a) => a.kind === 'opt' && (['--others', '--modified', '--deleted'].includes(a.text) || isShortFlag(a.text, 'omd'))) ? 'ls-files' : null;
  }
  if (sub === 'add') return args.some((a) => a.kind === 'opt' && (a.text === '--all' || isShortFlag(a.text, 'A'))) ? 'add-all' : null;
  if (args.some((a) => a.kind === 'opt' && ['--cached', '--staged', '--no-index'].includes(a.text))) return null;
  // `A..B` / `A...B` は 1 トークンで 2 つの rev
  const revs = args.filter((a) => a.kind === 'rev').reduce((n, a) => n + (a.text.includes('..') ? 2 : 1), 0);
  return revs < 2 ? 'diff-worktree' : null;
}

const unquote = (t) => t.replace(/^['"\\]+|['"\\]+$/g, '');
// `${...}`（入れ子を含む）を 1 トークンの `$X` に畳む（式の中の括弧・backtick をコマンドの終わりと読まない）
const foldExpansions = (s) => {
  let prev;
  do { prev = s; s = s.replace(/\$\{[^{}]*\}/g, '$X'); } while (s !== prev);
  return s;
};

/** 文字列（シェル・prompt・文書）の中の `git [-C x] [-c k=v] <sub> ...` から形を拾う。 */
function stringForms(text) {
  const out = [];
  const re = /\bgit((?:[ \t]+(?:-C[ \t]+\S+|-c[ \t]+\S+|--[a-z-]+(?:=\S+)?))*)[ \t]+(status|ls-files|add|diff-files|diff)(?![\w-])([^\n]*)/g;
  for (const m of text.matchAll(re)) {
    // コマンドの終わり: パイプ・連結・コマンド置換の閉じ・backtick・文字列中の `\n`・リダイレクト・和文（地の文）
    const rest = foldExpansions(m[3]).split(/[|;)`]|&&|\\n/)[0];
    const args = [];
    let prose = false;
    for (const raw of rest.split(/\s+/).filter(Boolean)) {
      const t = unquote(raw);
      prose = /[^\x00-\x7f]/.test(t);
      // `<sha>` のような placeholder は rev、`< file` `>/dev/null` `2>&1` はリダイレクト
      if (prose || t === '--' || t === '' || /^\d*>/.test(t) || /^<([^A-Za-z]|$)/.test(t)) break;
      args.push({ kind: t.startsWith('-') ? 'opt' : 'rev', text: t });
    }
    // 引数なしで地の文が続く `git diff の出力` 等は、コマンドではなく文中の言及
    if (prose && args.length === 0) continue;
    const form = classify(m[2], args);
    if (form) out.push(form);
  }
  return out;
}

/** argv 配列（`['diff', ...]` / `['git', '-C', dir, 'status', ...]`）から形を拾う。入れ子の配列は見ない。 */
function argvForms(text) {
  const out = [];
  for (const m of text.matchAll(/\[([^\[\]]*)\]/g)) {
    const els = m[1].split(',').map((e) => e.trim()).filter(Boolean);
    const lit = (e) => (/^(['"`]).*\1$/s.test(e) ? e.slice(1, -1) : null);
    const at = els.findIndex((e) => SUBCOMMANDS.includes(lit(e)));
    if (at < 0) continue;
    // サブコマンドの前に置けるのは 'git' と global option とその値だけ（列挙の配列 `['log', 'status']` 等を git の argv と読まない）
    if (!els.slice(0, at).every((e, i, pre) => lit(e) === 'git' || /^-/.test(lit(e) ?? '') || /^-[Cc]$/.test(lit(pre[i - 1] ?? '') ?? ''))) continue;
    const args = [];
    for (const e of els.slice(at + 1)) {
      const s = lit(e);
      if (s === '--') break;
      if (e.startsWith('...')) continue; // 定数の展開（option の束）
      args.push({ kind: s != null && s.startsWith('-') ? 'opt' : 'rev', text: s ?? e });
    }
    const form = classify(lit(els[at]), args);
    if (form) out.push(form);
  }
  return out;
}

const formsIn = (text) => [...new Set([...stringForms(text), ...argvForms(text)])].sort();

/**
 * files（相対パス → 中身）のうち、verify-snapshot と許可リストの外で作業ツリーを読む形を持つものを `<path>: <form>` で返す。
 * 許可リストに載っているのに当たらなくなった形も返す（直した箇所の許可を残さない）。
 */
function violations(files, allowlist) {
  const out = [];
  for (const [path, text] of files) {
    if (path === SNAPSHOT_SCRIPT) continue;
    const found = formsIn(text);
    const allowed = allowlist[path]?.forms ?? [];
    for (const f of found) if (!allowed.includes(f)) out.push(`${path}: ${f}`);
    for (const f of allowed) if (!found.includes(f)) out.push(`${path}: ${f}（許可リストに残っているが、もう当たらない）`);
  }
  for (const path of Object.keys(allowlist)) if (!files.has(path)) out.push(`${path}: 許可リストのファイルが無い`);
  return out;
}

// ---- 許可リスト（作業ツリーを直接読んでよい箇所と、検証用の commit から読まない理由） ----

const STAGE = 'PR に入れる変更を実 index に stage する（判定ではない。検証用の commit はこの stage と同じ規則で作る）';
const STAGE_TEXT = 'stage のコマンド（PR_STAGE_COMMANDS・回収コマンド）を prompt・文書に書く（判定ではない）';
const CLONE = '検証用の commit を取り出した clone の中で走る（clone の作業ツリーは検証用の commit の tree）';
const VISUAL = '基準画像の PNG の判定。撮影コマンドが書いた PNG を、stage する前に作業ツリーから列挙する';
const PRERUN = 'prerun の dirty 判定。run の開始前に、利用者の未コミットの変更を上書きしないかを作業ツリーで確かめる';
const CHECKOUT = 'worktree_switch。ブランチの付け替えで作業中の変更・削除を失わないかを作業ツリーで確かめる';
const DELTA = 'fix delta の `git diff ${range}`。range は `<A>..<B>`（commit 済みの 2 つの rev）で、作業ツリーを読まない';
const SUMMARY = '終端サマリーに載せる手動確認のコマンド文。2 つの tree（Evaluate 時点と PR 時点の diff-hash）を文字列の連結で渡す';
const MENTION = '引数の無い `git diff` は文中の言及（実行するコマンドは 2 つの rev を渡す形で書いてある）';
const inline = (reason, lib) => `${reason}（${lib} の inline）`;

const ALLOWLIST = {
  '_shared/scripts/pre-commit-hook.sh': { forms: ['add-all'], reason: 'pre-commit hook に渡す stage 内容を PR phase と同じ規則で一時 index に作る。hook は作業ツリーを書き換えうるので、検証用の commit ではなく hook が走る worktree の stage が要る' },
  '_shared/scripts/run-tests.sh': { forms: ['diff-worktree'], reason: CLONE },
  '_shared/scripts/redgreen-verify.sh': { forms: ['diff-worktree', 'ls-files'], reason: CLONE },
  '_shared/scripts/cross-repo-artifacts.sh': { forms: ['status-porcelain'], reason: '別 repo の成果物の dirty 検証。その repo には検証用の commit を作らない（refs・object を書かない）' },
  '_shared/scripts/pr-iterate-prerun.sh': { forms: ['status-porcelain'], reason: PRERUN },
  'dev-flow/scripts/prerun.sh': { forms: ['status-porcelain'], reason: PRERUN },
  '_shared/scripts/worktree-checkout.sh': { forms: ['add-all', 'ls-files'], reason: CHECKOUT },
  '_lib/visual-snapshots.mjs': { forms: ['ls-files'], reason: VISUAL },
  '_lib/pr-artifacts.mjs': { forms: ['add-all'], reason: STAGE },
  '_lib/pre-commit-hook.mjs': { forms: ['add-all'], reason: STAGE_TEXT },
  '_lib/cross-repo-gate.mjs': { forms: ['add-all'], reason: STAGE_TEXT },
  '_lib/review-delta.mjs': { forms: ['diff-worktree'], reason: DELTA },
  '_lib/devflow-summary-format.mjs': { forms: ['diff-worktree'], reason: SUMMARY },
  '.claude/workflows/dev-flow.js': { forms: ['add-all'], reason: inline(STAGE, '_lib/pr-artifacts.mjs・_lib/pre-commit-hook.mjs・_lib/cross-repo-gate.mjs') },
  '.claude/workflows/dev-flow-evaluate.js': { forms: ['add-all'], reason: inline(STAGE_TEXT, '_lib/pre-commit-hook.mjs') },
  '.claude/workflows/dev-flow-finalize.js': { forms: ['diff-worktree'], reason: inline(SUMMARY, '_lib/devflow-summary-format.mjs') },
  '.claude/workflows/pr-iterate.js': { forms: ['diff-worktree', 'ls-files'], reason: inline(`${DELTA} / ${VISUAL}`, '_lib/review-delta.mjs・_lib/visual-snapshots.mjs') },
  'agents/pr-reviewer.md': { forms: ['diff-worktree'], reason: MENTION },
  'pr-iterate/SKILL.md': { forms: ['diff-worktree'], reason: MENTION },
  'agents/dev-runner-haiku.md': { forms: ['add-all'], reason: STAGE_TEXT },
  'dev-flow/SKILL.md': { forms: ['add-all'], reason: STAGE_TEXT },
};

function listFiles(dir, out = new Map()) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    const rel = relative(pluginRoot, abs).split('\\').join('/');
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git' || rel === '_lib/test-helpers') continue;
      listFiles(abs, out);
    } else if (ent.isFile() && !/\.(test\.mjs|bats|png|jpg|gif|ico)$/.test(ent.name)) {
      out.set(rel, readFileSync(abs, 'utf8'));
    }
  }
  return out;
}

// ---- fixture: 各形を文字列と argv 配列で 1 つずつ ----

const FIXTURES = {
  'status-porcelain': ['git -C "$wt" status --porcelain --untracked-files=all', "spawnSync('git', ['status', '--porcelain'])"],
  'ls-files': ['git ls-files --others --exclude-standard', "git(['ls-files', '-m'])"],
  'add-all': ['GIT_INDEX_FILE="$tmp" git -C "$wt" add -A', "git(['add', '-A'], env)"],
  'diff-files': ['git diff-files --quiet', "git(['diff-files', '--name-only'])"],
  'diff-worktree': ['git -C "$wt" diff --name-only "$MB"', "git(['diff', ...DIFF_ARGS, mergeBase])"],
};

test('[worktree-read] 作業ツリーを読む形（文字列・argv 配列）を 1 つずつ含む fixture は、許可リストの外で検出されて落ちる', () => {
  for (const [form, [str, argv]] of Object.entries(FIXTURES)) {
    assert.deepEqual(violations(new Map([['_shared/scripts/x.sh', `out="$(${str})"\n`]]), {}), [`_shared/scripts/x.sh: ${form}`], `文字列: ${str}`);
    assert.deepEqual(violations(new Map([['_lib/scripts/x.mjs', `const r = ${argv}\n`]]), {}), [`_lib/scripts/x.mjs: ${form}`], `argv 配列: ${argv}`);
  }
  // ls-files の残りの flag と、短い flag の束
  for (const flag of ['-o', '--modified', '--deleted', '-d', '-co']) {
    assert.deepEqual(formsIn(`git ls-files ${flag}`), ['ls-files'], flag);
    assert.deepEqual(formsIn(`['ls-files', '${flag}']`), ['ls-files'], flag);
  }
  // prompt の文（テンプレート文字列）に書いた形も拾う
  assert.deepEqual(formsIn('+ `git -C ${wt} ls-files --others --exclude-standard`\n+ `git -C ${wt} diff --name-only origin/${base}\\n`'), ['diff-worktree', 'ls-files']);
});

test('[worktree-read] verify-snapshot と許可リストに載せた形は落ちず、載せていない形・当たらなくなった許可は落ちる', () => {
  const body = `${FIXTURES['add-all'][0]}\n${FIXTURES['ls-files'][0]}\n`;
  assert.deepEqual(violations(new Map([[SNAPSHOT_SCRIPT, body]]), {}), []);
  assert.deepEqual(violations(new Map([['a.sh', body]]), { 'a.sh': { forms: ['add-all', 'ls-files'], reason: 'r' } }), []);
  assert.deepEqual(violations(new Map([['a.sh', body]]), { 'a.sh': { forms: ['add-all'], reason: 'r' } }), ['a.sh: ls-files']);
  assert.deepEqual(violations(new Map([['a.sh', 'echo hi\n']]), { 'a.sh': { forms: ['add-all'], reason: 'r' } }), ['a.sh: add-all（許可リストに残っているが、もう当たらない）']);
});

test('[worktree-read] commit・index だけを読む形（2 つの rev の diff・--cached・ls-files -s・ls-tree・パスを指定した add）は検出しない', () => {
  for (const s of [
    'git -C "$wt" diff --name-only -M HEAD "$snapshot"',
    'git diff --numstat "${BASE}...HEAD" -- "$file"',
    'git diff --cached --name-status --no-renames HEAD',
    'git ls-files -s',
    'git ls-files --error-unmatch -- "$1"',
    'git ls-tree -r --name-only HEAD',
    "git --literal-pathspecs add --ignore-removal -- 'a.ts'",
    'git status',
    "git(['diff', ...DIFF_ARGS, from, to])",
    "['diff', '--cached', '--name-status', '--no-renames', 'HEAD']",
    "git(['diff', '--shortstat', `${a}..${b}`])",
    "required: ['status', 'diff']",
  ]) assert.deepEqual(formsIn(s), [], s);
});

test('[worktree-read] plugins/dev-flow/ のテスト以外のファイルは、verify-snapshot と許可リストの外で作業ツリーを直接読まない', () => {
  for (const [path, entry] of Object.entries(ALLOWLIST)) {
    assert.ok(typeof entry.reason === 'string' && entry.reason.length >= 10, `${path}: 許可リストに理由が無い`);
  }
  const files = listFiles(pluginRoot);
  assert.ok(files.has(SNAPSHOT_SCRIPT) && files.size > 100, `走査対象が少ない（${files.size} 件）`);
  assert.deepEqual(violations(files, ALLOWLIST), [], '作業ツリーを直接読む形がある。検証用の commit（verify-snapshot commit）から読むか、読めない理由を許可リストに足す');
});
