import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod'
import { lintCode, lintPaths, type Finding } from './lint.ts'
import { contrast, findCandidates, modeLabel, parseLiteral } from './match.ts'
import { listComponents, readRules } from './rules.ts'
import { loadTokens, type TokenSet } from './tokens.ts'

export const VERSION = '0.1.0'

export interface Options {
  /** Token file, folder of token files, or a DTCG *.resolver.json. */
  tokens?: string
  /** Folder of component rule files (Button.md …). */
  rules?: string
  /** CSS variable prefix, as in Terrazzo's CSS plugin. */
  prefix?: string
}

const SETUP =
  'No token file is configured. Start the server with the path to your DTCG tokens, e.g. `npx -y dtcg-mcp --tokens ./tokens` (a token file, a folder of token files, or a *.resolver.json), or set DTCG_TOKENS.'

// ---------- shared schema pieces ----------

const modifiers = z
  .record(z.string(), z.string())
  .optional()
  .describe(
    'Resolver modifier values, e.g. {"theme":"dark"}. Omit to use the resolver defaults. Unknown names or values return an error listing the allowed ones. Ignored when the token source has no resolver.',
  )
const tier = z.enum(['semantic', 'primitive']).describe('"semantic" when the token aliases another token (preferred in UI code), "primitive" when it holds a raw value.')
const cssVar = z.string().describe('CSS custom property name the token compiles to, e.g. "--color-bg-surface".')
const byMode = z
  .record(z.string(), z.string())
  .nullable()
  .describe('Value in each modifier combination (key like "theme=dark"), present only when the value differs between modes; null when it is the same everywhere.')

const tokenOut = z.object({
  id: z.string().describe('Token id (dot path), e.g. "color.bg.surface".'),
  type: z.string().describe('DTCG $type, e.g. "color", "dimension", "fontFamily".'),
  value: z.string().describe('Resolved CSS value in the requested mode.'),
  aliasOf: z.string().nullable().describe('Id of the token this one points to, or null.'),
  tier,
  cssVar,
  description: z.string().nullable().describe('$description from the token file.'),
  deprecated: z.string().nullable().describe('$deprecated message, or null when the token is current.'),
})

const findingOut = z.object({
  file: z.string().nullable().describe('File path, or null when linting a code string.'),
  line: z.number().describe('1-based line.'),
  column: z.number().describe('1-based column of the value.'),
  kind: z
    .enum(['hardcoded-color', 'hardcoded-dimension', 'deprecated-token', 'unknown-token'])
    .describe('hardcoded-*: a literal that should be a token. deprecated-token: var() of a $deprecated token. unknown-token: var() that looks like a token but no token produces it.'),
  severity: z
    .enum(['error', 'warning'])
    .describe('"error" for deprecated or unknown tokens and for literals that equal a token whose value changes per mode (the literal breaks the other modes); otherwise "warning".'),
  property: z.string().nullable().describe('CSS property the value belongs to, when known.'),
  value: z.string().describe('The offending text as written.'),
  message: z.string().describe('What is wrong, in one or two sentences.'),
  suggestion: z
    .object({
      id: z.string().describe('Token to use instead.'),
      cssVar,
      replacement: z.string().describe('Text to put in place of `value`: var(--x) in CSS, \'var(--x)\' in JS, a Tailwind v4 class such as p-(--space-4) for arbitrary values, the new variable name for deprecated-token.'),
      match: z.enum(['exact', 'nearest']).describe('"exact" when the token has the same value; "nearest" when it is close but changes the rendering slightly.'),
    })
    .nullable()
    .describe('Fix to apply, or null when no token is close enough.'),
})

// ---------- helpers ----------

function ok<T extends Record<string, unknown>>(structuredContent: T, text: string) {
  return { content: [{ type: 'text' as const, text }], structuredContent }
}

function fail(e: unknown) {
  return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true }
}

const fmtFinding = (f: Finding) =>
  `${f.file ? f.file + ':' : ''}${f.line}:${f.column} ${f.severity} ${f.kind} ${f.value}${f.suggestion ? ` → ${f.suggestion.replacement}` : ''}\n  ${f.message}`

export function buildServer(opts: Options): McpServer {
  let loading: Promise<TokenSet> | undefined
  const tokens = (): Promise<TokenSet> => {
    if (!opts.tokens) return Promise.reject(new Error(SETUP))
    loading ??= loadTokens(opts.tokens, { prefix: opts.prefix })
    return loading
  }

  const server = new McpServer({ name: 'dtcg-mcp', version: VERSION })
  const annotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false }

  server.registerTool(
    'list_tokens',
    {
      title: 'List design tokens',
      description:
        'List the project\'s design tokens (W3C DTCG) with their resolved values for one mode, filtered by type or id prefix. Call it before writing UI code to learn which tokens exist and what they are named. To map one hard-coded value to a token use find_token instead; to check existing code use lint_ui. Also returns the available resolver modifiers (e.g. theme: light, dark) so you can ask for another mode. Semantic tokens (aliases such as color.text.link) are listed alongside primitives; prefer semantic ones in components.',
      inputSchema: z.object({
        type: z
          .enum(['color', 'dimension', 'fontFamily', 'fontWeight', 'duration', 'cubicBezier', 'number', 'shadow', 'border', 'gradient', 'typography', 'transition', 'strokeStyle'])
          .optional()
          .describe('Only tokens of this DTCG $type.'),
        group: z.string().optional().describe('Only tokens whose id starts with this dot path, e.g. "color.bg" or "space".'),
        tier: tier.optional().describe('Only semantic (alias) or only primitive tokens.'),
        includeDeprecated: z.boolean().optional().describe('Include $deprecated tokens. Default false.'),
        modifiers,
      }),
      outputSchema: z.object({
        mode: z.record(z.string(), z.string()).describe('Modifier values the values were resolved with.'),
        modifiers: z.record(z.string(), z.array(z.string())).describe('Every resolver modifier and its contexts, e.g. {"theme":["light","dark"]}. Empty without a resolver.'),
        count: z.number().describe('Number of tokens returned.'),
        tokens: z.array(tokenOut),
      }),
      annotations,
    },
    async (args) => {
      try {
        const set = await tokens()
        const mode = set.input(args.modifiers)
        const list = set
          .tokens(mode)
          .filter(
            (t) =>
              (!args.type || t.type === args.type) &&
              (!args.group || t.id === args.group || t.id.startsWith(args.group.replace(/\.$/, '') + '.')) &&
              (!args.tier || t.tier === args.tier) &&
              (args.includeDeprecated || !t.deprecated),
          )
          .map(({ raw, ...t }) => t)
        const text =
          `${list.length} tokens (${modeLabel(mode)})\n` +
          list.map((t) => `${t.id} = ${t.value}  ${t.cssVar}${t.aliasOf ? `  → ${t.aliasOf}` : ''}${t.deprecated ? '  [deprecated]' : ''}`).join('\n')
        return ok({ mode, modifiers: set.modifiers, count: list.length, tokens: list }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'find_token',
    {
      title: 'Find the token for a value',
      description:
        'Find the design token that matches one hard-coded CSS value: a color (#1a73e8, rgb(), hsl(), oklch()) or a length (16px, 1rem). Use it while writing code when you are about to type a literal, or to fix a single value lint_ui reported. Colors are compared by perceptual distance (OKLab ΔE), lengths by pixel difference with 1rem = 16px. Exact matches come first, then semantic tokens over primitives, then tokens whose name fits the property (bg for background, space for padding). Each candidate shows its value in every mode when it differs, so you can see whether the token is theme-dependent. Deprecated tokens are never suggested. For a whole file use lint_ui.',
      inputSchema: z.object({
        value: z.string().describe('The literal CSS value, e.g. "#1b74e9", "rgb(26 115 232)", "16px", "1.5rem".'),
        property: z.string().optional().describe('CSS property the value is for, e.g. "background-color" or "padding". Breaks ties toward fitting token names.'),
        limit: z.number().int().min(1).max(10).optional().describe('Number of candidates, 1-10. Default 3.'),
        modifiers,
      }),
      outputSchema: z.object({
        match: z.enum(['exact', 'nearest', 'none']).describe('"exact" when the first candidate has the same value, "nearest" when it is only close, "none" when no token has a comparable type.'),
        candidates: z.array(
          z.object({
            id: z.string().describe('Token id.'),
            value: z.string().describe('Token value in the requested mode.'),
            cssVar,
            tier,
            distance: z.number().describe('OKLab ΔE for colors (0.02 is about one just-noticeable difference) or pixel difference for lengths. 0 means identical.'),
            valuesByMode: byMode,
          }),
        ),
      }),
      annotations,
    },
    async (args) => {
      try {
        const set = await tokens()
        const lit = parseLiteral(args.value)
        if (!lit) throw new Error(`"${args.value}" is not a CSS color or a px/rem length.`)
        const r = findCandidates(set, lit, { input: set.input(args.modifiers), property: args.property, limit: args.limit })
        const text =
          `${r.match} match for ${args.value}\n` +
          r.candidates.map((c) => `${c.id} = ${c.value} (${c.cssVar}, ${c.tier}, distance ${c.distance})${c.valuesByMode ? ' varies by mode: ' + JSON.stringify(c.valuesByMode) : ''}`).join('\n')
        return ok(r, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'lint_ui',
    {
      title: 'Lint UI code for token violations',
      description:
        'Check UI code for values that should be design tokens and return each problem with its location and a ready-to-apply replacement. Run it on code you just wrote or changed, before you finish. Finds hard-coded colors anywhere, hard-coded lengths in spacing, radius and font-size properties (CSS, inline JSX style objects, Tailwind arbitrary values like p-[13px]), var() references to $deprecated tokens, and var() names that look like tokens but do not exist. A literal that equals a token whose value differs between modes (e.g. #ffffff = color.bg.surface in light only) is an error, because it breaks dark mode. Pass either `code` or `paths`. Reads files only; it never edits them. Regex based, so values computed at runtime are not seen.',
      inputSchema: z.object({
        code: z.string().optional().describe('Source text to check. Use with `language`.'),
        language: z
          .enum(['css', 'scss', 'less', 'html', 'jsx', 'tsx', 'js', 'ts', 'vue', 'svelte', 'astro'])
          .optional()
          .describe('Language of `code`. Default css. Decides whether unitless numbers in style objects count as px (jsx, tsx, js, ts).'),
        paths: z
          .array(z.string())
          .optional()
          .describe('Files or folders to check, absolute or relative to the server\'s working directory. Folders are searched for .css .scss .less .html .jsx .tsx .js .ts .vue .svelte .astro, skipping node_modules, dist and build.'),
        modifiers: modifiers.describe('Mode the code is checked against, e.g. {"theme":"light"}. Default: the resolver defaults.'),
      }),
      outputSchema: z.object({
        filesChecked: z.number().describe('Files read; 0 when `code` was given.'),
        errors: z.number().describe('Findings with severity "error".'),
        warnings: z.number().describe('Findings with severity "warning".'),
        truncated: z.boolean().describe('True when the 500-finding cap cut the list; lint fewer files at once.'),
        findings: z.array(findingOut),
      }),
      annotations,
    },
    async (args) => {
      try {
        if (!args.code === !args.paths?.length) throw new Error('Pass exactly one of `code` or `paths`.')
        const set = await tokens()
        const input = set.input(args.modifiers)
        const r = args.code
          ? { filesChecked: 0, findings: lintCode(set, args.code, { language: args.language, input, prefix: opts.prefix }), truncated: false }
          : lintPaths(set, args.paths!, { input, prefix: opts.prefix })
        const errors = r.findings.filter((f) => f.severity === 'error').length
        const summary = { filesChecked: r.filesChecked, errors, warnings: r.findings.length - errors, truncated: r.truncated }
        const text = r.findings.length
          ? `${errors} errors, ${summary.warnings} warnings\n` + r.findings.map(fmtFinding).join('\n')
          : `No token violations${r.filesChecked ? ` in ${r.filesChecked} files` : ''}.`
        return ok({ ...summary, findings: r.findings }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'check_contrast',
    {
      title: 'Check color contrast in every mode',
      description:
        'Compute the WCAG 2.1 contrast ratio of a text color on a background color in every resolver mode at once (light, dark, high-contrast …), since a pair that passes in light can fail in dark. Use it when choosing a text/background pair or reviewing a component. Each side is a color token id or a literal CSS color. Returns the ratio and AA / AA-large / AAA pass flags per mode. It does not look at code; use lint_ui for that.',
      inputSchema: z.object({
        foreground: z.string().describe('Text color: token id such as "color.text.muted", or a CSS color such as "#6b7280".'),
        background: z.string().describe('Background color: token id such as "color.bg.surface", or a CSS color.'),
        modifiers: modifiers.describe('Check only this mode, e.g. {"theme":"dark"}. Omit to check every mode.'),
      }),
      outputSchema: z.object({
        passesAllModes: z.boolean().describe('True when the pair meets AA (4.5:1) in every mode checked.'),
        results: z.array(
          z.object({
            mode: z.string().describe('Modifier values, e.g. "theme=dark", or "default" without a resolver.'),
            ratio: z.number().describe('Contrast ratio, 1 to 21.'),
            aaText: z.boolean().describe('Meets WCAG AA for normal text (4.5:1).'),
            aaLargeText: z.boolean().describe('Meets WCAG AA for large text and UI components (3:1).'),
            aaaText: z.boolean().describe('Meets WCAG AAA for normal text (7:1).'),
          }),
        ),
      }),
      annotations,
    },
    async (args) => {
      try {
        const set = await tokens()
        const inputs = args.modifiers ? [set.input(args.modifiers)] : set.permutations
        const results = contrast(set, args.foreground, args.background, inputs)
        const passesAllModes = results.every((r) => r.aaText)
        const text = results.map((r) => `${r.mode}: ${r.ratio}:1 ${r.aaText ? 'AA' : r.aaLargeText ? 'AA large only' : 'fails AA'}${r.aaaText ? ', AAA' : ''}`).join('\n')
        return ok({ passesAllModes, results }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'get_component_rules',
    {
      title: 'Get component usage rules',
      description:
        'Read the design system\'s usage rules for one component (which variants exist, which tokens to use, what not to do) from the project\'s rules folder, plus the current value of every token the rules mention. Call it before building or changing that component. Without `component` it lists the components that have rules. Returns an error explaining how to configure the folder when none is set. For token values alone use list_tokens.',
      inputSchema: z.object({
        component: z.string().optional().describe('Component name matching a rules file, case-insensitive, e.g. "Button" for Button.md. Omit to list components.'),
        modifiers,
      }),
      outputSchema: z.object({
        components: z.array(z.string()).describe('Every component that has a rules file.'),
        component: z.string().nullable().describe('The component whose rules are returned, or null when listing.'),
        rules: z.string().nullable().describe('The rules file content (Markdown), or null when listing.'),
        tokens: z
          .array(z.object({ id: z.string().describe('Token id mentioned in the rules.'), value: z.string().describe('Its current value.'), cssVar, deprecated: z.string().nullable().describe('$deprecated message, or null.') }))
          .describe('Tokens the rules mention, with current values. Empty when listing.'),
      }),
      annotations,
    },
    async (args) => {
      try {
        if (!opts.rules) throw new Error('No rules folder is configured. Start the server with `--rules <folder>` (or DTCG_RULES) pointing at Markdown files named after components, e.g. rules/Button.md.')
        const components = listComponents(opts.rules)
        if (!args.component) return ok({ components, component: null, rules: null, tokens: [] }, `Components with rules: ${components.join(', ') || 'none'}`)
        const set = await tokens()
        const r = readRules(opts.rules, args.component, set, set.input(args.modifiers))
        const text = r.rules + (r.tokens.length ? '\n\nTokens mentioned:\n' + r.tokens.map((t) => `${t.id} = ${t.value} (${t.cssVar})${t.deprecated ? ' [deprecated]' : ''}`).join('\n') : '')
        return ok({ components, component: r.component, rules: r.rules, tokens: r.tokens }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  return server
}

export function serve(opts: Options): void {
  serveStdio(() => buildServer(opts))
}
