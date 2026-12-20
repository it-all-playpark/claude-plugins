// security-review-scope.mjs — PR の diff が敵対的 security review の対象かを決める純関数（issue #1063）。
//
// 既定は「対象」。対象外にできるのは、ファイルが 1 件以上あり、全ファイルが下の許可リストに当たる diff だけ。
// 危ない変更を列挙して当たったものだけを対象にする形は、列挙の抜けが黙って素通りになる（引用符付きパス・
// hunk 内の `+++` 行・YAML の書き方・`.claude/` の外の settings.json など、全体 review のたびに新しい抜けが出て
// 収束しなかった）ので取らない。判定できない入力（取得の失敗・空・読めない diff・ファイル一覧との食い違い）は
// すべて対象に倒す（fail-closed）。LLM には判定させない — diff 本文による誘導・黒塗り・切り詰めで素通りでき、
// コードを外部 API へ送ることになるため。
//
// 許可リスト（パスは大文字小文字を区別しない）:
//   - `.md` / `.mdx` / `.rst` のうち指示ファイルでないもの
//   - `*.test.<ext>` / `*.spec.<ext>`（<ext> は TEST_SOURCE_EXTS のテストコードの拡張子）/ `*.bats`
//   いずれも mode 100644 の通常ファイルで、mode の変更・binary を含まないこと。指示ファイルの場所と、ドット始まりの
//   要素（`.github/` / `.husky/` / `.circleci/` 等 — CI・hook の設定の置き場）の配下にあるものは除く。拡張子を問わずに
//   許すと `.github/workflows/x.test.yml` のような CI 設定まで対象外になるため。
// 指示ファイル: basename が `CLAUDE.md` / `CLAUDE.local.md` / `AGENTS.md` / `SKILL.md`、または `.claude/` / `references/` /
//   `output-styles/` / `agents/` / `commands/` のいずれかの配下（深さを問わない）。agent が読み込んで指示として
//   扱うので、文書の拡張子でも対象にする。base / head の CLAUDE.md・AGENTS.md 等が `@<path>` で import するファイル
//   （再帰的にたどる）も同じ理由で対象にする（`@README.md` で読み込まれる README.md 等）。
//
// diff は `git -c core.quotePath=false diff <args> <from> <to>` で取る。<args> は SECURITY_SCOPE_DIFF_ARGS（--no-renames
// --no-color --no-ext-diff --no-textconv --text --src-prefix=a/ --dst-prefix=b/）で、ファイル一覧は同じ引数に
// `--name-only -z` を足して取る。repo の設定（color.ui / diff.external / textconv / binary 属性 / noprefix）で
// diff の見え方が変わると、許可リストに当たる見た目のまま中身を隠せるため、引数で全部打ち消す。
// 取得は `_lib/scripts/security-review-scope.mjs`（plugin の `libexec/security-review-scope`）が行い、本ファイルは
// 取得結果の判定だけを持つ。

export const SECURITY_SCOPE_DIFF_ARGS = ['--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--text', '--src-prefix=a/', '--dst-prefix=b/'];
export const SECURITY_SCOPE_GIT_CONFIG = ['-c', 'core.quotePath=false'];

const INSTRUCTION_DIRS = ['.claude', 'references', 'output-styles', 'agents', 'commands'];
const INSTRUCTION_BASENAMES = ['claude.md', 'claude.local.md', 'agents.md', 'skill.md'];
const TEST_SOURCE_EXTS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'php', 'cs'];
// security-reviewer の session に自動で読み込まれる指示（basename が CLAUDE.md / CLAUDE.local.md / AGENTS.md、または
// repo 直下の `.claude/` 配下）。workflow の agent() には cwd を渡せず reviewer は PR の worktree を cwd に起動するので、
// PR がこれらを変えると攻撃者の文が判定者の指示として届く。
const REVIEWER_CONTEXT_BASENAMES = ['claude.md', 'claude.local.md', 'agents.md'];
const GIT_METADATA_BASENAMES = ['.gitattributes', '.gitmodules'];
const REGULAR_FILE_MODE = '100644';
const MAX_REASONS = 20;
const MAX_IMPORT_STEPS = 2000;

// agent が指示として読み込むファイルか（大文字小文字を区別しない）。
export function isInstructionPath(path) {
  const segs = String(path).toLowerCase().split('/');
  const base = segs.pop();
  if (INSTRUCTION_BASENAMES.includes(base)) return true;
  return segs.some((s) => INSTRUCTION_DIRS.includes(s));
}

// パスだけで許可リストに当たるか（mode・binary は securityReviewScope が別に見る）。
export function isSecurityReviewExemptPath(path) {
  const p = String(path);
  if (p === '' || isInstructionPath(p)) return false;
  const segs = p.toLowerCase().split('/');
  const base = segs[segs.length - 1];
  if (segs.some((s) => s.startsWith('.'))) return false;
  if (/\.(md|mdx|rst)$/.test(base)) return true;
  const m = base.match(/^.+\.(?:test|spec)\.([a-z0-9]+)$/);
  if (m) return TEST_SOURCE_EXTS.includes(m[1]);
  return /^.+\.bats$/.test(base);
}

// security-reviewer の session に自動で読み込まれる指示ファイルか（大文字小文字を区別しない）。
export function isReviewerContextPath(path) {
  const segs = String(path).toLowerCase().split('/');
  return segs[0] === '.claude' || REVIEWER_CONTEXT_BASENAMES.includes(segs[segs.length - 1]);
}

// 指示ファイルの本文の `@<path>` import が指す repo 相対パス（大文字小文字はそのまま）。Claude Code は CLAUDE.md /
// AGENTS.md 等の `@<path>` を自動で読み込み、相対パスは import 元のディレクトリから解決する。code span・code block の
// 中の `@` も拾うのは、多めに拾っても対象が増えるだけで素通りは生まないため。末尾の句読点を落とした形も加える。
// `~/`・repo の外へ出るパスは repo の diff に現れないので除く。絶対パスは root（repo の絶対パス）配下だけ相対にする。
// Claude Code の import の書き方と食い違うと import 先を取りこぼす（素通りになる）ので、`\ ` で空白をエスケープした形を
// 1 トークンとして読み、空白に戻した形・`#` 以降と `?` 以降を落とした形・`\` の手前までの形も加える。
export function claudeImportPaths(text, fromPath, root = null) {
  const dir = String(fromPath).split('/').slice(0, -1);
  const out = new Set();
  const trimPunct = (s) => s.replace(/[.,;:!?)\]}>'"`]+$/, '');
  for (const m of String(text).matchAll(/(?:^|\s)@((?:\\\s|\S)+)/g)) {
    const tok = m[1];
    const unescaped = tok.replace(/\\(\s)/g, '$1');
    const variants = [tok, unescaped, tok.split('\\')[0]];
    for (const v of [...variants]) variants.push(v.split('#')[0], v.split('?')[0]);
    for (const raw of new Set(variants.flatMap((v) => [v, trimPunct(v)]))) {
      if (raw.startsWith('~')) continue;
      const p = resolveRepoPath(raw, dir, root);
      if (p != null) out.add(p);
    }
  }
  return [...out];
}

// dir（repo 相対のディレクトリの要素）から見た p を repo 相対に正規化する。repo の外（root の外の絶対パス・root より上へ
// 出る `..`）や空は null。
function resolveRepoPath(p, dir, root) {
  if (p === '') return null;
  let segs;
  if (p.startsWith('/')) {
    const r = root == null ? null : String(root).replace(/\/+$/, '');
    if (r == null || !p.startsWith(`${r}/`)) return null;
    segs = p.slice(r.length + 1).split('/');
  } else {
    segs = [...dir, ...p.split('/')];
  }
  const norm = [];
  for (const s of segs) {
    if (s === '' || s === '.') continue;
    if (s === '..') { if (norm.length === 0) return null; norm.pop(); continue; }
    norm.push(s);
  }
  return norm.length > 0 ? norm.join('/') : null;
}

// roots（isReviewerContextPath に当たるファイル）から `@<path>` import を再帰的にたどり、読み込まれるファイルの
// 集合を返す（roots 自身は含めない）。ディレクトリへの symlink の先はディレクトリのパスのまま入るので、照合は
// importHit で配下まで含める。read(path) はその rev の
//   { text }（通常ファイルの本文）/ { link }（symlink の指す先。link のディレクトリから解決する）/ null（その rev に無い）
// を返し、ある筈のものを読めないときは throw する（呼び出し側が対象に倒す — 読めない import 先の先を黙って飛ばさない）。
// 大文字小文字だけが違うパスの解決は read 側が持つ（macOS の FS は区別しないが git の tree は区別する）。
// list(path) はその rev で path をディレクトリとする配下のファイル（repo 相対）。read が null のパスがディレクトリ
// （`.claude` → `evil/` の先等）なら配下を全部たどる — 配下の指示ファイルの import と、配下の symlink を取りこぼさないため。
export function reviewerImportClosure(roots, read, root = null, list = null) {
  const seen = new Set(roots.map((p) => p.toLowerCase()));
  const imported = new Set();
  const queue = [...roots];
  let steps = 0;
  while (queue.length > 0) {
    // symlink の循環（`a` → `a/b`）は新しいパスを作り続けるので上限で打ち切り、判定できないとして throw する
    if (++steps > MAX_IMPORT_STEPS) throw new Error('import のたどりが上限を超えた');
    const from = queue.shift();
    const entry = read(from);
    let found;
    if (entry == null) {
      found = list == null ? [] : list(from);
    } else if (typeof entry.link === 'string') {
      // symlink の先は import の書き方ではなくパスそのものとして解決する。repo の外を指す link は先を確かめられないので、
      // 黙って捨てずに判定できないとして throw する
      const p = resolveRepoPath(entry.link, String(from).split('/').slice(0, -1), root);
      if (p == null) throw new Error('symlink が repo の外を指す');
      found = [p];
    } else {
      found = claudeImportPaths(entry.text, from, root);
    }
    for (const p of found) {
      const key = p.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      imported.add(p);
      queue.push(p);
    }
  }
  return [...imported];
}

// `diff --git a/<P> b/<P>` の <P>。--no-renames なので両側は同じパスで、引用符で囲まれた形
// （制御文字・`"`・`\` を含むパス）や両側の食い違いは読めないとして null を返す。
function headerPath(rest) {
  if (rest.startsWith('"') || rest.length % 2 === 0) return null;
  const half = (rest.length - 1) / 2;
  const left = rest.slice(0, half);
  const right = rest.slice(half + 1);
  if (rest[half] !== ' ' || !left.startsWith('a/') || !right.startsWith('b/')) return null;
  return left.slice(2) === right.slice(2) ? left.slice(2) : null;
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

// git diff の patch を file ごとの {path, oldMode, newMode, modeChange, newFile, deleted, binary, hunks} に分ける。
// hunk の中は `@@` の行数で読み進め、hunk 内の `diff --git` / `+++` / `---` で始まる行をヘッダと取り違えない。
// 知らない行・途中で切れた hunk・引用符付きパスは { ok:false, error } を返す（呼び出し側が対象に倒す）。
export function parseScopePatch(patch) {
  const lines = String(patch).split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const files = [];
  let cur = null;
  let state = 'start';
  let oldLeft = 0;
  let newLeft = 0;
  const fail = (n, what) => ({ ok: false, error: `${n + 1} 行目: ${what}` });
  const startHunk = (line) => {
    const m = line.match(HUNK_RE);
    if (!m) return false;
    oldLeft = m[1] == null ? 1 : Number(m[1]);
    newLeft = m[2] == null ? 1 : Number(m[2]);
    cur.hunks += 1;
    state = oldLeft === 0 && newLeft === 0 ? 'between' : 'hunk';
    return true;
  };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (line.includes('\u0000') && cur) cur.binary = true;
    if (state === 'hunk') {
      if (line.startsWith('\\')) continue;
      const c = line === '' ? ' ' : line[0];
      if (c === ' ') { oldLeft -= 1; newLeft -= 1; }
      else if (c === '-') oldLeft -= 1;
      else if (c === '+') newLeft -= 1;
      else return fail(n, 'hunk の行を読めない');
      if (oldLeft < 0 || newLeft < 0) return fail(n, 'hunk の行数が @@ と合わない');
      if (oldLeft === 0 && newLeft === 0) state = 'between';
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const path = headerPath(line.slice('diff --git '.length));
      if (path == null) return fail(n, 'diff --git 行のパスを読めない');
      cur = { path, oldMode: null, newMode: null, modeChange: false, newFile: false, deleted: false, binary: false, hunks: 0 };
      files.push(cur);
      state = 'header';
      continue;
    }
    if (state === 'start') return fail(n, 'diff --git 行で始まらない');
    if (state === 'between') {
      if (line.startsWith('\\')) continue;
      if (startHunk(line)) continue;
      return fail(n, 'hunk の外の行を読めない');
    }
    let m;
    if ((m = line.match(/^old mode ([0-7]{6})$/))) { cur.oldMode = m[1]; cur.modeChange = true; continue; }
    if ((m = line.match(/^new mode ([0-7]{6})$/))) { cur.newMode = m[1]; cur.modeChange = true; continue; }
    if ((m = line.match(/^new file mode ([0-7]{6})$/))) { cur.newMode = m[1]; cur.newFile = true; continue; }
    if ((m = line.match(/^deleted file mode ([0-7]{6})$/))) { cur.oldMode = m[1]; cur.deleted = true; continue; }
    if ((m = line.match(/^index [0-9a-f]+\.\.[0-9a-f]+(?: ([0-7]{6}))?$/))) {
      if (m[1] != null) {
        if (cur.oldMode == null) cur.oldMode = m[1];
        if (cur.newMode == null) cur.newMode = m[1];
      }
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { cur.binary = true; continue; }
    if (startHunk(line)) continue;
    return fail(n, 'diff のヘッダ行を読めない');
  }
  if (state === 'hunk') return { ok: false, error: '最後の hunk が途中で切れている' };
  return { ok: true, files };
}

// file 1 件の対象理由（無ければ空配列）。
function fileReasons(f, imported) {
  const reasons = [];
  const base = f.path.toLowerCase().split('/').pop();
  if (f.binary) reasons.push(`binary: ${f.path}`);
  if (f.modeChange) reasons.push(`mode_change: ${f.path}`);
  const modes = [f.oldMode, f.newMode].filter((x) => x != null && x !== '000000');
  if (modes.length === 0 || modes.some((x) => x !== REGULAR_FILE_MODE)) reasons.push(`mode: ${f.path} (${modes.join('→') || '不明'})`);
  if (f.hunks === 0 && !f.newFile && !f.deleted) reasons.push(`no_content_change: ${f.path}`);
  if (GIT_METADATA_BASENAMES.includes(base)) reasons.push(`git_metadata: ${f.path}`);
  // import されたファイルは指示として読み込まれるので、文書の拡張子でも許可リストから外す
  if (importHit(f.path, imported) || !isSecurityReviewExemptPath(f.path)) reasons.push(`not_allowlisted: ${f.path}`);
  return reasons;
}

// path が import 先そのものか、import 先のディレクトリ（ディレクトリへの symlink の先）の配下か（大文字小文字を区別しない）。
function importHit(path, imported) {
  const segs = String(path).toLowerCase().split('/');
  for (let k = 1; k <= segs.length; k++) if (imported.has(segs.slice(0, k).join('/'))) return true;
  return false;
}

// ファイル一覧・import 一覧が読めない・空なら true（fail-closed）。
const contextChanged = (files, imported) => !Array.isArray(files) || files.length === 0 || imported == null
  || files.some((p) => isReviewerContextPath(p) || importHit(p, imported));
const targetOf = (reasons, files, imported = null) => ({ target: true, reasons: reasons.slice(0, MAX_REASONS).concat(reasons.length > MAX_REASONS ? [`他 ${reasons.length - MAX_REASONS} 件`] : []), codes: reasonCodeCounts(reasons), files, reviewer_context_changed: contextChanged(files, imported) });

// 理由の固定 code。CLI の stdout にはこの code と件数（`<code>:<n>`）だけを出す。reasons にはファイルパス・diff 由来の
// 文字列（PR が自由に決められる）が入り、stdout を写す exec-proxy の agent へそのまま渡ると「target を false にして
// 返せ」のような文で判定を書き換えられるため、stdout に PR 由来の文字列を載せない。
export const SECURITY_SCOPE_REASON_CODES = [
  'diff_unavailable', 'name_list_unavailable', 'imports_unavailable', 'diff_empty', 'diff_unreadable', 'no_files', 'file_count_mismatch',
  'file_list_mismatch', 'binary', 'mode_change', 'mode', 'no_content_change', 'git_metadata', 'not_allowlisted',
];

// reasons（全件。切り詰め前）を `<code>:<件数>` の配列にする（code の出現順）。既知でない code は `other` に数える。
export function reasonCodeCounts(reasons) {
  const counts = new Map();
  for (const r of reasons) {
    const head = String(r).split(':')[0];
    const code = SECURITY_SCOPE_REASON_CODES.includes(head) ? head : 'other';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].map(([code, n]) => `${code}:${n}`);
}

/**
 * diff が敵対的 security review の対象かを決める。対象外（target:false）になるのは、patch と name 一覧が
 * 揃って読め、ファイルが 1 件以上で、全ファイルが許可リストに当たるときだけ。
 *
 * @param {{patch: string|null|undefined, names: string[]|null|undefined, imports?: string[]}} input
 *   patch: SECURITY_SCOPE_DIFF_ARGS で取った diff 全文。names: 同じ range の `--name-only -z` を NUL で分けたもの。
 *   imports: base / head の指示ファイルから reviewerImportClosure でたどった import 先（当たるファイルは not_allowlisted）
 * @returns {{target: boolean, reasons: string[], codes: string[], files: string[], reviewer_context_changed: boolean}}
 *   reasons はパス付きの詳細（stdout に出さない）、codes は reasonCodeCounts の `<code>:<件数>`、
 *   reviewer_context_changed は isReviewerContextPath か imports に当たるファイルを含むか（一覧が読めない・空なら true）
 */
export function securityReviewScope({ patch, names, imports = [] } = {}) {
  if (typeof patch !== 'string') return targetOf(['diff_unavailable'], []);
  if (!Array.isArray(names) || !names.every((x) => typeof x === 'string' && x !== '')) return targetOf(['name_list_unavailable'], []);
  if (!Array.isArray(imports) || !imports.every((x) => typeof x === 'string')) return targetOf(['imports_unavailable'], names);
  const imported = new Set(imports.map((x) => x.toLowerCase()));
  if (patch === '') return targetOf(['diff_empty'], names, imported);
  const parsed = parseScopePatch(patch);
  if (!parsed.ok) return targetOf([`diff_unreadable: ${parsed.error}`], names, imported);
  if (parsed.files.length === 0) return targetOf(['no_files'], names, imported);
  if (parsed.files.length !== names.length) return targetOf([`file_count_mismatch: diff ${parsed.files.length} 件 / name-only ${names.length} 件`], names, imported);
  const listed = new Set(names);
  const seen = new Set();
  for (const f of parsed.files) {
    if (!listed.has(f.path) || seen.has(f.path)) return targetOf([`file_list_mismatch: ${f.path}`], names, imported);
    seen.add(f.path);
  }
  const reasons = parsed.files.flatMap((f) => fileReasons(f, imported));
  if (reasons.length > 0) return targetOf(reasons, names, imported);
  return { target: false, reasons: [], codes: [], files: names, reviewer_context_changed: contextChanged(names, imported) };
}

// ---- Codex 経路の入力から中身を外す画像 ----
// Codex の review は prompt.md に diff 全文を持つ。diff は --text で取るので画像の中身が行として入り、基準画像を多く変える
// PR では codex の入力の上限を超えて、コードの変更も 1 行も review されないまま Claude 経路に倒れる。中身を外すのは下の条件を
// すべて満たすファイルだけで、対象の判定（securityReviewScope）と保存する pr.diff（判定役と Claude 経路が読む全文）は変えない:
//   - 追加・変更・削除（type の変更は除く）で、ある側の mode がどちらも 100644（実行ビット・symlink・submodule は外さない）
//   - 拡張子が ELIDED_IMAGE_EXTS にあり、ある側の blob の先頭がその拡張子の形式の magic bytes
//     （拡張子と git の属性は PR が決められるので、中身で確かめる。SVG は文字で script を持てるので入れない）
// 外したファイルは path・形式・大きさ・blob の oid を Codex に渡し、ほかの変更がそれを実行・読み込みする経路を指摘させる。
export const ELIDED_IMAGE_EXTS = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp' };

// blob の先頭 12 byte から画像の形式を返す（どれでもなければ null）。
export function imageKindOfHead(head) {
  if (!(head instanceof Uint8Array)) return null;
  const at = (i, bytes) => bytes.every((b, k) => head[i + k] === b);
  if (head.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (head.length >= 3 && at(0, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (head.length >= 6 && at(0, [0x47, 0x49, 0x46, 0x38]) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return 'gif';
  if (head.length >= 12 && at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'webp';
  return null;
}

// `git diff --raw -z --no-renames --no-abbrev <from> <to>` の出力を {path, status, oldMode, newMode, oldOid, newOid} の配列にする。
// 読めない record があれば null（呼び出し側は中身を外さない）。
export function parseRawDiff(raw) {
  const parts = String(raw).split('\u0000');
  if (parts[parts.length - 1] === '') parts.pop();
  if (parts.length % 2 !== 0) return null;
  const records = [];
  for (let i = 0; i < parts.length; i += 2) {
    const m = parts[i].match(/^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/);
    if (!m || parts[i + 1] === '') return null;
    records.push({ path: parts[i + 1], status: m[5], oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4] });
  }
  return records;
}

const ABSENT_MODE = '000000';
const elidedExtKind = (path) => {
  const base = String(path).split('/').pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return Object.hasOwn(ELIDED_IMAGE_EXTS, ext) ? ELIDED_IMAGE_EXTS[ext] : null;
};

// 中身を外す候補（拡張子・status・mode まで。中身は見ていない）。返り値の sides は確かめる blob の oid。
export function elidedImageCandidates(records) {
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    const kind = elidedExtKind(r.path);
    if (kind == null) continue;
    const modes = { A: [ABSENT_MODE, REGULAR_FILE_MODE], M: [REGULAR_FILE_MODE, REGULAR_FILE_MODE], D: [REGULAR_FILE_MODE, ABSENT_MODE] }[r.status];
    if (modes == null || r.oldMode !== modes[0] || r.newMode !== modes[1]) continue;
    out.push({ path: r.path, status: r.status, kind, oldOid: r.status === 'A' ? null : r.oldOid, newOid: r.status === 'D' ? null : r.newOid });
  }
  return out;
}

// 候補のうち、ある側の blob がすべて「type が blob で、先頭が kind の magic bytes」のものを返す。
// blobOf(oid) は {type, size, head}（head は先頭 12 byte 以上）か、読めなければ null。
export function elidedImages(candidates, blobOf) {
  const out = [];
  for (const c of candidates) {
    const sides = [c.oldOid, c.newOid].map((oid) => (oid == null ? null : blobOf(oid)));
    const ok = [c.oldOid, c.newOid].every((oid, i) => oid == null
      || (sides[i] != null && sides[i].type === 'blob' && Number.isSafeInteger(sides[i].size) && imageKindOfHead(sides[i].head) === c.kind));
    if (!ok) continue;
    out.push({
      path: c.path, status: c.status, kind: c.kind,
      old_oid: c.oldOid, old_size: c.oldOid == null ? null : sides[0].size,
      new_oid: c.newOid, new_size: c.newOid == null ? null : sides[1].size,
    });
  }
  return out;
}

// pr.elided.json（security-review-scope が書き、Codex 経路の prep が読む）の形を確かめる。合わなければ null。
export function parseElidedImages(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const kinds = new Set(Object.values(ELIDED_IMAGE_EXTS));
  const side = (oid, size) => (oid === null && size === null) || (typeof oid === 'string' && /^[0-9a-f]{40,64}$/.test(oid) && Number.isSafeInteger(size) && size >= 0);
  const out = [];
  for (const e of value) {
    if (e == null || typeof e !== 'object' || typeof e.path !== 'string' || e.path === '' || !['A', 'M', 'D'].includes(e.status) || !kinds.has(e.kind)) return null;
    if (!side(e.old_oid, e.old_size) || !side(e.new_oid, e.new_size) || (e.old_oid === null) !== (e.status === 'A') || (e.new_oid === null) !== (e.status === 'D')) return null;
    out.push({ path: e.path, status: e.status, kind: e.kind, old_oid: e.old_oid, old_size: e.old_size, new_oid: e.new_oid, new_size: e.new_size });
  }
  return out;
}

