import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineConfig, parse, type Resolver, type TokenNormalized, type TokenNormalizedSet } from '@terrazzo/parser'
import { makeCSSVar, transformCSSValue } from '@terrazzo/token-tools/css'

export type Input = Record<string, string>

export interface Token {
  id: string
  type: string
  /** CSS value with aliases resolved, as Terrazzo's CSS plugin would print it. */
  value: string
  aliasOf: string | null
  tier: 'semantic' | 'primitive'
  cssVar: string
  description: string | null
  deprecated: string | null
  /** Normalized DTCG token, for matching. */
  raw: TokenNormalized
}

export interface TokenSet {
  source: string
  /** Modifier name → its contexts, e.g. { theme: ['light', 'dark'] }. Empty without a resolver. */
  modifiers: Record<string, string[]>
  defaults: Input
  /** Every valid modifier combination. [{}] when there are no modifiers. */
  permutations: Input[]
  /** Fill defaults and validate. Throws with the allowed values on a bad input. */
  input(partial?: Input): Input
  tokens(input?: Input): Token[]
  get(id: string, input?: Input): Token | undefined
  byCssVar(name: string): Token | undefined
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])

function jsonFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : jsonFiles(p)
    return e.name.endsWith('.json') && e.name !== 'package.json' ? [p] : []
  })
}

/** A resolver file is used alone; otherwise every JSON file under the path is merged. */
function sourceFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path]
  const files = jsonFiles(path)
  const resolvers = files.filter((f) => f.endsWith('.resolver.json'))
  if (resolvers.length > 1) throw new Error(`Found ${resolvers.length} resolver files under ${path}; pass one of them directly: ${resolvers.join(', ')}`)
  if (resolvers.length === 1) return resolvers
  if (!files.length) throw new Error(`No .json token files under ${path}`)
  return files
}

function cssValue(token: TokenNormalized, tokensSet: TokenNormalizedSet, permutation: Input): string {
  // Strip alias info so Terrazzo prints the resolved value instead of var(--alias).
  const plain = { ...token, aliasOf: undefined, aliasChain: undefined, partialAliasOf: undefined } as TokenNormalized
  const v = transformCSSValue(plain, { tokensSet, permutation, color: { legacyHex: true } })
  return typeof v === 'string' ? v : Object.entries(v).map(([k, x]) => `${k}: ${x}`).join('; ')
}

export async function loadTokens(path: string, opts: { prefix?: string } = {}): Promise<TokenSet> {
  const abs = resolve(path)
  const files = sourceFiles(abs)
  const config = defineConfig({ tokens: files, lint: { rules: {} } }, { cwd: pathToFileURL(abs + '/') })
  const sources = files.map((f) => ({ filename: pathToFileURL(f), src: readFileSync(f, 'utf8') }))
  const { resolver } = (await parse(sources, { config })) as { resolver: Resolver }

  const permutations: Input[] = resolver.listPermutations?.() ?? [resolver.inputDefault]
  const modifiers: Record<string, string[]> = {}
  for (const p of permutations) for (const [k, v] of Object.entries(p)) (modifiers[k] ??= []).includes(v) || modifiers[k].push(v)
  // Terrazzo adds a placeholder "tzMode" modifier ("." only) to plain token files; it is not a real mode.
  for (const [k, v] of Object.entries(modifiers)) if (v.length === 1 && v[0] === '.') delete modifiers[k]

  const cache = new Map<string, Map<string, Token>>()
  const varIndex = new Map<string, Token>()

  const input = (partial: Input = {}): Input => {
    for (const [k, v] of Object.entries(partial)) {
      if (!modifiers[k] && v === '.') continue
      if (!modifiers[k]) throw new Error(`Unknown modifier "${k}". Available: ${Object.keys(modifiers).join(', ') || 'none (no resolver file)'}`)
      if (!modifiers[k].includes(v)) throw new Error(`Unknown ${k} "${v}". Available: ${modifiers[k].join(', ')}`)
    }
    return { ...resolver.inputDefault, ...partial }
  }

  const map = (partial?: Input): Map<string, Token> => {
    const full = input(partial)
    const key = JSON.stringify(Object.entries(full).sort())
    let m = cache.get(key)
    if (m) return m
    const set = resolver.apply(full)
    m = new Map()
    for (const [id, t] of Object.entries(set)) {
      const token: Token = {
        id,
        type: t.$type,
        value: cssValue(t, set, full),
        aliasOf: t.aliasOf ?? null,
        tier: t.aliasOf ? 'semantic' : 'primitive',
        cssVar: makeCSSVar(id, { prefix: opts.prefix }),
        description: t.$description ?? null,
        deprecated: t.$deprecated === undefined || t.$deprecated === false ? null : t.$deprecated === true ? 'Deprecated.' : String(t.$deprecated),
        raw: t,
      }
      m.set(id, token)
      if (!varIndex.has(token.cssVar)) varIndex.set(token.cssVar, token)
    }
    cache.set(key, m)
    return m
  }
  for (const p of permutations) map(p) // fill the var index from every mode

  return {
    source: abs,
    modifiers,
    defaults: { ...resolver.inputDefault },
    permutations,
    input,
    tokens: (i) => [...map(i).values()],
    get: (id, i) => map(i).get(id),
    byCssVar: (name) => varIndex.get(name),
  }
}
