// @vitest-environment jsdom
// 構成の変化の図（issue #1448）: buildPrBody が構造化データから組み立てた Mermaid の本文を、devDependency の mermaid に
// 通して確かめる。描画した SVG を DOMParser で読むので jsdom の上で動かす（plugin の実行時は mermaid を使わない）。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import mermaid from 'mermaid';
import { buildPrBody, prBodyShowsDiagram, PR_BODY_DIAGRAM_HEADING, PR_DIAGRAM_KINDS } from './pr-artifacts.mjs';

// deterministic: 文字幅を内蔵の表で測る（jsdom に canvas が無い）。
mermaid.initialize({ startOnLoad: false, deterministic: true });

const bodyOf = (diagram, diagramCheck = null) => buildPrBody({ issue: 1, req: { acceptance_criteria: [] }, plan: { diagram }, testsurfHits: [], dangerHits: [], diagramCheck });

// PR 本文に載る図の Mermaid の本文。フェンスは 1 つだけで、直後に色の凡例の 1 行が付く。
function figureOf(diagram) {
  const body = bodyOf(diagram);
  const fences = [...body.matchAll(/^(`{3,})mermaid\n([\s\S]*?)\n\1\n\n(.*)$/gm)];
  assert.equal(fences.length, 1, `図が 1 枚でない:\n${body}`);
  assert.equal(fences[0][3], '🟩 増えた ⬜ 変わらない 🟥 点線は無くなった');
  return fences[0][2];
}

// parse は構文エラーで reject する
async function assertParses(kind, src) {
  const { diagramType, warnings } = await mermaid.parse(src);
  assert.deepEqual({ diagramType, warnings }, { diagramType: { flowchart: 'flowchart-v2', er: 'er' }[kind], warnings: [] }, src);
}

// 長いラベルは空白の位置で折り返され、行ごとの <tspan> になって境目の空白が落ちるので、行を空白でつないで戻す。
const shownText = (text) => {
  const lines = [...text.querySelectorAll('tspan')];
  return lines.length > 0 ? lines.map((l) => l.textContent).join(' ') : text.textContent;
};

// mermaid が描画した図のラベル（描画で見える文字列）と、それが付くノード・辺。SVG の data-ast（ノードは `n:<id>`、辺は
// `e:<from>><to>`）で対応を取る。
async function renderedLabels(kind, src) {
  const { svg } = await mermaid.render('pr-diagram', src);
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const ast = (el) => el.getAttribute('data-ast').slice(2);
  const nodeText = { flowchart: 'text', er: 'text.name' }[kind];
  return {
    nodes: Object.fromEntries(all('.node').map((el) => [ast(el), shownText(el.querySelector(nodeText))])),
    edges: all('.edge').map((el) => {
      const [from, to] = ast(el).split('>');
      const text = all('.edgeLabel').find((l) => l.getAttribute('data-id') === el.getAttribute('data-id'))?.querySelector('text');
      return { from, to, label: text ? shownText(text) : '' };
    }),
  };
}

const ANCHORS = [{ node: 'call', ref: 'src/page.tsx:confirm' }];
const SAME_CLASS = '  classDef same fill:#eaeef2,stroke:#6e7781,color:#1f2328';
const ADD_CLASS = '  classDef add fill:#aceebb,stroke:#1a7f37,color:#1f2328,stroke-width:3px';
const DEL_CLASS = '  classDef del fill:#ffcecb,stroke:#cf222e,color:#1f2328,stroke-dasharray:5 5';

test('[pr-diagram] flowchart: 変更前後を重ねた縦向きの 1 枚で、両方にあるノード・辺は灰色、変更後だけは緑、変更前だけは赤い点線にする', async () => {
  const src = figureOf({
    kind: 'flowchart',
    before: {
      nodes: [{ id: 'click', label: '確定ボタンを押す' }, { id: 'call', label: '確定を頼む', shape: 'box' }, { id: 'retry', label: 'もう一度の文言を出す' }, { id: 'log', label: '記録する' }],
      edges: [{ from: 'click', to: 'call' }, { from: 'call', to: 'retry', label: '失敗' }, { from: 'call', to: 'log', label: '成功' }],
    },
    after: {
      // 並びが違っても、shape の省略と box の違いがあっても同じノード。retry はラベルが、log は形が違うので 2 つに分かれる
      nodes: [
        { id: 'kind', label: '使えないリンクか', shape: 'decision' }, { id: 'retry', label: '時間をおく文言を出す' },
        { id: 'call', label: '確定を頼む' }, { id: 'click', label: '確定ボタンを押す' }, { id: 'log', label: '記録する', shape: 'decision' },
      ],
      edges: [{ from: 'click', to: 'call' }, { from: 'call', to: 'kind', label: '失敗' }, { from: 'kind', to: 'retry', label: 'いいえ' }, { from: 'call', to: 'log', label: '成功' }],
    },
    anchors: ANCHORS,
  });
  assert.equal(src, [
    'flowchart TB',
    '  n1["確定ボタンを押す"]',
    '  n2["確定を頼む"]',
    '  n3["もう一度の文言を出す"]',
    '  n4["記録する"]',
    '  n5{"使えないリンクか"}',
    '  n6["時間をおく文言を出す"]',
    '  n7{"記録する"}',
    '  n1 --> n2',
    '  n2 -.->|"失敗"| n3',
    '  n2 -.->|"成功"| n4',
    '  n2 ==>|"失敗"| n5',
    '  n5 ==>|"いいえ"| n6',
    '  n2 ==>|"成功"| n7',
    SAME_CLASS, ADD_CLASS, DEL_CLASS,
    '  class n1,n2 same',
    '  class n5,n6,n7 add',
    '  class n3,n4 del',
    '  linkStyle 0 stroke:#6e7781',
    '  linkStyle 3,4,5 stroke:#1a7f37,stroke-width:3px',
    '  linkStyle 1,2 stroke:#cf222e,stroke-width:2px',
  ].join('\n'));
  await assertParses('flowchart', src);
});

test('[pr-diagram] flowchart: 両端が同じでラベルが違う辺は、変更前だけと変更後だけの 2 本になる', async () => {
  const nodes = [{ id: 'a', label: '入口' }, { id: 'b', label: '結果' }];
  const src = figureOf({ kind: 'flowchart', before: { nodes, edges: [{ from: 'a', to: 'b' }] }, after: { nodes, edges: [{ from: 'a', to: 'b', label: '確認後' }] }, anchors: ANCHORS });
  assert.ok(src.includes('\n  n1 -.-> n2\n  n1 ==>|"確認後"| n2\n'), src);
  await assertParses('flowchart', src);
});

test('[pr-diagram] er: 変更前後を重ねた 1 枚で、エンティティは色、両方にあるエンティティの属性と関係は「追加」「廃止」の文字で差分を示す', async () => {
  const attr = (name, type) => ({ name, type });
  const src = figureOf({
    kind: 'er',
    before: {
      nodes: [
        { id: 'user', label: '利用者', attributes: [attr('id', 'text'), attr('plan', 'text'), attr('age', 'text')] },
        { id: 'order', label: '注文' }, { id: 'memo', label: 'メモ', attributes: [attr('body', 'text')] },
      ],
      edges: [
        { from: 'user', to: 'order', label: '頼む', cardinality: 'one_to_many' },
        { from: 'user', to: 'order', label: '見る', cardinality: 'one_to_many' },
        { from: 'user', to: 'memo', label: '書く', cardinality: 'one_to_many' },
      ],
    },
    after: {
      nodes: [
        // age は名前が同じで型が違うので、廃止と追加の 2 行になる
        { id: 'user', label: '利用者', attributes: [attr('id', 'text'), attr('age', 'int')] },
        { id: 'order', label: '注文' }, { id: 'contract', label: '契約', attributes: [attr('plan', 'text')] },
      ],
      edges: [
        { from: 'user', to: 'order', label: '頼む', cardinality: 'one_to_many' },
        // 多重度だけが違う関係は別のもの
        { from: 'user', to: 'order', label: '見る', cardinality: 'many_to_many' },
        { from: 'user', to: 'contract', label: '結ぶ', cardinality: 'one_to_one' },
      ],
    },
    anchors: ANCHORS,
  });
  assert.equal(src, [
    'erDiagram',
    '  n1["利用者"] {',
    '    text id',
    '    text plan "廃止"',
    '    text age "廃止"',
    '    int age "追加"',
    '  }',
    '  n2["注文"]',
    '  n3["メモ"] {',
    '    text body',
    '  }',
    '  n4["契約"] {',
    '    text plan',
    '  }',
    '  n1 ||--o{ n2 : "頼む"',
    '  n1 ||--o{ n2 : "廃止: 見る"',
    '  n1 ||--o{ n3 : "廃止: 書く"',
    '  n1 }o--o{ n2 : "追加: 見る"',
    '  n1 ||--|| n4 : "追加: 結ぶ"',
    SAME_CLASS, ADD_CLASS, DEL_CLASS,
    '  class n1,n2 same',
    '  class n4 add',
    '  class n3 del',
  ].join('\n'));
  await assertParses('er', src);
});

test('[pr-diagram] 変更前後に差が無い図は節ごと出さず、er の属性だけの差は差として出す', () => {
  const side = (type) => ({ nodes: [{ id: 'a', label: '利用者', attributes: [{ name: 'id', type }] }, { id: 'b', label: '注文' }], edges: [{ from: 'a', to: 'b', label: '持つ', cardinality: 'one_to_many' }] });
  const reversed = { ...side('text'), nodes: side('text').nodes.reverse() };
  for (const kind of PR_DIAGRAM_KINDS) {
    const diagram = { kind, before: side('text'), after: reversed, anchors: ANCHORS };
    for (const check of [null, { consistent: true, mismatches: [] }, { consistent: false, mismatches: ['x'] }]) {
      assert.ok(!bodyOf(diagram, check).includes(PR_BODY_DIAGRAM_HEADING), kind);
      assert.equal(prBodyShowsDiagram({ diagram }, check), false);
    }
  }
  const changed = { kind: 'er', before: side('text'), after: side('uuid'), anchors: ANCHORS };
  assert.ok(figureOf(changed).includes('    text id "廃止"\n    uuid id "追加"\n'));
  assert.equal(prBodyShowsDiagram({ diagram: changed }, null), true);
});

// 描画でそのまま見えるべき記号（" < > ` # と、mermaid が HTML・エンティティ・アイコンとして読みうる書き方）
const SYMBOL_LABEL = 'a "q" <b>x</b> `m` #35; &lt; fa:fa-x';
const EXTRA_NODE = { id: 'extra', label: '増えたもの' };

for (const kind of PR_DIAGRAM_KINDS) {
  test(`[pr-diagram] ${kind}: " < > \` # を含むラベルはエンティティ記法でエスケープされ、mermaid が描画したラベルは入力の文字列へ戻る`, async () => {
    const side = {
      nodes: [{ id: 'a', label: `甲 ${SYMBOL_LABEL}` }, { id: 'b', label: `乙 ${SYMBOL_LABEL}` }],
      edges: [{ from: 'a', to: 'b', label: `辺 ${SYMBOL_LABEL}`, cardinality: 'one_to_many' }],
    };
    const src = figureOf({ kind, before: side, after: { ...side, nodes: [...side.nodes, EXTRA_NODE] }, anchors: ANCHORS });
    // 本文には記号をそのまま置かない（ラベルの記号はすべて #<code point>; になっている）
    for (const raw of ['<b>', '`m`', '"q"', '&lt;', 'fa:fa-x']) assert.ok(!src.includes(raw), `${raw} がエスケープされていない:\n${src}`);
    assert.ok(src.includes('#34;q#34; #60;b#62;x#60;#47;b#62; #96;m#96; #35;35#59; #38;lt#59;'), src);
    const rendered = await renderedLabels(kind, src);
    assert.deepEqual(rendered.nodes, { n1: side.nodes[0].label, n2: side.nodes[1].label, n3: EXTRA_NODE.label });
    assert.deepEqual(rendered.edges, [{ from: 'n1', to: 'n2', label: side.edges[0].label }]);
  });

  test(`[pr-diagram] ${kind}: ラベルの改行は 1 つまで <br/> になり、2 つ目以降は空白になる`, async () => {
    const side = {
      nodes: [{ id: 'a', label: '\n一行目\r\n二行目\n三行目\n' }, { id: 'b', label: '相手\n\n次' }],
      edges: [{ from: 'a', to: 'b', label: '進む\n先\n奥', cardinality: 'one_to_many' }],
    };
    const src = figureOf({ kind, before: side, after: { ...side, nodes: [...side.nodes, EXTRA_NODE] }, anchors: ANCHORS });
    assert.ok(src.includes('  n1["一行目<br/>二行目 三行目"]\n  n2["相手<br/>次"]\n'), src);
    assert.ok(src.includes('"進む<br/>先 奥"'), src);
    await assertParses(kind, src);
    // <br/> は文字ではなく改行として描画される
    assert.deepEqual((await renderedLabels(kind, src)).nodes, { n1: '一行目 二行目 三行目', n2: '相手 次', n3: EXTRA_NODE.label });
  });
}

// 入力の ID・ラベルに置く予約語と記号。ID は 64 字・ラベルは 40 字までなので、記号の列は ID 用とラベル用に分ける
const RESERVED = ['call', 'end', 'click', 'graph', 'style', 'subgraph', 'class', 'default'];
const HOSTILE_ID = 'end "[]{}()|;#<>`-->\n x';
const HOSTILE_LABEL = 'end "x" [a] {b} (c) |d| ; <br/> --> a\nb';
const hostileSide = (kind, extraNodes = []) => ({
  nodes: [
    ...RESERVED.map((w) => ({ id: w, label: w, ...(kind === 'flowchart' && w === 'end' ? { shape: 'decision' } : {}) })),
    {
      id: HOSTILE_ID, label: HOSTILE_LABEL,
      ...(kind === 'er' ? { attributes: [{ name: 'PK', type: 'end' }, { name: '1 a-b', type: 'FK名' }, { name: HOSTILE_LABEL, type: HOSTILE_LABEL }, ...extraNodes.map(() => ({ name: 'UK', type: 'class' }))] } : {}),
    },
    ...extraNodes,
  ],
  edges: [
    ...RESERVED.map((w, i) => ({ from: w, to: RESERVED[(i + 1) % RESERVED.length], label: w, cardinality: 'one_to_many' })),
    { from: HOSTILE_ID, to: 'end', label: HOSTILE_LABEL, cardinality: 'many_to_many' },
    { from: 'end', to: 'end', label: HOSTILE_ID, cardinality: 'one_to_one' },
    ...extraNodes.map((n) => ({ from: n.id, to: HOSTILE_ID, label: 'end', cardinality: 'one_to_one' })),
    ...(kind === 'flowchart' ? [{ from: 'call', to: HOSTILE_ID }] : []),
  ],
});

for (const kind of PR_DIAGRAM_KINDS) {
  test(`[pr-diagram] ${kind}: 入力の ID・ラベルが予約語と記号・改行を含んでも、PR 本文の図は mermaid の parser を通る`, async () => {
    const src = figureOf({
      kind, before: hostileSide(kind, [{ id: 'old', label: 'class end' }]), after: hostileSide(kind, [{ id: 'graph TD', label: 'subgraph end' }]),
      anchors: [{ node: 'call', ref: 'src/a.mjs:call' }],
    });
    await assertParses(kind, src);
    const rendered = await renderedLabels(kind, src);
    // 他の文字は入力のまま（<br/> と書かれた文字は改行にならない）
    assert.deepEqual(rendered.nodes, {
      ...Object.fromEntries(RESERVED.map((w, i) => [`n${i + 1}`, w])),
      n9: 'end "x" [a] {b} (c) |d| ; <br/> --> a b', n10: 'class end', n11: 'subgraph end',
    });
  });
}

test('[pr-diagram] 入力の ID をそのまま Mermaid の文に置いた図は parser を通らない（parser が予約語を構文エラーにすることの確認）', async () => {
  await assert.rejects(mermaid.parse('flowchart LR\n  call[確定の API を呼ぶ] --> end[終わり]'));
});
