#!/usr/bin/env bats
# Tests for the journal.sh-backed hooks (hook-capture / track-skill),
# invoked via the hooks.json commands exactly as Claude Code would run them.

setup() {
  PLUGIN_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  HOOKS_JSON="$PLUGIN_ROOT/hooks/hooks.json"
  export CLAUDE_JOURNAL_DIR="$BATS_TEST_TMPDIR/journal"
  mkdir -p "$CLAUDE_JOURNAL_DIR"
  SID="bats-$$"

  export CLAUDE_PLUGIN_DATA="$BATS_TEST_TMPDIR/plugin-data"
  STATE_FILE="$CLAUDE_PLUGIN_DATA/skill-ctx/$SID"
}

teardown() {
  rm -f "/tmp/claude-skill-ctx-${SID}" 2>/dev/null || true
}

# Runs a hooks.json command with the given JSON stdin payload, without
# nesting `bash -c` inside `bash -c` (which mangles the command's own
# double quotes when interpolated as a string).
run_hook_cmd() {
  local payload="$1" cmd="$2"
  printf '%s' "$payload" | CLAUDE_PLUGIN_ROOT="$PLUGIN_ROOT" bash -c "$cmd"
}

@test "hook-capture writes a journal entry with source=hook and skill=hook-<ToolName>" {
  cmd=$(jq -r '.hooks.PostToolUseFailure[0].hooks[0].command' "$HOOKS_JSON")
  payload=$(jq -n '{tool_name:"Bash",tool_input:{command:"x"},error:"boom error",session_id:"s1"}')

  run run_hook_cmd "$payload" "$cmd"
  [ "$status" -eq 0 ]

  run bash -c "ls '$CLAUDE_JOURNAL_DIR'/*.json"
  [ "$status" -eq 0 ]
  [ "$(echo "$output" | wc -l | tr -d ' ')" -eq 1 ]

  entry_file="$output"
  run jq -r '.source' "$entry_file"
  [ "$status" -eq 0 ]
  [ "$output" = "hook" ]

  run jq -r '.skill' "$entry_file"
  [ "$status" -eq 0 ]
  [ "$output" = "hook-Bash" ]
}

@test "track-skill writes the active skill name to the session state file" {
  cmd=$(jq -r '.hooks.PreToolUse[] | select(.matcher=="Skill") | .hooks[0].command' "$HOOKS_JSON")
  payload=$(jq -n --arg sid "$SID" '{tool_input:{skill:"foo"},session_id:$sid}')

  run run_hook_cmd "$payload" "$cmd"
  [ "$status" -eq 0 ]

  [ -f "$STATE_FILE" ]
  run cat "$STATE_FILE"
  [ "$output" = "foo" ]
}

@test "UserPromptSubmit hook clears the session state file written by track-skill" {
  mkdir -p "${STATE_FILE%/*}"
  echo foo > "$STATE_FILE"
  cmd=$(jq -r '.hooks.UserPromptSubmit[0].hooks[0].command' "$HOOKS_JSON")
  payload=$(jq -n --arg sid "$SID" '{prompt:"next",session_id:$sid}')

  run run_hook_cmd "$payload" "$cmd"
  [ "$status" -eq 0 ]
  [ ! -f "$STATE_FILE" ]
}

@test "hook-capture attributes a failure to the skill recorded by track-skill" {
  track=$(jq -r '.hooks.PreToolUse[] | select(.matcher=="Skill") | .hooks[0].command' "$HOOKS_JSON")
  capture=$(jq -r '.hooks.PostToolUseFailure[0].hooks[0].command' "$HOOKS_JSON")

  run run_hook_cmd "$(jq -n --arg sid "$SID" '{tool_input:{skill:"foo"},session_id:$sid}')" "$track"
  [ "$status" -eq 0 ]
  run run_hook_cmd "$(jq -n --arg sid "$SID" '{tool_name:"Bash",tool_input:{command:"x"},error:"boom error",session_id:$sid}')" "$capture"
  [ "$status" -eq 0 ]

  run jq -r '.skill' "$CLAUDE_JOURNAL_DIR"/*.json
  [ "$output" = "foo" ]
}

# sandbox から書ける /tmp に残された symlink を、sandbox 外の hook が辿らない
@test "track-skill and hook-capture ignore a symlink planted at the shared /tmp path" {
  outside="$BATS_TEST_TMPDIR/outside"
  echo secret > "$outside"
  ln -s "$outside" "/tmp/claude-skill-ctx-${SID}" 2>/dev/null || skip "/tmp not writable in this sandbox"
  track=$(jq -r '.hooks.PreToolUse[] | select(.matcher=="Skill") | .hooks[0].command' "$HOOKS_JSON")
  capture=$(jq -r '.hooks.PostToolUseFailure[0].hooks[0].command' "$HOOKS_JSON")
  fail_payload=$(jq -n --arg sid "$SID" '{tool_name:"Bash",tool_input:{command:"x"},error:"boom error",session_id:$sid}')

  # CLAUDE_PLUGIN_DATA が無くても /tmp に fallback しない
  for data in "$CLAUDE_PLUGIN_DATA" ""; do
    export CLAUDE_PLUGIN_DATA="$data"
    run run_hook_cmd "$fail_payload" "$capture"
    [ "$status" -eq 0 ]
    run run_hook_cmd "$(jq -n --arg sid "$SID" '{tool_input:{skill:"foo"},session_id:$sid}')" "$track"
    [ "$status" -eq 0 ]
    [ "$(cat "$outside")" = "secret" ]
  done
  run grep -l secret -r "$CLAUDE_JOURNAL_DIR"
  [ "$status" -eq 1 ]
}
