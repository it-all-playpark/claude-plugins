// tools/sync-core-copies.test.mjs
// playpark-core の正本を各 plugin の `_lib/core/` へ生成コピーする tools/sync-core-copies.mjs の検査。
// 一時の repo root に正本を置き、--write がコピーを作り、--check が正本とのずれ・正本の無いファイルを exit 1 で
// 落とすことを CLI ごと確かめる。最後に本 repo の生成コピーが正本と一致することを確かめる。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, symlinkSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONSUMER_PLUGINS, CORE_FILES, CORE_PLUGIN, GENERATED_MARK, renderCopy, syncCoreCopies } from './sync-core-copies.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'sync-core-copies.mjs');
const cli = (root, mode) => spawnSync('node', [CLI, mode, '--root', root], { encoding: 'utf8' });

function withFixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'core-copies-'));
  try {
    for (const rel of CORE_FILES) {
      const p = join(root, 'plugins', CORE_PLUGIN, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, `#!/usr/bin/env bash\necho "${rel}"\n`);
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('[sync-core-copies] renderCopy は shebang を 1 行目に残し、直後に「生成物・直接編集禁止」と正本の場所の行を入れる', () => {
  const lines = renderCopy('#!/usr/bin/env bash\necho hi\n', '_lib/common.sh').split('\n');
  assert.equal(lines[0], '#!/usr/bin/env bash');
  assert.ok(lines[1].startsWith(GENERATED_MARK) && lines[1].includes(`plugins/${CORE_PLUGIN}/_lib/common.sh`), lines[1]);
  assert.deepEqual(lines.slice(2), ['echo hi', '']);
  assert.ok(renderCopy('echo hi\n', 'x.sh').startsWith(`${GENERATED_MARK} `), 'shebang の無い正本は先頭行に入れる');
});

test('[sync-core-copies] --write は使う側の全 plugin に core と同じ相対配置で実行できるコピーを作り、直後の --check は exit 0', () => {
  withFixture((root) => {
    assert.equal(cli(root, '--check').status, 1, 'コピーが無い状態の --check は落ちる');
    assert.equal(cli(root, '--write').status, 0);
    for (const plugin of CONSUMER_PLUGINS) {
      for (const rel of CORE_FILES) {
        const copy = join(root, 'plugins', plugin, '_lib', 'core', rel);
        assert.equal(readFileSync(copy, 'utf8'), renderCopy(readFileSync(join(root, 'plugins', CORE_PLUGIN, rel), 'utf8'), rel));
        assert.ok(statSync(copy).mode & 0o100, `${copy} が実行できない`);
        const run = spawnSync('bash', [copy], { encoding: 'utf8' });
        assert.equal(run.stdout, `${rel}\n`, 'コピーは正本と同じ動きをする');
      }
    }
    assert.equal(cli(root, '--check').status, 0);
  });
});

test('[sync-core-copies] --check は正本の変更・コピーの手編集・正本の無いファイルを、ファイル名を出して exit 1 にする', () => {
  withFixture((root) => {
    cli(root, '--write');
    const copy = join('plugins', CONSUMER_PLUGINS[0], '_lib', 'core', CORE_FILES[0]);

    // 正本だけを変えた（--write を忘れた）
    const src = join(root, 'plugins', CORE_PLUGIN, CORE_FILES[0]);
    writeFileSync(src, `${readFileSync(src, 'utf8')}echo changed\n`);
    const stale = cli(root, '--check');
    assert.equal(stale.status, 1);
    assert.ok(stale.stderr.includes(copy), stale.stderr);
    assert.equal(cli(root, '--write').status, 0);
    assert.equal(cli(root, '--check').status, 0);

    // コピーを直接編集した
    writeFileSync(join(root, copy), `${readFileSync(join(root, copy), 'utf8')}echo edited\n`);
    const edited = cli(root, '--check');
    assert.equal(edited.status, 1);
    assert.ok(edited.stderr.includes(copy), edited.stderr);
    cli(root, '--write');

    // 列挙に無いファイルを _lib/core/ に置いた
    const stray = join('plugins', CONSUMER_PLUGINS[0], '_lib', 'core', 'extra.sh');
    writeFileSync(join(root, stray), 'echo x\n');
    const withStray = cli(root, '--check');
    assert.equal(withStray.status, 1);
    assert.ok(withStray.stderr.includes(stray), withStray.stderr);
  });
});

test('[sync-core-copies] 正本・コピー先の経路に symlink があれば、何も書かずに exit 1 で落ち、リンク先に触れない', () => {
  // [symlink を置く場所, リンク先がディレクトリか]
  const copyDir = join('plugins', CONSUMER_PLUGINS.at(-1), '_lib', 'core');
  const cases = [
    [join(copyDir, CORE_FILES[0]), false],
    [copyDir, true],
    [join('plugins', CORE_PLUGIN, CORE_FILES[0]), false],
  ];
  for (const [link, isDir] of cases) {
    withFixture((root) => {
      const outside = mkdtempSync(join(tmpdir(), 'core-copies-outside-'));
      try {
        const victim = join(outside, 'victim');
        writeFileSync(victim, 'SECRET\n');
        chmodSync(victim, 0o600);
        rmSync(join(root, link), { force: true });
        mkdirSync(dirname(join(root, link)), { recursive: true });
        symlinkSync(isDir ? outside : victim, join(root, link));

        const res = cli(root, '--write');
        assert.equal(res.status, 1, link);
        assert.ok(res.stderr.includes(`${link} が symlink`), res.stderr);
        assert.equal(readFileSync(victim, 'utf8'), 'SECRET\n');
        assert.equal(statSync(victim).mode & 0o777, 0o600);
        assert.ok(!existsSync(join(outside, CORE_FILES[0])), 'リンク先のディレクトリに書いた');
        assert.ok(!existsSync(join(root, 'plugins', CONSUMER_PLUGINS[0], '_lib', 'core', CORE_FILES[0])), '検査の前に書いた');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  }
});

test('[sync-core-copies] 本 repo の生成コピーは正本と一致し、正本の無いファイルを持たない', () => {
  const { results, stray } = syncCoreCopies(join(here, '..'), { write: false });
  assert.deepEqual(results.filter((r) => r.changed).map((r) => r.file), [], '正本を編集したら tools/sync-core-copies.mjs --write で再生成する');
  assert.deepEqual(stray, []);
  assert.equal(results.length, CONSUMER_PLUGINS.length * CORE_FILES.length);
});
