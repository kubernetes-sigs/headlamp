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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginManager } from './pluginManager';

describe('PluginManager', () => {
  let handleResponse: (response: string) => void;
  const send = vi.fn();
  const receive = vi.fn();
  const unsubscribe = vi.fn();
  const removeListener = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    send.mockReset();
    receive.mockReset();
    receive.mockImplementation((_channel, listener) => {
      handleResponse = listener;
      return unsubscribe;
    });
    unsubscribe.mockReset();
    removeListener.mockReset();
    window.desktopApi = {
      platform: 'darwin',
      send,
      receive,
      removeListener,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      'install',
      () => PluginManager.install('operation-1', 'example', 'https://example.com/plugin'),
      'INSTALL',
    ],
    ['update', () => PluginManager.update('operation-1', 'example'), 'UPDATE'],
    ['uninstall', () => PluginManager.uninstall('operation-1', 'example'), 'UNINSTALL'],
    ['cancel', () => PluginManager.cancel('operation-1'), 'CANCEL'],
  ] as const)('sends the %s request', (_method, invoke, action) => {
    invoke();

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      'plugin-manager',
      expect.stringContaining(`"action":"${action}"`)
    );
  });

  it('returns installed plugins from a list response', async () => {
    const response = PluginManager.list();

    handleResponse(
      JSON.stringify({
        type: 'success',
        message: 'done',
        identifier: 'list-plugins',
        data: { example: { version: '1.0.0' } },
      })
    );

    await expect(response).resolves.toEqual({ example: { version: '1.0.0' } });
  });

  it('rejects an error list response', async () => {
    const response = PluginManager.list();

    handleResponse(
      JSON.stringify({ type: 'error', message: 'list failed', identifier: 'list-plugins' })
    );

    await expect(response).rejects.toThrow('list failed');
  });

  it('unsubscribes after receiving the matching response', async () => {
    const response = PluginManager.getStatus('operation-1');

    handleResponse(JSON.stringify({ type: 'success', message: 'done', identifier: 'operation-1' }));

    await expect(response).resolves.toMatchObject({ identifier: 'operation-1' });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(removeListener).not.toHaveBeenCalled();
  });

  it('unsubscribes after malformed JSON', async () => {
    const response = PluginManager.getStatus('operation-1');

    handleResponse('{');

    await expect(response).rejects.toBeInstanceOf(SyntaxError);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('rejects malformed JSON when receive returns no unsubscribe function', async () => {
    receive.mockImplementationOnce((_channel, listener) => {
      handleResponse = listener;
    });
    const response = PluginManager.getStatus('operation-1');

    handleResponse('{');

    await expect(response).rejects.toBeInstanceOf(SyntaxError);
  });

  it('unsubscribes after the response limit', async () => {
    const response = PluginManager.getStatus('operation-1');

    for (let index = 0; index < 10; index++) {
      handleResponse(
        JSON.stringify({ type: 'progress', message: 'working', identifier: `other-${index}` })
      );
    }

    await expect(response).rejects.toThrow('Message limit exceeded');
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('unsubscribes after timing out', async () => {
    const response = PluginManager.getStatus('operation-1');
    const rejection = expect(response).rejects.toThrow('Timeout exceeded');

    await vi.advanceTimersByTimeAsync(10000);

    await rejection;
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('rejects after timing out when receive returns no unsubscribe function', async () => {
    receive.mockImplementationOnce((_channel, listener) => {
      handleResponse = listener;
    });
    const response = PluginManager.getStatus('operation-1');
    const rejection = expect(response).rejects.toThrow('Timeout exceeded');

    await vi.advanceTimersByTimeAsync(10000);

    await rejection;
  });

  it('ignores mismatched action replies until the expected action arrives', async () => {
    const statusPromise = PluginManager.getStatus('operation-1');

    handleResponse(
      JSON.stringify({
        identifier: 'operation-1',
        action: 'CANCEL',
        type: 'info',
        message: 'cancellation requested',
      })
    );
    handleResponse(
      JSON.stringify({
        identifier: 'operation-1',
        action: 'GET',
        type: 'error',
        message: 'No such operation in progress',
      })
    );

    await expect(statusPromise).resolves.toMatchObject({
      identifier: 'operation-1',
      action: 'GET',
      type: 'error',
      message: 'No such operation in progress',
    });
    expect(unsubscribe).toHaveBeenCalledOnce();

    const listPromise = PluginManager.list();
    handleResponse(
      JSON.stringify({
        identifier: 'list-plugins',
        action: 'GET',
        type: 'error',
        message: 'wrong action',
      })
    );
    handleResponse(
      JSON.stringify({
        identifier: 'list-plugins',
        action: 'LIST',
        type: 'success',
        message: 'Plugins Listed',
        data: { example: { version: '2.0.0' } },
      })
    );

    await expect(listPromise).resolves.toEqual({ example: { version: '2.0.0' } });
  });

  it('ignores non-object JSON payloads safely without throwing', async () => {
    const response = PluginManager.getStatus('operation-1');

    handleResponse('null');
    handleResponse('42');
    handleResponse(
      JSON.stringify({
        identifier: 'operation-1',
        action: 'GET',
        type: 'info',
        message: 'still running',
      })
    );

    await expect(response).resolves.toMatchObject({
      identifier: 'operation-1',
      action: 'GET',
      type: 'info',
      message: 'still running',
    });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('registers the listener before sending so synchronous replies are captured', async () => {
    send.mockImplementationOnce(() => {
      handleResponse(
        JSON.stringify({
          identifier: 'sync-op',
          action: 'GET',
          type: 'success',
          message: 'instant',
        })
      );
    });

    const status = await PluginManager.getStatus('sync-op');
    expect(status).toMatchObject({ identifier: 'sync-op', action: 'GET', message: 'instant' });
    expect(receive.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);

    send.mockImplementationOnce(() => {
      handleResponse(
        JSON.stringify({
          identifier: 'list-plugins',
          action: 'LIST',
          type: 'success',
          message: 'Plugins Listed',
          data: { sync: { version: '1.0.0' } },
        })
      );
    });

    await expect(PluginManager.list()).resolves.toEqual({ sync: { version: '1.0.0' } });
  });

  it('accepts responses that omit action for backwards compatibility', async () => {
    const statusPromise = PluginManager.getStatus('legacy-op');
    handleResponse(JSON.stringify({ identifier: 'legacy-op', type: 'info', message: 'legacy' }));

    await expect(statusPromise).resolves.toEqual({
      identifier: 'legacy-op',
      type: 'info',
      message: 'legacy',
    });
  });
});
