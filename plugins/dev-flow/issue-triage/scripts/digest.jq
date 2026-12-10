# triage.json の要点。Claude がどの issue から読むかを決めるための一覧で、判定は書かない。
def row: "- #\(.number) \(.title) [\(.labels | join(",") | if . == "" then "ラベルなし" else . end)] 放置\(.idle_days)日"
  + (if (.merged_prs | length) > 0 then " / merge 済み PR: " + ([.merged_prs[] | "#\(.number)" + (if .closes then "(close 語あり)" else "" end)] | join(" ")) else "" end)
  + (if (.open_prs | length) > 0 then " / open PR: " + ([.open_prs[] | "#\(.number)"] | join(" ")) else "" end);

"# \(.repo) の open issue \(.open_issue_count) 件" + (if .label then "（ラベル \(.label)）" else "" end)
  + (if .truncated then "。放置の長い \(.issues | length) 件だけ集めた" else "" end),
"",
"## merge 済み PR が参照している（解消済みの候補）",
([.issues[] | select((.merged_prs | length) > 0) | row] | if length == 0 then "- なし" else .[] end),
"",
"## open PR が参照している（進行中）",
([.issues[] | select((.merged_prs | length) == 0 and (.open_prs | length) > 0) | row] | if length == 0 then "- なし" else .[] end),
"",
"## ラベルが無い",
([.issues[] | select((.labels | length) == 0) | "- #\(.number) \(.title)"] | if length == 0 then "- なし" else .[] end),
"",
"## そのほか（放置の長い順）",
([.issues[] | select((.merged_prs | length) == 0 and (.open_prs | length) == 0) | row] | if length == 0 then "- なし" else .[] end)
