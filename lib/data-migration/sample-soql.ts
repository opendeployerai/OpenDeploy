/**
 * A small SOQL subset for the SampleDataGateway (R17.1).
 *
 * Sample mode answers `sf data query` and `sf data export bulk` without a
 * Salesforce org, so it has to read the queries the Data_Migrator builds:
 *
 *   SELECT Id, <fields> FROM <Object> [WHERE <cond>] [LIMIT <n>]
 *   SELECT COUNT() FROM <Object> [WHERE <cond>]
 *
 * The condition supports `AND`, `OR`, `NOT`, parentheses, `=`, `!=`, `<>`,
 * `<`, `<=`, `>`, `>=`, `LIKE`, `IN (...)`, and `NOT IN (...)` with string,
 * number, `true`, `false`, `null`, and ISO date or date-time literals. Field
 * names are matched case-insensitively against the describe, and literal
 * types are checked against field types, as Salesforce does. Anything else
 * (relationship paths, date functions, relative date literals, subqueries)
 * throws a `SoqlError`, which is what a malformed query does in a real org.
 *
 * Pure: no imports, no I/O.
 */

export class SoqlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SoqlError'
  }
}

export type Literal =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'date'; value: string }

export type CmpOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'like'

export type Expr =
  | { kind: 'and' | 'or'; left: Expr; right: Expr }
  | { kind: 'not'; expr: Expr }
  | { kind: 'cmp'; field: string; op: CmpOp; value: Literal }
  | { kind: 'in'; field: string; negate: boolean; values: Literal[] }

export type ParsedQuery = {
  object: string
  /** `count` for `SELECT COUNT()`. Field names as written in the query. */
  select: 'count' | string[]
  where: Expr | null
  limit: number | null
}

/** The part of a field describe the evaluator needs. */
export type QueryField = { name: string; type: string }

/* ------------------------------------------------------------ tokens */

type Token =
  | { t: 'ident'; v: string }
  | { t: 'string'; v: string }
  | { t: 'number'; v: number }
  | { t: 'date'; v: string }
  | { t: 'op'; v: string }
  | { t: 'punct'; v: '(' | ')' | ',' }

const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))?/
const NUMBER = /^-?\d+(?:\.\d+)?/
const IDENT = /^[A-Za-z_][A-Za-z0-9_.]*/
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', "'": "'", '"': '"', '\\': '\\', _: '\\_', '%': '\\%' }

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === "'") {
      let value = ''
      i++
      let closed = false
      while (i < text.length) {
        const c = text[i]
        if (c === '\\') {
          const next = text[i + 1]
          const escaped = next === undefined ? undefined : ESCAPES[next]
          if (escaped === undefined) throw new SoqlError('The query has an invalid escape sequence in a string.')
          value += escaped
          i += 2
          continue
        }
        if (c === "'") {
          closed = true
          i++
          break
        }
        value += c
        i++
      }
      if (!closed) throw new SoqlError('The query has a quoted string that is not closed.')
      tokens.push({ t: 'string', v: value })
      continue
    }
    const rest = text.slice(i)
    const date = DATE.exec(rest)
    if (date) {
      tokens.push({ t: 'date', v: date[0] })
      i += date[0].length
      continue
    }
    const num = NUMBER.exec(rest)
    if (num) {
      tokens.push({ t: 'number', v: Number(num[0]) })
      i += num[0].length
      continue
    }
    const ident = IDENT.exec(rest)
    if (ident) {
      tokens.push({ t: 'ident', v: ident[0] })
      i += ident[0].length
      continue
    }
    const op = /^(?:!=|<>|<=|>=|=|<|>)/.exec(rest)
    if (op) {
      tokens.push({ t: 'op', v: op[0] === '<>' ? '!=' : op[0] })
      i += op[0].length
      continue
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ t: 'punct', v: ch })
      i++
      continue
    }
    throw new SoqlError(`The query has an unexpected character "${ch}".`)
  }
  return tokens
}

/* ------------------------------------------------------------ parser */

class Parser {
  private pos = 0
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private next(): Token {
    const token = this.tokens[this.pos++]
    if (!token) throw new SoqlError('The query ends unexpectedly.')
    return token
  }

  private isWord(word: string, offset = 0): boolean {
    const token = this.tokens[this.pos + offset]
    return token?.t === 'ident' && token.v.toUpperCase() === word
  }

  private expectWord(word: string): void {
    if (!this.isWord(word)) throw new SoqlError(`The query is missing ${word}.`)
    this.pos++
  }

  private expectPunct(p: '(' | ')' | ','): void {
    const token = this.next()
    if (token.t !== 'punct' || token.v !== p) throw new SoqlError(`The query is missing "${p}".`)
  }

  private name(): string {
    const token = this.next()
    if (token.t !== 'ident') throw new SoqlError('The query is missing a field or object name.')
    if (token.v.includes('.')) throw new SoqlError(`Relationship fields such as "${token.v}" are not supported in sample mode.`)
    return token.v
  }

  query(): ParsedQuery {
    this.expectWord('SELECT')
    let select: ParsedQuery['select']
    if (this.isWord('COUNT')) {
      this.pos++
      this.expectPunct('(')
      this.expectPunct(')')
      select = 'count'
    } else {
      const fields = [this.name()]
      while (this.peek()?.t === 'punct' && this.peek()?.v === ',') {
        this.pos++
        fields.push(this.name())
      }
      select = fields
    }
    this.expectWord('FROM')
    const object = this.name()
    let where: Expr | null = null
    if (this.isWord('WHERE')) {
      this.pos++
      where = this.or()
    }
    let limit: number | null = null
    if (this.isWord('LIMIT')) {
      this.pos++
      const token = this.next()
      if (token.t !== 'number' || !Number.isInteger(token.v) || token.v < 0) {
        throw new SoqlError('LIMIT needs a whole number.')
      }
      limit = token.v
    }
    if (this.pos < this.tokens.length) throw new SoqlError('The query has unexpected text after the condition.')
    return { object, select, where, limit }
  }

  private or(): Expr {
    let left = this.and()
    while (this.isWord('OR')) {
      this.pos++
      left = { kind: 'or', left, right: this.and() }
    }
    return left
  }

  private and(): Expr {
    let left = this.not()
    while (this.isWord('AND')) {
      this.pos++
      left = { kind: 'and', left, right: this.not() }
    }
    return left
  }

  private not(): Expr {
    if (this.isWord('NOT')) {
      this.pos++
      return { kind: 'not', expr: this.not() }
    }
    const token = this.peek()
    if (token?.t === 'punct' && token.v === '(') {
      this.pos++
      const expr = this.or()
      this.expectPunct(')')
      return expr
    }
    return this.comparison()
  }

  private comparison(): Expr {
    const field = this.name()
    if (this.isWord('IN') || (this.isWord('NOT') && this.isWord('IN', 1))) {
      const negate = this.isWord('NOT')
      this.pos += negate ? 2 : 1
      this.expectPunct('(')
      const values = [this.literal()]
      while (this.peek()?.t === 'punct' && this.peek()?.v === ',') {
        this.pos++
        values.push(this.literal())
      }
      this.expectPunct(')')
      return { kind: 'in', field, negate, values }
    }
    if (this.isWord('LIKE')) {
      this.pos++
      const value = this.literal()
      if (value.kind !== 'string') throw new SoqlError('LIKE needs a quoted string.')
      return { kind: 'cmp', field, op: 'like', value }
    }
    const op = this.next()
    if (op.t !== 'op') throw new SoqlError(`The query is missing an operator after "${field}".`)
    return { kind: 'cmp', field, op: op.v as CmpOp, value: this.literal() }
  }

  private literal(): Literal {
    const token = this.next()
    switch (token.t) {
      case 'string':
        return { kind: 'string', value: token.v }
      case 'number':
        return { kind: 'number', value: token.v }
      case 'date':
        return { kind: 'date', value: token.v }
      case 'ident': {
        const word = token.v.toUpperCase()
        if (word === 'TRUE' || word === 'FALSE') return { kind: 'bool', value: word === 'TRUE' }
        if (word === 'NULL') return { kind: 'null' }
        throw new SoqlError(`"${token.v}" is not supported as a value in sample mode.`)
      }
      default:
        throw new SoqlError('The query is missing a value.')
    }
  }
}

/** Parses a query of the supported subset. Throws `SoqlError`. */
export function parseSoql(query: string): ParsedQuery {
  if (typeof query !== 'string' || query.trim() === '') throw new SoqlError('The query is empty.')
  return new Parser(tokenize(query)).query()
}

/* ------------------------------------------------------- type binding */

const NUMERIC = new Set(['int', 'double', 'currency', 'percent', 'long'])
const STRINGY = new Set(['id', 'reference', 'string', 'textarea', 'email', 'phone', 'url', 'picklist', 'multipicklist', 'combobox'])

function fieldOf(name: string, fields: ReadonlyMap<string, QueryField>, object: string): QueryField {
  const field = fields.get(name.toLowerCase())
  if (!field) throw new SoqlError(`No such column '${name}' on entity '${object}'.`)
  return field
}

function checkLiteral(field: QueryField, value: Literal, op: CmpOp | 'in'): void {
  if (value.kind === 'null') {
    if (op === '=' || op === '!=' || op === 'in') return
    throw new SoqlError(`null can only be compared with = or != (field ${field.name}).`)
  }
  const type = field.type
  const ok =
    (NUMERIC.has(type) && value.kind === 'number') ||
    (type === 'boolean' && value.kind === 'bool') ||
    (type === 'date' && value.kind === 'date' && !value.value.includes('T')) ||
    (type === 'datetime' && value.kind === 'date' && value.value.includes('T')) ||
    (STRINGY.has(type) && value.kind === 'string')
  if (!ok) throw new SoqlError(`value of incorrect type for field ${field.name} (${type}).`)
  if (op === 'like' && !STRINGY.has(type)) throw new SoqlError(`LIKE cannot be used on field ${field.name} (${type}).`)
  if (type === 'boolean' && op !== '=' && op !== '!=' && op !== 'in') {
    throw new SoqlError(`Boolean field ${field.name} can only be compared with = or !=.`)
  }
}

/**
 * Resolves every field name in `query` against `fields` and checks literal
 * types. Returns the query with field names in the describe's spelling.
 */
export function bindQuery(query: ParsedQuery, objectName: string, fields: readonly QueryField[]): ParsedQuery {
  const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f] as const))
  const bind = (expr: Expr): Expr => {
    switch (expr.kind) {
      case 'and':
      case 'or':
        return { kind: expr.kind, left: bind(expr.left), right: bind(expr.right) }
      case 'not':
        return { kind: 'not', expr: bind(expr.expr) }
      case 'cmp': {
        const field = fieldOf(expr.field, byName, objectName)
        checkLiteral(field, expr.value, expr.op)
        return { ...expr, field: field.name }
      }
      case 'in': {
        const field = fieldOf(expr.field, byName, objectName)
        for (const value of expr.values) checkLiteral(field, value, 'in')
        return { ...expr, field: field.name }
      }
    }
  }
  return {
    object: objectName,
    select: query.select === 'count' ? 'count' : query.select.map((name) => fieldOf(name, byName, objectName).name),
    where: query.where ? bind(query.where) : null,
    limit: query.limit,
  }
}

/* ---------------------------------------------------------- evaluation */

function id15(value: string): string {
  return value.length >= 15 ? value.slice(0, 15) : value
}

function likeRegex(pattern: string): RegExp {
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\' && i + 1 < pattern.length) {
      source += pattern[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      i++
    } else if (c === '%') source += '[\\s\\S]*'
    else if (c === '_') source += '[\\s\\S]'
    else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`, 'i')
}

/** -1, 0, or 1 comparing a non-blank cell with a non-null literal of a checked type. */
function compareCell(type: string, cell: string, value: Literal): number {
  if (value.kind === 'number') {
    const n = Number(cell)
    return n === value.value ? 0 : n < value.value ? -1 : 1
  }
  if (value.kind === 'bool') return (cell.toLowerCase() === 'true') === value.value ? 0 : 1
  if (value.kind === 'date') {
    if (type === 'datetime') {
      const a = Date.parse(cell)
      const b = Date.parse(value.value)
      return a === b ? 0 : a < b ? -1 : 1
    }
    return cell === value.value ? 0 : cell < value.value ? -1 : 1
  }
  if (value.kind === 'string') {
    if (type === 'id' || type === 'reference') {
      const a = id15(cell)
      const b = id15(value.value)
      return a === b ? 0 : a < b ? -1 : 1
    }
    const a = cell.toLowerCase()
    const b = value.value.toLowerCase()
    return a === b ? 0 : a < b ? -1 : 1
  }
  return 1
}

function matchesCmp(type: string, cell: string, op: CmpOp, value: Literal): boolean {
  const blank = cell === ''
  if (value.kind === 'null') return op === '=' ? blank : !blank
  if (blank) return op === '!='
  if (op === 'like') return value.kind === 'string' && likeRegex(value.value).test(cell)
  const c = compareCell(type, cell, value)
  switch (op) {
    case '=':
      return c === 0
    case '!=':
      return c !== 0
    case '<':
      return c < 0
    case '<=':
      return c <= 0
    case '>':
      return c > 0
    case '>=':
      return c >= 0
  }
}

/**
 * Whether `row` matches a bound condition. `typeOf` gives the type of each
 * bound field name; cells are strings, and `''` is null.
 */
export function matchesWhere(expr: Expr, row: Readonly<Record<string, string>>, typeOf: (field: string) => string): boolean {
  switch (expr.kind) {
    case 'and':
      return matchesWhere(expr.left, row, typeOf) && matchesWhere(expr.right, row, typeOf)
    case 'or':
      return matchesWhere(expr.left, row, typeOf) || matchesWhere(expr.right, row, typeOf)
    case 'not':
      return !matchesWhere(expr.expr, row, typeOf)
    case 'cmp':
      return matchesCmp(typeOf(expr.field), row[expr.field] ?? '', expr.op, expr.value)
    case 'in': {
      const cell = row[expr.field] ?? ''
      const type = typeOf(expr.field)
      const found = expr.values.some((value) => matchesCmp(type, cell, '=', value))
      return expr.negate ? !found : found
    }
  }
}
