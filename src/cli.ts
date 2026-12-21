#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { lintPaths } from './lint.ts'
import { serve, VERSION } from './mcp.ts'
import { loadTokens } from './tokens.ts'

const HELP = `dtcg-mcp ${VERSION}: W3C DTCG design tokens for coding agents.

Usage
  dtcg-mcp --tokens <path> [--rules <dir>] [--prefix <p>]     start the MCP server (stdio)
  dtcg-mcp lint <files or dirs...> --tokens <path> [--modifier theme=dark] [--json]

Options
  --tokens    token file, folder of token files, or a DTCG *.resolver.json   (env DTCG_TOKENS)
  --rules     folder of component rule files, e.g. rules/Button.md           (env DTCG_RULES)
  --prefix    CSS variable prefix, as in Terrazzo's CSS plugin                (env DTCG_PREFIX)
  --modifier  name=value, repeatable; lint against this mode (default: resolver defaults)

lint exits 1 when it finds errors, 0 otherwise (warnings do not fail).`

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tokens: { type: 'string', default: process.env.DTCG_TOKENS },
      rules: { type: 'string', default: process.env.DTCG_RULES },
      prefix: { type: 'string', default: process.env.DTCG_PREFIX },
      modifier: { type: 'string', multiple: true },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.help) return console.log(HELP), 0
  if (values.version) return console.log(VERSION), 0

  if (positionals[0] !== 'lint') {
    serve({ tokens: values.tokens, rules: values.rules, prefix: values.prefix })
    return -1 // keep running
  }

  if (!values.tokens) throw new Error('lint needs --tokens <path> (or DTCG_TOKENS).')
  const paths = positionals.slice(1)
  if (!paths.length) throw new Error('lint needs at least one file or folder.')
  const input = Object.fromEntries((values.modifier ?? []).map((m) => m.split('=', 2) as [string, string]))
  const set = await loadTokens(values.tokens, { prefix: values.prefix })
  const r = lintPaths(set, paths, { input, prefix: values.prefix })
  const errors = r.findings.filter((f) => f.severity === 'error').length
  if (values.json) console.log(JSON.stringify(r, null, 2))
  else {
    for (const f of r.findings) {
      console.log(`${f.file}:${f.line}:${f.column}  ${f.severity}  ${f.kind}  ${f.value}${f.suggestion ? `  → ${f.suggestion.replacement}` : ''}`)
      console.log(`  ${f.message}`)
    }
    console.log(`\n${r.filesChecked} files, ${errors} errors, ${r.findings.length - errors} warnings${r.truncated ? ' (truncated at 500)' : ''}`)
  }
  return errors ? 1 : 0
}

main().then(
  (code) => code >= 0 && process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(2)
  },
)
