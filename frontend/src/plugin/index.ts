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

/**
 * The index.ts should have the functions that Headlamp itself needs for
 * loading the plugins.
 * The lib.ts file should carry the bits to be used by plugins whereas
 */
import * as Iconify from '@iconify/react';
import * as ReactMonacoEditor from '@monaco-editor/react';
import * as MuiMaterial from '@mui/material';
import * as MuiMaterialStyles from '@mui/material/styles';
import { styled } from '@mui/system';
import * as Lodash from 'lodash';
import * as Notistack from 'notistack';
import * as React from 'react';
import * as ReactJSX from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactRedux from 'react-redux';
import * as ReactRouter from 'react-router-dom';
import * as Recharts from 'recharts';
import semver from 'semver';
import { Activity } from '../components/activity/Activity';
import { runCommand } from '../components/App/runCommand';
import { applyBackendThemeConfig, ensureValidThemeName } from '../components/App/themeSlice';
import * as CommonComponents from '../components/common';
import { getLoadedXtermWithSearch, loadXtermWithSearch } from '../components/common/loadXterm';
import { configureMonacoLoader } from '../components/monaco/MonacoEditorLoaderInitializer';
import * as ResourceMap from '../components/resourceMap';
import { addBackstageAuthHeaders } from '../helpers/addBackstageAuthHeaders';
import { getAppUrl } from '../helpers/getAppUrl';
import { isElectron } from '../helpers/isElectron';
import i18next from '../i18n/config';
import * as K8s from '../lib/k8s';
import * as ApiProxy from '../lib/k8s/apiProxy';
import * as Crd from '../lib/k8s/crd';
import * as Notification from '../lib/notification';
import * as Router from '../lib/router';
import * as Utils from '../lib/util';
import { eventAction, HeadlampEventType } from '../redux/headlampEventSlice';
import store from '../redux/stores/store';
import { PluginSettingsAPI } from '../settings/pluginSettings';
import * as stateless from '../stateless/index';
import { withClusterPreOpenPlugin } from './clusterPreOpen';
import { getClusterProxyArgValues, isTrustedClusterProxyPlugin } from './clusterProxy';
import {
  createPluginRunCommand,
  findCommandCapability,
  getPluginClusterRegistrationArgValues,
  PluginCommandCapability,
  preparePluginCommandCapabilities,
} from './commandCapabilities';
import {
  filterDisabledDevelopmentPlugins,
  getDormantDevelopmentPluginSettings,
} from './developmentPlugins';
import { fetchPluginResource } from './fetchPluginResource';
import { captureGitHubOAuthBridge, getPluginGitHubOAuthArgValues } from './githubOAuth';
import { createPluginRouteLoader, withPluginRouteLoader } from './lazyRoutes';
import { Headlamp, Plugin } from './lib';
import { changePluginLanguage, initializePluginI18n } from './pluginI18n';
import { getPluginTranslation, useTranslation } from './pluginI18n';
import { PluginInfo } from './pluginsSlice';
import Registry, * as registryToExport from './registry';
import { getInfoForRunningPlugins, identifyPackages, runPlugin } from './runPlugin';
import { createPluginSecureStorage, getPluginSecureStorageNamespace } from './secureStorage';

const pluginInitializationFailures = new WeakMap<object, string>();
const pluginRegistrationOwners = new Map<string, { plugin: Plugin; packageName: string }>();
let registeringPackage: string | undefined;
const registerPlugin = Headlamp.registerPlugin;

function registerPluginWithOwner(pluginId: string, plugin: Plugin) {
  if (registeringPackage !== undefined) {
    pluginRegistrationOwners.set(pluginId, { plugin, packageName: registeringPackage });
  } else {
    pluginRegistrationOwners.delete(pluginId);
  }
  registerPlugin(pluginId, plugin);
}

Headlamp.registerPlugin = registerPluginWithOwner;
window.registerPlugin = registerPluginWithOwner;

function withPluginRegistrationOwner<T>(packageName: string | undefined, action: () => T): T {
  const previous = registeringPackage;
  registeringPackage = packageName;
  try {
    // An async initializer can overlap with another package's initializer. Only
    // synchronous registration can safely use the current package as its owner.
    return action();
  } finally {
    registeringPackage = previous;
  }
}

function withPluginInitializationOwner<T>(packageName: string | undefined, action: () => T): T {
  return withPluginRegistrationOwner(packageName, () => {
    if (packageName === undefined) return action();

    // The hook owner must not remain active across an async initializer either.
    let result!: T;
    withClusterPreOpenPlugin(packageName, () => {
      result = action();
    });
    return result;
  });
}

function recordPluginInitializationFailure(error: unknown, pluginName: string): unknown {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    pluginInitializationFailures.set(error as object, pluginName);
    return error;
  }
  const failure = new Error(String(error));
  pluginInitializationFailures.set(failure, pluginName);
  return failure;
}

/** Returns the plugin package whose initialization produced error, when known. */
export function getPluginInitializationFailure(error: unknown): string | undefined {
  return (typeof error === 'object' && error !== null) || typeof error === 'function'
    ? pluginInitializationFailures.get(error as object)
    : undefined;
}

const pluginLib = {
  ApiProxy,
  ReactMonacoEditor: {
    ...ReactMonacoEditor,
    // required for compatibility with plugins built with webpack
    __esModule: true,
  },
  K8s,
  Crd: {
    ...Crd,
    // required for compatibility with plugins built with webpack
    __esModule: true,
  },
  CommonComponents,
  ResourceMap,
  MuiMaterial: {
    ...MuiMaterial,
    styles: MuiMaterialStyles,
  },
  /**
   * @mui/styles is not compatible with React.StrictMode or React 18, and it will not be updated.
   * Workaround is using styled function from @mui/system
   */
  MuiStyles: {
    makeStyles: styled,
  },
  React,
  ReactJSX,
  ReactDOM,
  Recharts,
  ReactRouter,
  ReactRedux,
  Router,
  Utils,
  Iconify,
  Lodash,
  Notistack,
  Notification,
  Headlamp,
  Plugin,
  useTranslation,
  getPluginTranslation,
  ...registryToExport,
  Activity,
  stateless,
  Settings: PluginSettingsAPI,
};
Object.defineProperty(pluginLib, 'registerClusterProviderPreOpen', {
  configurable: false,
  enumerable: true,
  value: registryToExport.registerClusterProviderPreOpen,
  writable: false,
});
Object.defineProperty(window, 'pluginLib', {
  configurable: false,
  enumerable: true,
  value: pluginLib,
  writable: false,
});

// backwards compat.
window.pluginLib.MuiCore = window.pluginLib.MuiMaterial;

// @todo: should window.plugins be private?
// @todo: Should all the plugin objects be in a single window.Headlamp object?
window.plugins = {};

const PLUGIN_STARTUP_TIMEOUT_MS = 30000;

function remainingStartupTime(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

export async function beforePluginStartupDeadline<T>(
  promise: Promise<T>,
  deadline: number
): Promise<T> {
  const remaining = remainingStartupTime(deadline);
  if (remaining === 0) {
    throw new Error('Plugin startup timed out');
  }

  let timeout: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Plugin startup timed out')), remaining);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeout));
}

// Plugins built with headlamp-plugin get `monaco-editor` from `pluginLib.MonacoEditor`
// and `@mui/lab` from `pluginLib.MuiLab`.
// Match the property being read, on pluginLib or an alias of it, rather than the name
// alone: unminified plugins can have local variables with the same name.
const MONACO_EDITOR_PROPERTY = /\.\s*MonacoEditor\b|\[\s*(['"`])MonacoEditor\1\s*\]/;
const MUI_LAB_PROPERTY = /\.\s*MuiLab\b|\[\s*(['"`])MuiLab\1\s*\]/;
const MUI_LAB_BINDING = /[{,]\s*(?:MuiLab|(['"])MuiLab\1)\s*[,}:=]/;

/**
 * Loads monaco-editor into `pluginLib.MonacoEditor` when a plugin about to run reads it.
 *
 * Headlamp's own editors load Monaco separately, so this keeps the large module
 * out of startup unless a plugin needs it.
 *
 * @param sources Source code of the plugins about to run.
 * @param deadline Time by which plugin startup must finish.
 */
export async function loadMonacoEditorForPlugins(sources: string[], deadline: number) {
  if (
    window.pluginLib.MonacoEditor ||
    !sources.some(source => MONACO_EDITOR_PROPERTY.test(source))
  ) {
    return;
  }

  // Give up after half the remaining startup time, so other plugins can still
  // finish loading if Monaco stalls.
  const monacoDeadline = Date.now() + remainingStartupTime(deadline) / 2;

  try {
    configureMonacoLoader(i18next.language);
    window.pluginLib.MonacoEditor = await beforePluginStartupDeadline(
      ReactMonacoEditor.loader.init(),
      monacoDeadline
    );
  } catch (error) {
    console.error('Failed to load monaco-editor for plugins:', error);
  }
}

export function isPluginDevelopmentMode(
  electronDevelopment: boolean | undefined,
  rendererEnvironment: string | undefined
): boolean {
  return electronDevelopment ?? rendererEnvironment === 'development';
}

/**
 * Loads `@mui/lab` into `pluginLib.MuiLab` when a plugin about to run reads it.
 *
 * Headlamp core does not use `@mui/lab`, so this keeps it out of initial startup
 * unless a plugin needs it.
 *
 * @param sources Source code of the plugins about to run.
 * @param deadline Time by which plugin startup must finish.
 */
export async function loadMuiLabForPlugins(sources: string[], deadline: number) {
  if (
    window.pluginLib.MuiLab ||
    !sources.some(source => MUI_LAB_PROPERTY.test(source) || MUI_LAB_BINDING.test(source))
  ) {
    return;
  }

  const muiLabDeadline = Date.now() + remainingStartupTime(deadline) / 2;

  try {
    window.pluginLib.MuiLab = await beforePluginStartupDeadline(import('@mui/lab'), muiLabDeadline);
  } catch (error) {
    console.error('Failed to load @mui/lab for plugins:', error);
  }
}

/**
 * Loads xterm when a plugin about to run uses `LogViewer`.
 *
 * LogViewer shares its terminal through the `xtermRef` prop. Plugins write to it as soon as
 * they get logs and skip that while the ref is empty, so it must be set once the viewer mounts.
 *
 * @param sources Source code of the plugins about to run.
 * @param deadline Time by which plugin startup must finish.
 */
export async function loadXtermForPlugins(sources: string[], deadline: number) {
  if (getLoadedXtermWithSearch() || !sources.some(source => /\bLogViewer\b/.test(source))) {
    return;
  }

  const xtermDeadline = Date.now() + remainingStartupTime(deadline) / 2;

  try {
    await beforePluginStartupDeadline(loadXtermWithSearch(), xtermDeadline);
  } catch (error) {
    console.error('Failed to load xterm for plugins:', error);
  }
}

/**
 * Load external, then local plugins. Then initialize() them in order with a Registry.
 * Downloaded bundles must use their captured registration owner, not their arbitrary registration ID.
 */
export async function initializePlugins(trustRegistrationIds = true) {
  const errors: unknown[] = [];
  for (const pluginName of Object.keys(window.plugins)) {
    const plugin = window.plugins[pluginName];
    const registration = pluginRegistrationOwners.get(pluginName);
    const packageName =
      registration && registration.plugin === plugin
        ? registration.packageName
        : trustRegistrationIds
        ? pluginName
        : undefined;
    try {
      await withPluginInitializationOwner(packageName, () => plugin.initialize(new Registry()));
    } catch (e) {
      console.error(`Plugin initialize() error in ${pluginName}:`, e);
      errors.push(packageName ? recordPluginInitializationFailure(e, packageName) : e);
    }
  }
  if (errors.length > 0) throw errors[0];
}

/**
 * This can be used to filter out which of the plugins we should execute.
 *
 * @param sources array of source to execute. Has the same order as packageInfos.
 * @param packageInfos array of package.json contents
 * @param appMode if we are in app mode
 * @param compatibleVersion headlamp-plugin version this build is compatible with.
 *     If the plugin engine version is not compatible, the plugin will not be loaded.
 *     Can be set to a semver range, e.g. '>= 0.6.0' or '0.6.0 - 0.7.0'.
 *     If set to an empty string, all plugin versions will be loaded.
 * @param settingsPackages the packages from settings
 *
 * @returns the sources to execute and incompatible PackageInfos
 *          with this structure { sourcesToExecute, incompatiblePackageInfos }
 */
export function filterSources(
  sources: string[],
  packageInfos: PluginInfo[],
  appMode: boolean,
  compatibleVersion: string,
  settingsPackages?: PluginInfo[]
) {
  const incompatiblePlugins: Record<string, PluginInfo> = {};

  // combine the parallel arrays
  const sourcesAndPackageInfos = sources.map((source, i) => {
    return { source, packageInfo: packageInfos[i] };
  });

  const enabledSourcesAndPackageInfos = sourcesAndPackageInfos.filter(({ packageInfo }) => {
    // When not in appMode we don't have settings to enable plugins.
    if (!appMode) {
      return true;
    }

    // No plugins should be enabled if settings are not set.
    if (!settingsPackages) {
      return false;
    }

    // settingsPackages might have a different order or length than packageInfos
    // If it's not in the settings don't enable the plugin.
    const enabledInSettings =
      settingsPackages[settingsPackages.findIndex(x => x.name === packageInfo.name)]?.isEnabled ===
      true;
    return enabledInSettings;
  });

  const compatible = enabledSourcesAndPackageInfos.filter(({ packageInfo }) => {
    const isCompatible = semver.satisfies(
      semver.coerce(packageInfo.devDependencies?.['@kinvolk/headlamp-plugin']) || '',
      compatibleVersion
    );
    if (!isCompatible) {
      incompatiblePlugins[packageInfo.name] = packageInfo;
      return false;
    }
    return true;
  });

  return {
    sourcesToExecute: compatible.map(({ source }) => source),
    incompatiblePlugins,
  };
}

/**
 * Apply priority-based plugin loading logic.
 *
 * When multiple versions of the same plugin exist across different locations:
 * - Priority order: development > user > shipped
 * - Only the highest priority ENABLED version is loaded
 * - If a higher priority version is disabled, the next enabled version is loaded
 * - Lower priority versions are marked with isLoaded=false and overriddenBy info
 *
 * @param plugins List of all plugins from all locations
 * @returns Plugins with isLoaded and overriddenBy fields set appropriately
 */
export function applyPluginPriority(plugins: PluginInfo[]): PluginInfo[] {
  // Group plugins by name
  const pluginsByName = new Map<string, PluginInfo[]>();

  plugins.forEach(plugin => {
    const existing = pluginsByName.get(plugin.name) || [];
    existing.push(plugin);
    pluginsByName.set(plugin.name, existing);
  });

  const result: PluginInfo[] = [];

  // Process each plugin name group
  pluginsByName.forEach(versions => {
    if (versions.length === 1) {
      // Only one version exists, mark it as loaded if enabled
      result.push({
        ...versions[0],
        isLoaded: versions[0].isEnabled !== false,
      });
      return;
    }

    // Multiple versions exist - apply priority
    const priorityOrder: Array<'development' | 'user' | 'shipped'> = [
      'development',
      'user',
      'shipped',
    ];

    // Sort versions by priority (highest first)
    const sortedVersions = versions.sort((a, b) => {
      const aPriority = priorityOrder.indexOf(a.type || 'shipped');
      const bPriority = priorityOrder.indexOf(b.type || 'shipped');
      return aPriority - bPriority;
    });

    // Find the highest priority enabled version
    let loadedVersion: PluginInfo | null = null;

    for (const version of sortedVersions) {
      if (version.isEnabled !== false) {
        loadedVersion = version;
        break;
      }
    }

    // Mark each version appropriately
    sortedVersions.forEach(version => {
      if (loadedVersion && version === loadedVersion) {
        // This is the version that will be loaded
        result.push({
          ...version,
          isLoaded: true,
        });
      } else {
        // This version is overridden by a higher priority version
        result.push({
          ...version,
          isLoaded: false,
          overriddenBy: loadedVersion?.type,
        });
      }
    });
  });

  return result;
}

/**
 * Updates settings packages based on what the backend provides.
 *
 * - Newly discovered shipped plugins use an explicit false enabledByDefault value
 * - Development and user-installed plugins remain enabled when first discovered
 * - Existing settings always win, including entries automatically persisted by earlier releases
 * - Returns only plugins that exist in the backend list (automatically removing any that are gone)
 * - Treats plugins with the same name but different types as separate entries
 * - Each plugin is identified by name + type combination
 *
 * @param backendPlugins the list of plugins info from the backend.
 * @param settingsPlugins the list of plugins the settings already knows about.
 * @returns plugin info for the settings (only includes plugins from backend).
 */
export function updateSettingsPackages(
  backendPlugins: PluginInfo[],
  settingsPlugins: PluginInfo[]
): PluginInfo[] {
  if (backendPlugins.length === 0) return [];

  // Create a unique key for each plugin (name + type)
  const getPluginKey = (plugin: PluginInfo) => `${plugin.name}@${plugin.type || 'unknown'}`;

  const pluginsChanged =
    backendPlugins.length !== settingsPlugins.length ||
    settingsPlugins.some(plugin => plugin.isDevelopmentModeBlocked) ||
    backendPlugins.map(p => getPluginKey(p) + p.version + JSON.stringify(p.headlamp)).join('') !==
      settingsPlugins.map(p => getPluginKey(p) + p.version + JSON.stringify(p.headlamp)).join('');

  if (!pluginsChanged) {
    return settingsPlugins;
  }

  return backendPlugins.map(plugin => {
    // Find matching plugin by name AND type
    const index = settingsPlugins.findIndex(x => x.name === plugin.name && x.type === plugin.type);

    if (index === -1) {
      return {
        ...plugin,
        isEnabled:
          (plugin.type ?? 'shipped') !== 'shipped' || plugin.headlamp?.enabledByDefault !== false,
      };
    }

    const settingsPlugin = { ...settingsPlugins[index] };
    delete settingsPlugin.isDevelopmentModeBlocked;
    delete settingsPlugin.headlamp;

    // Merge settings with backend info, preserving user's isEnabled preference
    return {
      ...settingsPlugin,
      ...plugin,
      isEnabled: settingsPlugin.isEnabled,
    };
  });
}

const PLUGIN_LOADING_ERROR = HeadlampEventType.PLUGIN_LOADING_ERROR;
const consoleError = console.error;
const storeDispatch = store.dispatch;
const privateEventAction = eventAction;

/**
 * Handles the error that occurs when a plugin fails to run.
 *
 * @param error The error that occurred.
 * @param packageName The name of the package that failed.
 * @param packageVersion The version of the package that failed.
 */
function handlePluginRunError(error: unknown, packageName: string, packageVersion: string) {
  consoleError('Plugin execution error in ' + packageName + ':', error);
  storeDispatch(
    privateEventAction({
      type: PLUGIN_LOADING_ERROR,
      data: {
        pluginInfo: { name: packageName, version: packageVersion },
        error,
      },
    })
  );
}

/**
 * Retry with exponential backoff starting at 50ms, doubling each time and capped at 1000ms.
 * Retries and response consumption continue only until the absolute deadline.
 *
 * @param url The URL to fetch.
 * @param headers Headers to send with the request.
 * @param consume Reads and transforms the response before the deadline.
 * @param deadline Absolute timestamp after which no more attempts are made.
 * @param baseDelayMs Initial delay before first retry (default 50ms).
 * @param maxDelayMs Maximum delay per retry (default 1000ms).
 * @returns A promise that resolves to the consumed response.
 */
async function fetchWithRetry<T>(
  url: string,
  headers: HeadersInit,
  consume: (response: Response) => Promise<T>,
  deadline: number,
  baseDelayMs = 50,
  maxDelayMs = 1000
): Promise<T> {
  let attempt = 0;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      return await fetchPluginResource(
        url,
        headers,
        async response => {
          if (!response.ok) throw new Error(`HTTP error: ${response.status}`);
          return consume(response);
        },
        deadline - Date.now()
      );
    } catch (err) {
      lastErr = err;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const wait = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs, remaining);
      attempt++;
      await new Promise(res => setTimeout(res, wait));
    }
  }

  throw lastErr ?? new Error('Fetch failed after retries');
}

/**
 * Get the list of plugins,
 *   download all the plugin package.json files,
 *   apply priority-based filtering (dev > user > shipped),
 *   filter incompatible plugins and respect enable/disable settings,
 *   download only selected plugin sources,
 *   execute only the highest priority enabled version of each plugin,
 *   initialize() plugins that register.
 *
 * @param settingsPackages The packages settings knows about.
 * @param onSettingsChange Called when the plugins are different to what is in settings.
 * @param onIncompatible Called when there are incompatible plugins.
 *
 */
export async function fetchAndExecutePlugins(
  settingsPackages: PluginInfo[],
  onSettingsChange: (plugins: PluginInfo[]) => void,
  onIncompatible: (plugins: Record<string, PluginInfo>) => void
) {
  const deadline = Date.now() + PLUGIN_STARTUP_TIMEOUT_MS;
  const permissionSecretsPromise = permissionSecretsFromApp();

  const headers = addBackstageAuthHeaders();

  // Backend now returns plugin metadata with path, type, and name
  interface PluginMetadata {
    path: string;
    type: 'development' | 'user' | 'shipped';
    source: 'development' | 'user' | 'shipped';
    name: string;
  }

  const discoveredPluginMetadata = await fetchWithRetry<PluginMetadata[]>(
    `${getAppUrl()}plugins`,
    headers,
    response => response.json(),
    deadline
  );
  const availablePluginMetadata = await filterDisabledDevelopmentPlugins(discoveredPluginMetadata);
  const disabledPluginSettings = isElectron()
    ? settingsPackages.filter(
        plugin =>
          plugin.isEnabled === false &&
          availablePluginMetadata.some(
            metadata => metadata.name === plugin.folderName && metadata.type === plugin.type
          )
      )
    : [];
  const pluginMetadataList = availablePluginMetadata.filter(
    metadata =>
      !disabledPluginSettings.some(
        plugin => plugin.folderName === metadata.name && plugin.type === metadata.type
      )
  );
  const dormantDevelopmentPluginSettings = getDormantDevelopmentPluginSettings(
    discoveredPluginMetadata,
    availablePluginMetadata,
    settingsPackages
  );
  const dormantPluginSettings = [
    ...dormantDevelopmentPluginSettings,
    ...disabledPluginSettings.map(plugin => {
      const availablePlugin = { ...plugin };
      delete availablePlugin.isDevelopmentModeBlocked;
      return { ...availablePlugin, isLoaded: false, overriddenBy: undefined };
    }),
  ];

  // Read metadata first so disabled, incompatible, and overridden plugins never
  // make a required source request.
  const pluginPaths = pluginMetadataList.map(metadata => metadata.path);

  const packageInfosPromise = Promise.all<PluginInfo>(
    pluginPaths.map((path, index) =>
      fetchPluginResource(
        `${getAppUrl()}${path}/package.json`,
        headers,
        async response => {
          if (!response.ok) {
            if (response.status !== 404) {
              return Promise.reject(response);
            } else {
              console.warn(
                'Missing package.json. ' +
                  `Please upgrade the plugin ${path}` +
                  ' by running "headlamp-plugin extract" again.' +
                  ' Please use headlamp-plugin >= 0.8.0'
              );
              return {
                name: path.split('/').slice(-1)[0],
                version: '0.0.0',
                author: 'unknown',
                description: '',
                type: pluginMetadataList[index].type,
                source: pluginMetadataList[index].source,
                folderName: pluginMetadataList[index].name,
              };
            }
          }
          return response.json().then(json => ({
            ...json,
            type: pluginMetadataList[index].type,
            source: pluginMetadataList[index].source,
            folderName: pluginMetadataList[index].name,
          }));
        },
        remainingStartupTime(deadline)
      )
    )
  );

  const packageInfos = await packageInfosPromise;
  const permissionSecrets = await beforePluginStartupDeadline(permissionSecretsPromise, deadline);
  const commandPermissionSecrets = Object.fromEntries(
    Object.entries(permissionSecrets).filter((entry): entry is [string, number] =>
      Number.isFinite(entry[1])
    )
  );
  const clusterProxyCapability =
    typeof permissionSecrets.startClusterProxy === 'string'
      ? permissionSecrets.startClusterProxy
      : undefined;

  // Update settings to include all plugin versions (by name + type)
  let updatedSettingsPackages = updateSettingsPackages(packageInfos, settingsPackages);

  // Apply priority-based loading logic
  updatedSettingsPackages = applyPluginPriority(updatedSettingsPackages);

  // Notify settings of changes
  onSettingsChange([...updatedSettingsPackages, ...dormantPluginSettings]);

  // Can set this to a semver version range like '>=0.8.0-alpha.3'.
  // '' means all versions.
  const compatibleHeadlampPluginVersion = '>=0.8.0-alpha.3';

  // Mark incompatible plugins
  const incompatiblePlugins: Record<string, PluginInfo> = {};
  updatedSettingsPackages = updatedSettingsPackages.map(plugin => {
    const isCompatible = semver.satisfies(
      semver.coerce(plugin.devDependencies?.['@kinvolk/headlamp-plugin']) || '',
      compatibleHeadlampPluginVersion
    );

    if (!isCompatible) {
      incompatiblePlugins[`${plugin.name}@${plugin.type}`] = plugin;
    }

    return {
      ...plugin,
      isCompatible,
    };
  });

  if (Object.keys(incompatiblePlugins).length > 0) {
    onIncompatible(incompatiblePlugins);
  }

  // Update settings with compatibility info
  onSettingsChange([...updatedSettingsPackages, ...dormantPluginSettings]);

  // Filter to only execute plugins that should be loaded
  // A plugin is executed if:
  // 1. It's marked as isLoaded=true (highest priority enabled version)
  // 2. It's compatible with this version of Headlamp
  // 3. In app mode, it must be enabled
  const pluginsToExecute = updatedSettingsPackages.filter(plugin => {
    // Must be marked as the version to load
    if (!plugin.isLoaded) {
      return false;
    }

    // Must be compatible
    if (!plugin.isCompatible) {
      return false;
    }

    // In app mode, must be enabled
    if (isElectron() && plugin.isEnabled === false) {
      return false;
    }

    return true;
  });

  // Get indices of plugins to execute for matching with sources
  const indicesToExecute = pluginsToExecute.map(plugin =>
    packageInfos.findIndex(p => p.name === plugin.name && p.type === plugin.type)
  );

  const sourcesToExecute = await Promise.all(
    indicesToExecute.map(index =>
      fetchPluginResource(
        `${getAppUrl()}${pluginPaths[index]}/main.js`,
        headers,
        response => {
          if (!response.ok) return Promise.reject(response);
          return response.text();
        },
        remainingStartupTime(deadline)
      ).catch(error => {
        throw recordPluginInitializationFailure(error, packageInfos[index].name);
      })
    )
  );
  const pluginPathsToExecute = indicesToExecute.map(index => pluginPaths[index]);
  const packageInfosToExecute = indicesToExecute.map(index => packageInfos[index]);
  const secureStorageBridge = window?.desktopApi?.secureStorage;
  const secureStorageNamespaces = packageInfosToExecute.map(getPluginSecureStorageNamespace);
  const secureStorageCapabilities: Record<string, string> = secureStorageBridge
    ? await beforePluginStartupDeadline(
        secureStorageBridge.register(
          secureStorageNamespaces.filter((namespace): namespace is string => Boolean(namespace))
        ),
        deadline
      )
    : {};
  const commandCapabilitiesBridge = window?.desktopApi?.commandCapabilities;
  const commandCapabilities: PluginCommandCapability[] = await beforePluginStartupDeadline(
    preparePluginCommandCapabilities(
      commandCapabilitiesBridge,
      packageInfosToExecute,
      pluginPathsToExecute,
      sourcesToExecute
    ),
    deadline
  );

  // Save references to the pluginRunCommand and desktopApiSend/Receive.
  // Plugins can use without worrying about modified global window.desktopApi.
  // This is to prevent plugins from snooping on the permission secrets.
  const pluginDesktopApiSend = window?.desktopApi?.send;
  const pluginDesktopApiReceive = window?.desktopApi?.receive;
  const pluginRegisterCluster = window?.desktopApi?.registerCluster;
  const pluginGitHubOAuthBridge = captureGitHubOAuthBridge(window?.desktopApi?.githubOAuth);
  const pluginStartClusterProxy = window?.desktopApi?.startClusterProxy;
  const internalRunCommand = runCommand;
  const PrivateFunction = Function;
  const internalRunPlugin = runPlugin;
  const isDevelopmentMode = process.env.NODE_ENV === 'development';
  const isElectronDevelopmentMode = isPluginDevelopmentMode(
    window?.desktopApi?.isDevelopment,
    process.env.NODE_ENV
  );
  const consoleError = console.error;

  const executionErrors: unknown[] = [];
  const failedPackages = new Set<string>();
  const recordExecutionFailure = (error: unknown, packageName: string) => {
    failedPackages.add(packageName);
    executionErrors.push(recordPluginInitializationFailure(error, packageName));
  };
  const routeLoaders = new Map<string, ReturnType<typeof createPluginRouteLoader>>();
  const infoForRunningPlugins = sourcesToExecute
    .map((source, index) => {
      const { name, version, headlamp } = packageInfosToExecute[index];
      if (headlamp?.lazyRoutes && typeof headlamp.lazyRoutes === 'object') {
        routeLoaders.set(
          name,
          createPluginRouteLoader(
            `${getAppUrl()}${pluginPathsToExecute[index]}`,
            new Set(Object.keys(headlamp.lazyRoutes)),
            headers,
            source =>
              internalRunPlugin(
                source,
                name,
                version ?? '',
                error => {
                  throw error;
                },
                PrivateFunction,
                [],
                []
              )
          )
        );
      }

      const info = getInfoForRunningPlugins({
        source,
        pluginPath: pluginPathsToExecute[index],
        packageName: packageInfosToExecute[index].name,
        packageVersion: packageInfosToExecute[index].version || '',
        permissionSecrets: commandPermissionSecrets,
        handleError: (error, packageName, packageVersion) => {
          recordExecutionFailure(error, packageName);
          handlePluginRunError(error, packageName, packageVersion);
        },
        getAllowedPermissions: (pluginName, pluginPath, secrets): Record<string, number> => {
          const secretsToReturn: Record<string, number> = {};
          const isPackage = identifyPackages(pluginPath, pluginName, isDevelopmentMode);
          if (isPackage['az-auth']) {
            secretsToReturn['runCmd-scriptjs-az-auth/azure-api.js'] =
              +secrets['runCmd-scriptjs-az-auth/azure-api.js'];
          }
          if (isPackage['@headlamp-k8s/minikube']) {
            secretsToReturn['runCmd-minikube'] = secrets['runCmd-minikube'];
            if (isDevelopmentMode) {
              secretsToReturn['runCmd-scriptjs-minikube/manage-minikube.js'] =
                secrets['runCmd-scriptjs-minikube/manage-minikube.js'];
            }
            secretsToReturn['runCmd-scriptjs-headlamp_minikube/manage-minikube.js'] =
              secrets['runCmd-scriptjs-headlamp_minikube/manage-minikube.js'];
            secretsToReturn['runCmd-scriptjs-headlamp_minikubeprerelease/manage-minikube.js'] =
              secrets['runCmd-scriptjs-headlamp_minikubeprerelease/manage-minikube.js'];
          }

          if (isPackage['@headlamp-k8s/ai-assistant']) {
            secretsToReturn['runCmd-gh'] = secrets['runCmd-gh'];
            secretsToReturn['runCmd-az'] = secrets['runCmd-az'];
          }

          return secretsToReturn;
        },
        getArgValues: (pluginName, pluginPath, allowedPermissions) => {
          const argumentNames: string[] = [];
          const argumentValues: unknown[] = [];
          const isPackage = identifyPackages(pluginPath, pluginName, isDevelopmentMode);
          const packageInfo = packageInfosToExecute[index];
          const isTrustedAksDesktop =
            packageInfo.type === packageInfo.source &&
            isTrustedClusterProxyPlugin(
              isPackage['aks-desktop'],
              packageInfo.source,
              isElectronDevelopmentMode
            );
          const commandCapability = findCommandCapability(
            commandCapabilities,
            packageInfosToExecute[index]
          );
          const productRunCommand = createPluginRunCommand(
            commandCapability,
            internalRunCommand,
            allowedPermissions,
            pluginDesktopApiSend,
            pluginDesktopApiReceive
          );
          if (productRunCommand) {
            argumentNames.push('pluginRunCommand', 'pluginPath');
            argumentValues.push(productRunCommand, pluginPath);
          }

          if (isPackage['aks-desktop']) {
            const [proxyArgs, proxyValues] = getClusterProxyArgValues(
              isTrustedAksDesktop,
              pluginStartClusterProxy,
              clusterProxyCapability
            );
            argumentNames.push(...proxyArgs);
            argumentValues.push(...proxyValues);
          }
          const [registrationArgs, registrationValues] = getPluginClusterRegistrationArgValues(
            commandCapabilities,
            packageInfosToExecute[index],
            pluginRegisterCluster
          );
          argumentNames.push(...registrationArgs);
          argumentValues.push(...registrationValues);
          const [gitHubOAuthArgs, gitHubOAuthValues] = getPluginGitHubOAuthArgValues(
            commandCapabilities,
            packageInfosToExecute[index],
            pluginGitHubOAuthBridge
          );
          argumentNames.push(...gitHubOAuthArgs);
          argumentValues.push(...gitHubOAuthValues);
          const storageNamespace = secureStorageNamespaces[index];
          const storageCapability = storageNamespace
            ? secureStorageCapabilities[storageNamespace]
            : undefined;
          if (storageCapability && secureStorageBridge) {
            argumentNames.push('pluginSecureStorage');
            argumentValues.push(createPluginSecureStorage(storageCapability, secureStorageBridge));
          }

          return [argumentNames, argumentValues];
        },
        PrivateFunction,
        internalRunPlugin,
        consoleError,
      });
      if (!info) {
        const packageName = packageInfosToExecute[index].name;
        recordExecutionFailure(
          new Error(`Failed to initialize plugin ${packageName}`),
          packageName
        );
      }
      return info;
    })
    .filter(info => info !== undefined);

  // put the ones with args and values at the start
  infoForRunningPlugins.sort((a, b) => {
    const aHasArgs = a[5].length > 0 && a[6].length > 0;
    const bHasArgs = b[5].length > 0 && b[6].length > 0;
    if (aHasArgs && !bHasArgs) return -1;
    if (!aHasArgs && bHasArgs) return 1;
    return 0;
  });

  await Promise.all([
    loadMonacoEditorForPlugins(sourcesToExecute, deadline),
    loadMuiLabForPlugins(sourcesToExecute, deadline),
    loadXtermForPlugins(sourcesToExecute, deadline),
  ]);
  infoForRunningPlugins.forEach(info => {
    withPluginInitializationOwner(info[1], () =>
      withPluginRouteLoader(routeLoaders.get(info[1]), () => {
        info[7](info[0], info[1], info[2], info[3], info[4], info[5], info[6]);
      })
    );
  });

  // Initialize plugin i18n after plugins are loaded
  await initializePluginsI18n(packageInfos, pluginPaths, deadline);

  const pluginsLoaded = updatedSettingsPackages
    .filter(plugin => plugin.isLoaded && plugin.isCompatible && !failedPackages.has(plugin.name))
    .map(plugin => ({
      name: plugin.name,
      version: plugin.version,
      isEnabled: plugin.isEnabled,
      type: plugin.type,
    }));
  await beforePluginStartupDeadline(afterPluginsRun(pluginsLoaded), deadline);
  if (executionErrors.length > 0) throw executionErrors[0];
}

/**
 * Initialize i18n for all plugins that have i18n configuration.
 *
 * @param packageInfos Metadata for the plugins being loaded.
 * @param pluginPaths Resource directories corresponding to `packageInfos`.
 * @param deadline Time by which plugin initialization must finish.
 * @returns A promise that resolves after every plugin is initialized.
 */
async function initializePluginsI18n(
  packageInfos: PluginInfo[],
  pluginPaths: string[],
  deadline: number
) {
  // Set up language change synchronization before loading, so plugins that
  // finish early still follow a switch made while later ones load.
  i18next.on('languageChanged', language => {
    changePluginLanguage(language);
  });

  for (let i = 0; i < packageInfos.length; i++) {
    const packageInfo = packageInfos[i];
    const pluginPath = pluginPaths[i];

    await beforePluginStartupDeadline(
      initializePluginI18n(packageInfo.name, packageInfo, pluginPath),
      deadline
    );
  }
}

/**
 * This is called after all plugins are loaded.
 * It initializes the plugins(that need it) and dispatches the PLUGINS_LOADED event.
 */
async function afterPluginsRun(
  pluginsLoaded: {
    name: string;
    version: string | undefined;
    isEnabled: boolean | undefined;
  }[]
) {
  await initializePlugins(false);

  store.dispatch(
    eventAction({
      type: HeadlampEventType.PLUGINS_LOADED,
      data: { plugins: pluginsLoaded },
    })
  );

  // Refresh theme name if the theme that was used from a plugin was deleted
  store.dispatch(ensureValidThemeName());

  // Reapply backend theme configuration now that plugins (which may provide themes) are loaded
  const backendThemeConfig = store.getState().config;
  if (
    backendThemeConfig?.defaultLightTheme ||
    backendThemeConfig?.defaultDarkTheme ||
    backendThemeConfig?.forceTheme
  ) {
    store.dispatch(
      applyBackendThemeConfig({
        defaultLightTheme: backendThemeConfig.defaultLightTheme,
        defaultDarkTheme: backendThemeConfig.defaultDarkTheme,
        forceTheme: backendThemeConfig.forceTheme,
      })
    );
  }
}

/**
 * Asks the main electron process for the permission secrets.
 *
 * @returns promise with permissions secrets like { 'runCmd-minikube': 1235555 }
 */
export async function permissionSecretsFromApp(): Promise<Record<string, unknown>> {
  const { desktopApi } = window;
  if (desktopApi) {
    return new Promise(resolve => {
      desktopApi.receive('plugin-permission-secrets', (secrets: Record<string, unknown>) => {
        resolve(secrets);
      });
      desktopApi.send('request-plugin-permission-secrets');
    });
  } else {
    return new Promise(resolve => resolve({}));
  }
}
