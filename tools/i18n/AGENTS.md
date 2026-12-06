# i18n tool agent guide

This package is the repository translation CLI. Inspect `package.json`, source
files, and Jest tests before changing extraction or locale copying.

Run from `tools/i18n/`:

- `npm test`
- `npm run test:coverage`

Use `npm run status`, `npm run list`, `npm run extract`, or `npm run copy`
only for the narrow operation the task requests. Locale changes can affect
multiple packages; review the resulting diff and do not commit generated churn
unrelated to the source behavior.
