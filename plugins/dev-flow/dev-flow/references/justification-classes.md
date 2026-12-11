# 正当化クラスごとの機構

`.claude/rules/dev-flow.md`「正当化クラス（W7）」のクラスに属する distrust 機構と agent への指示の一覧。クラスの定義と
クラス単位の理由は rules に置き、ここは機構の列挙だけを持つ。ここの機構はすべて永続で、モデル更新で撤去しない。
capability-bound へ移さず、`capability-bound.md` に載せない（capability-bound は sunset で撤去されうるため、移すと gate が抜ける）。
敵対的 security review の機構（Codex 経路の判定役 `security-judge` の毎 round の新 spawn と fail-closed を含む）は rules と
`security-review.md` が持つ。

## incentive-structural

勝利宣言の self-judge と moving target を断つ。

- frozen target: `blockSeen` / `reviewSeen`
- stuck 打ち切り: `REVIEW_STUCK`
- critical の append と severity `floor`
- hard cap: `GREEN_MAX` / `BLOCK_MAX` / `AGENT_AC_REIMPL_MAX`
- guard_blocked の replan 除外
- 判定の鮮度（`reviewJudgementAcSource`）: fix の前の tree で返った判定を最終 tree の受入条件の判定に使わない。判定の後に fix が入った run は
  最終 tree で判定し直す（直した本人のループが返した「達成」を、直した後の tree の証拠にしない）
- seed の解除の範囲: 判定役が解除できるのは Diff triage が渡した危険クラス・検出パターンの seed だけ。fail-closed の seed は解除できず、
  `cleared:true` でも evidence の無い解除は受け取らない
- 未達の agent AC の指摘化（`reviewJudgementGapIssues`）: 判定が未達とした agent AC に critical / major の指摘が無ければ major の指摘を足す
  （未達と書きながら LGTM で抜ける経路を残さない）
- blocking_reason 決定論スクラバー（`scrubBlockingDetail`）
- review-finding 決定論スクラバー（`scrubReviewFindingText`。finding の文を fix prompt へ verbatim に流さない）
- CI 判定の中継（`stdout-relay`）の縛り: hook（`hooks/pretool-stdout-relay-guard.sh`）と bind（`_lib/scripts/stdout-relay-bind.mjs`）が
  Bash を prompt の最終行の check-ci 1 単文に、返り値を `stdout` の 1 フィールド（その実 stdout の 1 行目と一字一句同じ文字列か空文字）に限る（中継が PR の文を
  読める限り誘導を否定できない）

## 指示の incentive-structural

逸脱が optimization pressure・context 分断に由来する指示。

- self-judge 禁止
- feedback 全件対応
- self-contained 記述
- topic 反復でアプローチ変更

## blast-radius

不可逆性・accountability で正当化する。

- human merge
- danger-grep → security path
- seeded SEC と HOLD
- pr-iterate の critical/major-always-blocks
- 判定役の `escalations`（人間の判断に返す事項）は ledger の escalate item になり、HOLD で人間に届く
- Final reconcile
- TESTSURF seeding
- lite route の critical/major で昇格
- health の status 判定は `health-report.sh` だけ
- sunset 昇格は人間 merge 経由
