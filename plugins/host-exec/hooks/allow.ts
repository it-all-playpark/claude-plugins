// ─────────────────────────────────────────────────────────────
// 持ち主が事前に許可したコマンドの設定（~/.config/host-exec/allow.json）の読み取りと照合。$ は使わない。
//
//   { "allow": [ { "prefix": ["heroku", ["ps", "logs"]], "args": ["-n", "[0-9]+"], "suffix": ["-a", "acme-dev"] } ] }
//
// prefix / suffix は語順どおりの argv の先頭と末尾で、1 要素は文字列（完全一致）か文字列の配列（どれかに完全一致）。
// args は間に挟んでよい引数の正規表現（各引数の全体に一致。順番と個数は問わない）で、無ければ何も挟めない。
// 列挙していない引数が 1 つでもあれば一致しない。読めない設定は、許可なしではなく理由を返して画面で知らせる。
// ─────────────────────────────────────────────────────────────

type Token = readonly string[]
export type AllowRule = { prefix: Token[]; args: RegExp[]; suffix: Token[] }

const RULE_KEYS = new Set(['prefix', 'args', 'suffix'])

function parseTokens(v: unknown): Token[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: Token[] = []
  for (const t of v) {
    const words: unknown[] = Array.isArray(t) ? t : [t]
    if (words.length === 0 || !words.every((w): w is string => typeof w === 'string' && w !== '')) return undefined
    out.push(words)
  }
  return out
}

/** 設定の中身を読む。1 か所でも不正なら、全体を使わずに何が不正かを返す。 */
export function parseAllow(raw: string): AllowRule[] | string {
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return 'JSON として読めません'
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'JSON のオブジェクトではありません'
  const { allow, ...rest } = v as Record<string, unknown>
  if (Object.keys(rest).length > 0 || !Array.isArray(allow)) return 'キーは allow（配列）だけです'
  const rules: AllowRule[] = []
  for (const [i, r] of allow.entries()) {
    const at = `allow の ${i + 1} 番目`
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return `${at}がオブジェクトではありません`
    const rule = r as Record<string, unknown>
    if (Object.keys(rule).some(k => !RULE_KEYS.has(k))) return `${at}に prefix / args / suffix 以外のキーがあります`
    const prefix = parseTokens(rule['prefix'])
    const suffix = parseTokens(rule['suffix'] ?? [])
    // 先頭（実行ファイル）は必ず書かせる
    if (!prefix || prefix.length === 0) return `${at}の prefix が不正です`
    if (!suffix) return `${at}の suffix が不正です`
    const args = rule['args'] ?? []
    if (!Array.isArray(args) || !args.every((a): a is string => typeof a === 'string' && a !== '')) return `${at}の args が不正です`
    try {
      rules.push({ prefix, suffix, args: args.map(a => new RegExp(`^(?:${a})$`)) })
    } catch {
      return `${at}の args に正規表現として読めないものがあります`
    }
  }
  return rules
}

export function isAllowed(rules: readonly AllowRule[], argv: readonly string[]): boolean {
  return rules.some(({ prefix, args, suffix }) => {
    const middle = argv.slice(prefix.length, argv.length - suffix.length)
    return (
      argv.length >= prefix.length + suffix.length &&
      prefix.every((t, i) => t.includes(argv[i]!)) &&
      suffix.every((t, i) => t.includes(argv[argv.length - suffix.length + i]!)) &&
      // $ は改行の前にも一致しうるので、改行を含む引数は通さない
      middle.every(a => !/[\r\n]/.test(a) && args.some(re => re.test(a)))
    )
  })
}
