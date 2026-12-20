// _lib/devflow-docs-counts.test.mjs
// issue #697: README / agent 定義に書かれた数・役割が実装とずれないことを pin する。
// 期待値は実装（dev-flow.js の meta.phases・agents/ の実体・workflow の agentType 実呼び出し）から導出する。
//
// Run: npx vitest run _lib/devflow-docs-counts.test.mjs
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(pluginRoot, '..', '..');

const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
const devFlowSrc = readFileSync(join(pluginRoot, '.claude/workflows/dev-flow.js'), 'utf8');
const evaluateSrc = readFileSync(join(pluginRoot, '.claude/workflows/dev-flow-evaluate.js'), 'utf8');
const finalizeSrc = readFileSync(join(pluginRoot, '.claude/workflows/dev-flow-finalize.js'), 'utf8');

const metaPhaseTitles = (src) => {
  const start = src.indexOf('phases: [');
  return [...src.slice(start, src.indexOf('],', start)).matchAll(/\{ title: '([^']+)' \}/g)].map((m) => m[1]);
};
// dev-flow の run の phase: dev-flow.js の meta.phases の PR の前に Diff triage の工程の workflow（dev-flow-evaluate.js）の
// phase が入り、PR の後に pr-iterate の後の工程の workflow（dev-flow-finalize.js）の phase が続く
const runPhaseTitles = () => {
  const parent = metaPhaseTitles(devFlowSrc);
  const pr = parent.indexOf('PR');
  return [...parent.slice(0, pr), ...metaPhaseTitles(evaluateSrc), ...parent.slice(pr), ...metaPhaseTitles(finalizeSrc)];
};

test('README: Atlas 紹介の phase 数が dev-flow の run の phase（dev-flow.js と工程の workflow の meta.phases）と一致する', () => {
  const count = runPhaseTitles().length;
  assert.ok(count > 0, 'meta.phases が読めない');
  const m = readme.match(/dev-flow Pipeline Atlas\]\(docs\/dev-flow-atlas\.md\)\*\* — (\d+) phase/);
  assert.ok(m, 'README に Atlas 紹介の phase 数が無い');
  assert.equal(Number(m[1]), count);
});

test('atlas: 概観図の phase ノード番号・1.x 節見出し・phase 数が dev-flow の run の phase と一致する', () => {
  const atlas = readFileSync(join(repoRoot, 'docs/dev-flow-atlas.md'), 'utf8');
  const titles = runPhaseTitles();
  assert.ok(titles.length > 0, 'meta.phases が読めない');

  // 1.1 概観の mermaid ノード `X["<n>. <title>"]` が meta.phases の順・番号と完全一致する
  const overview = atlas.slice(atlas.indexOf('### 1.1 '), atlas.indexOf('### 1.2 '));
  const nodes = [...overview.matchAll(/\["(\d+)\. ([^"]+)"\]/g)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(nodes, titles.map((t, i) => [i + 1, t]), '概観図の phase ノードが meta.phases とずれている');

  // 1.2 以降の節見出しが 1 phase 1 節で meta.phases の順に並ぶ
  const headings = [...atlas.matchAll(/^### 1\.(\d+) (.+)$/gm)]
    .map((m) => [Number(m[1]), m[2].trim()])
    .filter(([n]) => n >= 2);
  assert.deepEqual(headings, titles.map((t, i) => [i + 2, t]), '1.x 節見出しが meta.phases とずれている');

  for (const re of [/(\d+) phase で駆動する/, /続いて (\d+) phase を/]) {
    const m = atlas.match(re);
    assert.ok(m, `atlas に phase 数の記述が無い: ${re}`);
    assert.equal(Number(m[1]), titles.length);
  }
});

// README は skill / agent / bin wrapper の件数を書かない（tests/readme-facts.bats が pin）。
// agent 数は plugin-manifest.bats が manifest の description と実体を照合する。
test('plugin.json / marketplace.json: dev-flow の skill 数が実体と一致する', () => {
  const skills = readdirSync(pluginRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(pluginRoot, d.name, 'SKILL.md')))
    .map((d) => d.name);
  assert.ok(skills.includes('dev-flow-health'), `dev-flow-health が skill として無い: ${skills.join(', ')}`);

  const manifests = [
    JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin/plugin.json'), 'utf8')).description,
    JSON.parse(readFileSync(join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8')).plugins.find((p) => p.name === 'dev-flow').description,
  ];
  for (const desc of manifests) {
    assert.match(desc, new RegExp(`\\b${skills.length} skills\\b`), `description の skill 数が実体（${skills.length}）と一致しない: ${desc}`);
  }
});

test('journal.sh: prune の既定 keep 一覧は dev-flow plugin に実在する skill だけで、dev-flow / pr-iterate を含む', () => {
  const journalSh = readFileSync(join(repoRoot, 'plugins/playpark-core/journal/scripts/journal.sh'), 'utf8');
  const m = journalSh.match(/^PRUNE_KEEP_DEFAULT="([^"]*)"/m);
  assert.ok(m, 'journal.sh に PRUNE_KEEP_DEFAULT が無い');
  const keep = m[1].split(',');
  assert.ok(keep.includes('dev-flow') && keep.includes('pr-iterate'), `dev-flow-health が読む dev-flow / pr-iterate が keep に無い: ${m[1]}`);
  for (const skill of keep) {
    assert.ok(existsSync(join(pluginRoot, skill, 'SKILL.md')), `PRUNE_KEEP_DEFAULT の ${skill} は dev-flow plugin の skill として実在しない: ${m[1]}`);
  }
});

test("dev-runner.md: 役割記述が agentType: 'dev-runner' の実呼び出し（analyze-clarify）に合う", () => {
  const md = readFileSync(join(pluginRoot, 'agents/dev-runner.md'), 'utf8');
  const description = md.slice(md.indexOf('description:'), md.indexOf('model:'));
  assert.match(description, /analyze-clarify/);
  // analyze-clarify は clarifyPrompt（dev-flow.js）と同じく prerun が書いた本文のファイルだけを読む
  assert.match(description, /issue body file/, `description が本文のファイルを指していない:\n${description}`);
  const clarifyRow = md.split('\n').find((l) => l.startsWith('| analyze-clarify'));
  assert.ok(clarifyRow, 'dev-runner.md に analyze-clarify の行が無い');
  assert.ok(clarifyRow.includes('`<worktree>/.devflow-tmp/issue-body.md` を Read') && clarifyRow.includes('comment は読まない'), `analyze-clarify の行が本文のファイルだけを読む指示になっていない: ${clarifyRow}`);
  const src = readFileSync(join(pluginRoot, '.claude/workflows/dev-flow.js'), 'utf8');
  assert.ok(
    /agentType: 'dev-runner', schema: \w+, label: `analyze-clarify#/.test(src),
    '.claude/workflows/dev-flow.js の dev-runner 呼び出し（analyze-clarify#）が見つからない — dev-runner.md の役割記述を見直す',
  );
});

test('references/analyze-issue.md: 値は写さず analyze-issue.sh / prerun-analyze.sh を指す', () => {
  const sh = readFileSync(join(pluginRoot, 'dev-flow/scripts/analyze-issue.sh'), 'utf8');
  const prerunAnalyzeSh = readFileSync(join(pluginRoot, 'dev-flow/scripts/prerun-analyze.sh'), 'utf8');
  const md = readFileSync(join(pluginRoot, 'dev-flow/references/analyze-issue.md'), 'utf8');

  // 値の正は script。md はそこを指す
  for (const script of ['analyze-issue.sh', 'prerun-analyze.sh']) {
    assert.ok(md.includes(`\`${script}\``), `analyze-issue.md が ${script} を指していない`);
  }
  // 写しを持たない: 切断上限・切断マーカーの文言・comment の分類（script から導出した値が md に現れない）
  const maxChars = sh.match(/^SCOPE_MAX_CHARS=(\d+)$/m)?.[1];
  assert.ok(maxChars, 'analyze-issue.sh に SCOPE_MAX_CHARS が無い');
  assert.ok(!md.includes(maxChars), `analyze-issue.md が切断上限 ${maxChars} を書き写している`);
  assert.ok(sh.includes('[TRUNCATED: '), 'analyze-issue.sh に切断マーカーが無い');
  assert.ok(!md.includes('[TRUNCATED:'), 'analyze-issue.md が切断マーカーの文言を書き写している');
  // comment のファイルの書式・実装役への読ませ方・互換性の concern の文言は script / _lib が正で、md は写さない
  assert.ok(prerunAnalyzeSh.includes('COMMENT_BEGIN'), 'prerun-analyze.sh が comment のファイルの区切りを書いていない');
  assert.ok(!md.includes('COMMENT_BEGIN'), 'analyze-issue.md が comment のファイルの区切りを書き写している');
  for (const lib of ['`_lib/implement-loop.mjs`', '`_lib/analyze-contract.mjs`']) {
    assert.ok(md.includes(lib), `analyze-issue.md が ${lib} を指していない`);
  }
  const contractMjs = readFileSync(join(pluginRoot, '_lib/analyze-contract.mjs'), 'utf8');
  const concernText = contractMjs.match(/^export const COMPAT_CONCERN_TEXT = '(.{0,40})/m)?.[1];
  assert.ok(concernText, '_lib/analyze-contract.mjs の COMPAT_CONCERN_TEXT が読めない');
  assert.ok(!md.includes(concernText), 'analyze-issue.md が互換性の concern の文言を書き写している');
});

test('references: comment と互換性の行き先は analyze-issue.md の 1 か所に書き、exec-proxy.md の analyze 行はそこを指す', () => {
  const refDir = join(pluginRoot, 'dev-flow/references');
  const md = readFileSync(join(refDir, 'analyze-issue.md'), 'utf8');
  const section = sectionOf(md, '## comment と互換性の行き先').replace(/\n/g, '');
  const anchor = 'analyze ゲートはどちらも判定せず、判定に要る材料を持つ役に渡す';
  assert.ok(section.includes(anchor), `analyze-issue.md の comment と互換性の行き先の節に「${anchor}」が無い`);
  const holders = readdirSync(refDir)
    .filter((f) => f.endsWith('.md'))
    .filter((f) => readFileSync(join(refDir, f), 'utf8').replace(/\n/g, '').includes(anchor));
  assert.deepEqual(holders, ['analyze-issue.md'], `comment と互換性の行き先が analyze-issue.md 以外にもある: ${holders.join(', ')}`);
  const row = readFileSync(join(refDir, 'exec-proxy.md'), 'utf8').split('\n').find((l) => l.startsWith('| analyze（prerun'));
  assert.ok(row, 'exec-proxy.md に analyze の行が無い');
  assert.ok(row.includes('comment と互換性の行き先') && row.includes('`analyze-issue.md`'), `exec-proxy.md の analyze 行が analyze-issue.md を指していない: ${row}`);
});

// issue #897: atlas / pipeline / rules / SKILL.md / AGENTS.md の記述を実装に合わせて pin する。
// 期待値は実装ソース（prerun.sh・merge-tier.mjs・dev-flow.js・pr-iterate.js・agents/）から導出する。
const atlasSrc = readFileSync(join(repoRoot, 'docs/dev-flow-atlas.md'), 'utf8');
const pipelineMd = readFileSync(join(pluginRoot, 'dev-flow/references/pipeline.md'), 'utf8');
const prerunSh = readFileSync(join(pluginRoot, 'dev-flow/scripts/prerun.sh'), 'utf8');
const prerunCode = prerunSh.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const sectionOf = (src, heading) => {
  const start = src.indexOf(heading);
  assert.notEqual(start, -1, `見出し ${heading} が無い`);
  const next = src.slice(start + heading.length).search(/^#{2,3} /m);
  return next === -1 ? src.slice(start) : src.slice(start, start + heading.length + next);
};

test('atlas: prerun の段列は prerun.sh と同じく deps install を含まず analyze ‖ stack を並列に描き、deps は ensure-worktree-deps が回す', () => {
  // 実装: prerun は deps install をせず、analyze をバックグラウンドで起動して detect-stack の後に join する
  assert.ok(!/ensure-worktree-deps|pnpm install|npm (ci|install)/.test(prerunCode), 'prerun.sh が deps install を行っている — atlas の段列を見直す');
  const launched = prerunCode.indexOf('ANALYZE_PID=$!');
  const stack = prerunCode.indexOf('detect-stack.sh');
  const joined = prerunCode.indexOf('wait "$ANALYZE_PID"');
  assert.ok(launched !== -1 && launched < stack && stack < joined, 'prerun.sh で analyze と detect-stack が並列になっていない — atlas の段列を見直す');

  const chains = atlasSrc.split('\n').filter((l) => l.includes('base → worktree → clean'));
  assert.ok(chains.length > 0, 'atlas に prerun の段列が無い');
  for (const line of chains) {
    assert.ok(line.includes('analyze ‖ stack'), `prerun の段列が analyze ‖ stack になっていない: ${line}`);
    assert.ok(line.includes('ensure-worktree-deps --setup'), `deps install を ensure-worktree-deps に描いていない: ${line}`);
    const prerunPart = line.slice(line.indexOf('base → worktree → clean'), line.indexOf('ensure-worktree-deps'));
    assert.ok(!/deps/.test(prerunPart), `prerun の段列に deps が入っている: ${line}`);
  }
});

test('atlas: 再利用 worktree の起点検証は実装と同じく --no-track 作成 + reflog の作成記録で書く', () => {
  const checkout = readFileSync(join(pluginRoot, '_shared/scripts/worktree-checkout.sh'), 'utf8');
  assert.match(checkout, /^\s*[^#\n]*switch --no-track -c/m, 'worktree-checkout.sh が --no-track で作業ブランチを作っていない — atlas を見直す');
  assert.ok(prerunCode.includes('branch: Created from '), 'prerun.sh が reflog の作成記録で起点を判定していない — atlas を見直す');
  const setup = sectionOf(atlasSrc, '### 1.2 Setup');
  assert.ok(setup.includes('`--no-track`'), 'atlas Setup に --no-track 作成が無い');
  assert.ok(setup.includes('`branch: Created from <ref>`'), 'atlas Setup に reflog の作成記録による起点検証が無い');
});

test('atlas: HOLD 理由表の code が merge-tier.mjs の pushBlocking の code と一致し、件数を書かない', () => {
  const mergeTierSrc = readFileSync(join(pluginRoot, '_lib/merge-tier.mjs'), 'utf8');
  // ledger_unconverged だけは item_ids を持つため pushBlocking を通さず blockingReasons.push({ code: ... }) で積む
  const impl = [...new Set([...mergeTierSrc.matchAll(/(?:pushBlocking\(\s*|blockingReasons\.push\(\{\s*code:\s*)'([a-z_]+)'/g)].map((m) => m[1]))].sort();
  assert.ok(impl.includes('iterate_non_lgtm') && impl.includes('ledger_unconverged') && impl.length > 1, `HOLD の code が読めない: ${impl.join(', ')}`);
  const table = sectionOf(atlasSrc, '### HOLD 理由');
  const documented = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...documented].sort(), impl, 'atlas の HOLD 理由表が merge-tier.mjs の HOLD code とずれている');
  assert.equal(new Set(documented).size, documented.length, 'HOLD 理由表に code の重複がある');
  const merge = sectionOf(atlasSrc, '## 4. merge tier 判定');
  assert.ok(!/\d+\s*(条件|種)/.test(merge), 'merge tier 判定の節に HOLD 条件の件数が書かれている（表を正とする）');
});

test('atlas: pr-iterate の終端 status 表が pr-iterate.js の STATUS_HEADLINE と一致する', () => {
  const prIterateSrc = readFileSync(join(pluginRoot, '.claude/workflows/pr-iterate.js'), 'utf8');
  const start = prIterateSrc.indexOf('const STATUS_HEADLINE = {');
  assert.notEqual(start, -1, 'pr-iterate.js に STATUS_HEADLINE が無い');
  const body = prIterateSrc.slice(start, prIterateSrc.indexOf('\n};', start));
  const impl = [...body.matchAll(/^\s*'([a-z_]+)':/gm)].map((m) => m[1]).sort();
  assert.ok(impl.length > 0, 'STATUS_HEADLINE の key が読めない');
  const table = sectionOf(atlasSrc, '### 終端 status');
  const documented = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort();
  assert.deepEqual(documented, impl, 'atlas の終端 status 表が STATUS_HEADLINE とずれている');
});

test('atlas / pipeline.md: LITE 条件が dev-flow.js の const LITE と一致する（ci の AC を持つ run は lite に入らない）', () => {
  const m = devFlowSrc.match(/^const LITE = (.+)$/m);
  assert.ok(m, 'dev-flow.js に const LITE が無い');
  const expr = m[1].trim();
  const prSection = sectionOf(pipelineMd, '## PR\n');
  assert.ok(prSection.includes(`\`${expr}\``), `pipeline.md の micro lite route 条件が dev-flow.js と一致しない: ${expr}`);
  assert.ok(expr.includes('CI_AC_INDEXES.length === 0'), 'LITE 条件から ci の AC が外れた — atlas の LITE ノードを見直す');
  // lite route の spawn は pr-review-lite と ci-check-lite で、CI が passed / no_checks でなければフル pr-iterate へ昇格する
  const liteBlock = devFlowSrc.slice(devFlowSrc.indexOf('if (LITE) {'), devFlowSrc.indexOf('feedClockMark(\'iterate_end\''));
  for (const label of ['pr-review-lite', 'ci-check-lite']) {
    assert.ok(liteBlock.includes(`label: '${label}'`), `dev-flow.js の lite route に ${label} が無い — pipeline.md の PR 節を見直す`);
    assert.ok(prSection.includes(`\`${label}\``), `pipeline.md の PR 節に lite route の spawn ${label} が無い`);
  }
  assert.ok(liteBlock.includes("ciLite.status === 'passed' || ciLite.status === 'no_checks'"), 'lite route の CI 判定が変わった — pipeline.md の PR 節を見直す');
  const lite = atlasSrc.split('\n').find((l) => l.includes('R4{"LITE ?'));
  assert.ok(lite, 'atlas に LITE 判定ノードが無い');
  for (const cond of ['micro', 'evalForced=false', 'danger clean', 'ci の AC なし']) {
    assert.ok(lite.includes(cond), `atlas の LITE 判定ノードに「${cond}」が無い: ${lite}`);
  }
});

test('atlas / rules / SKILL.md: Setup で起動する dev-runner の label をすべて挙げる', () => {
  const labels = [...devFlowSrc.matchAll(/agentType: 'dev-runner', schema: \w+, label: `([a-z-]+)#\$\{ISSUE\}`, phase: 'Setup'/g)].map((x) => x[1]);
  assert.deepEqual([...labels].sort(), ['ac-observational', 'analyze-clarify'], `dev-flow.js の Setup の dev-runner 呼び出しが変わった: ${labels.join(', ')}`);
  const docs = [
    ['docs/dev-flow-atlas.md', atlasSrc],
    ['.claude/rules/dev-flow.md', readFileSync(join(repoRoot, '.claude/rules/dev-flow.md'), 'utf8')],
    ['plugins/dev-flow/dev-flow/SKILL.md', readFileSync(join(pluginRoot, 'dev-flow/SKILL.md'), 'utf8')],
  ];
  for (const [name, src] of docs) {
    for (const label of labels) {
      assert.ok(src.includes(`${label}#N`), `${name} に Setup の spawn ${label}#N が無い`);
    }
  }
});

// pipeline.md は phase ごとに部分を読める地図: 各 phase の ## 節が 判定 / 失敗の扱い / コード を持ち、コードの場所は実在を指す
const prIterateWorkflowSrc = readFileSync(join(pluginRoot, '.claude/workflows/pr-iterate.js'), 'utf8');
const libSrc = readdirSync(join(pluginRoot, '_lib'))
  .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
  .map((f) => readFileSync(join(pluginRoot, '_lib', f), 'utf8'))
  .join('\n');
const fieldOf = (section, label) => {
  const start = section.indexOf(`- **${label}**:`);
  if (start === -1) return null;
  const rest = section.slice(start + `- **${label}**:`.length);
  const next = rest.search(/^- \*\*[^*]+\*\*:/m);
  return next === -1 ? rest : rest.slice(0, next);
};

test('pipeline.md: phase ごとの ## 節（run の phase と PR の後の pr-iterate）を持ち、各節に判定・失敗の扱い・実在するコードの場所を書く', () => {
  const titles = runPhaseTitles();
  assert.ok(titles.includes('PR'), `meta.phases が読めない: ${titles.join(', ')}`);
  const expected = [...titles.slice(0, titles.indexOf('PR') + 1), 'pr-iterate', ...titles.slice(titles.indexOf('PR') + 1)];
  const headings = [...pipelineMd.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(headings.filter((h) => expected.includes(h)), expected, `pipeline.md の phase 節が phase の並びと一致しない: ${headings.join(' / ')}`);

  for (const phase of expected) {
    const section = sectionOf(pipelineMd, `## ${phase}\n`);
    const judge = fieldOf(section, '判定');
    const failure = fieldOf(section, '失敗の扱い');
    const code = fieldOf(section, 'コード');
    assert.ok(judge && judge.trim(), `pipeline.md「${phase}」に判定が無い`);
    assert.ok(failure && /fail-(closed|safe|open)/.test(failure), `pipeline.md「${phase}」の失敗の扱いが fail-closed / fail-safe / fail-open で書かれていない`);
    assert.ok(failure.includes('（') , `pipeline.md「${phase}」の失敗の扱いに理由が無い`);
    assert.ok(code, `pipeline.md「${phase}」にコードの場所が無い`);
    const refs = [...code.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].replace(/\(\)$/, ''));
    const paths = refs.filter((r) => /^[\w.][\w./-]*\.(mjs|js|sh)$/.test(r));
    const idents = refs.filter((r) => /^[a-z]+[A-Z]\w*$/.test(r));
    assert.ok(paths.length + idents.length > 0, `pipeline.md「${phase}」のコードの場所がファイルも関数も指していない`);
    for (const p of paths) assert.ok(existsSync(join(pluginRoot, p)), `pipeline.md「${phase}」のコードの場所 ${p} が実在しない`);
    for (const id of idents) {
      assert.ok([devFlowSrc, evaluateSrc, finalizeSrc, prIterateWorkflowSrc, libSrc].some((s) => new RegExp(`(function|const) ${id}\\b`).test(s)), `pipeline.md「${phase}」のコードの場所 ${id} が workflow / _lib の関数に無い`);
    }
  }
});

test('pipeline.md は 30KB 以下', () => {
  const size = Buffer.byteLength(pipelineMd, 'utf8');
  assert.ok(size <= 30 * 1024, `pipeline.md が ${size} bytes（上限 30KB）`);
});

// proxy ごとの失敗ポリシーの正は exec-proxy.md の表。pipeline.md は重複を書かず「`exec-proxy.md` の `<proxy 名>` 行」で指す
test('pipeline.md: 「`exec-proxy.md` の `<名前>` 行」の参照はすべて exec-proxy.md の失敗ポリシー表の proxy 名を指す', () => {
  const exec = readFileSync(join(pluginRoot, 'dev-flow/references/exec-proxy.md'), 'utf8');
  const table = sectionOf(exec, '## 失敗ポリシー表');
  const proxies = table.split('\n').filter((l) => l.startsWith('| ') && l.includes('<br>')).map((l) => l.slice(2, l.indexOf('<br>')).trim());
  assert.ok(proxies.includes('merge-tier-facts'), `exec-proxy.md の失敗ポリシー表の proxy 名が読めない: ${proxies.join(', ')}`);
  const refs = [...pipelineMd.matchAll(/`exec-proxy\.md` の `([^`\n]+)` 行/g)].map((m) => m[1]);
  assert.ok(refs.length > 0, 'pipeline.md に「`exec-proxy.md` の `<名前>` 行」の参照が無い');
  for (const name of refs) assert.ok(proxies.includes(name), `pipeline.md の参照 ${name} が exec-proxy.md の失敗ポリシー表の proxy 名に無い`);
});

test('pipeline.md: Validate 節は pre-commit hook 無し・結果不明の扱いと、失敗の扱いの理由（green 要件を緩めない・cross-repo-gate）を持つ', () => {
  const validate = sectionOf(pipelineMd, '## Validate\n');
  assert.ok(validate.includes('hook 無し・結果不明'), 'pipeline.md「Validate」に pre-commit hook の「hook 無し・結果不明」の扱いが無い');
  const failure = fieldOf(validate, '失敗の扱い');
  for (const s of ['green 要件を緩めない', '`_lib/cross-repo-gate.mjs`']) {
    assert.ok(failure.includes(s), `pipeline.md「Validate」の失敗の扱いに ${s} が無い`);
  }
});

test('pipeline.md: 回数・enum の値・HOLD 理由の一覧を書き写さず、定数名かファイルで指す', () => {
  // 値の正はコード。導出した値が pipeline.md に現れない
  const sectionsMax = devFlowSrc.match(/^const PR_SECTIONS_MAX_CHARS = (\d+);?$/m)?.[1];
  assert.ok(sectionsMax, 'dev-flow.js に PR_SECTIONS_MAX_CHARS が無い');
  assert.ok(!pipelineMd.includes(sectionsMax), `pipeline.md が PR_SECTIONS_MAX_CHARS の値 ${sectionsMax} を書き写している`);
  const copied = pipelineMd.match(/(maxTurns|\b[A-Z][A-Z0-9]*_(?:MAX|SECONDS|MARGIN|STUCK|BYTES|PASSES))`?\s*[=:：（(]?\s*\d+/);
  assert.equal(copied, null, `pipeline.md に定数の値が書き写されている: ${copied?.[0]}`);
  const stopReasons = [...new Set([...prIterateWorkflowSrc.matchAll(/return stop\([^\n]*?, '([a-z_]+)'\)/g)].map((m) => m[1]))];
  assert.ok(stopReasons.includes('pr_head_unknown'), `pr-iterate.js の stop_reason が読めない: ${stopReasons.join(', ')}`);
  for (const [name, doc] of [['pipeline.md', pipelineMd], ['security-review.md', readFileSync(join(pluginRoot, 'dev-flow/references/security-review.md'), 'utf8')]]) {
    const listed = stopReasons.filter((r) => doc.includes(r) && r !== 'reviewer_context_changed');
    assert.deepEqual(listed, [], `${name} が stop_reason の値を書き写している（securityRound を指す）`);
  }
  const mergeTierSrc = readFileSync(join(pluginRoot, '_lib/merge-tier.mjs'), 'utf8');
  const holdCodes = [...new Set([...mergeTierSrc.matchAll(/pushBlocking\(\s*'([a-z_]+)'/g)].map((m) => m[1]))];
  assert.ok(holdCodes.length > 1, 'merge-tier.mjs の HOLD code が読めない');
  assert.ok(!holdCodes.every((c) => pipelineMd.includes(c)), 'pipeline.md が HOLD 理由の code を一覧で書き写している（merge-tier.mjs を指す）');
  assert.ok(pipelineMd.includes('`pushBlocking`') && pipelineMd.includes('`_lib/merge-tier.mjs`'), 'pipeline.md が HOLD 理由の code の置き場所を指していない');
});

test('security-review.md: 守る要件と境界（R1〜R3）と経路を持ち、hook・_lib のコメントと SKILL.md・pipeline.md はそこを指す', () => {
  const refDir = join(pluginRoot, 'dev-flow/references');
  const md = readFileSync(join(refDir, 'security-review.md'), 'utf8');
  const boundary = sectionOf(md, '## 守る要件と境界');
  for (const s of ['- R1 ', '- R2 ', '- R3 ', '`SECURITY_REVIEW_BOUNDARY`', '`SECURITY_FIX_GUIDANCE`',
    '`tools/security-boundary-canary.mjs`', '`tools/security-boundary-canary.cases.mjs`']) {
    assert.ok(boundary.includes(s), `security-review.md の守る要件と境界に ${s} が無い`);
  }
  // 境界の文の正本は SECURITY_REVIEW_BOUNDARY だけ。文書と reviewer の agent 定義は指すだけで、境界の項目を書き写さない
  // （写しがあると境界を直すたびに 2 か所を揃え直すことになり、ずれた側が判定を誤らせる）
  const reviewerAgentMd = readFileSync(join(pluginRoot, 'agents/security-reviewer.md'), 'utf8');
  for (const [name, doc] of [['security-review.md', boundary], ['agents/security-reviewer.md', reviewerAgentMd]]) {
    for (const s of ['同じ uid のプロセスとして残っている', 'hard link', '将来の PR が', 'gate（テストの実行・red→green・AC 判定）の結果を偽る・変える経路',
      'テストの中身・fixture・ヘルパー']) {
      assert.ok(!doc.includes(s), `${name} が SECURITY_REVIEW_BOUNDARY の境界の項目を書き写している（${s}）。定数を指すだけにする`);
    }
    assert.ok(doc.includes('`SECURITY_REVIEW_BOUNDARY`'), `${name} が SECURITY_REVIEW_BOUNDARY を指していない`);
  }
  assert.ok(existsSync(join(pluginRoot, '../../tools/security-boundary-canary.mjs')), 'security-review.md が指す canary が無い');
  // gate の結果の偽装を引き受ける pr-reviewer のテストの起動経路の項目は、宣言意図を PR の投稿者が書ける title・body から取らない
  const reviewerMd = readFileSync(join(pluginRoot, 'agents/pr-reviewer.md'), 'utf8');
  const runnerItem = reviewerMd.split(/\n(?=- )/).find((p) => p.startsWith('- **テストの起動経路**'));
  assert.ok(runnerItem, 'pr-reviewer.md の Step 3 にテストの起動経路の項目が無い');
  const runner = runnerItem.replace(/\n\s*/g, '');
  for (const s of ['該当すれば major にする', 'PR の title・body の記述は宣言意図に数えない', 'issue が無い・issue がその変更を求めていなければ major にする']) {
    assert.ok(runner.includes(s), `pr-reviewer.md のテストの起動経路の項目に ${s} が無い:\n${runnerItem}`);
  }
  // R2 の根拠は workflow / script の head 照合。reviewed_sha は渡した head_sha の写しかを見る出力の整合で、根拠にしない
  const r2 = boundary.slice(boundary.indexOf('- R2 '), boundary.indexOf('- R3 '));
  assert.ok(r2.includes('`shaNow`'), `security-review.md の R2 が今の PR head（shaNow）との照合を根拠にしていない:\n${r2}`);
  assert.ok(!r2.includes('`reviewed_sha` が今の head と一致した clear だけを使い'), `security-review.md の R2 が reviewed_sha の一致を根拠にしている:\n${r2}`);
  // pr-iterate の対象判定は reviewer に関わらず hook で縛った security-codex-relay が取り、引数で受け取らない（issue #1307）。
  // GitHub の PR head との照合も Codex 経路に限らない
  const r1 = boundary.slice(boundary.indexOf('- R1 '), boundary.indexOf('- R2 '));
  assert.ok(r1.includes('pr-iterate の対象判定') && r1.includes('reviewer（claude / codex）・呼び出し元に関わらず') && r1.includes('`security-codex-relay` が取り、引数で受け取らない'),
    `security-review.md の R1 が pr-iterate の対象判定を security-codex-relay が取ると書いていない:\n${r1}`);
  assert.match(r1, /`security-codex-relay` の\s+Bash と返り値は hook が[^。]*縛る/, `security-review.md の R1 が security-codex-relay を hook で縛ると書いていない:\n${r1}`);
  assert.ok(r2.includes('GitHub の PR head'), `security-review.md の R2 が GitHub の PR head との照合を書いていない:\n${r2}`);
  assert.doesNotMatch(r2, /Codex 経路[^。]*GitHub の PR head/, `security-review.md の R2 が GitHub の PR head との照合を Codex 経路に限っている:\n${r2}`);
  assert.ok(!sectionOf(md, '## Claude 経路').includes('reviewed_sha が今の head →'), 'security-review.md の Claude 経路の図が reviewed_sha を今の head との一致として書いている');
  for (const h of ['## 対象の判定', '## Claude 経路', '## Codex 経路']) assert.ok(md.includes(`${h}\n`), `security-review.md に ${h} が無い`);
  // 対象の判定は security-review-scope.mjs と同じ範囲を書く: isReviewerContextPath を起点にした import の閉包と、たどれないときの fail-closed
  const scope = sectionOf(md, '## 対象の判定');
  for (const s of ['`reviewerImportClosure`', '`isReviewerContextPath`', '`imports_unavailable`']) {
    assert.ok(scope.includes(s), `security-review.md の対象の判定に ${s} が無い`);
  }
  // Claude 経路で reviewer の session に自動で読み込まれる指示ファイルを定義する段落は、import の閉包も検出対象にする
  const contextDef = sectionOf(md, '## Claude 経路').split(/\n(?=- )/).find((p) => p.includes('reviewer_context_changed') && p.includes('自動で読み込まれる'));
  assert.ok(contextDef, 'security-review.md の Claude 経路に reviewer_context_changed の対象を定義する段落が無い');
  assert.ok(contextDef.includes('`reviewerImportClosure`') || contextDef.includes('「対象の判定」'), `Claude 経路の reviewer_context_changed の段落が import の閉包に触れていない:\n${contextDef}`);
  // R1〜R3 を定義するのは security-review.md だけ
  const holders = readdirSync(refDir).filter((f) => f.endsWith('.md')).filter((f) => /^- R1 /m.test(readFileSync(join(refDir, f), 'utf8')));
  assert.deepEqual(holders, ['security-review.md'], `R1〜R3 の定義が security-review.md 以外にもある: ${holders.join(', ')}`);
  const referrers = [
    '_lib/security-review.mjs',
    'hooks/pretool-security-reviewer-read-scope.sh',
    'hooks/pretool-codex-invocation-guard.sh',
    'dev-flow/SKILL.md',
    'pr-iterate/SKILL.md',
  ];
  for (const rel of referrers) {
    const src = readFileSync(join(pluginRoot, rel), 'utf8');
    assert.ok(src.includes('references/security-review.md'), `${rel} が references/security-review.md を指していない`);
    assert.ok(!/pipeline\.md`?\s*の「守る要件と境界」/.test(src), `${rel} が pipeline.md の「守る要件と境界」を指したまま`);
  }
  assert.ok(pipelineMd.includes('`security-review.md`'), 'pipeline.md が security-review.md を指していない');
});

test('AGENTS.md: 日次 launchd は install-schedule.sh --install の手動登録が前提であると書く', () => {
  const installer = readFileSync(join(pluginRoot, 'dev-flow-health/scripts/install-schedule.sh'), 'utf8');
  assert.match(installer, /--install\)/, 'install-schedule.sh に --install が無い — AGENTS.md を見直す');
  const agentsMd = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8');
  const block = agentsMd.slice(agentsMd.indexOf('日次 launchd'), agentsMd.indexOf('```', agentsMd.indexOf('日次 launchd')));
  assert.ok(block.includes('macOS のみ'), `AGENTS.md の日次 launchd 行に macOS 限定が無い:\n${block}`);
  assert.ok(block.includes('install-schedule.sh --install'), `AGENTS.md の日次 launchd 行に有効化手順が無い:\n${block}`);
});
