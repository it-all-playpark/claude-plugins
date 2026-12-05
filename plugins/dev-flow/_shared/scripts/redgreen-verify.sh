#!/usr/bin/env bash
# red→green 実証: 実装だけ退避して base に戻し、test が red→green に転じるか決定論判定する。
# untracked(新規)・tracked-modified いずれの impl ファイルにも対応する。
# 使い方:
#   redgreen-verify state-dir → {"state_dir":"<abs>"}(worktree の外に mktemp -d で作る。失敗は {"state_dir":""} で exit 2)
#   redgreen-verify start --state-dir <abs> [--wait-sec <n=300>] [--base <ref>] [--commands <file>] <worktree> <test_files_csv> <impl_files_csv> [<test_files_csv> <impl_files_csv> ...]
#   redgreen-verify wait  --state-dir <abs> [--wait-sec <n=480>]
#   redgreen-verify stop  --state-dir <abs> [--timeout-sec <n=60>]
#   （内部）redgreen-verify supervise --state-dir <abs> / redgreen-verify run --state-dir <abs>
#   red→green は 1 回の Bash の上限（600 秒）を超えうるので、切り離して実行する（_lib/scripts/bg-job.sh）。
#   start は起動してすぐ返り、wait は最大 --wait-sec 待って、終わっていれば下の出力を、まだなら {"status":"running","results":[]} を返す。
#   results を空で持たせるのは、終わった応答と同じ schema（results 必須）に収めるため。
#   判定は worktree ではなく、worktree の今の状態から PR phase と同じ stage の規則で作った commit(verify-snapshot.sh)を
#   取り出した clone で行う(issue #1457)。impl の退避・base 化・テストの実行はすべて clone の中で、worktree の HEAD・index・
#   作業ツリー・refs は書き換えない。worktree に取り出せないパス(skip-worktree)や commit されない残骸があっても、テストが見る
#   tree は commit される tree と同じになる。commit は supervisor が start ごとに作り(bg_job_hook_prepare)、clone は run が
#   ペアの red と green のそれぞれで新しく作って(open_clone)、その phase の後に消す。実行の止まり方によらず消す
#   (bg_job_hook_cleanup)。使い回さない — テストと依存 install・workspace build は PR の tree のコードで、clone の .git と
#   作業ツリー(変えていない既存テスト・収集の設定を含む)を書き換えられる。前の phase で書き換えたものを後の phase・後のペアの
#   red→green に引き継がない。各 phase では依存 install の前に追跡ファイルの中身を控え(verify-snapshot digest)、テストの直前に
#   同じかを確かめる(recheck)。違えば(install・build が書き換えた)当該ペアを reason "tracked files changed by the dependency
#   install or the workspace build before the tests ran: <paths>" の入力エラーにする。
#   commit か clone を作れないとき(.devflow-tmp/ の下に追跡パスがある worktree を含む)は、全ペアが reason
#   "verify clone unavailable ..." の入力エラー(worktree で走らせて代えない。代えると HEAD と違う作業ツリーの結果が根拠に
#   戻る)。下の説明の worktree は、実行時には clone を指す。
#   state dir の results.json が判定の入力になり、テストは同じ uid で clone を cwd に走る。テストが既知のパスで結果を書けないよう、
#   state dir は worktree と clone の外の推測できない場所に置き(start は worktree の中を拒否する)、読むのは run が完走して書いた結果だけにする(emit_outcome)。
#   stop は実行を止める。
#   (test_files, impl_files) ペアを複数受け、引数順に 1 ペアずつ red(impl を外した clone)→ green(外さない clone)を実行する。
#   退避先の base は既定で worktree の HEAD(implementer は commit しないので、Evaluate の変更は HEAD との差分にある)。
#   --base <ref> を渡すと HEAD と <ref> の merge-base を base にする。Final reconcile は PR の commit 済み tree を
#   判定するので、HEAD 基準では impl が全件 HEAD と同一になり何も外せない(PR の差分 = merge-base からの差分)。
#   merge-base が解決できなければ判定せず {"results":[]} で exit 2。
#   ペアごとの red 意味論は 1 ペア呼び出しと同一(当該ペアの impl だけを外す)。ペアは直列に回し、Evaluate の全 AC を
#   1 呼び出しにまとめるのは spawn 数削減のため(issue #683)。
# テストは repo の任意コードなので sandbox 内で走らせる(bin/redgreen-verify を excludedCommands に登録しない。
# .claude/rules/dev-flow.md)。worktree の index を書く git は使わない(検証用の commit は index の写しから作る)。
# テストの実行の形(起動するコマンド・実行する script)は、Setup が base の tree から解決したコマンドファイル
# (--commands。中身の形は test-commands-prepare.sh)と base($BASE)の tree だけで決める。worktree 側で欠けた・変わったものは
# 入力エラーにして昇格させず、PR 側の形では実行しない(PR が自分のテストの起動の形を選べると、red→green を作れる)。
# テストファイル自体とランナーの設定ファイルは worktree(PR)の内容のまま実行する。言語別に決め打ちした判定は持たない。
#   - status "resolved" で commands({dir, full_command, files_command} の配列)がある(user 設定・resolver): ペアの test_files を
#     含む最も深い entry を 1 つ選び(run-tests の --files と同じ振り分け)、その files_command を空白で区切り、{files} の語を
#     test_files(dir からの相対パス)に置き換えた argv を、dir を cwd に shell を通さず 1 本実行する。test_files がどの entry の
#     dir にも含まれない・複数の entry に分かれる・dir が worktree 内の実ディレクトリでない(無い・symlink)ペアは
#     reason "test command dir ..." の入力エラー。起動内容を worktree のファイルへ委譲する形
#     (npm / pnpm / yarn / bun の script → 全 package.json の scripts、make / just / task → Makefile 等、語が名指す repo の
#     ファイル)は委譲先が $BASE と違うペアを reason "test command script changed vs base: <path> (scripts)" /
#     "test command file changed vs base: <path>" の入力エラーにする
#   - source "runners": $BASE の tree の tests/run-*.sh(mode 100755)を全本、DEVFLOW_TEST_FILES=<test_files を 1 行 1 件で
#     書いたファイル>(run-tests の --files と同じ契約)を渡して実行する。実行する script が worktree で $BASE と違う・欠けている、
#     または $BASE に無い tests/run-*.sh が worktree にあるペアは reason "test runner script changed vs base: <path>" /
#     "test runner script not in base: <path>" の入力エラー(script 自身の出力を red→green の根拠にしない)
#   - --commands 無し・ファイルが無い・JSON として読めない・status "unresolved"・{files} の語がちょうど 1 つ無い:
#     全ペアが reason "test command unresolved (<理由>)" の入力エラー
# 出力(stdout, JSON 1行。results は引数順の配列。root を object にするのは workflow の agent() schema が
# root object を要求するため — haiku proxy に配列を包み直させず verbatim 転写で済ませる):
#   {"results":[{"index":N,"red":bool,"green":bool,"reason":"..."[,"headdiff":{new,modified,unchanged,total}]}, ...]}
# 入力・分離エラーのペアは {"index":N,"red":false,"green":false,"reason":"..."} で続行する(headdiff なし)。
# red / green どちらの test 実行の前にも workspace-prebuild.sh で pnpm ワークスペースのビルド成果物を
# その時点のソースから作り直す(issue #754。red は impl を外した後・green は外さない tree でソースが違うため両方で呼ぶ)。
# ビルドが失敗した phase ではテストを実行せず、当該ペアを reason "workspace build failed: <pkgs> (red|green)"
# の入力・分離エラーと同じ形で返す(テスト未実行を red / green と判定しない)。
# headdiff は判定が完了し(reason "ok")、base を解決できたペアに付く。
# test_files を base(既定 HEAD)基準で new(base に無い)/modified(base にあり差分あり)/unchanged(base と同一)
# に三分類した件数で、runner の種類・拡張子に依存しない fallback 信号。red/green の判定には影響しない。
# exit 0 = 1 ペア以上が判定完了(red/green は JSON 参照) / exit 2 = 全ペアが入力・分離エラー、
# 実行が結果を残さず終わった(stop・上限時間・supervisor の消失)、または引数不正(stdout は {"results":[]})
# (= deterministic 昇格しないこと)。running の応答は exit 0
# REDGREEN_VERIFY_POLL_SEC(状態確認の間隔)は bats が短い間隔で回すための上書き口(workflow は渡さない)。
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREBUILD="$SCRIPT_DIR/workspace-prebuild.sh"

# shellcheck source=../../_lib/scripts/bg-job.sh
source "$SCRIPT_DIR/../../_lib/scripts/bg-job.sh"
BG_JOB_NAME=redgreen-verify
BG_JOB_SELF="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
BG_JOB_POLL_SEC="${REDGREEN_VERIFY_POLL_SEC:-1}"
# supervisor が実行を止める上限。workflow の待機上限（_lib/redgreen-targets.mjs の REDGREEN_WAIT_CAP_SEC）より長くして
# 通常は workflow の stop で止め、workflow が stop を呼ばずに終わったときだけこれで止める
RG_TIMEOUT_SEC=3900

paths() {
  bg_job_paths "$1"
  RG_RESULTS="$BG_JOB_STATE_DIR/results.json"
  TEST_FILES_LIST="$BG_JOB_STATE_DIR/test-files.txt"
}

# impl の退避・headdiff の比較先(commit の sha)。--base 無しは worktree の HEAD。base の ref は clone に無いので、
# supervisor が worktree で解決して run へ渡す(bg_job_hook_prepare)
BASE_REF=""
BASE=""
# 検証用の commit(supervisor が作り、run へ環境変数で渡す。作れなければ空)と worktree。clone は run が red / green の
# phase ごとに作る(open_clone)
VERIFY_SNAPSHOT="$SCRIPT_DIR/verify-snapshot.sh"
VERIFY_SNAP=""
VERIFY_WT=""
VERIFY_BASE=""
CLONE_ERROR="verify clone unavailable (検証用の commit か clone を作れない)"
# テストの起動の形(run が load_test_command で決める)。RUN_MODE は "command"(FILES_WORDS を実行)・"runners"(BASE_RUNNERS を
# 実行)・""(RUN_ERROR を reason にした入力エラー)
RUN_MODE=""
RUN_ERROR=""
# コマンドファイルの commands の dir と files_command(同じ添字で対応。load_test_command が読む)
CMD_DIRS=()
CMD_FILES_COMMANDS=()
# ペアが使う entry(select_pair_command が決める): files_command を空白で区切った語({files} の語をちょうど 1 つ含む)・
# 起動する cwd("." か worktree 相対の dir)・dir からの相対パスにした test_files
FILES_WORDS=()
PAIR_DIR="."
PAIR_TESTS=()
# $BASE の tree の tests/run-*.sh(mode 100755)の worktree 相対パス
BASE_RUNNERS=()
# source "runners" で DEVFLOW_TEST_FILES に渡す一覧(state dir = worktree と clone の外。paths が決める)
TEST_FILES_LIST=""

# --- ペア単位の状態(verify_pair の冒頭で毎回リセットする) ---
TESTS=()
IMPLS=()
# impl ファイルを $BASE(既定 HEAD)基準で三分類する。共有 stash スタック(main checkout・全 worktree・
# 全セッションで共有)には一切読み書きしない — 位置指定 pop は「自分が積んだ entry」を
# 保証せず、他セッションの WIP を worktree に適用する(issue #630)。
#   UNTRACKED_IMPLS: $BASE に無い(未追跡 / git add のみの新規 / --base 以降に commit された新規) → red の clone で rm
#   TRACKED_IMPLS  : $BASE にあり worktree と差分あり → red の clone で write_head_blob により base 化(index は書かない)
#   UNCHANGED_IMPLS: $BASE と同一 → 外さない(base 化しても red 判定に寄与しない)
UNTRACKED_IMPLS=()
TRACKED_IMPLS=()
UNCHANGED_IMPLS=()
PAIR_JSON=""
# 直近の run_tests で workspace-prebuild が失敗したときの理由(成功・対象なしは空)
BUILD_FAILURE=""
# ペアの red / green のテストの直前の照合で、ランナー・委譲先が base と違っていたときの理由(違わなければ空)
RUNNER_FAILURE=""

# phase の clone(cwd)で、依存 install → workspace-prebuild → テストを実行する。install の前に追跡ファイルの中身を控え、
# テストの直前に同じかを確かめる(install と prebuild は PR の tree のコードで、照合を済ませたランナー・委譲先や変えていない
# 既存テストを書き換えられる)。違えば RUNNER_FAILURE に理由を残してテストを実行しない
run_tests() {
  local rc=0 pb_out w path argv sum changed
  BUILD_FAILURE=""
  if ! sum="$(bash "$VERIFY_SNAPSHOT" digest "$PWD" "$VERIFY_SNAP" "$BG_JOB_STATE_DIR/tree.digest" 2>/dev/null)"; then
    RUNNER_FAILURE="verify clone unavailable (clone の追跡ファイルを控えられない)"; return 1
  fi
  # clone の依存(node_modules 等の ignore 済みのものは clone に無い)。Setup の deps と同じ advisory で、失敗しても判定は止めない。
  # PR の tree が決めるコード・実行ファイル(lifecycle script・.pnpmfile.cjs・yarn-path 等)を走らせられない package manager では入れない
  detect-and-install --path "$PWD" --lockfile-only --skip-custom --no-project-code >/dev/null 2>&1 < /dev/null || true
  if ! pb_out="$(bash "$PREBUILD" "$PWD" 2>/dev/null)"; then
    BUILD_FAILURE="$(jq -r '.reason // empty' <<< "$pb_out" 2>/dev/null)"
    [ -n "$BUILD_FAILURE" ] || BUILD_FAILURE="workspace build failed"
    return 1
  fi
  if ! changed="$(bash "$VERIFY_SNAPSHOT" recheck "$PWD" "$BG_JOB_STATE_DIR/tree.digest" "$sum" 2>&1)"; then
    RUNNER_FAILURE="tracked files changed by the dependency install or the workspace build before the tests ran: $(printf '%s' "$changed" | awk 'NR <= 20' | paste -sd, - | sed 's/,/, /g')"
    return 1
  fi
  if [ "$RUN_MODE" = runners ]; then
    printf '%s\n' "${TESTS[@]}" > "$TEST_FILES_LIST" || return 1
    for path in "${BASE_RUNNERS[@]}"; do
      DEVFLOW_TEST_FILES="$TEST_FILES_LIST" "$PWD/$path" >/dev/null 2>&1 < /dev/null || rc=1
    done
    return $rc
  fi
  argv=()
  for w in "${FILES_WORDS[@]}"; do
    if [ "$w" = "{files}" ]; then argv+=("${PAIR_TESTS[@]}"); else argv+=("$w"); fi
  done
  ( cd "$PAIR_DIR" || exit 1; "${argv[@]}" ) >/dev/null 2>&1 < /dev/null || rc=1
  return $rc
}

# ペアの test_files(TESTS)が使う commands の entry を決める(FILES_WORDS / PAIR_DIR / PAIR_TESTS)。各ファイルを含む最も深い
# entry("." は全ファイルを含む)が全ファイルで同じ 1 つのときだけ決まる。決まらない・dir が worktree 内の実ディレクトリでない
# (pwd -P が <worktree の実体>/<dir> と一致しない = 無い・symlink を経由する)ときは理由を stdout に出して 1 を返す
select_pair_command() {
  local t k dir len best best_len chosen=-1
  for t in "${TESTS[@]}"; do
    best=-1; best_len=-1
    for k in "${!CMD_DIRS[@]}"; do
      dir="${CMD_DIRS[$k]}"
      if [ "$dir" = "." ]; then len=0; elif [[ "$t" == "$dir"/* ]]; then len=${#dir}; else continue; fi
      if [ "$len" -gt "$best_len" ]; then best=$k; best_len=$len; fi
    done
    if [ "$best" -lt 0 ]; then echo "test command dir: test file is not under any commands dir: $t"; return 1; fi
    if [ "$chosen" -ge 0 ] && [ "$chosen" -ne "$best" ]; then
      echo "test command dir: test files belong to more than one commands dir: ${CMD_DIRS[$chosen]}, ${CMD_DIRS[$best]}"; return 1
    fi
    chosen=$best
  done
  dir="${CMD_DIRS[$chosen]}"
  if [ "$dir" != "." ]; then
    if [[ -z "$dir" || "$dir" == /* || "/$dir/" == *//* || "/$dir/" == */./* || "/$dir/" == */../* ]] \
        || [ ! -d "$dir" ] || [ "$(cd "$dir" 2>/dev/null && pwd -P)" != "$(pwd -P)/$dir" ]; then
      echo "test command dir is not a real directory inside the worktree: $dir"; return 1
    fi
  fi
  PAIR_DIR="$dir"
  PAIR_TESTS=()
  for t in "${TESTS[@]}"; do
    [ "$dir" = "." ] || t="${t#"$dir"/}"
    # `-` で始まるパスは ./ を付けて渡す(PR が足した `-x` 名のファイルをランナーが option として読み、
    # テストを実行しないまま exit 0 で green にしないように)
    case "$t" in -*) t="./$t" ;; esac
    PAIR_TESTS+=("$t")
  done
  read -r -a FILES_WORDS <<< "${CMD_FILES_COMMANDS[$chosen]}"
}

# source "runners" のとき、実行する tests/run-*.sh が $BASE の tree と同じかを確かめる。違う・欠けている・$BASE に無い
# script があれば、その理由を stdout に出して 1 を返す(git hash-object は書き込まない。失敗は違うものとして数える)
check_base_runners() {
  local path blob
  for path in "${BASE_RUNNERS[@]}"; do
    blob=""
    [ -f "$path" ] && blob="$(git hash-object --no-filters -- "$path" 2>/dev/null)"
    if [ -z "$blob" ] || [ "$blob" != "$(git rev-parse -q --verify "$BASE:$path" 2>/dev/null)" ]; then
      echo "test runner script changed vs base: $path"; return 1
    fi
  done
  for path in tests/run-*.sh; do
    [ -f "$path" ] || continue
    if ! git cat-file -e "$BASE:$path" 2>/dev/null; then
      echo "test runner script not in base: $path"; return 1
    fi
    if [ "$(git hash-object --no-filters -- "$path" 2>/dev/null)" != "$(git rev-parse -q --verify "$BASE:$path" 2>/dev/null)" ]; then
      echo "test runner script changed vs base: $path"; return 1
    fi
  done
  return 0
}

# files_command は base から解決しても、起動内容を worktree のファイルへ委譲する形(PM の script・make / just / task・
# repo の script を名指す語)だと PR が中身を差し替えて red→green を作れる。委譲先が $BASE の tree と同じかを確かめ、
# 違えばその理由を stdout に出して 1 を返す(runners の check_base_runners と同じ扱い。コマンドが名指さないランナーの設定ファイルは対象外)
same_as_base() {
  local path="$1" blob=""
  [ -f "$path" ] && blob="$(git hash-object --no-filters -- "$path" 2>/dev/null)"
  [ -n "$blob" ] && [ "$blob" = "$(git rev-parse -q --verify "$BASE:$path" 2>/dev/null)" ]
}

# 照合するのは $BASE にあるか git が追跡しているパスだけ。PR が持ち込めるのは追跡されたファイルで、未追跡のもの
# (.venv/bin/pytest・node_modules/.bin/* 等の環境側の実行ファイル)まで照合すると全ペアが入力エラーになり実証が成立しない
in_command_scope() {
  [ "$(git cat-file -t "$BASE:$1" 2>/dev/null)" = blob ] || git ls-files --error-unmatch -- "$1" >/dev/null 2>&1
}

# package.json の scripts(pre / post を含む)を $BASE と worktree で比べる。workspace の各 package も対象にする
# (--filter 等で別の package の script に委譲できる)
check_package_scripts() {
  local list path b w
  list="$( { git ls-tree -r --name-only "$BASE" 2>/dev/null; git ls-files -co --exclude-standard 2>/dev/null; } \
    | grep -E '(^|/)package\.json$' | sort -u)"
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    b='{}'
    if git cat-file -e "$BASE:$path" 2>/dev/null; then
      b="$(git cat-file --filters "$BASE:$path" 2>/dev/null | jq -cS '.scripts // {}' 2>/dev/null)" || b=invalid
    fi
    w='{}'
    [ -f "$path" ] && { w="$(jq -cS '.scripts // {}' "$path" 2>/dev/null)" || w=invalid; }
    if [ "$b" != "$w" ]; then
      echo "test command script changed vs base: $path (scripts)"; return 1
    fi
  done <<< "$list"
  return 0
}

check_base_command() {
  local w path f prefix=""
  [ "$PAIR_DIR" = "." ] || prefix="$PAIR_DIR/"
  case "${FILES_WORDS[0]}" in
    npm|pnpm|yarn|bun)
      case "${FILES_WORDS[1]:-}" in
        exec|dlx|x) ;;
        *) check_package_scripts || return 1 ;;
      esac ;;
    make|gmake|just|task)
      for f in GNUmakefile makefile Makefile justfile Justfile .justfile Taskfile.yml Taskfile.yaml; do
        if in_command_scope "$prefix$f"; then
          same_as_base "$prefix$f" || { echo "test command file changed vs base: $prefix$f"; return 1; }
        fi
      done ;;
  esac
  # コマンドが名指す repo のファイル(語そのもの・--opt=<path> の値)
  for w in "${FILES_WORDS[@]}"; do
    [ "$w" = "{files}" ] && continue
    for path in "$w" "${w#*=}"; do
      path="${path#./}"
      [ -n "$path" ] && [[ "$path" != /* ]] || continue
      if in_command_scope "$prefix$path"; then
        same_as_base "$prefix$path" || { echo "test command file changed vs base: $prefix$path"; return 1; }
      fi
    done
  done
  return 0
}

# 検証用の commit を取り出した clone を新しく作って cwd にする(red / green の phase ごと。前の phase のテスト・install・
# build が作業ツリーや .git に残したものを次の phase へ引き継がない)。場所は supervisor が消せるよう state dir に残す。
# 作れなければ 1
open_clone() {
  local clone
  clone="$(bash "$VERIFY_SNAPSHOT" clone "$VERIFY_WT" "$VERIFY_SNAP" "$BASE" 2>>"$BG_JOB_CMD_LOG")" || return 1
  printf '%s\n' "$clone" > "$BG_JOB_STATE_DIR/verify-clone"
  cd "$clone" || return 1
}

# phase の clone を消して worktree に戻る(開いていなければ何もしない)
close_clone() {
  cd "$VERIFY_WT" 2>/dev/null || cd /
  remove_verify_clone
}

# tracked impl 1 件を $BASE の内容と実行ビットに戻す。git checkout HEAD -- は index も書き換える(index.lock を
# 取る)ので使わない — テストを sandbox 内で回すこのスクリプトからは、checkout の .git が sandbox から書けない
# 場合に .git/worktrees/*/index.lock が書けない。blob の読み出し(filter 適用済み)と ls-tree は index に触れない。通常ファイル以外(symlink 等)は失敗扱い。
write_head_blob() {
  local f="$1" mode
  mode="$(git ls-tree "$BASE" -- "$f" 2>/dev/null | awk '{print $1}')"
  case "$mode" in
    100644|100755) : ;;
    *) return 1 ;;
  esac
  git cat-file --filters "$BASE:$f" > "$f" 2>/dev/null || return 1
  if [ "$mode" = 100755 ]; then chmod +x "$f"; else chmod -x "$f"; fi
}

# 1 ペアを判定する。PAIR_JSON に index 抜きの JSON 本体を残し、判定完了なら 0・入力/分離エラーなら 2 を返す。
# red と green はそれぞれ新しく作った clone で実行する(red の clone で impl を外し、green は外さない clone)。
# 開いた clone は呼び出し側の close_clone が消す(return 経路を問わず必ず呼ぶ)。
verify_pair() {
  local test_csv="$1" impl_csv="$2" t i f
  TESTS=(); IMPLS=()
  UNTRACKED_IMPLS=(); TRACKED_IMPLS=(); UNCHANGED_IMPLS=()
  FILES_WORDS=(); PAIR_DIR="."; PAIR_TESTS=()
  PAIR_JSON=""
  RUNNER_FAILURE=""

  IFS=',' read -r -a TESTS <<< "$test_csv"
  IFS=',' read -r -a IMPLS <<< "$impl_csv"

  # テストの起動の形が決まらない(コマンドファイルが無い・unresolved 等)ペアは判定しない
  if [ -z "$RUN_MODE" ]; then
    PAIR_JSON="$(jq -nc --arg r "$RUN_ERROR" '{red: false, green: false, reason: $r}')"
    PAIR_JSON="${PAIR_JSON#\{}"; PAIR_JSON="${PAIR_JSON%\}}"
    return 2
  fi
  if ! open_clone; then
    PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"$CLONE_ERROR\""; return 2
  fi
  # 実行する tests/run-*.sh が base と違うペアは判定しない(impl を退避する前の clone で、PR の tree のコードを走らせる前に確かめる)
  local runner_problem
  if [ "$RUN_MODE" = runners ] && ! runner_problem="$(check_base_runners)"; then
    PAIR_JSON="$(jq -nc --arg r "$runner_problem" '{red: false, green: false, reason: $r}')"
    PAIR_JSON="${PAIR_JSON#\{}"; PAIR_JSON="${PAIR_JSON%\}}"
    return 2
  fi
  # test_files を実行する entry(dir と files_command)が 1 つに決まらないペアは判定しない
  if [ "$RUN_MODE" = command ]; then
    # $(...) の中では配列を残せないので、理由はファイルで受ける
    if ! select_pair_command > "$BG_JOB_STATE_DIR/pair-command.reason"; then
      PAIR_JSON="$(jq -nc --arg r "$(cat "$BG_JOB_STATE_DIR/pair-command.reason")" '{red: false, green: false, reason: $r}')"
      PAIR_JSON="${PAIR_JSON#\{}"; PAIR_JSON="${PAIR_JSON%\}}"
      return 2
    fi
  fi
  # files_command の委譲先(package の script・Makefile 等・名指す repo のファイル)が base と違うペアも判定しない
  if [ "$RUN_MODE" = command ] && ! runner_problem="$(check_base_command)"; then
    PAIR_JSON="$(jq -nc --arg r "$runner_problem" '{red: false, green: false, reason: $r}')"
    PAIR_JSON="${PAIR_JSON#\{}"; PAIR_JSON="${PAIR_JSON%\}}"
    return 2
  fi
  # 層4: test と impl の混在(同一ファイル)は曖昧 → 昇格しない
  for t in "${TESTS[@]}"; do
    for i in "${IMPLS[@]}"; do
      [ "$t" = "$i" ] && { PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"file is both test and impl: $t\""; return 2; }
    done
  done

  for f in "${IMPLS[@]}"; do
    # cat-file -e は $BASE に無いと rc 128 + stderr メッセージ → 抑止して成否だけ使う
    if git cat-file -e "$BASE:$f" >/dev/null 2>&1; then
      if git diff --quiet "$BASE" -- "$f"; then
        UNCHANGED_IMPLS+=("$f")
      else
        TRACKED_IMPLS+=("$f")
      fi
    else
      UNTRACKED_IMPLS+=("$f")
    fi
  done

  # 0. 退避対象(untracked + 変更あり tracked)の存在を、worktree に何も加える前に全件検証する
  #    (削除済み tracked impl は base 化しても red 判定に意味が無いのでここで弾く)
  if [ "${#UNTRACKED_IMPLS[@]}" -gt 0 ]; then
    for f in "${UNTRACKED_IMPLS[@]}"; do
      [ -f "$f" ] || { PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"impl file not found: $f\""; return 2; }
    done
  fi
  if [ "${#TRACKED_IMPLS[@]}" -gt 0 ]; then
    for f in "${TRACKED_IMPLS[@]}"; do
      [ -f "$f" ] || { PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"impl file not found: $f\""; return 2; }
    done
  fi

  # 有効 impl が 0 件 = 何も外せないので red 判定に意味が無い → 判定せず 2(deterministic 昇格しない契約)
  if [ "${#UNTRACKED_IMPLS[@]}" -eq 0 ] && [ "${#TRACKED_IMPLS[@]}" -eq 0 ]; then
    PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"no impl changed vs ${BASE_REF:-HEAD}: $impl_csv\""; return 2
  fi

  # headdiff: test_files を $BASE(既定 HEAD)基準で三分類する(拡張子非依存の fallback 信号。判定には使わない)。
  # PR の tree のコードを走らせる前の clone で数える
  local headdiff_json="" hd_new=0 hd_mod=0 hd_unch=0
  if git rev-parse --verify -q "$BASE" >/dev/null 2>&1; then
    for t in "${TESTS[@]}"; do
      if git cat-file -e "$BASE:$t" >/dev/null 2>&1; then
        if git diff --quiet "$BASE" -- "$t"; then hd_unch=$((hd_unch+1)); else hd_mod=$((hd_mod+1)); fi
      else
        hd_new=$((hd_new+1))
      fi
    done
    headdiff_json=",\"headdiff\":{\"new\":$hd_new,\"modified\":$hd_mod,\"unchanged\":$hd_unch,\"total\":${#TESTS[@]}}"
  fi

  # red の clone で impl を外す。untracked impl は消し、変更あり tracked impl は $BASE の内容で base 化する
  # (green は新しい clone で実行するので、退避・復元はしない)
  if [ "${#UNTRACKED_IMPLS[@]}" -gt 0 ]; then
    for f in "${UNTRACKED_IMPLS[@]}"; do
      rm -f "$f"
    done
  fi
  if [ "${#TRACKED_IMPLS[@]}" -gt 0 ]; then
    for f in "${TRACKED_IMPLS[@]}"; do
      if ! write_head_blob "$f"; then
        PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"base checkout failed: $f\""; return 2
      fi
    done
  fi

  # red 判定(impl 退避中: test は落ちるべき)
  local red green build_failure=""
  if run_tests; then red=false; else red=true; fi
  [ -n "$BUILD_FAILURE" ] && build_failure="$BUILD_FAILURE (red)"
  close_clone

  # green 判定(impl を外さない新しい clone: test は通るべき)。red でビルドが失敗していても、成果物を green の
  # ソースで作り直すため green 側の run_tests は必ず実行する
  if ! open_clone; then
    PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"$CLONE_ERROR\""; return 2
  fi
  if run_tests; then green=true; else green=false; fi
  [ -z "$build_failure" ] && [ -n "$BUILD_FAILURE" ] && build_failure="$BUILD_FAILURE (green)"

  if [ -n "$build_failure" ]; then
    PAIR_JSON="\"red\":false,\"green\":false,\"reason\":\"$build_failure\""; return 2
  fi
  # テストの直前に追跡ファイルが控えと違っていた phase がある(そのテストの出力を red→green の根拠にしない)
  if [ -n "$RUNNER_FAILURE" ]; then
    PAIR_JSON="$(jq -nc --arg r "$RUNNER_FAILURE" '{red: false, green: false, reason: $r}')"
    PAIR_JSON="${PAIR_JSON#\{}"; PAIR_JSON="${PAIR_JSON%\}}"
    return 2
  fi

  PAIR_JSON="\"red\":$red,\"green\":$green,\"reason\":\"ok\"$headdiff_json"
  return 0
}

# 結果を atomic に書く(wait が書きかけを読まないように)
write_results() {
  local tmp="$RG_RESULTS.$$.tmp"
  printf '%s\n' "$1" > "$tmp" && mv "$tmp" "$RG_RESULTS"
}

# ---------------------------------------------------------------------------
# run(supervisor が起こす command。clone を cwd にして判定する。引数は start が spec に書く)
# ---------------------------------------------------------------------------

# コマンドファイル(spec の commands)と $BASE の tree からテストの起動の形を決める(RUN_MODE / RUN_ERROR)
load_test_command() {
  local file mode entry meta path n=0 w k count words
  file="$(bg_job_read_field "$BG_JOB_SPEC" .commands)"
  if [ -z "$file" ] || [ ! -f "$file" ]; then
    RUN_ERROR="test command unresolved (コマンドファイルが無い)"; return
  fi
  mode="$(jq -r 'if type != "object" then "invalid"
    elif .status == "unresolved" then "unresolved"
    elif .status == "resolved" and .source == "runners" then "runners"
    elif .status == "resolved" and (.commands | type == "array" and length > 0
        and all(.[]; type == "object" and (.dir | type == "string") and (.files_command | type == "string"))) then "command"
    else "invalid" end' "$file" 2>/dev/null)" || mode=invalid
  case "$mode" in
    command)
      count="$(jq -r '.commands | length' "$file")"
      for ((k = 0; k < count; k++)); do
        CMD_DIRS+=("$(jq -r --argjson k "$k" '.commands[$k].dir' "$file")")
        CMD_FILES_COMMANDS+=("$(jq -r --argjson k "$k" '.commands[$k].files_command' "$file")")
        read -r -a words <<< "${CMD_FILES_COMMANDS[$k]}"
        n=0
        for w in ${words[@]+"${words[@]}"}; do [ "$w" = "{files}" ] && n=$((n+1)); done
        if [ "$n" -ne 1 ]; then
          RUN_ERROR="test command unresolved (files_command に {files} の語がちょうど 1 つ無い)"; return
        fi
      done
      RUN_MODE=command ;;
    runners)
      # 1 行 1 エントリの出力を here-string で読む(process substitution は sandbox で /dev/fd が塞がれる)
      while IFS= read -r entry; do
        meta="${entry%%$'\t'*}"
        path="${entry#*$'\t'}"
        [[ "$path" == tests/run-*.sh && "$meta" == 100755\ blob\ * ]] && BASE_RUNNERS+=("$path")
      done <<< "$(git ls-tree "$BASE" -- tests/ 2>/dev/null)"
      if [ "${#BASE_RUNNERS[@]}" -eq 0 ]; then
        RUN_ERROR="test command unresolved (base の tree に tests/run-*.sh が無い)"; return
      fi
      RUN_MODE=runners ;;
    unresolved) RUN_ERROR="test command unresolved (status unresolved)" ;;
    *) RUN_ERROR="test command unresolved (コマンドファイルを読めない)" ;;
  esac
}

cmd_run() {
  VERIFY_SNAP="${REDGREEN_VERIFY_SNAP:-}"
  VERIFY_WT="$(bg_job_read_field "$BG_JOB_SPEC" .cwd)"
  BASE_REF="$(bg_job_read_field "$BG_JOB_SPEC" .base)"
  BASE="${REDGREEN_VERIFY_BASE:-}"
  # 呼び出し元の環境の同名変数は継がない(入れ子の run-tests の一覧を tests/run-*.sh に渡さない)。検証用の commit もテストに渡さない
  unset DEVFLOW_CHANGED_FILES DEVFLOW_BASE DEVFLOW_TEST_FILES DEVFLOW_FAILED_FILES REDGREEN_VERIFY_SNAP REDGREEN_VERIFY_BASE
  if [ -z "$BASE" ]; then
    echo "merge-base failed: HEAD ${BASE_REF:-HEAD}" >&2
    write_results '{"results":[]}'
    exit 2
  fi
  # 判定は検証用の commit の clone で行う。commit が無ければ worktree では走らせず、全ペアを入力エラーにする。
  # 起動の形は $BASE の tree とコマンドファイルだけで決まる(worktree の object を読むだけ)
  if [ -z "$VERIFY_SNAP" ] || ! cd "$VERIFY_WT" 2>/dev/null; then
    RUN_ERROR="$CLONE_ERROR"
  else
    load_test_command
  fi

  local args=() a
  while IFS= read -r a; do args+=("$a"); done <<< "$(jq -r '.pairs[]' "$BG_JOB_SPEC")"
  set -- "${args[@]}"

  local results=() completed=0 index=0 k out
  while [ "$#" -ge 2 ]; do
    if verify_pair "$1" "$2"; then completed=$((completed+1)); fi
    close_clone
    results+=("{\"index\":$index,$PAIR_JSON}")
    index=$((index+1))
    shift 2
  done

  out='{"results":['
  for ((k = 0; k < ${#results[@]}; k++)); do
    [ "$k" -gt 0 ] && out="$out,"
    out="$out${results[$k]}"
  done
  # 書けなければ exit 0 / 2 で終わらない(残っている results.json を run の結果として読ませない)
  write_results "$out]}" || exit 3
  [ "$completed" -gt 0 ] && exit 0
  exit 2
}

# ---------------------------------------------------------------------------
# bg-job の hook(検証用の clone を作る・消す)
# ---------------------------------------------------------------------------

# base を worktree で解決し、検証用の commit を作る(clone は run が phase ごとに作る)。作れなければ空のまま run を起こし、
# run が入力エラーを返す
bg_job_hook_prepare() {
  local wt ref snap
  wt="$(bg_job_read_field "$BG_JOB_SPEC" .cwd)"
  ref="$(bg_job_read_field "$BG_JOB_SPEC" .base)"
  if [ -n "$ref" ]; then
    VERIFY_BASE="$(git -C "$wt" merge-base HEAD "$ref" 2>/dev/null)" || VERIFY_BASE=""
  else
    VERIFY_BASE="$(git -C "$wt" rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null)" || VERIFY_BASE=""
  fi
  [ -n "$VERIFY_BASE" ] || return 0
  snap="$(bash "$VERIFY_SNAPSHOT" commit "$wt" 2>>"$BG_JOB_CMD_LOG")" || return 0
  VERIFY_SNAP="${snap%% *}"
}

bg_job_hook_command_env() {
  export REDGREEN_VERIFY_SNAP="$VERIFY_SNAP" REDGREEN_VERIFY_BASE="$VERIFY_BASE"
}

# run が開いている phase の clone を消す(supervisor が trap を走らせずに消えたときは stop / wait が state dir の記録から消す)
remove_verify_clone() {
  local f="$BG_JOB_STATE_DIR/verify-clone"
  [ -f "$f" ] || return 0
  bash "$VERIFY_SNAPSHOT" remove "$(cat "$f")"
  rm -f "$f"
}

bg_job_hook_cleanup() { remove_verify_clone; }
# supervisor が KILL 等で trap を走らせずに居なくなったときは、stop / wait がここで消す
bg_job_hook_orphan_cleanup() { remove_verify_clone; }

# ---------------------------------------------------------------------------
# start / wait / stop
# ---------------------------------------------------------------------------

# bg-job の応答を redgreen-verify の出力に畳む
emit_outcome() {
  local job="$1"
  if [ "$(jq -r '.status // empty' <<< "$job")" = running ]; then
    echo '{"status":"running","results":[]}'
    return 0
  fi
  # 終わった応答はどれも supervisor がもう居ない。後片付けをせずに消えた場合はここで clone を消す
  bg_job_hook_orphan_cleanup
  # results.json を書いて exit 0 / 2 で終わるのは完走した run だけ。テストが run ごと落とした(kill -9 0 等)ときに
  # 上書きされずに残ったファイルを結果として読まない
  local code
  code="$(jq -r '.exit_code' <<< "$job")"
  if [ -f "$RG_RESULTS" ] && { [ "$code" = 0 ] || [ "$code" = 2 ]; }; then
    cat "$RG_RESULTS"
    [ "$code" = 0 ] && return 0
    return 2
  fi
  echo "redgreen-verify: 結果が無い: $job" >&2
  echo '{"results":[]}'
  return 2
}

cmd_state_dir() {
  local dir tmp="${TMPDIR:-/tmp}"
  # macOS の TMPDIR は末尾が / で、そのままだと // を含むパスになり redgreenStateDirFrom が拒否する
  if dir="$(mktemp -d "${tmp%/}/redgreen-verify.XXXXXXXX")"; then
    jq -nc --arg d "$dir" '{state_dir: $d}'
    return 0
  fi
  echo '{"state_dir":""}'
  return 2
}

cmd_start() {
  local wait_sec="$1" base="$2" commands="$3" worktree="$4" problem
  shift 4
  case "$BG_JOB_STATE_DIR/" in
    "$worktree"/*)
      echo "redgreen-verify: --state-dir ($BG_JOB_STATE_DIR) が worktree の中にある(テストが結果を書ける)" >&2
      echo '{"results":[]}'
      return 2 ;;
  esac
  # 前回 run の残り(同じ state dir)を先に止める
  if ! problem="$(bg_job_reset "$worktree")"; then
    echo "redgreen-verify: $problem" >&2
    echo '{"results":[]}'
    return 2
  fi
  bg_job_write_json "$BG_JOB_SPEC" --arg cwd "$worktree" \
    --arg command "bash $(printf '%q' "$BG_JOB_SELF") run --state-dir $(printf '%q' "$BG_JOB_STATE_DIR")" \
    --argjson timeout_seconds "$RG_TIMEOUT_SEC" --arg base "$base" --arg commands "$commands" \
    --argjson pairs "$(printf '%s\n' "$@" | jq -R . | jq -sc .)" \
    '{cwd: $cwd, command: $command, timeout_seconds: $timeout_seconds, base: $base, commands: $commands, pairs: $pairs}'
  emit_outcome "$(bg_job_start "$wait_sec")"
}

# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

usage() {
  [ -z "${1:-}" ] || echo "redgreen-verify: $1" >&2
  echo "usage: redgreen-verify.sh state-dir" >&2
  echo "       redgreen-verify.sh start --state-dir <abs> [--wait-sec <n>] [--base <ref>] [--commands <file>] <worktree> <test_files_csv> <impl_files_csv> [<test_files_csv> <impl_files_csv> ...]" >&2
  echo "       redgreen-verify.sh wait --state-dir <abs> [--wait-sec <n>]" >&2
  echo "       redgreen-verify.sh stop --state-dir <abs> [--timeout-sec <n>]" >&2
  echo '{"results":[]}'
  exit 2
}

main() {
  local sub="${1:-}" state_dir='' wait_sec='' timeout_sec='' base='' commands=''
  case "$sub" in
    state-dir) cmd_state_dir; return ;;
    start|wait|stop|supervise|run) shift ;;
    *) usage 'subcommand (state-dir|start|wait|stop) required' ;;
  esac
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --state-dir|--wait-sec|--timeout-sec|--base|--commands)
        [ -n "${2:-}" ] || usage "$1 requires a value"
        case "$1" in
          --state-dir) state_dir="$2" ;;
          --wait-sec) wait_sec="$2" ;;
          --timeout-sec) timeout_sec="$2" ;;
          --base) base="$2" ;;
          --commands) commands="$2" ;;
        esac
        shift 2 ;;
      --*) usage "Unknown option: $1" ;;
      *) break ;;
    esac
  done
  [ -n "$state_dir" ] || usage '--state-dir is required'
  [[ -z "$wait_sec" || "$wait_sec" =~ ^[0-9]+$ ]] || usage "--wait-sec must be a non-negative integer, got '$wait_sec'"
  [[ -z "$timeout_sec" || "$timeout_sec" =~ ^[0-9]+$ ]] || usage "--timeout-sec must be a non-negative integer, got '$timeout_sec'"
  if [ "$sub" = start ]; then
    [ "$#" -ge 3 ] && [ $(( $# % 2 )) -eq 1 ] || usage
  else
    [ "$#" -eq 0 ] || usage "Unexpected argument: $1"
  fi
  mkdir -p "$state_dir" 2>/dev/null
  paths "$(cd "$state_dir" 2>/dev/null && pwd || echo "$state_dir")"

  case "$sub" in
    supervise) bg_job_supervise ;;
    run) cmd_run ;;
    start)
      local worktree
      worktree="$(cd "$1" 2>/dev/null && pwd)" || { echo "cd failed: $1" >&2; echo '{"results":[]}'; exit 2; }
      shift
      cmd_start "$wait_sec" "$base" "$commands" "$worktree" "$@" ;;
    wait) emit_outcome "$(bg_job_wait "$wait_sec")" ;;
    stop) bg_job_stop "$timeout_sec" ;;
  esac
}

main "$@"
