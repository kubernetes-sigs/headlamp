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

import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { encodeBase64 } from '../../../../helpers/base64';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { isBackstage } from '../../../../helpers/isBackstage';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  beginClusterConnectionKubeconfigMutation,
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  failClusterConnectionPreparation,
  releaseClusterConnectionPreparation,
  resetPreparedClusterConnections,
} from '../../../preparedClusterConnection';
import { clusterRequest } from './clusterRequests';

vi.mock('../../../../helpers/addBackstageAuthHeaders', () => ({
  addBackstageAuthHeaders: vi.fn(headers => headers),
}));

vi.mock('../../../../helpers/isBackstage', () => ({
  isBackstage: vi.fn(() => false),
}));

vi.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn(),
}));

vi.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: vi.fn(),
}));

vi.mock('../../../auth', () => ({
  logout: vi.fn(),
}));

describe('clusterRequest transports', () => {
  beforeEach(() => {
    resetPreparedClusterConnections();
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    setBackendToken('desktop-token');
    vi.mocked(isBackstage).mockReturnValue(false);
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue(null);
    vi.mocked(getUserIdFromLocalStorage).mockReturnValue('desktop-user');
    vi.mocked(addBackstageAuthHeaders).mockImplementation(headers => headers ?? {});
  });

  afterEach(() => {
    vi.useRealTimers();
    setBackendToken(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves caller and stateless headers with the backend token', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('encoded-kubeconfig');
    (fetch as Mock).mockResolvedValue(
      new Response(JSON.stringify({ kind: 'PodList' }), { status: 200 })
    );

    await clusterRequest('/api/v1/pods', {
      cluster: 'desktop-cluster',
      headers: new Headers({ 'X-Caller': 'caller-value' }),
    });

    const [url, init] = (fetch as Mock).mock.lastCall!;
    const headers = new Headers(init.headers);
    expect(url).toContain('/clusters/desktop-cluster/api/v1/pods');
    expect(headers.get('X-Caller')).toBe('caller-value');
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
    expect(headers.get('KUBECONFIG')).toBe('encoded-kubeconfig');
    expect(headers.get('X-HEADLAMP-USER-ID')).toBe('desktop-user');
  });

  it('retries a stateless request once after establishing a dynamic owner session', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('encoded-kubeconfig');
    (fetch as Mock)
      .mockResolvedValueOnce(
        new Response('authentication required', {
          status: 401,
          headers: { 'X-Headlamp-Dynamic-Owner': 'required' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ clusters: [{ name: 'main', meta_data: {} }] }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ kind: 'PodList' }), { status: 200 }));

    await expect(clusterRequest('/api/v1/pods', { cluster: 'stateless-cluster' })).resolves.toEqual(
      { kind: 'PodList' }
    );

    const urls = (fetch as Mock).mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(4);
    expect(urls[1]).toMatch(/\/config$/);
    expect(urls[2]).toMatch(/\/clusters\/main\/dynamic-owner-session$/);
    expect(urls[3]).toContain('/clusters/stateless-cluster/api/v1/pods');
  });

  it('adds the backend token to requests without a cluster', async () => {
    (fetch as Mock).mockResolvedValue(
      new Response(JSON.stringify({ clusters: [] }), { status: 200 })
    );

    await clusterRequest('/config');

    const [url, init] = (fetch as Mock).mock.lastCall!;
    const headers = new Headers(init.headers);
    expect(url).toContain('/config');
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
  });

  it('pins stored kubeconfig requests while replacement preparation is pending or failed', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockResolvedValue(new Response('{}', { status: 200 }));
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });
    beginClusterConnectionPreparation('desktop-cluster');

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('prepared-kubeconfig');
  });

  it('does not attach replacement stored kubeconfig while backend preparation is pending', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockResolvedValue(new Response('{}', { status: 200 }));
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: false,
      kubeconfig: null,
    });
    beginClusterConnectionPreparation('desktop-cluster');

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.has('KUBECONFIG')).toBe(false);
  });

  it('does not let polling replace the last successfully prepared connection', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockImplementation(async () => new Response('{}', { status: 200 }));
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });

    await clusterRequest('/version', { cluster: 'desktop-cluster' });
    let headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('replacement-kubeconfig');

    beginClusterConnectionPreparation('desktop-cluster');
    await clusterRequest('/version', { cluster: 'desktop-cluster' });
    headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('prepared-kubeconfig');
  });

  it('pins raw and custom kubeconfig context names before storage publishes replacements', async () => {
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });
    beginClusterConnectionKubeconfigMutation(
      encodeBase64(`contexts:
  - name: desktop-cluster
    context:
      extensions:
        - name: headlamp_info
          extension:
            customName: pretty-cluster
`)
    );
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockResolvedValue(new Response('{}', { status: 200 }));

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('prepared-kubeconfig');
  });

  it('resolves current stored config after cancellation or a successful configuration-only retry', async () => {
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });
    beginClusterConnectionPreparation('desktop-cluster');
    failClusterConnectionPreparation('desktop-cluster');
    releaseClusterConnectionPreparation('desktop-cluster');
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockResolvedValue(new Response('{}', { status: 200 }));

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('replacement-kubeconfig');
  });

  it('re-resolves a kubeconfig lookup that finishes after replacement preparation begins', async () => {
    let finishLookup!: (value: string) => void;
    vi.mocked(findKubeconfigByClusterName).mockReturnValueOnce(
      new Promise(resolve => {
        finishLookup = resolve;
      })
    );
    (fetch as Mock).mockResolvedValue(new Response('{}', { status: 200 }));

    const request = clusterRequest('/version', { cluster: 'desktop-cluster' });
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });
    beginClusterConnectionPreparation('desktop-cluster');
    finishLookup('replacement-kubeconfig');
    await request;

    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('prepared-kubeconfig');
    expect(findKubeconfigByClusterName).toHaveBeenCalledOnce();
  });

  it('overwrites a caller backend token without creating a duplicate header', async () => {
    (fetch as Mock).mockResolvedValue(
      new Response(JSON.stringify({ clusters: [] }), { status: 200 })
    );

    await clusterRequest('/config', {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': 'stale-token' },
    });

    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
    expect([...headers.keys()].filter(name => name === 'x-headlamp_backend-token')).toHaveLength(1);
  });

  it.each([200, 403])('signals refreshed credentials for v1 status %s responses', async status => {
    const credentialChange = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialChange);
    (fetch as Mock).mockResolvedValue(
      new Response(JSON.stringify({ message: status === 200 ? 'ok' : 'Denied' }), {
        status,
        headers: { 'X-Headlamp-Auth-Changed': '1' },
      })
    );

    const request = clusterRequest('/api/v1/pods', { cluster: 'desktop-cluster' });
    if (status === 200) {
      await request;
    } else {
      await expect(request).rejects.toBeDefined();
    }
    expect(credentialChange).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ cluster: 'desktop-cluster' }),
      })
    );
    window.removeEventListener('headlamp-credentials-changed', credentialChange);
  });

  it('preserves the backend token when Backstage headers are added', async () => {
    vi.mocked(isBackstage).mockReturnValue(true);
    vi.mocked(addBackstageAuthHeaders).mockImplementation(headers => {
      const mergedHeaders = new Headers(headers);
      mergedHeaders.set('X-Backstage', 'backstage-value');
      return Object.fromEntries(mergedHeaders.entries());
    });
    (fetch as Mock).mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    const headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('X-Backstage')).toBe('backstage-value');
    expect(headers.get('X-HEADLAMP_BACKEND-TOKEN')).toBe('desktop-token');
  });

  it('maps an aborted cluster request to a timeout response', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    (fetch as Mock).mockRejectedValue(abortError);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(clusterRequest('/version', { cluster: 'desktop-cluster' })).rejects.toMatchObject({
      status: 408,
      message: expect.stringContaining('Request timed-out'),
    });
  });

  it('keeps the timeout active while consuming the response body', async () => {
    vi.useFakeTimers();
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    (fetch as Mock).mockImplementation((_url, init: RequestInit) =>
      Promise.resolve({
        ok: true,
        headers: new Headers(),
        json: () =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(abortError));
          }),
      } as Response)
    );

    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = clusterRequest('/config', { timeout: 100 });
    const expectation = expect(result).rejects.toMatchObject({
      status: 408,
      message: expect.stringContaining('Request timed-out'),
    });
    await vi.advanceTimersByTimeAsync(100);

    await expectation;
  });

  it('keeps a caller cancellation while consuming the response body as an abort', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const caller = new AbortController();
    (fetch as Mock).mockImplementation((_url, init: RequestInit) =>
      Promise.resolve({
        ok: true,
        headers: new Headers(),
        json: () => {
          const body = new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(abortError));
          });
          caller.abort();
          return body;
        },
      } as Response)
    );

    await expect(clusterRequest('/config', { signal: caller.signal })).rejects.toBe(abortError);
  });
});
