# Changelog

## 0.1.0 (2026-12-21)

- Tools: `list_tokens`, `find_token`, `lint_ui`, `check_contrast`, `get_component_rules`.
- Reads DTCG token files and DTCG 2025.10 resolver files through `@terrazzo/parser`.
- `lint_ui` reports hard-coded colors and lengths, `$deprecated` and unknown token references, and marks literals that only match a token in the current mode as errors.
- `dtcg-mcp lint` CLI for CI.
