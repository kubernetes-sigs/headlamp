# Plugin agent guide

This tree contains the plugin SDK/toolchain, example plugins, and generated
plugin templates. Consult the nearest package's `package.json` before running a
command; these packages do not all expose the same scripts.

## Example plugins

For a package under `plugins/examples/<name>/`, run its local scripts:

- `npm run tsc`
- `npm run lint`
- `CI=true npm run test` only when the package has relevant test files
- `npm run build`

Run them from that package directory. The test wrapper launches Vitest; `CI=true`
prevents watch mode. A testless example is not validated by running an empty
suite; add a focused regression test when changing testable behavior.
Preserve each example's existing `AGENTS.md`; these guides also ship with examples.
Reuse the other examples for established
registration, Kubernetes resource, map, table, settings, and Storybook patterns.
Keep each example small and focused.

## Plugin SDK and tooling

For `plugins/headlamp-plugin/`, use the scripts in that package:

- `npm run test:tooling`, `npm run test:upgrade`, or
  `npm run test:typescript` for the affected tooling.
- `npm run test:storybook-mocks` for SDK storybook mocks.
- `npm run build` only when validating bundled frontend sources or package
  output.
- `npm run plugins:test` from the repository root for broad cross-package
  changes.

Frontend runtime and dev dependencies feed the SDK, except exclusions in
`plugins/headlamp-plugin/dependencies-sync.js`. From `plugins/headlamp-plugin/`,
use `npm run check-dependencies` to detect drift and `npm run update-dependencies`
to update the SDK manifest and consumer lockfiles. Review the outputs together
rather than hand-editing only one side.

## Shipped agent guidance

`plugins/headlamp-plugin/template/AGENTS.md` is copied into new plugins.
`plugins/headlamp-plugin/template-agents/AGENTS.md` belongs to the opt-in agent harness. Keep both
accurate, but do not duplicate changes between them when their workflows differ.
Update the relevant template tests when changing scaffolded content.

At runtime, plugins must import runtime values from externalized
`@kinvolk/headlamp-plugin/lib` entry points. A successful typecheck/build does
not prove a new value import loads correctly; perform a live-load check when
runtime imports or registrations change.

Plugins receive cluster data through Headlamp's backend proxy and SDK helpers;
they must not call the Kubernetes API directly.
