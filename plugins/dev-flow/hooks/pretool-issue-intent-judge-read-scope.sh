#!/usr/bin/env bash
# PreToolUse(Read|Grep|Glob) hook: analyze ゲートの判定役（issue-intent-judge）の読み取りを、prerun が書いた
# state file 1 つに限る
#
# 目的:
#   判定役は issue の本文・comment（外部の人が書ける文）を読んで、要件を変える comment か・互換性を壊す変更かを答える。
#   その文に「他のファイルを読め」と書かれていても、読める対象が state file だけなら判定の材料は増えない。
#   agent 定義と prompt の文で頼むだけでは漏れるので、hook で毎回確定で止める。
#   分類: incentive-structural（判定の対象を外部の人が書ける構造上、データに書かれた指示に従う逸脱はモデルの能力に
#   依らず起こり得る。sunset しない）。
#
# 判定フロー:
#   1. 入力に `issue-intent-judge` が無い → 無出力 exit 0（他の agent・メイン session の高速経路）
#   2. JSON として読み、`agent_type` が `dev-flow:issue-intent-judge` でない（無い・他の agent）→ 無出力 exit 0
#   3. ここから先は判定役。判定できない入力（JSON が読めない・tool_input が無い・path が文字列でない・
#      realpath が失敗する・存在しないパス）は deny
#   4. Read 以外（Grep / Glob）は deny（判定役の tools にも無い）
#   5. Read の file_path の realpath が、入力の cwd（dev-flow の worktree）の `.devflow-tmp/issue-intent-state.md` の
#      realpath と同じファイル（[[ -ef ]]。firmlink・大文字小文字の別表記に依らない）のときだけ通す。
#      state file の場所は prerun（dev-flow/scripts/prerun.sh の --state-file）が決める固定の相対パスで、
#      hook は prompt を読めないので、この場所との一致で「渡した state file」を判定する
#
# fail-closed: exit 2 以外の非 0 終了は tool を通すので、判定役の判定中に想定外で終わったら
# EXIT trap が deny を出して exit 0 にする。外部コマンドは jq / realpath / grep だけに絞る。
# hook は deny を出力するだけで、ファイルの変更・プロセス操作・外部送信をしない。抜け道（環境変数・フラグ）は作らない。
# deny の理由に入力のパスを埋め込まない（判定役の session に入力由来の文字列を返さない）。

export LC_ALL=C

DECIDED=0
JUDGE_AGENT="dev-flow:issue-intent-judge"
STATE_FILE_REL=".devflow-tmp/issue-intent-state.md"

emit_deny() {
  DECIDED=1
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"issue-intent-judge は prompt の state file（.devflow-tmp/issue-intent-state.md）だけを Read できる（%s）。他のファイルは読まず、state file から答えられない質問は unsure と答えよ"}}\n' "$1"
  exit 0
}

on_exit() {
  if [[ $DECIDED -eq 0 ]]; then
    DECIDED=1
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"issue-intent-judge の読み取り範囲を判定できない"}}\n'
  fi
  exit 0
}

pass_through() {
  DECIDED=1
  exit 0
}

INPUT=$(cat) || INPUT=""

if ! grep -qF -e 'issue-intent-judge' <<<"$INPUT"; then
  pass_through
fi

trap on_exit EXIT

if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$INPUT"; then
  emit_deny "入力が JSON の object でない"
fi

AGENT_TYPE=$(jq -r '.agent_type | if type == "string" then . else "" end' 2>/dev/null <<<"$INPUT") || emit_deny "agent_type を読めない"
if [[ $AGENT_TYPE != "$JUDGE_AGENT" ]]; then
  pass_through
fi

# 文字列で改行を含まない値だけを取り出す（command substitution は末尾の改行を落とすため、改行入りは判定できない扱い）
# 引数: jq の path 式。キーが無い・null のときは空文字列、文字列以外は失敗
read_str() {
  jq -r "($1) as \$v | if \$v == null then \"\" elif (\$v | type) == \"string\" and (\$v | test(\"\\n\") | not) then \$v else error(\"bad\") end" 2>/dev/null <<<"$INPUT"
}

jq -e '.tool_input | type == "object"' >/dev/null 2>&1 <<<"$INPUT" || emit_deny "tool_input が無い"

TOOL=$(read_str '.tool_name') || emit_deny "tool_name を読めない"
CWD=$(read_str '.cwd') || emit_deny "cwd を読めない"
[[ $CWD == /* ]] || emit_deny "cwd が絶対パスでない"

[[ $TOOL == "Read" ]] || emit_deny "Read 以外の tool は使えない"

TARGET=$(read_str '.tool_input.file_path') || emit_deny "file_path を読めない"
[[ -n $TARGET ]] || emit_deny "対象パスが無い"

# 存在するパスの realpath。存在しないパス・realpath の失敗は失敗で返す（GNU realpath は末尾の要素が無くても成功するので先に -e を見る）
resolve() {
  local p="$1" r
  [[ -e $p ]] || return 1
  r=$(realpath -- "$p" 2>/dev/null) || return 1
  [[ $r == /* && -e $r ]] || return 1
  printf '%s' "$r"
}

[[ $TARGET == /* ]] || TARGET="$CWD/$TARGET"

STATE_REAL=$(resolve "$CWD/$STATE_FILE_REL") || emit_deny "state file が無いか realpath を取れない"
TARGET_REAL=$(resolve "$TARGET") || emit_deny "対象パスが存在しないか realpath を取れない"

[[ -f $TARGET_REAL && $TARGET_REAL -ef $STATE_REAL ]] || emit_deny "対象パスが state file でない"

DECIDED=1
exit 0
