# Documentation agent guide

Run commands from the repository root. Read the relevant subject guide and
nearby pages rather than scanning all documentation.

## Editing

- Follow neighboring Markdown/MDX conventions. Preserve frontmatter, heading
  anchors, and relative links when moving or renaming content.
- Keep relative website links within `docs/`. Link to repository source outside
  that tree with absolute GitHub URLs; check published destinations, not only
  local file existence.
- Verify examples and commands against the relevant source and package scripts.
  State their working directory; do not invent a documentation-site build script.

## Generated documentation

- `docs/development/api/` is generated from frontend APIs and doc comments with
  `npm run docs`. Do not hand-edit it or regenerate it for unrelated prose.
- `npm run frontend:build:storybook` generates `docs/development/storybook/`.
  Use it only when the task requires Storybook output, not ordinary page edits.
- See `docs/development/frontend.md` for the API and Storybook workflows.

## Validation

- For prose-only edits, check affected links, anchors, examples, and
  `git diff --check`. Application builds and runtime tests are unnecessary.
- With installed frontend tools on `PATH`, check explicit changed files using
  `prettier --config eslint-config/prettier-config/index.js --check docs/<file>.md`.
  Do not use broad formatting wrappers.
- Run changed example commands when feasible; report any untested commands or
  missing prerequisites instead of claiming they passed.
