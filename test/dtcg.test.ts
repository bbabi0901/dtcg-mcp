import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { lintCode, lintPaths } from '../src/lint.ts'
import { contrast, findCandidates, parseLiteral } from '../src/match.ts'
import { buildServer, type Options } from '../src/mcp.ts'
import { loadTokens, type TokenSet } from '../src/tokens.ts'

const ex = (p: string) => fileURLToPath(new URL(`../examples/${p}`, import.meta.url))
const RESOLVER = ex('tokens/ds.resolver.json')

let set: TokenSet
beforeAll(async () => {
  set = await loadTokens(RESOLVER)
})

describe('loadTokens', () => {
  it('reads resolver modifiers and resolves aliases per mode', () => {
    expect(set.modifiers).toEqual({ theme: ['light', 'dark'] })
    expect(set.defaults).toEqual({ theme: 'light' })
    expect(set.get('color.bg.surface')).toMatchObject({ value: '#fff', aliasOf: 'color.gray.0', tier: 'semantic', cssVar: '--color-bg-surface' })
    expect(set.get('color.bg.surface', { theme: 'dark' })?.value).toBe('#0b1220')
    expect(set.get('space.4')).toMatchObject({ value: '16px', tier: 'primitive' })
    expect(set.get('color.brand.legacy')?.deprecated).toBe('Use {color.text.link} instead.')
  })

  it('rejects unknown modifiers with the allowed values', () => {
    expect(() => set.input({ theme: 'sepia' })).toThrow(/Available: light, dark/)
    expect(() => set.input({ density: 'compact' })).toThrow(/Unknown modifier "density"/)
  })

  it('loads a plain token file without a resolver, with a prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtcg-'))
    writeFileSync(join(dir, 'tokens.json'), JSON.stringify({ space: { $type: 'dimension', sm: { $value: { value: 4, unit: 'px' } } } }))
    const plain = await loadTokens(dir, { prefix: 'ds' })
    expect(plain.modifiers).toEqual({})
    expect(plain.get('space.sm')).toMatchObject({ value: '4px', cssVar: '--ds-space-sm' })
  })
})

describe('findCandidates', () => {
  it('prefers an exact semantic token that fits the property', () => {
    const r = findCandidates(set, parseLiteral('#fff')!, { property: 'background-color' })
    expect(r.match).toBe('exact')
    expect(r.candidates[0].id).toBe('color.bg.surface')
    expect(r.candidates[0].valuesByMode).toEqual({ 'theme=light': '#fff', 'theme=dark': '#0b1220' })
  })

  it('returns the nearest color by OKLab distance and never a deprecated token', () => {
    const r = findCandidates(set, parseLiteral('#0d52b0')!, { limit: 5 })
    expect(r.match).toBe('nearest')
    expect(r.candidates[0].id).toBe('color.blue.700')
    expect(r.candidates.map((c) => c.id)).not.toContain('color.brand.legacy')
  })

  it('compares lengths in px with 1rem = 16px', () => {
    expect(findCandidates(set, parseLiteral('1rem')!, { property: 'padding' }).candidates[0].id).toBe('space.4')
    const near = findCandidates(set, parseLiteral('15px')!, { property: 'padding' })
    expect(near.match).toBe('nearest')
    expect(near.candidates[0]).toMatchObject({ id: 'space.4', distance: 1 })
  })
})

describe('lintCode', () => {
  it('flags CSS literals, theme-dependent matches, deprecated and unknown tokens', () => {
    const css = [
      '.card {',
      '  background: #ffffff; /* #000 in a comment is ignored */',
      '  padding: 16px 13px;',
      '  color: var(--color-brand-legacy);',
      '  margin: var(--space-9, 4px);',
      '  border-color: var(--my-local-var);',
      '}',
    ].join('\n')
    const f = lintCode(set, css)
    expect(f.map((x) => [x.line, x.kind, x.value, x.severity, x.suggestion?.replacement ?? null])).toEqual([
      [2, 'hardcoded-color', '#ffffff', 'error', 'var(--color-bg-surface)'],
      [3, 'hardcoded-dimension', '16px', 'warning', 'var(--space-4)'],
      [3, 'hardcoded-dimension', '13px', 'warning', null],
      [4, 'deprecated-token', '--color-brand-legacy', 'error', '--color-text-link'],
      [5, 'unknown-token', '--space-9', 'error', null],
    ])
  })

  it('handles JSX style objects, Tailwind arbitrary values and URL fragments', () => {
    const tsx = `<div style={{ padding: 16, borderRadius: '8px', color: "#1a73e8" }} className="md:bg-[#f3f4f6] text-[16px]"><a href="#add" /></div>`
    const f = lintCode(set, tsx, { language: 'tsx' })
    expect(f.map((x) => [x.property, x.value, x.suggestion?.replacement])).toEqual([
      ['padding', '16', "'var(--space-4)'"],
      ['border-radius', '8px', "'var(--radius-md)'"],
      ['color', '#1a73e8', "'var(--color-text-link)'"],
      ['background-color', 'md:bg-[#f3f4f6]', 'md:bg-(--color-bg-muted)'],
      ['font-size', 'text-[16px]', 'text-(length:--font-size-body)'],
    ])
  })

  it('checks against the requested mode', () => {
    // #0b1220 is color.bg.surface only in dark mode.
    expect(lintCode(set, 'a { background: #0b1220 }', { input: { theme: 'dark' } })[0].suggestion?.id).toBe('color.bg.surface')
    expect(lintCode(set, 'a { background: #0b1220 }')[0].suggestion?.id).toBe('color.gray.950')
  })

  it('walks folders and skips node_modules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtcg-lint-'))
    writeFileSync(join(dir, 'a.css'), 'a { color: #6b7280 }')
    writeFileSync(join(dir, 'notes.txt'), 'color: #6b7280')
    const r = lintPaths(set, [dir])
    expect(r.filesChecked).toBe(1)
    expect(r.findings[0]).toMatchObject({ file: join(dir, 'a.css'), suggestion: { id: 'color.text.muted' } })
  })
})

describe('contrast', () => {
  it('reports every mode', () => {
    const r = contrast(set, 'color.text.muted', 'color.bg.surface', set.permutations)
    expect(r.map((x) => x.mode)).toEqual(['theme=light', 'theme=dark'])
    expect(r[0]).toMatchObject({ ratio: 4.83, aaText: true })
    expect(r[1]).toMatchObject({ aaText: false, aaLargeText: true })
  })
})

async function connect(opts: Options) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildServer(opts).connect(a)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
  return client
}

describe('MCP server', () => {
  it('declares five read-only tools with output schemas and described params', async () => {
    const client = await connect({ tokens: RESOLVER, rules: ex('rules') })
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['list_tokens', 'find_token', 'lint_ui', 'check_contrast', 'get_component_rules'])
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true)
      expect(t.outputSchema).toBeTruthy()
      for (const p of Object.values((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) expect(p.description).toBeTruthy()
    }
  })

  it('answers each tool with structured content', async () => {
    const client = await connect({ tokens: RESOLVER, rules: ex('rules') })
    const list = await client.callTool({ name: 'list_tokens', arguments: { group: 'color.text', modifiers: { theme: 'dark' } } })
    expect(list.structuredContent).toMatchObject({ mode: { theme: 'dark' }, count: 3 })

    const find = await client.callTool({ name: 'find_token', arguments: { value: '#fff', property: 'background' } })
    const fsc = find.structuredContent as { match: string; candidates: { id: string }[] }
    expect([fsc.match, fsc.candidates[0].id]).toEqual(['exact', 'color.bg.surface'])

    const lint = await client.callTool({ name: 'lint_ui', arguments: { code: '.a{color:#1a73e8}' } })
    expect(lint.structuredContent).toMatchObject({ errors: 0, warnings: 1 })

    const cc = await client.callTool({ name: 'check_contrast', arguments: { foreground: 'color.text.muted', background: 'color.bg.surface' } })
    expect(cc.structuredContent).toMatchObject({ passesAllModes: false })

    const rules = await client.callTool({ name: 'get_component_rules', arguments: { component: 'button' } })
    const sc = rules.structuredContent as { component: string; tokens: { id: string; deprecated: string | null }[] }
    expect(sc.component).toBe('Button')
    expect(sc.tokens.map((t) => t.id)).toEqual(['color.text.link', 'color.bg.surface', 'space.4', 'space.2', 'radius.md', 'color.brand.legacy'])
  })

  it('returns tool errors that say how to fix them', async () => {
    const client = await connect({})
    const r = await client.callTool({ name: 'list_tokens', arguments: {} })
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.content)).toMatch(/--tokens/)

    const c2 = await connect({ tokens: RESOLVER })
    const bad = await c2.callTool({ name: 'find_token', arguments: { value: 'banana' } })
    expect(bad.isError).toBe(true)
    const both = await c2.callTool({ name: 'lint_ui', arguments: {} })
    expect(JSON.stringify(both.content)).toMatch(/exactly one of `code` or `paths`/)
  })
})
