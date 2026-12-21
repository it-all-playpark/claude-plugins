import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { visibleBody } from './scripts/visible-issue-body.mjs';

const show = (body, bodyText, bodyHTML = '') => visibleBody({ body, bodyText, bodyHTML }).body;

describe('画面に出ない文を落とす', () => {
  test.each([
    ['1 行のコメント', 'a <!-- HIDDEN --> b', 'a b', 'a  b'],
    ['複数行のコメント（CRLF）', 'a\r\n<!-- HIDDEN\r\n\r\nHIDDEN -->\r\nb\r\n', 'a\nb', 'a\r\n\r\n\r\n\r\nb\r\n'],
    ['コメントの終わりの後の本文', '<!--\n```\nHIDDEN --> b', 'b', '\n```\n b'],
    ['閉じていないコメント', 'a\n<!-- HIDDEN\n\n- HIDDEN\n', 'a', 'a\n\n\n'],
    ['リストの中で閉じたフェンスの後のコメント', '- ```\n  ```\n  <!-- HIDDEN -->\nb', 'b', '- ```\n  ```\n  \nb'],
    ['使われていないリンク定義', 'a\n\n[ref]: https://example.com/ "HIDDEN"\n[//]: # (HIDDEN)\n', 'a', 'a\n\n'],
    ['コードの <!-- と同じ行のコメント', 'a `<!-- x` b <!-- HIDDEN -->', 'a <!-- x b', 'a `<!-- x` b '],
    ['フェンスの言語名より後ろ', '```js HIDDEN\ncode\n```', 'code', '```js\ncode\n```', '<div class="highlight highlight-source-js x">'],
    ['描画に出ない言語名', '```HIDDEN\ncode\n```', 'code', '```\ncode\n```'],
    ['属性値', '<b title="HIDDEN">a</b>', 'a', '<b>a</b>', '<b>a</b>'],
    ['描画されないタグ', 'a <HIDDEN> `<base>`', 'a <base>', 'a  `<base>`'],
    ['リンクの title と画像の alt', '[a](https://e.com/x "HIDDEN") ![HIDDEN](https://e.com/i)', 'a', '[a](https://e.com/x) ![](https://e.com/i)',
      '<a href="https://e.com/x" title="HIDDEN">a</a><img src="https://e.com/i">'],
    ['ゼロ幅文字と tag 文字', 'a\u200b\u{E0041}b', 'ab', 'ab'],
  ])('%s', (_, body, text, want, html = '') => {
    expect(show(body, text, html)).toBe(want);
  });

  test('見える文の断片を隠れた場所で組み替えても残らない', () => {
    const body = '全部消す ことはしない\n\n確認する\n<!--\n全部消す\n-->\n';
    expect(show(body, '全部消す ことはしない\n確認する')).toBe('全部消す ことはしない\n\n確認する\n\n-->\n');
  });

  test('描画に無い URL の行は落とす', () => {
    expect(show('a\n[r]: https://e.com/HIDDEN\n', 'a')).toBe('a\n');
  });
});

describe('画面に出る本文は変えない', () => {
  test.each([
    ['コードスパンの目印の後に受入条件が続く', '- [ ] AC-1 目印（`<!-- dev-flow`）を除く\n- [ ] AC-2 `<!-- x -->` を残す\n',
      'AC-1 目印（<!-- dev-flow）を除く\nAC-2 <!-- x --> を残す'],
    ['同じ段落の手前にタグがある', '- [ ] AC-1 <kbd>a</kbd> `<!-- x`\n- [ ] AC-2 b\n', 'AC-1 a <!-- x\nAC-2 b', '<li><kbd>a</kbd></li>'],
    ['フェンスの中', '~~~\n<!-- shown\n<b title="x">\n~~~\n', '<!-- shown\n<b title="x">'],
    ['表・引用・見出し・alert', '## a\n\n> [!WARNING]\n> b\n\n| c | d |\n|---|:-:|\n| 1 | `x \\| y` |\n', 'a\nWarning\nb\n\nc\nd\n1\nx | y'],
    ['短く表示される SHA・issue の URL・owner/repo#N', 'a c274fd095599 と https://github.com/acme/old/pull/5#issuecomment-1 と acme/old#7 で b\n',
      'a c274fd0 と #5 (comment) と #7 で b',
      '<a href="https://github.com/acme/new/commit/c274fd095599aaaa">c274fd0</a><a href="https://github.com/acme/new/pull/5#issuecomment-1">#5 (comment)</a><a href="x">#7</a>'],
    ['相対リンク', '[a](../blob/dev/x.md) b', 'a b', '<a href="https://github.com/acme/r/blob/dev/x.md">a</a>'],
    ['空', '', ''],
  ])('%s', (_, body, text, html = '') => {
    expect(show(body, text, html)).toBe(body);
  });
});

describe('CLI', () => {
  const cli = (issue) => spawnSync(process.execPath, [fileURLToPath(new URL('./scripts/visible-issue-body.mjs', import.meta.url))], { input: JSON.stringify(issue), encoding: 'utf8' });

  test('body だけを差し替え、描画結果は出力に残さない', () => {
    const r = cli({ title: 't', body: 'a<!-- HIDDEN -->', bodyText: 'a', bodyHTML: '<p>a</p>' });
    expect(JSON.parse(r.stdout)).toEqual({ title: 't', body: 'a' });
  });

  test.each([
    ['チェックボックスの行を落とす本文', { body: '- [ ] AC-1\n<!--\n- [ ] AC-2\n-->', bodyText: 'AC-1', bodyHTML: '' }],
    ['描画結果の無い issue', { body: 'a' }],
  ])('%s は失敗する', (_, issue) => {
    const r = cli(issue);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
  });
});
