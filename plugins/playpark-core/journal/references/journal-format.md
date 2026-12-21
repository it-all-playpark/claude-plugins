# Journal Entry Format

Skills log via helper script (`<plugin_root>` is the absolute location of a plugin that ships `libexec/journal`: playpark-core, or dev-flow, which carries a generated copy):

```bash
# Log success
<plugin_root>/libexec/journal log <skill> success \
  [--issue N] [--duration-turns N] [--context "key=value"]

# Log failure
<plugin_root>/libexec/journal log <skill> failure \
  --error-category <cat> --error-msg "message" \
  [--error-phase "phase_name"] \
  [--recovery "what was done"] [--recovery-turns N]

# Log partial (completed with issues)
<plugin_root>/libexec/journal log <skill> partial \
  --error-category <cat> --error-msg "message" \
  --recovery "workaround applied" --recovery-turns N

# Telemetry (any JSON object, stored as-is under .telemetry)
<plugin_root>/libexec/journal log <skill> success \
  --telemetry-json '{"merge_tier":"REVIEW","shape":"standard"}'
```

Telemetry has no per-key flags. `--telemetry-json` takes one JSON object (non-object input is an error) and becomes the entry's `telemetry` verbatim, including `null` values. The keys dev-flow writes are listed in `plugins/dev-flow/dev-flow/references/telemetry.md`.

## Error Categories

`lint` | `test` | `build` | `runtime` | `config` | `env` | `merge` | `type-check`

See [error-categories.md](error-categories.md) for full classification guide.

## Source field

All journal entries carry a `source` field indicating how the entry was written:

| Value | Written by | How |
|-------|-----------|-----|
| `"skill"` | Skill workflow | `journal.sh log` (explicit call from skill) |
| `"hook"` | PostToolUseFailure hook | `journal.sh hook-capture` (automatic capture on tool failure) |

**Migration compatibility**: Entries that predate this field may have an absent `source` key **or** a legacy `"hook-capture"` value (written by the old `cmd_hook_capture` implementation). Both are handled by all consumers using inclusive semantics: `(.source // "skill") == "skill"` to select skill entries, and `(.source // "skill") != "skill"` to select non-skill (hook) entries. This treats absent-source as `"skill"` and correctly excludes legacy `"hook-capture"` entries from skill statistics. No backfill is required.

**Aggregation default**: `dev-flow-health` and `journal.sh stats` exclude `source == "hook"` entries by default, to avoid inflating skill-authored failure counts with hook-captured tool failures.

### query/stats filter examples

```bash
# Query last 7 days, skill-authored entries only
journal.sh query --since 7d --source skill

# Stats for skill-authored entries only
journal.sh stats --source skill

# Query hook-captured entries (PostToolUseFailure)
journal.sh query --since 7d --source hook
```

`--source` accepts `skill` or `hook`. Specifying `--source skill` includes entries where the field is absent (migration compatibility). Default behavior differs by subcommand: `query` omitting `--source` returns all entries (filtering use case); `stats` omitting `--source` defaults to `skill` (aggregation use case — hook failure captures are excluded from the denominator unless `--source hook` is given explicitly).

## Write guarantees

Each journal entry is written atomically:

1. The JSON payload is written to a temporary file `$JOURNAL_DIR/.tmp.XXXXXX` (created via `mktemp`).
2. The file is renamed (`mv`) to its final name: `YYYY-MM-DD-HH-MM-SS-<skill>-<pid>.json`.

The PID suffix (`<pid>`) prevents filename collisions when two entries are written within the same second. Because the `*.json` glob only matches final names, partial writes are never exposed to readers.

The `YYYY-MM-DD` prefix is the UTC date of `timestamp`. `query --since` and `prune` rely on it to skip files without reading them.

## Retention

`<plugin_root>/libexec/journal prune [--days 30] [--keep a,b] [--dry-run]` deletes entries older than `--days` unless their `skill` is in the keep list. The default keep list is the dev-flow family (`PRUNE_KEEP_DEFAULT` in `journal.sh`); dev-flow-health judges first_seen / resolved from the full dev-flow / pr-iterate history, so those entries are never pruned by age. Files whose name does not start with a date, or whose JSON cannot be parsed, are kept.

`track-skill` (the PreToolUse `Skill` hook) runs `prune` in the background at most once a day, using `$JOURNAL_DIR/.last-prune` as the stamp. `JOURNAL_PRUNE_DAYS` sets the retention days; `JOURNAL_PRUNE_DAYS=0` disables the automatic run.

Schema reference: [../schemas/journal-entry.schema.json](../schemas/journal-entry.schema.json)
