// Regression test: dev-flow/SKILL.md（起動 wrapper skill）が isolation preflight 手順を
// 呼び出し元セッションへ届けることを保証する。
//
// 背景: bg 起動セッションが isolation preflight を踏まずに Workflow('dev-flow-run') を直接叩くと、
// Setup 直後の isolation probe が written:false で fail-closed abort する（AGENTS.md /
// .claude/rules/dev-flow.md 参照）。dev-flow/SKILL.md は (1) worktree パスの決定、(2) dev-flow-prerun、
// (3) enter_required なら EnterWorktree → prerun の再実行、(4) deps install、(5) Workflow('dev-flow-run') 起動の
// 5 手順を明記し、直列複数 issue 実行時の worktree 切替も記述する必要がある。
//
// このテストは SKILL.md の存在と必須内容を source-string で assert する（決定論的 pin）。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const skillPath = join(repoRoot, 'dev-flow/SKILL.md');

// (a) dev-flow/SKILL.md が存在する
test('[devflow-skill-wrapper] dev-flow/SKILL.md が存在する', () => {
  assert.ok(existsSync(skillPath), 'dev-flow/SKILL.md が存在しない');
});

const src = readFileSync(skillPath, 'utf8');

// (b) dev-flow-run を含む（Workflow 起動が新名称）
test('[devflow-skill-wrapper] dev-flow-run（Workflow の新名称）を含む', () => {
  assert.ok(
    src.includes('dev-flow-run'),
    'dev-flow/SKILL.md に dev-flow-run が含まれない（Workflow 起動は新名称を使うこと）',
  );
});

// (c) EnterWorktree を含む
test('[devflow-skill-wrapper] EnterWorktree を含む', () => {
  assert.ok(
    src.includes('EnterWorktree'),
    'dev-flow/SKILL.md に EnterWorktree が含まれない（preflight 手順3）',
  );
});

// (d) dev-flow-prerun と df- を含む（preflight 手順2 + 命名規約）
test('[devflow-skill-wrapper] dev-flow-prerun と df- 命名規約を含む', () => {
  assert.ok(
    src.includes('dev-flow-prerun'),
    'dev-flow/SKILL.md に `dev-flow-prerun` が含まれない（preflight 手順2）',
  );
  assert.ok(
    src.includes('df-'),
    'dev-flow/SKILL.md に `df-` worktree 命名規約が含まれない',
  );
});

// (e) worktree 切替の明記（EnterWorktree が2回以上出現、または「切り替え」を含む）
test('[devflow-skill-wrapper] 直列複数 issue 実行時の worktree 切替を明記する', () => {
  const enterWorktreeCount = (src.match(/EnterWorktree/g) || []).length;
  assert.ok(
    enterWorktreeCount >= 2 || src.includes('切り替え'),
    'dev-flow/SKILL.md に直列複数 issue 実行時の worktree 切替（EnterWorktree 複数回言及 or「切り替え」）が明記されていない',
  );
});

// (f) 旧名での起動記述（Workflow({ name: 'dev-flow', ）を含まない
test('[devflow-skill-wrapper] 旧名 Workflow({ name: \'dev-flow\', を含まない', () => {
  assert.ok(
    !src.includes(`Workflow({ name: 'dev-flow',`),
    'dev-flow/SKILL.md に旧名での起動記述 `Workflow({ name: \'dev-flow\',` が残存している（dev-flow-run を使うこと）',
  );
});

// (g) namespaced Workflow 名（plugin 由来 nested workflow は namespaced 名でしか解決しない）
test('[devflow-skill-wrapper] namespaced 名 dev-flow:dev-flow-run で起動する', () => {
  assert.ok(
    src.includes("name: 'dev-flow:dev-flow-run'"),
    'dev-flow/SKILL.md に namespaced 起動記述 `name: \'dev-flow:dev-flow-run\'` が見つからない',
  );
});

// (h) git で worktree を作るのは EnterWorktree tool の無いセッションだけ（ある所で作ると isolation guard が書き込みを拒否する）
test('[devflow-skill-wrapper] EnterWorktree のある所での git worktree add を書かない', () => {
  assert.equal(src.split('git worktree add').length, 2, 'git worktree add は tool が無いときの分岐の 1 か所だけ');
  assert.match(src, /`EnterWorktree` tool が無いセッションでは、[^。]*git worktree add/, 'git worktree add が tool の有無で分かれていない');
});

// (p) issue #1423: sandbox 内の prerun は worktree を作れない。preflight は prerun → enter_required なら
//     （別の worktree にいれば ExitWorktree keep →）EnterWorktree（登録済みなら path、未登録なら name）→ prerun を同じ引数で
//     再実行、の順。deps install と Workflow 起動は 2 回目の prerun（ok:true）の後
test('[devflow-skill-wrapper] preflight は prerun → enter_required なら EnterWorktree（path / name）→ prerun 再実行 → deps install → Workflow の順', () => {
  const steps = src.slice(src.indexOf('## Preflight 手順'), src.indexOf('## 完了後の返り値の読み方'));
  const at = (needle) => {
    const i = steps.indexOf(needle);
    assert.ok(i >= 0, `dev-flow/SKILL.md の Preflight 手順に「${needle}」が無い`);
    return i;
  };
  const order = [
    at('2. **prerun 実行**'),
    at('(b) `worktree_status:"enter_required"` → 手順3 へ進む'),
    at('3. **EnterWorktree → prerun の再実行**（手順2 が `enter_required` を返したときだけ）'),
    at('`ExitWorktree({action: "keep"})`'),
    at("`worktree_registered` が true なら `EnterWorktree({ path: '<prerun 出力の worktree>' })`"),
    at("false なら\n   `EnterWorktree({ name: 'df-<N>' })`"),
    at('`dev-flow-prerun` を**同じ引数で**もう一度実行し'),
    at('4. **deps install**'),
    at('5. **Workflow 起動**'),
  ];
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i - 1] < order[i], `Preflight 手順の順序が違う（${i} 番目）: ${JSON.stringify(order)}`);
  }
  // prerun は worktree を作らず、入る前の worktree に書かない
  const step2 = steps.slice(order[0], order[2]);
  assert.ok(step2.includes('worktree は作らない') && step2.includes('worktree の中には何も書かず'), '手順2 に「prerun は worktree を作らず、入る前は書かない」が無い');
});

// (i) args.setup 転記と、書き込めない worktree（unwritable）は退避せず人間へ返すことを明記する
test('[devflow-skill-wrapper] args.setup 転記と unwritable の停止を明記する', () => {
  assert.ok(
    src.includes('setup:'),
    'dev-flow/SKILL.md に `args.setup` への転記記述（`setup:`）が見つからない',
  );
  assert.ok(
    src.includes('unwritable'),
    'dev-flow/SKILL.md に worktree_status:"unwritable" の扱いが見つからない',
  );
  assert.ok(
    src.includes('--worktree'),
    'dev-flow/SKILL.md に `--worktree` オプションの記述が見つからない',
  );
});

// (k) needs_clarification 再起動で前回 setup を使い回す記述が無い
//     isolation probe の token は setup.epoch 固定で run 内に前回 probe の cleanup が無い。
//     同じ setup で再起動すると Write-only agent が既存 probe ファイルへの上書きで written:false →
//     fail-closed abort する。再起動は dev-flow-prerun を再実行して新 epoch を得る経路のみ許す。
test('[devflow-skill-wrapper] needs_clarification 再起動で setup を再利用してよいと書かない', () => {
  const section = src.slice(src.indexOf('## needs_clarification'));
  assert.ok(section.length > 0, 'dev-flow/SKILL.md に `## needs_clarification` 節が無い');
  for (const banned of ['そのまま再利用してよく', '再実行は不要']) {
    assert.ok(
      !section.includes(banned),
      `dev-flow/SKILL.md needs_clarification 節に「${banned}」が残存している（前回 setup の使い回しは probe token 衝突で abort する。dev-flow-prerun を再実行して新 epoch を渡すこと）`,
    );
  }
  assert.ok(
    section.includes('dev-flow-prerun') && section.includes('epoch'),
    'dev-flow/SKILL.md needs_clarification 節に dev-flow-prerun 再実行（新 epoch）の指示が無い',
  );
});

// (o) issue #1362: clarify_questions の解釈の候補は AskUserQuestion の options（label / description / preview）で選ばせ、
//     候補が無い質問は文章のまま聞く。preview は Mermaid を描画しないので ASCII で書く。
test('[devflow-skill-wrapper] needs_clarification 節に clarify_questions の候補を options と preview で聞く規則がある', () => {
  const section = src.slice(src.indexOf('## needs_clarification'));
  for (const s of ['clarify_questions', 'interpretations が 2 件以上', 'AskUserQuestion の options', 'label・description・preview', 'interpretations が 0 件', '今までどおり']) {
    assert.ok(section.includes(s), `dev-flow/SKILL.md needs_clarification 節に「${s}」が無い`);
  }
  assert.ok(/preview は ASCII/.test(section) && section.includes('Mermaid を描画しない'), 'needs_clarification 節に preview を ASCII で書く規則（Mermaid は描画されない）が無い');
});

// (m) issue #868: deps install は prerun（repo の任意コードを実行しない）の子ではなく、wrapper が別の Bash 呼び出しで
//     `${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --setup <worktree>/.devflow-tmp/prerun-setup.json` として回し、その stdout を setup に渡す。
//     needs_clarification の再起動でも同じ段を通す（prerun 出力は deps / epoch_end を持たない）。
test('[devflow-skill-wrapper] deps install は手順4 の別 Bash 呼び出し（ensure-worktree-deps --setup）で回し、その stdout を setup に渡す', () => {
  const cmd = '${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --setup <prerun 出力の worktree>/.devflow-tmp/prerun-setup.json';
  const step4 = src.slice(src.indexOf('4. **deps install**'), src.indexOf('5. **Workflow 起動**'));
  assert.ok(step4.includes(cmd), `dev-flow/SKILL.md 手順4 に \`${cmd}\` が無い`);
  assert.ok(step4.includes('別の'), 'dev-flow/SKILL.md 手順4 に「手順2 とは別の Bash 呼び出し」の指示が無い');
  const step5 = src.slice(src.indexOf('5. **Workflow 起動**'));
  assert.ok(step5.includes('setup: <手順4の'), 'dev-flow/SKILL.md 手順5 の setup が手順4 の stdout になっていない');
  const section = src.slice(src.indexOf('## needs_clarification'));
  assert.ok(section.includes('${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --setup'), 'needs_clarification 節の再起動手順に deps 段（手順4）が無い');
});


// (j) args.base を渡す旧形式が残存していない（base は dev-flow-prerun が解決する）
test('[devflow-skill-wrapper] Workflow args に旧形式 base を渡さない', () => {
  assert.ok(
    !src.includes("base: '<base>'"),
    'dev-flow/SKILL.md に旧形式 `args: { issue: <N>, base: \'<base>\' }` が残存している（base は dev-flow-prerun が解決するので渡さない）',
  );
});

// (l) PR phase 失敗（issue #823）: run は throw せず error_category=pr_phase_failed で返る。wrapper は返り値の
//     issue_comment を Write で .devflow-tmp に保存し、top-level の bare `gh api -X POST …/issues/<issue>/comments -F body=@<file>` で issue に投稿する。
//     回収コマンドは .devflow-tmp に保存済みの commit message / PR body を使い、wrapper は push / PR 作成を再試行しない。
test('[devflow-skill-wrapper] PR phase 失敗（pr_phase_failed）は issue_comment を bare gh api の POST で issue に投稿し、push / PR 作成を再試行しない', () => {
  const start = src.indexOf('## PR phase 失敗の扱い');
  assert.ok(start >= 0, 'dev-flow/SKILL.md に `## PR phase 失敗の扱い` 節が無い');
  const section = src.slice(start, src.indexOf('\n## ', start + 1));
  for (const s of [
    'pr_phase_failed', 'issue_comment', 'Write tool', '.devflow-tmp/pr-phase-failure-comment.md',
    'bare 単文 `gh api -X POST repos/<repo>/issues/<issue>/comments -F body=@', 'committed', 'failed_step',
    'git push origin HEAD', '-F draft=true -F body=@.devflow-tmp/pr-body.md', '/pr-iterate <N>',
    '.devflow-tmp/commit-msg.txt', '再生成しない', '再試行せず',
  ]) {
    assert.ok(section.includes(s), `dev-flow/SKILL.md「PR phase 失敗の扱い」節に '${s}' が無い`);
  }
});
