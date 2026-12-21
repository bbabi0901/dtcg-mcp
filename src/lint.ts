import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { makeCSSVar } from '@terrazzo/token-tools/css'
import { findCandidates, isExact, modeLabel, parseLiteral, type Literal } from './match.ts'
import type { Input, TokenSet } from './tokens.ts'

export type Kind = 'hardcoded-color' | 'hardcoded-dimension' | 'deprecated-token' | 'unknown-token'

export interface Finding {
  file: string | null
  line: number
  column: number
  kind: Kind
  severity: 'error' | 'warning'
  property: string | null
  value: string
  message: string
  suggestion: { id: string; cssVar: string; replacement: string; match: 'exact' | 'nearest' } | null
}

export const EXTENSIONS = ['.css', '.scss', '.less', '.html', '.jsx', '.tsx', '.js', '.ts', '.vue', '.svelte', '.astro']
const JS = new Set(['.jsx', '.tsx', '.js', '.ts'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage'])
const MAX_FINDINGS = 500

/** Properties where a hard-coded length should be a spacing, radius or type token. */
const DIM_PROP = /^(margin|padding|gap|row-gap|column-gap|inset|border-radius|border-\w+-radius|font-size)(-|$)/
/** Tailwind utilities whose arbitrary value we check, mapped to the CSS property. */
const TW: Record<string, string> = {
  bg: 'background-color', text: 'color', border: 'border-color', ring: 'outline-color', fill: 'fill', stroke: 'stroke', outline: 'outline-color',
  p: 'padding', px: 'padding', py: 'padding', pt: 'padding', pr: 'padding', pb: 'padding', pl: 'padding', ps: 'padding', pe: 'padding',
  m: 'margin', mx: 'margin', my: 'margin', mt: 'margin', mr: 'margin', mb: 'margin', ml: 'margin', ms: 'margin', me: 'margin',
  gap: 'gap', 'gap-x': 'gap', 'gap-y': 'gap', 'space-x': 'gap', 'space-y': 'gap', rounded: 'border-radius', 'rounded-t': 'border-radius',
  'rounded-b': 'border-radius', 'rounded-l': 'border-radius', 'rounded-r': 'border-radius',
}

// ponytail: regex scanner, not a CSS/JSX parser. It misses values built at runtime and can flag
// hex-looking strings such as href="#add". Switch to postcss + a TS AST if false positives matter.
const COLOR_RE = /(?<![&\w-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)/gi
const DIM_RE = /(?<![\w.#-])(-?\d*\.?\d+)(px|rem)\b/g
const DECL_RE = /(?<![\w-])([a-zA-Z][\w-]*)\s*:\s*([^;{}\n]+)/g
/** In JS objects a value ends at a comma unless it is quoted. */
const DECL_JS_RE = /(?<![\w-])([a-zA-Z][\w-]*)\s*:\s*('[^'\n]*'|"[^"\n]*"|`[^`\n]*`|[^,;{}\n]+)/g
/** Attributes whose value is a URL or an id, where #abc is a fragment, not a color. */
const URL_ATTR = /(?:href|to|src|id|for|action)\s*=\s*["'{`]*$/
const VAR_RE = /var\(\s*(--[\w-]+)[^()]*\)/g
const TW_RE = /(?<![\w-])((?:[\w-]+:)*)(-?[a-z][a-z-]*?)-\[([^\]\s]+)\]/g

const kebab = (p: string) => p.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
const blank = (s: string, from: number, len: number) => s.slice(0, from) + ' '.repeat(len) + s.slice(from + len)

interface Ctx {
  set: TokenSet
  input: Input
  file: string | null
  js: boolean
  prefix?: string
  groups: string[]
  out: Finding[]
}

function deprecatedTarget(msg: string): string | null {
  return /\{([^}]+)\}/.exec(msg)?.[1] ?? null
}

function literal(ctx: Ctx, line: number, column: number, raw: string, lit: Literal, property: string | null, how: 'css' | 'js' | 'tw', tw?: { variants: string; utility: string }) {
  const kind: Kind = lit.kind === 'color' ? 'hardcoded-color' : 'hardcoded-dimension'
  const { candidates } = findCandidates(ctx.set, lit, { input: ctx.input, property: property ?? undefined, limit: 1 })
  const c = candidates[0]
  const close = c && (isExact(lit, c.distance) || (lit.kind === 'color' ? c.distance <= 0.03 : c.distance <= 2))
  let suggestion: Finding['suggestion'] = null
  let message = `Hard-coded ${lit.kind} ${raw}${property ? ` in ${property}` : ''}.`
  if (close) {
    const exact = isExact(lit, c.distance)
    const typed = tw?.utility === 'text' ? (lit.kind === 'color' ? 'color:' : 'length:') : ''
    const replacement = how === 'tw' ? `${tw!.variants}${tw!.utility}-(${typed}${c.cssVar})` : how === 'js' ? `'var(${c.cssVar})'` : `var(${c.cssVar})`
    suggestion = { id: c.id, cssVar: c.cssVar, replacement, match: exact ? 'exact' : 'nearest' }
    message += exact ? ` Equals token ${c.id}.` : ` Closest token is ${c.id} (${c.value}).`
    if (exact && c.valuesByMode) {
      const others = Object.entries(c.valuesByMode).filter(([m, v]) => m !== modeLabel(ctx.input) && v !== c.value)
      message += ` ${c.id} changes per mode (${others.map(([m, v]) => `${m}: ${v}`).join('; ')}), so the hard-coded value breaks those modes.`
    }
  } else {
    message += ' No token is close; add one or confirm the value is intentional.'
  }
  const themeUnsafe = !!(close && c.valuesByMode && isExact(lit, c.distance))
  ctx.out.push({ file: ctx.file, line, column, kind, severity: themeUnsafe ? 'error' : 'warning', property, value: raw, message, suggestion })
}

function scanLine(ctx: Ctx, text: string, line: number) {
  let s = text
  // 1. var(--token) references: deprecated or unknown tokens.
  for (const m of text.matchAll(VAR_RE)) {
    const name = m[1]
    const t = ctx.set.byCssVar(name)
    const column = m.index + 1
    if (t?.deprecated) {
      const target = deprecatedTarget(t.deprecated)
      const to = target ? ctx.set.get(target, ctx.input) : undefined
      ctx.out.push({
        file: ctx.file, line, column, kind: 'deprecated-token', severity: 'error', property: null, value: name,
        message: `${t.id} is deprecated: ${t.deprecated}`,
        suggestion: to ? { id: to.id, cssVar: to.cssVar, replacement: to.cssVar, match: 'exact' } : null,
      })
    } else if (!t && ctx.groups.some((g) => name.startsWith(g + '-'))) {
      ctx.out.push({
        file: ctx.file, line, column, kind: 'unknown-token', severity: 'error', property: null, value: name,
        message: `${name} looks like a design token but no token produces it. Check the name with list_tokens.`, suggestion: null,
      })
    }
    s = blank(s, m.index, m[0].length) // fallbacks inside var() are fine
  }
  // 2. Tailwind arbitrary values: p-[13px], bg-[#fff].
  for (const m of s.matchAll(TW_RE)) {
    const [all, variants, utility, value] = m
    const property = TW[utility.replace(/^-/, '')]
    const lit = property ? parseLiteral(value) : null
    if (lit && (lit.kind === 'color' || utility === 'text' || DIM_PROP.test(property))) {
      const prop = utility === 'text' && lit.kind === 'dimension' ? 'font-size' : property
      literal(ctx, line, m.index + 1, all, lit, prop, 'tw', { variants, utility })
    }
    s = blank(s, m.index, all.length)
  }
  // 3. Declarations (CSS `prop: value`, JS `prop: value`): lengths in spacing/radius/type properties.
  const seen = new Set<number>()
  for (const d of s.matchAll(ctx.js ? DECL_JS_RE : DECL_RE)) {
    const property = kebab(d[1])
    const vStart = d.index + d[0].length - d[2].length
    if (DIM_PROP.test(property)) {
      const bare = ctx.js ? /^\s*(-?\d*\.?\d+)\s*$/.exec(d[2]) : null
      if (bare && Number(bare[1]) !== 0) {
        literal(ctx, line, vStart + 1 + d[2].indexOf(bare[1]), bare[1], { kind: 'dimension', px: Number(bare[1]) }, property, 'js')
      }
      for (const m of d[2].matchAll(DIM_RE)) {
        if (Number(m[1]) === 0) continue
        literal(ctx, line, vStart + m.index + 1, m[0], parseLiteral(m[0])!, property, ctx.js ? 'js' : 'css')
      }
    }
    for (const m of d[2].matchAll(COLOR_RE)) {
      const lit = parseLiteral(m[0])
      if (!lit) continue
      seen.add(vStart + m.index)
      literal(ctx, line, vStart + m.index + 1, m[0], lit, property, ctx.js ? 'js' : 'css')
    }
  }
  // 4. Any other color literal on the line (JSX props, HTML attributes, constants).
  for (const m of s.matchAll(COLOR_RE)) {
    if (seen.has(m.index) || URL_ATTR.test(s.slice(0, m.index))) continue
    const lit = parseLiteral(m[0])
    if (lit) literal(ctx, line, m.index + 1, m[0], lit, null, ctx.js ? 'js' : 'css')
  }
}

export function lintCode(set: TokenSet, code: string, opts: { language?: string; file?: string; input?: Input; prefix?: string } = {}): Finding[] {
  const ext = opts.language ? '.' + opts.language.replace(/^\./, '') : opts.file ? extname(opts.file) : '.css'
  const groups = [...new Set(set.tokens().map((t) => t.id.split('.')[0]))].map((g) => makeCSSVar(g, { prefix: opts.prefix }))
  const ctx: Ctx = { set, input: set.input(opts.input), file: opts.file ?? null, js: JS.has(ext), prefix: opts.prefix, groups, out: [] }
  let inBlock = false
  code.split('\n').forEach((raw, i) => {
    // Blank out comments so columns stay right.
    let text = raw
    if (inBlock) {
      const end = text.indexOf('*/')
      if (end < 0) return
      text = blank(text, 0, end + 2)
      inBlock = false
    }
    text = text.replace(/\/\*.*?\*\//g, (c) => ' '.repeat(c.length))
    const open = text.indexOf('/*')
    if (open >= 0) {
      text = text.slice(0, open)
      inBlock = true
    }
    text = text.replace(/(^|[\s;{}])\/\/.*$/, (c) => ' '.repeat(c.length)).replace(/<!--.*?-->/g, (c) => ' '.repeat(c.length))
    scanLine(ctx, text, i + 1)
  })
  return ctx.out.sort((a, b) => a.line - b.line || a.column - b.column)
}

function walk(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap((e) => {
    const p = join(path, e.name)
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walk(p)
    return EXTENSIONS.includes(extname(e.name)) && !/\.(min|d)\.\w+$/.test(e.name) ? [p] : []
  })
}

export function lintPaths(set: TokenSet, paths: string[], opts: { input?: Input; prefix?: string } = {}) {
  const files = paths.flatMap(walk)
  const findings: Finding[] = []
  for (const file of files) {
    findings.push(...lintCode(set, readFileSync(file, 'utf8'), { file, input: opts.input, prefix: opts.prefix }))
    if (findings.length > MAX_FINDINGS) break
  }
  return { filesChecked: files.length, findings: findings.slice(0, MAX_FINDINGS), truncated: findings.length > MAX_FINDINGS }
}
