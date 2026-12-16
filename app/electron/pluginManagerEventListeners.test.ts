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

import os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  fetchPluginInfo,
  getMatchingExtraFiles,
  installFromPluginPkg,
  ipcHandlers,
  showErrorBox,
  showMessageBox,
} = vi.hoisted(() => {
  (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ??= '.';
  return {
    fetchPluginInfo: vi.fn(),
    getMatchingExtraFiles: vi.fn(() => ({ matchingExtraFiles: [] })),
    installFromPluginPkg: vi.fn(),
    ipcHandlers: new Map<string, (...args: any[]) => any>(),
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: {
    commandLine: { appendSwitch: vi.fn() },
    disableHardwareAcceleration: vi.fn(),
    getName: () => 'Headlamp',
    getPath: () => os.tmpdir(),
    getVersion: () => '0.0.0',
    on: vi.fn(),
    once: vi.fn(),
    quit: vi.fn(),
    requestSingleInstanceLock: () => false,
  },
  BrowserWindow: vi.fn(),
  dialog: {
    showErrorBox,
    showMessageBox,
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      ipcHandlers.set(channel, handler);
    }),
    setMaxListeners: vi.fn(),
  },
  Menu: { setApplicationMenu: vi.fn() },
  MenuItem: vi.fn(),
  screen: { getAllDisplays: () => [] },
  shell: { openExternal: vi.fn() },
}));

vi.mock('../scripts/build-manifest', () => ({
  loadBuildManifest: vi.fn(() => ({})),
  productPluginCommandPolicies: vi.fn(() => []),
  readProductMetadata: vi.fn(() => ({})),
  resolveBuildManifestPath: vi.fn(() => ''),
}));

vi.mock('./certificates', () => ({
  createCertificateSetup: vi.fn(() => vi.fn()),
}));

vi.mock('./i18next.config', () => ({
  default: { t: (key: string) => key },
}));

vi.mock('./legal-documents', () => ({
  getLegalDocumentsResourcePath: vi.fn(() => ''),
  loadLegalDocuments: vi.fn(() => []),
  readLegalDocument: vi.fn(),
}));

vi.mock('@headlamp-k8s/pluginctl/plugin-management', () => ({
  addToPath: vi.fn(),
  defaultKubeConfigsDir: vi.fn(() => ''),
  defaultPluginsDir: vi.fn(() => ''),
  defaultUserPluginsDir: vi.fn(() => ''),
  getMatchingExtraFiles,
  getPluginBinDirectories: vi.fn(() => []),
  isExistingDirectory: vi.fn(() => false),
  isPathWithinDirectory: vi.fn(() => true),
  PluginManager: {
    fetchPluginInfo,
    installFromPluginPkg,
    list: vi.fn(() => []),
    uninstall: vi.fn(),
    update: vi.fn(),
  },
  setAppConfigDirName: vi.fn(),
  setExtraFileDownloadsEnabled: vi.fn(),
  setInstallationIntegrityEnabled: vi.fn(),
  setLocalhostDownloadsEnabledForTesting: vi.fn(),
  setPluginDataPath: vi.fn(),
}));

vi.mock('./protocol', () => ({
  readProtocolScheme: vi.fn(() => 'headlamp'),
}));

vi.mock('./protocolHandler', () => ({
  createProtocolHandler: vi.fn(() => ({ handleUrl: vi.fn() })),
}));

vi.mock('./runCmd', () => ({
  addRunCmdConsent: vi.fn(),
  environmentOverrides: vi.fn((env: Record<string, string>) => env),
  removeRunCmdConsent: vi.fn(),
  runScript: vi.fn(),
  setupRunCmdHandlers: vi.fn(),
}));

vi.mock('./secureStorage', () => ({
  isTrustedDocumentUrl: vi.fn(() => true),
  setupSecureStorageHandlers: vi.fn(),
}));

vi.mock('./settings', () => ({
  areDevelopmentPluginsEnabled: vi.fn(() => false),
  loadSettings: vi.fn(() => ({})),
  SETTINGS_PATH: '',
}));

vi.mock('./shouldCheckForAppUpdates', () => ({
  shouldCheckForAppUpdates: vi.fn(() => false),
}));

vi.mock('./hardwareAcceleration', () => ({
  startWindowsVMDetection: vi.fn(),
  waitForWindowsVMDetection: vi.fn(),
}));

vi.mock('./cluster-registration', () => ({
  setupClusterRegistrationHandler: vi.fn(),
}));

vi.mock('./mcp/MCPClient', () => ({
  default: vi.fn(),
}));

vi.mock('./developmentPlugins', () => ({
  setupDevelopmentPluginsHandlers: vi.fn(),
}));

vi.mock('./backendToken', () => ({
  observeInternalBackendReady: vi.fn(),
  resolveBackendToken: vi.fn(() => 'test-token'),
  waitForExternalBackend: vi.fn(),
}));

vi.mock('./backendMemory', () => ({
  withBackendMemoryDefaults: vi.fn(),
}));

vi.mock('./list-plugins', () => ({
  runListPluginsCommand: vi.fn(),
}));

vi.mock('./menu', () => ({
  AppMenu: vi.fn(),
  menusToTemplate: vi.fn(() => []),
}));

vi.mock('./tray', () => ({
  cleanupHeadlampTray: vi.fn(),
  createHeadlampTray: vi.fn(),
  isHeadlampTrayCreated: vi.fn(() => false),
  isTrayIconEnabled: vi.fn(() => false),
  setTrayIconEnabled: vi.fn(),
}));

vi.mock('./zoom', () => ({
  clampZoom: vi.fn((z: number) => z),
  DEFAULT_ZOOM_FACTOR: 1,
  flushZoomFactorSave: vi.fn(),
  loadZoomFactor: vi.fn(() => 1),
  saveZoomFactor: vi.fn(),
}));

vi.mock('./windowSize', () => ({
  default: vi.fn(() => ({ width: 800, height: 600 })),
}));

vi.mock('./shellEnv', () => ({
  getShellEnv: vi.fn(async () => ({})),
}));

vi.mock('./ownedProcesses', () => ({
  filterUserOwnedPids: vi.fn(() => []),
}));

vi.mock('./urlSafety', () => ({
  isAppUrl: vi.fn(() => true),
  isSafeExternalUrl: vi.fn(() => true),
}));

vi.mock('./runtimeProductIdentity', () => ({
  pluginConfigDirName: vi.fn(() => 'Headlamp'),
}));

import { PluginManagerEventListeners } from './main';

function createTrustedEvent(send = vi.fn()) {
  const mainFrame = { url: 'file:///headlamp/index.html' };
  const webContents = { mainFrame, send };
  const window = { webContents } as any;
  const event = { sender: webContents, senderFrame: mainFrame } as any;
  return { event, send, window };
}

function lastSentPayload(send: ReturnType<typeof vi.fn>) {
  const calls = send.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const [channel, raw] = calls[calls.length - 1];
  expect(channel).toBe('plugin-manager');
  return JSON.parse(raw);
}

describe('PluginManagerEventListeners', () => {
  beforeEach(() => {
    fetchPluginInfo.mockReset();
    getMatchingExtraFiles.mockReset();
    getMatchingExtraFiles.mockReturnValue({ matchingExtraFiles: [] });
    installFromPluginPkg.mockReset();
    showErrorBox.mockReset();
    showMessageBox.mockReset();
    ipcHandlers.clear();
  });

  it('records an error in cache when fetchPluginInfo rejects', async () => {
    const { event, send, window } = createTrustedEvent();
    new PluginManagerEventListeners(window).setupEventHandlers();
    const handler = ipcHandlers.get('plugin-manager')!;

    fetchPluginInfo.mockRejectedValueOnce(new Error('network failure'));

    handler(
      event,
      JSON.stringify({
        action: 'INSTALL',
        identifier: 'op-fetch-fail',
        URL: 'https://artifacthub.io/api/v1/packages/headlamp/repo/pkg',
        pluginName: 'pkg',
      })
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    handler(event, JSON.stringify({ action: 'GET', identifier: 'op-fetch-fail' }));

    expect(showErrorBox).toHaveBeenCalledTimes(1);
    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-fetch-fail',
      type: 'error',
      percentage: 0,
    });
  });

  it('records an error in cache when URL is missing', async () => {
    const { event, send, window } = createTrustedEvent();
    new PluginManagerEventListeners(window).setupEventHandlers();
    const handler = ipcHandlers.get('plugin-manager')!;

    await handler(
      event,
      JSON.stringify({
        action: 'INSTALL',
        identifier: 'op-missing-url',
        pluginName: 'pkg',
      })
    );

    handler(event, JSON.stringify({ action: 'GET', identifier: 'op-missing-url' }));

    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-missing-url',
      type: 'error',
      message: 'URL is required',
      percentage: 0,
    });
  });

  it('records an error in cache when dialog.showMessageBox throws', async () => {
    const { event, send, window } = createTrustedEvent();
    new PluginManagerEventListeners(window).setupEventHandlers();
    const handler = ipcHandlers.get('plugin-manager')!;

    fetchPluginInfo.mockResolvedValueOnce({
      name: 'pkg',
      archiveURL: 'https://github.com/example/pkg/releases/download/v1.0.0/pkg.tar.gz',
    });
    showMessageBox.mockRejectedValueOnce(new Error('dialog failed'));

    handler(
      event,
      JSON.stringify({
        action: 'INSTALL',
        identifier: 'op-dialog-fail',
        URL: 'https://artifacthub.io/api/v1/packages/headlamp/repo/pkg',
        pluginName: 'pkg',
      })
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    handler(event, JSON.stringify({ action: 'GET', identifier: 'op-dialog-fail' }));

    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-dialog-fail',
      type: 'error',
      percentage: 0,
    });
  });

  it('updates cache and avoids error dialog when install is cancelled in-flight', async () => {
    const { event, send, window } = createTrustedEvent();
    new PluginManagerEventListeners(window).setupEventHandlers();
    const handler = ipcHandlers.get('plugin-manager')!;

    fetchPluginInfo.mockImplementationOnce(
      (_url: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })
    );

    handler(
      event,
      JSON.stringify({
        action: 'INSTALL',
        identifier: 'op-cancel',
        URL: 'https://artifacthub.io/api/v1/packages/headlamp/repo/pkg',
        pluginName: 'pkg',
      })
    );

    // Wait a tick so fetchPluginInfo has been invoked and controller is registered.
    await new Promise(resolve => setTimeout(resolve, 0));

    handler(event, JSON.stringify({ action: 'CANCEL', identifier: 'op-cancel' }));
    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-cancel',
      type: 'success',
      message: 'cancelled',
    });

    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showErrorBox).not.toHaveBeenCalled();

    handler(event, JSON.stringify({ action: 'GET', identifier: 'op-cancel' }));
    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-cancel',
      type: 'error',
      percentage: 0,
    });
    expect(lastSentPayload(send).message).not.toBe('waiting for user consent');
  });

  it('keeps install cancelled when CANCEL arrives while consent dialog is open', async () => {
    const { event, send, window } = createTrustedEvent();
    new PluginManagerEventListeners(window).setupEventHandlers();
    const handler = ipcHandlers.get('plugin-manager')!;

    fetchPluginInfo.mockResolvedValueOnce({
      name: 'pkg',
      archiveURL: 'https://github.com/example/pkg/releases/download/v1.0.0/pkg.tar.gz',
    });

    let resolveDialog!: (value: { response: number }) => void;
    showMessageBox.mockImplementationOnce(
      () =>
        new Promise<{ response: number }>(resolve => {
          resolveDialog = resolve;
        })
    );

    handler(
      event,
      JSON.stringify({
        action: 'INSTALL',
        identifier: 'op-cancel-dialog',
        URL: 'https://artifacthub.io/api/v1/packages/headlamp/repo/pkg',
        pluginName: 'pkg',
      })
    );

    await new Promise(resolve => setTimeout(resolve, 0));

    handler(event, JSON.stringify({ action: 'CANCEL', identifier: 'op-cancel-dialog' }));
    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-cancel-dialog',
      type: 'success',
      message: 'cancelled',
    });

    // User clicks "Yes" after CANCEL already arrived.
    resolveDialog({ response: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(installFromPluginPkg).not.toHaveBeenCalled();

    handler(event, JSON.stringify({ action: 'GET', identifier: 'op-cancel-dialog' }));
    expect(lastSentPayload(send)).toMatchObject({
      identifier: 'op-cancel-dialog',
      type: 'error',
      message: 'installation cancelled',
      percentage: 0,
    });
  });
});
