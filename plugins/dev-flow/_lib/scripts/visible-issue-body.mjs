// issue 本文から HTML コメントを除く。dev-flow を起動する人は GitHub の画面で本文を読んで issue を選ぶので、画面に出ない
// `<!-- ... -->` を実装役・質問作成役に渡さない（起動した人が読んでいない命令文が届く）。閉じていないものは末尾まで除く。
//
// コードとして表示される `<!--` は残す: 目印の文字列（`<!-- dev-flow` 等）を書いた issue は普通にあり、一律に除くと
// 後ろの受入条件まで消える。残すのは次の 2 つだけで、GitHub の描画と食い違いうる形は除く側に倒す:
//   - 字下げ 0〜3 のフェンスの中（HTML ブロックの続きでないもの。開始行の info string は画面に出ないので残さない）
//   - 1 行で閉じるコードスパンの中（同じ段落の手前に、対にならない・escape した backtick や HTML タグが無いもの）
//
// CLI: stdin の issue JSON の .body だけを差し替えて stdout に出す。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FENCE_RE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/;
const BULLET_RE = /^ {0,3}[-*+] +\S/;
const HTML_BLOCK_RE = /^[\s>*+\-\d.)]*<(?!!--)[A-Za-z/?!]/;
// 空行をまたいで続く HTML ブロック。中では backtick がコードにならない
const LONG_HTML_RE = /^<(?:(?:pre|script|style|textarea)\b|\?|!(?!--))/i;
const isTableDelimiter = (l) => /^[\s|:>*+-]*$/.test(l) && l.includes('-') && /[|:]/.test(l);

export function stripHtmlComments(body) {
  const lines = body.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  let out = '';
  let fence = null;
  let inComment = false;
  let longHtml = false;
  let html = false; // 段落が HTML ブロック
  let table = false; // 段落に表の区切り行がある（`|` がセルを区切り、`|` をまたぐ backtick は対にならない）
  let blockStart = true;
  let spansOk = true; // 段落のここまでの backtick の対が GitHub の描画と一致すると言える

  for (const [n, raw] of lines.entries()) {
    const line = raw.replace(/[\r\n]+$/, '');
    if (line.trim() === '') blockStart = true;
    else if (blockStart) {
      blockStart = false;
      table = false;
      for (let k = n; k < lines.length && lines[k].trim() !== ''; k++) table ||= isTableDelimiter(lines[k].trim());
    }
    if (fence) {
      const indent = line.match(/^ */)[0].length;
      // 開始行より浅い行はリスト項目を抜け、GitHub ではフェンスも終わる
      if (line.trim() === '' || indent >= fence.indent) {
        out += raw;
        const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
        continue;
      }
      fence = null;
      spansOk = false;
    }
    if (!inComment) {
      if (line.trim() === '') {
        html = false;
        spansOk = true;
        out += raw;
        continue;
      }
      if (HTML_BLOCK_RE.test(line)) html = true;
      const open = line.match(FENCE_RE);
      if (open && !html && !longHtml && !line.includes('<!--')) {
        fence = { indent: open[1].length, char: open[2][0], length: open[2].length };
        spansOk = true;
        out += raw;
        continue;
      }
      if (BULLET_RE.test(line)) spansOk = true; // リスト項目は新しい段落を始める
    }
    let pos = 0;
    while (pos < raw.length) {
      if (inComment) {
        const end = raw.indexOf('-->', pos);
        if (end === -1) break;
        inComment = false;
        pos = end + 3;
        continue;
      }
      if (raw.startsWith('<!--', pos)) {
        inComment = true;
        pos += 4;
        // `<!-->` と `<!--->` はそれだけで閉じたコメント
        const short = raw.slice(pos).match(/^-?>/);
        if (short) {
          inComment = false;
          pos += short[0].length;
        }
        continue;
      }
      if (raw[pos] === '`') {
        const run = raw.slice(pos).match(/^`+/)[0];
        const close = raw.slice(pos + run.length).match(new RegExp(`(?<!\`)\`{${run.length}}(?!\`)`));
        const span = close && raw.slice(pos, pos + run.length + close.index + run.length);
        if (!span || raw[pos - 1] === '\\' || (table && span.includes('|'))) spansOk = false;
        const keep = spansOk && !html && !longHtml ? span : run;
        out += keep;
        pos += keep.length;
        continue;
      }
      if (raw[pos] === '<' && /^<[A-Za-z/?!]/.test(raw.slice(pos, pos + 2))) {
        spansOk = false; // 属性値・autolink の中の backtick は対に数えられない
        if (LONG_HTML_RE.test(raw.slice(pos))) longHtml = true;
      }
      out += raw[pos];
      pos += 1;
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const issue = JSON.parse(readFileSync(0, 'utf8'));
  if (typeof issue.body === 'string') issue.body = stripHtmlComments(issue.body);
  process.stdout.write(JSON.stringify(issue));
}
