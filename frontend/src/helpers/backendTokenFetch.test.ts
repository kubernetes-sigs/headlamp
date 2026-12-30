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
  createBackendTokenFetch,
  DesktopBackendApi,
  initializeDesktopBackend,
} from './backendTokenFetch';
import { getHeadlampAPIHeaders, setBackendToken } from './getHeadlampAPIHeaders';

describe('createBackendTokenFetch', () => {
  const response = new Response();

  it('adds the backend token to local backend requests', async () => {
    const fetchImplementation = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      fetchImplementation,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => 4466
    );

    await backendFetch('http://127.0.0.1:4466/externalproxy', {
      headers: { 'Forward-To': 'https://artifacthub.io/api/v1/packages/search' },
    });

    const headers = new Headers(fetchImplementation.mock.calls[0][1]?.headers);
    expect(fetchImplementation.mock.calls[0][0]).toBe('http://127.0.0.1:4466/externalproxy');
    expect(headers.get('Forward-To')).toBe('https://artifacthub.io/api/v1/packages/search');
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
  });

  it('directs the bundled App Catalog proxy to the confirmed port before authenticating', async () => {
    const send = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      send,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => 4479
    );
    const init = { headers: { 'Forward-To': 'https://artifacthub.io/api/v1/packages/search' } };

    await backendFetch('http://localhost:4466/externalproxy', init);

    expect(send).toHaveBeenCalledWith('http://127.0.0.1:4479/externalproxy', {
      headers: expect.any(Headers),
    });
    const headers = new Headers(send.mock.calls[0][1]?.headers);
    expect(headers.get('Forward-To')).toBe(init.headers['Forward-To']);
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');

    await backendFetch('http://localhost:4466/config', init);
    expect(send).toHaveBeenLastCalledWith('http://localhost:4466/config', init);
    await backendFetch('http://localhost:4466/externalproxy');
    expect(send).toHaveBeenLastCalledWith('http://localhost:4466/externalproxy', undefined);
    await backendFetch('http://localhost:4467/externalproxy', init);
    expect(send).toHaveBeenLastCalledWith('http://localhost:4467/externalproxy', init);
    const otherTarget = { headers: { 'Forward-To': 'https://other.example.com/' } };
    await backendFetch('http://localhost:4466/externalproxy', otherTarget);
    expect(send).toHaveBeenLastCalledWith('http://localhost:4466/externalproxy', otherTarget);
    const post = { ...init, method: 'POST' };
    await backendFetch('http://localhost:4466/externalproxy', post);
    expect(send).toHaveBeenLastCalledWith('http://localhost:4466/externalproxy', post);
  });

  it('leaves the legacy port alone when Proxy-To overrides Forward-To', async () => {
    const send = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      send,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => 4479
    );
    const request = new Request('http://localhost:4466/externalproxy', {
      headers: {
        'Forward-To': 'https://artifacthub.io/api/v1/packages/search',
        'proxy-to': 'https://other.example.com/',
      },
    });

    await backendFetch(request);

    expect(send).toHaveBeenCalledWith(request, undefined);
  });

  it('replaces stale tokens on Request objects', async () => {
    const fetchImplementation = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      fetchImplementation,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => 4466
    );
    const request = new Request('http://127.0.0.1:4466/config', {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': 'stale-token' },
    });

    await backendFetch(request);

    const headers = new Headers(fetchImplementation.mock.calls[0][1]?.headers);
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
  });

  it('rewrites legacy loopback requests without exposing the token to other origins or ports', async () => {
    const fetchImplementation = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      fetchImplementation,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => 4466
    );

    await backendFetch('https://artifacthub.io/api/v1/packages/search');
    await backendFetch('http://localhost:4466/config');
    await backendFetch('http://[::1]:4466/config');
    await backendFetch('http://localhost:4467/config');
    await backendFetch('http://[::1]:4467/config');

    expect(fetchImplementation).toHaveBeenNthCalledWith(
      1,
      'https://artifacthub.io/api/v1/packages/search',
      undefined
    );
    expect(fetchImplementation).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4466/config',
      expect.objectContaining({ headers: expect.any(Headers) })
    );
    expect(fetchImplementation).toHaveBeenNthCalledWith(
      3,
      'http://127.0.0.1:4466/config',
      expect.objectContaining({ headers: expect.any(Headers) })
    );
    expect(fetchImplementation).toHaveBeenNthCalledWith(
      4,
      'http://localhost:4467/config',
      undefined
    );
    expect(fetchImplementation).toHaveBeenNthCalledWith(5, 'http://[::1]:4467/config', undefined);
  });

  it('leaves requests unchanged until the backend token is available', async () => {
    const fetchImplementation = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      fetchImplementation,
      () => ({}),
      () => 4466
    );

    await backendFetch('http://127.0.0.1:4466/config');

    expect(fetchImplementation).toHaveBeenCalledWith('http://127.0.0.1:4466/config', undefined);
  });

  it('does not expose a token before the selected backend port is available', async () => {
    const fetchImplementation = testRunner.fn<typeof fetch>().mockResolvedValue(response);
    const backendFetch = createBackendTokenFetch(
      fetchImplementation,
      () => ({ 'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token' }),
      () => undefined
    );

    await backendFetch('http://127.0.0.1:4466/config');

    expect(fetchImplementation).toHaveBeenCalledWith('http://127.0.0.1:4466/config', undefined);
  });
});

describe('initializeDesktopBackend', () => {
  it('waits for both the selected port and token before allowing backend requests', () => {
    const callbacks: Record<string, (value: string | number) => void> = {};
    const unsubscribers = [testRunner.fn(), testRunner.fn(), testRunner.fn()];
    const api = {
      send: testRunner.fn(),
      receive: testRunner.fn((channel: string, callback: (value: string | number) => void) => {
        callbacks[channel] = callback;
        return unsubscribers[Object.keys(callbacks).length - 1];
      }),
    };
    const onReady = testRunner.fn();
    const onUnavailable = testRunner.fn();
    window.headlampBackendPort = 4466;
    setBackendToken('stale-token');

    const cleanup = initializeDesktopBackend(
      api as unknown as DesktopBackendApi,
      onReady,
      onUnavailable
    );
    callbacks['backend-token']('desktop-token');

    expect(onReady).not.toHaveBeenCalled();
    expect(window.headlampBackendPort).toBeUndefined();
    expect(getHeadlampAPIHeaders()).toEqual({});

    callbacks['backend-port'](4467);

    expect(window.headlampBackendPort).toBe(4467);
    expect(getHeadlampAPIHeaders()).toEqual({
      'X-HEADLAMP_BACKEND-TOKEN': 'desktop-token',
    });
    expect(onReady).toHaveBeenCalledOnce();
    expect(api.send.mock.calls).toEqual([['request-backend-token'], ['request-backend-port']]);

    callbacks['backend-unavailable'](undefined as never);

    expect(window.headlampBackendPort).toBeUndefined();
    expect(getHeadlampAPIHeaders()).toEqual({});
    expect(onUnavailable).toHaveBeenCalledOnce();

    cleanup();
    expect(unsubscribers[0]).toHaveBeenCalledOnce();
    expect(unsubscribers[1]).toHaveBeenCalledOnce();
    expect(unsubscribers[2]).toHaveBeenCalledOnce();
    setBackendToken(null);
  });
});
