# @kinvolk/headlamp-plugin

The needed infrastructure for building Headlamp plugins.
Headlamp plugins depend on this package.

See the [Headlamp plugins documentation on the web](https://headlamp.dev/docs/latest/development/plugins/)

This package is published to the npm package index separately from Headlamp.

## Commands

```
headlamp-plugin --help

  headlamp-plugin.js build [package]        Build the plugin, or folder of
                                            plugins. <package> defaults to
                                            current working directory.
  headlamp-plugin.js start                  Watch for changes and build plugin.
  headlamp-plugin.js create <name>          Create a new plugin folder.
  headlamp-plugin.js extract                Copies folders of packages from plug
  <pluginPackages> <outputPlugins>          inPackages/packageName/dist/main.js
                                            to
                                            outputPlugins/packageName/main.js.
  headlamp-plugin.js package [pluginPath]   Creates a tarball of the plugin
  [outputDir]                               package in the format Headlamp
                                            expects.
  headlamp-plugin.js format [package]       format the plugin code with
                                            prettier. <package> defaults to
                                            current working directory. Can also
                                            be a folder of packages.
  headlamp-plugin.js lint [package]         Lint the plugin for coding issues
                                            with eslint. <package> defaults to
                                            current working directory. Can also
                                            be a folder of packages.
  headlamp-plugin.js tsc [package]          Type check the plugin for coding
                                            issues with tsc. <package> defaults
                                            to current working directory. Can
                                            also be a folder of packages.
  headlamp-plugin.js storybook [package]    Start storybook. <package> defaults
                                            to current working directory.
  headlamp-plugin.js storybook-build        Build static storybook. <package>
  [package]                                 defaults to current working
                                            directory. Can also be a folder of
                                            packages.
  headlamp-plugin.js upgrade [package]      Upgrade the plugin to latest
  <skip-package-updates>                    headlamp-plugin; audits, formats,
  <headlamp-plugin-version>                 lints and type checks.<package>
                                            defaults to current working
                                            directory. Can also be a folder of
                                            packages.
  headlamp-plugin.js test [package]         Test. <package> defaults to current
                                            working directory. Can also be a
                                            folder of packages.
  headlamp-plugin.js list                   List installed plugins.
  headlamp-plugin.js install [URL]          Install plugin(s) from a configuration
                                            file or a plugin Artifact Hub URL.
                                            Options:
                                                  --version          Show version number
                                              -c, --config           Path to plugin configuration file
                                                  --folderName       Name of the folder to install the plugin
                                                  --headlampVersion  Version of headlamp to install the plugin
                                              -q, --quiet            Do not print logs
                                              -w, --watch            Watch config file for changes and automatically
                                                                    reinstall plugins
  headlamp-plugin.js update [pluginName]    Update the plugin to the latest version.
  headlamp-plugin.js uninstall [pluginName] Uninstall the plugin.
```

## TypeScript versions

The default plugin compiler remains TypeScript 5.6.2. Plugin projects can opt into
stable TypeScript 7 for type-checking while retaining a compatible legacy compiler
API for linting, Storybook, and i18n extraction. See the
[TypeScript setup and limitations](../../docs/development/plugins/getting-started.md#typescript-versions).
Do not globally override `typescript` to version 7.

The shared plugin configuration includes ES2022, DOM, and DOM.Iterable type
libraries, so APIs such as `Array.prototype.at()` and iterable DOM collections
do not need a plugin-specific `lib` override. The JavaScript emit target remains
ES2017; these type libraries do not provide runtime polyfills.

## Test configuration and options

Configure tests in `package.json` under `headlamp.test`, with generic
headlamp-plugin SDK CLI overrides. The headlamp-plugin SDK always excludes
`node_modules` and `.git`.

See [Testing Plugins](../../docs/development/plugins/building.md#testing-plugins)
for the configuration schema, commands, upgrade behavior, and portability
guidance.

## Template for installing plugins from a configuration file

plugins.yaml:

```yaml
plugins:
  - name: my-plugin
    source: https://artifacthub.io/packages/headlamp/test-123/my-plugin
    version: 1.0.0
  - name: another-plugin
    source: https://artifacthub.io/packages/headlamp/test-123/another-plugin
    dependencies:
      - my-plugin
installOptions:
  parallel: true
  maxConcurrent: 3
```

## Development notes

### Generate types

`@kinvolk/headlamp-plugin` ships type declarations from the `frontend` module.
To generate the declarations, run `npm run build`.

### How to test local changes to headlamp-plugin

Developing headlamp-plugin itself? Want to test your changes?

#### Integration tests

See test-headlamp-plugin.js for some basic integration tests.

See test-headlamp-plugin-published.js for testing published packages.

Run the fast compiler-selection and upgrade-policy tests with:

```bash
npm run test:typescript
```

Run the SDK-owned tooling tests and per-scope statement coverage with:

```bash
npm run test:tooling
npm run test:coverage
```

The coverage command includes the existing compiler-selection and upgrade tests.
The existing `test-headlamp-plugin.js` CI harness runs this command before its
packed-consumer checks, retaining the separate Storybook mock contracts. Test
files run sequentially to bound compiler/subprocess load without extending their
individual timeouts.
It requires **at least 80% statement coverage independently** for:

- CLI code in `bin/headlamp-plugin.js` and `bin/typescript.js`.
- The shipped Vite, i18next and Storybook configuration, including the TSX preview.
- The JavaScript build-maintenance scripts and dependency synchronization.

The exact file inventory is maintained in `test/helpers/coverage-scopes.cjs`.
Unvisited files stay in the denominator. Copied frontend code, generated output,
test harnesses, shipped test mocks, consumer templates and the generated MSW worker
are not counted as production SDK tooling. The six TypeScript facade modules only
reexport frontend bindings and contain no executable statements. The shell
dependency-install wrapper is outside the JavaScript statement metric.

Reports are written to `coverage/index.html`, `coverage/coverage-final.json`,
`coverage/coverage-summary.json` and `coverage/scopes.json`. The command deletes
its previous `coverage/` output before running and exits unsuccessfully if tests
fail or any scope is below 80%, using the exact counters rather than a rounded
percentage.

These are offline behavior tests. They exercise real fixture files and CLI parsing;
external npm/git/compiler/bundler operations are controlled at their API boundary
to test failures and upgrade/watch decisions without changing installed packages,
global npm links or user data. A separate real-process scenario verifies offline
creation, extraction, packaging and archive checksums. CJS/ESM/TSX configuration is
instrumented before the test-only module transformation so counters refer to the
original source, and CLI child processes inherit collection.

Collection-build regressions also run the real CLI and Vite against two distinct
packages and verify each package's own bundle and Brotli output. Collection builds
run sequentially because compilation temporarily changes the working directory.

This command does not replace the real packed-consumer integration and TypeScript
compatibility matrices described below, or the Storybook mock contracts. Those
remain separate validation of the actual external tools.

After building and packing the local tooling, run the standalone compatibility
matrix (Node 24/npm 11) with:

```bash
npm run build
npm pack
npm run test:typescript:compatibility -- ./kinvolk-headlamp-plugin-0.15.0-alpha.2.tgz
```

Use the tarball filename produced by `npm pack` for the current version. The matrix
uses clean packed consumers, checks the TypeScript 5 baseline and TypeScript 7
opt-in, and exercises lint, type-checking, tests, builds, Storybook, i18n, and
upgrades. It needs registry access, including for the normal upgrade's audit step.
It is intentionally separate from the default integration harness because it
performs multiple full installations.

#### linking to use local version of headlamp-plugin

Use your changes inside a plugin with an npm feature called linking:

1. Run `npm link` within the src/plugins/headlamp-plugins folder.
2. Create the plugin with link: `npx --yes @kinvolk/headlamp-plugin create myplugin --link`
3. Develop your plugin using your local headlamp-plugin changes.

This internally does a `npm link @kinvolk/headlamp-plugin`, so the development
version is linked rather than using a released version from npm.

Why is this needed? Whilst npx uses linked packages by default,
npm install requires that you first use `npm link packageName`. See the
[npm link docs](https://docs.npmjs.com/cli/v7/commands/npm-link)
for more info on npm link.

##### Testing "headlamp-plugin create" changes

For the "create" command npx and linking doesn't work. Instead, for this one command,
you can call the script directly.

```bash
cd plugins/headlamp-plugin
node ./bin/headlamp-plugin.js create myplugin --link
```

### Storybook and test tooling

The toolkit uses Storybook 10 and Vitest 5. Storybook configuration must use ESM;
the shared configuration is `config/.storybook/main.mjs`. Existing custom
CommonJS Storybook configurations must be migrated when upgrading.

Plugin development requires Node 22.12 or newer supported by Vitest 5.
Istanbul coverage's Babel dependencies require Node 22.18 or newer on the
Node 22 line, or Node 24.11 or newer on the Node 24 line.

Use `headlamp-plugin upgrade` to refresh template-managed scripts, TypeScript
files, lint configuration, and overrides, including Vitest/coverage and the
`webpack-dev-middleware` override (`^7.4.6`). npm does not apply the toolkit's
overrides when it is installed as a dependency. Review any separately declared
tooling dependencies and custom Storybook configuration for compatibility.

The overrides also replace `html-minifier-terser` with an empty package, and the
shared Storybook configuration turns off HTML minification to match. A custom
configuration that doesn't call the shared `webpackFinal` must set
`minify: false` on `HtmlWebpackPlugin` itself, or Storybook fails to build.

### Keep the dependencies in sync with the frontend/

Run `npm run update-dependencies` so the packages are kept up to date with there.

A lot of the packages are shared between the two, but some are not. See
dependencies-sync.js for lists of dependencies which are shared/not-shared.
You may need to update these lists when adding/removing packages.

Storybook versions intentionally differ from the frontend until its separate
Storybook 10 migration is complete.

Run `npm run check-dependencies` to see if frontend/package.json and
headlamp-plugin/package.json are synced. This is run in CI to make sure when dependencies
are changed, they are synced appropriately.

### Upgrading to an alpha release

Commit or back up your plugin first. The upgrade command replaces template-managed
configuration, regenerates `node_modules` and the lockfile, runs `npm audit fix`,
and formats, lints, and type-checks the plugin. Review the resulting diff;
custom Storybook configuration and your Node installation are not migrated.

After publication, upgrade to a specific prerelease with:

```bash
npx @kinvolk/headlamp-plugin@0.15.0-alpha.2 upgrade --headlamp-plugin-version=0.15.0-alpha.2 your-plugin-folder
```

Or explicitly opt in to whichever prerelease is currently tagged `alpha`:

```bash
npx @kinvolk/headlamp-plugin@alpha upgrade --headlamp-plugin-version=alpha your-plugin-folder
```

### Making an alpha release of headlamp-plugin

Bump the version for a new alpha release without creating an unsigned local Git
tag (the signed release tag is pushed after the version bump merges to `main`):

```bash
cd plugins/headlamp-plugin
npm version preminor --preid=alpha --no-git-tag-version
# or for subsequent prereleases:
npm version prerelease --preid=alpha --no-git-tag-version
npm run copy-package-lock
```

Merge the version bump PR into `main`, then:

- Stage the signed, SLSA-attested GitHub Release draft using
  [Staging signed GitHub Releases for `headlamp-plugin` and `pluginctl`](#staging-signed-github-releases-for-headlamp-plugin-and-pluginctl)
  below. Do not manually upload locally packed `.tgz` files to GitHub Releases.
- Publish to npm using
  [Preparing trusted SDK publication](#preparing-trusted-sdk-publication) below
  with `npm_tag: alpha` (or, until trusted publishing is enabled on npm, publish
  manually with `npm publish <tarball> --tag alpha`). If you omit `--tag`, npm
  uses the `latest` dist-tag.

### Preparing trusted SDK publication

The manually dispatched **Publish plugin SDK** workflow is intended for
maintainer-approved publication with npm trusted publishing. It does not run
on pushes, pull requests, or GitHub releases. Do not dispatch it until the
repository and npm package owners have completed the setup below.

1. Configure the GitHub environment `npm-plugin-sdk` with required reviewers
   and a deployment-branch restriction allowing only `main`. Ensure review is
   required before deployment; creating an environment alone does not add
   approval protection. These are repository-admin settings, not protections
   created by the workflow itself.
2. In the npm package's **Trusted Publisher** settings, authorize the
   `kubernetes-sigs/headlamp` repository, workflow
   `publish-headlamp-plugin.yml`, and environment `npm-plugin-sdk` for direct
   publication. This requires npm package-owner access.
3. Use a GitHub-hosted runner and npm 11.5.1+/Node 22.14+ as required by
   [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
   The workflow uses the npm bundled with Node 24 instead of installing one,
   and stops if that npm is older than 11.5.1, or 11.12.0 for the
   verification job, which needs `npm audit signatures --include-attestations`.
   It does not use a stored npm token. Do not add a token fallback.
4. Commit the intended SDK version and lockfile updates through normal review.
   Dispatch the workflow from `main` with that exact version and an explicit
   npm tag: `alpha` for prereleases, `latest` for stable releases.
   The workflow checks canonical npm metadata before building the SDK and
   refuses an already-published version or backward movement of that tag.
5. Review the source commit, version, npm tag, packed file list and integrity
   in the build summary before approving the protected publish job. The build
   job has no OIDC publishing permission; the publish job installs nothing and
   runs no lifecycle scripts before publishing the verified artifact.

The workflow builds and tests the SDK, packs it once, tests the packed tarball
with the existing compatibility matrix, and passes those exact bytes to the
protected publish job. The publish job verifies SHA-512 integrity before
`npm publish --provenance --ignore-scripts`. npm trusted publishing establishes
the package-to-workflow authorization; adding workflow YAML does not configure
that relationship on npm.

The integrity check binds the publish job to the build output; it does not
prove that a compromised build or dependency produced benign bytes. The SDK
build also bundles examples from another repository using the existing build
scripts. Review the build inputs and output rather than treating provenance as
a guarantee of package safety.

After publication, the separate `verify` job checks canonical npm metadata for
matching integrity, distribution tag and provenance, then runs
`npm audit signatures --json --include-attestations` in an isolated installation
with lifecycle scripts disabled. It additionally checks the verified SDK's
SLSA source repository, workflow, branch and commit against the dispatch.
A failure does not unpublish the package. Inspect the error and rerun only the
failed verification job after registry propagation, rather than rerunning the
publisher or republishing the same version. Dependency signature failures also
fail verification and must be investigated, not silently ignored.
Use GitHub Actions' **Re-run failed jobs** for verification failures; a fresh
dispatch is a new publication attempt, not a verification retry.

Use the next authorized prerelease to validate the real npm authorization and
consumer-verification path before relying on this workflow for a stable
release. A GitHub-only sandbox signature test cannot establish npm package
ownership or npm provenance for `@kinvolk/headlamp-plugin`. Mirrored registries
may omit signature or attestation metadata; canonical verification requires
access to `https://registry.npmjs.org`.

### Staging signed GitHub Releases for `headlamp-plugin` and `pluginctl`

Do not manually upload locally packed unsigned `.tgz` files to GitHub Releases.
After merging the version bump to `main`:

1. Run the launcher script from the repository root (pass `upstream` if your
   `origin` is a fork):

   ```bash
   node .github/scripts/start-package-release.js headlamp-plugin [remote]
   # or for pluginctl:
   node .github/scripts/start-package-release.js pluginctl [remote]
   ```

   This fetches `main`, creates and pushes the signed annotated tag, confirms
   GitHub signature verification, creates a user-authored draft GitHub Release,
   and dispatches **Prepare signed package release**
   (`.github/workflows/prepare-package-release.yml`) pinned with
   `expected_source`.

2. Review the staged draft GitHub Release (containing the `.tgz`,
   `.tgz.sigstore.json`, and `.tgz.intoto.jsonl` attachments) and publish it.

## Relationship with @headlamp-k8s/pluginctl

`headlamp-plugin` is built on top of `pluginctl` and provides a superset of its functionality. While `pluginctl` focuses solely on plugin management operations, `headlamp-plugin` adds comprehensive development tooling:

- Plugin creation and scaffolding
- Development server with hot reloading
- Build and packaging tools
- Testing infrastructure with Storybook
- Code quality tools (linting, formatting, TypeScript)
- All plugin management features from pluginctl

Choose `headlamp-plugin` if you're developing plugins and need the full development toolchain, or `pluginctl` if you only need plugin management features.

## Lazy plugin routes

For a page with dependencies that are only needed when it is visited, declare a separate default-exported React component in the plugin's `package.json`.

```json
{
  "headlamp": {
    "lazyRoutes": {
      "details": "src/Details.tsx"
    }
  }
}
```

Register it from `src/index.tsx`:

```tsx
import { registerLazyRoute } from '@kinvolk/headlamp-plugin/lib';

registerLazyRoute({ path: '/example-details', sidebar: null }, 'details');
```

Run `headlamp-plugin build` and install the resulting plugin as usual. The route bundle is requested on the first visit. Keep route-only dependencies out of the main entry point to defer loading them. Route components have the public plugin APIs. Desktop capabilities granted to the main entry are scoped to that entry.
