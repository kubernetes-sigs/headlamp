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
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  beginClusterConnectionKubeconfigMutation,
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  failClusterConnectionPreparation,
  getClusterConnectionCapability,
  releaseClusterConnectionPreparation,
  rememberClusterConnectionCapability,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
  retainPreparedClusterConnection,
} from '../../../preparedClusterConnection';
import { resetAccessibleNamespaces } from '../../../queryClient';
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
      new Response(JSON.stringify({ kind: 'PodList' }), {
        status: 200,
        headers: { 'X-Headlamp-Connection-Capability': 'connection-accepted' },
      })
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
    expect(getClusterConnectionCapability('desktop-cluster', 'encoded-kubeconfig')).toBe(
      'connection-accepted'
    );
  });

  it.each(['%41', '50%off'])('encodes the cluster path segment %s', async cluster => {
    (fetch as Mock).mockResolvedValue(new Response(JSON.stringify({ kind: 'PodList' })));

    await clusterRequest('/api/v1/pods', { cluster });

    expect(String((fetch as Mock).mock.lastCall![0])).toContain(
      `/clusters/${encodeURIComponent(cluster)}/api/v1/pods`
    );
  });

  it('discards a capability response from an obsolete identity', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('encoded-kubeconfig');
    let resolveResponse!: (response: Response) => void;
    (fetch as Mock).mockReturnValueOnce(
      new Promise(resolve => (resolveResponse = resolve)) as Promise<Response>
    );

    const pending = clusterRequest('/api/v1/pods', { cluster: 'desktop-cluster' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    resetAccessibleNamespaces('desktop-cluster');
    resolveResponse(
      new Response(JSON.stringify({ kind: 'PodList' }), {
        headers: { 'X-Headlamp-Connection-Capability': 'obsolete-capability' },
      })
    );
    await pending;

    expect(getClusterConnectionCapability('desktop-cluster', 'encoded-kubeconfig')).toBeUndefined();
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

  it.each(['mutation', 'retained'] as const)(
    'rechecks the %s connection guard after a deferred lookup',
    async guard => {
      completeClusterConnectionPreparation('desktop-cluster', {
        stored: true,
        kubeconfig: 'prepared-kubeconfig',
      });
      let resolveLookup!: (value: string) => void;
      vi.mocked(findKubeconfigByClusterName).mockReturnValueOnce(
        new Promise(resolve => (resolveLookup = resolve)) as Promise<string>
      );
      const resolving = resolveClusterRequestKubeconfig('desktop-cluster');
      await vi.waitFor(() => expect(findKubeconfigByClusterName).toHaveBeenCalledOnce());

      if (guard === 'mutation') {
        beginClusterConnectionKubeconfigMutation(
          encodeBase64('contexts:\n- name: desktop-cluster\n  context: {}\n'),
          'desktop-cluster'
        );
      } else {
        retainPreparedClusterConnection('desktop-cluster');
      }
      resolveLookup('replacement-kubeconfig');

      await expect(resolving).resolves.toBe('prepared-kubeconfig');
    }
  );

  it('keeps capabilities for concurrent kubeconfig responses', () => {
    rememberClusterConnectionCapability('desktop-cluster', 'replacement-b', 'capability-b');
    rememberClusterConnectionCapability('desktop-cluster', 'previous-a', 'capability-a');

    expect(getClusterConnectionCapability('desktop-cluster', 'replacement-b')).toBe('capability-b');
    expect(getClusterConnectionCapability('desktop-cluster', 'previous-a')).toBe('capability-a');
  });

  it('evicts capabilities for obsolete kubeconfig credentials', () => {
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'accepted',
    });
    rememberClusterConnectionCapability('desktop-cluster', 'accepted', 'capability-accepted');
    rememberClusterConnectionCapability('desktop-cluster', 'replacement-b', 'capability-b');
    rememberClusterConnectionCapability('desktop-cluster', 'replacement-c', 'capability-c');

    expect(getClusterConnectionCapability('desktop-cluster', 'accepted')).toBe(
      'capability-accepted'
    );
    expect(getClusterConnectionCapability('desktop-cluster', 'replacement-b')).toBe('capability-b');
    expect(getClusterConnectionCapability('desktop-cluster', 'replacement-c')).toBe('capability-c');

    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'replacement-c',
    });
    expect(getClusterConnectionCapability('desktop-cluster', 'accepted')).toBeUndefined();
    expect(getClusterConnectionCapability('desktop-cluster', 'replacement-b')).toBeUndefined();
    expect(getClusterConnectionCapability('desktop-cluster', 'replacement-c')).toBe('capability-c');
  });

  it('bounds capabilities while no replacement has completed preparation', () => {
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'accepted',
    });
    rememberClusterConnectionCapability('desktop-cluster', 'accepted', 'capability-accepted');
    for (let index = 0; index < 5; index++) {
      rememberClusterConnectionCapability(
        'desktop-cluster',
        `unprepared-${index}`,
        `capability-${index}`
      );
    }

    expect(getClusterConnectionCapability('desktop-cluster', 'accepted')).toBe(
      'capability-accepted'
    );
    expect(getClusterConnectionCapability('desktop-cluster', 'unprepared-0')).toBeUndefined();
    expect(getClusterConnectionCapability('desktop-cluster', 'unprepared-1')).toBeUndefined();
    expect(getClusterConnectionCapability('desktop-cluster', 'unprepared-4')).toBe('capability-4');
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

    await expect(clusterRequest('/version', { cluster: 'desktop-cluster' })).rejects.toThrow(
      'Cluster desktop-cluster is still being prepared.'
    );
    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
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

  it('keeps a retained view on its accepted connection after a different tab replaces storage', async () => {
    completeClusterConnectionPreparation('desktop-cluster', {
      stored: true,
      kubeconfig: 'prepared-kubeconfig',
    });
    const release = retainPreparedClusterConnection('desktop-cluster');
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    (fetch as Mock).mockImplementation(async () => new Response('{}', { status: 200 }));

    await clusterRequest('/version', { cluster: 'desktop-cluster' });

    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    let headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('prepared-kubeconfig');

    release();
    await clusterRequest('/version', { cluster: 'desktop-cluster' });
    headers = new Headers((fetch as Mock).mock.lastCall![1].headers);
    expect(headers.get('KUBECONFIG')).toBe('replacement-kubeconfig');
  });

  it('pins the effective custom kubeconfig name before storage publishes replacements', async () => {
    completeClusterConnectionPreparation('pretty-cluster', {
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

    await clusterRequest('/version', { cluster: 'pretty-cluster' });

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

  it('omits stateless kubeconfig headers for discovery-pinned clusters', async () => {
    const previous = store.getState().config;
    store.dispatch(
      setConfig({
        clusters: {
          management: { name: 'management', auth_type: '' },
          spoke: {
            name: 'spoke',
            auth_type: '',
            meta_data: {
              discoveryOrigin: {
                cluster: 'management',
                resource: {
                  apiVersion: 'multicluster.x-k8s.io/v1alpha1',
                  plural: 'clusterprofiles',
                  namespace: 'fleet',
                  name: 'spoke',
                  uid: 'uid-1',
                },
                entryKey: 'provider',
              },
            },
          },
        },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    (findKubeconfigByClusterName as Mock).mockResolvedValue('browser-kubeconfig');
    (getUserIdFromLocalStorage as Mock).mockReturnValue('browser-user');
    (fetch as Mock).mockResolvedValue({
      ok: true,
      headers: new Headers(),
      json: () => Promise.resolve({ ok: true }),
    } as Response);

    try {
      await clusterRequest('/api/v1/pods', { cluster: 'management' });
      const [, init] = (fetch as Mock).mock.calls[0];
      const headers = new Headers(init.headers);
      expect(headers.get('KUBECONFIG')).toBeNull();
      expect(headers.get('X-HEADLAMP-USER-ID')).toBeNull();
      expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    } finally {
      store.dispatch(
        setConfig({
          clusters: previous.clusters,
          isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
    }
  });

  it('does not log the kubeconfig header when the error body fails to parse', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('secret-encoded-kubeconfig');
    (fetch as Mock).mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      headers: new Headers(),
      json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      clusterRequest('/api/v1/pods', { cluster: 'desktop-cluster' })
    ).rejects.toMatchObject({ status: 502 });

    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('secret-encoded-kubeconfig');
      expect(JSON.stringify(call)).not.toContain('"KUBECONFIG"');
    }
    expect(errorSpy.mock.calls.at(-1)?.[2]).toMatchObject({
      method: 'GET',
      status: 502,
    });
  });

  it('does not log the response body through the JSON parse error', async () => {
    // A parse failure reports a fragment of the offending body in its message
    // ("secret-token-abc"... is not valid JSON), so the error itself must not
    // be logged either -- only its type.
    (fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      json: () => Promise.reject(new SyntaxError('"secret-token-abc" is not valid JSON')),
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(clusterRequest('/api/v1/pods')).rejects.toMatchObject({ status: 500 });

    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        if (arg instanceof Error) {
          expect(arg.message).not.toContain('secret-token-abc');
          expect(arg.stack).not.toContain('secret-token-abc');
        } else if (typeof arg === 'object' && arg !== null) {
          expect(JSON.stringify(arg)).not.toContain('secret-token-abc');
          for (const val of Object.values(arg)) {
            if (val instanceof Error) {
              expect(val.message).not.toContain('secret-token-abc');
              expect(val.stack).not.toContain('secret-token-abc');
            }
          }
        } else {
          expect(String(arg)).not.toContain('secret-token-abc');
        }
      }
    }
    expect(errorSpy.mock.calls.at(-1)?.[2]).toEqual({
      errorType: 'SyntaxError',
      method: 'GET',
      status: 500,
      statusText: 'Internal Server Error',
    });
  });

  it('logs the explicit request method when provided and json parsing fails', async () => {
    (fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      json: () => Promise.reject(new SyntaxError('"secret-token-abc" is not valid JSON')),
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(clusterRequest('/api/v1/pods', { method: 'POST' })).rejects.toMatchObject({
      status: 500,
    });

    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        if (arg instanceof Error) {
          expect(arg.message).not.toContain('secret-token-abc');
          expect(arg.stack).not.toContain('secret-token-abc');
        } else if (typeof arg === 'object' && arg !== null) {
          expect(JSON.stringify(arg)).not.toContain('secret-token-abc');
          for (const val of Object.values(arg)) {
            if (val instanceof Error) {
              expect(val.message).not.toContain('secret-token-abc');
              expect(val.stack).not.toContain('secret-token-abc');
            }
          }
        } else {
          expect(String(arg)).not.toContain('secret-token-abc');
        }
      }
    }
    expect(errorSpy.mock.calls.at(-1)?.[2]).toEqual({
      errorType: 'SyntaxError',
      method: 'POST',
      status: 500,
      statusText: 'Internal Server Error',
    });
  });
});
