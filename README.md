# dtcg-mcp

[![npm](https://img.shields.io/npm/v/dtcg-mcp)](https://www.npmjs.com/package/dtcg-mcp) [![dtcg-mcp MCP server](https://glama.ai/mcp/servers/bbabi0901/dtcg-mcp/badges/score.svg)](https://glama.ai/mcp/servers/bbabi0901/dtcg-mcp)

An MCP server that gives coding agents your [W3C DTCG](https://www.designtokens.org/tr/2025.10/format/) design tokens and component rules, and lints the UI code they write for values that should have been tokens.

It reads token files the way [Terrazzo](https://terrazzo.app) does, including [resolver files](https://www.designtokens.org/tr/2025.10/resolver/) with modes such as light and dark. That lets it catch a mistake other linters miss: `background: #ffffff` looks right in light mode, but if `#ffffff` is `color.bg.surface` and that token is `#0b1220` in dark mode, the hard-coded value breaks dark mode. dtcg-mcp reports that as an error and gives the replacement.

```
$ npx -y dtcg-mcp lint src --tokens tokens/ds.resolver.json
src/Card.tsx:3:59  error  hardcoded-color  #ffffff  → 'var(--color-bg-surface)'
  Hard-coded color #ffffff in background. Equals token color.bg.surface. color.bg.surface changes per mode (theme=dark: #0b1220), so the hard-coded value breaks those modes.
src/Card.tsx:4:30  error  deprecated-token  --color-brand-legacy  → --color-text-link
  color.brand.legacy is deprecated: Use {color.text.link} instead.
src/Card.tsx:5:21  warning  hardcoded-dimension  p-[16px]  → p-(--space-4)
  Hard-coded dimension p-[16px] in padding. Equals token space.4.

1 files, 2 errors, 1 warnings
```

## Install

Requires Node 20 or newer. Point `--tokens` at a token file, a folder of token files, or a `*.resolver.json`.

**Claude Code**

```bash
claude mcp add design-tokens -- npx -y dtcg-mcp --tokens ./tokens --rules ./design/rules
```

**Cursor, VS Code, Claude Desktop and other clients** (`mcp.json` or equivalent)

```json
{
  "mcpServers": {
    "design-tokens": {
      "command": "npx",
      "args": ["-y", "dtcg-mcp", "--tokens", "/abs/path/to/tokens", "--rules", "/abs/path/to/rules"]
    }
  }
}
```

**Docker**

```bash
docker build -t dtcg-mcp .
docker run -i --rm -v "$PWD/tokens:/tokens" dtcg-mcp --tokens /tokens
```

Without arguments the image serves the example tokens in [`examples/`](examples).

### Options

| Flag | Env | Meaning |
|---|---|---|
| `--tokens <path>` | `DTCG_TOKENS` | Token file, folder of `.json` token files, or a DTCG `*.resolver.json`. A folder with one resolver file uses that file. |
| `--rules <dir>` | `DTCG_RULES` | Folder of Markdown files named after components (`Button.md`). Optional. |
| `--prefix <p>` | `DTCG_PREFIX` | CSS variable prefix, the same as Terrazzo's CSS plugin `variableName` prefix: `--p-color-bg-surface`. |

## Tools

All tools are read-only and return structured content with an output schema.

| Tool | Use it to | Returns |
|---|---|---|
| `list_tokens` | See which tokens exist before writing UI code. Filter by `type`, id `group`, `tier` (semantic or primitive), mode. | Tokens with resolved value, CSS variable, alias target, description, deprecation; the available modes. |
| `find_token` | Map one literal (`#1b74e9`, `16px`, `1rem`) to a token. | Exact or nearest candidates: semantic tokens first, names that fit the `property` next, and each candidate's value in every mode when it differs. |
| `lint_ui` | Check code you wrote, as a string or as files and folders. | Findings with line, column, severity, message and a replacement (`var(--x)` in CSS, `'var(--x)'` in JS, `p-(--space-4)` for Tailwind). |
| `check_contrast` | Check a text/background pair in every mode at once. | WCAG 2.1 ratio and AA, AA-large and AAA flags per mode. |
| `get_component_rules` | Read a component's usage rules before building it. | The rules Markdown and the current value of every token it mentions. |

### Examples

`find_token` with `{"value": "#fff", "property": "background-color"}`:

```json
{
  "match": "exact",
  "candidates": [
    { "id": "color.bg.surface", "value": "#fff", "cssVar": "--color-bg-surface", "tier": "semantic", "distance": 0,
      "valuesByMode": { "theme=light": "#fff", "theme=dark": "#0b1220" } },
    { "id": "color.gray.0", "value": "#fff", "cssVar": "--color-gray-0", "tier": "primitive", "distance": 0, "valuesByMode": null }
  ]
}
```

`check_contrast` with `{"foreground": "color.text.muted", "background": "color.bg.surface"}`:

```
theme=light: 4.83:1 AA
theme=dark: 3.87:1 AA large only
```

`list_tokens` with `{"group": "color.text", "modifiers": {"theme": "dark"}}` returns the three text colors with their dark values.

## What `lint_ui` checks

| Kind | Severity | Example |
|---|---|---|
| `hardcoded-color` | error if the matching token changes per mode, else warning | `#fff`, `rgb(…)`, `oklch(…)` anywhere in CSS, JSX, HTML or Tailwind `bg-[#fff]` |
| `hardcoded-dimension` | warning | `px` / `rem` in margin, padding, gap, inset, radius and font-size; unitless numbers in JSX style objects; `p-[13px]`, `rounded-[8px]`, `text-[16px]` |
| `deprecated-token` | error | `var(--color-brand-legacy)` when that token has `$deprecated`; the replacement comes from a `{token.id}` in the message |
| `unknown-token` | error | `var(--space-9)` when no token produces it (only for names under one of your top-level token groups) |

Comments, `var()` fallbacks and URL fragments such as `href="#add"` are skipped. Files: `.css .scss .less .html .jsx .tsx .js .ts .vue .svelte .astro`; `node_modules`, `dist`, `build`, `.next` and `coverage` are skipped.

How values are compared: colors by OKLab ΔE (a suggestion needs ΔE ≤ 0.03), lengths in pixels with `1rem = 16px` (a suggestion needs ≤ 2px difference). Deprecated tokens are never suggested.

## CLI for CI

```bash
npx -y dtcg-mcp lint src --tokens tokens/ds.resolver.json [--modifier theme=dark] [--json]
```

Exits 1 when there are errors, 0 otherwise. Warnings do not fail the run.

## Component rules

One Markdown file per component in the `--rules` folder. Write it for people; any token id in the text (`color.text.link`, `{space.4}`) is looked up and returned with its current value, so the agent sees both the rule and the value. See [`examples/rules/Button.md`](examples/rules/Button.md).

## Limits

- The linter is regex based. It does not see values computed at runtime and can flag a hex-like string that is not a color.
- `1rem` is assumed to be 16px.

## Development

```bash
npm install
npm test          # vitest: token loading, matching, lint, and the MCP tools over an in-memory transport
npm run build
node dist/cli.js --tokens examples/tokens
```

## License

MIT
