// pr-iterate/SKILL.md（/pr-iterate 単体起動の wrapper skill。issue #828）が isolation preflight を
// prerun → EnterWorktree → deps install → Workflow 起動の順で呼び出し元セッションへ届けることを source-string で pin する。
//
// 背景: 単体起動で Workflow を直接起動すると、pr-iterate.js が haiku に gh pr view を転写させる pr-meta と
// isolation-cleanup を毎回 spawn し、isolation probe が written:false なら人間に worktree 作成と EnterWorktree を
// やらせていた。wrapper は pr-iterate-prerun（決定論）で worktree を用意し、その値を nested
// （caller:'standalone'）で渡して pr-iterate.js の NESTED 分岐に乗せる。nested を受けた workflow の挙動は
// priterate-isolation-wiring.test.mjs / priterate-outside-worktree-routing.test.mjs が VM 実行で pin する。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const skillPath = join(pluginRoot, 'pr-iterate/SKILL.md');

test('[priterate-skill-wrapper] pr-iterate/SKILL.md が存在し、skill 名は pr-iterate（workflow 名 pr-iterate-run と衝突しない）', () => {
  assert.ok(existsSync(skillPath), 'pr-iterate/SKILL.md が存在しない');
  const src = readFileSync(skillPath, 'utf8');
  assert.match(src, /^---\nname: pr-iterate\n/, 'frontmatter の name が pr-iterate でない');
});

const src = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : '';
const steps = src.slice(src.indexOf('## Preflight 手順'));

const DEPS_CMD = '${CLAUDE_PLUGIN_ROOT}/libexec/ensure-worktree-deps --path <prerun 出力の worktree> --lockfile-only --skip-custom';

test('[priterate-skill-wrapper] prerun → EnterWorktree → deps install → Workflow 起動の順に実行する', () => {
  const prerun = steps.indexOf('`${CLAUDE_PLUGIN_ROOT}/libexec/pr-iterate-prerun <PR>`');
  const enter = steps.indexOf("EnterWorktree({ path: '<prerun 出力の worktree>' })");
  const deps = steps.indexOf(DEPS_CMD);
  const launch = steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'");
  assert.ok(prerun >= 0, 'prerun（bare 名 pr-iterate-prerun <PR>）の手順が無い');
  assert.ok(enter >= 0, 'EnterWorktree の手順が無い');
  assert.ok(deps >= 0, `deps install（\`${DEPS_CMD}\`）の手順が無い`);
  assert.ok(launch >= 0, "namespaced 名 dev-flow:pr-iterate-run での Workflow 起動が無い");
  assert.ok(prerun < enter && enter < deps && deps < launch,
    `順序が prerun → EnterWorktree → deps install → Workflow でない: ${prerun}, ${enter}, ${deps}, ${launch}`);
});

// 単体起動で新しく作られる worktree の node_modules は、無いか main checkout への symlink（Claude Code の
// worktree.symlinkDirectories）。入れずに進むと、対象 repo の pre-push hook・基準画像の撮影・review のテスト実行が落ちる。
// install は PR head の postinstall を走らせるので、repo の任意コードを実行しない prerun の子にしない（dev-flow の deps 段と同じ）。
// 入れられなくても review ⇄ fix は回せるので、結果では止めない。
test('[priterate-skill-wrapper] deps install は prerun とは別の Bash 呼び出しで dev-flow の deps 段と同じ flag で回し、結果では停止しない', () => {
  const step = steps.slice(steps.indexOf('3. **deps install**'), steps.indexOf('4. **Workflow 起動**'));
  assert.ok(step.includes(`\`${DEPS_CMD}\` を 1 回実行する`), `手順3 に \`${DEPS_CMD}\` が無い: ${step}`);
  assert.ok(step.includes('prerun とは**別の** Bash 呼び出し') && step.includes('`&&` / `;` / パイプで繋がない'),
    `手順3 に「prerun とは別の Bash 呼び出し」の指示が無い: ${step}`);
  assert.ok(step.includes('`pr-iterate-prerun`（repo の任意コードを\n   実行しない）の子にせず'), `手順3 に prerun の子にしない理由が無い: ${step}`);
  assert.ok(step.includes('結果は advisory') && step.includes('停止せず手順4 へ進む'), `手順3 が install の失敗で停止しないと書いていない: ${step}`);
  assert.ok(steps.includes('(a) `ok:true` → 手順3 へ進む。'), 'prerun の ok:true の次が手順3（deps install）でない');
  // flag は dev-flow の deps 段（ensure-worktree-deps --setup）が detect-and-install に渡すものと同じにする
  // （--lockfile-only: tree の外を指す node_modules の symlink を外し、共有キャッシュを使う / --skip-custom: repo の custom install を走らせない）
  const depsSrc = readFileSync(join(pluginRoot, '_shared/scripts/ensure-worktree-deps.sh'), 'utf8');
  assert.ok(depsSrc.includes('delegate_install "$WT" --lockfile-only --skip-custom'),
    'ensure-worktree-deps.sh の --setup が渡す flag が変わった — pr-iterate/SKILL.md 手順3 の flag もそろえる');
  // Workflow の args には渡さない（pr-iterate.js は deps を受け取らない）
  const launch = steps.slice(steps.indexOf('4. **Workflow 起動**'), steps.indexOf('5. **完了後**'));
  assert.ok(!/\bdeps\b/.test(launch.slice(0, launch.indexOf('```', launch.indexOf('```') + 3))), `Workflow の args に deps を渡している: ${launch}`);
});

// issue #1423: sandbox 内の prerun は worktree を作れない。preflight は prerun → enter_required なら
// （別の worktree にいれば ExitWorktree keep →）EnterWorktree（登録済みなら path、未登録なら name）→ prerun を同じ引数で再実行。
// --direction は最初の prerun の前に、起動元の cwd を基準に絶対パスへ直す（入った後の cwd は PR の作者が書ける worktree）
test('[priterate-skill-wrapper] enter_required なら EnterWorktree（path / name）で入って prerun を同じ引数で再実行し、--direction は先に絶対パスへ直す', () => {
  const at = (needle) => {
    const i = steps.indexOf(needle);
    assert.ok(i >= 0, `pr-iterate/SKILL.md の Preflight 手順に「${needle}」が無い`);
    return i;
  };
  const order = [
    at('1. **prerun 実行**'),
    at('**prerun を最初に実行する前に**、起動元の cwd（launch dir）を基準に絶対パスへ直してから渡す'),
    at('(b) `worktree_status:"enter_required"` → 手順2 へ進む'),
    at('2. **EnterWorktree → prerun の再実行**（手順1 が `enter_required` を返したときだけ）'),
    at('`ExitWorktree({action: "keep"})`'),
    at("`worktree_registered` が true なら `EnterWorktree({ path: '<prerun 出力の worktree>' })`"),
    at("false なら\n   `EnterWorktree({ name: 'pr-<PR>' })`"),
    at('`pr-iterate-prerun` を**同じ引数で**もう一度実行し'),
    at('3. **deps install**'),
    at('4. **Workflow 起動**'),
  ];
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i - 1] < order[i], `Preflight 手順の順序が違う（${i} 番目）: ${JSON.stringify(order)}`);
  }
  assert.ok(steps.includes('入った後の cwd は PR の作者が書ける worktree なので、そこから\n   相対パスを解決しない'), '入った後の cwd から相対パスを解決しない理由が無い');
  const prerunOutput = steps.match(/JSON 1 行（`\{([^}]*)\}`）/);
  const keys = prerunOutput ? prerunOutput[1].split(/,\s*/) : [];
  assert.ok(keys.includes('worktree_registered?'), `prerun 出力の一覧: ${prerunOutput?.[1]}`);
  const prerunSrc = readFileSync(join(pluginRoot, '_shared/scripts/pr-iterate-prerun.sh'), 'utf8');
  const contract = prerunSrc.match(/^#\s+\{ok, pr, ([^}]*)\}$/m);
  assert.ok(contract && contract[1].split(/,\s*/).includes('worktree_registered?'), `pr-iterate-prerun.sh の Output 欄: ${contract?.[1]}`);
});

test('[priterate-skill-wrapper] Workflow の nested に prerun の値（cwd, head_ref, head_sha, repo, epoch）と caller:standalone を渡す', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const nested = launch.slice(launch.indexOf('nested: {'), launch.indexOf('}', launch.indexOf('nested: {')));
  for (const key of ["caller: 'standalone'", 'cwd: <worktree>', 'head_ref: <head_ref>', 'head_sha: <head_sha>', 'repo: <repo>', 'epoch: <epoch>']) {
    assert.ok(nested.includes(key), `nested に '${key}' が無い: ${nested}`);
  }
});

test('[priterate-skill-wrapper] Workflow の args に prerun の prior_devflow を渡す（issue #930）', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('prior_devflow: <prior_devflow>'), `Workflow の args に prior_devflow が無い: ${args}`);
});

test('[priterate-skill-wrapper] Workflow の args に prerun の prior_summary を渡し、再 review 中コメントの意味を書く（issue #1065）', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('prior_summary: <prior_summary>'), `Workflow の args に prior_summary が無い: ${args}`);
  assert.ok(steps.includes('の結論はこの head に当てはまらない') && steps.includes('merge の根拠にしない'), '再 review 中コメントの意味が書かれていない');
});

test('[priterate-skill-wrapper] Workflow の args に prerun の plugin_commit を渡す（単体起動の journal entry にも plugin の commit が載る）', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('plugin_commit: <plugin_commit>'), `Workflow の args に plugin_commit が無い: ${args}`);
  const prerunOutput = steps.match(/JSON 1 行（`\{([^}]*)\}`）/);
  assert.ok(prerunOutput && prerunOutput[1].split(/,\s*/).includes('plugin_commit'), `prerun 出力の一覧に plugin_commit が無い: ${prerunOutput?.[1]}`);
  // pr-iterate-prerun.sh の Output 欄（スクリプトの出力契約）も同じキーを持つ
  const prerunSrc = readFileSync(join(pluginRoot, '_shared/scripts/pr-iterate-prerun.sh'), 'utf8');
  assert.match(prerunSrc, /^#\s+\{ok, pr, [^}]*\bplugin_commit\b[^}]*\}$/m, 'pr-iterate-prerun.sh の Output 欄に plugin_commit が無い');
});

test('[priterate-skill-wrapper] Workflow の args に prerun の ci_wait_ceiling_seconds を渡す（単体起動も base の CI 所要時間から決めた上限で待つ。issue #1046）', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('ci_wait_ceiling_seconds: <ci_wait_ceiling_seconds>'), `Workflow の args に ci_wait_ceiling_seconds が無い: ${args}`);
});

test('[priterate-skill-wrapper] prerun 出力・Workflow の args は security review の対象判定（security_review）ではなく opt-in の security_reviewer を持つ（issue #1307）', () => {
  // 判定は workflow が security-codex-relay で取る。wrapper の LLM が転記する値を判定の入力にしない
  const prerunOutput = steps.match(/JSON 1 行（`\{([^}]*)\}`）/);
  const keys = prerunOutput ? prerunOutput[1].split(/,\s*/) : [];
  assert.ok(keys.includes('security_reviewer') && !keys.includes('security_review'), `prerun 出力の一覧: ${prerunOutput?.[1]}`);
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('security_reviewer: <security_reviewer>'), `Workflow の args に security_reviewer が無い: ${args}`);
  assert.ok(!/\bsecurity_review:/.test(args), `Workflow の args に security_review が残っている: ${args}`);
  // pr-iterate-prerun.sh の Output 欄（スクリプトの出力契約）も同じキーを持つ
  const prerunSrc = readFileSync(join(pluginRoot, '_shared/scripts/pr-iterate-prerun.sh'), 'utf8');
  const contract = prerunSrc.match(/^#\s+\{ok, pr, ([^}]*)\}$/m);
  assert.ok(contract && contract[1].split(/,\s*/).includes('security_reviewer') && !contract[1].split(/,\s*/).includes('security_review'), `pr-iterate-prerun.sh の Output 欄: ${contract?.[1]}`);
});

test('[priterate-skill-wrapper] prerun 出力の visual_snapshots を Workflow の args にそのまま転記する（単体起動も基準画像を撮り直す。issue #1412）', () => {
  const prerunOutput = steps.match(/JSON 1 行（`\{([^}]*)\}`）/);
  assert.ok(prerunOutput && prerunOutput[1].split(/,\s*/).includes('visual_snapshots'), `prerun 出力の一覧に visual_snapshots が無い: ${prerunOutput?.[1]}`);
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('visual_snapshots: <visual_snapshots>'), `Workflow の args に visual_snapshots が無い: ${args}`);
  assert.match(steps, /`security_reviewer`・`visual_snapshots`・[^\n]*の値は prerun 出力をそのまま転記し、加工・要約しない/, '転記する値の一覧に visual_snapshots が無い');
  // pr-iterate-prerun.sh の Output 欄（スクリプトの出力契約）も同じキーを持つ
  const prerunSrc = readFileSync(join(pluginRoot, '_shared/scripts/pr-iterate-prerun.sh'), 'utf8');
  const contract = prerunSrc.match(/^#\s+\{ok, pr, ([^}]*)\}$/m);
  assert.ok(contract && contract[1].split(/,\s*/).includes('visual_snapshots'), `pr-iterate-prerun.sh の Output 欄: ${contract?.[1]}`);
});

test('[priterate-skill-wrapper] /pr-iterate <PR> --direction <file> を受け、prerun に --direction を渡し、出力の fix_direction を加工せずに args.fix_direction へ転記する（issue #1122）', () => {
  assert.ok(src.includes('/pr-iterate <PR> --direction <file>'), '--direction 付きの起動形が書かれていない');
  const prerunStep = steps.slice(0, steps.indexOf("EnterWorktree({ path: '<prerun 出力の worktree>' })"));
  assert.ok(prerunStep.includes('prerun に `--direction <file>` を付ける'), `prerun に --direction を渡す手順が無い: ${prerunStep}`);
  assert.ok(prerunStep.includes('stderr を人間に報告して停止する'), 'prerun が --direction を拒否したときの停止が無い');
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('fix_direction: <fix_direction>'), `Workflow の args に fix_direction が無い: ${args}`);
  assert.ok(steps.includes('`fix_direction` は prerun 出力の `fix_direction` を加工・要約・翻訳せずにそのまま転記する'), 'fix_direction を加工せずに転記する指示が無い');
  assert.match(steps, /prerun 出力に `fix_direction` が\s+無ければキーごと省く/, 'fix_direction が無いときに省く指示が無い');
});

test('[priterate-skill-wrapper] Workflow の args に prerun の pr_intent（PR の title・body）を加工せずに渡す（issue #1196）', () => {
  const launch = steps.slice(steps.indexOf("Workflow({ name: 'dev-flow:pr-iterate-run'"));
  const args = launch.slice(0, launch.indexOf('} })'));
  assert.ok(args.includes('pr_intent: <pr_intent>'), `Workflow の args に pr_intent が無い: ${args}`);
  assert.ok(steps.includes('`pr_intent` は prerun 出力の `pr_intent` を加工・要約・翻訳せずにそのまま転記する'), 'pr_intent を加工せずに転記する指示が無い');
  const prerunOutput = steps.match(/JSON 1 行（`\{([^}]*)\}`）/);
  assert.ok(prerunOutput && prerunOutput[1].split(/,\s*/).includes('pr_intent?'), `prerun 出力の一覧に pr_intent が無い: ${prerunOutput?.[1]}`);
  const prerunSrc = readFileSync(join(pluginRoot, '_shared/scripts/pr-iterate-prerun.sh'), 'utf8');
  assert.match(prerunSrc, /^#\s+\{ok, pr, [^}]*\bpr_intent\?[^}]*\}$/m, 'pr-iterate-prerun.sh の Output 欄に pr_intent が無い');
});

test('[priterate-skill-wrapper] 旧名 pr-iterate での Workflow 起動・EnterWorktree のある所での git worktree add・前回 prerun 出力の使い回しを書かない', () => {
  assert.doesNotMatch(src, /Workflow\(\{ name: '(dev-flow:)?pr-iterate'/, '旧名 pr-iterate での起動記述が残っている（alias は作らない）');
  // git で作るのは EnterWorktree tool の無いセッションだけ（ある所で作ると isolation guard が書き込みを拒否する）
  assert.equal(src.split('git worktree add').length, 2, 'git worktree add は tool が無いときの分岐の 1 か所だけ');
  assert.match(src, /`EnterWorktree` tool が無いセッションでは、[^。]*git worktree add/, 'git worktree add が tool の有無で分かれていない');
  const rerun = src.slice(src.indexOf('## 再実行'));
  assert.ok(rerun.includes('手順1 からやり直す') && rerun.includes('epoch'), '再実行で prerun をやり直す（新しい epoch）指示が無い');
});

test('[priterate-skill-wrapper] ok:false は error を人間に報告して停止し、worktree を自動削除しない', () => {
  assert.ok(steps.includes('(c) それ以外の `ok:false` → `error` を verbatim で人間に報告して停止する'), 'ok:false の停止分岐が無い');
  assert.ok(src.includes('worktree は削除しない'), '単体起動の worktree を残す記述が無い');
});

test('[priterate-skill-wrapper] Workflow tool が無いときは workflow-step で同じ workflow を動かし、信頼できない人の PR には使わない', () => {
  const alt = src.slice(src.indexOf('## Workflow tool が無いとき'), src.indexOf('## 再実行'));
  for (const part of ['${CLAUDE_PLUGIN_ROOT}/libexec/workflow-step <run ディレクトリ>', '一字一句そのまま渡す', '加工せずに `result_file` へ書く', '書いた人を信頼できるものだけ']) {
    assert.ok(alt.includes(part), `「${part}」が無い`);
  }
});
