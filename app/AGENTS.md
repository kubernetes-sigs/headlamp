# Desktop app agent guide

The desktop app is Electron. Use `app/package.json`, `app/README.md`, and
`docs/development/app.md` as the source of truth.

## Commands

From the repository root:

- `npm run app:test:unit -- <test-path>`
- `npm run app:tsc`
- `npm run app:lint`
- `npm run app:build:dir`

Omit the test path only for the full unit suite. `npm run app:format` delegates
to the broad frontend formatter; use explicit changed-file paths with the existing
Prettier config for targeted formatting.

Run `npm run app:test:e2e` only for desktop packaging/windowing or flows that
unit tests cannot cover. App tests may install Electron as a pre-step.

## Scope

- Keep Electron main-process behavior in `app/electron/`; do not move web UI
  behavior into the desktop layer.
- Reuse frontend linting/formatting and existing Electron helpers instead of
  adding parallel configuration.
- Treat packaging, manifests, protocol handling, credentials, and backend-token
  handling as security-sensitive. Add focused tests for behavior changes.
- Do not regenerate or commit packaged `dist/` output.
