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

import { app, BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import { MenuItemConstructorOptions } from 'electron/main';
import fs from 'node:fs';
import path from 'path';
import { loadSettings, saveSettings, SETTINGS_PATH } from './settings';

const TRAY_SETTING_KEY = 'enableSystemTray';

type ClusterStatus = {
  name: string;
  status: 'ok' | 'error' | 'unknown';
  error?: string;
};

interface HeadlampTrayOptions {
  backendToken: string;
  createWindow: () => Promise<void>;
  getBackendPort: () => number;
  getMainWindow: () => BrowserWindow | null;
  /** Returns whether the backend still owns its confirmed endpoint. */
  isBackendAvailable: () => boolean;
  isDev: boolean;
  /** Resource-relative product tray icon used by packaged applications. */
  trayIcon?: string;
  quit: () => void;
}

let tray: Tray | null = null;
let trayUpdateInterval: NodeJS.Timeout | null = null;
let trayUpdateTimeout: NodeJS.Timeout | null = null;
let connectedClusterNames: Set<string> | null = null;
const clusterStatusAbortControllers = new Map<string, Set<AbortController>>();

/**
 * Updates the set of clusters the tray is allowed to health-check.
 * When set, clusters outside this set are not contacted during tray polling.
 */
export function setTrayConnectedClusters(clusterNames: string[] | null): void {
  const nextConnectedClusterNames = clusterNames === null ? null : new Set(clusterNames);

  if (nextConnectedClusterNames !== null) {
    for (const [clusterName, controllers] of clusterStatusAbortControllers) {
      if (!nextConnectedClusterNames.has(clusterName)) {
        controllers.forEach(controller => controller.abort());
      }
    }
  }

  connectedClusterNames = nextConnectedClusterNames;
}

export function shouldRunTray(): boolean {
  return ['darwin', 'linux', 'win32'].includes(process.platform);
}

// settings.json is user-editable, so it may contain valid JSON that is not a
// plain object (e.g. an array or string). Treat anything else as empty.
function asSettingsObject(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

/**
 * Whether the user has the system tray icon enabled.
 * Defaults to true when the setting is unset, to preserve existing behavior.
 */
export function isTrayIconEnabled(settingsPath: string = SETTINGS_PATH): boolean {
  const settings = asSettingsObject(loadSettings(settingsPath));
  return settings[TRAY_SETTING_KEY] !== false;
}

/**
 * Persists whether the system tray icon should be created.
 * Errors writing the settings file are logged and swallowed so a failure here
 * (e.g. unwritable settings.json) can't take down the Electron main process.
 * The runtime tray state still updates; the on-disk setting just doesn't get
 * the new value, so it falls back to the previously persisted one on restart.
 */
export function setTrayIconEnabled(enabled: boolean, settingsPath: string = SETTINGS_PATH): void {
  try {
    const settings = asSettingsObject(loadSettings(settingsPath));
    settings[TRAY_SETTING_KEY] = enabled;
    saveSettings(settingsPath, settings);
  } catch (error) {
    console.error('Failed to persist tray icon setting:', error);
  }
}

export function isHeadlampTrayCreated(): boolean {
  return !!tray && !tray.isDestroyed();
}

export function cleanupHeadlampTray(): void {
  if (trayUpdateTimeout) {
    clearTimeout(trayUpdateTimeout);
    trayUpdateTimeout = null;
  }

  if (trayUpdateInterval) {
    clearInterval(trayUpdateInterval);
    trayUpdateInterval = null;
  }

  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = null;
}

/** Resolves a product tray icon without allowing paths outside packaged resources. */
export function resolveTrayIconPath(
  options: Pick<HeadlampTrayOptions, 'isDev' | 'trayIcon'>,
  resourcesPath: string = process.resourcesPath
): { path: string; isCustom: boolean } {
  const trayIconFilename =
    process.platform === 'darwin' ? 'tray-iconTemplate.png' : 'tray-icon.png';
  const fallback = {
    path: options.isDev
      ? path.join(__dirname, '..', 'assets', trayIconFilename)
      : path.join(resourcesPath, 'assets', trayIconFilename),
    isCustom: false,
  };

  if (options.trayIcon && !options.isDev) {
    let root: string;
    let iconPath: string;
    try {
      root = fs.realpathSync(resourcesPath);
      iconPath = fs.realpathSync(path.resolve(root, options.trayIcon));
    } catch {
      console.error(`Ignoring unavailable tray icon: "${options.trayIcon}"`);
      return fallback;
    }
    const relativePath = path.relative(root, iconPath);
    if (
      relativePath &&
      relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath)
    ) {
      return { path: iconPath, isCustom: true };
    }
    console.error(`Ignoring tray icon outside packaged resources: "${options.trayIcon}"`);
  }

  return fallback;
}

export function createHeadlampTray(options: HeadlampTrayOptions): boolean {
  if (!shouldRunTray()) {
    return false;
  }

  if (!isTrayIconEnabled()) {
    return false;
  }

  if (isHeadlampTrayCreated()) {
    return true;
  }

  let { path: iconPath, isCustom } = resolveTrayIconPath(options);

  let trayIcon = nativeImage.createFromPath(iconPath);
  if (trayIcon.isEmpty() && isCustom) {
    console.error(
      `Failed to load custom tray icon from path "${iconPath}"; using the default icon.`
    );
    ({ path: iconPath, isCustom } = resolveTrayIconPath({ ...options, trayIcon: undefined }));
    trayIcon = nativeImage.createFromPath(iconPath);
  }
  if (trayIcon.isEmpty()) {
    console.error(
      `Failed to load tray icon from path "${iconPath}". System tray will not be created.`
    );
    return false;
  }

  if (process.platform === 'darwin') {
    if (isCustom) {
      trayIcon = trayIcon.resize({ width: 22, height: 22 });
    }
    trayIcon.setTemplateImage(true);
  }

  try {
    tray = new Tray(trayIcon);
  } catch (error) {
    console.error('Failed to create system tray icon:', error);
    tray = null;
    return false;
  }

  tray.setToolTip(app.name);
  tray.setContextMenu(buildTrayMenu(options, [{ label: 'Loading...', enabled: false }]));

  if (connectedClusterNames === null) {
    connectedClusterNames = new Set();
  }

  trayUpdateTimeout = setTimeout(() => {
    updateTrayMenu(options);
    trayUpdateInterval = setInterval(() => updateTrayMenu(options), 30000);
  }, 5000);

  return true;
}

export async function getClusterStatuses(options: HeadlampTrayOptions): Promise<ClusterStatus[]> {
  if (!options.isBackendAvailable()) {
    return [];
  }

  try {
    // Keep the app token separate from Authorization, which cluster routes reserve for Kubernetes credentials.
    const configResponse = await fetch(`http://127.0.0.1:${options.getBackendPort()}/config`, {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': options.backendToken },
    });

    if (!configResponse.ok) {
      console.error(
        `Error while fetching cluster configurations: ${configResponse.status} ${configResponse.statusText}`
      );
      return [];
    }

    const config = await configResponse.json();

    if (!config.clusters || !Array.isArray(config.clusters)) {
      return [];
    }

    const healthChecks = config.clusters.map(async (cluster: { name: string; error?: string }) => {
      if (cluster.error) {
        return { name: cluster.name, status: 'error' as const, error: cluster.error };
      }

      if (connectedClusterNames !== null && !connectedClusterNames.has(cluster.name)) {
        return { name: cluster.name, status: 'unknown' as const };
      }

      const abortController = new AbortController();
      const controllers =
        clusterStatusAbortControllers.get(cluster.name) ?? new Set<AbortController>();
      controllers.add(abortController);
      clusterStatusAbortControllers.set(cluster.name, controllers);

      try {
        if (!options.isBackendAvailable()) {
          return { name: cluster.name, status: 'unknown' as const };
        }
        const healthResponse = await fetch(
          `http://127.0.0.1:${options.getBackendPort()}/clusters/${cluster.name}/healthz`,
          {
            headers: { 'X-HEADLAMP_BACKEND-TOKEN': options.backendToken },
            signal: abortController.signal,
          }
        );

        if (healthResponse.ok) {
          return { name: cluster.name, status: 'ok' as const };
        }

        return { name: cluster.name, status: 'error' as const, error: 'Unreachable' };
      } catch (error) {
        if (abortController.signal.aborted) {
          return { name: cluster.name, status: 'unknown' as const };
        }

        console.error(`Error while checking health for cluster "${cluster.name}":`, error);
        return { name: cluster.name, status: 'unknown' as const };
      } finally {
        controllers.delete(abortController);

        if (controllers.size === 0) {
          clusterStatusAbortControllers.delete(cluster.name);
        }
      }
    });

    return await Promise.all(healthChecks);
  } catch (error) {
    console.error('Error while fetching cluster configurations or statuses:', error);
    return [];
  }
}

async function updateTrayMenu(options: HeadlampTrayOptions): Promise<void> {
  if (!isHeadlampTrayCreated()) {
    return;
  }

  let clusterMenuItems: MenuItemConstructorOptions[] = [
    { label: 'No clusters found', enabled: false },
  ];

  const clusterStatuses = await getClusterStatuses(options);
  if (clusterStatuses.length > 0) {
    clusterMenuItems = clusterStatuses.map(cluster => ({
      label: `${getClusterStatusIcon(cluster.status)} ${cluster.name}`,
      click: () => {
        void navigateToCluster(options, cluster.name);
      },
    }));
  }

  tray?.setContextMenu(buildTrayMenu(options, clusterMenuItems));
}

function buildTrayMenu(
  options: HeadlampTrayOptions,
  clusterMenuItems: MenuItemConstructorOptions[]
): Menu {
  return Menu.buildFromTemplate([
    {
      label: `Open ${app.name}`,
      click: () => {
        void showWindow(options);
      },
    },
    { type: 'separator' },
    {
      label: 'Cluster Status',
      submenu: clusterMenuItems,
    },
    {
      label: 'Settings',
      click: () => {
        void navigateToSettings(options);
      },
    },
    { type: 'separator' },
    {
      label: `About ${app.name}`,
      click: () => openAboutDialog(options),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: options.quit,
    },
  ]);
}

async function showWindow(options: HeadlampTrayOptions): Promise<BrowserWindow | null> {
  let mainWindow = options.getMainWindow();
  if (!mainWindow) {
    await options.createWindow();
    mainWindow = options.getMainWindow();
  }

  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }

  return mainWindow;
}

async function navigateToCluster(options: HeadlampTrayOptions, clusterName: string): Promise<void> {
  const mainWindow = await showWindow(options);
  if (!mainWindow) {
    return;
  }

  executeWhenReady(mainWindow, `window.location.hash = '#/c/${encodeURIComponent(clusterName)}';`);
}

async function navigateToSettings(options: HeadlampTrayOptions): Promise<void> {
  const mainWindow = await showWindow(options);
  if (!mainWindow) {
    return;
  }

  executeWhenReady(mainWindow, "window.location.hash = '#/settings/general';");
}

function openAboutDialog(options: HeadlampTrayOptions): void {
  const mainWindow = options.getMainWindow();
  if (!mainWindow) {
    console.warn('Cannot open About dialog because no Headlamp window is available.');
    return;
  }

  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('open-about-dialog');
}

function executeWhenReady(mainWindow: BrowserWindow, script: string): void {
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', () => {
      void mainWindow.webContents.executeJavaScript(script);
    });
    return;
  }

  void mainWindow.webContents.executeJavaScript(script);
}

function getClusterStatusIcon(status: ClusterStatus['status']): string {
  switch (status) {
    case 'ok':
      return '✅';
    case 'error':
      return '❌';
    default:
      return '?';
  }
}
