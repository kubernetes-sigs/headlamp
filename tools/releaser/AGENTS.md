# Releaser agent guide

This package is a TypeScript CLI that performs release, tagging, publishing,
and GitHub Actions operations. It is security-sensitive and state-changing.

Run from `tools/releaser/`:

- `npm test`
- `npm run build`

If a selected check fails because dependencies are missing, run `npm ci`, then
rerun it. Do not install dependencies as an unconditional validation step.

Read the package's README and `src/` tests before changing commands or Git
operations. Add or update the nearest unit test for argument parsing, Git
operations, GitHub API behavior, or publish validation.

Do not run `publish`, `tag`, `start`, or `ci` against real remotes/releases
unless the task explicitly requests and authorizes that operation. Preserve
signature, provenance, and irreversible-publish safeguards.
