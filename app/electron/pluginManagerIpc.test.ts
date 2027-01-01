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

import type { ArtifactHubHeadlampPkg } from '@headlamp-k8s/pluginctl/plugin-management';
import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  defaultAddRunCmdConsent,
  defaultIpcMain,
  defaultRemoveRunCmdConsent,
  defaultShowErrorBox,
  defaultShowMessageBox,
} = vi.hoisted(() => ({
  defaultAddRunCmdConsent: vi.fn(),
  defaultIpcMain: {
    on: vi.fn(),
    off: vi.fn(),
  },
  defaultRemoveRunCmdConsent: vi.fn(),
  defaultShowErrorBox: vi.fn(),
  defaultShowMessageBox: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: defaultIpcMain,
  dialog: {
    showMessageBox: defaultShowMessageBox,
    showErrorBox: defaultShowErrorBox,
  },
}));

vi.mock('./i18next.config', () => ({
  default: {
    t: (message: string, options?: Record<string, unknown>) =>
      options
        ? message.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => String(options[key] ?? ''))
        : message,
  },
}));

vi.mock('./runCmd', () => ({
  addRunCmdConsent: defaultAddRunCmdConsent,
  removeRunCmdConsent: defaultRemoveRunCmdConsent,
}));

import {
  PluginManagerEventListeners,
  type PluginManagerIpcDeps,
  resolveShippedPluginsDir,
} from './pluginManagerIpc';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function makePluginInfo(overrides: Partial<ArtifactHubHeadlampPkg> = {}): ArtifactHubHeadlampPkg {
  return {
    name: 'verified-pkg',
    display_name: 'Verified Plugin',
    archiveURL: 'https://example.com/plugin.tar.gz',
    archiveChecksum: 'abc123',
    version: '1.0.0',
    ...overrides,
  } as ArtifactHubHeadlampPkg;
}

function createFakeIpc() {
  const emitter = new EventEmitter();
  return {
    emitter,
    on: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      emitter.on(channel, listener);
    }),
    off: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      emitter.off(channel, listener);
    }),
  };
}

function createFakeWindow(destroyed = false) {
  const emitter = new EventEmitter();
  let isWindowDestroyed = destroyed;
  return {
    emitter,
    setDestroyed(value: boolean) {
      isWindowDestroyed = value;
    },
    window: {
      isDestroyed: vi.fn(() => isWindowDestroyed),
      once: vi.fn((event: string, listener: (...args: any[]) => void) => {
        emitter.once(event, listener);
      }),
    } as unknown as BrowserWindow,
  };
}

function createEvent(destroyed = false) {
  const send = vi.fn();
  const event = {
    sender: {
      send,
      isDestroyed: vi.fn(() => destroyed),
    },
  } as unknown as IpcMainEvent;
  return { event, send };
}

function lastReply(send: ReturnType<typeof vi.fn>) {
  expect(send).toHaveBeenCalled();
  const [channel, payload] = send.mock.calls[send.mock.calls.length - 1];
  expect(channel).toBe('plugin-manager');
  return JSON.parse(payload);
}

function createHarness(overrides: Partial<PluginManagerIpcDeps> = {}) {
  const ipc = createFakeIpc();
  const win = createFakeWindow();
  const pluginManager = {
    fetchPluginInfo: vi.fn(),
    installFromPluginPkg: vi.fn(),
    update: vi.fn(),
    uninstall: vi.fn(),
    list: vi.fn(),
  };
  const dialogApi = {
    showMessageBox: vi.fn(),
    showErrorBox: vi.fn(),
  };
  const deps: PluginManagerIpcDeps = {
    ipcMain: ipc as unknown as IpcMain,
    isAuthorizedEvent: vi.fn(() => true),
    shippedDir: '/shipped',
    userDir: vi.fn(() => '/user'),
    devDir: vi.fn(() => '/dev'),
    pluginManager,
    dialogApi,
    ensureCertificatesFn: vi.fn(),
    addRunCmdConsentFn: vi.fn(),
    removeRunCmdConsentFn: vi.fn(),
    ...overrides,
  };

  const listeners = new PluginManagerEventListeners(win.window, deps);
  listeners.setupEventHandlers();

  const sendRaw = (data: unknown, event = createEvent().event) => {
    ipc.emitter.emit('plugin-manager', event, data);
    return event;
  };

  const dispatch = (payload: Record<string, unknown>, event?: IpcMainEvent) => {
    const target = event ? { event, send: event.sender.send as any } : createEvent();
    ipc.emitter.emit('plugin-manager', target.event, JSON.stringify(payload));
    return target;
  };

  const getStatus = (identifier: string) => {
    const { send } = dispatch({ action: 'GET', identifier });
    return lastReply(send);
  };

  return {
    ipc,
    win,
    pluginManager,
    dialogApi,
    deps,
    listeners,
    sendRaw,
    dispatch,
    getStatus,
  };
}

describe('PluginManagerEventListeners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('authorization, input validation, and safeSend', () => {
    it('ignores events from unauthorized frames', () => {
      const h = createHarness({ isAuthorizedEvent: vi.fn(() => false) });
      const { send } = h.dispatch({ action: 'GET', identifier: 'op-1' });

      expect(send).not.toHaveBeenCalled();
      expect(h.pluginManager.list).not.toHaveBeenCalled();
    });

    it.each([
      ['non-string payload', 42],
      ['invalid JSON', '{'],
      ['null JSON', 'null'],
      ['primitive JSON', '"hello"'],
      ['array JSON', '[]'],
      ['missing identifier', JSON.stringify({ action: 'GET' })],
      ['blank identifier', JSON.stringify({ action: 'GET', identifier: '   ' })],
      ['non-string identifier', JSON.stringify({ action: 'GET', identifier: 123 })],
      ['non-string action', JSON.stringify({ identifier: 'op', action: 123 })],
      ['non-string URL', JSON.stringify({ identifier: 'op', action: 'INSTALL', URL: 1 })],
      [
        'non-string destinationFolder',
        JSON.stringify({ identifier: 'op', action: 'LIST', destinationFolder: 1 }),
      ],
      [
        'non-string headlampVersion',
        JSON.stringify({ identifier: 'op', action: 'UPDATE', headlampVersion: 1 }),
      ],
      [
        'non-string pluginName',
        JSON.stringify({ identifier: 'op', action: 'UNINSTALL', pluginName: 1 }),
      ],
      ['unknown action', JSON.stringify({ identifier: 'op', action: 'NOPE' })],
    ])('ignores %s', (_label, rawPayload) => {
      const h = createHarness();
      const { event, send } = createEvent();
      h.sendRaw(rawPayload, event);

      expect(send).not.toHaveBeenCalled();
      expect(h.pluginManager.fetchPluginInfo).not.toHaveBeenCalled();
      expect(h.pluginManager.list).not.toHaveBeenCalled();
    });

    it('does not send replies when event.sender is destroyed', () => {
      const h = createHarness();
      const { event, send } = createEvent(true);
      h.dispatch({ action: 'GET', identifier: 'missing' }, event);

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('GET and Map prototype safety', () => {
    it.each(['missing', '__proto__', 'constructor', 'toString'])(
      'returns missing-operation error for %s without prototype collision',
      identifier => {
        const h = createHarness();
        expect(h.getStatus(identifier)).toEqual({
          identifier,
          action: 'GET',
          type: 'error',
          message: 'No such operation in progress',
        });
      }
    );
  });

  describe('INSTALL', () => {
    it('caches errors for missing URL and destroyed window before or after fetchPluginInfo', async () => {
      const h = createHarness();

      h.dispatch({ action: 'INSTALL', identifier: 'no-url' });
      await flushMicrotasks();
      expect(h.getStatus('no-url')).toMatchObject({
        identifier: 'no-url',
        action: 'GET',
        type: 'error',
        message: 'URL is required',
        percentage: 0,
      });

      h.win.setDestroyed(true);
      h.dispatch({ action: 'INSTALL', identifier: 'closed-before', URL: 'https://example.com/a' });
      await flushMicrotasks();
      expect(h.getStatus('closed-before')).toMatchObject({
        type: 'error',
        message: 'Main window is not available',
      });
      expect(h.pluginManager.fetchPluginInfo).not.toHaveBeenCalled();

      h.win.setDestroyed(false);
      const fetchDeferred = deferred<ArtifactHubHeadlampPkg>();
      h.pluginManager.fetchPluginInfo.mockReturnValueOnce(fetchDeferred.promise);
      h.dispatch({ action: 'INSTALL', identifier: 'closed-after', URL: 'https://example.com/b' });
      h.win.setDestroyed(true);
      fetchDeferred.resolve(makePluginInfo());
      await flushMicrotasks();

      expect(h.getStatus('closed-after')).toMatchObject({
        type: 'error',
        message: 'Main window is not available',
      });
      expect(h.dialogApi.showMessageBox).not.toHaveBeenCalled();
      expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
    });

    it('records terminal error and shows error box when fetchPluginInfo rejects', async () => {
      const h = createHarness();
      const url = 'https://artifacthub.io/packages/headlamp/test/bad';
      h.pluginManager.fetchPluginInfo.mockRejectedValueOnce(new Error('network error'));

      h.dispatch({ action: 'INSTALL', identifier: 'fetch-fail', URL: url });
      await flushMicrotasks();

      expect(h.getStatus('fetch-fail')).toEqual({
        identifier: 'fetch-fail',
        action: 'GET',
        type: 'error',
        message: 'Failed to fetch plugin info',
        percentage: 0,
      });
      expect(h.dialogApi.showErrorBox).toHaveBeenCalledWith(
        'Failed to fetch plugin info',
        `An error occurred while fetching plugin info from ${url}.`
      );
      expect(h.dialogApi.showMessageBox).not.toHaveBeenCalled();
      expect(h.deps.addRunCmdConsentFn).not.toHaveBeenCalled();
      expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
    });

    it('handles malformed extraFiles and unhandled handleInstall errors safely', async () => {
      const h = createHarness();
      h.pluginManager.fetchPluginInfo.mockResolvedValueOnce(
        makePluginInfo({ extraFiles: { broken: {} as any } })
      );

      h.dispatch({ action: 'INSTALL', identifier: 'bad-extra', URL: 'https://example.com/x' });
      await flushMicrotasks();

      expect(h.getStatus('bad-extra')).toMatchObject({
        type: 'error',
        message: 'Failed to fetch plugin info',
      });
      expect(h.dialogApi.showMessageBox).not.toHaveBeenCalled();

      h.pluginManager.fetchPluginInfo.mockRejectedValueOnce(new Error('boom'));
      h.dialogApi.showErrorBox.mockImplementationOnce(() => {
        throw new Error('dialog crashed');
      });
      h.dispatch({ action: 'INSTALL', identifier: 'unhandled', URL: 'https://example.com/y' });
      await flushMicrotasks();

      expect(console.error).toHaveBeenCalledWith(
        'plugin-manager: unhandled error in handleInstall:',
        expect.any(Error)
      );
    });

    it('aborts fetchPluginInfo via CANCEL without showing dialogs and records terminal cancellation', async () => {
      const h = createHarness();
      const rejectFetch = deferred<ArtifactHubHeadlampPkg>();
      const resolveFetch = deferred<ArtifactHubHeadlampPkg>();
      let capturedSignal: AbortSignal | undefined;

      h.pluginManager.fetchPluginInfo
        .mockImplementationOnce((_url, opts) => {
          capturedSignal = opts?.signal;
          return rejectFetch.promise;
        })
        .mockReturnValueOnce(resolveFetch.promise);

      h.dispatch({ action: 'INSTALL', identifier: 'cancel-rej', URL: 'https://example.com/1' });
      const { send: cancelSend } = h.dispatch({ action: 'CANCEL', identifier: 'cancel-rej' });
      expect(capturedSignal?.aborted).toBe(true);
      expect(lastReply(cancelSend)).toEqual({
        identifier: 'cancel-rej',
        action: 'CANCEL',
        type: 'info',
        message: 'cancellation requested',
      });
      expect(h.getStatus('cancel-rej')).toMatchObject({
        type: 'info',
        message: 'cancelling',
      });

      const { send: secondCancelSend } = h.dispatch({ action: 'CANCEL', identifier: 'cancel-rej' });
      expect(lastReply(secondCancelSend)).toEqual({
        identifier: 'cancel-rej',
        action: 'CANCEL',
        type: 'error',
        message: 'No such operation in progress',
      });

      rejectFetch.reject(new DOMException('Aborted', 'AbortError'));
      await flushMicrotasks();

      h.dispatch({ action: 'INSTALL', identifier: 'cancel-res', URL: 'https://example.com/2' });
      h.dispatch({ action: 'CANCEL', identifier: 'cancel-res' });
      resolveFetch.resolve(makePluginInfo());
      await flushMicrotasks();

      expect(h.dialogApi.showErrorBox).not.toHaveBeenCalled();
      expect(h.dialogApi.showMessageBox).not.toHaveBeenCalled();
      expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
      expect(h.getStatus('cancel-rej')).toEqual({
        identifier: 'cancel-rej',
        action: 'GET',
        type: 'error',
        message: 'Installation cancelled',
        percentage: 0,
      });
      expect(h.getStatus('cancel-res')).toEqual({
        identifier: 'cancel-res',
        action: 'GET',
        type: 'error',
        message: 'Installation cancelled',
        percentage: 0,
      });
    });

    it.each([
      { response: 1, displayName: 'Verified Display Name', expectedName: 'Verified Display Name' },
      { response: 2, displayName: '', expectedName: 'verified-pkg' },
    ])(
      'displays verified metadata ($expectedName) and fails closed for dialog response $response',
      async ({ response, displayName, expectedName }) => {
        const h = createHarness();
        const archKey = `${os.platform()}/${os.arch()}`;
        h.pluginManager.fetchPluginInfo.mockResolvedValueOnce(
          makePluginInfo({
            display_name: displayName,
            extraFiles: {
              bin: { arch: archKey, url: 'https://example.com/extra.tar.gz', checksum: 'def' },
            } as any,
          })
        );
        h.dialogApi.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false });

        h.dispatch({
          action: 'INSTALL',
          identifier: `consent-${response}`,
          URL: 'https://example.com/pkg',
          pluginName: 'Untrusted Spoofed Name',
        });
        await flushMicrotasks();

        expect(h.dialogApi.showMessageBox).toHaveBeenCalledWith(
          h.win.window,
          expect.objectContaining({
            cancelId: 1,
            defaultId: 1,
            noLink: true,
            signal: expect.any(AbortSignal),
            message: `Do you want to install the plugin "${expectedName}"?`,
            detail: expect.stringContaining(
              'https://example.com/plugin.tar.gz, https://example.com/extra.tar.gz'
            ),
          })
        );
        expect(h.getStatus(`consent-${response}`)).toEqual({
          identifier: `consent-${response}`,
          action: 'GET',
          type: 'error',
          message: 'installation cancelled due to user consent',
          percentage: 0,
        });
        expect(h.deps.addRunCmdConsentFn).not.toHaveBeenCalled();
        expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
      }
    );

    it('handles showMessageBox rejection and aborts pending showMessageBox via CANCEL', async () => {
      const h = createHarness();
      h.pluginManager.fetchPluginInfo.mockResolvedValue(makePluginInfo());

      h.dialogApi.showMessageBox.mockRejectedValueOnce(new Error('dialog failed'));
      h.dispatch({ action: 'INSTALL', identifier: 'box-err', URL: 'https://example.com/1' });
      await flushMicrotasks();
      expect(h.getStatus('box-err')).toMatchObject({
        type: 'error',
        message: 'An error occurred during the installation process',
      });

      const pendingResolve = deferred<{ response: number; checkboxChecked: boolean }>();
      const pendingReject = deferred<{ response: number; checkboxChecked: boolean }>();
      const dialogSignals: (AbortSignal | undefined)[] = [];
      h.dialogApi.showMessageBox
        .mockImplementationOnce((_win, opts) => {
          dialogSignals.push(opts.signal);
          return pendingResolve.promise;
        })
        .mockImplementationOnce((_win, opts) => {
          dialogSignals.push(opts.signal);
          return pendingReject.promise;
        });

      h.dispatch({ action: 'INSTALL', identifier: 'box-cancel-ok', URL: 'https://example.com/2' });
      h.dispatch({ action: 'INSTALL', identifier: 'box-cancel-err', URL: 'https://example.com/3' });
      await flushMicrotasks();

      h.dispatch({ action: 'CANCEL', identifier: 'box-cancel-ok' });
      h.dispatch({ action: 'CANCEL', identifier: 'box-cancel-err' });
      expect(dialogSignals.map(s => s?.aborted)).toEqual([true, true]);
      pendingResolve.resolve({ response: 0, checkboxChecked: false });
      pendingReject.reject(new Error('late dialog error'));
      await flushMicrotasks();

      expect(h.deps.addRunCmdConsentFn).not.toHaveBeenCalled();
      expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
      expect(h.getStatus('box-cancel-ok')).toEqual({
        identifier: 'box-cancel-ok',
        action: 'GET',
        type: 'error',
        message: 'Installation cancelled',
        percentage: 0,
      });
      expect(h.getStatus('box-cancel-err')).toEqual({
        identifier: 'box-cancel-err',
        action: 'GET',
        type: 'error',
        message: 'Installation cancelled',
        percentage: 0,
      });

      // Superseded install while showMessageBox is pending ignores late dialog resolution/rejection
      const staleBoxOk = deferred<{ response: number; checkboxChecked: boolean }>();
      const staleBoxErr = deferred<{ response: number; checkboxChecked: boolean }>();
      h.dialogApi.showMessageBox
        .mockReturnValueOnce(staleBoxOk.promise)
        .mockReturnValueOnce(staleBoxErr.promise);
      h.dispatch({ action: 'INSTALL', identifier: 'sup-ok', URL: 'https://example.com/4' });
      h.dispatch({ action: 'INSTALL', identifier: 'sup-err', URL: 'https://example.com/5' });
      await flushMicrotasks();

      h.pluginManager.fetchPluginInfo.mockReturnValue(deferred<ArtifactHubHeadlampPkg>().promise);
      h.dispatch({ action: 'INSTALL', identifier: 'sup-ok', URL: 'https://example.com/6' });
      h.dispatch({ action: 'INSTALL', identifier: 'sup-err', URL: 'https://example.com/7' });
      staleBoxOk.resolve({ response: 0, checkboxChecked: false });
      staleBoxErr.reject(new Error('stale dialog failure'));
      await flushMicrotasks();

      expect(h.getStatus('sup-ok')).toMatchObject({
        type: 'info',
        message: 'waiting for user consent',
      });
      expect(h.getStatus('sup-err')).toMatchObject({
        type: 'info',
        message: 'waiting for user consent',
      });
    });

    it('records terminal error when addRunCmdConsent throws', async () => {
      const h = createHarness();
      h.pluginManager.fetchPluginInfo.mockResolvedValueOnce(makePluginInfo());
      h.dialogApi.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      (h.deps.addRunCmdConsentFn as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
        throw new Error('consent persistence failed');
      });

      h.dispatch({ action: 'INSTALL', identifier: 'consent-err', URL: 'https://example.com/pkg' });
      await flushMicrotasks();

      expect(h.getStatus('consent-err')).toMatchObject({
        type: 'error',
        message: 'consent persistence failed',
        percentage: 0,
      });
      expect(h.pluginManager.installFromPluginPkg).not.toHaveBeenCalled();
    });

    it('completes happy-path install with progress percentages, error callback, and install rejection', async () => {
      const h = createHarness();
      const pluginInfo = makePluginInfo();
      let onProgress!: (progress: { type: string; message: string }) => void;
      const installDeferred = deferred<void>();

      h.pluginManager.fetchPluginInfo.mockResolvedValue(pluginInfo);
      h.dialogApi.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
      h.pluginManager.installFromPluginPkg
        .mockImplementationOnce((_info, _dest, _ver, cb) => {
          onProgress = cb;
          return installDeferred.promise;
        })
        .mockRejectedValueOnce('disk full');

      h.dispatch({
        action: 'INSTALL',
        identifier: 'ok-install',
        URL: 'https://example.com/pkg',
        destinationFolder: '/plugins',
        headlampVersion: '0.47.0',
      });
      await flushMicrotasks();

      expect(h.deps.ensureCertificatesFn).toHaveBeenCalledOnce();
      expect(h.deps.addRunCmdConsentFn).toHaveBeenCalledWith(pluginInfo);
      expect(h.pluginManager.installFromPluginPkg).toHaveBeenCalledWith(
        pluginInfo,
        '/plugins',
        '0.47.0',
        expect.any(Function),
        expect.any(AbortSignal)
      );

      for (const [message, type, percentage] of [
        ['Fetching Plugin Metadata', 'info', 20],
        ['Plugin Metadata Fetched', 'info', 30],
        ['Downloading Plugin', 'processing', 50],
        ['Plugin Downloaded', 'processing', 100],
        ['Plugin Installed', 'success', 0],
        ['Install callback failed', 'error', 0],
      ] as const) {
        onProgress({ type, message });
        expect(h.getStatus('ok-install')).toEqual({
          identifier: 'ok-install',
          action: 'GET',
          type,
          message,
          percentage,
        });
      }
      installDeferred.resolve();
      await flushMicrotasks();

      h.dispatch({ action: 'INSTALL', identifier: 'rej-install', URL: 'https://example.com/pkg' });
      await flushMicrotasks();
      expect(h.getStatus('rej-install')).toEqual({
        identifier: 'rej-install',
        action: 'GET',
        type: 'error',
        message: 'disk full',
        percentage: 0,
      });
    });

    it('aborts superseded run on duplicate identifier and ignores stale updates or rejections', async () => {
      const h = createHarness();
      const firstFetch = deferred<ArtifactHubHeadlampPkg>();
      const secondFetch = deferred<ArtifactHubHeadlampPkg>();
      let firstSignal: AbortSignal | undefined;

      h.pluginManager.fetchPluginInfo
        .mockImplementationOnce((_url, opts) => {
          firstSignal = opts?.signal;
          return firstFetch.promise;
        })
        .mockReturnValueOnce(secondFetch.promise);

      h.dispatch({ action: 'INSTALL', identifier: 'dup', URL: 'https://example.com/old' });
      h.dispatch({ action: 'INSTALL', identifier: 'dup', URL: 'https://example.com/new' });

      expect(firstSignal?.aborted).toBe(true);
      firstFetch.reject(new Error('stale fetch error'));
      await flushMicrotasks();

      expect(h.dialogApi.showErrorBox).not.toHaveBeenCalled();
      expect(h.getStatus('dup')).toMatchObject({
        type: 'info',
        message: 'waiting for user consent',
      });

      // Also verify stale install progress & rejection cannot clobber a newer entry
      const firstInstall = deferred<void>();
      let staleProgress!: (progress: { type: string; message: string }) => void;
      h.dialogApi.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
      h.pluginManager.installFromPluginPkg.mockImplementationOnce((_info, _dest, _ver, cb) => {
        staleProgress = cb;
        return firstInstall.promise;
      });
      secondFetch.resolve(makePluginInfo());
      await flushMicrotasks();

      const thirdFetch = deferred<ArtifactHubHeadlampPkg>();
      const fourthFetch = deferred<ArtifactHubHeadlampPkg>();
      h.pluginManager.fetchPluginInfo
        .mockReturnValueOnce(thirdFetch.promise)
        .mockReturnValueOnce(fourthFetch.promise);
      h.dispatch({ action: 'INSTALL', identifier: 'dup', URL: 'https://example.com/newest' });

      staleProgress({ type: 'error', message: 'stale progress' });
      firstInstall.reject(new Error('stale install error'));
      await flushMicrotasks();

      // Superseded fetch that resolves late cannot open a dialog or clobber the newer entry
      h.dispatch({ action: 'INSTALL', identifier: 'dup', URL: 'https://example.com/final' });
      thirdFetch.resolve(makePluginInfo());
      await flushMicrotasks();

      expect(h.dialogApi.showMessageBox).toHaveBeenCalledTimes(1);
      expect(h.getStatus('dup')).toMatchObject({
        type: 'info',
        message: 'waiting for user consent',
      });
    });
  });

  describe('UPDATE', () => {
    it('validates pluginName, tracks progress callbacks, and catches async and sync errors', async () => {
      const h = createHarness();

      h.dispatch({ action: 'UPDATE', identifier: 'upd-missing' });
      expect(h.getStatus('upd-missing')).toMatchObject({
        type: 'error',
        message: 'Plugin Name is required',
      });

      let onProgress!: (progress: { type: string; message: string }) => void;
      h.pluginManager.update
        .mockImplementationOnce((_name, _dest, _ver, cb) => {
          onProgress = cb;
          return Promise.resolve();
        })
        .mockRejectedValueOnce(new Error('async update failed'))
        .mockImplementationOnce(() => {
          throw new Error('sync update failed');
        });

      h.dispatch({
        action: 'UPDATE',
        identifier: 'upd-ok',
        pluginName: 'my-plugin',
        destinationFolder: '/plugins',
        headlampVersion: '0.47.0',
      });
      expect(h.pluginManager.update).toHaveBeenCalledWith(
        'my-plugin',
        '/plugins',
        '0.47.0',
        expect.any(Function),
        expect.any(AbortSignal)
      );
      onProgress({ type: 'success', message: 'Plugin Updated' });
      expect(h.getStatus('upd-ok')).toMatchObject({
        type: 'success',
        message: 'Plugin Updated',
      });
      onProgress({ type: 'error', message: 'update warning' });
      expect(h.getStatus('upd-ok')).toMatchObject({
        type: 'error',
        message: 'update warning',
      });

      h.dispatch({ action: 'UPDATE', identifier: 'upd-async-err', pluginName: 'my-plugin' });
      await flushMicrotasks();
      expect(h.getStatus('upd-async-err')).toMatchObject({
        type: 'error',
        message: 'async update failed',
        percentage: 0,
      });

      h.dispatch({ action: 'UPDATE', identifier: 'upd-sync-err', pluginName: 'my-plugin' });
      expect(h.getStatus('upd-sync-err')).toMatchObject({
        type: 'error',
        message: 'sync update failed',
        percentage: 0,
      });
    });
  });

  describe('UNINSTALL', () => {
    it('validates pluginName, forwards consent removal, tracks progress, and catches sync and async errors', async () => {
      const h = createHarness();

      h.dispatch({ action: 'UNINSTALL', identifier: 'un-missing' });
      expect(h.getStatus('un-missing')).toMatchObject({
        type: 'error',
        message: 'Plugin Name is required',
      });

      h.pluginManager.uninstall
        .mockImplementationOnce((_name, _dest, cb, beforeRemove) => {
          beforeRemove?.('bundle-dir');
          cb?.({ type: 'success', message: 'Plugin Uninstalled' });
        })
        .mockImplementationOnce((_name, _dest, cb) => {
          cb?.({ type: 'error', message: 'uninstall callback error' });
        })
        .mockImplementationOnce(() => {
          throw new Error('sync uninstall failed');
        })
        .mockReturnValueOnce(Promise.reject(new Error('async uninstall failed')));

      h.dispatch({
        action: 'UNINSTALL',
        identifier: 'un-ok',
        pluginName: 'my-plugin',
        destinationFolder: '/plugins',
      });
      expect(h.deps.removeRunCmdConsentFn).toHaveBeenCalledWith('my-plugin', 'bundle-dir');
      expect(h.getStatus('un-ok')).toMatchObject({
        type: 'success',
        message: 'Plugin Uninstalled',
      });

      h.dispatch({ action: 'UNINSTALL', identifier: 'un-cb-err', pluginName: 'my-plugin' });
      expect(h.getStatus('un-cb-err')).toMatchObject({
        type: 'error',
        message: 'uninstall callback error',
      });

      h.dispatch({ action: 'UNINSTALL', identifier: 'un-sync-err', pluginName: 'my-plugin' });
      expect(h.getStatus('un-sync-err')).toMatchObject({
        type: 'error',
        message: 'sync uninstall failed',
        percentage: 0,
      });

      h.dispatch({ action: 'UNINSTALL', identifier: 'un-async-err', pluginName: 'my-plugin' });
      await flushMicrotasks();
      expect(h.getStatus('un-async-err')).toMatchObject({
        type: 'error',
        message: 'async uninstall failed',
        percentage: 0,
      });
    });
  });

  describe('LIST', () => {
    it('lists a specific destinationFolder and handles synchronous throws', () => {
      const h = createHarness();
      h.pluginManager.list
        .mockImplementationOnce((_dir, cb) => {
          cb?.({ type: 'success', message: 'Plugins Listed', data: [{ pluginName: 'p1' }] });
        })
        .mockImplementationOnce(() => {
          throw new Error('list folder failed');
        });

      const { send: okSend } = h.dispatch({
        action: 'LIST',
        identifier: 'list-dir',
        destinationFolder: '/custom',
      });
      expect(lastReply(okSend)).toEqual({
        identifier: 'list-dir',
        action: 'LIST',
        type: 'success',
        message: 'Plugins Listed',
        data: [{ pluginName: 'p1' }],
      });

      const { send: errSend } = h.dispatch({
        action: 'LIST',
        identifier: 'list-dir-err',
        destinationFolder: '/custom',
      });
      expect(lastReply(errSend)).toEqual({
        identifier: 'list-dir-err',
        action: 'LIST',
        type: 'error',
        message: 'list folder failed',
      });
    });

    it('aggregates default directories, ignores ENOENT, logs other dir errors, and handles outer throw', () => {
      const h = createHarness();
      const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });

      h.pluginManager.list
        .mockReturnValueOnce([{ pluginName: 'shipped-1' }])
        .mockImplementationOnce(() => {
          throw enoent;
        })
        .mockImplementationOnce(() => {
          throw new Error('permission denied');
        });

      const { send } = h.dispatch({ action: 'LIST', identifier: 'list-all' });
      expect(lastReply(send)).toEqual({
        identifier: 'list-all',
        action: 'LIST',
        type: 'success',
        message: 'Plugins Listed',
        data: [{ pluginName: 'shipped-1' }],
      });
      expect(console.error).toHaveBeenCalledWith(
        'Error listing development plugins:',
        expect.any(Error)
      );

      // Undefined return from list is skipped cleanly
      h.pluginManager.list.mockReturnValue(undefined);
      const { send: emptySend } = h.dispatch({ action: 'LIST', identifier: 'list-empty' });
      expect(lastReply(emptySend)).toMatchObject({ type: 'success', data: [] });

      // Outer catch when resolving directory throws
      (h.deps.userDir as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
        throw new Error('userDir unavailable');
      });
      const { send: outerErr } = h.dispatch({ action: 'LIST', identifier: 'list-outer-err' });
      expect(lastReply(outerErr)).toEqual({
        identifier: 'list-outer-err',
        action: 'LIST',
        type: 'error',
        message: 'userDir unavailable',
      });
    });

    it('uses resourcesPath for shipped plugins when packaged and buildDir in dev', () => {
      const resourcesPath = path.join('fake', 'resources');
      const buildDir = path.join('fake', 'build');

      expect(resolveShippedPluginsDir(false, buildDir, resourcesPath)).toBe(
        path.join(resourcesPath, '.plugins')
      );
      expect(resolveShippedPluginsDir(true, buildDir, resourcesPath)).toBe(
        path.join(buildDir, '.plugins')
      );

      for (const isDev of [false, true]) {
        const expectedShippedDir = path.join(isDev ? buildDir : resourcesPath, '.plugins');
        const h = createHarness({
          shippedDir: resolveShippedPluginsDir(isDev, buildDir, resourcesPath),
        });
        h.pluginManager.list.mockReturnValue([]);

        h.dispatch({ action: 'LIST', identifier: `list-shipped-${isDev}` });
        expect(h.pluginManager.list).toHaveBeenNthCalledWith(1, expectedShippedDir);
      }
    });
  });

  describe('CANCEL', () => {
    it('replies with error for unknown, non-cancellable, or already-settled operations while preserving status', async () => {
      const h = createHarness();

      const { send: unknownSend } = h.dispatch({ action: 'CANCEL', identifier: 'missing' });
      expect(lastReply(unknownSend)).toEqual({
        identifier: 'missing',
        action: 'CANCEL',
        type: 'error',
        message: 'No such operation in progress',
      });

      h.dispatch({ action: 'UNINSTALL', identifier: 'un-op', pluginName: 'p' });
      const { send: nonCancellableSend } = h.dispatch({ action: 'CANCEL', identifier: 'un-op' });
      expect(lastReply(nonCancellableSend)).toEqual({
        identifier: 'un-op',
        action: 'CANCEL',
        type: 'error',
        message: 'No such operation in progress',
      });

      // Completed install cannot be cancelled and retains its terminal success status
      h.pluginManager.fetchPluginInfo.mockResolvedValueOnce(makePluginInfo());
      h.dialogApi.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      h.pluginManager.installFromPluginPkg.mockImplementationOnce((_info, _dest, _ver, cb) => {
        cb({ type: 'success', message: 'Plugin Installed' });
        return Promise.resolve();
      });
      h.dispatch({ action: 'INSTALL', identifier: 'done-op', URL: 'https://example.com/pkg' });
      await flushMicrotasks();

      const { send: lateCancelSend } = h.dispatch({ action: 'CANCEL', identifier: 'done-op' });
      expect(lastReply(lateCancelSend)).toEqual({
        identifier: 'done-op',
        action: 'CANCEL',
        type: 'error',
        message: 'No such operation in progress',
      });
      expect(h.getStatus('done-op')).toMatchObject({
        type: 'success',
        message: 'Plugin Installed',
      });

      // Late CANCEL during commit still preserves actual success if installFromPluginPkg finishes
      const commitDeferred = deferred<void>();
      let commitProgress!: (progress: { type: string; message: string }) => void;
      h.pluginManager.fetchPluginInfo.mockResolvedValueOnce(makePluginInfo());
      h.dialogApi.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      h.pluginManager.installFromPluginPkg.mockImplementationOnce((_info, _dest, _ver, cb) => {
        commitProgress = cb;
        return commitDeferred.promise;
      });
      h.dispatch({ action: 'INSTALL', identifier: 'commit-op', URL: 'https://example.com/pkg' });
      await flushMicrotasks();

      const { send: commitCancelSend } = h.dispatch({ action: 'CANCEL', identifier: 'commit-op' });
      expect(lastReply(commitCancelSend)).toEqual({
        identifier: 'commit-op',
        action: 'CANCEL',
        type: 'info',
        message: 'cancellation requested',
      });
      commitProgress({ type: 'success', message: 'Plugin Installed' });
      commitDeferred.resolve();
      await flushMicrotasks();

      expect(h.getStatus('commit-op')).toMatchObject({
        type: 'success',
        message: 'Plugin Installed',
      });
    });
  });

  describe('handler lifecycle and default deps', () => {
    it('replaces previous listener without duplicating invocations and cleans up on window close', () => {
      const h = createHarness();
      h.listeners.setupEventHandlers();

      const { send } = h.dispatch({ action: 'GET', identifier: 'none' });
      expect(send).toHaveBeenCalledTimes(1);

      let signal: AbortSignal | undefined;
      h.pluginManager.fetchPluginInfo.mockImplementationOnce((_url, opts) => {
        signal = opts?.signal;
        return deferred<ArtifactHubHeadlampPkg>().promise;
      });
      h.dispatch({ action: 'INSTALL', identifier: 'inflight', URL: 'https://example.com/p' });
      h.dispatch({ action: 'UNINSTALL', identifier: 'no-ctrl', pluginName: 'p' });

      h.win.emitter.emit('closed');

      expect(signal?.aborted).toBe(true);
      expect(h.ipc.emitter.listenerCount('plugin-manager')).toBe(0);

      // Re-registering on the same instance confirms cache was cleared on close
      h.listeners.setupEventHandlers();
      expect(h.getStatus('inflight')).toMatchObject({
        type: 'error',
        message: 'No such operation in progress',
      });
      expect(h.getStatus('no-ctrl')).toMatchObject({
        type: 'error',
        message: 'No such operation in progress',
      });
    });

    it('does not remove a newer window listener when an older window closes', () => {
      const ipc = createFakeIpc();
      const firstWin = createFakeWindow();
      const secondWin = createFakeWindow();
      const baseDeps: PluginManagerIpcDeps = {
        ipcMain: ipc as unknown as IpcMain,
        isAuthorizedEvent: () => true,
        ensureCertificatesFn: vi.fn(),
      };

      new PluginManagerEventListeners(firstWin.window, baseDeps).setupEventHandlers();
      new PluginManagerEventListeners(secondWin.window, baseDeps).setupEventHandlers();

      firstWin.emitter.emit('closed');
      expect(ipc.emitter.listenerCount('plugin-manager')).toBe(1);
    });

    it('supports windows without once() and uses default dependencies when omitted', () => {
      const minimalWindow = { isDestroyed: vi.fn(() => false) } as unknown as BrowserWindow;
      const instance = new PluginManagerEventListeners(minimalWindow, {
        isAuthorizedEvent: () => true,
        ensureCertificatesFn: vi.fn(),
      });

      instance.setupEventHandlers();
      expect(defaultIpcMain.on).toHaveBeenCalledWith('plugin-manager', expect.any(Function));
    });
  });
});
