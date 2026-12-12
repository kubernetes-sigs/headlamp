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

import {
  addToPath,
  ArtifactHubHeadlampPkg,
  defaultKubeConfigsDir,
  defaultPluginsDir,
  defaultUserPluginsDir,
  getMatchingExtraFiles,
  getPluginBinDirectories,
  isExistingDirectory,
  isPathWithinDirectory,
  PluginManager,
  setAppConfigDirName,
  setExtraFileDownloadsEnabled,
  setInstallationIntegrityEnabled,
  setLocalhostDownloadsEnabledForTesting,
  setPluginDataPath,
} from '@headlamp-k8s/pluginctl/plugin-management';
import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'child_process';
import dotenv from 'dotenv';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MenuItem,
  MessageBoxOptions,
  screen,
  shell,
} from 'electron';
import { IpcMainEvent, MenuItemConstructorOptions } from 'electron/main';
import * as fsPromises from 'fs/promises';
import * as net from 'net';
import { platform } from 'os';
import path from 'path';
import url from 'url';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import {
  loadBuildManifest,
  productPluginCommandPolicies,
  readProductMetadata,
  resolveBuildManifestPath,
} from '../scripts/build-manifest';
import { readMacOSAppId } from '../scripts/product-metadata';
import {
  observeInternalBackendReady,
  resolveBackendToken,
  waitForExternalBackend,
} from './backendToken';
import { createCertificateSetup } from './certificates';
import { setupClusterRegistrationHandler } from './cluster-registration';
import { setupDevelopmentPluginsHandlers } from './developmentPlugins';
import { cleanupGitHubOAuth, setupGitHubOAuth } from './githubOAuth';
import { startWindowsVMDetection, waitForWindowsVMDetection } from './hardwareAcceleration';
import i18n from './i18next.config';
import {
  getLegalDocumentsResourcePath,
  loadLegalDocuments,
  readLegalDocument,
} from './legal-documents';
import { runListPluginsCommand } from './list-plugins';
import {
  type BackendPolicyCommandLine,
  loadManagedPolicy,
  logPolicyDiagnostics,
  spawnBackendWithManagedPolicy,
} from './managedPolicy';
import MCPClient from './mcp/MCPClient';
import { AppMenu, menusToTemplate } from './menu';
import { filterUserOwnedPids } from './ownedProcesses';
import { readProtocolScheme } from './protocol';
import { createProtocolHandler } from './protocolHandler';
import {
  addRunCmdConsent,
  environmentOverrides,
  removeRunCmdConsent,
  runScript,
  setupRunCmdHandlers,
} from './runCmd';
import { pluginConfigDirName } from './runtimeProductIdentity';
import { isTrustedDocumentUrl, setupSecureStorageHandlers } from './secureStorage';
import { areDevelopmentPluginsEnabled, loadSettings, SETTINGS_PATH } from './settings';
import { getShellEnv } from './shellEnv';
import { shouldCheckForAppUpdates } from './shouldCheckForAppUpdates';
import {
  cleanupHeadlampTray,
  createHeadlampTray,
  isHeadlampTrayCreated,
  isTrayIconEnabled,
  setTrayIconEnabled,
} from './tray';
import { isAppUrl, isSafeExternalUrl } from './urlSafety';
import windowSize from './windowSize';
import {
  clampZoom,
  DEFAULT_ZOOM_FACTOR,
  flushZoomFactorSave,
  loadZoomFactor,
  saveZoomFactor,
} from './zoom';

const isDev = !!process.env.ELECTRON_DEV;

if (process.env.APPIMAGE) {
  app.commandLine.appendSwitch('disable-setuid-sandbox');
}

setAppConfigDirName(pluginConfigDirName(app.getName(), isDev));
setPluginDataPath(app.getPath('userData'));
setExtraFileDownloadsEnabled(true);
if (process.env.NODE_ENV === 'test') {
  setLocalhostDownloadsEnabledForTesting(true);
}
setInstallationIntegrityEnabled(true);

// On Linux, force the GTK 3 backend. Electron 36+ defaults to GTK 4, which
// conflicts with GTK 2/3 symbols pulled into the process by IM modules and
// other shims on common desktops (e.g. GNOME on Fedora), aborting before
// the window is shown.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('gtk-version', '3');
}

let isRunningScript = false;
if (process.env.HEADLAMP_RUN_SCRIPT) {
  isRunningScript = true;
  runScript();
}

// Enabled by default, set HEADLAMP_MCP_ENABLE=false to disable MCP features
const ENABLE_MCP = process.env.HEADLAMP_MCP_ENABLE !== 'false';

dotenv.config({ path: path.join(process.resourcesPath, '.env') });

const settings = loadSettings(SETTINGS_PATH);
const ensureCertificates = createCertificateSetup(settings);

let frontendPath = '';

if (isDev) {
  frontendPath = path.resolve('..', 'frontend', 'build', 'index.html');
} else {
  frontendPath = path.join(process.resourcesPath, 'frontend', 'index.html');
}
const useExternalServer = isDev && process.env.EXTERNAL_SERVER === 'true';
const backendToken = resolveBackendToken(
  isDev,
  useExternalServer,
  process.env.HEADLAMP_BACKEND_TOKEN
);

const startUrl = (
  process.env.ELECTRON_START_URL ||
  url.format({
    pathname: frontendPath,
    protocol: 'file:',
    slashes: true,
  })
)
  // Windows paths use backslashes and for consistency we want to use forward slashes.
  // For example: when application triggers refresh it requests a URL with forward slashes and
  // we use startUrl to determine if it's an internal or external URL. So it's easier to
  // convert everything to forward slashes.
  .replace(/\\/g, '/');

const args = yargs(hideBin(process.argv))
  .parserConfiguration({ 'duplicate-arguments-array': false })
  .command(
    'list-plugins',
    'List all static and user-added plugins.',
    () => {},
    () => {
      process.exit(runListPluginsCommand(process.resourcesPath));
    }
  )
  .options({
    headless: {
      describe: 'Open Headlamp in the default web browser instead of its app window',
      type: 'boolean',
    },
    'disable-gpu': {
      describe: 'Disable use of GPU. For people who may have buggy graphics drivers',
      type: 'boolean',
    },
    'watch-plugins-changes': {
      describe: 'Reloads plugins when there are changes to them or their directory',
      type: 'boolean',
    },
    'cache-enabled': {
      describe: 'Enable the backend Kubernetes cache',
      type: 'boolean',
    },
    'default-dark-theme': {
      describe: 'Default Headlamp theme when the user prefers dark mode',
      type: 'string',
    },
    'default-light-theme': {
      describe: 'Default Headlamp theme when the user prefers light mode',
      type: 'string',
    },
    'force-theme': {
      describe: 'Force a specific Headlamp theme',
      type: 'string',
    },
    'log-level': {
      describe: 'Backend log verbosity',
      type: 'string',
    },
    'node-shell-image': {
      describe: 'Default image used for node shell pods',
      type: 'string',
    },
    'node-shell-namespace': {
      describe: 'Default namespace used for node shell pods',
      type: 'string',
    },
    'pod-debug-image': {
      describe: 'Default image used for pod debug containers',
      type: 'string',
    },
    port: {
      describe: 'Port for the backend server to listen on',
      type: 'number',
      default: 4466,
    },
    'remote-debugging-port': {
      describe:
        'Enable Chromium remote debugging on the given port (defaults to 9222 if no port is provided)',
      type: 'number',
    },
  })
  .positional('kubeconfig', {
    describe:
      'Path to the kube config file (uses the default kube config location if not specified)',
    type: 'string',
  })
  .help()
  .parseSync();

// Enable Chromium remote debugging only when --remote-debugging-port is explicitly
// passed (e.g. via the `*:debug` npm scripts). This lets developers attach tooling
// such as chrome-devtools-mcp to the app. It is opt-in on purpose: enabling it by
// default would expose an unauthenticated debugging endpoint in production builds.
if ('remote-debugging-port' in args) {
  const requestedPort = Number(args['remote-debugging-port']);
  const remoteDebuggingPort =
    Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 9222;
  app.commandLine.appendSwitch('remote-debugging-port', `${remoteDebuggingPort}`);
}

const isHeadlessMode = args.headless === true;
const disableGPU = args['disable-gpu'];
const windowsVMDetection = startWindowsVMDetection(disableGPU);
if (disableGPU === true) {
  console.info('Disabling GPU hardware acceleration. Reason: related flag is set.');
  app.disableHardwareAcceleration();
}
const defaultPort = args.port || 4466;
let actualPort = defaultPort; // Will be updated when backend starts
/** Explicit loopback address shared by the availability probe and bundled backend. */
const INTERNAL_BACKEND_HOST = '127.0.0.1';
/** Maximum time to wait for the bundled backend's trusted readiness marker. */
const INTERNAL_BACKEND_READY_TIMEOUT_MS = 30_000;
/** Releases backend-port IPC requests after the spawned child confirms a successful bind. */
let resolveBackendReady = () => {};
/** Rejects backend-port IPC requests when startup cannot establish a trusted endpoint. */
let rejectBackendReady: (error: Error) => void = () => {};
/** Resolves when it is safe for the renderer to connect to the selected backend port. */
let backendReady = Promise.resolve();
/** Settlement state for the current backend generation. */
let backendReadyState: 'pending' | 'ready' | 'failed' = 'ready';

/**
 * Creates readiness state for a new internal backend generation.
 *
 * @returns Nothing.
 */
function resetBackendReady() {
  if (useExternalServer) {
    return;
  }
  backendReadyState = 'pending';
  backendReady = new Promise<void>((resolve, reject) => {
    resolveBackendReady = () => {
      backendReadyState = 'ready';
      resolve();
    };
    rejectBackendReady = error => {
      backendReadyState = 'failed';
      reject(error);
    };
  });
  // A renderer normally observes this promise through sendBackendPort. Keep early startup
  // failures handled even when no renderer request has arrived yet.
  void backendReady.catch(() => {});
}

resetBackendReady();
const MAX_PORT_ATTEMPTS = Math.abs(Number(process.env.HEADLAMP_MAX_PORT_ATTEMPTS) || 100); // Maximum number of ports to try

const legalDocumentsResourcePath = getLegalDocumentsResourcePath(isDev, process.resourcesPath);
const appBuildManifestPath = isDev
  ? resolveBuildManifestPath()
  : path.join(legalDocumentsResourcePath, 'app-build-manifest.json');
const legalDocuments = loadLegalDocuments(appBuildManifestPath);
const protocolScheme = readProtocolScheme(appBuildManifestPath);
const shouldCheckForUpdates = shouldCheckForAppUpdates(appBuildManifestPath);
const appBuildManifest = loadBuildManifest(appBuildManifestPath);
const productPluginCommandPolicy = productPluginCommandPolicies(
  appBuildManifest,
  isDev ? 'development' : 'production'
);
const productMetadata = readProductMetadata(appBuildManifest);

/** Successful post-bind startup of an internal backend process. */
interface InternalBackendReadyOutcome {
  /** Identifies trusted child readiness as the first startup outcome. */
  type: 'ready';
}

/** Internal backend exit observed before trusted post-bind readiness. */
interface InternalBackendExitOutcome {
  /** Identifies child-process exit as the first startup outcome. */
  type: 'exit';
  /** Exit status reported by the child, or null when terminated by a signal. */
  exitCode: number | null;
}

/** Internal backend process error observed before trusted post-bind readiness. */
interface InternalBackendErrorOutcome {
  /** Identifies a process error as the first startup outcome. */
  type: 'error';
  /** Error emitted by the child process. */
  error: Error;
}

/** Internal backend readiness marker was not observed within the startup deadline. */
interface InternalBackendTimeoutOutcome {
  /** Identifies expiration of the trusted readiness-marker deadline. */
  type: 'timeout';
}

/** Indicates that none of the configured backend ports can be allocated. */
class BackendPortAllocationError extends Error {}

/** Stable backend process exit code indicating that the selected port became occupied. */
const SERVER_ADDRESS_IN_USE_EXIT_CODE = 98;

// make it global so that it doesn't get garbage collected
let mainWindow: BrowserWindow | null;
/** Whether backend connection details may still be delivered to the renderer. */
let backendCredentialsAvailable = false;

/** Invalidates connection details and settles pending backend-port requests after startup fails. */
function rejectBackendStartup(error: Error) {
  backendCredentialsAvailable = false;
  rejectBackendReady(error);
}

function isFromMainWindowFrame(
  event: Pick<IpcMainEvent, 'sender' | 'senderFrame'>,
  window = mainWindow
): boolean {
  return (
    !!window &&
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    isTrustedDocumentUrl(event.senderFrame.url, startUrl)
  );
}
let mcpClient: MCPClient | null = null;
let isQuitting = false;
let hasTray = false;

const protocolHandler = createProtocolHandler({
  protocolScheme,
  startUrl,
  getMainWindow: () => mainWindow,
});

/**
 * `Action` is an interface for an action to be performed by the plugin manager.
 *
 * @interface
 * @property {string} identifier - The unique identifier for the action.
 * @property {'INSTALL' | 'UNINSTALL' | 'UPDATE' | 'LIST' | 'CANCEL' | 'GET'} action - The type of the action.
 * @property {string} [URL] - The URL for the action. Optional.
 * @property {string} [destinationFolder] - The destination folder for the action. Optional.
 * @property {string} [headlampVersion] - The version of Headlamp for the action. Optional.
 * @property {string} [pluginName] - The name of the plugin for the action. Optional.
 */
interface Action {
  identifier: string;
  action: 'INSTALL' | 'UNINSTALL' | 'UPDATE' | 'LIST' | 'CANCEL' | 'GET';
  URL?: string;
  destinationFolder?: string;
  headlampVersion?: string;
  pluginName?: string;
}

/**
 * `ProgressResp` is an interface for progress response.
 *
 * @interface
 * @property {string} type - The type of the progress response.
 * @property {string} message - The message of the progress response.
 * @property {Record<string, any>} data - Additional data for the progress response. Optional.
 */
interface ProgressResp {
  type: string;
  message: string;
  data?: Record<string, any>;
}

/**
 * `PluginManagerEventListeners` is a class that manages event listeners for plugins-manager.
 *
 * @class
 */
export class PluginManagerEventListeners {
  private cache: {
    [key: string]: {
      action: 'INSTALL' | 'UNINSTALL' | 'UPDATE' | 'LIST' | 'CANCEL';
      progress: ProgressResp;
      controller?: AbortController;
      percentage?: number;
    };
  } = {};

  constructor(private readonly window: BrowserWindow) {
    this.cache = {};
  }

  /**
   * Converts the progress response to a percentage.
   *
   * @param {ProgressResp} progress - The progress response object.
   * @returns {number} The progress as a percentage.
   */
  private convertProgressToPercentage(progress: ProgressResp): number {
    switch (progress.message) {
      case 'Fetching Plugin Metadata':
        return 20;
      case 'Plugin Metadata Fetched':
        return 30;
      case 'Downloading Plugin':
        return 50;
      case 'Plugin Downloaded':
        return 100;
      default:
        return 0;
    }
  }

  /**
   * Sets up event handlers for plugin-manager.
   *
   * @method
   * @name setupEventHandlers
   */
  setupEventHandlers() {
    ipcMain.on('plugin-manager', async (event, data) => {
      if (!isFromMainWindowFrame(event, this.window)) {
        return;
      }
      let eventData: Action;

      try {
        eventData = JSON.parse(data) as Action;
      } catch (error) {
        console.error('plugin-manager: failed to parse event data as JSON:', error);
        return;
      }

      const { identifier, action } = eventData;
      const updateCache = (progress: ProgressResp) => {
        const percentage = this.convertProgressToPercentage(progress);
        this.cache[identifier].progress = progress;
        this.cache[identifier].percentage = percentage;
      };

      switch (action) {
        case 'INSTALL':
          this.handleInstall(eventData, updateCache);
          break;
        case 'UPDATE':
          this.handleUpdate(eventData, updateCache);
          break;
        case 'UNINSTALL':
          this.handleUninstall(eventData, updateCache);
          break;
        case 'LIST':
          this.handleList(event, eventData);
          break;
        case 'CANCEL':
          this.handleCancel(event, identifier);
          break;
        case 'GET':
          this.handleGet(event, identifier);
          break;
        default:
          console.error(`Unknown action: ${action}`);
      }
    });
  }

  private setCacheError(
    identifier: string,
    action: 'INSTALL' | 'UNINSTALL' | 'UPDATE' | 'LIST' | 'CANCEL',
    message: string
  ) {
    this.cache[identifier] = {
      ...this.cache[identifier],
      action,
      progress: { type: 'error', message },
      percentage: 0,
    };
  }

  /**
   * Handles the installation process.
   *
   * @method
   * @name handleInstall
   * @private
   */
  private async handleInstall(eventData: Action, updateCache: (progress: ProgressResp) => void) {
    const { identifier, URL, destinationFolder, headlampVersion, pluginName } = eventData;

    if (!this.window) {
      this.setCacheError(identifier, 'INSTALL', 'Main window is not available');
      return { type: 'error', message: 'Main window is not available' };
    }

    if (!URL) {
      this.setCacheError(identifier, 'INSTALL', 'URL is required');
      return { type: 'error', message: 'URL is required' };
    }

    const controller = new AbortController();

    this.cache[identifier] = {
      action: 'INSTALL',
      progress: { type: 'info', message: 'waiting for user consent' },
      percentage: 0,
      controller,
    };

    let pluginInfo: ArtifactHubHeadlampPkg | undefined = undefined;
    try {
      ensureCertificates();
      pluginInfo = await PluginManager.fetchPluginInfo(URL, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        this.setCacheError(identifier, 'INSTALL', 'installation cancelled');
        return { type: 'error', message: 'Installation cancelled' };
      }
      console.error('Error fetching plugin info:', error);
      dialog.showErrorBox(
        i18n.t('Failed to fetch plugin info'),
        i18n.t('An error occurred while fetching plugin info from {{  URL }}.', { URL })
      );
      this.setCacheError(identifier, 'INSTALL', 'Failed to fetch plugin info');
      return { type: 'error', message: 'Failed to fetch plugin info' };
    }

    const { matchingExtraFiles } = getMatchingExtraFiles(
      pluginInfo?.extraFiles ? pluginInfo?.extraFiles : {}
    );
    const extraUrls = matchingExtraFiles.map(file => file.url);
    const allUrls = [pluginInfo.archiveURL, ...extraUrls].join(', ');

    const dialogOptions: MessageBoxOptions = {
      type: 'question',
      buttons: [i18n.t('Yes'), i18n.t('No')],
      defaultId: 1,
      title: i18n.t('Plugin Installation'),
      message: i18n.t('Do you want to install the plugin "{{ pluginName }}"?', { pluginName }),
      detail: i18n.t('You are about to install a plugin from: {{ url }}\nDo you want to proceed?', {
        url: allUrls,
      }),
    };

    let userChoice: number;
    try {
      const answer = await dialog.showMessageBox(this.window, dialogOptions);
      userChoice = answer.response;
    } catch (error) {
      if (controller.signal.aborted) {
        this.setCacheError(identifier, 'INSTALL', 'installation cancelled');
        return { type: 'error', message: 'Installation cancelled' };
      }
      console.error('Error during installation process:', error);
      this.setCacheError(
        identifier,
        'INSTALL',
        'An error occurred during the installation process'
      );
      return { type: 'error', message: 'An error occurred during the installation process' };
    }

    if (controller.signal.aborted) {
      this.setCacheError(identifier, 'INSTALL', 'installation cancelled');
      return { type: 'error', message: 'Installation cancelled' };
    }

    console.log('User response:', userChoice);
    if (userChoice === 1) {
      // User clicked "No"
      this.cache[identifier] = {
        action: 'INSTALL',
        progress: { type: 'error', message: 'installation cancelled due to user consent' },
        percentage: 0,
        controller,
      };
      return { type: 'error', message: 'Installation cancelled due to user consent' };
    }

    // User clicked "Yes", proceed with installation
    this.cache[identifier] = {
      action: 'INSTALL',
      progress: { type: 'info', message: 'installing plugin' },
      percentage: 10,
      controller,
    };

    addRunCmdConsent(pluginInfo);

    PluginManager.installFromPluginPkg(
      pluginInfo,
      destinationFolder,
      headlampVersion,
      progress => {
        updateCache(progress);
      },
      controller.signal
    );

    return { type: 'info', message: 'Installation started' };
  }
  /**
   * Handles the update process.
   *
   * @method
   * @name handleUpdate
   * @private
   */
  private handleUpdate(eventData: Action, updateCache: (progress: ProgressResp) => void) {
    const { identifier, pluginName, destinationFolder, headlampVersion } = eventData;
    if (!pluginName) {
      this.cache[identifier] = {
        action: 'UPDATE',
        progress: { type: 'error', message: 'Plugin Name is required' },
      };
      return;
    }

    const controller = new AbortController();
    this.cache[identifier] = {
      action: 'UPDATE',
      percentage: 10,
      progress: { type: 'info', message: 'updating plugin' },
      controller,
    };

    ensureCertificates();
    PluginManager.update(
      pluginName,
      destinationFolder,
      headlampVersion,
      progress => {
        updateCache(progress);
      },
      controller.signal
    );
  }

  /**
   * Handles the uninstallation process.
   *
   * @method
   * @name handleUninstall
   * @private
   */
  private handleUninstall(eventData: Action, updateCache: (progress: ProgressResp) => void) {
    const { identifier, pluginName, destinationFolder } = eventData;
    if (!pluginName) {
      this.cache[identifier] = {
        action: 'UNINSTALL',
        progress: { type: 'error', message: 'Plugin Name is required' },
      };
      return;
    }

    this.cache[identifier] = {
      action: 'UNINSTALL',
      progress: { type: 'info', message: 'uninstalling plugin' },
    };

    PluginManager.uninstall(
      pluginName,
      destinationFolder,
      progress => {
        updateCache(progress);
      },
      // Clear the consents of the bundle being removed while it can still be found: if saving
      // them fails, the uninstall stops and can be retried.
      bundleName => removeRunCmdConsent(pluginName, bundleName)
    );
  }

  /**
   * Handles the list event.
   *
   * Lists plugins from all three directories (shipped, user-installed, development)
   * and returns a combined list with their locations.
   *
   * @method
   * @name handleList
   * @param {Electron.IpcMainEvent} event - The IPC Main Event.
   * @param {Action} eventData - The event data.
   * @private
   */
  private handleList(event: Electron.IpcMainEvent, eventData: Action) {
    const { identifier, destinationFolder } = eventData;

    // If a specific folder is requested, list only from that folder
    if (destinationFolder) {
      PluginManager.list(destinationFolder, progress => {
        event.sender.send(
          'plugin-manager',
          JSON.stringify({ identifier: identifier, ...progress })
        );
      });
      return;
    }

    // Otherwise, list from all three directories
    try {
      const allPlugins: any[] = [];

      // List from shipped plugins (.plugins)
      const shippedDir = path.join(__dirname, '.plugins');
      try {
        const shippedPlugins = PluginManager.list(shippedDir);
        if (shippedPlugins) {
          allPlugins.push(...shippedPlugins);
        }
      } catch (error: any) {
        // Only ignore if directory doesn't exist, log other errors
        if (error?.code !== 'ENOENT') {
          console.error('Error listing shipped plugins:', error);
        }
      }

      // List from user-installed plugins (user-plugins)
      const userDir = defaultUserPluginsDir();
      try {
        const userPlugins = PluginManager.list(userDir);
        if (userPlugins) {
          allPlugins.push(...userPlugins);
        }
      } catch (error: any) {
        // Only ignore if directory doesn't exist, log other errors
        if (error?.code !== 'ENOENT') {
          console.error('Error listing user plugins:', error);
        }
      }

      // List from development plugins (plugins)
      const devDir = defaultPluginsDir();
      try {
        const devPlugins = PluginManager.list(devDir);
        if (devPlugins) {
          allPlugins.push(...devPlugins);
        }
      } catch (error: any) {
        // Only ignore if directory doesn't exist, log other errors
        if (error?.code !== 'ENOENT') {
          console.error('Error listing development plugins:', error);
        }
      }

      // Send combined results
      event.sender.send(
        'plugin-manager',
        JSON.stringify({
          identifier: identifier,
          type: 'success',
          message: 'Plugins Listed',
          data: allPlugins,
        })
      );
    } catch (error) {
      event.sender.send(
        'plugin-manager',
        JSON.stringify({
          identifier: identifier,
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }

  /**
   * Handles the cancel event.
   *
   * @method
   * @name handleCancel
   * @param {Electron.IpcMainEvent} event - The IPC Main Event.
   * @param {string} identifier - The identifier of the event to cancel.
   * @private
   */
  private handleCancel(event: Electron.IpcMainEvent, identifier: string) {
    const cacheEntry = this.cache[identifier];
    if (cacheEntry?.controller) {
      cacheEntry.controller.abort();
      cacheEntry.progress = { type: 'error', message: 'installation cancelled' };
      cacheEntry.percentage = 0;
      event.sender.send(
        'plugin-manager',
        JSON.stringify({ identifier, type: 'success', message: 'cancelled' })
      );
    }
  }

  /**
   * Handles the get event.
   *
   * @method
   * @name handleGet
   * @param {Electron.IpcMainEvent} event - The IPC Main Event.
   * @param {string} identifier - The identifier of the event to get.
   * @private
   */
  private handleGet(event: Electron.IpcMainEvent, identifier: string) {
    const cacheEntry = this.cache[identifier];
    if (cacheEntry) {
      event.sender.send(
        'plugin-manager',
        JSON.stringify({
          identifier: identifier,
          ...cacheEntry.progress,
          percentage: cacheEntry.percentage,
        })
      );
    } else {
      event.sender.send(
        'plugin-manager',
        JSON.stringify({
          type: 'error',
          message: 'No such operation in progress',
        })
      );
    }
  }
}

let shellEnvironmentPromise: Promise<NodeJS.ProcessEnv> | null = null;

/** Returns the cached login-shell changes merged with the current process environment. */
export async function getShellEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (!shellEnvironmentPromise) {
    shellEnvironmentPromise = getShellEnv()
      .then(environment => environmentOverrides(environment))
      .catch(error => {
        console.warn('Failed to get shell environment, using process.env:', error);
        return {};
      });
  }
  return { ...process.env, ...(await shellEnvironmentPromise) };
}

/**
 * Check if a port is available by attempting to create a server on it
 */
async function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();

    server.once('error', () => {
      resolve(false);
    });

    server.once('listening', () => {
      server.close(() => resolve(true));
    });

    try {
      server.listen({ port, host: INTERNAL_BACKEND_HOST, exclusive: true });
    } catch (err) {
      server.emit('error', err as NodeJS.ErrnoException);
    }
  });
}

/**
 * Find an available port starting from the default port
 * Tries to find a free port, skipping all occupied ports (including Headlamp)
 * @param startPort - First port to probe within the configured range.
 * @returns Available port number, or throws if no port found after MAX_PORT_ATTEMPTS
 */
async function findAvailablePort(startPort: number): Promise<number> {
  const endPort = defaultPort + MAX_PORT_ATTEMPTS - 1;
  for (let port = startPort; port <= endPort; port++) {
    // Probe the socket first so normal startup does not load and retain the
    // process-inspection dependency when the preferred port is free.
    const available = await isPortAvailable(port);

    if (available) {
      if (port !== startPort) {
        console.info(`Port ${startPort} is in use, using port ${port} instead`);
      }
      return port;
    }

    console.info(`Port ${port} is occupied, trying next port...`);
  }

  throw new BackendPortAllocationError(
    `Could not find an available port after ${MAX_PORT_ATTEMPTS} attempts starting from ${startPort}`
  );
}

async function startServer(
  flags: string[] = [],
  startPort = defaultPort
): Promise<ChildProcessWithoutNullStreams> {
  const defaultServerFilePath = isDev
    ? path.resolve('../backend/headlamp-server')
    : path.join(process.resourcesPath, './headlamp-server');
  // The bind-race E2E uses a fixture for one child generation. Retries must launch
  // the real backend so it remains Electron's direct child on every platform.
  const testServerFilePath = isDev ? process.env.HEADLAMP_E2E_BACKEND_PATH : undefined;
  const serverFilePath = testServerFilePath || defaultServerFilePath;
  delete process.env.HEADLAMP_E2E_BACKEND_PATH;

  actualPort = await findAvailablePort(startPort);

  let serverArgs: string[] = [
    `--listen-addr=${INTERNAL_BACKEND_HOST}`,
    `--port=${actualPort}`,
    '--app-name',
    productMetadata?.backendAppName ?? app.getName(),
  ];
  if (!!args.kubeconfig) {
    serverArgs = serverArgs.concat(['--kubeconfig', args.kubeconfig]);
  }

  let buildManifest: Record<string, any> = {};
  try {
    const manifestContent = await fsPromises.readFile(appBuildManifestPath, 'utf8');
    buildManifest = JSON.parse(manifestContent);
  } catch (err) {
    // If the manifest doesn't exist or can't be read, fall back to empty object
    buildManifest = {};
  }

  const proxyUrls = !!buildManifest && buildManifest['proxy-urls'];
  if (!!proxyUrls && proxyUrls.length > 0) {
    serverArgs = serverArgs.concat(['--proxy-urls', proxyUrls.join(',')]);
  }
  const bundledPlugins = path.join(process.resourcesPath, '.plugins');

  // Enable the Helm and dynamic cluster endpoints
  process.env.HEADLAMP_CONFIG_ENABLE_HELM = 'true';
  process.env.HEADLAMP_CONFIG_ENABLE_DYNAMIC_CLUSTERS = 'true';

  // Always allow kubeconfig changes (remove, rename clusters) when running
  // as the app — both in regular Electron mode and headless browser mode share
  // the same single-user security context.
  process.env.HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES = 'true';

  // Pass a token to the backend that can be used for auth on some routes
  process.env.HEADLAMP_BACKEND_TOKEN = backendToken;

  // Set the bundled plugins in addition to the user's plugins.
  try {
    const stat = await fsPromises.stat(bundledPlugins);
    if (stat.isDirectory()) {
      const entries = await fsPromises.readdir(bundledPlugins);
      if (entries.length !== 0) {
        process.env.HEADLAMP_STATIC_PLUGINS_DIR = bundledPlugins;
      }
    }
  } catch (err) {
    // Directory doesn't exist or is not readable — ignore and continue.
  }

  let extendedEnv;
  try {
    extendedEnv = await getShellEnv();
  } catch (error) {
    console.error('Failed to get shell environment, using default:', error);
    extendedEnv = process.env;
  }
  const managedPolicy = await loadManagedPolicy({
    userDataPath: app.getPath('userData'),
    env: extendedEnv,
    productName: productMetadata?.productName ?? app.getName(),
    appId: readMacOSAppId(appBuildManifest),
    backendExecutable: defaultServerFilePath,
  });
  if (managedPolicy.adminSettingsPath) {
    serverArgs.push('--settings', managedPolicy.adminSettingsPath);
  }

  serverArgs = serverArgs.concat([
    '--plugins-dir',
    defaultPluginsDir(),
    '--user-plugins-dir',
    defaultUserPluginsDir(),
    '--kubeconfig-dir',
    defaultKubeConfigsDir(),
  ]);

  serverArgs = serverArgs.concat(flags);
  const launch = spawnBackendWithManagedPolicy(
    spawn,
    serverFilePath,
    serverArgs,
    args as BackendPolicyCommandLine,
    managedPolicy,
    extendedEnv
  );
  console.log('arguments passed to backend server', launch.commandLine);
  logPolicyDiagnostics(launch.diagnostics);
  return launch.process;
}

/**
 * Are we running inside WSL?
 * @returns true if we are running inside WSL.
 */
async function isWSL(): Promise<boolean> {
  // Cheap platform check first to avoid reading /proc on non-Linux platforms.
  if (platform() !== 'linux') {
    return false;
  }

  try {
    const data = await fsPromises.readFile('/proc/version', {
      encoding: 'utf8',
    });
    const lower = data.toLowerCase();
    return lower.includes('microsoft') || lower.includes('wsl');
  } catch {
    return false;
  }
}

let serverProcess: ChildProcessWithoutNullStreams | null;
let intentionalQuit: boolean;
let serverProcessQuit: boolean;
/** Child processes that emitted the trusted post-bind readiness marker. */
const readyServerProcesses = new WeakSet<ChildProcessWithoutNullStreams>();

function quitServerProcess() {
  if ((!serverProcess || serverProcessQuit) && process.platform !== 'win32') {
    console.error('server process already not running');
    return;
  }

  intentionalQuit = true;
  console.info('stopping server process...');

  if (!serverProcess) {
    return;
  }

  serverProcess.stdin.destroy();
  // @todo: should we try and end the process a bit more gracefully?
  //       What happens if the kill signal doesn't kill it?
  serverProcess.kill();

  serverProcess = null;
}

function getAcceleratorForPlatform(navigation: 'left' | 'right') {
  switch (platform()) {
    case 'darwin':
      return navigation === 'right' ? 'Cmd+]' : 'Cmd+[';
    case 'win32':
      return navigation === 'right' ? 'Alt+Right' : 'Alt+Left';
    default:
      return navigation === 'right' ? 'Alt+Right' : 'Alt+Left';
  }
}

function getZoomInAccelerator() {
  return platform() === 'darwin' ? 'CmdOrCtrl+Plus' : 'CmdOrCtrl+=';
}

function getDefaultAppMenu(): AppMenu[] {
  const isMac = process.platform === 'darwin';

  const sep = { type: 'separator' };
  const aboutMenu = {
    label: i18n.t('About'),
    role: 'about',
    id: 'original-about',
    afterPlugins: true,
  };
  const quitMenu = {
    label: i18n.t('Quit'),
    role: 'quit',
    id: 'original-quit',
  };
  const selectAllMenu = {
    label: i18n.t('Select All'),
    role: 'selectAll',
    id: 'original-select-all',
  };
  const deleteMenu = {
    label: i18n.t('Delete'),
    role: 'delete',
    id: 'original-delete',
  };

  const appMenu = [
    // { role: 'appMenu' }
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              aboutMenu,
              sep,
              {
                label: i18n.t('Services'),
                role: 'services',
                id: 'original-services',
              },
              sep,
              {
                label: i18n.t('Hide'),
                role: 'hide',
                id: 'original-hide',
              },
              {
                label: i18n.t('Hide Others'),
                role: 'hideothers',
                id: 'original-hide-others',
              },
              {
                label: i18n.t('Show All'),
                role: 'unhide',
                id: 'original-show-all',
              },
              sep,
              quitMenu,
            ],
          },
        ]
      : []),
    // { role: 'fileMenu' }
    {
      label: i18n.t('File'),
      id: 'original-file',
      submenu: [
        isMac
          ? {
              label: i18n.t('Close'),
              role: 'close',
              id: 'original-close',
            }
          : quitMenu,
      ],
    },
    // { role: 'editMenu' }
    {
      label: i18n.t('Edit'),
      id: 'original-edit',
      submenu: [
        {
          label: i18n.t('Cut'),
          role: 'cut',
          id: 'original-cut',
        },
        {
          label: i18n.t('Copy'),
          role: 'copy',
          id: 'original-copy',
        },
        {
          label: i18n.t('Paste'),
          role: 'paste',
          id: 'original-paste',
        },
        ...(isMac
          ? [
              {
                label: i18n.t('Paste and Match Style'),
                role: 'pasteAndMatchStyle',
                id: 'original-paste-and-match-style',
              },
              deleteMenu,
              selectAllMenu,
              sep,
              {
                label: i18n.t('Speech'),
                id: 'original-speech',
                submenu: [
                  {
                    label: i18n.t('Start Speaking'),
                    role: 'startspeaking',
                    id: 'original-start-speaking',
                  },
                  {
                    label: i18n.t('Stop Speaking'),
                    role: 'stopspeaking',
                    id: 'original-stop-speaking',
                  },
                ],
              },
            ]
          : [deleteMenu, sep, selectAllMenu]),
      ],
    },
    // { role: 'viewMenu' }
    {
      label: i18n.t('View'),
      id: 'original-view',
      submenu: [
        {
          label: i18n.t('Toggle Developer Tools'),
          role: 'toggledevtools',
          id: 'original-toggle-dev-tools',
        },
        sep,
        {
          label: i18n.t('Reset Zoom'),
          id: 'original-reset-zoom',
          accelerator: 'CmdOrCtrl+0',
          click: () => setZoom(1.0),
        },
        {
          label: i18n.t('Zoom In'),
          id: 'original-zoom-in',
          accelerator: getZoomInAccelerator(),
          click: () => adjustZoom(0.1),
        },
        {
          label: i18n.t('Zoom Out'),
          id: 'original-zoom-out',
          accelerator: 'CmdOrCtrl+-',
          click: () => adjustZoom(-0.1),
        },
        sep,
        {
          label: i18n.t('Toggle Fullscreen'),
          role: 'togglefullscreen',
          id: 'original-toggle-fullscreen',
        },
      ],
    },
    {
      label: i18n.t('Navigate'),
      id: 'original-navigate',
      submenu: [
        {
          label: i18n.t('Reload'),
          role: 'forcereload',
          id: 'original-force-reload',
        },
        sep,
        {
          label: i18n.t('Go to Home'),
          role: 'homescreen',
          id: 'original-home-screen',
          click: () => {
            mainWindow?.loadURL(startUrl);
          },
        },
        {
          label: i18n.t('Go Back'),
          role: 'back',
          id: 'original-back',
          accelerator: getAcceleratorForPlatform('left'),
          enabled: false,
          click: () => {
            mainWindow?.webContents.goBack();
          },
        },
        {
          label: i18n.t('Go Forward'),
          role: 'forward',
          id: 'original-forward',
          accelerator: getAcceleratorForPlatform('right'),
          enabled: false,
          click: () => {
            mainWindow?.webContents.goForward();
          },
        },
      ],
    },
    {
      label: i18n.t('Window'),
      id: 'original-window',
      submenu: [
        {
          label: i18n.t('Minimize'),
          role: 'minimize',
          id: 'original-minimize',
        },
        ...(isMac
          ? [
              sep,
              {
                label: i18n.t('Bring All to Front'),
                role: 'front',
                id: 'original-front',
              },
              sep,
              {
                label: i18n.t('Window'),
                role: 'window',
                id: 'original-window',
              },
            ]
          : [
              {
                label: i18n.t('Close'),
                role: 'close',
                id: 'original-close',
              },
            ]),
      ],
    },
    {
      label: i18n.t('Help'),
      role: 'help',
      id: 'original-help',
      afterPlugins: true,
      submenu: [
        {
          label: i18n.t('Documentation'),
          id: 'original-documentation',
          url: 'https://headlamp.dev/docs/latest/',
        },
        {
          label: i18n.t('Open an Issue'),
          id: 'original-open-issue',
          url: 'https://github.com/kubernetes-sigs/headlamp/issues',
        },
        {
          label: i18n.t('About'),
          id: 'original-about-help',
        },
      ],
    },
  ] as AppMenu[];

  return appMenu;
}

let loadFullMenu = false;
let currentMenu: AppMenu[] = [];

function setMenu(appWindow: BrowserWindow | null, newAppMenu: AppMenu[] = []) {
  let appMenu = newAppMenu;
  if (appMenu?.length === 0) {
    appMenu = getDefaultAppMenu();
  }

  let menu: Electron.Menu;
  try {
    const menuTemplate: (MenuItemConstructorOptions | MenuItem)[] =
      menusToTemplate(appWindow, appMenu, loadFullMenu, {
        startUrl,
        openExternal: url => shell.openExternal(url),
        openAboutDialog: () => appWindow?.webContents.send('open-about-dialog'),
        adjustZoom,
        setZoom,
      }) || [];
    menu = Menu.buildFromTemplate(menuTemplate);
  } catch (e) {
    console.error(`Failed to build menus from template ${appMenu}:`, e);
    return;
  }

  currentMenu = appMenu;
  Menu.setApplicationMenu(menu);
}

function updateMenuLabels(menus: AppMenu[]) {
  let menusToProcess = getDefaultAppMenu();
  const defaultMenusObj: { [key: string]: AppMenu } = {};

  // Add all default menus in top levels and in submenus to an object:
  // id -> menu.
  while (menusToProcess.length > 0) {
    const menu = menusToProcess.shift()!;
    // Do not process menus that have no ids, otherwise we cannot be
    // sure which one is which.
    if (!menu.id) {
      continue;
    }
    defaultMenusObj[menu.id] = menu;
    if (menu.submenu) {
      menusToProcess = [...menusToProcess, ...menu.submenu];
    }
  }

  // Add all current menus in top levels and in submenus to a list.
  menusToProcess = [...menus];
  const menusList: AppMenu[] = [];
  while (menusToProcess.length > 0) {
    const menu = menusToProcess.shift()!;
    menusList.push(menu);

    if (menu.submenu) {
      menusToProcess = [...menusToProcess, ...menu.submenu];
    }
  }

  // Replace all labels with default labels if the default and current
  // menu ids are the same.
  menusList.forEach(menu => {
    if (!!menu.label && defaultMenusObj[menu.id]) {
      menu.label = defaultMenusObj[menu.id].label;
    }
  });
}

async function getRunningHeadlampPIDs() {
  // Process inspection is only needed during cleanup, not normal startup.
  const { default: findProcess } = await import('find-process');
  const processes = await findProcess('name', 'headlamp-server.*');
  // Only consider processes owned by the current user: on shared machines
  // (e.g. Windows remote desktop servers) other users run their own
  // headlamp-server and we must never touch those.
  const ownPids = await filterUserOwnedPids(processes.map(pInfo => pInfo.pid));
  if (ownPids.length === 0) {
    return null;
  }

  return ownPids;
}

function killProcess(pid: number) {
  if (process.platform === 'win32') {
    // Otherwise on Windows the process will stick around.
    execFileSync('taskkill', ['/pid', String(pid), '/T', '/F']);
  } else {
    process.kill(pid, 'SIGHUP');
  }
}

const ZOOM_FILE_PATH = path.join(app.getPath('userData'), 'headlamp-config.json');
let cachedZoom: number = DEFAULT_ZOOM_FACTOR;

function applyZoom(forceRefresh = false) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  const wc = mainWindow.webContents;
  // The window may be mid-close (e.g. deferred scheduleApplyZoom callbacks);
  // setZoomFactor on a destroyed WebContents throws.
  if (!wc || wc.isDestroyed()) {
    return;
  }

  // Chromium's renderer process skips re-calculating layout and re-scaling
  // newly painted DOM elements if it believes the zoom factor is already set
  // to cachedZoom (e.g. on in-page SPA navigation or window focus/restore).
  // Nudging the zoomFactor slightly (±0.001) forces Chromium to recognize
  // a factor change and re-layout/repaint the page, then we immediately restore
  // it to the target cachedZoom.
  if (forceRefresh && cachedZoom !== DEFAULT_ZOOM_FACTOR) {
    let nudge = clampZoom(cachedZoom + 0.001);
    if (nudge === cachedZoom) {
      nudge = clampZoom(cachedZoom - 0.001);
    }
    wc.setZoomFactor(nudge);
  }
  wc.setZoomFactor(cachedZoom);
}

function scheduleApplyZoom(forceRefresh = false) {
  applyZoom(forceRefresh);
  setImmediate(() => {
    applyZoom(forceRefresh);

    // Re-grab webContents: the window may have closed since scheduling.
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    const wc = mainWindow.webContents;
    if (!wc || wc.isDestroyed()) {
      return;
    }

    wc.executeJavaScript(
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
    )
      .then(() => applyZoom(forceRefresh))
      .catch(() => {});
  });
}

function setZoom(factor: number) {
  cachedZoom = clampZoom(factor);
  applyZoom(false);
  saveZoomFactor(ZOOM_FILE_PATH, cachedZoom);
}

function adjustZoom(delta: number) {
  setZoom(cachedZoom + delta);
}

// React Router in the frontend renderer sends 'route-changed' after rendering
// and painting a new route; re-apply zoom with forceRefresh to ensure the new view
// is rendered at the correct scale. Registered outside createWindow so it is not
// re-attached multiple times when the window is reopened (e.g. on macOS activate).
ipcMain.on('route-changed', () => {
  scheduleApplyZoom(true);
});

function startElectron() {
  console.info('App starting...');

  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    app.quit();
    return;
  }

  // Increase max listeners to prevent false positive warnings
  // The app legitimately needs multiple IPC listeners (currently 11)
  // Default is 10, setting to 20 provides headroom for future additions
  ipcMain.setMaxListeners(20);

  /** Sends the launch token only after the current backend generation is ready. */
  async function sendBackendToken(event: IpcMainEvent): Promise<void> {
    const requestedBackendReady = backendReady;
    try {
      await requestedBackendReady;
    } catch {
      return;
    }
    if (
      requestedBackendReady !== backendReady ||
      !backendCredentialsAvailable ||
      !isFromMainWindowFrame(event)
    ) {
      return;
    }
    event.sender.send('backend-token', backendToken);
  }
  ipcMain.on('request-backend-token', sendBackendToken);

  /**
   * Sends the selected port after the internal backend accepts its launch token.
   *
   * @param event - Backend-port request from the trusted main renderer frame.
   */
  async function sendBackendPort(event: IpcMainEvent): Promise<void> {
    const requestedBackendReady = backendReady;
    try {
      await requestedBackendReady;
    } catch {
      return;
    }
    if (
      requestedBackendReady !== backendReady ||
      !backendCredentialsAvailable ||
      !isFromMainWindowFrame(event)
    ) {
      return;
    }
    event.sender.send('backend-port', actualPort);
  }
  ipcMain.on('request-backend-port', sendBackendPort);

  let appVersion: string;
  if (isDev && process.env.HEADLAMP_APP_VERSION) {
    appVersion = process.env.HEADLAMP_APP_VERSION;
    console.debug(`Overridding app version to ${appVersion}`);
  } else {
    appVersion = app.getVersion();
  }

  console.log('Check for updates: ', shouldCheckForUpdates);

  /**
   * Starts the bundled backend and waits for its trusted post-bind output marker.
   *
   * Renderer readiness is released only after the spawned child reports a successful
   * socket bind. If the child loses the port-allocation race, startup is retried
   * with a newly selected port without sending the token to the port owner.
   *
   * @param startPort - First port to consider for this startup attempt.
   * @returns The backend child process that owns the selected listening socket.
   * @throws When the backend exits before binding its selected port.
   */
  async function startInternalBackend(
    startPort = defaultPort
  ): Promise<ChildProcessWithoutNullStreams> {
    const startedServerProcess = await startServer([], startPort);
    serverProcess = startedServerProcess;
    serverProcessQuit = false;
    attachServerEventHandlers(startedServerProcess);
    let stopObservingReadiness = () => {};
    /** Reports when this spawned child confirms that it owns the listening socket. */
    const readyOutcome = new Promise<InternalBackendReadyOutcome>(resolve => {
      stopObservingReadiness = observeInternalBackendReady(startedServerProcess.stdout, () => {
        resolve({ type: 'ready' });
      });
    });
    /** Reports an exit that occurs before trusted post-bind readiness. */
    const exitOutcome = new Promise<InternalBackendExitOutcome | InternalBackendErrorOutcome>(
      resolve => {
        startedServerProcess.once('exit', exitCode => {
          stopObservingReadiness();
          resolve({ type: 'exit', exitCode });
        });
        startedServerProcess.once('error', error => {
          stopObservingReadiness();
          resolve({ type: 'error', error });
        });
      }
    );
    /** Prevents malformed or missing child output from blocking desktop startup forever. */
    let readinessTimeout: NodeJS.Timeout | undefined;
    const timeoutOutcome = new Promise<InternalBackendTimeoutOutcome>(resolve => {
      readinessTimeout = setTimeout(
        () => resolve({ type: 'timeout' }),
        INTERNAL_BACKEND_READY_TIMEOUT_MS
      );
    });
    /** First terminal startup outcome for this child process. */
    const outcome = await Promise.race([readyOutcome, exitOutcome, timeoutOutcome]);
    clearTimeout(readinessTimeout);
    stopObservingReadiness();

    if (outcome.type === 'timeout') {
      startedServerProcess.kill();
      throw new Error(
        `Backend did not become ready within ${INTERNAL_BACKEND_READY_TIMEOUT_MS} ms`
      );
    }

    if (outcome.type === 'error') {
      throw new Error(`Backend failed to start: ${outcome.error.message}`, {
        cause: outcome.error,
      });
    }
    if (outcome.type === 'exit') {
      if (outcome.exitCode === SERVER_ADDRESS_IN_USE_EXIT_CODE) {
        console.warn('Server failed to start because its selected port became occupied; retrying');
        return startInternalBackend(actualPort + 1);
      }
      throw new Error(`Backend exited before becoming ready with code ${outcome.exitCode}`);
    }

    readyServerProcesses.add(startedServerProcess);
    backendCredentialsAvailable = true;
    resolveBackendReady();
    return startedServerProcess;
  }

  async function startServerIfNeeded() {
    if (useExternalServer) {
      await waitForExternalBackend(actualPort, backendToken);
      backendCredentialsAvailable = true;
      return;
    }
    if (!useExternalServer) {
      if (
        backendCredentialsAvailable &&
        serverProcess &&
        serverProcess.exitCode === null &&
        !serverProcess.killed
      ) {
        return;
      }
      if (backendReadyState !== 'pending') {
        resetBackendReady();
      }
      try {
        // Try to start the server (it will find an available port)
        await startInternalBackend();
      } catch (error: unknown) {
        if (!(error instanceof BackendPortAllocationError)) {
          const message = error instanceof Error ? error.message : String(error);
          rejectBackendStartup(error instanceof Error ? error : new Error(message));
          console.error('Backend failed to start:', message);
          dialog.showErrorBox(i18n.t('Failed to start'), message);
          mainWindow?.close();
          return;
        }

        // Failed to find an available port after all attempts
        const message = error instanceof Error ? error.message : String(error);
        console.error('Failed to find an available port:', message);

        if (!mainWindow) {
          rejectBackendStartup(error instanceof Error ? error : new Error(message));
          console.error('Cannot show dialog - no main window available');
          return;
        }

        // Ask user if they want to kill existing Headlamp processes and retry
        const headlampPIDs = await getRunningHeadlampPIDs();

        if (headlampPIDs && headlampPIDs.length > 0) {
          const resp = dialog.showMessageBoxSync(mainWindow, {
            title: i18n.t('No available ports'),
            message: i18n.t(
              'Could not find an available port. There are processes running on ports {{startPort}}-{{endPort}}. Terminate these processes and retry?',
              { startPort: defaultPort, endPort: defaultPort + MAX_PORT_ATTEMPTS - 1 }
            ),
            type: 'warning',
            buttons: [i18n.t('Terminate and Retry'), i18n.t('Quit')],
          });

          if (resp === 0) {
            // User chose to terminate and retry
            console.info(`Terminating ${headlampPIDs.length} Headlamp process(es)...`);
            headlampPIDs.forEach(pid => {
              try {
                killProcess(pid);
              } catch (e: unknown) {
                const killMessage = e instanceof Error ? e.message : String(e);
                console.error(
                  `Failed to kill headlamp-server process with PID ${pid}: ${killMessage}`
                );
              }
            });

            // Wait for processes to be killed
            await new Promise(resolve => setTimeout(resolve, 1000));

            // Retry starting the server
            try {
              await startInternalBackend();
            } catch (retryError: unknown) {
              const retryMessage =
                retryError instanceof Error ? retryError.message : String(retryError);
              rejectBackendStartup(
                retryError instanceof Error ? retryError : new Error(retryMessage)
              );
              console.error('Failed to start server after killing processes:', retryMessage);
              dialog.showErrorBox(
                i18n.t('Failed to start'),
                i18n.t('Could not start the server even after terminating existing processes.')
              );
              mainWindow.close();
            }
          } else {
            // User chose to quit
            rejectBackendStartup(error instanceof Error ? error : new Error(message));
            mainWindow.close();
          }
        } else {
          // No Headlamp processes found, but still can't find a port
          rejectBackendStartup(error instanceof Error ? error : new Error(message));
          dialog.showErrorBox(
            i18n.t('No available ports'),
            i18n.t(
              'Could not find an available port in the range {{startPort}}-{{endPort}}. Please free up a port and try again.',
              { startPort: defaultPort, endPort: defaultPort + MAX_PORT_ATTEMPTS - 1 }
            )
          );
          mainWindow.close();
        }
      }
    }
  }

  async function createWindow() {
    // WSL has a problem with full size window placement, so make it smaller.
    const withMargin = await isWSL();
    const { width, height } = windowSize(screen.getPrimaryDisplay().workAreaSize, withMargin);

    // Flush any pending debounced zoom save before reading so reopening the
    // window immediately after a zoom change reads the latest factor.
    flushZoomFactorSave();

    // Load before constructing the window so no await sits between window
    // creation and the 'closed' handler; closing during the read would
    // otherwise leave a destroyed window that later loadURL/menu calls throw on.
    cachedZoom = await loadZoomFactor(ZOOM_FILE_PATH);
    mainWindow = new BrowserWindow({
      width,
      height,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: `${__dirname}/preload.js`,
      },
    });
    const privatePluginCapabilities = setupRunCmdHandlers(
      mainWindow,
      ipcMain,
      productPluginCommandPolicy,
      startUrl,
      undefined,
      isDev,
      areDevelopmentPluginsEnabled
    );
    setupClusterRegistrationHandler(
      mainWindow,
      ipcMain,
      privatePluginCapabilities?.authorizeClusterRegistration,
      appBuildManifest,
      isDev ? path.join(__dirname, '..', 'resources') : process.resourcesPath,
      startUrl
    );
    // Register after command capabilities (absent authorization denies every
    // request) and before the protocol handler can become ready for this window.
    setupGitHubOAuth({
      mainWindow,
      trustedStartUrl: startUrl,
      protocolScheme,
      config: appBuildManifest.githubOAuth,
      isDev,
      authorizeGitHubOAuth: privatePluginCapabilities?.authorizeGitHubOAuth,
      isGitHubOAuthCapabilityLive: privatePluginCapabilities?.isGitHubOAuthCapabilityLive,
    });
    protocolHandler.attachToWebContents(mainWindow.webContents);

    applyZoom();

    // Load the frontend
    mainWindow.loadURL(startUrl);

    setMenu(mainWindow, currentMenu);

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      // allow urls belonging to the app's own frontend to open in electron
      if (isAppUrl(url, startUrl)) {
        return { action: 'allow' };
      }
      // otherwise open url in a browser and prevent default, but only for
      // safe schemes; renderer-supplied custom schemes never reach the OS.
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url);
      }
      return { action: 'deny' };
    });

    mainWindow.webContents.on('did-start-navigation', () => {
      const navigateMenu = Menu.getApplicationMenu()?.getMenuItemById('original-navigate')?.submenu;
      const goBackMenu = navigateMenu?.getMenuItemById('original-back');
      if (!!goBackMenu) {
        goBackMenu.enabled = mainWindow?.webContents.canGoBack() || false;
      }

      const goForwardMenu = navigateMenu?.getMenuItemById('original-forward');
      if (!!goForwardMenu) {
        goForwardMenu.enabled = mainWindow?.webContents.canGoForward() || false;
      }
    });

    mainWindow.webContents.on('did-finish-load', () => {
      scheduleApplyZoom(true);
    });

    mainWindow.webContents.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (isMainFrame) {
        scheduleApplyZoom(true);
      }
    });

    mainWindow.webContents.on('zoom-changed', (_event, zoomDirection) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      const wc = mainWindow.webContents;
      if (!wc || wc.isDestroyed()) {
        return;
      }

      const delta = zoomDirection === 'in' ? 0.1 : -0.1;
      adjustZoom(delta);
    });

    // Electron can visually reset zoom after SPA navigation or when the window regains focus.
    mainWindow.on('focus', () => scheduleApplyZoom(true));
    mainWindow.on('show', () => scheduleApplyZoom(true));

    mainWindow.webContents.on('dom-ready', () => {
      const defaultMenu = getDefaultAppMenu();
      loadFullMenu = false;
      setMenu(mainWindow, defaultMenu);
      const currentMenu = JSON.parse(JSON.stringify(defaultMenu));
      mainWindow?.webContents.send('currentMenu', currentMenu);
    });

    mainWindow.on('close', event => {
      if (process.platform === 'darwin' && hasTray && !isQuitting) {
        event.preventDefault();
        mainWindow?.hide();
        return;
      }
      isQuitting = true;
      app.quit();
    });

    mainWindow.on('closed', () => {
      cleanupGitHubOAuth();
      mainWindow = null;
    });

    // Work around cookies not being saved because file:// and the backend origin
    // are treated as a cross-site request.
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      const backendOrigin = `http://${INTERNAL_BACKEND_HOST}:${actualPort}`;
      if (details.url === backendOrigin || details.url.startsWith(`${backendOrigin}/`)) {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Set-Cookie':
              details.responseHeaders?.['Set-Cookie']?.map(it =>
                it.replace('SameSite=Strict', 'SameSite=None;Secure=true')
              ) ?? [],
          },
        });
      } else {
        callback(details);
      }
    });

    /*
    if a library is trying to open a url other than app url in electron take it
    to the default browser
    */
    mainWindow.webContents.on('will-navigate', (event, encodedUrl) => {
      if (isAppUrl(encodedUrl, startUrl)) {
        return;
      }
      event.preventDefault();
      // Only safe schemes reach the OS shell opener.
      if (isSafeExternalUrl(encodedUrl)) {
        shell.openExternal(encodedUrl);
      }
    });

    i18n.on('languageChanged', () => {
      updateMenuLabels(currentMenu);
      setMenu(mainWindow, currentMenu);
    });

    ipcMain.handle('oidc-logout', async (event, cluster: unknown) => {
      if (!mainWindow || !isFromMainWindowFrame(event, mainWindow)) {
        throw new Error('OIDC logout IPC request rejected');
      }
      const { openOIDCLogout } = await import('./oidcLogout');
      await openOIDCLogout(
        mainWindow,
        `http://${INTERNAL_BACKEND_HOST}:${actualPort}`,
        backendToken,
        cluster
      );
    });

    ipcMain.on('appConfig', event => {
      if (!isFromMainWindowFrame(event, mainWindow)) {
        return;
      }
      event.sender.send('appConfig', {
        checkForUpdates: shouldCheckForUpdates,
        appVersion,
        protocolScheme,
      });
    });

    ipcMain.handle('get-legal-documents', () =>
      legalDocuments.map(({ id, title }) => ({ id, title }))
    );
    ipcMain.handle('get-legal-document', (_event, id: unknown) =>
      readLegalDocument(legalDocumentsResourcePath, legalDocuments, id)
    );

    ipcMain.on('pluginsLoaded', event => {
      if (!isFromMainWindowFrame(event, mainWindow)) {
        return;
      }
      loadFullMenu = true;
      console.info('Plugins are loaded. Loading full menu.');
      setMenu(mainWindow, currentMenu);
    });

    ipcMain.on('setMenu', (event: IpcMainEvent, menus: any) => {
      if (!mainWindow || !isFromMainWindowFrame(event, mainWindow)) {
        return;
      }

      // We don't even process this call if we're running in headless mode.
      if (isHeadlessMode) {
        console.log('Ignoring menu change from plugins because of headless mode.');
        return;
      }

      // Ignore the menu change if we received null.
      if (!menus) {
        console.log('Ignoring menu change from plugins because null was sent.');
        return;
      }

      // We update the menu labels here in case the language changed between the time
      // the original menu was sent to the renderer and the time it was received here.
      updateMenuLabels(menus);
      setMenu(mainWindow, menus);
    });

    ipcMain.on('locale', (event: IpcMainEvent, newLocale: string) => {
      if (!isFromMainWindowFrame(event, mainWindow)) {
        return;
      }
      if (!!newLocale && i18n.language !== newLocale) {
        i18n.changeLanguage(newLocale);
      }
    });

    ipcMain.on('request-tray-icon', event => {
      if (!isFromMainWindowFrame(event, mainWindow)) {
        return;
      }
      event.sender.send('tray-icon', isTrayIconEnabled());
    });

    ipcMain.on('set-tray-icon', (event: IpcMainEvent, enabled: boolean) => {
      if (!isFromMainWindowFrame(event, mainWindow) || typeof enabled !== 'boolean') {
        return;
      }
      applyTrayIconSetting(enabled);
    });

    setupDevelopmentPluginsHandlers(mainWindow, ipcMain, startUrl);

    setupSecureStorageHandlers(mainWindow, startUrl);

    new PluginManagerEventListeners(mainWindow).setupEventHandlers();

    // Handle opening plugin folder in file explorer
    ipcMain.on(
      'open-plugin-folder',
      (
        event: IpcMainEvent,
        pluginInfo: { folderName: string; type: 'development' | 'user' | 'shipped' }
      ) => {
        if (!isFromMainWindowFrame(event, mainWindow)) {
          return;
        }

        // The IPC payload comes from the renderer and isn't trusted.
        if (!pluginInfo || typeof pluginInfo.folderName !== 'string') {
          return;
        }

        let baseDir: string | null = null;

        if (pluginInfo.type === 'user') {
          baseDir = defaultUserPluginsDir();
        } else if (pluginInfo.type === 'development') {
          baseDir = defaultPluginsDir();
        } else if (pluginInfo.type === 'shipped') {
          baseDir = path.join(process.resourcesPath, '.plugins');
        }

        if (!baseDir) {
          return;
        }

        const folderPath = path.join(baseDir, pluginInfo.folderName);

        // pluginInfo.folderName comes from the renderer and isn't trusted, so
        // make sure the resolved path still lives inside the expected plugin
        // directory before revealing it. Without this, a folderName like
        // "../../../../etc" resolves outside baseDir entirely, and the reveal
        // would point a file manager window at an arbitrary location.
        if (!isPathWithinDirectory(baseDir, folderPath)) {
          console.error(`Refusing to open plugin folder outside of ${baseDir}: ${folderPath}`);
          return;
        }

        // Staying inside the plugins directory is not enough: a folderName like
        // "some-plugin/bin/tool.exe" resolves to a file in there, and revealing
        // a file selects it inside its parent folder rather than opening the
        // plugin's own. This channel reveals plugin folders, so refuse anything
        // that is not an existing directory.
        if (!isExistingDirectory(folderPath)) {
          console.error(`Refusing to open plugin path that is not a directory: ${folderPath}`);
          return;
        }

        // Reveal the plugin directory in the OS file manager without opening or launching it.
        shell.showItemInFolder(folderPath);
      }
    );

    // Also add bundled plugin bin directories to PATH
    const bundledPlugins = path.join(process.resourcesPath, '.plugins');
    const bundledPluginBinDirs = getPluginBinDirectories(bundledPlugins);
    if (bundledPluginBinDirs.length > 0) {
      addToPath(bundledPluginBinDirs, 'bundled plugin');
    }

    // Add the installed plugins as well
    const userPluginBinDirs = getPluginBinDirectories(defaultUserPluginsDir());
    if (userPluginBinDirs.length > 0) {
      addToPath(userPluginBinDirs, 'userPluginBinDirs plugin');
    }

    if (ENABLE_MCP) {
      const configPath = path.join(app.getPath('userData'), 'mcp-tools-config.json');
      const settingsPath = path.join(app.getPath('userData'), 'mcp-tools-settings.json');
      mcpClient = new MCPClient(configPath, settingsPath, ensureCertificates, startUrl);
      await mcpClient.initialize();
      mcpClient.setMainWindow(mainWindow);
    }
  }

  if (waitForWindowsVMDetection(windowsVMDetection)) {
    console.info('Disabling GPU hardware acceleration. Reason: running in a Windows VM.');
    app.disableHardwareAcceleration();
  }

  function buildTrayOptions() {
    return {
      backendToken,
      createWindow,
      getBackendPort: () => actualPort,
      getMainWindow: () => mainWindow,
      isBackendAvailable: () => backendCredentialsAvailable,
      isDev,
      trayIcon: productMetadata?.trayIcon,
      quit: () => {
        isQuitting = true;
        app.quit();
      },
    };
  }

  /**
   * Applies the system tray preference at runtime: persists it, then creates or
   * removes the tray so the change takes effect without restarting the app.
   */
  function applyTrayIconSetting(enabled: boolean) {
    setTrayIconEnabled(enabled);

    if (enabled && !isHeadlampTrayCreated()) {
      hasTray = createHeadlampTray(buildTrayOptions());
    } else if (!enabled && isHeadlampTrayCreated()) {
      cleanupHeadlampTray();
      hasTray = false;
    }
  }

  /**
   * Starts the backend and application window in the required order.
   *
   * @returns A promise that resolves after the backend and window are ready.
   */
  let startupPromise: Promise<void> | null = null;

  function startBackendAndWindow(): Promise<void> {
    if (!startupPromise) {
      startupPromise = (async () => {
        if (useExternalServer) {
          await startServerIfNeeded();
          await createWindow();
          return;
        }

        await Promise.all([startServerIfNeeded(), createWindow()]);
      })().finally(() => {
        startupPromise = null;
      });
    }

    return startupPromise;
  }

  app.on('ready', async () => {
    await startBackendAndWindow();
    hasTray = createHeadlampTray(buildTrayOptions());
  });
  app.on('activate', async function () {
    if (!mainWindow) {
      await startBackendAndWindow();
    }
  });

  app.on('window-all-closed', () => {
    if (!hasTray) {
      app.quit();
    }
  });

  app.once('before-quit', async () => {
    isQuitting = true;
    // Persist any zoom change still waiting on the debounced save.
    flushZoomFactorSave();
    cleanupGitHubOAuth();
    cleanupHeadlampTray();
    hasTray = false;
    i18n.off('languageChanged');
    if (mainWindow) {
      mainWindow.removeAllListeners('close');
    }

    if (mcpClient) {
      try {
        await mcpClient.cleanup();
        mcpClient = null;
      } catch (err) {
        console.error('Failed to clean up mcpClient:', err);
      }
    }
  });
}

if (!isRunningScript) {
  app.on('quit', quitServerProcess);
}

/**
 * add some error handlers to the serverProcess.
 * @param  {ChildProcess} serverProcess to attach the error handlers to.
 */
function attachServerEventHandlers(startedServerProcess: ChildProcessWithoutNullStreams) {
  startedServerProcess.on('error', err => {
    console.error(`server process failed to start: ${err}`);
  });

  startedServerProcess.stdout.on('data', data => {
    console.info(`server process stdout: ${data}`);
  });

  startedServerProcess.stderr.on('data', data => {
    const sterrMessage = `server process stderr: ${data}`;
    if (data && data.indexOf && data.indexOf('Requesting') !== -1) {
      // The server prints out urls it's getting, which aren't errors.
      console.info(sterrMessage);
    } else {
      console.error(sterrMessage);
    }
  });

  startedServerProcess.on('exit', () => {
    if (serverProcess !== startedServerProcess || !readyServerProcesses.has(startedServerProcess)) {
      return;
    }
    backendCredentialsAvailable = false;
    resetBackendReady();
    if (!intentionalQuit && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('backend-unavailable');
    }
  });

  startedServerProcess.on('close', (code, signal) => {
    const closeMessage = `server process process exited with code:${code} signal:${signal}`;
    if (!intentionalQuit) {
      // @todo: message mainWindow, or loadURL to an error url?
      console.error(closeMessage);
    } else {
      console.info(closeMessage);
    }
    if (serverProcess === startedServerProcess) {
      serverProcessQuit = true;
    }
  });
}

if (isHeadlessMode) {
  startServer(['-html-static-dir', path.join(process.resourcesPath, './frontend')])
    .then(serverProcess => {
      attachServerEventHandlers(serverProcess);

      // Give 1s for backend to start
      setTimeout(() => shell.openExternal(`http://localhost:${actualPort}`), 1000);
    })
    .catch(error => {
      console.error('Failed to start headless server:', error);
      app.exit(1);
    });
} else {
  if (!isRunningScript) {
    startElectron();
  }
}
