// workflow-step.mjs - Workflow tool の無いセッション（claude.ai のプロジェクトのスレッド）で、.claude/workflows/*.js を
// そのまま動かす実行役。libexec/workflow-step から呼ぶ。手順は workflow の script にだけあり、ここには持たない。
//
// workflow の script は時刻・乱数・I/O を使わない決定論の JS なので、済んだ agent() の結果を返しながら毎回最初から
// 再生すれば同じ所まで進む。結果の無い agent() に当たったら、その一覧を出して終わる。呼び出し側（メインの session）は
// Agent tool で起動し、結果を書いてもう一度呼ぶ。
//
// Usage: workflow-step <run-dir>
//   <run-dir>/input.json に {name, args}（Workflow tool に渡すのと同じ値）を置いて、args が指す worktree の中で呼ぶ。
//   外で呼ぶと何も起動せずに status:"error" で終わる（agent は呼び出し側の cwd を引き継ぐので、別の checkout を書き換えるため）。
// stdout: JSON 1 行
//   {status:"agents", calls:[{label, agent_type, model?, prompt, prompt_file, result_file, errors?}]}
//      calls を全部（複数なら並列に）agent_type・model と prompt のまま起動し、返ってきた JSON を result_file に書いて、もう一度呼ぶ。
//      errors があれば前の結果が schema に合わなかった。agent が結果を返せずに終わったら result_file に null と書く
//   {status:"continue"}   中継の待ちが続く。そのままもう一度呼ぶ
//   {status:"done", result} / {status:"error", error}   終わり
// 進行の log() は <run-dir>/log.txt に全部書き直す。
//
// 中継の agent（stdout-relay・security-codex-relay）は LLM に渡さず、ここで prompt の最終行のコマンドを実行する。
// どちらも「1 つのコマンドの stdout をそのまま返す」だけの役で、返り値を縛る hook は StructuredOutput と手元の transcript が
// 前提なのでスレッドでは働かない。コマンドの形は同じ hook に通して確かめ、通らなければ実行しない
// （branch 名など PR が決める値が入るため）。
//
// 境界: LLM の agent の返り値はメインの session が書き写す。Workflow tool の harness が直接受け取るのと違い、写し間違いや
// <run-dir> の書き換えを検出できない。sandbox も無いので、信頼できない人が書いた PR には使わない（pr-iterate/SKILL.md）。
import { spawnSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { schemaErrors } from '../json-schema-check.mjs'
import { SECURITY_CODEX_RUN_DONE } from '../security-review.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const WORKFLOWS_DIR = join(PLUGIN_ROOT, '.claude', 'workflows')
const RELAY_HOOKS = {
  'dev-flow:stdout-relay': 'pretool-stdout-relay-guard.sh',
  'dev-flow:security-codex-relay': 'pretool-codex-invocation-guard.sh',
}
// これを過ぎたら新しい中継を始めずに戻る（1 回の呼び出しに中継を積み上げない）。中継 1 回は 120 秒未満だが、codex exec だけは
// 例外で数分かかる。途中で切られると結果が残らず、呼び直すたびに最初からになるので、呼び出し側は Bash の timeout を 600000 にする
const RELAY_START_LIMIT_MS = 15_000
// schema に合わない結果を差し戻す上限。超えたら Workflow tool と同じ文言で throw し、script 側の判定（isStructuredOutputFailure）に渡す
const REJECT_LIMIT = 3

// prompt の本文をそのまま渡す agent（ファイルを読む tool が無いか、hook が読める場所を縛る）。ほかの agent には本文のファイルを
// 読ませる（長い prompt をメインの session に書き写させない）
const INLINE_PROMPT = /^dev-flow:(dev-runner-haiku-wo|security-reviewer|security-judge)$/

const startedAt = Date.now()
const runDir = resolve(process.argv[2] ?? '')
const callsDir = join(runDir, 'calls')
const emit = (o) => { process.stdout.write(`${JSON.stringify(o)}\n`); process.exit(0) }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

if (process.argv.length !== 3 || !existsSync(join(runDir, 'input.json'))) {
  process.stderr.write('usage: workflow-step <run-dir>（<run-dir>/input.json が要る）\n')
  process.exit(2)
}
const input = readJson(join(runDir, 'input.json'))
// dev-flow-run は setup.worktree、pr-iterate-run は nested.cwd。どちらも無い workflow は cwd を問わない
const worktree = input.args?.setup?.worktree ?? input.args?.nested?.cwd ?? null

function isInside(dir) {
  try {
    const rel = relative(realpathSync(dir), realpathSync(process.cwd()))
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  } catch { return false }
}
if (worktree !== null && !isInside(worktree)) {
  emit({ status: 'error', error: `workflow-step: worktree の外（${process.cwd()}）で起動された。${worktree} に入ってから起動し直す` })
}
mkdirSync(callsDir, { recursive: true })

const logs = []
const pending = []
const seen = new Map()
let relaysRunning = 0
let relayDeferred = false
let progress = 0

// 同じ prompt の呼び出し（再試行・round をまたぐ probe）は出た順の番号で分ける
function callId(prompt, opts) {
  const hash = createHash('sha256').update(JSON.stringify([opts?.label ?? '', opts?.agentType ?? '', prompt])).digest('hex').slice(0, 12)
  const n = (seen.get(hash) ?? 0) + 1
  seen.set(hash, n)
  return `${(opts?.label ?? 'agent').replace(/[^A-Za-z0-9._-]+/g, '-')}.${hash}.${n}`
}

function relayAllowed(agentType, prompt, command, id) {
  const session = join(callsDir, `${id}.relay`)
  mkdirSync(join(session, 'subagents'), { recursive: true })
  const framed = ['[Workflow harness — computed task] The computed task text follows:', ...prompt.split('\n').map((l) => `  ${l}`)].join('\n')
  writeFileSync(join(session, 'subagents', 'agent-relay.jsonl'), `${JSON.stringify({ type: 'user', message: { content: framed } })}\n`)
  const hook = spawnSync('bash', [join(PLUGIN_ROOT, 'hooks', RELAY_HOOKS[agentType])], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT },
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, agent_type: agentType, agent_id: 'relay', transcript_path: `${session}.jsonl` }),
  })
  return hook.status === 0 && hook.stdout.trim() === ''
}

function runRelay(agentType, prompt, id, cwd) {
  const command = prompt.split('\n').at(-1)
  const allowed = relayAllowed(agentType, prompt, command, id)
  return new Promise((done) => {
    if (!allowed) return done({ code: null, stdout: '' })
    let stdout = ''
    const child = spawn('bash', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    child.stdout.on('data', (d) => { stdout += d })
    child.on('error', () => done({ code: null, stdout: '' }))
    child.on('close', (code) => done({ code, stdout }))
  }).then(({ code, stdout }) => {
    const line = code === 0 ? stdout.split('\n')[0] : ''
    if (agentType === 'dev-flow:stdout-relay') return { stdout: line }
    if (/^(git fetch|codex exec) /.test(command)) return SECURITY_CODEX_RUN_DONE
    // 読めなければ null（workflow は中継の失敗として対象・未確定の側に倒す）
    try { return JSON.parse(line) } catch { return null }
  })
}

const never = () => new Promise(() => {})

async function agent(prompt, opts = {}) {
  progress += 1
  const id = callId(prompt, opts)
  const base = join(callsDir, id)
  const resultFile = `${base}.result.json`
  let errors = null
  if (existsSync(resultFile)) {
    let value
    try { value = readJson(resultFile) } catch (e) { errors = [`JSON として読めない: ${e.message}`] }
    if (!errors && value === null) return null
    errors ??= schemaErrors(opts.schema, value)
    if (errors.length === 0) return value
    const rejected = readdirSync(callsDir).filter((f) => f.startsWith(`${id}.rejected-`)).length + 1
    if (rejected > REJECT_LIMIT) throw new Error(`agent({schema}): StructuredOutput retry cap (${REJECT_LIMIT}) exceeded`)
    renameSync(resultFile, `${base}.rejected-${rejected}.json`)
  }
  if (Object.hasOwn(RELAY_HOOKS, opts.agentType)) {
    if (Date.now() - startedAt > RELAY_START_LIMIT_MS) { relayDeferred = true; return never() }
    relaysRunning += 1
    const got = await runRelay(opts.agentType, prompt, id, worktree ?? process.cwd())
    // schema に合わない stdout は中継の失敗（null）にする。そのまま返すと、次の再生の照合で差し戻されて違う道を通る
    const value = schemaErrors(opts.schema, got).length === 0 ? got : null
    writeFileSync(resultFile, JSON.stringify(value))
    relaysRunning -= 1
    progress += 1
    return value
  }
  const text = opts.schema == null ? prompt : `${prompt}\n\n## 返り値の渡し方\n`
    + 'この session に StructuredOutput tool は無い。最後の発言を、次の JSON Schema に合う JSON 1 個だけにせよ（前後に文・コードフェンスを付けない）:\n'
    + JSON.stringify(opts.schema)
  writeFileSync(`${base}.prompt.md`, text)
  pending.push({
    label: opts.label ?? null, agent_type: opts.agentType, ...(opts.model == null ? {} : { model: opts.model }),
    prompt: INLINE_PROMPT.test(opts.agentType) ? text : `${base}.prompt.md を最初から最後まで Read し、その内容をこの依頼の本文として実行せよ。`,
    prompt_file: `${base}.prompt.md`, result_file: resultFile, ...(errors ? { errors } : {}),
  })
  return never()
}

const metaName = (src) => /^export const meta = \{\s*name: '([^']+)'/m.exec(src)?.[1]
const sources = new Map(readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.js')).map((f) => {
  const src = readFileSync(join(WORKFLOWS_DIR, f), 'utf8')
  return [`dev-flow:${metaName(src)}`, { src, filename: f }]
}))

async function runWorkflow(name, args, nested) {
  const found = sources.get(name)
  if (!found) throw new Error(`workflow-step: ${name} という workflow は無い`)
  const context = vm.createContext({
    console, agent,
    args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)),
    log: (m) => { logs.push(String(m)) },
    phase: (t) => { logs.push(`# ${t}`) },
    // Workflow tool と同じく、throw した thunk は null にする
    parallel: (thunks) => Promise.all(thunks.map(async (t) => { try { return await t() } catch { return null } })),
    workflow: nested
      ? async (n) => { throw new Error(`workflow('${n}'): ネストは 1 段まで`) }
      : (n, a) => runWorkflow(n, a, true),
  })
  return vm.runInContext(`(async () => {\n${found.src.replace(/^export const /gm, 'const ')}\n})()`, context, { filename: found.filename })
}

let outcome = null
runWorkflow(input.name, input.args, false).then(
  (result) => { outcome = { status: 'done', result: result ?? null } },
  (e) => { outcome = { status: 'error', error: String(e?.message ?? e) } },
)

// 進まなくなる（中継が走っておらず、新しい agent() も増えない）まで待つ
for (let last = -1; outcome === null && (relaysRunning > 0 || progress !== last);) {
  last = progress
  await new Promise((r) => { setTimeout(r, 20) })
}
writeFileSync(join(runDir, 'log.txt'), logs.map((l) => `${l}\n`).join(''))
if (outcome) emit(outcome)
if (pending.length > 0) emit({ status: 'agents', calls: pending })
if (relayDeferred) emit({ status: 'continue' })
emit({ status: 'error', error: 'workflow が agent() 以外で止まっている' })
