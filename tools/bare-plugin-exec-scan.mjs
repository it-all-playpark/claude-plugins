#!/usr/bin/env node
// tools/bare-plugin-exec-scan.mjs
// plugin の実行物（plugins/<plugin>/libexec/<name>）の名前が、実行位置（コマンドの先頭）に bare のまま書かれている
// 箇所を plugins/ から探す。Usage: node tools/bare-plugin-exec-scan.mjs [--root <repo root>]
//
// plugin の実行物は PATH に載らない（top-level bin/ を持つ plugin は claude.ai の配布に載らない）ので、bare 名の
// コマンドは command not found になる。実行させる文は plugin の場所からの絶対パス（workflow は
// `<plugin_root>/libexec/<name>`、SKILL.md・agent は `${CLAUDE_PLUGIN_ROOT}/libexec/<name>`）で書く。
//
// 見る位置（名前の直前がパスの一部 `/` ならどれにも当たらない）:
//   - *.md（frontmatter を除く）: コードフェンスの中の行頭、インラインコードの先頭（`<name> <引数>`）
//   - *.js / *.mjs（コメント行を除く）: 文字列の中の改行（\n）の直後とバッククォートの直後（`<name> <引数>`）
//   - *.sh（コメント行を除く）: 行頭、`$(`・`&&`・`||`・`|`・`;` の直後、`exec` / `bash` の直後
//     `if`・`elif`・`while`・`until`・`then`・`do`・`else`・`!` の直後（空白を挟む）
// 対象外: 人が読む説明（README.md）・dev-flow の pipeline の説明文書（plugins/dev-flow/dev-flow/references/。workflow の
// 動きを説明する文書で、実行させる文は workflow の prompt が持つ）・テスト（*.test.* / *.bats / test-helpers / tests /
// fixtures）・実行物そのもの（libexec/）・生成コピー（_lib/core/）・分類表（bin-sandbox.tsv）。引数を伴わない名前だけの
// 言及は実行させる文とみなさない。symlink は辿らない（repo の中を指すリンクの先は、実体の場所で走査される）。
//
// stdout に `<path>:<line>` を 1 件 1 行で出し、1 件でもあれば exit 1。行の中身は出さない（PR が置いたリンク等で repo の外の
// ファイルを読んでも、その中身がテストのログに流れない）。

import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'libexec', 'test-helpers', 'tests', 'fixtures']);
const SKIP_FILE = /(\.test\.[a-z]+|\.bats)$|^README\.md$|^bin-sandbox\.tsv$/;
const DESCRIPTIVE_DOCS = join('plugins', 'dev-flow', 'dev-flow', 'references');

// symlink でない実ディレクトリか
const isRealDir = (p) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

function walk(dir) {
  if (!isRealDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : walk(p);
    return entry.isFile() && !SKIP_FILE.test(entry.name) ? [p] : [];
  });
}

/** plugins/<plugin>/libexec の全エントリ名（重複なし）。 */
export function libexecNames(root) {
  const plugins = join(root, 'plugins');
  const names = new Set();
  for (const plugin of readdirSync(plugins)) {
    const dir = join(plugins, plugin, 'libexec');
    if (isRealDir(join(plugins, plugin)) && isRealDir(dir)) for (const name of readdirSync(dir)) names.add(name);
  }
  return [...names].sort((a, b) => b.length - a.length);
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 1 ファイルの中身から、bare 名が実行位置にある行番号（1 始まり）を返す。 */
export function bareExecLines(file, text, names) {
  if (names.length === 0) return [];
  const alt = `(?:${names.map(escape).join('|')})`;
  const arg = '[ \\t]+[!-~]';
  const lines = text.split('\n');
  const hits = [];
  if (file.endsWith('.md')) {
    const inline = new RegExp(`\`${alt}${arg}`);
    const fenced = new RegExp(`^[ \\t]*${alt}(?:[ \\t]|$)`);
    let start = 0;
    if (lines[0] === '---') start = lines.indexOf('---', 1) + 1;
    let inFence = false;
    for (let i = start; i < lines.length; i++) {
      if (/^[ \t]*```/.test(lines[i])) { inFence = !inFence; continue; }
      if ((inFence && fenced.test(lines[i])) || inline.test(lines[i])) hits.push(i + 1);
    }
  } else if (/\.(js|mjs)$/.test(file)) {
    const inString = new RegExp(`(?:\\\\n|\`)${alt}${arg}`);
    lines.forEach((line, i) => {
      if (/^[ \t]*(\/\/|\/\*|\*)/.test(line)) return;
      if (inString.test(line)) hits.push(i + 1);
    });
  } else if (file.endsWith('.sh')) {
    // キーワードは単語として立っているもの（直前が行頭・空白・`;`・`&`・`|`・`(`）だけを見る（`if_x`・`doctor` は当たらない）
    const keyword = '(?:^|[ \\t;&|(])(?:if|elif|while|until|then|do|else|!)[ \\t]+';
    const command = new RegExp(`(?:^[ \\t]*(?:(?:exec|bash)[ \\t]+)?|\\$\\([ \\t]*|&&[ \\t]*|\\|\\|?[ \\t]*|;[ \\t]*|${keyword})${alt}(?:[ \\t]|$)`);
    lines.forEach((line, i) => {
      if (/^[ \t]*#/.test(line)) return;
      if (command.test(line)) hits.push(i + 1);
    });
  }
  return hits;
}

export function scan(root) {
  const names = libexecNames(root);
  return walk(join(root, 'plugins')).flatMap((file) => {
    if (!/\.(md|js|mjs|sh)$/.test(file) || relative(root, file).startsWith(DESCRIPTIVE_DOCS)) return [];
    return bareExecLines(file, readFileSync(file, 'utf8'), names).map((n) => `${relative(root, file)}:${n}`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const root = argv[0] === '--root' && argv[1] ? argv[1] : join(dirname(fileURLToPath(import.meta.url)), '..');
  const found = scan(root);
  if (found.length > 0) {
    process.stdout.write(`${found.join('\n')}\n`);
    process.exit(1);
  }
}
