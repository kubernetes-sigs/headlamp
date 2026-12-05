# Frontend agent guide

The frontend is React/TypeScript. Start with `frontend/package.json` and nearby tests,
then use `docs/development/frontend.md` for workflow details.

## Commands

Run these from the repository root, including commands using `--prefix`.
From `frontend/`, omit `--prefix frontend` for package-local test commands.

- `npm run frontend:tsc`
- `npm run frontend:lint`
- `npm run frontend:build`
- `npm --prefix frontend test -- --run <test-path>`

Use `-t '<test-name>'` to narrow by test name. Reserve `npm run frontend:test`
for full-suite coverage: its global thresholds can fail a focused run even when
all selected tests pass. Both `npm run frontend:lint:fix` and
`npm run frontend:format` rewrite files across the frontend, app, and plugin SDK;
do not use them for targeted formatting. Use the existing ESLint/Prettier config
with explicit changed-file paths instead. Install frontend dependencies with
`npm run frontend:install` only when missing.

For frontend dependency changes, follow the SDK synchronization workflow in
`plugins/AGENTS.md`, including the synchronizer's explicit exclusions.

## Tests and generated output

- Put unit/component tests next to the code or follow the nearest neighboring
  test pattern.
- Storybook snapshots live beside stories. Run
  `npm --prefix frontend test -- --run src/storybook.test.tsx -t '<pattern>'` for a
  focused snapshot check. Only regenerate snapshots affected by an intentional
  UI, story, or test change.
- Storybook stories should use `TestContext` as documented in the frontend guide.
  For meaningful markup or interaction changes, add or update the relevant story
  and a11y coverage.
- Changes to TypeScript public APIs or their doc comments may require
  `npm run docs`; include only task-related `docs/development/api/` output.
- Changes to translatable UI text may require
  `npm run i18n:check`; do not commit unrelated locale churn.

## Kubernetes list state

`useKubeObjectList` can return `items: []` after a LIST failure. Check `error`,
`errors`, and loading state before treating it as a successful empty list.
A `clusterResults` entry can contain partial namespace data alongside errors;
inspect its status rather than assuming entry presence means complete success.
See `frontend/src/lib/k8s/api/v2/useKubeObjectList.ts`.

## Runtime checks

For visual behavior, start `npm run frontend:start` and verify the affected
route at `http://localhost:3000`. For cluster-backed routes, also start
`npm run backend:start`, or use `npm start` at the root to start both. Use focused
Playwright coverage from `e2e-tests/` only when the behavior cannot be covered by
Vitest. Upload needed
screenshots as PR attachments rather than committing image files.
