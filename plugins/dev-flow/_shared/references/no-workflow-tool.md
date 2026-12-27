# Workflow tool が無いときの手順

claude.ai のプロジェクトのスレッドには `Workflow` tool が無い。`<plugin_root>/libexec/workflow-step` が `Workflow` と同じ
workflow の script を動かし、LLM の agent の起動だけをこの session に頼む。実装・review・fix の判断を自分でしない。
workflow の名前・引数・worktree は、このファイルを参照した SKILL.md が決める。

1. worktree の外に `mktemp -d` で run ディレクトリを作り、`input.json` に `Workflow` の引数（`{"name": ..., "args": {...}}`）を
   そのまま書く。preflight からやり直した run は新しい run ディレクトリで始める（前の run の agent の結果を使い回さない）。
2. `cd <worktree>` で worktree に入り、以後は `workflow-step` も agent も worktree の中を cwd にして起動する（agent はこの session の
   cwd を引き継ぐ。外で起動すると別の checkout を書き換える）。
3. `<plugin_root>/libexec/workflow-step <run ディレクトリ>` を Bash の `timeout: 600000` を指定して実行し（中で動く
   codex の review は既定の 120 秒を超え、途中で切られると結果が残らず最初からになる）、stdout の `status` で分ける:
   - `agents`: `calls` の全件を Agent tool で起動する（複数なら 1 回の応答で並列に）。`subagent_type` は `agent_type`、prompt は
     `prompt` を一字一句そのまま渡す。`model` がある要素はその値を Agent tool の `model` に渡し、無い要素では `model` を
     指定しない（agent 定義の model で動く）。返ってきた JSON を、加工せずに `result_file` へ書く。`errors` があれば前の返り値が
     schema に合わなかったので、その理由を添えて同じ agent に書き直させる（`SendMessage`）。agent が結果を返せずに終わったら
     `null` と書く。全件を書いたら 3 をもう一度実行する
   - `continue`: 3 をそのままもう一度実行する（CI の待ちが続いている）
   - `done`: `result` が `Workflow` の返り値。参照元の SKILL.md の、返り値を受け取った後の手順へ進む
   - `error`: `error` を verbatim で人間に報告して停止する。worktree の外で起動したという `error` だけは、書かれた worktree に
     `cd` で入って 3 をもう一度実行する

途中で止まっても、同じ run ディレクトリで 3 を実行すれば済んだ agent を起動し直さずに続きから進む。

`Workflow` では harness が agent の返り値を直接受け取るが、この経路ではこの session が書き写すので、書き換えを検出できない。
判定（review・security review・HOLD）を含むどの返り値も、要約・修正・補完をしない。merge は常に人間が行う。

## Subagent Dispatch Rules

Agent tool の起動は [Subagent Dispatch Rules](../../../playpark-core/_shared/references/subagent-dispatch.md) に従う。
5 要素は workflow の script と agent 定義（`agents/<name>.md`）が決めるので、この session は `calls` の値を渡すだけで、
足しも書き換えもしない:

1. **Objective** — workflow が組み立てた prompt（`prompt_file` の本文）
2. **Output format** — workflow が `agent()` に渡す schema。`workflow-step` が prompt の末尾に付け、返り値を照合する
3. **Tools** — agent 定義の `tools`。prompt の指定はその範囲をさらに絞る
4. **Boundary** — prompt の Boundary と agent 定義
5. **Token cap** — prompt の Token cap と、agent 定義の `maxTurns`（ある agent だけ）
