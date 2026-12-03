# build.jq: gh の生 JSON から 1 repo のダッシュボードのデータ（data.json）を作る。
#
# 引数:
#   --slurpfile repo / open_issues / closed_issues / open_prs / merged_prs / milestones
#       それぞれ gh repo view / gh issue list / gh pr list / gh api .../milestones の出力（1 ファイル 1 値）
#   --argjson now    集計の基準時刻（epoch 秒）。期間は now から weeks 週さかのぼった時点から now まで
#   --argjson weeks  期間の週数
#   --argjson limit  一覧を取ったときの上限件数（件数がこれに達した一覧は truncated として示す）
#
# 週は暦の週ではなく「since から 7 日ずつ」の区切り（タイムゾーンに依存させない）。
# 週末の open issue 数は、いまの open 数から「その時点より後に作られた issue」を引き「その時点より後に
# close された issue」を足して逆算する。期間中に作られた issue は open か期間中の close のどちらかに必ず入るので、
# 一覧が上限に達していなければ負にならない。close 済みの issue を reopen した履歴は追えない（近似）。

def ts: fromdateiso8601;
def iso: todateiso8601;
def round1: . * 10 | round / 10;
def median:
  sort | length as $n
  | if $n == 0 then null
    elif $n % 2 == 1 then .[($n - 1) / 2 | floor]
    else (.[$n / 2 - 1] + .[$n / 2]) / 2 end;
def bot: (.author.is_bot // false);
def label_names: [.labels[]?.name];
def age_days($t): (($now - $t) / 86400 | floor);

# PR の CI: 失敗した check（CheckRun の conclusion / StatusContext の state）と、終わっていない check
def ci_failing:
  any(.statusCheckRollup[]?;
    ((.conclusion // "") | IN("FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"))
    or ((.state // "") | IN("FAILURE", "ERROR")));
def ci_pending:
  any(.statusCheckRollup[]?;
    (.__typename == "CheckRun" and .status != "COMPLETED")
    or ((.state // "") | IN("PENDING", "EXPECTED")));

# PR の段階。上から順に最初に当てはまるもの。reviewDecision が空（review を必須にしていない repo）は merge 待ち
def stage:
  if .isDraft then {stage: "draft", reasons: []}
  else
    [if .mergeable == "CONFLICTING" then "conflict" else empty end,
     if ci_failing then "ci_failing" else empty end] as $blocked
    | if ($blocked | length) > 0 then {stage: "blocked", reasons: $blocked}
      elif .reviewDecision == "CHANGES_REQUESTED" then {stage: "changes_requested", reasons: []}
      elif ci_pending then {stage: "ci_pending", reasons: []}
      elif .reviewDecision == "REVIEW_REQUIRED" then {stage: "review", reasons: []}
      else {stage: "ready", reasons: []} end
  end;

# Conventional Commits の type(scope)。当てはまらないタイトルは null。
# merged_themes は上位 8 種と、残り（9 番目以降の type(scope) と当てはまらないタイトルの合計、theme: null）
def theme:
  (.title | capture("^(?<type>[a-z]+)(\\((?<scope>[^)]+)\\))?!?:") // null)
  | if . == null then null elif .scope then "\(.type)(\(.scope))" else .type end;

def issue_item:
  {number, title, url, age_days: age_days(.t), labels: label_names,
   milestone: (.milestone.title // null), assignees: [.assignees[]?.login]};

$repo[0] as $r
| ($now - $weeks * 604800) as $since
| def bucket($t): if $t < $since or $t > $now then null else ([(($t - $since) / 604800 | floor), $weeks - 1] | min) end;
  def per_week(f): [.[] | bucket(f) | select(. != null)] as $idx | [range(0; $weeks) as $k | [$idx[] | select(. == $k)] | length];
  ($open_issues[0] | map(. + {t: (.createdAt | ts), u: (.updatedAt | ts)})) as $oi
| ($closed_issues[0] | map(select(.closedAt != null) | . + {t: (.createdAt | ts), c: (.closedAt | ts)})
   | map(select(.c >= $since and .c <= $now))) as $ci
| ($merged_prs[0] | map(select(.mergedAt != null) | . + {t: (.createdAt | ts), m: (.mergedAt | ts)})
   | map(select(.m >= $since and .m <= $now))) as $mp
| ($open_prs[0] | map(. + stage + {t: (.createdAt | ts)})) as $op
| $r.issues.totalCount as $open_now
| ([$oi[], $ci[]] | map(select(.t >= $since))) as $opened
| ($opened | per_week(.t)) as $wo
| ($ci | per_week(.c)) as $wc
| ($mp | per_week(.m)) as $wm
| ["ready", "review", "ci_pending", "changes_requested", "blocked", "draft"] as $stages
| {
    repo: {
      name_with_owner: $r.nameWithOwner,
      url: $r.url,
      description: ($r.description // ""),
      default_branch: ($r.defaultBranchRef.name // null)
    },
    generated_at: ($now | iso),
    window: {weeks: $weeks, since: ($since | iso), until: ($now | iso)},
    limit: $limit,
    truncated: {
      open_issues: (($open_issues[0] | length) >= $limit),
      closed_issues: (($closed_issues[0] | length) >= $limit),
      open_prs: (($open_prs[0] | length) >= $limit),
      merged_prs: (($merged_prs[0] | length) >= $limit)
    },
    kpi: {
      open_issues: $open_now,
      open_issues_at_start: ($open_now - ($opened | length) + ($ci | length)),
      opened_issues: ($opened | length),
      closed_issues: ($ci | length),
      closed_not_planned: ([$ci[] | select(.stateReason == "NOT_PLANNED" or .stateReason == "DUPLICATE")] | length),
      open_prs: $r.pullRequests.totalCount,
      merged_prs: ($mp | length),
      merged_prs_bot: ([$mp[] | select(bot)] | length),
      median_pr_lead_hours: ([$mp[] | select(bot | not) | (.m - .t) / 3600] | median | if . == null then null else round1 end),
      median_open_issue_age_days: ([$oi[] | age_days(.t)] | median)
    },
    weekly: [
      range(0; $weeks) as $k
      | ($since + ($k + 1) * 604800) as $end
      | {
          start: (($since + $k * 604800) | iso),
          end: ($end | iso),
          opened: $wo[$k],
          closed: $wc[$k],
          merged: $wm[$k],
          open_at_end: ($open_now - ([$opened[] | select(.t >= $end)] | length) + ([$ci[] | select(.c >= $end)] | length))
        }
    ],
    pr_stages: [$stages[] as $s | {stage: $s, count: ([$op[] | select(.stage == $s)] | length)}],
    open_prs: (
      $op
      | sort_by((.stage as $s | $stages | index($s)), .t)
      | map({number, title, url, author: (.author.login // null), is_bot: bot, age_days: age_days(.t),
             stage, reasons, labels: label_names})
    ),
    merged_themes: (
      [$mp[] | theme]
      | group_by(.) | map({theme: .[0], count: length})
      | sort_by(-.count, (.theme // "~"))
      | (map(select(.theme != null)) | .[:8]) as $top
      | $top + [{theme: null, count: (($mp | length) - ($top | map(.count) | add // 0))} | select(.count > 0)]
    ),
    issue_labels: (
      [$oi[] | if (label_names | length) == 0 then null else label_names[] end]
      | group_by(.) | map({name: .[0], count: length})
      | sort_by(-.count, (.name // ""))
      | if length > 8 then .[:7] + [{other: true, kinds: (length - 7), count: (.[7:] | map(.count) | add)}] else . end
      | map(if .other then {kind: "other", name: null, count, kinds}
            elif .name == null then {kind: "none", name: null, count}
            else {kind: "label", name, count} end)
    ),
    issue_age: ([$oi[] | age_days(.t)] as $a | [
      {bucket: "lt7", count: ([$a[] | select(. < 7)] | length)},
      {bucket: "lt30", count: ([$a[] | select(. >= 7 and . < 30)] | length)},
      {bucket: "lt90", count: ([$a[] | select(. >= 30 and . < 90)] | length)},
      {bucket: "ge90", count: ([$a[] | select(. >= 90)] | length)}
    ]),
    oldest_issues: ($oi | sort_by(.t) | .[:10] | map(issue_item)),
    open_issues: ($oi | sort_by(-.u) | .[:100] | map(issue_item + {updated_days: age_days(.u)})),
    milestones: (
      $milestones[0]
      | map({title, description: (.description // ""), due_on, url: .html_url,
             open: .open_issues, closed: .closed_issues,
             progress: (if (.open_issues + .closed_issues) == 0 then null
                        else (.closed_issues / (.open_issues + .closed_issues) * 1000 | round / 1000) end)})
      | sort_by((.due_on // "9999"), .title)
    ),
    recent_merged: ($mp | sort_by(-.m) | .[:20]
      | map({number, title, url, author: (.author.login // null), is_bot: bot, merged_at: (.m | iso)})),
    recent_closed: ($ci | sort_by(-.c) | .[:20]
      | map({number, title, url, closed_at: (.c | iso), reason: (.stateReason // "COMPLETED")}))
  }
