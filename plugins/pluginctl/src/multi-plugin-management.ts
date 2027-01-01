/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import Ajv from 'ajv';
import fs from 'fs';
import yaml from 'js-yaml';
import path from 'path';
import semver from 'semver';
import {
  consumeInstalledBundleName,
  defaultUserPluginsDir,
  listStagedPluginBundleNames,
  PluginManager,
  removePluginBundle,
} from './plugin-management';

const configurationLocks = new Map<string, Promise<void>>();
const installedBundles = new WeakMap<BulkProgressCallback, string>();

function getSourcePackageName(source: string): string {
  try {
    const parts = new URL(source).pathname.split('/').filter(Boolean);
    if (parts[0] === 'packages' && parts[1] === 'headlamp' && parts[2] && parts[3]) {
      return decodeURIComponent(parts[3]);
    }
    return parts.pop() ?? '';
  } catch {
    return source
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .pop()!;
  }
}

function configurationLifecycleKey(pluginsDir: string): string {
  let current = path.resolve(pluginsDir);
  const missing: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return path.resolve(pluginsDir);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(pluginsDir);
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function acquireConfigurationLock(
  pluginsDir: string,
  signal: AbortSignal | null
): Promise<() => void> {
  const key = configurationLifecycleKey(pluginsDir);
  const previous = configurationLocks.get(key) ?? Promise.resolve();
  let releaseCurrent = () => {};
  const current = new Promise<void>(resolve => {
    releaseCurrent = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  configurationLocks.set(key, tail);
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        signal?.removeEventListener('abort', abort);
        const error = new Error('Installation cancelled');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      previous
        .catch(() => {})
        .then(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        });
    });
  } catch (error) {
    releaseCurrent();
    tail.then(() => {
      if (configurationLocks.get(key) === tail) {
        configurationLocks.delete(key);
      }
    });
    throw error;
  }
  return () => {
    releaseCurrent();
    if (configurationLocks.get(key) === tail) {
      configurationLocks.delete(key);
    }
  };
}

// Names share one grammar for plugin entries and dependency references.
// The final assertion requires the actual end of input: JavaScript's $ also
// matches before a trailing newline.
const pluginNameSchema = {
  type: 'string',
  pattern: '^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?![\\s\\S])',
  minLength: 1,
};
// Plugin configuration schema
const pluginConfigSchema = {
  type: 'object',
  required: ['plugins'],
  properties: {
    plugins: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'source'],
        properties: {
          name: pluginNameSchema,
          source: {
            type: 'string',
            pattern: '^https://artifacthub\\.io/packages/[^\\s]+$',
          },
          version: {
            type: 'string',
            format: 'semver',
          },
          settingsName: {
            type: 'string',
            minLength: 1,
            description: 'Package name used by Headlamp when resolving plugin settings',
          },
          dependencies: {
            type: 'array',
            items: pluginNameSchema,
            uniqueItems: true,
          },
          settings: {
            type: 'object',
            description: 'Admin defaults for this plugin, consumed by Headlamp deployments',
          },
        },
      },
    },
    installOptions: {
      type: 'object',
      properties: {
        parallel: { type: 'boolean' },
        maxConcurrent: { type: 'integer', minimum: 1 },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true });
// node-semver accepts a leading "v" and surrounding whitespace; configuration
// versions must instead be complete, unprefixed SemVer identifiers.
ajv.addFormat(
  'semver',
  version => /^\d/.test(version) && version === version.trim() && semver.valid(version) !== null
);
const validate = ajv.compile(pluginConfigSchema);

/** One plugin and its optional version, dependency, and settings configuration. */
export interface PluginConfig {
  /** Name used to identify this plugin within the configuration. */
  name: string;
  /** Artifact Hub package URL. */
  source: string;
  /** Optional Artifact Hub package version. */
  version?: string;
  /** Package name used by Headlamp when resolving plugin settings. */
  settingsName?: string;
  /** Plugin configuration names that must install first. */
  dependencies?: string[];
  /** Admin defaults for this plugin, consumed by Headlamp deployments. */
  settings?: Record<string, unknown>;
}

/** Complete bulk plugin installation configuration. */
export interface BulkConfig {
  /** Plugins to install. */
  plugins: PluginConfig[];
  /** Optional installation concurrency settings. */
  installOptions?: {
    /** Whether dependency-ready plugins may install concurrently. */
    parallel?: boolean;
    /** Maximum dependency-ready installations processed at once. */
    maxConcurrent?: number;
  };
}

/** Receives contextual progress updates from bulk operations. */
export type BulkProgressCallback = (progress: Record<string, unknown>) => void;

/** Aggregate result from a bulk installation. */
export interface BulkInstallationResult {
  /** Number of configured plugins. */
  total: number;
  /** Number of plugins that installed successfully. */
  successful: number;
  /** Number of plugins whose installation failed. */
  failed: number;
  /** Number of plugins skipped because a dependency failed or was skipped. */
  skipped: number;
}

/**
 * Manages multiple plugins from a configuration file.
 */
export class MultiPluginManager {
  /** Destination directory passed to single-plugin installs. */
  pluginsDir: string;
  /** Headlamp version used for compatibility checks. */
  headlampVersion: string;
  /** Optional sink for aggregate and per-plugin progress. */
  progressCallback: BulkProgressCallback | null;
  /** Optional signal that cancels installation. */
  signal: AbortSignal | null;

  /**
   * @param {string} [pluginsDir=''] - The directory to install plugins to.
   * @param {string} [headlampVersion=''] - The version of Headlamp for compatibility checking.
   * @param {function} [progressCallback=null] - Optional callback for progress updates.
   * @param {AbortSignal} [signal=null] - Optional signal for cancellation.
   */
  constructor(
    pluginsDir = '',
    headlampVersion = '',
    progressCallback: BulkProgressCallback | null = null,
    signal: AbortSignal | null = null
  ) {
    this.pluginsDir = pluginsDir;
    this.headlampVersion = headlampVersion;
    this.progressCallback = progressCallback;
    this.signal = signal;
  }

  /**
   * Wraps the progress callback to add context about the current plugin installation
   *
   * @param pluginName - Plugin receiving progress events.
   * @param index - Zero-based position in the installation order.
   * @param total - Number of configured plugins.
   * @returns Callback that enriches each progress event.
   * @private
   */
  private _wrapProgressCallback(
    pluginName: string,
    index: number,
    total: number
  ): BulkProgressCallback {
    return (progress: Record<string, unknown>) => {
      if (this.progressCallback) {
        this.progressCallback({
          ...progress,
          plugin: pluginName,
          current: index + 1,
          total,
          percentage: Math.round(((index + 1) / total) * 100),
        });
      }
    };
  }

  /**
   * Removes plugins from pluginsDir that are not in the configured plugins list
   * @private
   * @param {Set<string>} configuredPlugins - Set of plugin names that should be kept
   */
  private _cleanupUnusedPlugins(configuredPlugins: Set<string>): void {
    if (!this.pluginsDir || !fs.existsSync(this.pluginsDir)) {
      return;
    }

    try {
      const existingPlugins = new Set(
        fs
          .readdirSync(this.pluginsDir, { withFileTypes: true })
          .filter(
            dirent =>
              dirent.isDirectory() &&
              dirent.name !== '.headlamp-plugin-installs' &&
              dirent.name !== '.headlamp-plugin-updates' &&
              dirent.name !== '.headlamp-plugin-locks'
          )
          .map(dirent => dirent.name)
      );
      for (const stagedPlugin of listStagedPluginBundleNames(this.pluginsDir)) {
        existingPlugins.add(stagedPlugin);
      }

      for (const pluginDir of existingPlugins) {
        if (!configuredPlugins.has(pluginDir)) {
          const pluginPath = path.join(this.pluginsDir, pluginDir);
          if (this.progressCallback) {
            this.progressCallback({
              type: 'info',
              message: `Removing plugin not in config: ${pluginDir}`,
            });
          }
          removePluginBundle(pluginPath);
        }
      }
    } catch (error) {
      if (this.progressCallback) {
        this.progressCallback({
          type: 'error',
          message: `Error during cleanup: ${error.message}`,
          raise: false,
        });
      }
    }
  }

  /**
   * Installs plugins from a configuration file.
   * @param {string} configPath - Path to yaml configuration file.
   * @returns Aggregate installed, failed, and skipped counts.
   */
  async installFromConfig(configPath: string): Promise<BulkInstallationResult> {
    const release = await acquireConfigurationLock(
      this.pluginsDir || defaultUserPluginsDir(),
      this.signal
    );
    try {
      return await this.installFromConfigUnlocked(configPath);
    } finally {
      release();
    }
  }

  private async installFromConfigUnlocked(configPath: string): Promise<BulkInstallationResult> {
    if (!fs.existsSync(configPath)) {
      throw new Error('Configuration file not found');
    }
    if (this.progressCallback) {
      this.progressCallback({ message: `Installing plugins from config: ${configPath}` });
    }
    const config = await this.validateConfig(configPath);
    const { parallel = false, maxConcurrent = 1 } = config.installOptions || {};

    if (this.signal?.aborted) {
      throw new Error('Installation cancelled');
    }
    // Create dependency graph and determine installation order
    const graph = this._createDependencyGraph(config.plugins);
    const pluginsNames = config.plugins.map(p => p.name);
    const configuredPlugins = new Set<string>();
    const failedPlugins = new Set();
    const skippedPlugins = new Set();

    if (parallel) {
      // Create optimal chunks that respect dependencies
      const chunks = this._createOptimalChunks(graph, maxConcurrent);

      // Process each chunk
      for (const chunk of chunks) {
        if (this.signal?.aborted) {
          throw new Error('Installation cancelled');
        }

        const chunkPromises = chunk.map(pluginName => {
          const plugin = config.plugins.find(p => p.name === pluginName)!;
          const deps = graph.get(pluginName) || [];
          const index = pluginsNames.indexOf(pluginName);
          const progressCallback = this._wrapProgressCallback(
            pluginName,
            index,
            pluginsNames.length
          );

          // Check if any dependencies failed or were skipped
          const hasFailedDeps = deps.some(dep => failedPlugins.has(dep));
          const hasSkippedDeps = deps.some(dep => skippedPlugins.has(dep));

          if (hasFailedDeps || hasSkippedDeps) {
            skippedPlugins.add(pluginName);
            return Promise.resolve(
              progressCallback({
                type: 'error',
                message: `Skipped installation since dependencies were ${
                  hasFailedDeps ? 'failed' : 'skipped'
                }: ${deps
                  .filter(d => (hasFailedDeps ? failedPlugins.has(d) : skippedPlugins.has(d)))
                  .join(', ')}`,
                raise: false,
              })
            );
          }

          return this.installPlugin(plugin, progressCallback).then(
            () => {
              const installedBundle = installedBundles.get(progressCallback);
              installedBundles.delete(progressCallback);
              configuredPlugins.add(installedBundle ?? getSourcePackageName(plugin.source));
              progressCallback({
                name: pluginName,
                type: 'success',
                message: 'Plugin installed successfully',
              });
            },
            error => {
              installedBundles.delete(progressCallback);
              failedPlugins.add(pluginName);
              progressCallback({
                name: pluginName,
                type: 'error',
                message: error.message,
                raise: false,
              });
            }
          );
        });

        await Promise.all(chunkPromises);
      }
    } else {
      // Use the same dependency-ready ordering with one install at a time.
      const orderedPlugins = this._createOptimalChunks(graph, 1).flat();
      for (const [index, pluginName] of orderedPlugins.entries()) {
        if (this.signal?.aborted) {
          throw new Error('Installation cancelled');
        }

        const plugin = config.plugins.find(p => p.name === pluginName)!;
        const deps = graph.get(pluginName) || [];
        const hasFailedDeps = deps.some(dep => failedPlugins.has(dep));
        const hasSkippedDeps = deps.some(dep => skippedPlugins.has(dep));

        const progressCallback = this._wrapProgressCallback(pluginName, index, pluginsNames.length);

        if (hasFailedDeps || hasSkippedDeps) {
          skippedPlugins.add(pluginName);
          progressCallback({
            name: pluginName,
            status: 'skipped',
            message: `Skipped installation since dependencies were ${
              hasFailedDeps ? 'failed' : 'skipped'
            }: ${deps
              .filter(d => (hasFailedDeps ? failedPlugins.has(d) : skippedPlugins.has(d)))
              .join(', ')}`,
            raise: false,
          });
          continue;
        }

        try {
          await this.installPlugin(plugin, progressCallback);
          const installedBundle = installedBundles.get(progressCallback);
          installedBundles.delete(progressCallback);
          configuredPlugins.add(installedBundle ?? getSourcePackageName(plugin.source));
          progressCallback({
            name: pluginName,
            status: 'success',
            message: 'Plugin installed successfully',
          });
        } catch (error) {
          installedBundles.delete(progressCallback);
          failedPlugins.add(pluginName);
          progressCallback({
            name: pluginName,
            status: 'error',
            message: error.message,
            raise: false,
          });
        }
      }
    }

    // after installation, clean up plugins that are not in the config.
    // Skip cleanup when any install failed or was skipped so existing installs are preserved.
    if (failedPlugins.size === 0 && skippedPlugins.size === 0) {
      this._cleanupUnusedPlugins(configuredPlugins);
    }

    const result = {
      total: pluginsNames.length,
      failed: failedPlugins.size,
      skipped: skippedPlugins.size,
      successful: pluginsNames.length - failedPlugins.size - skippedPlugins.size,
    };
    if (this.progressCallback) {
      // Log final status
      this.progressCallback({
        message: `Bulk installation completed: ${JSON.stringify(result)}`,
      });
    }
    return result;
  }

  /**
   * Creates a dependency graph from plugin configurations
   *
   * @private
   * @param plugins - Validated plugin configurations.
   * @returns Plugin names mapped to their direct dependencies.
   */
  private _createDependencyGraph(plugins: PluginConfig[]): Map<string, string[]> {
    const graph = new Map<string, string[]>();

    for (const plugin of plugins) {
      graph.set(plugin.name, plugin.dependencies || []);
    }

    for (const [name, dependencies] of graph) {
      for (const dependency of dependencies) {
        if (!graph.has(dependency)) {
          throw new Error(`Unknown dependency "${dependency}" for plugin "${name}"`);
        }
      }
    }

    return graph;
  }

  /**
   * Reads and validates a bulk plugin configuration.
   *
   * @param configPath - Path to a YAML configuration.
   * @returns Parsed configuration with validated dependencies.
   * @throws When the file is missing, malformed, duplicated, or cyclic.
   */
  async validateConfig(configPath: string): Promise<BulkConfig> {
    try {
      if (!fs.statSync(configPath).isFile()) {
        throw new Error(`Configuration file not found: ${configPath}`);
      }
      const configContent = fs.readFileSync(configPath, 'utf8');
      const config = yaml.load(configContent) as BulkConfig;
      const valid = validate(config);
      if (!valid) {
        const errors = validate.errors!.map(err => `${err.instancePath} ${err.message}`).join('\n');
        throw new Error(`Configuration validation failed:\n${errors}`);
      }
      // Check for duplicate plugin names
      const pluginNames = config.plugins.map(p => p.name);
      const duplicatesNames = pluginNames.filter(
        (name, index) => pluginNames.indexOf(name) !== index
      );
      if (duplicatesNames.length > 0) {
        throw new Error(`Duplicate plugin names found: ${duplicatesNames.join(', ')}`);
      }
      // duplicate sources
      const sources = config.plugins.map(p => p.source);
      const duplicateSources = sources.filter((source, index) => sources.indexOf(source) !== index);
      if (duplicateSources.length > 0) {
        throw new Error(`Duplicate plugin sources found: ${duplicateSources.join(', ')}`);
      }
      this._checkCircularDependencies(config.plugins);
      return config;
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error(`Configuration file not found: ${configPath}`);
      }
      throw error;
    }
  }

  /** Validates that a plugin dependency graph has no cycles. */
  private _checkCircularDependencies(plugins: PluginConfig[]): void {
    const visited = new Set<string>();
    const recStack = new Set<string>(); // Keeps track of nodes in the recursion stack
    const graph = this._createDependencyGraph(plugins);
    function dfs(node: string) {
      if (recStack.has(node)) {
        throw new Error(`Circular dependencies found for plugin ${node}`);
      }
      if (visited.has(node)) return; // Already processed, skip

      visited.add(node);
      recStack.add(node);

      for (const neighbor of graph.get(node) || []) {
        dfs(neighbor);
      }

      recStack.delete(node); // Remove from recursion stack after processing
    }

    for (const plugin of plugins) {
      if (!visited.has(plugin.name)) dfs(plugin.name);
    }
  }

  /**
   * Install a single plugin
   * @param {Object} plugin - Plugin configuration
   * @param {function} [progressCallback] - Progress callback for this specific plugin
   * @returns {Promise<void>}
   */
  async installPlugin(
    plugin: PluginConfig,
    progressCallback: BulkProgressCallback = () => {}
  ): Promise<void> {
    progressCallback({ message: `Installing plugin ${plugin.name}` });

    // The single-plugin installer reports errors through its callback instead
    // of rejecting. Preserve those errors so bulk totals do not count failures
    // as successes, even when the caller ignores progress events.
    let installationError;
    const installationProgress = (progress: Record<string, any>) => {
      if (progress.type === 'error') {
        installationError ||= new Error(progress.message);
      } else {
        progressCallback(progress);
      }
    };

    let installedBundle: string | undefined;
    try {
      await PluginManager.install(
        plugin.source,
        this.pluginsDir || undefined,
        this.headlampVersion || undefined,
        installationProgress,
        this.signal,
        plugin.version || undefined
      );
    } finally {
      installedBundle = consumeInstalledBundleName(installationProgress);
    }
    if (installationError) throw installationError;
    if (installedBundle) {
      installedBundles.set(progressCallback, installedBundle);
    }
  }

  /**
   * Creates optimal chunks for parallel installation that respect dependencies
   * Plugins in the same chunk must not depend on each other
   * @private
   */
  private _createOptimalChunks(graph: Map<string, string[]>, maxConcurrent: number): string[][] {
    const chunks: string[][] = [];
    const remaining = new Set(graph.keys());

    while (remaining.size > 0) {
      const chunk: string[] = [];
      // Only dependencies in earlier chunks have finished. Keep current-chunk
      // plugins in remaining until the whole chunk is selected.
      for (const plugin of remaining) {
        const deps = graph.get(plugin) || [];
        if (chunk.length < maxConcurrent && deps.every(dep => !remaining.has(dep))) {
          chunk.push(plugin);
        }
      }

      if (chunk.length === 0) {
        throw new Error('Cannot schedule plugins: unresolved dependencies');
      }

      // Remove processed plugins from remaining
      chunk.forEach(plugin => remaining.delete(plugin));
      chunks.push(chunk);
    }

    return chunks;
  }
}

export default MultiPluginManager;
