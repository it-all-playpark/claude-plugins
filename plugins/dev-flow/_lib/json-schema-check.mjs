// json-schema-check.mjs - workflow の agent({schema}) が使う JSON Schema の範囲だけの検証（workflow-step が使う）。
// 知らないキーワードは throw する（検証したつもりで通すと、上限や形の違反が黙って workflow に入る）。

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
const TYPE_OK = (want, v) => want === typeOf(v) || (want === 'number' && typeof v === 'number')
const IGNORED = new Set(['description', 'title', 'default', 'examples', '$schema'])

const RULES = {
  type: (want, v) => ([].concat(want).some((t) => TYPE_OK(t, v)) ? [] : [`型は ${[].concat(want).join(' | ')}（実際は ${typeOf(v)}）`]),
  enum: (want, v) => (want.some((x) => JSON.stringify(x) === JSON.stringify(v)) ? [] : [`値は ${JSON.stringify(want)} のどれか`]),
  const: (want, v) => (JSON.stringify(want) === JSON.stringify(v) ? [] : [`値は ${JSON.stringify(want)}`]),
  minLength: (n, v) => (typeof v !== 'string' || [...v].length >= n ? [] : [`${n} 字以上`]),
  maxLength: (n, v) => (typeof v !== 'string' || [...v].length <= n ? [] : [`${n} 字以内（実際は ${[...v].length} 字）`]),
  pattern: (p, v) => (typeof v !== 'string' || new RegExp(p, 'u').test(v) ? [] : [`${p} に一致する文字列`]),
  minimum: (n, v) => (typeof v !== 'number' || v >= n ? [] : [`${n} 以上`]),
  maximum: (n, v) => (typeof v !== 'number' || v <= n ? [] : [`${n} 以下`]),
  minItems: (n, v) => (!Array.isArray(v) || v.length >= n ? [] : [`${n} 件以上`]),
  maxItems: (n, v) => (!Array.isArray(v) || v.length <= n ? [] : [`${n} 件以内（実際は ${v.length} 件）`]),
}
const isObject = (v) => typeOf(v) === 'object'

/** value が schema に合わない点の一覧（合えば空配列）。各要素は `<場所>: <理由>`。 */
export function schemaErrors(schema, value, at = '$') {
  if (schema == null) return []
  const errors = []
  for (const [key, want] of Object.entries(schema)) {
    if (RULES[key]) errors.push(...RULES[key](want, value).map((m) => `${at}: ${m}`))
    else if (key === 'required') {
      if (isObject(value)) errors.push(...want.filter((k) => !Object.hasOwn(value, k)).map((k) => `${at}: ${k} が無い`))
    } else if (key === 'properties') {
      if (isObject(value)) {
        for (const [k, sub] of Object.entries(want)) {
          if (Object.hasOwn(value, k)) errors.push(...schemaErrors(sub, value[k], `${at}.${k}`))
        }
      }
    } else if (key === 'additionalProperties') {
      if (typeof want !== 'boolean') throw new Error('json-schema-check: additionalProperties は真偽値だけに対応する')
      if (want === false && isObject(value)) {
        const known = Object.keys(schema.properties ?? {})
        errors.push(...Object.keys(value).filter((k) => !known.includes(k)).map((k) => `${at}: ${k} は使えないキー`))
      }
    } else if (key === 'items') {
      if (Array.isArray(value)) value.forEach((v, i) => errors.push(...schemaErrors(want, v, `${at}[${i}]`)))
    } else if (!IGNORED.has(key)) {
      throw new Error(`json-schema-check: 対応していないキーワード ${key}`)
    }
  }
  return errors
}
