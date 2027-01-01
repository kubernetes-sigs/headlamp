# @headlamp-k8s/pluginctl

A lightweight CLI tool for managing Headlamp plugins.

## Purpose

This package provides a minimal, focused tool for managing Headlamp plugins. It's ideal for:

- Installing plugins from ArtifactHub
- Managing plugin configurations
- Performing bulk plugin operations via configuration files

## Usage

```bash
pluginctl.js <command>

Commands:
  pluginctl.js extract <pluginPackages>     Copies folders of packages from plug
  <outputPlugins>                           inPackages/packageName/dist/main.js
                                            to
                                            outputPlugins/packageName/main.js.
  pluginctl.js package [pluginPath]         Creates a tarball of the plugin
  [outputDir]                               package in the format Headlamp
                                            expects.
  pluginctl.js install [URL]                Install plugin(s) from a
                                            configuration file or a plugin
                                            artifact Hub URL
  pluginctl.js update <pluginName>          Update a plugin to the latest
                                            version
  pluginctl.js uninstall <pluginName>       Uninstall a plugin
  pluginctl.js list                         List installed plugins

Options:
  --version  Show version number                                       [boolean]
  --help     Show help                                                 [boolean]
```

## Configuration File Format

> **Experimental / Preview:** Structured plugin `settings` and `settingsName`
> are preview fields used by Headlamp chart rollout. Their schema and merge
> behavior may change; validate generated admin settings before production use.

plugins.yaml:

```yaml
plugins:
  - name: my-plugin
    source: https://artifacthub.io/packages/headlamp/test-123/my-plugin
    version: 1.0.0
    settings:
      endpoint: https://api.example.com
      retries: 3
  - name: another-plugin
    source: https://artifacthub.io/packages/headlamp/test-123/another-plugin
    dependencies:
      - my-plugin
installOptions:
  parallel: true
  maxConcurrent: 3
```

`settings` supplies organization defaults for that plugin when this file is used
through the Headlamp Helm chart's `pluginsManager.config` (preferred) or legacy
`pluginsManager.configContent`. Set `settingsName` when the package's exact
`package.json` name (for example `@kinvolk/headlamp-pod-counter`) differs from
the plugin's installation `name`. Values support the same `$value`, `$display`,
and `$clusterDefined` wrappers as `config.settings.defaults.plugins`. Explicit
values under `config.settings.defaults.plugins` take precedence, which allows
chart administrators to override settings shipped alongside the plugin list.

Dependencies refer to plugin `name` values in the same configuration. Unknown
names and dependency cycles are rejected before installation starts. Configuration
order does not need to match dependency order: prerequisites finish before their
dependents are attempted in both sequential and parallel mode. A failed or skipped
prerequisite causes its dependents to be skipped; independent plugins can continue.
Parallel mode runs up to `maxConcurrent` dependency-ready plugins per batch.

Plugin names and dependency names must start and end with a lowercase ASCII
letter or digit. A single letter or digit is valid; hyphens and underscores are
allowed internally (for example, `my-plugin` or `my_plugin`).

An optional `version` must be a complete SemVer string such as `1.2.3`,
`1.2.3-rc.1`, or `1.2.3-rc.1+build.42`. Version ranges, a leading `v`,
leading zeros in numeric version components, whitespace, and trailing garbage
are rejected. Omit `version` to use the installer's default version selection.

Bulk installations use the Artifact Hub package name as the installation directory,
not the configuration `name` alias. Different repositories may publish the same
package name, so every configured source must resolve to a distinct directory.
Collisions (including case-only differences for Windows compatibility) are rejected
before downloads, installation, or cleanup. URL-encoded package names are decoded
for this comparison, and fetched metadata must match the source package name.

If any installation fails or is skipped, bulk reconciliation leaves existing
unconfigured plugin directories in place rather than pruning them after a rejected
installation. Successful batches continue to reconcile the configured directories.

## Available Classes

The package exports the following classes for programmatic use:

- `PluginManager`: Core class for managing individual plugins
- `MultiPluginManager`: Class for handling multiple plugins and their dependencies

Example usage:

```javascript
const { PluginManager, MultiPluginManager } = require('@headlamp-k8s/pluginctl');

// Create a plugin manager instance
const manager = new PluginManager();

// Create a multi-plugin manager for handling multiple plugins
const multiManager = new MultiPluginManager();
```

## Shared implementation and builds

Plugin lifecycle code lives in `src/plugin-management.ts`; bulk operations live
in `src/multi-plugin-management.ts`. The CLI and Electron app consume this same
implementation rather than maintaining separate copies.

The package root intentionally exports only `PluginManager` and
`MultiPluginManager` for backward-compatible package consumers.
`@headlamp-k8s/pluginctl/plugin-management` exports the lifecycle helpers without
loading the bulk manager. Both entry points provide CommonJS JavaScript and
TypeScript declarations from `dist/`; import these public entry points rather
than internal source files.

Run `npm ci` and `npm run build` from this directory after changing TypeScript.
The `prepare` hook builds when TypeScript is available, but defers compilation
when a local file dependency is installed before its development dependencies.
The app's postinstall installs those dependencies and completes the build.
`prepack` always builds, so published packages include compiled output and
declarations without requiring consumers to install TypeScript.
The runtime build cleans `dist/` and excludes tests, scripts, and the E2E runner
from the tarball. Test commands perform a separate full TypeScript build.

Platform-specific extra files are opt-in for package consumers. The Electron
app enables them at startup; CLI installation retains the historical
archive-only behavior.

## Testing and statement coverage

From this directory:

```bash
npm ci
npm run test:unit
npm run test:cli
npm run test:coverage
```

`test:cli` runs isolated real-process tests for extraction, packaging/checksums,
argument validation, listing, and removal. Fixtures use temporary directories and
do not require network access, a global npm link, or an installed Headlamp app.

`test:coverage` combines the existing Vitest unit suite, those CLI tests, and the
compiled `dist/src/plugin-management.e2e.js` install/update/uninstall workflow. The unit
suite and that existing workflow **require access to Artifact Hub and its plugin
archive host**; this is not an offline or deterministic-network test command.
The update fixture downgrades its recorded version so the update actually runs.
The older `npm test`/compiled `dist/test-pluginctl.js` global-link workflow is
not invoked.

The report covers the compiled package entrypoint (`dist/index.js`), CLI
(`dist/bin/**/*.js`), and implementation (`dist/src/**/*.js`), excluding
compiled test and E2E files.
All four production files remain in the denominator, even if unexecuted.
Istanbul coverage from Vitest and
instrumented CLI subprocesses is merged by source location, not by averaging
percentages. Production code and existing test behavior are not excluded to
improve the score.

The combined report enforces at least 90% branch coverage. It keeps production
lifecycle code in the denominator while excluding only generated test and E2E
runners. The deterministic unit suite exercises malformed metadata, stale
receipts, cancellation, cleanup, archive, platform, and filesystem failure
paths alongside the real-process CLI suite. Lifecycle replacement coverage
includes interrupted install/update swaps, commit markers, stale process
recovery, and cross-process lock contention. Electron retains focused Vitest
coverage for desktop command and path policy. Do not lower this gate.

Reports are written to `coverage/index.html`, `coverage/coverage-final.json`, and
`coverage/coverage-summary.json`. Unit-only counters are retained in
`coverage/unit/`. The command removes its previous `coverage/` output before
running and exits unsuccessfully if any suite fails; a partial run is not reported
as success.

## Using npm link for Development

To test your local changes to `pluginctl` in other packages:

1. Create a global symlink:

```bash
cd plugins/pluginctl
npm link
```

2. In the project where you want to use the local version:

```bash
npm link @headlamp-k8s/pluginctl
```

This will create a symlink to your local development version instead of using the published package. This is useful for:

- Testing changes before publishing
- Debugging issues
- Developing features that require changes in both packages

To unlink:

```bash
npm unlink @headlamp-k8s/pluginctl
```

## Releasing

Do not manually upload locally packed unsigned `.tgz` files to GitHub Releases.
After merging the version bump (`package.json` and `package-lock.json`) to
`main`:

1. Run the launcher script from the repository root (pass `upstream` if your
   `origin` is a fork):

   ```bash
   node .github/scripts/start-package-release.js pluginctl [remote]
   ```

   This fetches `main`, creates and pushes a GitHub-verified signed annotated
   `pluginctl-<version>` tag, pre-creates the draft GitHub Release, and
   dispatches **Prepare signed package release**
   (`.github/workflows/prepare-package-release.yml`) pinned with
   `expected_source`.
2. Review and publish the staged draft GitHub Release (containing the `.tgz`,
   `.tgz.sigstore.json`, and `.tgz.intoto.jsonl` attachments).

See the [Release Guide](../../docs/development/release-guide.md#releasing-headlamp-k8spluginctl)
for the full release workflow (including manual steps) and
[Verifying Releases](../../docs/installation/verify-releases.md#plugin-sdk-and-pluginctl)
for consumer verification instructions.

## Relationship with @kinvolk/headlamp-plugin

`pluginctl` is a minimal tool focused solely on plugin management operations. It provides the core functionality for:

- Installing plugins
- Updating plugins
- Removing plugins
- Listing installed plugins

In contrast, `@kinvolk/headlamp-plugin` is a comprehensive package that includes:

- All plugin management features from pluginctl
- Plugin development tools
- Build and testing infrastructure
- Code quality tools

Choose `pluginctl` if you only need plugin management features, or `headlamp-plugin` if you need the full development toolkit.
