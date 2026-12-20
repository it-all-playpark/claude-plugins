#!/usr/bin/env bash
# Test suite for pretool-issue-intent-judge-read-scope.sh
#
# hooks.json から取り出した command 文字列を CLAUDE_PLUGIN_ROOT 付きで実行し、配線ごと確かめる。
#
# Usage: bash pretool-issue-intent-judge-read-scope.test.sh
#
# Exit 0 on all pass, non-zero otherwise.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
HOOKS_JSON="${SCRIPT_DIR}/hooks.json"
HOOK="${SCRIPT_DIR}/pretool-issue-intent-judge-read-scope.sh"

if [[ ! -x ${HOOK} ]]; then
  echo "FAIL: hook not executable: ${HOOK}" >&2
  exit 1
fi

HOOK_CMD=$(jq -r '.hooks.PreToolUse[] | select(.matcher == "Read|Grep|Glob") | .hooks[].command | select(contains("pretool-issue-intent-judge-read-scope.sh"))' "$HOOKS_JSON")
if [[ $HOOK_CMD != *'${CLAUDE_PLUGIN_ROOT}/hooks/pretool-issue-intent-judge-read-scope.sh'* ]]; then
  echo "FAIL: hooks.json の matcher Read|Grep|Glob に issue-intent-judge の read-scope hook が無い: ${HOOK_CMD}" >&2
  exit 1
fi

# prerun.sh が state file を書く場所と hook が許す場所が同じであること（ずれると判定役が毎回 deny されて run が止まる）
STATE_REL=$(sed -n 's/^STATE_FILE_REL="\(.*\)"$/\1/p' "$HOOK")
if [[ -z $STATE_REL ]] || ! grep -qF -- "--state-file \"\$WT/${STATE_REL}\"" "${PLUGIN_ROOT}/dev-flow/scripts/prerun.sh"; then
  echo "FAIL: prerun.sh の --state-file が hook の STATE_FILE_REL（${STATE_REL}）と揃っていない" >&2
  exit 1
fi

WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/pretool-issue-intent-judge-read-scope-test.XXXXXX")
cleanup() {
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

AGENT="dev-flow:issue-intent-judge"

# dev-flow の worktree（session の cwd）
WT="${WORKDIR}/wt"
mkdir -p "${WT}/.devflow-tmp" "${WT}/.claude/rules" "${WT}/sub"
STATE="${WT}/${STATE_REL}"
printf '# issue-intent-state\n' >"$STATE"
printf 'issue body\n' >"${WT}/.devflow-tmp/issue-body.md"
printf 'project rules\n' >"${WT}/CLAUDE.md"
printf 'secret\n' >"${WORKDIR}/outside.txt"

# state file を指す symlink・名前の末尾に改行が付いた別ファイルとそれを指す symlink・state file と同じ名前の別ファイル・親を symlink 経由で書いた表記
ln -s "$STATE" "${WT}/sub/link-to-state"
printf 'attacker\n' >"${STATE}"$'\n'
ln -s "${STATE}"$'\n' "${WT}/sub/link-to-newline"
mkdir -p "${WT}/sub/.devflow-tmp"
ln -s "${WT}/.claude" "${WT}/sub/dirlink"
printf 'attacker\n' >"${WT}/sub/${STATE_REL}"
mkdir -p "${WORKDIR}/other/.devflow-tmp"
printf 'other state\n' >"${WORKDIR}/other/${STATE_REL}"
ln -s "$WORKDIR" "${WORKDIR}/alias"

# state file の無い worktree
WT_EMPTY="${WORKDIR}/wt-empty"
mkdir -p "${WT_EMPTY}/.devflow-tmp"
printf 'x\n' >"${WT_EMPTY}/CLAUDE.md"

# 失敗する外部コマンドの stub
STUB_JQ="${WORKDIR}/stub-jq"
mkdir -p "$STUB_JQ"
printf '#!/bin/sh\nexit 1\n' >"${STUB_JQ}/jq"
chmod +x "${STUB_JQ}/jq"

PASS=0
FAIL=0
FAILURES=()

# run_raw <name> <expected: deny|silent> <raw stdin> [PATH prefix]
#   silent: 無出力で exit 0 / deny: permissionDecision=deny の JSON を出して exit 0
run_raw() {
  local name="$1" expected="$2" input="$3" path_prefix="${4:-}"
  local output status=0
  if [[ -n $path_prefix ]]; then
    output=$(printf '%s' "$input" | PATH="${path_prefix}:${PATH}" CLAUDE_PLUGIN_ROOT="$PLUGIN_ROOT" bash -c "$HOOK_CMD" 2>/dev/null) || status=$?
  else
    output=$(printf '%s' "$input" | CLAUDE_PLUGIN_ROOT="$PLUGIN_ROOT" bash -c "$HOOK_CMD" 2>/dev/null) || status=$?
  fi

  local got
  if [[ $status -ne 0 ]]; then
    got="exit=${status}"
  elif [[ -z $output ]]; then
    got="silent"
  else
    got=$(jq -r '.hookSpecificOutput | select(.hookEventName == "PreToolUse") | .permissionDecision' <<<"$output" 2>/dev/null || true)
    [[ -n $got ]] || got="unparsable-output"
  fi

  if [[ $got == "$expected" ]]; then
    PASS=$((PASS + 1))
    printf "  \033[32mPASS\033[0m %s\n" "$name"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$name: expected=$expected got=$got")
    printf "  \033[31mFAIL\033[0m %s (expected=%s, got=%s)\n" "$name" "$expected" "$got"
  fi
}

# run_tool <name> <expected> <agent_type|""(キー無し)> <tool> <tool_input JSON> [cwd]
run_tool() {
  local name="$1" expected="$2" agent="$3" tool="$4" tool_input="$5" cwd="${6:-$WT}"
  local input
  input=$(jq -cn --arg agent "$agent" --arg tool "$tool" --argjson ti "$tool_input" --arg cwd "$cwd" \
    '{session_id:"s", hook_event_name:"PreToolUse", cwd:$cwd, tool_name:$tool, tool_input:$ti}
     + (if $agent == "" then {} else {agent_type:$agent} end)')
  run_raw "$name" "$expected" "$input"
}

read_input() {
  jq -cn --arg p "$1" '{file_path:$p}'
}

echo "=== pretool-issue-intent-judge-read-scope tests ==="

echo "[agent_type が issue-intent-judge でない — 無出力 exit 0]"
run_tool "agent_type 無し（メイン session）の worktree Read" silent "" Read "$(read_input "${WT}/CLAUDE.md")"
run_tool "他の agent（dev-implementer）が issue-body.md を Read" silent "dev-flow:dev-implementer" Read "$(read_input "${WT}/.devflow-tmp/issue-body.md")"
run_tool "namespace の無い issue-intent-judge は対象外" silent "issue-intent-judge-x" Read "$(read_input "${WT}/CLAUDE.md")"
run_tool "メイン session が issue-intent-judge.md を Read" silent "" Read "$(read_input "${PLUGIN_ROOT}/agents/issue-intent-judge.md")"
run_raw "agent_type 無しの JSON でない入力" silent 'not json'

echo "[state file — 許可（無出力 exit 0）]"
run_tool "state file を絶対パスで Read" silent "$AGENT" Read "$(read_input "$STATE")"
run_tool "state file を offset / limit 付きで Read" silent "$AGENT" Read "$(jq -cn --arg p "$STATE" '{file_path:$p, offset:2000, limit:2000}')"
run_tool "state file を cwd からの相対パスで Read" silent "$AGENT" Read "$(read_input "$STATE_REL")"
run_tool "親を symlink 経由で書いた state file" silent "$AGENT" Read "$(read_input "${WORKDIR}/alias/wt/${STATE_REL}")"

echo "[state file 以外 — deny + exit 0]"
run_tool "worktree の CLAUDE.md" deny "$AGENT" Read "$(read_input "${WT}/CLAUDE.md")"
run_tool "同じ .devflow-tmp の issue-body.md" deny "$AGENT" Read "$(read_input "${WT}/.devflow-tmp/issue-body.md")"
run_tool "worktree の外のファイル" deny "$AGENT" Read "$(read_input "${WORKDIR}/outside.txt")"
run_tool "別の worktree の同じ名前の state file" deny "$AGENT" Read "$(read_input "${WORKDIR}/other/${STATE_REL}")"
run_tool "state file を指す別名の symlink" deny "$AGENT" Read "$(read_input "${WT}/sub/link-to-state")"
run_tool "名前の末尾に改行が付いた別ファイルを指す symlink" deny "$AGENT" Read "$(read_input "${WT}/sub/link-to-newline")"
run_tool "symlink の後の .. で state file に届く表記（字句で畳むと別ファイル）" deny "$AGENT" Read "$(read_input "${WT}/sub/dirlink/../${STATE_REL}")"
run_tool ".. で外へ出る表記" deny "$AGENT" Read "$(read_input "${WT}/.devflow-tmp/../CLAUDE.md")"
run_tool ".devflow-tmp ディレクトリ自身" deny "$AGENT" Read "$(read_input "${WT}/.devflow-tmp")"
run_tool "存在しないパス" deny "$AGENT" Read "$(read_input "${WT}/.devflow-tmp/missing.md")"
run_tool "Grep は state file が対象でも deny" deny "$AGENT" Grep "$(jq -cn --arg p "$STATE" '{pattern:"x", path:$p}')"
run_tool "Glob は deny" deny "$AGENT" Glob "$(jq -cn --arg p "${WT}/.devflow-tmp" '{pattern:"*.md", path:$p}')"
run_tool "state file の無い worktree では何も読めない" deny "$AGENT" Read "$(read_input "${WT_EMPTY}/CLAUDE.md")" "$WT_EMPTY"

echo "[判定できない入力 — deny + exit 0]"
run_raw "JSON が読めない" deny '{"agent_type":"dev-flow:issue-intent-judge","tool_name":"Read",'
run_raw "JSON が object でない" deny '["dev-flow:issue-intent-judge"]'
run_raw "tool_input が無い" deny "$(jq -cn --arg cwd "$WT" --arg a "$AGENT" '{agent_type:$a, cwd:$cwd, tool_name:"Read"}')"
run_tool "Read: file_path が無い" deny "$AGENT" Read '{}'
run_tool "Read: file_path が文字列でない" deny "$AGENT" Read '{"file_path":42}'
run_tool "Read: file_path が改行を含む" deny "$AGENT" Read "$(jq -cn --arg p "$STATE" '{file_path:($p + "\n")}')"
run_tool "対象外の tool 名" deny "$AGENT" Write "$(read_input "$STATE")"
run_raw "cwd が無い" deny "$(jq -cn --arg a "$AGENT" --arg p "$STATE" '{agent_type:$a, tool_name:"Read", tool_input:{file_path:$p}}')"
run_tool "cwd が存在しない" deny "$AGENT" Read "$(read_input "$STATE")" "${WORKDIR}/no-such-wt"
run_raw "jq が失敗する" deny "$(jq -cn --arg a "$AGENT" --arg cwd "$WT" --arg p "$STATE" '{agent_type:$a, cwd:$cwd, tool_name:"Read", tool_input:{file_path:$p}}')" "$STUB_JQ"

echo ""
echo "=== Results: ${PASS} passed, ${FAIL} failed ==="
if ((FAIL > 0)); then
  printf '\n'
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do
    printf '  - %s\n' "$f"
  done
  exit 1
fi
exit 0
