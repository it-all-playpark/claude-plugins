export const meta = {
  name: 'dev-flow-evaluate-run',
  description: 'dev-flow の Diff triage（realized diff から shape・danger・security review の対象を判定し、判定役が確かめる項目を ledger に積み、宣言のある run は基準画像を撮る）。dev-flow-run からだけ workflow() で起動する。journal handoff は親が行う',
  phases: [
    { title: 'Diff triage' },
  ],
}

// inline-regions-anchor: 生成区間（_lib の canonical）はこの行の後ろに続く。手書きの処理は生成区間の後ろに置く（schema は生成区間の定数を参照する）。
// ==== BEGIN inline: _lib/agent-namespace.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const AGENT_NAMESPACE = 'dev-flow:'

function nsAgentOpts(opts) {
  const bare = opts == null ? undefined : opts.agentType
  if (typeof bare !== 'string' || bare.trim() === '') {
    throw new Error('nsAgentOpts: opts.agentType が必要（受信: ' + JSON.stringify(bare) + '）')
  }
  if (bare.indexOf(':') !== -1) {
    throw new Error(
      'nsAgentOpts: agentType は bare な論理名で渡す（namespace はここで付与する。受信: '
      + JSON.stringify(bare) + '）',
    )
  }
  return { ...opts, agentType: AGENT_NAMESPACE + bare }
}
// ==== END inline: _lib/agent-namespace.mjs ====
// ==== BEGIN inline: _lib/structured-output-failure.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function isStructuredOutputFailure(e) {
  if (e == null) return false
  const msg = String(e.message ?? e)
  return msg.includes('without calling StructuredOutput') || msg.includes('StructuredOutput retry cap')
}
// ==== END inline: _lib/structured-output-failure.mjs ====
// ==== BEGIN inline: _lib/stage-contract.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const EVALUATE_ARGS_SPEC = {
  plugin_root: 'string',
  base: 'string',
  worktree: 'string',
  gate_policy: 'string',
  state: {
    req: 'object', plan: 'object', concerns: 'array', dhPrompt: 'string',
    greenFixCount: 'number', implDroppedCount: 'number',
    baseFailing: { env: 'array' },
  },
  visual_snapshots: 'object|null',
}

function stageTypeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function stageShapeErrors(value, spec, path = '') {
  if (stageTypeOf(value) !== 'object') return [`${path || '(root)'}: object が必要（受信: ${stageTypeOf(value)}）`]
  const errors = []
  for (const [key, want] of Object.entries(spec)) {
    const at = path ? `${path}.${key}` : key
    const v = value[key]
    if (v === undefined) {
      errors.push(`${at}: 欠落`)
    } else if (typeof want === 'object') {
      errors.push(...stageShapeErrors(v, want, at))
    } else if (!want.split('|').includes(stageTypeOf(v))) {
      errors.push(`${at}: ${want} が必要（受信: ${stageTypeOf(v)}）`)
    }
  }
  return errors
}

function validateStageArgs(stage, args, spec) {
  const errors = stageShapeErrors(args, spec)
  if (errors.length) throw new Error(`${stage}: 引数の形が不正 — ${errors.join(' / ')}`)
  return args
}

function requirePluginRoot(stage, args) {
  const root = args?.plugin_root
  if (typeof root !== 'string' || !root.startsWith('/')) {
    throw new Error(`${stage}: args.plugin_root が無い・絶対パスでない（受信: ${JSON.stringify(root ?? null)}）— SKILL.md wrapper が \${CLAUDE_PLUGIN_ROOT} を Workflow の args.plugin_root に渡す`)
  }
  return root
}
// ==== END inline: _lib/stage-contract.mjs ====
// ==== BEGIN inline: _lib/goal-ledger.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function makeLedger() {
  return { items: [], round: 0 };
}

function topicKey(item) {
  const norm = String(item.text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return `${item.dimension ?? '?'}::${norm}`;
}

function canAppend(ledger, item) {
  if (ledger.round === 0) return true;
  if (item.severity === 'critical') return true;
  if (item.escalate === true) return true;
  const key = topicKey(item);
  return ledger.items.some((it) => topicKey(it) === key);
}

function appendItem(ledger, item) {
  if (!canAppend(ledger, item)) return { ledger, accepted: false };
  const key = topicKey(item);
  const idx = ledger.round > 0 ? ledger.items.findIndex((it) => topicKey(it) === key) : -1;
  const items = ledger.items.slice();
  if (idx >= 0) items[idx] = { ...items[idx], ...item, id: items[idx].id };
  else items.push({ checked: false, evidence: null, floor: false, check: null, ...item, check: item.check ? { ...item.check } : null });
  return { ledger: { ...ledger, items }, accepted: true };
}

function nextRound(ledger) {
  return { ...ledger, round: ledger.round + 1 };
}
// ==== END inline: _lib/goal-ledger.mjs ====
// ==== BEGIN inline: _lib/merge-tier.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const DANGER_CLASSES = [
  'auth', 'crypto', 'config', 'data-migration', 'public-api', 'exec-sink', 'dependency',
];

const SEC_TEXT = {
  'auth': '認証/認可ファイルの変更が安全か（権限昇格・認可バイパスなし）',
  'crypto': '暗号処理の変更が安全か（弱いアルゴリズム・鍵漏洩なし）',
  'config': 'config/secret の変更が安全か（秘密情報の平文混入なし）',
  'data-migration': 'data migration が安全か（不可逆・データ欠損なし）',
  'public-api': 'public API 変更が後方互換か（破壊的変更の明示）',
  'exec-sink': 'exec/deserialization sink が安全か（任意コード実行なし）',
  'dependency': '依存追加が安全か（既知脆弱性・supply chain リスクなし）',
};

function seedSecurityLedger() {
  return DANGER_CLASSES.map((cls) => ({
    id: `SEC-${cls.toUpperCase()}`,
    text: SEC_TEXT[cls],
    dimension: 'security',
    severity: 'major',
    source: 'seed',
    check: { kind: 'deterministic' },
    danger_class: cls,
  }));
}

function reconcileDanger(ledger, risk) {
  if (!risk || risk.ok !== true) {
    const errDetail = risk?.error ? `: ${risk.error}` : '';
    const evidence = `danger-grep unavailable (fail-closed)${errDetail}`;
    const items = ledger.items.map((it) => {
      if (it.source !== 'seed' || it.dimension !== 'security') return it;
      return { ...it, checked: false, fail_closed: true, evidence };
    });
    return { ...ledger, items };
  }

  const hits = new Set((risk.hits ?? []).map((h) => h.class));
  const items = ledger.items.map((it) => {
    if (it.source !== 'seed' || it.dimension !== 'security') return it;
    if (hits.has(it.danger_class)) {
      if (it.checked && it.floor) return it;
      return { ...it, severity: 'critical', floor: true, checked: false, fail_closed: false, evidence: null };
    }
    return { ...it, checked: true, fail_closed: false, evidence: 'danger-grep clean' };
  });
  return { ...ledger, items };
}
// ==== END inline: _lib/merge-tier.mjs ====
// ==== BEGIN inline: _lib/local-verify.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const LOCAL_VERIFY_START_WAIT_SEC = 300
const LOCAL_VERIFY_WAIT_SEC = 480
function localVerifyConfigArg(cfg) {
  return encodeURIComponent(JSON.stringify(cfg)).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function localVerifyWaitPolls(timeoutSeconds) {
  const t = Number.isInteger(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds : 0
  return Math.ceil(t / LOCAL_VERIFY_WAIT_SEC) + 1
}

function localVerifyVerdict(res) {
  if (!res || typeof res !== 'object') return 'error'
  switch (res.status) {
    case 'passed': return res.exit_code === 0 ? 'passed' : 'error'
    case 'failed':
    case 'timeout': return 'failed'
    case 'unavailable': return 'unavailable'
    case 'running': return 'running'
    default: return 'error'
  }
}
// ==== END inline: _lib/local-verify.mjs ====
// ==== BEGIN inline: _lib/bg-job-wait.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function bgJobJsonType(value) {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

function bgJobResponseFits(res, schema) {
  if (bgJobJsonType(res) !== 'object') return false
  if (!(schema.required ?? []).every((key) => key in res)) return false
  return Object.entries(schema.properties ?? {}).every(([key, prop]) => !(key in res)
    || ((prop.type == null || [prop.type].flat().includes(bgJobJsonType(res[key])))
      && (prop.enum == null || prop.enum.includes(res[key]))))
}

async function waitBgJob({ start, wait, maxPolls, schema }) {
  let res = start
  for (let k = 1; bgJobResponseFits(res, schema) && res.status === 'running' && k <= maxPolls; k++) res = await wait(k)
  if (!bgJobResponseFits(res, schema)) return { ok: false, status: 'error', error: 'proxy の応答が無い・形が不正' }
  return res.status === 'running' ? { ...res, wait_capped: true } : res
}
// ==== END inline: _lib/bg-job-wait.mjs ====
// ==== BEGIN inline: _lib/gate-policy.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function gateLane(item, policy) {
  if (item.severity === 'critical') return 'blocking';
  if (item.check && item.check.kind === 'deterministic') return 'blocking';
  if (item.source === 'seed') return 'blocking';
  if (item.severity === 'major') {
    return policy === 'llm-major-blocking' ? 'blocking' : 'advisory';
  }
  return 'advisory';
}

function policyBlockingItems(ledger, policy) {
  return ledger.items.filter((it) => gateLane(it, policy) === 'blocking');
}

function policyAdvisoryItems(ledger, policy) {
  return ledger.items.filter((it) => gateLane(it, policy) === 'advisory');
}
// ==== END inline: _lib/gate-policy.mjs ====
// ==== BEGIN inline: _lib/testsurf.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function testsurfHitsOf(risk) {
  if (!risk || risk.ok !== true) return [];
  return (risk.hits ?? []).filter((h) => h.class === 'test-weakening');
}

function secHitsOf(risk) {
  if (!risk || risk.ok !== true) return [];
  return (risk.hits ?? []).filter((h) => h.class !== 'test-weakening');
}

function testsurfPatternsOf(risk) {
  const hits = testsurfHitsOf(risk);
  const seen = new Set();
  const result = [];
  for (const h of hits) {
    const pattern = h.pattern ?? 'unknown';
    if (seen.has(pattern)) continue;
    seen.add(pattern);
    result.push(pattern);
  }
  return result;
}

function testsurfId(pattern) {
  return `TESTSURF-${pattern.toUpperCase()}`;
}

function patternFromId(id) {
  if (typeof id !== 'string' || !id.startsWith('TESTSURF-')) return null;
  return id.slice('TESTSURF-'.length).toLowerCase();
}

function isTestsurfSeedItem(it) {
  return typeof it.id === 'string' && it.id.startsWith('TESTSURF-')
    && it.source === 'seed' && it.dimension === 'test-integrity';
}

function reconcileTestsurf(ledger, risk) {
  if (!risk || risk.ok !== true) return ledger;

  const hits = testsurfHitsOf(risk);
  const hitsByPattern = new Map();
  for (const h of hits) {
    const pattern = h.pattern ?? 'unknown';
    if (!hitsByPattern.has(pattern)) hitsByPattern.set(pattern, []);
    if (h.file != null) hitsByPattern.get(pattern).push(h.file);
  }

  const items = ledger.items.map((it) => {
    if (!isTestsurfSeedItem(it)) return it;
    const pattern = patternFromId(it.id);
    const hasHit = pattern != null && hitsByPattern.has(pattern);
    if (hasHit) {
      if (it.checked && it.floor) return it;
      if (it.checked && !it.floor) {
        return { ...it, checked: false, floor: true, evidence: null };
      }
      return it;
    }
    return { ...it, checked: true, evidence: 'testsurf clean (pattern no longer detected)' };
  });

  const existingIds = new Set(items.map((it) => it.id));
  for (const [pattern, files] of hitsByPattern) {
    const id = testsurfId(pattern);
    if (existingIds.has(id)) continue;
    const fileList = [...new Set(files)].join(', ');
    items.push({
      id,
      text: `test-surface 縮小検出(${pattern}): ${fileList}`,
      dimension: 'test-integrity',
      severity: 'critical',
      source: 'seed',
      floor: true,
      checked: false,
      check: { kind: 'deterministic' },
      evidence: null,
    });
  }

  return { ...ledger, items };
}
// ==== END inline: _lib/testsurf.mjs ====
// ==== BEGIN inline: _lib/triviality.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const SHAPE_DELETION_DOWNSHIFT_RATIO = 0.3;
const SHAPE_COMPLEX_MIN_ADDED_LINES = 100;
const SHAPE_TIERS = ['micro', 'standard', 'complex'];

function isShapeDocPath(path) {
  return /(^|\/)docs\//.test(path) || /\.md$/i.test(path);
}

function isShapeTestPath(path) {
  return /\.(test|spec)\.[^/]+$/.test(path) || /(^|\/)__tests__\//.test(path) || /\.bats$/.test(path)
    || /_(test|spec)\.rb$/.test(path) || /Test\.php$/.test(path);
}

function shapeStem(path) {
  const base = path.split('/').pop();
  if (/\.(test|spec)\.[^.]+$/.test(base)) return base.replace(/\.(test|spec)\.[^.]+$/, '');
  if (/_(test|spec)\.rb$/.test(base)) return base.replace(/_(test|spec)\.rb$/, '');
  if (/Test\.php$/.test(base)) return base.replace(/Test\.php$/, '');
  return base.replace(/\.[^.]+$/, '');
}

function isValidLineStats(lineStats, count) {
  return Array.isArray(lineStats)
    && lineStats.length === count
    && lineStats.every((s) => s != null && typeof s === 'object' && typeof s.path === 'string'
      && Number.isInteger(s.added) && s.added >= 0 && Number.isInteger(s.deleted) && s.deleted >= 0);
}

function classifyShape(req, realizedCount, lineStats = null) {
  const count = realizedCount;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    return { shape: 'complex', reason: `realized file count missing or invalid → safe floor=complex`, uncorrected_shape: 'complex' };
  }

  const ac = req.acceptance_criteria;
  if (!Array.isArray(ac)) {
    return { shape: 'complex', reason: `acceptance_criteria missing or not array → safe floor=complex`, uncorrected_shape: 'complex' };
  }

  const validTypes = ['feat', 'fix', 'docs', 'refactor', 'chore', 'test', 'perf', 'ci'];
  if (!validTypes.includes(req.issue_type)) {
    return { shape: 'complex', reason: `issue_type '${req.issue_type}' not in allowed set → floor=complex`, uncorrected_shape: 'complex' };
  }

  const keywordAlone = req.breaking_keyword_scan === true && req.breaking_change !== true;

  if (req.breaking_change === true) {
    const reason = `breaking change detected (analyze structured breaking_change=true`
      + (req.breaking_keyword_scan === true ? ' + issue title/body keyword scan hit' : '')
      + `) → floor=complex`;
    return { shape: 'complex', reason, uncorrected_shape: 'complex' };
  }

  let uncorrected;
  if (count <= 2 && ac.length <= 4) {
    uncorrected = 'micro';
  } else if (count <= 5 && ac.length <= 6) {
    uncorrected = 'standard';
  } else {
    uncorrected = 'complex';
  }

  const keywordNote = keywordAlone
    ? `（breaking keyword hit は構造化判定 breaking_change=false のため floor 不採用 — 可視化のみ。issue #364）`
    : '';
  const head = `realized ${count} file(s)`;
  const tail = `${ac.length} AC, type=${req.issue_type}`;

  if (!isValidLineStats(lineStats, count)) {
    return { shape: uncorrected, reason: `${head}, ${tail} → shape=${uncorrected}${keywordNote}`, uncorrected_shape: uncorrected };
  }
  if (lineStats.length > 0 && lineStats.every((s) => isShapeTestPath(s.path))) {
    return {
      shape: uncorrected,
      reason: `${head}, ${tail} → shape=${uncorrected}（test-only のため補正なし）${keywordNote}`,
      uncorrected_shape: uncorrected,
    };
  }

  const prodStems = new Set(lineStats
    .filter((s) => !isShapeDocPath(s.path) && !isShapeTestPath(s.path))
    .map((s) => shapeStem(s.path)));
  const docs = lineStats.filter((s) => isShapeDocPath(s.path));
  const pairedTests = lineStats.filter((s) => !isShapeDocPath(s.path) && isShapeTestPath(s.path) && prodStems.has(shapeStem(s.path)));
  const weighted = lineStats.filter((s) => !docs.includes(s) && !pairedTests.includes(s));
  const added = weighted.reduce((n, s) => n + s.added, 0);
  const deleted = weighted.reduce((n, s) => n + s.deleted, 0);

  let tier;
  if (weighted.length <= 2 && ac.length <= 4) {
    tier = 'micro';
  } else if ((weighted.length <= 5 || added <= SHAPE_COMPLEX_MIN_ADDED_LINES) && ac.length <= 6) {
    tier = 'standard';
  } else {
    tier = 'complex';
  }
  const tierRank = SHAPE_TIERS.indexOf(tier);
  const downshift = tierRank > 0 && deleted > 0 && added < deleted * SHAPE_DELETION_DOWNSHIFT_RATIO;
  const shape = SHAPE_TIERS[Math.min(downshift ? tierRank - 1 : tierRank, SHAPE_TIERS.indexOf(uncorrected))];

  const reason = `${head} → weighted ${weighted.length}（docs ${docs.length} / 対応本番ありの test ${pairedTests.length} を除外）, `
    + `+${added}/-${deleted} lines, ${tail} → file 数判定 ${uncorrected}, 重み・行数判定 ${tier}`
    + (downshift
      ?`, 削除主体（追加 < 削除×${SHAPE_DELETION_DOWNSHIFT_RATIO}）で 1 段下げ`
      : ', 1 段下げなし')
    + ` → shape=${shape}${keywordNote}`;
  return { shape, reason, uncorrected_shape: uncorrected };
}
// ==== END inline: _lib/triviality.mjs ====
// ==== BEGIN inline: _lib/declared-paths.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function normalizePath(s) {
  const base = s.split(':')[0].trim();
  return base.startsWith('./') ? base.slice(2) : base;
}

function diffDeclaredPaths(planTasks, changedFiles) {
  const declaredSet = new Set();
  for (const task of planTasks) {
    for (const fc of (task.file_changes ?? [])) {
      declaredSet.add(normalizePath(fc));
    }
  }

  const undeclared = [];
  for (const f of changedFiles) {
    const normalized = normalizePath(f);
    if (!declaredSet.has(normalized)) {
      undeclared.push(f);
    }
  }
  return undeclared;
}

function isEphemeralPath(p) {
  const trimmed = p.trim();
  const base = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed;
  if (base === '.devflow-tmp' || base.startsWith('.devflow-tmp/')) {
    return true;
  }
  const slashIdx = base.lastIndexOf('/');
  const basename = slashIdx === -1 ? base : base.slice(slashIdx + 1);
  if (basename.includes('.staged.')) {
    return true;
  }
  if (/^fm_.*\.txt$/.test(basename)) {
    return true;
  }
  return false;
}

function filterEphemeralPaths(files) {
  return (files ?? []).filter((f) => !isEphemeralPath(f));
}
// ==== END inline: _lib/declared-paths.mjs ====
// ==== BEGIN inline: _lib/base-failure-triage.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const BASE_FAILING_LABEL = 'base でも失敗する既存の失敗';
const BASE_FAILING_ENV_KEY = 'base-failing';
// ==== END inline: _lib/base-failure-triage.mjs ====
// ==== BEGIN inline: _lib/concern-classify.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const CONCERN_ENV_PATTERNS = [
  { key: 'turbopack-sandbox', re: /TurbopackInternalError|next build.*(os error 1|Operation not permitted)/is },
  { key: 'bats-sandbox', re: /bats.{0,120}(command not found|not (found|installed|available)|未インストール|インストールされていな|インストールされておらず|インストールできな|入っていない|見つから)|(command not found|not (found|installed|available)|未インストール|見つから).{0,120}bats/is },
  { key: 'npm-cache-eperm', re: /EPERM|root-owned|cache folder contains root-owned/i },
  { key: 'edit-write-isolation', re: /parent bg session hasn'?t isolated|isolation ガード|heredoc.*(代替|回避)/is },
  { key: 'sandbox-denied', re: /(sandbox|サンドボックス).*(権限|拒否|denied)|npx .*拒否/is },
];

function classifyConcern(text) {
  const str = String(text);
  for (const { key, re } of CONCERN_ENV_PATTERNS) {
    if (re.test(str)) return { kind: 'environment', key };
  }
  return { kind: 'concern' };
}

function classifyConcerns(list) {
  const env = [];
  const envIndex = new Map();
  const concerns = [];
  for (const c of list) {
    const str = String(c);
    const result = classifyConcern(str);
    if (result.kind === 'environment') {
      if (envIndex.has(result.key)) {
        env[envIndex.get(result.key)].count += 1;
      } else {
        envIndex.set(result.key, env.length);
        env.push({ key: result.key, count: 1, representative: str });
      }
    } else {
      concerns.push(str);
    }
  }
  return { env, concerns };
}
// ==== END inline: _lib/concern-classify.mjs ====
// ==== BEGIN inline: _lib/analyze-contract.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const COMPAT_CONCERN_ID = 'CONCERN-COMPAT'
const COMPAT_CONCERN_TEXT = '互換性の確認（issue に breaking 系の語があり、本文の明記行で決まらなかった）: '
  + 'この PR の差分は、既存の API / schema / データ形式 / 設定形式を、既存の呼び出し側・既存データ・既存設定がそのままでは動かなくなる形に変えるか。'
  + 'また、保存済みの既存データを新しい形式へ書き換える変換を要するか。どちらも無いと差分で確かめられたときだけ resolved（evidence に根拠の file:line）。'
  + 'どちらかがある・判定できないときは unresolved（merge 前に人が確かめる HOLD になる）。'
// ==== END inline: _lib/analyze-contract.mjs ====
// ==== BEGIN inline: _lib/diff-triage.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function isWellFormedRiskField(unified) {
  const risk = unified?.risk;
  return risk != null && typeof risk === 'object' && typeof risk.ok === 'boolean' && Array.isArray(risk.hits);
}

function parseRiskField(unified) {
  if (isWellFormedRiskField(unified)) {
    return unified.risk;
  }
  return { ok: false, hits: [], error: 'diff-triage unified proxy unavailable (fail-closed)' };
}

function parseFilesField(unified) {
  const files = unified?.files;
  if (Array.isArray(files) && files.every((f) => typeof f === 'string')) {
    return files;
  }
  return null;
}

function parseHashField(unified) {
  const hash = unified?.diffhash?.hash;
  return typeof hash === 'string' ? hash : null;
}

function parseLinesField(unified) {
  const lines = unified?.lines;
  if (
    Array.isArray(lines)
    && lines.every((l) => l != null && typeof l === 'object' && typeof l.path === 'string'
      && Number.isInteger(l.added) && l.added >= 0 && Number.isInteger(l.deleted) && l.deleted >= 0)
  ) {
    return lines;
  }
  return null;
}

function parseDiffTriageFields(unified) {
  return {
    risk: parseRiskField(unified),
    files: parseFilesField(unified),
    hash: parseHashField(unified),
    lines: parseLinesField(unified),
  };
}

function visualSnapshotPngRegex(dir) {
  const glob = `${String(dir).replace(/\/+$/, '')}/**/*.png`;
  const literal = (ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      let j = i;
      while (glob[j] === '*') j++;
      const wholeSegment = j - i === 2 && (i === 0 || glob[i - 1] === '/');
      if (wholeSegment && glob[j] === '/') { re += '(?:[^/]+/)*'; i = j + 1; continue; }
      if (wholeSegment && j === glob.length) { re += '.*'; i = j; continue; }
      re += '[^/]*';
      i = j;
      continue;
    }
    if (c === '?') { re += '[^/]'; i++; continue; }
    if (c === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close > 0) {
        const body = glob.slice(i + 1, close);
        re += `[${(body[0] === '!' ? `^${body.slice(1)}` : body).replace(/\\/g, '\\\\')}]`;
        i = close + 1;
        continue;
      }
    }
    if (c === '\\' && i + 1 < glob.length) { re += literal(glob[i + 1]); i += 2; continue; }
    re += literal(c);
    i++;
  }
  return new RegExp(`^${re}$`);
}

function withoutVisualSnapshotPngs(files, paths) {
  if (!Array.isArray(files) || !Array.isArray(paths) || paths.length === 0) return files;
  const res = paths.filter((p) => typeof p === 'string' && p.trim() !== '').map(visualSnapshotPngRegex);
  return files.filter((f) => !res.some((re) => re.test(f)));
}

function lineStatsFor(files, lines) {
  if (!Array.isArray(files) || !Array.isArray(lines)) return null;
  const byPath = new Map(lines.map((l) => [l.path, l]));
  const stats = [];
  for (const path of files) {
    const l = byPath.get(path);
    if (!l) return null;
    stats.push({ path, added: l.added, deleted: l.deleted });
  }
  return stats;
}
// ==== END inline: _lib/diff-triage.mjs ====
// ==== BEGIN inline: _lib/visual-snapshots.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const VISUAL_SNAPSHOTS_STATE_DIR = '.devflow-tmp/visual-snapshots'
const VISUAL_SNAPSHOTS_OUTSIDE_SHOWN = 5
const VISUAL_SNAPSHOTS_UNRESTORED_NOTE = '（worktree を撮影前の状態に戻し切れていない。Files changed で意図しない変更が無いか確かめる）'

const VISUAL_SNAPSHOTS_GUARD = {
  type: ['object', 'null'],
  properties: {
    tree_before: { type: 'string' }, tree: { type: ['string', 'null'] }, discarded: { type: 'boolean' }, restored: { type: ['boolean', 'null'] },
    outside: { type: 'array', items: { type: 'string' } }, outside_count: { type: 'number' },
  },
}
const VISUAL_SNAPSHOTS_RESULT = {
  type: 'object', required: ['ok', 'status'],
  properties: {
    ok: { type: 'boolean' }, status: { type: 'string', enum: ['running', 'passed', 'failed', 'timeout', 'stopped', 'unavailable', 'error'] },
    exit_code: { type: ['number', 'null'] }, log_path: { type: 'string' }, log_tail: { type: 'string' }, reason: { type: 'string' }, error: { type: 'string' },
    db_deleted: { type: ['boolean', 'null'] }, snapshot: VISUAL_SNAPSHOTS_GUARD,
  },
}
const VISUAL_SNAPSHOTS_STOP = {
  type: 'object', required: ['ok'],
  properties: {
    ok: { type: 'boolean' }, stopped: { type: 'boolean' }, was_running: { type: 'boolean' }, db_deleted: { type: ['boolean', 'null'] },
    error: { type: 'string' }, snapshot: VISUAL_SNAPSHOTS_GUARD,
  },
}

function visualSnapshotsOneLine(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim()
}

function visualSnapshotsOutcome(res, verdict, timeoutSeconds) {
  const snap = res != null && typeof res === 'object' && res.snapshot != null && typeof res.snapshot === 'object' ? res.snapshot : null
  const tree = typeof snap?.tree === 'string' && snap.tree ? snap.tree : null
  if (verdict === 'passed') return { captured: true, tree, restored: null, note: null }
  const outside = (Array.isArray(snap?.outside) ? snap.outside : []).filter((p) => typeof p === 'string' && p).map(visualSnapshotsOneLine)
  const detail = (v) => (visualSnapshotsOneLine(v) ? `（${visualSnapshotsOneLine(v).slice(0, 200)}）` : '')
  let note
  if (outside.length) {
    const total = Number.isInteger(snap.outside_count) && snap.outside_count > outside.length ? snap.outside_count : outside.length
    const shown = outside.slice(0, VISUAL_SNAPSHOTS_OUTSIDE_SHOWN)
    note = `撮影のコマンドが paths の下の PNG 以外を変えたため、この撮影の結果をすべて捨てた: ${shown.join(', ')}${total > shown.length ? ` ほか ${total - shown.length} 件` : ''}`
  } else if (res?.status === 'timeout') {
    note = `撮影のコマンドが上限時間（${timeoutSeconds} 秒）を超えて止められたため、この撮影の PNG は入れていない`
  } else if (res?.status === 'failed') {
    note = `撮影のコマンドが exit ${res.exit_code ?? '?'} で失敗したため、この撮影の PNG は入れていない${detail(res.reason)}`
  } else if (verdict === 'unavailable') {
    note = `使い捨ての DB を確保できなかったため撮影できなかった${detail(res?.reason)}`
  } else if (verdict === 'running') {
    note = `撮影が上限時間（${timeoutSeconds} 秒）を過ぎても終わらなかったため、この撮影の PNG は入れていない`
  } else {
    note = `撮影の結果を取得できなかったため、この撮影の PNG は入れていない${detail(res?.error ?? res?.reason ?? 'proxy の応答が無い・形が不正')}`
  }
  return { captured: false, tree, restored: typeof snap?.restored === 'boolean' ? snap.restored : null, note }
}

function visualSnapshotsShellArg(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

function visualSnapshotsMergeBasePrompt({ wt, base, head }) {
  return `次のコマンドを **先頭トークンが git の bare 単文** で 1 回だけ実行し、stdout の各行を配列 lines に一字一句そのまま入れて {"ok": true, "lines": [...]} で返せ`
    + `（exit 非0・コマンド実行不能なら ok:false/error で返せ。失敗時に ok:true を生成してはならない。`
    + `cd 前置・\`bash\` 前置・環境変数代入前置・&& 連結・パイプ・リダイレクトは禁止。-C で worktree を渡しているため cd は不要）:\n`
    + `git -C ${wt} merge-base ${visualSnapshotsShellArg(`origin/${base}`)} ${visualSnapshotsShellArg(head)}`
}
function visualSnapshotsMergeBaseOf(res) {
  const line = res != null && res.ok === true && Array.isArray(res.lines) && typeof res.lines[0] === 'string' ? res.lines[0].trim() : ''
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(line) ? line : null
}

function visualSnapshotsListPrompt({ wt, mergeBase, tree, paths }) {
  const specs = paths.map((p) => visualSnapshotsShellArg(`:(top,glob)${String(p).replace(/\/+$/, '')}/**/*.png`)).join(' ')
  return `次のコマンドを **先頭トークンが git の bare 単文** で 1 回だけ実行し、stdout の各行を配列 lines に一字一句そのまま（要約・整形・並べ替え・件数制限をせず）入れて {"ok": true, "lines": [...]} で返せ`
    + `（stdout が空なら {"ok": true, "lines": []}。exit 非0・コマンド実行不能なら ok:false/error で返せ。失敗時に ok:true を生成してはならない。`
    + `cd 前置・\`bash\` 前置・環境変数代入前置・&& 連結・パイプ・リダイレクトは禁止。-C で worktree を渡しているため cd は不要）:\n`
    + `git -C ${wt} -c core.quotePath=false diff --name-only --no-renames ${mergeBase} ${tree} -- ${specs}`
}

const VISUAL_SNAPSHOTS_STALE_NOTE = '最終の画面は撮り直せていない（PNG は前の tree のもの）'

function visualSnapshotsReport(list, note, stale = false) {
  const listed = list != null && list.ok === true && Array.isArray(list.lines)
  const changed = listed ? [...new Set(list.lines.filter((l) => typeof l === 'string').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== ''))] : []
  const notes = [
    ...(typeof note === 'string' && note ? [note] : []),
    ...(stale === true ? [VISUAL_SNAPSHOTS_STALE_NOTE] : []),
    ...(listed ? [] : ['変わった基準画像の一覧を取得できなかった（Files changed で確かめる）']),
  ]
  return { changed, notes }
}


const VISUAL_SNAPSHOTS_LINES = {
  type: 'object', required: ['ok'],
  properties: { ok: { type: 'boolean' }, lines: { type: 'array', items: { type: 'string' } }, error: { type: 'string' } },
}

function visualSnapshotsRunState(lastTree = null) {
  return { lastTree, attempts: 0, note: null }
}

async function captureVisualSnapshots({ pluginRoot, decl, wt, run, readTree, at, carryOn, spawn, log }) {
  try {
    return await captureVisualSnapshotsOnce({ pluginRoot, decl, wt, run, readTree, at, carryOn, spawn, log })
  } catch (e) {
    run.note = `撮影の途中で例外が起きたため、撮影の結果を確かめられていない（${String(e && e.message ? e.message : e).slice(0, 200)}）`
    run.lastTree = null
    log(`⚠️ visual-snapshots: ${at} の前の撮影が例外 — ${carryOn}（fail-open）: ${e && e.message ? e.message : e}`)
    return { attempted: true, captured: false, before: null, after: null }
  }
}
async function captureVisualSnapshotsOnce({ pluginRoot, decl, wt, run, readTree, at, carryOn, spawn, log }) {
  const before = await readTree('before')
  if (before == null) {
    run.note = '撮影前の worktree の tree を取得できなかったため撮影していない'
    log(`⚠️ visual-snapshots: ${at} の前の tree を取得できない — 撮影しない（fail-open）`)
    return { attempted: false, captured: false, before: null, after: null }
  }
  if (before === run.lastTree) {
    log(`visual-snapshots: ${at} — tree が最後に撮影した tree と同じ（撮り直さない）`)
    return { attempted: false, captured: false, before, after: before }
  }
  const n = ++run.attempts
  const stateDir = `${wt}/${VISUAL_SNAPSHOTS_STATE_DIR}`
  const proxy = (cmd) => `次を Bash で **timeout 600000** を指定して 1 回だけ実行し、**stdout の JSON object をそのまま** 返せ`
    + `（判定や脚色をしない。失敗時に ok:true を生成してはならない。& や nohup を足さない — 常駐化はコマンド自身が行う）:\n${cmd}`
  const runner = (schema, label) => ({ agentType: 'dev-runner-haiku', schema, label })
  let res = null
  try {
    const start = await spawn(
      proxy(`${pluginRoot}/libexec/local-verify start --worktree '${wt}' --state-dir '${stateDir}' --wait-sec ${LOCAL_VERIFY_START_WAIT_SEC} --config-pct ${localVerifyConfigArg(decl)}`),
      runner(VISUAL_SNAPSHOTS_RESULT, `visual-snapshots-start#${n}`),
    )
    res = await waitBgJob({
      start,
      wait: (k) => spawn(
        proxy(`${pluginRoot}/libexec/local-verify wait --state-dir '${stateDir}' --wait-sec ${LOCAL_VERIFY_WAIT_SEC}`),
        runner(VISUAL_SNAPSHOTS_RESULT, `visual-snapshots-wait#${n}.${k}`),
      ),
      maxPolls: localVerifyWaitPolls(decl.timeout_seconds),
      schema: VISUAL_SNAPSHOTS_RESULT,
    })
  } finally {
    const stop = await spawn(proxy(`${pluginRoot}/libexec/local-verify stop --state-dir '${stateDir}'`), runner(VISUAL_SNAPSHOTS_STOP, `visual-snapshots-stop#${n}`))
    if (!stop || stop.ok !== true) log(`⚠️ visual-snapshots-stop#${n}: 停止を確認できない（${stop?.error ?? 'proxy の応答が無い'}）— 後片付けは local-verify の supervisor の trap に委ねる`)
  }
  const outcome = visualSnapshotsOutcome(res, localVerifyVerdict(res), decl.timeout_seconds)
  const after = outcome.tree ?? await readTree('after')
  const unrestored = !outcome.captured && (outcome.restored === false || (outcome.restored == null && after != null && after !== before))
  run.note = outcome.captured ? null : `${outcome.note}${unrestored ? VISUAL_SNAPSHOTS_UNRESTORED_NOTE : ''}`
  run.lastTree = after
  log(outcome.captured
    ? `visual-snapshots#${n}: 撮影した（${at} の前。tree ${before.slice(0, 8)} → ${after ? after.slice(0, 8) : '不明'}${after === before ? '。変わった基準画像なし' : ''}）`
    : `⚠️ visual-snapshots#${n}: ${run.note} — ${carryOn}（fail-open）`)
  return { attempted: true, captured: outcome.captured, before, after }
}

async function reportVisualSnapshots({ decl, wt, base, tree, head = 'HEAD', note, stale = false, spawn, log }) {
  let list = null
  try {
    const ro = (label) => ({ agentType: 'dev-runner-haiku-ro', schema: VISUAL_SNAPSHOTS_LINES, label, retryOnContractViolation: true })
    const mergeBase = !base || tree == null ? null : visualSnapshotsMergeBaseOf(await spawn(visualSnapshotsMergeBasePrompt({ wt, base, head }), ro('visual-snapshots-merge-base')))
    list = mergeBase == null ? null : await spawn(visualSnapshotsListPrompt({ wt, mergeBase, tree, paths: decl.paths }), ro('visual-snapshots-list'))
  } catch (e) { log(`⚠️ visual-snapshots-list が例外 — 一覧なしで続ける（fail-open）: ${e && e.message ? e.message : e}`) }
  return visualSnapshotsReport(list, note, stale)
}
// ==== END inline: _lib/visual-snapshots.mjs ====
// ==== BEGIN inline: _lib/pr-artifacts.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
function str(v) {
  return v == null ? '' : String(v);
}
// ==== END inline: _lib/pr-artifacts.mjs ====
// ==== BEGIN inline: _lib/security-scope.mjs (生成区間 — 直接編集禁止。_lib を編集して tools/sync-inlines.mjs --write) ====
const SECURITY_SCOPE_SCHEMA = {
  type: 'object', required: ['ok', 'target'],
  properties: {
    ok: { type: 'boolean' },
    target: { type: 'boolean' },
    reasons: { type: 'array', items: { type: 'string' } },
    file_count: { type: ['number', 'null'] },
    head_sha: { type: ['string', 'null'] },
    reviewer_context_changed: { type: 'boolean' },
    review_dir: { type: ['string', 'null'] },
    diff_path: { type: ['string', 'null'] },
    error: { type: 'string' },
  },
};

const SECURITY_SCOPE_RELAY_FAILED = { ok: false, target: true, reasons: [], reviewer_context_changed: true, error: 'relay_failed' };

function securityScopePrompt({ pluginRoot, worktree, base, head = null, saveDiff = false }) {
  const tail = head == null ? '--working-tree' : `${head}${saveDiff ? ' --save-diff' : ''}`;
  return '次のコマンドを 1 回だけ実行し、**stdout の JSON object をそのまま** 返せ（判定・要約・脚色をしない。'
    + `exit 非0・stdout 空・JSON 不正なら ${JSON.stringify(SECURITY_SCOPE_RELAY_FAILED)} で返せ。`
    + '失敗時に target:false を生成してはならない）。一字一句そのままの単文で実行し、cd 前置・`bash` 前置・'
    + '環境変数代入前置・&& 連結・パイプ・リダイレクトは付けない:\n'
    + `${pluginRoot}/libexec/security-review-scope ${worktree} ${base} ${tail}`;
}

function isSecurityScopeExempt(res) {
  return res != null && typeof res === 'object' && res.ok === true && res.target === false;
}

function isReviewerContextChanged(res) {
  return !(res != null && typeof res === 'object' && res.ok === true && res.reviewer_context_changed === false);
}
// ==== END inline: _lib/security-scope.mjs ====

// 親（dev-flow.js）の判定結果は引数でだけ受け取る。形が違えば throw し、親が PR を作らず HOLD で終える。
const ARGS = validateStageArgs('dev-flow-evaluate', args, EVALUATE_ARGS_SPEC)
const PLUGIN_ROOT = requirePluginRoot('dev-flow-evaluate', ARGS)
const BASE = ARGS.base
const WT = ARGS.worktree
const GATE_POLICY = ARGS.gate_policy
let state = ARGS.state
const req = state.req
// repo の "dev-flow".visual_snapshots（Setup で検証した宣言。無ければ null）。宣言のある run だけ、PR を作る前に基準画像を撮る。
const VISUAL_SNAPSHOTS = ARGS.visual_snapshots

// trackedAgent / failOpenAgent は dev-flow.js と同型（abort の記録先は親が持つので ABORT_CTX は持たない）。
// この workflow の call site は `opts.model` を渡さず agent frontmatter の既定 model で spawn する。
async function trackedAgent(prompt, opts) {
  try {
    return await agent(prompt, nsAgentOpts(opts));
  } catch (e) {
    if (!opts?.retryOnContractViolation) throw e;
    if (!isStructuredOutputFailure(e)) throw e;
    log(`⚠️ ${opts?.label ?? 'agent'} が StructuredOutput 契約違反で失敗 — 同一 prompt で 1 回だけリトライ（issue #527）`);
    return agent(prompt, nsAgentOpts(opts));
  }
}

async function failOpenAgent(prompt, opts) {
  try {
    return await trackedAgent(prompt, opts)
  } catch (e) {
    log(`⚠️ ${opts?.label ?? 'exec-proxy'} が例外を投げた（StructuredOutput 未返却等）— fail-open で null 扱い: ${e?.message ?? e}`)
    return null
  }
}

const DIFFHASH = {
  type: 'object', required: ['hash', 'empty'],
  properties: { hash: { type: 'string' }, empty: { type: 'boolean' }, epoch: { type: 'number' } },
}
// DIFF_TRIAGE: diff-triage.sh の応答。required は script が出す最上位キーの全部: script は degrade でも 4 キーを必ず出す
// （取れない値は null）ので、欠落は haiku の転記落ち。契約違反として retryOnContractViolation で再試行させる（required に
// しないと落ちたキーが検証を通り、出し直しの機会なく per-field の失敗ポリシーに流れる）。
// 値の検証とフィールド別の失敗ポリシー（risk は fail-closed、他は fail-safe / fail-open）は parseDiffTriageFields が持つ。
const DIFF_TRIAGE = {
  type: 'object',
  required: ['risk', 'files', 'diffhash', 'lines'],
  properties: {
    risk: {
      type: 'object',
      required: ['ok', 'hits'],
      properties: { ok: { type: 'boolean' }, hits: { type: 'array' } },
    },
    files: { type: ['array', 'null'] },
    diffhash: { type: ['object', 'null'] },
    lines: { type: ['array', 'null'] },
  },
}

// diffTriageTopLevelKeys: proxy が契約外形状を返して risk fail-closed に倒れたときの診断用（log 専用）。proxy 自身の
// ok:false では診断価値が無いので、呼び出し側は isWellFormedRiskField で risk.error と出し分ける。
function diffTriageTopLevelKeys(unified) {
  if (unified == null) return 'null'
  if (Array.isArray(unified)) return 'array'
  if (typeof unified !== 'object') return typeof unified
  const keys = Object.keys(unified)
  return keys.length ? keys.join(',') : '(none)'
}

// Phase Diff triage: realized diff に diff-risk-classify を当て、7 danger クラスを常時 seed した Goal Ledger に反映する。
// hit クラスは critical 据え置きで、判定役（pr-iterate の full review）が evidence で解消する。hit があれば micro でも lite route に入れない。
function diffTriagePrompt() {
  return `次を実行し **stdout の JSON object をそのまま** 返せ`
    + `（判定や脚色をしない。exit 非0・stdout 空・JSON 不正なら `
    + `{"risk":{"ok":false,"hits":[],"error":"..."},"files":null,"diffhash":null,"lines":null} で返せ。`
    + `失敗時に risk.ok:true を生成してはならない）:\n`
    + `${PLUGIN_ROOT}/libexec/diff-triage ${WT} origin/${BASE}`
}

async function execDiffTriagePhase(state) {
  let ledger = makeLedger()
  for (const seed of seedSecurityLedger()) {
    ledger = appendItem(ledger, seed).ledger
  }
  // label 'danger-grep' は telemetry label 連続性のため据え置く。throw は吸収して unified=null とし、per-field の
  // フォールバック（risk fail-closed）へ倒す — run を abort させず HOLD にする。read-only なので契約違反は 1 回リトライする。
  let unified = null
  try {
    unified = await trackedAgent(
      diffTriagePrompt(),
      { agentType: 'dev-runner-haiku-ro', schema: DIFF_TRIAGE, label: 'danger-grep', phase: 'Diff triage', retryOnContractViolation: true },
    )
  } catch (e) { log(`⚠️ diff-triage 呼び出しが例外 — unified=null として per-field フォールバック（risk fail-closed）で続行: ${e && e.message ? e.message : e}`) }
  const { risk, files, hash, lines } = parseDiffTriageFields(unified)
  // fail-closed の 2 原因を出し分ける。形状不一致は top-level キー一覧が、
  // proxy 自身の失敗報告（形状は契約通り）は risk.error が診断値になる。
  if (risk.ok !== true) {
    log(isWellFormedRiskField(unified)
      ? `⚠️ diff-triage proxy が失敗を報告した（error: ${risk.error ?? 'unknown'}）— risk fail-closed へ倒す`
      : `⚠️ diff-triage proxy が契約外形状を返した（top-level keys: ${diffTriageTopLevelKeys(unified)}）— risk fail-closed へ倒す`)
  }
  const dangerHits = risk.ok === true ? [...new Set(secHitsOf(risk).map((h) => h.class))] : []
  // 敵対的 security review の対象判定: merge-base と作業ツリーの diff が許可リスト（_lib/security-review-scope.mjs）だけなら
  // 対象外。null・取得失敗・形の崩れは対象（fail-closed）。pr-iterate は PR head で判定し直し、一度対象なら対象のまま。
  const secScope = await failOpenAgent(
    securityScopePrompt({ pluginRoot: PLUGIN_ROOT, worktree: WT, base: `origin/${BASE}` }),
    { agentType: 'dev-runner-haiku-ro', schema: SECURITY_SCOPE_SCHEMA, label: 'security-scope', phase: 'Diff triage', retryOnContractViolation: true },
  )
  const securityReview = {
    target: !isSecurityScopeExempt(secScope),
    reasons: Array.isArray(secScope?.reasons) ? secScope.reasons.filter((s) => typeof s === 'string').slice(0, 20) : [],
    // diff が reviewer の指示ファイルを変えるか（欠落・取得失敗は変えた扱い）。pr-iterate はこの値を run の終わりまで固定する
    reviewer_context_changed: isReviewerContextChanged(secScope),
  }
  log(`security-scope: ${securityReview.target ? `対象（${secScope == null ? '取得失敗 — fail-closed' : securityReview.reasons.slice(0, 3).join(' / ') || (secScope.error ?? '理由なし')}）` : '対象外（変更が許可リストだけ）'}`)
  ledger = reconcileDanger(ledger, risk)
  ledger = reconcileTestsurf(ledger, risk)
  const testsurfPatterns = testsurfPatternsOf(risk)
  log(`danger-grep: ${risk.ok !== true ? 'UNAVAILABLE (fail-closed) ' + (risk.error ?? 'unknown') : dangerHits.length ? 'HIT ' + dangerHits.join(',') : 'clean'} — `
    + `SEC blocking 未 checked ${policyBlockingItems(ledger, GATE_POLICY).filter((it) => !it.checked).length} 件`)
  log(`testsurf: ${testsurfPatterns.length ? 'HIT ' + testsurfPatterns.join(',') : 'clean'}`)
  // files が null（欠落 / 型不正）は NaN で classifyShape の complex 安全弁へ流す。files:[] は正常な 0 件（fail-safe）。
  // implementer はコミットしないので diff-triage.sh は HEAD と検証用の commit（verify-snapshot）の差分を返す。
  const realized = files == null ? null : { files }
  // ephemeral（.devflow-tmp/ 等）を除いて数える
  const realizedKept = realized?.files ? filterEphemeralPaths(realized.files) : null
  if (realized?.files && realizedKept && realizedKept.length !== realized.files.length) log(`realized-diff: ephemeral ${realized.files.length - realizedKept.length} 件を file count から除外`)
  // 宣言 visual_snapshots の paths の下の PNG（撮影コマンドが書き換える基準画像）も数えない。宣言は PR の外から読んだもの
  const realizedNonEphemeral = withoutVisualSnapshotPngs(realizedKept, VISUAL_SNAPSHOTS?.paths)
  if (realizedKept && realizedNonEphemeral.length !== realizedKept.length) log(`realized-diff: visual_snapshots の paths の下の PNG ${realizedKept.length - realizedNonEphemeral.length} 件を file count から除外`)
  // 宣言外 non-ephemeral 変更は shape の size 信号にせず、フル経路の強制 + concern 監査で扱う
  const planAllTasks = state.plan.serial ?? []
  const undeclared = realizedNonEphemeral ? diffDeclaredPaths(planAllTasks, realizedNonEphemeral) : []
  // declaredFiles = realized 変更のうち宣言済みのもの（undeclared を filter で除外。二重減算を避ける）。
  const declaredFiles = realizedNonEphemeral ? realizedNonEphemeral.filter((f) => !undeclared.includes(f)) : null
  const realizedCount = declaredFiles ? declaredFiles.length : NaN
  if (undeclared.length > 0) log(`realized-diff: 宣言外 ${undeclared.length} 件は realized count から除外（declared ${declaredFiles ? declaredFiles.length : NaN} 件で判定）`)
  // 行数補正の入力。1 件でも欠けると null で、classifyShape は file 数判定のまま。
  const lineStats = lineStatsFor(declaredFiles, lines)
  if (declaredFiles && lineStats == null) log('realized-diff: file ごとの行数を取得できない — 重み・行数の補正なしで file 数だけで shape を判定')
  // 実効 shape: realized file 数・行数 + issue 由来の決定論特徴量（AC 数 / issue_type / 構造化 breaking_change）
  // で 1 回で決める。count 欠損（NaN）と breaking_change===true は complex（軸A: 安全側 floor）。
  // 重み・行数の補正は floor 通過後にだけ効き、file 数判定より上には上げない。
  const triage = classifyShape(req, realizedCount, lineStats)
  const EFFECTIVE_SHAPE = triage.shape
  const TRIVIAL = EFFECTIVE_SHAPE === 'micro'
  // フル経路の強制条件（軸A invariant 由来）。micro はこれが 1 つでもあると lite route に入らず、
  // PR 後に pr-iterate（review ⇄ fix と security review）を通る。
  // 互換性が本文で決まらない issue（breaking_undecided）は、lite の review が判定を返さないので互換性を確かめる人がいない。
  const evalForced = dangerHits.length > 0 || testsurfPatterns.length > 0 || state.greenFixCount > 0 || state.implDroppedCount > 0 || undeclared.length > 0
    || req.breaking_undecided === true
  log(`shape: ${EFFECTIVE_SHAPE} — ${triage.reason}`)
  if (TRIVIAL && evalForced) {
    const why = [
      dangerHits.length > 0 ? `danger hit(${dangerHits.join(',')})` : null,
      testsurfPatterns.length > 0 ? `testsurf hit(${testsurfPatterns.join(',')})` : null,
      state.greenFixCount > 0 ? `green-fix ${state.greenFixCount} 回` : null,
      state.implDroppedCount > 0 ? `implement drop ${state.implDroppedCount} 件` : null,
      undeclared.length > 0 ? `宣言外変更 ${undeclared.length} 件` : null,
      req.breaking_undecided === true ? '互換性が本文で決まらない（レビュー役が差分で確かめる）' : null,
    ].filter(Boolean).join(' / ')
    log(`⚠️ micro だが ${why} → lite route に入らずフル経路（監査 強制）`)
  }
  // DeclaredPath check: 宣言外変更を concerns へ注入する（判定役が concern として解消を確かめる）。
  {
    // Diff triage で算出済みの undeclared を再利用する。
    if (undeclared.length > 0) {
      state.concerns.push(`宣言外変更 ${undeclared.length} 件が plan の file_changes に無い。意図的か確認: ${undeclared.join(', ')}`)
      log(`declared-path-check: 宣言外 ${undeclared.length} 件 → 1 item に集約して concerns へ注入: ${undeclared.join(', ')}`)
    } else {
      log('declared-path-check: 宣言外変更なし（全変更が plan file_changes 内）')
    }
  }

  // Validate が green 要件から外した既存の失敗は ENV 項目（minor / inspection — advisory lane）として ledger に残す。
  // ledger の round 0（ここ）で積む — 判定の項目を積み終えた後（round 1 以降）は critical 以外を受け付けないため、
  // Final reconcile の再テストで新たに分かったものは終端サマリーの baseFailingTests だけに載る。
  if (state.baseFailing.env.length) {
    ledger = appendItem(ledger, {
      id: `ENV-${BASE_FAILING_ENV_KEY.toUpperCase()}`,
      text: `${BASE_FAILING_LABEL}（diff と無関係のため green 要件から除外）: ${state.baseFailing.env.join(', ')}`.slice(0, 500),
      dimension: 'environment', severity: 'minor', source: 'concern',
      check: { kind: 'inspection' }, env_key: BASE_FAILING_ENV_KEY, env_count: state.baseFailing.env.length,
    }).ledger
  }

  state.ledger = ledger
  state.risk = risk
  state.dangerHits = dangerHits
  state.securityReview = securityReview
  state.testsurfHits = testsurfHitsOf(risk)
  state.testsurfPatterns = testsurfPatterns
  state.realized = realized
  state.realizedCount = realizedCount
  state.triage = triage
  state.EFFECTIVE_SHAPE = EFFECTIVE_SHAPE
  state.evalForced = evalForced
  state.undeclared = undeclared
  // diff-hash reuse: risk 成功かつ files 取得時だけ hash を捕捉し、Merge tier で tree OID が一致すれば再判定を skip させる。
  // それ以外は null のまま Merge tier で必ず再実行する。
  if (risk.ok === true && Array.isArray(files)) {
    state.secDiffHash = hash
    if (state.secDiffHash == null) log('⚠️ diff-hash-triage: hash 取得失敗 — Merge tier での再利用は skip（fail-open、danger-grep-final は merge-tier-facts の risk で再判定）')
  } else {
    state.secDiffHash = null
  }
  return state
}

// 判定役（pr-iterate の full review）が確かめる項目を ledger に積む: 受入条件（AC-*）・implementer の concerns（CONCERN-*）・
// 環境事象（ENV-*）。Diff triage で build 済みの ledger（SEC seed + danger 反映済み）に足す（makeLedger で作り直さない — SEC seed を失う）。
// AC は inspection の LLM major（LLM 判定）で、既定 policy では advisory・llm-major-blocking のときだけ blocking。agent AC の未達は
// ledger とは別に Merge tier の ac_agent_unsatisfied で止める。red→green を実証した AC は Final reconcile が deterministic に昇格する。
// 積み終えたら round を進める（frozen target: 以降に足せるのは critical と escalate だけ。判定の途中で確かめる項目を動かさない）。
function seedJudgementItems(state) {
  let ledger = state.ledger
  for (const [i, crit] of (req.acceptance_criteria ?? []).entries()) {
    ledger = appendItem(ledger, {
      id: `AC-${i + 1}`, text: String(crit), dimension: 'ac',
      severity: 'major', source: 'ac', check: { kind: 'inspection' },
    }).ledger
  }
  const cls = classifyConcerns(state.concerns)
  for (const [i, c] of cls.concerns.entries()) {
    ledger = appendItem(ledger, {
      id: `CONCERN-${i + 1}`, text: String(c), dimension: 'concern',
      severity: 'major', source: 'concern', check: { kind: 'inspection' },
    }).ledger
  }
  // 互換性が本文で決まらない issue: レビュー役に実際の差分で確かめさせる。concern として渡すので、レビュー役が resolved
  // （壊さないと確かめた）を返したときだけ checked になる。Final reconcile は checked でなければ escalate を積んで HOLD にする
  // （壊す・答えが無い・判定できないを同じく止める。fail-closed）。実装役には判定させない — 自分の PR を止めるかを自分で決めることになる。
  if (req.breaking_undecided === true) {
    ledger = appendItem(ledger, {
      id: COMPAT_CONCERN_ID, text: COMPAT_CONCERN_TEXT, dimension: 'concern',
      severity: 'major', source: 'concern', check: { kind: 'inspection' },
    }).ledger
  }
  for (const g of cls.env) {
    ledger = appendItem(ledger, {
      id: `ENV-${g.key.toUpperCase()}`, text: String(g.representative).slice(0, 500),
      dimension: 'environment', severity: 'minor', source: 'concern',
      check: { kind: 'inspection' }, env_key: g.key, env_count: g.count,
    }).ledger
  }
  if (cls.env.length) log(`concern 分類: 環境事象 ${cls.env.length} パターン（計 ${cls.env.reduce((a, g) => a + g.count, 0)} 件を dedup）/ 非環境 ${cls.concerns.length} 件`)
  log(`ledger 初期化: blocking ${policyBlockingItems(ledger, GATE_POLICY).length} / advisory ${policyAdvisoryItems(ledger, GATE_POLICY).length} 件`)
  state.ledger = nextRound(ledger)
  return state
}

// 基準画像の撮影（_lib/visual-snapshots.mjs の captureVisualSnapshots）: 宣言 visual_snapshots のある run だけ、PR を作る前に
// worktree の tree を取り、宣言コマンドを local-verify（paths のある宣言）で head の worktree に対して実行する。PR の前に撮るので、
// 変わった PNG は最初の commit に入り、review される PR の差分に載る。撮影の成否は PR 本文の「画面の変化」に出すだけで、
// ledger・merge tier には入れない（fail-open。撮影コマンドは PR のコードなので、結果で gate を動かさない）。
const visualSnapshotsRun = visualSnapshotsRunState()
const visualSnapshotsSpawn = (prompt, o) => failOpenAgent(prompt, { ...o, phase: 'Diff triage' })
async function captureVisualSnapshotsBeforePr(dhPrompt) {
  if (!VISUAL_SNAPSHOTS) return
  await captureVisualSnapshots({
    pluginRoot: PLUGIN_ROOT, decl: VISUAL_SNAPSHOTS, wt: WT, run: visualSnapshotsRun, at: 'PR 作成', carryOn: 'PR の作成は続ける',
    readTree: async (when) => {
      const dh = await failOpenAgent(dhPrompt, { agentType: 'dev-runner-haiku-ro', schema: DIFFHASH, label: when === 'before' ? 'diff-hash-snapshot#1' : 'diff-hash-snapshot-after#1', phase: 'Diff triage', retryOnContractViolation: true })
      return dh && typeof dh.hash === 'string' ? dh.hash : null
    },
    spawn: visualSnapshotsSpawn, log,
  })
}

// PR 本文の「画面の変化」の材料を決める: origin/<base> と HEAD の merge-base から最後に撮影した tree までの間で、宣言の paths の下で
// 変わった PNG の一覧と、最後の撮影の理由。一覧に載る PNG は plan の宣言外の変更だが、撮影が入れたものなので Final reconcile が
// pr-iterate の fix 由来の宣言外変更と取り違えないよう state.undeclared に足す。取得失敗は fail-open（理由を足すだけ）。
async function reportVisualSnapshotsBeforePr(state) {
  if (!VISUAL_SNAPSHOTS) { state.visualSnapshots = null; return state }
  state.visualSnapshots = await reportVisualSnapshots({
    decl: VISUAL_SNAPSHOTS, wt: WT, base: BASE,
    tree: visualSnapshotsRun.lastTree,
    note: visualSnapshotsRun.note, spawn: visualSnapshotsSpawn, log,
  })
  const known = state.undeclared ?? []
  state.undeclared = [...known, ...state.visualSnapshots.changed.filter((p) => !known.includes(p))]
  log(`visual-snapshots: PR の差分で変わった基準画像 ${state.visualSnapshots.changed.length} 件${state.visualSnapshots.notes.length ? ` / ${state.visualSnapshots.notes.join(' / ')}` : ''}`)
  return state
}

phase('Diff triage')
state = await execDiffTriagePhase(state)
state = seedJudgementItems(state)
await captureVisualSnapshotsBeforePr(state.dhPrompt)
state = await reportVisualSnapshotsBeforePr(state)

// visual_snapshots_tree: 基準画像を最後に撮影できた tree（宣言が無い・最後の撮影が失敗した run は null）。親が pr-iterate に渡す。
// tree は proxy が中継した値なので、tree OID の形でなければ null にする（pr-iterate が最初の review の前に撮り直すだけ。
// 表示のための値の形の違いで、PR を作った後の pr-iterate を引数の検証で止めない）
const visualSnapshotsTree = VISUAL_SNAPSHOTS && visualSnapshotsRun.note == null && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(String(visualSnapshotsRun.lastTree))
  ? visualSnapshotsRun.lastTree
  : null
return { state, visual_snapshots_tree: visualSnapshotsTree }
