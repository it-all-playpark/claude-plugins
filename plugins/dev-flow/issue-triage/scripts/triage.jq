# issue-triage.sh collect の集計。入力: $issues $open_pulls $closed_pulls $labels（各 [配列]）, $now, $limit, $repo, $label
# 出力: {repo, generated_at, label, labels, truncated, issues[]}
# issues[] は放置が長い順（最終更新が古い順）。各 issue に、本文・タイトルで "#N" と参照した open PR と merge 済み PR を付ける。

def days_since($t): (($now - ($t | fromdateiso8601)) / 86400 | floor);
# "#12" / "owner/repo#12" / "issues/12" の形の参照番号を拾う（"#123" が "#12" に一致しないよう境界を見る）
def refs: [(. // "") | scan("(?:#|/issues/)([0-9]+)(?![0-9])") | .[0] | tonumber] | unique;
# 「直す」語を伴う参照（GitHub が close に使う語）
def closing_refs: [(. // "") | ascii_downcase | scan("(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+(?:[a-z0-9_.-]+/[a-z0-9_.-]+)?#([0-9]+)(?![0-9])") | .[0] | tonumber] | unique;
def pr_summary: {number, title, url: .html_url, draft: (.draft // false), merged_at: (.merged_at // null), author: (.user.login // null)};

($open_pulls[0] | map(. + {_refs: ((.title // "") + "\n" + (.body // "") | refs), _closing: ((.title // "") + "\n" + (.body // "") | closing_refs)})) as $op
| ($closed_pulls[0] | map(select(.merged_at != null)) | map(. + {_refs: ((.title // "") + "\n" + (.body // "") | refs), _closing: ((.title // "") + "\n" + (.body // "") | closing_refs)})) as $mp
| ($issues[0] | map(select(has("pull_request") | not))) as $all
| {
    repo: $repo,
    generated_at: ($now | todate),
    label: (if $label == "" then null else $label end),
    labels: ($labels[0] | map(.name) | sort),
    open_issue_count: ($all | length),
    truncated: (($all | length) > $limit),
    issues: (
      $all
      | sort_by(.updated_at)
      | .[:$limit]
      | map(
          . as $i
          | {
              number, title,
              url: .html_url,
              author: (.user.login // null),
              labels: [.labels[]?.name] | sort,
              assignees: [.assignees[]?.login],
              milestone: (.milestone.title // null),
              comments,
              age_days: days_since(.created_at),
              idle_days: days_since(.updated_at),
              body_excerpt: ((.body // "") | if length > 1500 then .[:1500] + "…" else . end),
              open_prs: [$op[] | select(._refs | index($i.number)) | pr_summary],
              merged_prs: [$mp[] | select(._refs | index($i.number)) | pr_summary + {closes: (._closing | index($i.number) != null)}]
            }
        )
    )
  }
