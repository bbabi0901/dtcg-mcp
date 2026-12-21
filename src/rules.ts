import { readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import type { Input, TokenSet } from './tokens.ts'

/** Component names that have a rules file: Button.md → "Button". */
export function listComponents(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => ['.md', '.mdx'].includes(extname(f)))
    .map((f) => basename(f, extname(f)))
    .sort()
}

export function readRules(dir: string, component: string, set: TokenSet, input?: Input) {
  const names = listComponents(dir)
  const name = names.find((n) => n.toLowerCase() === component.toLowerCase())
  if (!name) throw new Error(`No rules for "${component}". Components with rules: ${names.join(', ') || 'none'}.`)
  const file = readdirSync(dir).find((f) => basename(f, extname(f)) === name)!
  const rules = readFileSync(join(dir, file), 'utf8')
  // Token ids mentioned anywhere in the text, e.g. `color.bg.surface` or {space.4}.
  const ids = new Set(rules.match(/[a-zA-Z][\w-]*(?:\.[\w-]+)+/g) ?? [])
  const tokens = [...ids].flatMap((id) => {
    const t = set.get(id, input)
    return t ? [{ id: t.id, value: t.value, cssVar: t.cssVar, deprecated: t.deprecated }] : []
  })
  return { component: name, file: join(dir, file), rules, tokens }
}
