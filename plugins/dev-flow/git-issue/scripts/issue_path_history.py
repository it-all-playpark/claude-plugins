#!/usr/bin/env python3
"""List recently closed issues whose body mentions any of the given paths.

git-issue の軽い経路の手順 1 が呼ぶ。パスは finding 由来で `$(…)`・引用符・バッククォートを含みうるので、
受け取る口はファイルだけにし、パスは gh に渡さない。窓の中で close した issue を REST（`gh api`）で全件取り、本文を
Python で照合する（GraphQL の `gh issue list` は cloud session で 403 になる。検索 API は網羅を保証しない）。
同じ仕組みを直した issue かの判断は呼び出し側の LLM が本文を読んで行い、このスクリプトは件数で経路を決めない。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from urllib.parse import urlencode
from datetime import datetime, timedelta, timezone
from pathlib import Path

DEFAULT_DAYS = 30
PER_PAGE = 100
# 窓の取得のページ数の上限（100 件 × 50 ページ）。上限に達した結果は欠けている可能性があるので成功扱いにしない
MAX_PAGES = 50


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        fail(f"usage: {message}", 2)


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def fail(message: str, code: int = 1) -> None:
    emit({"ok": False, "error": message})
    sys.exit(code)


def read_paths(path_file: str | None) -> list[str]:
    if not path_file:
        raise ValueError("--path-file is required")
    try:
        text = Path(path_file).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as e:
        raise ValueError(f"cannot read --path-file {path_file}: {e}") from e
    paths: list[str] = []
    for line in text.splitlines():
        if line.strip() and line not in paths:
            paths.append(line)
    if not paths:
        raise ValueError(f"--path-file {path_file} has no paths")
    return paths


def build_window_command(cutoff: datetime, repo: str | None, page: int) -> list[str]:
    # since は updated_at で絞るので、窓の中で close した issue を全部含む（close も更新に数える）。closed_at は collect() で見る
    query = urlencode({
        "state": "closed",
        "since": cutoff.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "per_page": PER_PAGE,
        "page": page,
    })
    # gh api は {owner}/{repo} をカレント repo に展開する
    return ["gh", "api", f"repos/{repo or '{owner}/{repo}'}/issues?{query}"]


def run_gh(cmd: list[str]) -> list[dict]:
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
    except OSError as e:
        raise RuntimeError(f"cannot run gh: {e}") from e
    if result.returncode != 0:
        message = (result.stderr or result.stdout or "unknown gh error").strip()
        raise RuntimeError(f"gh api failed for the closed-issue window (exit {result.returncode}): {message}")
    try:
        issues = json.loads(result.stdout)
    except json.JSONDecodeError as e:
        raise RuntimeError(f"gh api returned invalid JSON for the closed-issue window: {e}") from e
    if not isinstance(issues, list):
        raise RuntimeError("gh api returned non-list JSON for the closed-issue window")
    return issues


def window_issues(cutoff: datetime, repo: str | None) -> list[dict]:
    """窓の中で更新された closed issue（PR を除く）を全ページ取る。上限のページ数に達したら失敗にする。"""
    issues: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        batch = run_gh(build_window_command(cutoff, repo, page))
        issues.extend(i for i in batch if isinstance(i, dict) and "pull_request" not in i)
        if len(batch) < PER_PAGE:
            return issues
    raise RuntimeError(
        f"closed issues in the window reached the fetch limit ({MAX_PAGES * PER_PAGE}); results may be incomplete"
    )


def parse_closed_at(value: object) -> datetime:
    if not isinstance(value, str):
        raise RuntimeError(f"issue closed_at is not a string: {value!r}")
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as e:
        raise RuntimeError(f"issue closed_at is not ISO 8601: {value!r}") from e


def collect(paths: list[str], repo: str | None, days: int) -> list[dict]:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    found: list[dict] = []
    for issue in window_issues(cutoff, repo):
        if parse_closed_at(issue.get("closed_at")) < cutoff:
            continue
        body = issue.get("body")
        matched = [path for path in paths if isinstance(body, str) and path in body]
        if matched:
            found.append({
                "number": issue.get("number"),
                "title": issue.get("title"),
                "closedAt": issue.get("closed_at"),
                "body": body,
                "matched_paths": matched,
            })
    return sorted(found, key=lambda i: parse_closed_at(i["closedAt"]), reverse=True)


def parse_args() -> argparse.Namespace:
    parser = JsonArgumentParser(
        description="List closed issues from the last N days whose body mentions a path in --path-file.",
    )
    parser.add_argument("--path-file", help="File with one repo-relative path per line (blank lines ignored)")
    parser.add_argument("--repo", help="Target repository in owner/repo format")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS, help=f"Window in days (default: {DEFAULT_DAYS})")
    args = parser.parse_args()
    if args.days < 1:
        parser.error("--days must be a positive integer")
    return args


def main() -> None:
    args = parse_args()
    try:
        paths = read_paths(args.path_file)
        issues = collect(paths, args.repo, args.days)
    except (ValueError, RuntimeError) as e:
        fail(str(e))
    emit({"ok": True, "window_days": args.days, "issues": issues})


if __name__ == "__main__":
    main()
