// tools/bare-plugin-exec-scan.test.mjs
// tools/bare-plugin-exec-scan.mjs の bareExecLines が、*.sh の制御構文のキーワード（if / elif / while / until / then /
// do / else / !）の直後に書かれた bare 名を実行位置として見つけることの検査。行頭・`$(`・`&&` 等の位置と *.md / *.js の
// 走査は tests/no-bare-plugin-exec.bats が CLI ごと確かめる。

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { bareExecLines } from './bare-plugin-exec-scan.mjs';

const NAMES = ['ac-lint'];
const sh = (text) => bareExecLines('scripts/a.sh', text, NAMES);

for (const [keyword, line] of [
  ['if', 'if ac-lint --x; then'],
  ['elif', 'elif ac-lint --x; then'],
  ['while', 'while ac-lint --x; do'],
  ['until', 'until ac-lint --x; do'],
  ['then', 'if [ -f "$f" ]; then ac-lint --x; fi'],
  ['do', 'for f in *.md; do ac-lint "$f"; done'],
  ['else', 'if [ -f "$f" ]; then :; else ac-lint --x; fi'],
  ['!', 'if ! ac-lint --x; then'],
]) {
  test(`*.sh: ${keyword} の直後の bare 名を引数つきで見つけ、その行番号を返す`, () => {
    assert.deepEqual(sh(`#!/usr/bin/env bash\n${line}\n`), [2]);
    assert.deepEqual(sh(`set -e\n\n\t${line.replace(`${keyword} `, `${keyword} \t`)}\n`), [3]);
  });
}

test('*.sh: 行頭に単独で立つ then / do / else の直後の bare 名を見つける', () => {
  assert.deepEqual(sh('if [ -f "$f" ]\nthen ac-lint --x\nelse ac-lint --y\nfi\nwhile read -r f\n  do ac-lint "$f"\ndone\n'), [2, 3, 6]);
});

test('*.sh: キーワードが単語の一部である場合は当たらない', () => {
  for (const line of [
    'if_x ac-lint --x',
    'doctor ac-lint --x',
    'undo ac-lint --x',
    'elsewhere ac-lint --x',
    'meanwhile ac-lint --x',
    'my-if ac-lint --x',
    '[ "$a" != ac-lint ]',
  ]) assert.deepEqual(sh(`${line}\n`), [], line);
});

test('*.sh: コメント行のキーワードの直後は当たらない', () => {
  assert.deepEqual(sh('# if ac-lint --x; then\n  # while ! ac-lint --x; do\n'), []);
});

test('*.sh: キーワードの直後でも、パスの一部（/libexec/ac-lint）は当たらない', () => {
  assert.deepEqual(sh([
    'if "$SCRIPT_DIR/../libexec/ac-lint" --x; then',
    'if ! ${CLAUDE_PLUGIN_ROOT}/libexec/ac-lint --x; then',
    'while /libexec/ac-lint --x; do',
    'for f in *.md; do ./libexec/ac-lint "$f"; done',
  ].join('\n')), []);
});

test('*.sh 以外では、キーワードの直後という理由だけでは当たらない', () => {
  assert.deepEqual(bareExecLines('scripts/a.mjs', 'const s = "if ac-lint --x; then";\n', NAMES), []);
});
