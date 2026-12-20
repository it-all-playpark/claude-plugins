#!/usr/bin/env node
// tools/sync-core-copies.mjs
// playpark-core の正本を、それを使う plugin の `_lib/core/` に生成コピーする。
// Usage: node tools/sync-core-copies.mjs [--write|--check] [--root <repo root>]
//
// plugin は install 時に version ごとの別ディレクトリに置かれ、`../` で他の plugin に届かない。PATH に plugin の
// 実行物を載せない（claude.ai の plugin 配布は top-level bin/ を持つ plugin を拒否する）ので、実行時に core を
// 探す手段も無い。そのため core の共有ファイルは各 plugin が自分の中にコピーを持ち、script は自分の場所
// （SCRIPT_DIR）起点の相対パスで読む。コピーは core 内と同じ相対配置で置く（journal.sh の
// `../../_lib/common.sh` がコピーの中で解決する）。
//
// コピーは生成物で、直接編集しない。編集は正本（plugins/playpark-core/）で行い --write で再生成する。
// --check は CI（lint.yml）で走り、正本とずれたコピー・列挙に無いコピーがあれば exit 1。
//
// Named exports:
//   CORE_PLUGIN / CORE_FILES / CONSUMER_PLUGINS  - 正本の場所・コピーするファイル・コピー先の plugin
//   GENERATED_MARK                               - 生成コピーの先頭に入る行の目印
//   renderCopy(src, rel)                         - 正本の中身からコピーの中身を作る
//   planCopies(root)                             - [{ path, content }]（コピー先の絶対パスと期待する中身）
//   syncCoreCopies(root, { write })              - { results: [{ file, changed }], stray: [file] }

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, lstatSync, chmodSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORE_PLUGIN = 'playpark-core';
export const CORE_FILES = ['_lib/common.sh', 'journal/scripts/journal.sh'];
export const CONSUMER_PLUGINS = ['dev-flow', 'playpark-skills'];
export const GENERATED_MARK = '# 生成物・直接編集禁止';

// 目印の行は shebang の直後に入れる（shebang は 1 行目でなければ効かない）。
export function renderCopy(src, rel) {
  const header = `${GENERATED_MARK} — 正本は plugins/${CORE_PLUGIN}/${rel}。正本を編集して tools/sync-core-copies.mjs --write で再生成する`;
  const lines = src.split('\n');
  if (lines[0].startsWith('#!')) return [lines[0], header, ...lines.slice(1)].join('\n');
  return [header, ...lines].join('\n');
}

// 正本・コピー先の root より下の経路に symlink があれば止める。辿ると --write が repo の外のファイルを上書きして
// 権限を変え、repo の外の中身をコピーに取り込む。
function assertNoSymlink(root, path) {
  let p = root;
  for (const part of relative(root, path).split(sep)) {
    p = join(p, part);
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${relative(root, p)} が symlink（正本とコピー先は repo の中の実ファイルに限る）`);
    }
  }
}

export function planCopies(root) {
  const plans = [];
  for (const plugin of CONSUMER_PLUGINS) {
    for (const rel of CORE_FILES) {
      const srcPath = join(root, 'plugins', CORE_PLUGIN, rel);
      const path = join(root, 'plugins', plugin, '_lib', 'core', rel);
      assertNoSymlink(root, srcPath);
      assertNoSymlink(root, path);
      plans.push({ path, content: renderCopy(readFileSync(srcPath, 'utf8'), rel) });
    }
  }
  return plans;
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(p) : [p];
  });
}

export function syncCoreCopies(root, { write }) {
  const plans = planCopies(root);
  const results = plans.map(({ path, content }) => {
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const changed = current !== content;
    if (changed && write) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, 'utf8');
      chmodSync(path, 0o755);
    }
    return { file: relative(root, path), changed };
  });
  // `_lib/core/` は生成物だけを置く場所。列挙に無いファイルは正本を持たないので --check で落とす
  const planned = new Set(plans.map((p) => p.path));
  const stray = CONSUMER_PLUGINS
    .flatMap((plugin) => listFiles(join(root, 'plugins', plugin, '_lib', 'core')))
    .filter((p) => !planned.has(p))
    .map((p) => relative(root, p));
  return { results, stray };
}

const USAGE = 'Usage: node tools/sync-core-copies.mjs [--write|--check] [--root <repo root>]\n';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  let write = false;
  let check = false;
  let root = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--write') write = true;
    else if (argv[i] === '--check') check = true;
    else if (argv[i] === '--root' && argv[i + 1]) root = argv[++i];
    else {
      process.stderr.write(`Unknown argument: ${argv[i]}\n${USAGE}`);
      process.exit(2);
    }
  }
  if (write === check) {
    process.stderr.write(`Exactly one of --write or --check is required.\n${USAGE}`);
    process.exit(2);
  }
  if (root === null) root = join(dirname(fileURLToPath(import.meta.url)), '..');

  try {
    const { results, stray } = syncCoreCopies(root, { write });
    const drifted = results.filter((r) => r.changed);
    if (check) {
      if (drifted.length > 0 || stray.length > 0) {
        process.stderr.write('sync-core-copies: generated copies out of date:\n');
        for (const r of drifted) process.stderr.write(`  ${r.file}: 正本と一致しない\n`);
        for (const f of stray) process.stderr.write(`  ${f}: 正本の無いファイル\n`);
        process.exit(1);
      }
      process.exit(0);
    }
    for (const r of drifted) process.stdout.write(`updated: ${r.file}\n`);
    if (drifted.length === 0) process.stdout.write('sync-core-copies: all generated copies are up to date.\n');
    if (stray.length > 0) {
      for (const f of stray) process.stderr.write(`sync-core-copies: ${f}: 正本の無いファイル（git rm で消す）\n`);
      process.exit(1);
    }
  } catch (err) {
    process.stderr.write(`sync-core-copies error: ${err.message}\n`);
    process.exit(1);
  }
}
