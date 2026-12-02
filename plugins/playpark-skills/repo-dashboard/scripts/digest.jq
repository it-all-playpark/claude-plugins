# digest.jq: data.json から、AS-IS / TO-BE の要約（notes.json）を書くための要点をテキストで出す。
# 一覧は件数と長さに上限を置く（要約を書く側の文脈に全件を流さない）。

def day: .[0:10];
def clip($n): if length > $n then .[0:$n] + "…" else . end;
def csv: map(tostring) | join(", ");
def stage_ja: {ready: "merge 待ち", review: "レビュー待ち", ci_pending: "CI 実行中",
  changes_requested: "修正待ち", blocked: "止まっている", draft: "draft"}[.];

"# \(.repo.name_with_owner)（\(.window.since | day) 〜 \(.window.until | day)、\(.window.weeks) 週）",
(.repo.description | select(. != "") | "説明: \(clip(200))"),
"",
"## 数字",
"- open issue \(.kpi.open_issues)（期間の始め \(.kpi.open_issues_at_start)）。期間中の新規 \(.kpi.opened_issues)、close \(.kpi.closed_issues)（うち not planned / duplicate \(.kpi.closed_not_planned)）",
"- open PR \(.kpi.open_prs)。期間中の merge \(.kpi.merged_prs)（うち bot \(.kpi.merged_prs_bot)）。merge までの中央値 \(.kpi.median_pr_lead_hours // "—") 時間（bot を除く）",
"- 週ごとの新規 issue: \([.weekly[].opened] | csv)",
"- 週ごとの close: \([.weekly[].closed] | csv)",
"- 週ごとの merge: \([.weekly[].merged] | csv)",
"- 週末の open issue: \([.weekly[].open_at_end] | csv)",
(.truncated | to_entries | map(select(.value) | .key) | select(length > 0)
  | "- 注意: 上限に達して一部しか取れていない一覧: \(join(", "))"),
"",
"## 期間中に merge した PR の内訳（type(scope)、上位）",
(if (.merged_themes | length) == 0 then "- なし"
 else (.merged_themes[] | "- \(.theme // "その他（上位以外の type(scope) と、Conventional Commits 以外のタイトル）") \(.count)") end),
"",
"## 期間中に merge した PR（新しい順、最大 20 件）",
(if (.recent_merged | length) == 0 then "- なし"
 else (.recent_merged[] | "- #\(.number) \(.title | clip(100))\(if .is_bot then "（bot）" else "" end)") end),
"",
"## open PR（\(.kpi.open_prs) 件）",
(if (.open_prs | length) == 0 then "- なし"
 else (.open_prs[:20][] | "- #\(.number) [\(.stage | stage_ja)\(if (.reasons | length) > 0 then ": " + (.reasons | join(" + ")) else "" end)] \(.title | clip(100))（\(.age_days) 日）") end),
"",
"## milestone（open）",
(if (.milestones | length) == 0 then "- なし"
 else (.milestones[] | "- \(.title)（期限 \(.due_on // "なし" | day)、\(.closed)/\(.open + .closed) 完了）\(if .description != "" then ": " + (.description | gsub("\\s+"; " ") | clip(200)) else "" end)") end),
"",
"## open issue のラベル",
(if (.issue_labels | length) == 0 then "- なし"
 else "- " + (.issue_labels | map(if .kind == "label" then "\(.name) \(.count)" elif .kind == "none" then "ラベルなし \(.count)" else "その他 \(.kinds) 種 \(.count)" end) | join(", ")) end),
"",
"## open issue（更新の新しい順、最大 40 件）",
(if (.open_issues | length) == 0 then "- なし"
 else (.open_issues[:40][] | "- #\(.number) \(if (.labels | length) > 0 then "[" + (.labels | join(", ")) + "] " else "" end)\(.title | clip(100))（作成 \(.age_days) 日前\(if .milestone then "、" + .milestone else "" end)）") end)
