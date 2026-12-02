# ESLint config agent guide

This package publishes shared lint and Prettier configuration. Source changes
may affect every JavaScript/TypeScript package in the monorepo.

Run from `eslint-config/`:

- `npm run lint`
- `npm run create`

Do not hand-edit generated `eslint-config/index.js`; edit the source in
`.eslintrc.yml` or `export.js` and use `npm run create`. Review downstream
lint output before committing broad rule changes.
