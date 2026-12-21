import { parseColor, tokenToColor, type ColorValueNormalized } from '@terrazzo/token-tools'
import { contrastWCAG21, deltaEOK } from 'colorjs.io/fn'
import type { Input, Token, TokenSet } from './tokens.ts'

// ponytail: assumes a 16px root font size; make it an option if a project changes html font-size.
export const ROOT_PX = 16
/** OKLab ΔE at or below this counts as the same color (hex rounding noise). */
const SAME_COLOR = 0.002

export type Literal = { kind: 'color'; color: ColorValueNormalized } | { kind: 'dimension'; px: number }

export function parseLiteral(text: string): Literal | null {
  const t = text.trim()
  const dim = /^(-?\d*\.?\d+)(px|rem)$/i.exec(t)
  if (dim) return { kind: 'dimension', px: Number(dim[1]) * (dim[2].toLowerCase() === 'rem' ? ROOT_PX : 1) }
  try {
    return { kind: 'color', color: parseColor(t) }
  } catch {
    return null
  }
}

export function tokenPx(t: Token): number | null {
  const v = t.raw.$value as { value?: number; unit?: string }
  if (t.type !== 'dimension' || typeof v?.value !== 'number') return null
  return v.unit === 'rem' ? v.value * ROOT_PX : v.unit === 'px' ? v.value : null
}

const HINTS: [RegExp, string[]][] = [
  [/^background|^bg$/, ['bg', 'background', 'surface', 'fill']],
  [/^(color|fill|stroke)$/, ['text', 'fg', 'foreground', 'icon', 'link']],
  [/^border|^outline/, ['border', 'stroke', 'outline', 'divider']],
  [/^(margin|padding|gap|row-gap|column-gap|inset|top|right|bottom|left)/, ['space', 'spacing', 'gap', 'inset']],
  [/radius/, ['radius', 'rounded', 'corner']],
  [/^font-size|^text$/, ['font', 'text', 'type', 'size']],
]

function hintScore(id: string, property?: string): number {
  if (!property) return 0
  const words = HINTS.find(([re]) => re.test(property))?.[1] ?? []
  const parts = id.toLowerCase().split(/[.\-_]/)
  return words.some((w) => parts.includes(w)) ? 1 : 0
}

export interface Candidate {
  id: string
  value: string
  cssVar: string
  tier: 'semantic' | 'primitive'
  distance: number
  /** Value in each modifier combination, present only when it differs between them. */
  valuesByMode: Record<string, string> | null
}

export const modeLabel = (input: Input) =>
  Object.entries(input)
    .filter(([, v]) => v !== '.')
    .map(([k, v]) => `${k}=${v}`)
    .join(',') || 'default'

export function valuesByMode(set: TokenSet, id: string): Record<string, string> | null {
  if (set.permutations.length < 2) return null
  const out: Record<string, string> = {}
  for (const p of set.permutations) out[modeLabel(p)] = set.get(id, p)?.value ?? '(missing)'
  return new Set(Object.values(out)).size > 1 ? out : null
}

function distance(lit: Literal, t: Token): number | null {
  if (lit.kind === 'color') {
    if (t.type !== 'color') return null
    return deltaEOK(tokenToColor(lit.color), tokenToColor(t.raw.$value as ColorValueNormalized))
  }
  const px = tokenPx(t)
  return px === null ? null : Math.abs(px - lit.px)
}

export const isExact = (lit: Literal, d: number) => (lit.kind === 'color' ? d <= SAME_COLOR : d === 0)

export function findCandidates(set: TokenSet, lit: Literal, opts: { input?: Input; property?: string; limit?: number } = {}) {
  const scored: (Token & { d: number })[] = []
  for (const t of set.tokens(opts.input)) {
    if (t.deprecated) continue
    const d = distance(lit, t)
    if (d !== null) scored.push({ ...t, d })
  }
  scored.sort(
    (a, b) =>
      Number(!isExact(lit, a.d)) - Number(!isExact(lit, b.d)) ||
      (isExact(lit, a.d) ? 0 : a.d - b.d) ||
      hintScore(b.id, opts.property) - hintScore(a.id, opts.property) ||
      Number(a.tier === 'primitive') - Number(b.tier === 'primitive') ||
      a.id.localeCompare(b.id),
  )
  const candidates: Candidate[] = scored.slice(0, opts.limit ?? 3).map((t) => ({
    id: t.id,
    value: t.value,
    cssVar: t.cssVar,
    tier: t.tier,
    distance: Math.round(t.d * 10000) / 10000,
    valuesByMode: valuesByMode(set, t.id),
  }))
  const match = !candidates.length ? 'none' : isExact(lit, scored[0].d) ? 'exact' : 'nearest'
  return { match: match as 'exact' | 'nearest' | 'none', candidates }
}

function colorOf(set: TokenSet, ref: string, input: Input): ColorValueNormalized {
  const t = set.get(ref, input)
  if (t) {
    if (t.type !== 'color') throw new Error(`Token ${ref} is a ${t.type} token, not a color.`)
    return t.raw.$value as ColorValueNormalized
  }
  const lit = parseLiteral(ref)
  if (lit?.kind === 'color') return lit.color
  throw new Error(`"${ref}" is neither a token id nor a CSS color.`)
}

export function contrast(set: TokenSet, foreground: string, background: string, inputs: Input[]) {
  return inputs.map((input) => {
    const ratio = Math.round(contrastWCAG21(tokenToColor(colorOf(set, foreground, input)), tokenToColor(colorOf(set, background, input))) * 100) / 100
    return { mode: modeLabel(input), ratio, aaText: ratio >= 4.5, aaLargeText: ratio >= 3, aaaText: ratio >= 7 }
  })
}
