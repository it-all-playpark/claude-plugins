# notes.json の書き方

`<plugin_root>/libexec/repo-dashboard bundle` が検証する形（外れると exit 2 で全項目の誤りを返す）:

```json
{
  "headline": "1〜120 文字",
  "as_is": ["1〜200 文字", "… 1〜6 項目"],
  "to_be": ["1〜200 文字", "… 1〜6 項目"],
  "next": ["1〜200 文字", "… 0〜5 項目"]
}
```

ページ上の位置: `headline` はページの見出し（h1）、`as_is` / `next` / `to_be` は「AS-IS から TO-BE へ」節の 3 列。
同じ節に「Claude が書いた要約」と明記される。

## 根拠

`<plugin_root>/libexec/repo-dashboard collect` の要点（stdout）だけを使う。要点に無い目標・期限・担当・理由を足さない。
数字を書くときは要点の数字をそのまま使う（ページの KPI と食い違うと読み手はどちらも信じなくなる）。

## headline

ページを開いた人が最初に知るべき 1 つの発見を 1 文で。数字を 1〜2 個含める。
例: `12 週で 381 件を close し、open issue は 2 件まで減った`、`open PR 9 件のうち 4 件が conflict で止まっている`。
repo 名や「ダッシュボード」は書かない（ページの別の場所にある）。

## as_is（いま）

いまの状態の事実を 2〜5 項目。次の観点から、この repo で目立つものを選ぶ:

- 消化のペースと残り（週ごとの close と新規の差、open issue の増減）
- 手を入れている場所（merge した PR の type(scope) の上位。偏りがあればそれ自体が事実）
- 詰まっている所（止まっている PR・修正待ち・古い open issue）
- bot の比率など、数字の読み方を変える事実

## to_be（向かう先）

この repo がどこへ向かっているかを 2〜5 項目。根拠は milestone（タイトル・説明・期限・進み具合）と open issue の
タイトル・ラベル。open issue は似たものを束ねてテーマとして書く（1 件ずつ並べない）。
milestone も open issue もほとんど無いときは、そう書く（例: `明示された目標（milestone）は無い。open issue 2 件はどちらも dev-flow の不具合修正`）。

## next（次の一手）

AS-IS から TO-BE へ進むための具体的な行動を 0〜5 項目。対象を `#番号` で指す。
例: `#27 と #21 の conflict を解き、merge 待ちに戻す`、`3 か月以上 open の issue 4 件を close するか milestone に入れる`。
書くべきものが無ければ空配列にする（ページに「書くべき次の一手はありません」と出る）。
