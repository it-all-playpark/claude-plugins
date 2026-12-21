// issue 本文を、GitHub の画面に出る行だけにする。dev-flow を起動する人は画面で本文を読んで issue を選ぶので、画面に出ない文
// （HTML コメント・使われていないリンク定義・属性値・リンクの title 等）を実装役・質問作成役に渡さない。
//
// Markdown を自前で読み分けず、GitHub が描画した結果（REST の body_text / body_html）を正とする: 読み分けは GitHub の描画と
// 食い違う書き方が必ず残り、そこから隠れた文が届く。各行は次の順に試し、残る文がすべて body_text にある最初の形を残す。
//   1. そのまま（コードとして見えている `<!-- x` や `<b title="x">` はここで残る）
//   2. HTML コメントと描画されないタグを、残る文が長い順に除いた形（同じ行のコードの `<!--` を巻き込まない）
//   3. さらにタグの属性・リンクの title と参照名・画像の alt・描画に出ないフェンスの言語名も除いた形
// どれも body_text に無い行は落とす。照合は空白と Markdown の記号を無視し、body_text を前から順に消費する: 残る文は画面の文の
// 並びのままの部分列になり、見える文の断片を隠れた場所で組み替えても残らない。URL・リンク先・commit の SHA・owner/repo#N は
// 画面では省略や別の表記になるので、body_html にあれば認める。
//
// CLI: stdin の issue JSON（body・bodyText・bodyHTML）を読み、.body を差し替え bodyText / bodyHTML を外して stdout に出す。
// チェックボックスの行を落としたら exit 1（受入条件を黙って減らさない）。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const URL_RE = /https?:\/\/[^\s<>()"'`|\\]+/g;
// 画面に見えない文字（ゼロ幅・tag 文字・異体字選択子の補助領域）
const INVISIBLE_RE = /[\p{Cf}\u{E0100}-\u{E01EF}]/gu;
const CHECKBOX_RE = /^[\s>]*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s/;

// `<!--` は記号を落としても区別が残るように 1 文字に置き換える
const squash = (s) => s.replace(/<!--/g, '\u0001').replace(/[^\p{L}\p{N}\p{S}\u0001]|[`^~|<>+=$]/gu, '');

const unescapeHtml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

const FENCE_RE = /^([\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(?:`{3,}|~{3,}))[ \t]*([\w+#.-]*)[ \t]*$/;
const ALERT_RE = /^\s*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/;
const TAG_RE = /<\/?([A-Za-z][\w-]*)\s*\/?>/g;
// 1 行の中で組み合わせを試す部品の上限。超えたらすべて除く
const MAX_PARTS = 6;

const dropAttributes = (line) => line
  .replace(/^([\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(?:`{3,}(?=[^`]*$)|~{3,})[ \t]*[\w+#.-]*).*$/, '$1')
  .replace(/<(\/?[A-Za-z][\w-]*)\s[^<>]*>/g, '<$1>')
  .replace(/!\[[^\]]*\]/g, '![]')
  .replace(/\]\[[^\]]*\]/g, ']')
  .replace(/(\]\(\s*<?[^\s()<>]+>?)\s+(?:"[^"]*"|'[^']*'|\([^()]*\))\s*\)/g, '$1)');

// line から parts（[開始, 終わり]。重なってよい）の部分集合を除いた形を、残る文が長い順に（除きすぎて見える文を落とさない）
function without(line, parts) {
  const masks = parts.length > MAX_PARTS ? [-1] : Array.from({ length: (1 << parts.length) - 1 }, (_, n) => n + 1);
  return masks.map((mask) => {
    const removed = parts.filter((_, k) => mask === -1 || mask & (1 << k));
    return Array.from({ length: line.length }, (_, n) => (removed.some(([from, to]) => n >= from && n < to) ? '' : line[n])).join('');
  }).sort((a, b) => b.length - a.length);
}

const LIST_MARKER_RE = /^[\s>]*(?:[-*+]\s+)?(?:\d+[.)]\s+)?(?:\[[ xX]\]\s)?/;
const GAP = '\u0002';

export function visibleBody({ body, bodyText, bodyHTML }) {
  const text = squash(bodyText);
  const html = unescapeHtml(bodyHTML);
  let pos = 0;

  // 画面の文に pos から順に現れれば、その終わりの位置。現れなければ -1
  const consume = (s) => {
    let at = pos;
    for (const piece of s.split(GAP).map(squash)) {
      const found = text.indexOf(piece, at);
      if (found === -1) return -1;
      at = found + piece.length;
    }
    return at;
  };
  const inHtml = (token, needle) => (needle !== '' && html.includes(needle) ? GAP : token);
  const gapLinks = (s) => s
    .replace(/\]\(\s*<?([^\s()<>]+)>?\s*\)/g, (m, to) => (inHtml(m, to.replace(/^(?:\.{0,2}\/)+/, '')) === GAP ? `]${GAP}` : m))
    // 改名した repo への参照は今の名前で描画されるので、GitHub の URL は repo より後ろで比べる
    .replace(URL_RE, (url) => (inHtml(url, url) === GAP ? GAP : inHtml(url, url.match(/^https:\/\/github\.com\/[^/]+\/[^/]+(\/.+)$/)?.[1] ?? '')))
    .replace(/[\w.-]+\/[\w.-]+#(\d+)/g, (m, n) => inHtml(m, `#${n}</a>`))
    .replace(/\b[0-9a-f]{7,40}\b/g, (sha) => inHtml(sha, `/commit/${sha}`));
  const isRendered = (name) => new RegExp(`<${name}[ />]`, 'i').test(bodyHTML);
  const match = (line) => {
    if (ALERT_RE.test(line) || FENCE_RE.exec(line)?.[2] === '') return pos;
    const lang = FENCE_RE.exec(line)?.[2];
    if (lang) return html.includes(`lang="${lang}"`) || html.includes(`highlight-source-${lang} `) ? pos : -1;
    const rest = line.replace(LIST_MARKER_RE, '');
    const plain = unescapeHtml(rest.replace(TAG_RE, (tag, name) => (isRendered(name) ? '' : tag)));
    // 早い位置に当たる読み方を採る（後ろの同じ文まで飛ぶと、間の見える行が落ちる）
    const ends = [rest, plain, gapLinks(rest), gapLinks(plain)].map(consume).filter((e) => e !== -1);
    return ends.length > 0 ? Math.min(...ends) : -1;
  };

  function* candidates(line) {
    for (const base of [line, dropAttributes(line)]) {
      yield base;
      const parts = [
        ...[...base.matchAll(/<!--(?=(.*?(?:-->|$)))/g)].map((m) => [m.index, m.index + 4 + m[1].length]),
        ...[...base.matchAll(/^.*?-->/g)].map((m) => [0, m[0].length]), // 前の行から続くコメントの終わり
        ...[...base.matchAll(TAG_RE)].filter((m) => !isRendered(m[1])).map((m) => [m.index, m.index + m[0].length]),
      ];
      if (parts.length > 0) yield* without(base, parts);
    }
    const fence = FENCE_RE.exec(dropAttributes(line));
    if (fence) yield fence[1];
  }

  const dropped = [];
  let out = '';
  for (const raw of body.replace(INVISIBLE_RE, '').match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []) {
    const line = raw.replace(/[\r\n]+$/, '');
    let kept;
    for (const candidate of candidates(line)) {
      const end = match(candidate);
      if (end === -1) continue;
      pos = end;
      kept = candidate;
      break;
    }
    if (kept === undefined) dropped.push(line);
    else out += kept + raw.slice(line.length);
  }
  return { body: out, dropped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { bodyText, bodyHTML, ...issue } = JSON.parse(readFileSync(0, 'utf8'));
  if (typeof bodyText !== 'string' || typeof bodyHTML !== 'string') throw new Error('bodyText / bodyHTML are required');
  const { body, dropped } = visibleBody({ body: issue.body, bodyText, bodyHTML });
  const items = dropped.filter((l) => CHECKBOX_RE.test(l)).length;
  if (items > 0) {
    process.stderr.write(`${items} checkbox line(s) of the issue body are not visible on GitHub; remove or fix them\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ ...issue, body }));
  }
}
