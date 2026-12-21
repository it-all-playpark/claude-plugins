import { describe, expect, test } from 'vitest';
import { stripHtmlComments } from './scripts/visible-issue-body.mjs';

describe('画面に出ない HTML コメントを除く', () => {
  test.each([
    ['1 行', 'a <!-- HIDDEN --> b', 'a  b'],
    ['複数行・空行またぎ（CRLF）', 'a\r\n<!-- HIDDEN\r\n\r\nHIDDEN -->\r\nb\r\n', 'a\r\n\r\nb\r\n'],
    ['閉じていないものは末尾まで', 'a\n<!-- HIDDEN\n\n- [ ] HIDDEN\n', 'a\n'],
    ['コメントの中のフェンス・backtick', '<!--\n```\nHIDDEN --> b ` c', ' b ` c'],
    ['短い閉じ方の後は本文', '<!-->a<!--->b', 'ab'],
  ])('%s', (_, body, want) => {
    expect(stripHtmlComments(body)).toBe(want);
  });

  test.each([
    ['escape した backtick', '\\` <!-- HIDDEN --> `'],
    ['手前の行の backtick と対になる', 'a `\nb ` <!-- HIDDEN --> `'],
    ['字下げした行はリスト項目でなく段落の続き', 'a `\n     - b ` <!-- HIDDEN --> `'],
    ['表のセルをまたぐ backtick', '| a | b |\n|---|---|\n| ` | ` ` <!-- HIDDEN --> ` |'],
    ['属性値の中の backtick', '<a title="`"> <!-- HIDDEN --> `'],
    ['HTML ブロックの中のフェンス', '<div>\n```\n<!-- HIDDEN -->\n```'],
    ['空行をまたぐ HTML ブロックの中のフェンス', '<pre>\n\n```\n<!-- HIDDEN -->\n```'],
    ['リスト項目を抜けて終わったフェンス', '- a\n  ```\n<!-- HIDDEN -->\n  ```'],
    ['フェンスの info string', '```js <!-- HIDDEN -->\ncode\n```'],
    ['閉じた後のフェンス', '```\ncode\n```\n<!-- HIDDEN -->'],
  ])('コードに見せかけた形も除く: %s', (_, body) => {
    expect(stripHtmlComments(body)).not.toContain('HIDDEN');
  });
});

describe('画面に出る本文は変えない', () => {
  test.each([
    ['コードスパンの目印の後に受入条件が続く', '- [ ] AC-1 目印（`<!-- dev-flow`）を除く。`あり|なし`\n- [ ] AC-2 `<!-- x -->` を残す\n'],
    ['フェンスの中', 'a\n```html\n<!-- shown -->\n```\nb\n'],
    ['~~~ と長いフェンス', '~~~\n```\n<!-- shown\n~~~\n\n````\n```\n<!-- shown\n````\n'],
    ['別の段落に表がある', '| a | b |\n|---|---|\n\n- [ ] AC-1 `a | b` と `<!-- shown` を残す\n- [ ] AC-2 続き\n'],
    ['二重 backtick', '`` ` <!-- shown `` b'],
    ['コメントの無い本文（CRLF・末尾改行・比較記号）', '## 背景\r\n\r\na < b -> c --> d\r\n\n'],
    ['空', ''],
  ])('%s', (_, body) => {
    expect(stripHtmlComments(body)).toBe(body);
  });
});
