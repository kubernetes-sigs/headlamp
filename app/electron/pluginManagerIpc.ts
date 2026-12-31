/*
 * Copyright 2026 The Kubernetes Authors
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
  ArtifactHubHeadlampPkg,
  defaultPluginsDir,
  defaultUserPluginsDir,
  getMatchingExtraFiles,
  PluginManager,
} from '@headlamp-k8s/pluginctl/plugin-management';
import {
  BrowserWindow,
  dialog,
  IpcMain,
  ipcMain as defaultIpcMain,
  IpcMainEvent,
  MessageBoxOptions,
} from 'electron';
import path from 'path';
import i18n from './i18next.config';
import { addRunCmdConsent, removeRunCmdConsent } from './runCmd';

export type PluginManagerActionType =
  | 'INSTALL'
  | 'UNINSTALL'
  | 'UPDATE'
  | 'LIST'
  | 'CANCEL'
  | 'GET';

export interface PluginManagerAction {
  identifier: string;
  action: PluginManagerActionType;
  URL?: string;
  destinationFolder?: string;
  headlampVersion?: string;
  pluginName?: string;
}

export interface ProgressResp {
  type: string;
  message: string;
  data?: Record<string, any>;
}

interface CacheEntry {
  action: 'INSTALL' | 'UNINSTALL' | 'UPDATE' | 'LIST' | 'CANCEL';
  progress: ProgressResp;
  controller?: AbortController;
  percentage?: number;
}

export interface PluginManagerIpcDeps {
  ipcMain?: IpcMain;
  isAuthorizedEvent: (event: IpcMainEvent) => boolean;
  shippedDir?: string;
  userDir?: () => string;
  devDir?: () => string;
  pluginManager?: Pick<
    typeof PluginManager,
    'fetchPluginInfo' | 'installFromPluginPkg' | 'update' | 'uninstall' | 'list'
  >;
  dialogApi?: Pick<typeof dialog, 'showMessageBox' | 'showErrorBox'>;
  ensureCertificatesFn: () => void;
  addRunCmdConsentFn?: typeof addRunCmdConsent;
  removeRunCmdConsentFn?: typeof removeRunCmdConsent;
}

const activePluginManagerListeners = new WeakMap<
  IpcMain,
  (event: IpcMainEvent, data: unknown) => void
>();

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function parseActionPayload(data: unknown): PluginManagerAction | null {
  if (typeof data !== 'string') {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    console.error('plugin-manager: failed to parse event data as JSON:', error);
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.identifier !== 'string' ||
    candidate.identifier.trim().length === 0 ||
    typeof candidate.action !== 'string' ||
    !isOptionalString(candidate.URL) ||
    !isOptionalString(candidate.destinationFolder) ||
    !isOptionalString(candidate.headlampVersion) ||
    !isOptionalString(candidate.pluginName)
  ) {
    return null;
  }

  return {
    identifier: candidate.identifier,
    action: candidate.action as PluginManagerActionType,
    URL: candidate.URL,
    destinationFolder: candidate.destinationFolder,
    headlampVersion: candidate.headlampVersion,
    pluginName: candidate.pluginName,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeSend(event: IpcMainEvent, payload: Record<string, unknown>) {
  if (!event.sender.isDestroyed()) {
    event.sender.send('plugin-manager', JSON.stringify(payload));
  }
}

/**
 * Manages Electron IPC handlers and progress state for the desktop plugin manager.
 */
/**
 * Resolves the shipped `.plugins` directory: packaged builds load it from
 * Electron's `resourcesPath`, while unpackaged dev runs read from the build dir.
 */
export function resolveShippedPluginsDir(
  isDev: boolean,
  buildDir: string = __dirname,
  resourcesPath: string = process.resourcesPath
): string {
  return path.join(isDev ? buildDir : resourcesPath, '.plugins');
}

export class PluginManagerEventListeners {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ipc: IpcMain;
  private readonly isAuthorizedEvent: (event: IpcMainEvent) => boolean;
  private readonly shippedDir: string;
  private readonly getUserDir: () => string;
  private readonly getDevDir: () => string;
  private readonly pluginManager: Pick<
    typeof PluginManager,
    'fetchPluginInfo' | 'installFromPluginPkg' | 'update' | 'uninstall' | 'list'
  >;
  private readonly dialogApi: Pick<typeof dialog, 'showMessageBox' | 'showErrorBox'>;
  private readonly ensureCertificatesFn: () => void;
  private readonly addRunCmdConsentFn: typeof addRunCmdConsent;
  private readonly removeRunCmdConsentFn: typeof removeRunCmdConsent;

  constructor(private readonly window: BrowserWindow, deps: PluginManagerIpcDeps) {
    this.ipc = deps.ipcMain ?? defaultIpcMain;
    this.isAuthorizedEvent = deps.isAuthorizedEvent;
    this.shippedDir = deps.shippedDir ?? path.join(__dirname, '.plugins');
    this.getUserDir = deps.userDir ?? defaultUserPluginsDir;
    this.getDevDir = deps.devDir ?? defaultPluginsDir;
    this.pluginManager = deps.pluginManager ?? PluginManager;
    this.dialogApi = deps.dialogApi ?? dialog;
    this.ensureCertificatesFn = deps.ensureCertificatesFn;
    this.addRunCmdConsentFn = deps.addRunCmdConsentFn ?? addRunCmdConsent;
    this.removeRunCmdConsentFn = deps.removeRunCmdConsentFn ?? removeRunCmdConsent;
  }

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

  private startCacheEntry(
    identifier: string,
    action: CacheEntry['action'],
    progress: ProgressResp,
    percentage?: number,
    controller?: AbortController
  ) {
    const previous = this.cache.get(identifier);
    if (previous?.controller) {
      previous.controller.abort();
    }

    const entry: CacheEntry = {
      action,
      progress,
      ...(percentage !== undefined ? { percentage } : {}),
      ...(controller ? { controller } : {}),
    };
    this.cache.set(identifier, entry);

    const isCurrent = () => this.cache.get(identifier) === entry;
    const clearController = () => {
      if (isCurrent()) {
        entry.controller = undefined;
      }
    };
    const updateCache = (nextProgress: ProgressResp) => {
      if (!isCurrent()) {
        return;
      }
      entry.progress = nextProgress;
      entry.percentage = this.convertProgressToPercentage(nextProgress);
      if (nextProgress.type === 'success' || nextProgress.type === 'error') {
        entry.controller = undefined;
      }
    };
    const setTerminalError = (message: string) => {
      if (!isCurrent()) {
        return;
      }
      entry.progress = { type: 'error', message };
      entry.percentage = 0;
      entry.controller = undefined;
    };

    return { entry, isCurrent, clearController, updateCache, setTerminalError };
  }

  setupEventHandlers() {
    const previousListener = activePluginManagerListeners.get(this.ipc);
    if (previousListener) {
      this.ipc.off('plugin-manager', previousListener);
    }

    const listener = (event: IpcMainEvent, data: unknown) => {
      if (!this.isAuthorizedEvent(event)) {
        return;
      }

      const eventData = parseActionPayload(data);
      if (!eventData) {
        return;
      }

      switch (eventData.action) {
        case 'INSTALL':
          this.handleInstall(eventData).catch(error => {
            console.error('plugin-manager: unhandled error in handleInstall:', error);
          });
          break;
        case 'UPDATE':
          this.handleUpdate(eventData);
          break;
        case 'UNINSTALL':
          this.handleUninstall(eventData);
          break;
        case 'LIST':
          this.handleList(event, eventData);
          break;
        case 'CANCEL':
          this.handleCancel(event, eventData.identifier);
          break;
        case 'GET':
          this.handleGet(event, eventData.identifier);
          break;
        default:
          console.error(`Unknown action: ${eventData.action}`);
      }
    };

    activePluginManagerListeners.set(this.ipc, listener);
    this.ipc.on('plugin-manager', listener);

    if (typeof this.window.once === 'function') {
      this.window.once('closed', () => {
        if (activePluginManagerListeners.get(this.ipc) === listener) {
          this.ipc.off('plugin-manager', listener);
          activePluginManagerListeners.delete(this.ipc);
        }
        for (const entry of this.cache.values()) {
          entry.controller?.abort();
        }
        this.cache.clear();
      });
    }
  }

  private async handleInstall(eventData: PluginManagerAction) {
    const { identifier, URL, destinationFolder, headlampVersion } = eventData;

    if (this.window.isDestroyed()) {
      this.startCacheEntry(
        identifier,
        'INSTALL',
        { type: 'error', message: 'Main window is not available' },
        0
      );
      return;
    }

    if (!URL) {
      this.startCacheEntry(identifier, 'INSTALL', { type: 'error', message: 'URL is required' }, 0);
      return;
    }

    const controller = new AbortController();
    const { entry, isCurrent, clearController, updateCache, setTerminalError } =
      this.startCacheEntry(
        identifier,
        'INSTALL',
        { type: 'info', message: 'waiting for user consent' },
        0,
        controller
      );

    try {
      let pluginInfo: ArtifactHubHeadlampPkg | undefined;
      try {
        this.ensureCertificatesFn();
        pluginInfo = await this.pluginManager.fetchPluginInfo(URL, { signal: controller.signal });
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        if (controller.signal.aborted) {
          setTerminalError('Installation cancelled');
          return;
        }
        console.error('Error fetching plugin info:', error);
        setTerminalError('Failed to fetch plugin info');
        this.dialogApi.showErrorBox(
          i18n.t('Failed to fetch plugin info'),
          i18n.t('An error occurred while fetching plugin info from {{  URL }}.', { URL })
        );
        return;
      }

      if (!isCurrent()) {
        return;
      }
      if (controller.signal.aborted) {
        setTerminalError('Installation cancelled');
        return;
      }

      if (this.window.isDestroyed()) {
        setTerminalError('Main window is not available');
        return;
      }

      let allUrls: string;
      try {
        const { matchingExtraFiles } = getMatchingExtraFiles(pluginInfo.extraFiles ?? {});
        const extraUrls = matchingExtraFiles.map(file => file.url);
        allUrls = [pluginInfo.archiveURL, ...extraUrls].join(', ');
      } catch (error) {
        console.error('Error processing plugin extra files:', error);
        setTerminalError('Failed to fetch plugin info');
        return;
      }

      // Use verified Artifact Hub metadata rather than untrusted renderer input in the consent modal.
      const verifiedPluginName = pluginInfo.display_name || pluginInfo.name;
      const dialogOptions: MessageBoxOptions = {
        type: 'question',
        buttons: [i18n.t('Yes'), i18n.t('No')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal: controller.signal,
        title: i18n.t('Plugin Installation'),
        message: i18n.t('Do you want to install the plugin "{{ pluginName }}"?', {
          pluginName: verifiedPluginName,
        }),
        detail: i18n.t(
          'You are about to install a plugin from: {{ url }}\nDo you want to proceed?',
          {
            url: allUrls,
          }
        ),
      };

      let userChoice: number;
      try {
        const answer = await this.dialogApi.showMessageBox(this.window, dialogOptions);
        userChoice = answer.response;
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        if (controller.signal.aborted) {
          setTerminalError('Installation cancelled');
          return;
        }
        console.error('Error during installation process:', error);
        setTerminalError('An error occurred during the installation process');
        return;
      }

      if (!isCurrent()) {
        return;
      }
      if (controller.signal.aborted) {
        setTerminalError('Installation cancelled');
        return;
      }

      console.log('User response:', userChoice);
      if (userChoice !== 0) {
        setTerminalError('installation cancelled due to user consent');
        return;
      }

      entry.progress = { type: 'info', message: 'installing plugin' };
      entry.percentage = 10;

      try {
        this.addRunCmdConsentFn(pluginInfo);
      } catch (error) {
        console.error('Error persisting plugin command consent:', error);
        setTerminalError(errorMessage(error));
        return;
      }

      try {
        await Promise.resolve(
          this.pluginManager.installFromPluginPkg(
            pluginInfo,
            destinationFolder,
            headlampVersion,
            progress => {
              updateCache(progress);
            },
            controller.signal
          )
        );
      } catch (error) {
        console.error('Error installing plugin:', error);
        setTerminalError(errorMessage(error));
      }
    } finally {
      clearController();
    }
  }

  private handleUpdate(eventData: PluginManagerAction) {
    const { identifier, pluginName, destinationFolder, headlampVersion } = eventData;
    if (!pluginName) {
      this.startCacheEntry(identifier, 'UPDATE', {
        type: 'error',
        message: 'Plugin Name is required',
      });
      return;
    }

    const controller = new AbortController();
    const { clearController, updateCache, setTerminalError } = this.startCacheEntry(
      identifier,
      'UPDATE',
      { type: 'info', message: 'updating plugin' },
      10,
      controller
    );

    try {
      this.ensureCertificatesFn();
      Promise.resolve(
        this.pluginManager.update(
          pluginName,
          destinationFolder,
          headlampVersion,
          progress => {
            updateCache(progress);
          },
          controller.signal
        )
      )
        .catch(error => {
          console.error('Error updating plugin:', error);
          setTerminalError(errorMessage(error));
        })
        .finally(() => {
          clearController();
        });
    } catch (error) {
      console.error('Error updating plugin:', error);
      setTerminalError(errorMessage(error));
    }
  }

  private handleUninstall(eventData: PluginManagerAction) {
    const { identifier, pluginName, destinationFolder } = eventData;
    if (!pluginName) {
      this.startCacheEntry(identifier, 'UNINSTALL', {
        type: 'error',
        message: 'Plugin Name is required',
      });
      return;
    }

    const { updateCache, setTerminalError } = this.startCacheEntry(identifier, 'UNINSTALL', {
      type: 'info',
      message: 'uninstalling plugin',
    });

    try {
      Promise.resolve(
        this.pluginManager.uninstall(
          pluginName,
          destinationFolder,
          progress => {
            updateCache(progress);
          },
          // Clear the consents of the bundle being removed while it can still be found: if saving
          // them fails, the uninstall stops and can be retried.
          bundleName => this.removeRunCmdConsentFn(pluginName, bundleName)
        )
      ).catch(error => {
        console.error('Error uninstalling plugin:', error);
        setTerminalError(errorMessage(error));
      });
    } catch (error) {
      console.error('Error uninstalling plugin:', error);
      setTerminalError(errorMessage(error));
    }
  }

  private handleList(event: IpcMainEvent, eventData: PluginManagerAction) {
    const { identifier, destinationFolder } = eventData;

    if (destinationFolder) {
      try {
        this.pluginManager.list(destinationFolder, progress => {
          safeSend(event, { identifier, action: 'LIST', ...progress });
        });
      } catch (error) {
        safeSend(event, {
          identifier,
          action: 'LIST',
          type: 'error',
          message: errorMessage(error),
        });
      }
      return;
    }

    try {
      const allPlugins: any[] = [];
      const directories = [
        { label: 'shipped', dir: this.shippedDir },
        { label: 'user', dir: this.getUserDir() },
        { label: 'development', dir: this.getDevDir() },
      ];

      for (const { label, dir } of directories) {
        try {
          const plugins = this.pluginManager.list(dir);
          if (plugins) {
            allPlugins.push(...plugins);
          }
        } catch (error: any) {
          if (error?.code !== 'ENOENT') {
            console.error(`Error listing ${label} plugins:`, error);
          }
        }
      }

      safeSend(event, {
        identifier,
        action: 'LIST',
        type: 'success',
        message: 'Plugins Listed',
        data: allPlugins,
      });
    } catch (error) {
      safeSend(event, {
        identifier,
        action: 'LIST',
        type: 'error',
        message: errorMessage(error),
      });
    }
  }

  private handleCancel(event: IpcMainEvent, identifier: string) {
    const cacheEntry = this.cache.get(identifier);
    if (cacheEntry?.controller) {
      const controller = cacheEntry.controller;
      cacheEntry.controller = undefined;
      cacheEntry.progress = { type: 'info', message: 'cancelling' };
      controller.abort();
      safeSend(event, {
        identifier,
        action: 'CANCEL',
        type: 'info',
        message: 'cancellation requested',
      });
    } else {
      safeSend(event, {
        identifier,
        action: 'CANCEL',
        type: 'error',
        message: 'No such operation in progress',
      });
    }
  }

  private handleGet(event: IpcMainEvent, identifier: string) {
    const cacheEntry = this.cache.get(identifier);
    if (cacheEntry) {
      safeSend(event, {
        identifier,
        action: 'GET',
        ...cacheEntry.progress,
        percentage: cacheEntry.percentage,
      });
    } else {
      safeSend(event, {
        identifier,
        action: 'GET',
        type: 'error',
        message: 'No such operation in progress',
      });
    }
  }
}
