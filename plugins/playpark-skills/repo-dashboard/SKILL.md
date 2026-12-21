---
name: repo-dashboard
description: |
  Builds a one-page overview dashboard for one GitHub repository from gh data: weekly issue inflow vs
  closed, open-issue trend, merges per week, open PRs by stage (merge-ready / review / CI / changes
  requested / blocked / draft), open-issue breakdown, and an AS-IS → next steps → TO-BE summary written
  from that data. Publishes it as one Artifact per repo; re-running updates the same page.
  Use when: (1) user wants to see a repo's issue / PR / project status at a glance, (2) user asks where a
  project stands and where it is heading, (3) keywords: ダッシュボード, 俯瞰, issue 消化, PR の状況, 進捗,
  AS-IS, TO-BE, repo dashboard, project overview, burn-up
  Accepts args: [--repo OWNER/REPO] [--weeks N]
allowed-tools:
  - Bash
  - Read
  - Write
  - Artifact
---

# Repo Dashboard

1 つの GitHub repo の issue・PR・milestone を gh で集め、消化の推移・PR の段階・open issue の内訳と、
そこから書いた AS-IS / TO-BE の要約を 1 枚のページにする。repo ごとに 1 つの Artifact を持ち、再実行で更新する。

## Usage

```
/repo-dashboard [--repo OWNER/REPO] [--weeks N]
```

## Args

| Arg | Default | Description |
|-----|---------|-------------|
| `--repo` | カレントディレクトリの repo | 対象の repo |
| `--weeks` | `12` | 集計する期間（1〜52 週） |

前提: `gh` が対象の repo を読める状態で認証済み、`jq` 1.6 以上。

## Workflow

```
Step 1: 集計（collect） → Step 2: AS-IS / TO-BE を書く（notes.json） → Step 3: ページを組む（bundle） → Step 4: 公開・更新
```

作業ディレクトリはカレントディレクトリの `.repo-dashboard`（以下 `DIR`）。Artifact に渡せるファイルはセッションの
作業ディレクトリの中に限られるので `$TMPDIR` には置かない。`collect` が `DIR/.gitignore`（`*`）を置くので git には出ない。

## Step 1: 集計する

```bash
${CLAUDE_PLUGIN_ROOT}/libexec/repo-dashboard collect --out .repo-dashboard [--repo OWNER/REPO] [--weeks N]
```

`DIR/data.json` を書き、要約を書くための要点（数字・PR の段階・milestone・open issue と merge した PR の一覧）を
stdout に出す。前回の `DIR/notes.json` と `DIR/site/` は消える。exit 2 は引数の誤り、exit 3 は gh の失敗（認証・repo 名を確かめる）。
要点に「上限に達して一部しか取れていない一覧」が出たら、その数が少なく出ていることを Step 4 の報告で添える。

## Step 2: AS-IS / TO-BE を書く

Step 1 の要点だけを根拠に `DIR/notes.json` を Write で書く。形と書き方は [notes.md](references/notes.md)。
ページの数字（グラフ・KPI・一覧）は data.json から描かれるので、ここで書くのは数字の読み方と方向だけ。

## Step 3: ページを組む

```bash
${CLAUDE_PLUGIN_ROOT}/libexec/repo-dashboard bundle .repo-dashboard
```

notes.json を検証し（誤りは全部挙げて exit 2。直して再実行する）、`DIR/site/index.html` と `DIR/site/data.json` を書いて
`{title, page, data}` を出す。ページは `assets/dashboard.html` の固定テンプレートで、data.json を読んで描く。
Artifact のページ要件（幅・テーマ・safe area）を満たしているので、手で書き換えない。

## Step 4: 公開・更新する（repo ごとに 1 つ）

Artifact の type（Data 等）からは作らない。毎回同じテンプレートとデータで同じページを再現するため。

1. `Artifact` の `action: "list"`（`limit: 200`、続きは `page_token`）で、title が Step 3 の `title` と完全に一致するものを探す
2. 見つかったら更新する: `action: "read"` でその `url` を読み、`action: "list"`・`scope: "files"` で `data.json` を確かめてから、
   `action: "publish"` に `url`・`file_path: <page>`・`files: {"data.json": <data>}` を渡す
3. 無ければ作る: `action: "publish"` に `file_path: <page>`・`files: {"data.json": <data>}`・`title`・`icon: "chart"`・
   `description`（例: `<repo> の issue・PR の消化と AS-IS / TO-BE`）を渡す
4. URL と headline を 1 行で返す。数字を言い換えて並べ直さない（ページにある）

Artifact が使えない環境では `DIR/site/` をそのまま渡す。data.json を fetch するので、`python3 -m http.server -d .repo-dashboard/site` で配信して開く（file:// では読めない）。

## References

- [notes.md](references/notes.md) - notes.json の形と、AS-IS / TO-BE / 次の一手の書き方（中の `<plugin_root>` はこの plugin の場所 `${CLAUDE_PLUGIN_ROOT}`）
