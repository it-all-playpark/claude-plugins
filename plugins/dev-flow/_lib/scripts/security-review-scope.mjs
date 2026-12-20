// security-review-scope.mjs - PR の diff を取り、敵対的 security review の対象かを _lib/security-review-scope.mjs で
// 決める CLI（issue #1063）。libexec/security-review-scope（_shared/scripts/security-review-scope.sh 経由）から呼ぶ。
// 規則は security-review-scope.mjs の 1 か所に置き、shell 側に写しを持たない。
//
// Usage:
//   node security-review-scope.mjs <worktree> <base-ref> [<head-ref>] [--save-diff]
//     → `<base-ref>...<head-ref>`（既定 HEAD）の diff を判定する（PR の commit 済みの diff）
//   node security-review-scope.mjs <worktree> <base-ref> --working-tree
//     → merge-base(<base-ref>, HEAD) と検証用の commit（`libexec/verify-snapshot commit` が worktree の今の状態から
//       作る。未コミット・untracked を含み、実 index は触らない）の diff を判定する（dev-flow の Diff triage。
//       implementer は commit しない）。作業ツリーは自分で読まない — テスト・ほかの判定と同じ tree を見る
//   --save-diff: diff 全文を worktree の外の新しい一時ディレクトリ（os.tmpdir() 配下の dev-flow-security-review-XXXXXX）の
//     pr.diff に書き、review_dir / diff_path を返す（pr-iterate の security-reviewer・Codex 経路の prep が読む）
//     中身を外せる画像（_lib の elidedImages）があれば、同じディレクトリに pr.codex.diff（その画像を除いた diff）と
//     pr.elided.json（外した画像の一覧）も書く。Codex 経路の prep だけが読む。用意に失敗したら書かない（prep は pr.diff を使う）
//
// stdout: JSON 1 行 {ok, target, reasons, file_count, head_sha, reviewer_context_changed, review_dir, diff_path, error?}
//   reasons は固定の code と件数（`not_allowlisted:3` 等。_lib の reasonCodeCounts）だけで、ファイルパス・diff 由来の
//   文字列を出さない（stdout を写す agent へ PR が決めた文字列を渡すと、判定を書き換える文を混ぜられる）。error も
//   固定の code（`usage` / `git_failed`）だけで、git の stderr は stdout にも stderr にも出さない（同じ理由）。
//   reviewer_context_changed: diff が security-reviewer の session に自動で読み込まれる指示ファイルを含むか
//   （_lib の isReviewerContextPath と、base / head の指示ファイルが `@<path>` で import するファイル。取得に失敗したときは true）。
//   ok:false（取得・判定に失敗）のときも target:true を出す（fail-closed）。usage error だけ exit 2、それ以外は exit 0。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isReviewerContextPath, reviewerImportClosure, securityReviewScope, SECURITY_SCOPE_DIFF_ARGS, SECURITY_SCOPE_GIT_CONFIG,
  parseRawDiff, elidedImageCandidates, elidedImages,
} from '../security-review-scope.mjs'

const emit = (obj, code = 0) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
  process.exit(code)
}
const failClosed = (error) => ({ ok: false, target: true, reasons: ['scope_unavailable:1'], file_count: null, head_sha: null, reviewer_context_changed: true, review_dir: null, diff_path: null, error })

const argv = process.argv.slice(2)
const saveDiff = argv.includes('--save-diff')
const workingTree = argv.includes('--working-tree')
const positional = argv.filter((a) => a !== '--save-diff' && a !== '--working-tree')
if (positional.length < 2 || positional.length > 3 || (workingTree && positional.length === 3) || positional.some((a) => a.startsWith('-'))) {
  emit(failClosed('usage'), 2)
}
const [worktree, base, head = 'HEAD'] = positional

const git = (args, env = {}) => execFileSync('git', ['-C', worktree, ...SECURITY_SCOPE_GIT_CONFIG, ...args], {
  env: { ...process.env, ...env }, maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
})
const gitText = (args, env) => git(args, env).toString('utf8').trim()

// `git cat-file --batch` の出力（`<oid> <type> <size>\n<中身>\n` の並び。無い oid は `<oid> missing\n`）から oid → {type, size, head} を作る
const readBlobHeads = (oids) => {
  const out = new Map()
  if (oids.length === 0) return out
  const buf = execFileSync('git', ['-C', worktree, 'cat-file', '--batch'], {
    input: `${oids.join('\n')}\n`, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let pos = 0
  for (const oid of oids) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) throw new Error('cat-file: truncated')
    const m = buf.subarray(pos, nl).toString('latin1').match(/^([0-9a-f]+) (\w+) (\d+)$/)
    if (!m || m[1] !== oid) throw new Error('cat-file: unexpected header')
    const size = Number(m[3])
    if (buf.length < nl + 1 + size + 1) throw new Error('cat-file: truncated')
    out.set(oid, { type: m[2], size, head: buf.subarray(nl + 1, nl + 1 + Math.min(size, 16)) })
    pos = nl + 1 + size + 1
  }
  return out
}

// Codex 経路の入力（pr.codex.diff・pr.elided.json）を reviewDir に書く。中身を外すファイルは git の pathspec で除き、
// 除いた後のファイル一覧が「全体 − 外した画像」と一致するときだけ書く（`a.png` を外す pathspec は `a.png/x.sh` にも当たる —
// 画像をディレクトリに置き換える PR でコードを巻き込んで隠さない）。
const ELIDE_PATHSPEC_BYTES_MAX = 100 * 1024
const saveCodexInput = (reviewDir, from, to, names) => {
  const records = parseRawDiff(git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to]).toString('utf8'))
  if (records == null) return
  const candidates = elidedImageCandidates(records)
  if (candidates.length === 0) return
  const heads = readBlobHeads([...new Set(candidates.flatMap((c) => [c.oldOid, c.newOid]).filter((x) => x != null))])
  const elided = elidedImages(candidates, (oid) => heads.get(oid) ?? null)
  if (elided.length === 0) return
  const pathspec = ['--', ':(top)', ...elided.map((e) => `:(top,exclude,literal)${e.path}`)]
  if (pathspec.reduce((n, x) => n + Buffer.byteLength(x) + 1, 0) > ELIDE_PATHSPEC_BYTES_MAX) return
  const rest = git(['diff', ...SECURITY_SCOPE_DIFF_ARGS, '--name-only', '-z', from, to, ...pathspec]).toString('utf8').split('\u0000').filter((x) => x !== '')
  const dropped = new Set(elided.map((e) => e.path))
  const expected = names.filter((n) => !dropped.has(n))
  if (dropped.size !== elided.length || rest.length !== expected.length || rest.some((n, i) => n !== expected[i])) return
  const patch = git(['diff', ...SECURITY_SCOPE_DIFF_ARGS, from, to, ...pathspec])
  writeFileSync(join(reviewDir, 'pr.codex.diff'), patch, { flag: 'wx' })
  writeFileSync(join(reviewDir, 'pr.elided.json'), `${JSON.stringify(elided)}\n`, { flag: 'wx' })
}

let result
try {
  let headSha = null
  let to
  if (workingTree) {
    const snapshot = JSON.parse(execFileSync(process.env.DEVFLOW_VERIFY_SNAPSHOT ?? fileURLToPath(new URL('../../libexec/verify-snapshot', import.meta.url)), ['commit', worktree], { stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8'))
    to = gitText(['rev-parse', '--verify', `${snapshot.commit}^{commit}`])
  } else {
    headSha = gitText(['rev-parse', '--verify', `${head}^{commit}`])
    to = headSha
  }
  // `<base>...<to>` と同じ diff（merge-base から <to>）を 2 つの rev で取る
  const from = gitText(['merge-base', base, workingTree ? 'HEAD' : to])
  const revs = [from, to]
  const patchBuf = git(['diff', ...SECURITY_SCOPE_DIFF_ARGS, from, to])
  const names = git(['diff', ...SECURITY_SCOPE_DIFF_ARGS, '--name-only', '-z', from, to]).toString('utf8').split('\u0000').filter((x) => x !== '')
  // base / head の指示ファイル（isReviewerContextPath）から `@<path>` import を再帰的にたどる。import 先を PR が変えると
  // security-reviewer の session に攻撃者の文が指示として届くので、文書の拡張子でも対象にする
  const root = gitText(['rev-parse', '--show-toplevel'])
  const imports = revs.flatMap((rev) => {
    // `<mode> <type> <oid>\t<path>`。import は大文字小文字を区別しない FS で解決されるので、小文字のキーで tree の実パスを引く
    const entries = new Map()
    for (const rec of git(['ls-tree', '-r', '-z', rev]).toString('utf8').split('\u0000')) {
      const m = rec.match(/^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/s)
      if (m) entries.set(m[4].toLowerCase(), { mode: m[1], oid: m[3], path: m[4] })
    }
    const roots = [...entries.values()].map((e) => e.path).filter(isReviewerContextPath)
    // 無いパスは null。ある筈の blob を読めなければ git が throw し、全体が git_failed（対象）に倒れる
    // 途中のディレクトリが symlink（`docs` → `real` で `@docs/x.md`）なら、その symlink を link として返し、
    // closure 側が symlink の先 + 残りのパスとしてたどり直す
    const read = (p) => {
      const segs = String(p).split('/')
      for (let k = 1; k < segs.length; k++) {
        const d = entries.get(segs.slice(0, k).join('/').toLowerCase())
        if (d?.mode === '120000') {
          const target = git(['cat-file', 'blob', d.oid]).toString('utf8').replace(/\/+$/, '')
          // closure は link を p のディレクトリから解決するので、symlink の親ディレクトリまで `..` で戻す
          const up = target.startsWith('/') ? [] : Array(segs.length - k).fill('..')
          return { link: [...up, target, ...segs.slice(k)].join('/') }
        }
      }
      const e = entries.get(String(p).toLowerCase())
      if (e == null || e.mode === '160000') return null
      const body = git(['cat-file', 'blob', e.oid]).toString('utf8')
      return e.mode === '120000' ? { link: body } : { text: body }
    }
    // path をディレクトリとする配下のファイル（ディレクトリへの symlink の先を closure が展開する）
    const list = (p) => {
      const prefix = `${String(p).toLowerCase()}/`
      return [...entries.entries()].filter(([k]) => k.startsWith(prefix)).map(([, e]) => e.path)
    }
    return reviewerImportClosure(roots, read, root, list)
  })
  const scope = securityReviewScope({ patch: patchBuf.toString('utf8'), names, imports })
  let reviewDir = null
  let diffPath = null
  if (saveDiff) {
    reviewDir = mkdtempSync(join(tmpdir(), 'dev-flow-security-review-'))
    diffPath = join(reviewDir, 'pr.diff')
    writeFileSync(diffPath, patchBuf, { flag: 'wx' })
    // 失敗しても review は pr.diff 全文で回せるので、判定の結果（ok / target）は変えない
    try { saveCodexInput(reviewDir, from, to, names) } catch { /* pr.codex.diff / pr.elided.json を書かない */ }
  }
  result = { ok: true, target: scope.target, reasons: scope.codes, file_count: names.length, head_sha: headSha, reviewer_context_changed: scope.reviewer_context_changed, review_dir: reviewDir, diff_path: diffPath }
} catch {
  result = failClosed('git_failed')
}
emit(result)
