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

import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  failClusterConnectionPreparation,
  getClusterConnectionCapability,
  resetPreparedClusterConnections,
} from '../../../preparedClusterConnection';
import { resetAccessibleNamespaces } from '../../../queryClient';
import { getClusterAuthType } from '../../clusterAuthType';
import { backendFetch, BASE_HTTP_URL, clusterFetch } from './fetch';

vi.mock('../../../auth', () => ({
  getToken: vi.fn(),
  setToken: vi.fn(),
}));

vi.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn(),
}));

vi.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: vi.fn(),
}));

vi.mock('../../clusterAuthType', () => ({
  getClusterAuthType: vi.fn(),
}));

vi.mock('../v1/tokenApi', () => ({
  refreshToken: vi.fn(),
}));

describe('clusterFetch', () => {
  const clusterName = 'test-cluster';
  const testUrl = '/test/url';
  const mockResponse = { message: 'mock response' };
  const kubeconfig = 'mock-kubeconfig';
  const userID = 'mock-user-id';

  beforeEach(() => {
    resetPreparedClusterConnections();
    vi.resetAllMocks();
    setBackendToken('desktop-token');
    (findKubeconfigByClusterName as Mock).mockResolvedValue(kubeconfig);
    (getUserIdFromLocalStorage as Mock).mockReturnValue(userID);
    (getClusterAuthType as Mock).mockReturnValue('serviceAccount');
  });

  afterEach(() => {
    setBackendToken(null);
    nock.cleanAll();
  });

  it('Successfully makes a request', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(200, mockResponse, { 'X-Headlamp-Connection-Capability': 'connection-accepted' });

    const response = await clusterFetch(testUrl, { cluster: clusterName });
    const responseBody = await response.json();

    expect(responseBody).toEqual(mockResponse);
    expect(getClusterConnectionCapability(clusterName, kubeconfig)).toBe('connection-accepted');
  });

  it.each(['%41', '50%off'])('encodes the cluster path segment %s', async cluster => {
    const scope = nock(BASE_HTTP_URL)
      .get(`/clusters/${encodeURIComponent(cluster)}${testUrl}`)
      .reply(200, mockResponse);

    await clusterFetch(testUrl, { cluster });

    expect(scope.isDone()).toBe(true);
  });

  it('discards a capability response from an obsolete identity', async () => {
    let resolveResponse!: (response: Response) => void;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(
        new Promise(resolve => (resolveResponse = resolve)) as Promise<Response>
      );
    const pending = clusterFetch(testUrl, { cluster: clusterName });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    resetAccessibleNamespaces(clusterName);
    resolveResponse(
      new Response(JSON.stringify(mockResponse), {
        headers: { 'X-Headlamp-Connection-Capability': 'obsolete-capability' },
      })
    );
    await pending;

    expect(getClusterConnectionCapability(clusterName, kubeconfig)).toBeUndefined();
    fetchMock.mockRestore();
  });

  it('establishes a dynamic owner session once and retries a stateless request', async () => {
    const scope = nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(401, 'authentication required', { 'X-Headlamp-Dynamic-Owner': 'required' })
      .get('/config')
      .reply(200, {
        clusters: [
          { name: 'stateless', meta_data: { isStateless: true } },
          { name: 'main', meta_data: {} },
        ],
      })
      .post('/clusters/main/dynamic-owner-session')
      .reply(204)
      .get(`/clusters/${clusterName}${testUrl}`)
      .matchHeader('KUBECONFIG', kubeconfig)
      .reply(200, mockResponse);

    const response = await clusterFetch(testUrl, { cluster: clusterName });

    expect(await response.json()).toEqual(mockResponse);
    expect(scope.isDone()).toBe(true);
  });

  it('does not retry when no owner session can be established', async () => {
    const scope = nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(401, 'authentication required', { 'X-Headlamp-Dynamic-Owner': 'required' })
      .get('/config')
      .reply(200, { clusters: [{ name: 'main', meta_data: {} }] })
      .post('/clusters/main/dynamic-owner-session')
      .reply(401);

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toMatchObject({
      status: 401,
    });
    expect(scope.isDone()).toBe(true);
  });

  it('establishes an owner session for proxy-authenticated bootstrap requests', async () => {
    (findKubeconfigByClusterName as Mock).mockResolvedValue(null);
    const scope = nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(401, 'authentication required', { 'X-Headlamp-Dynamic-Owner': 'required' })
      .get('/config')
      .reply(200, { clusters: [{ name: 'main', meta_data: {} }] })
      .post('/clusters/main/dynamic-owner-session')
      .reply(204)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(200, mockResponse);

    const response = await clusterFetch(testUrl, { cluster: clusterName });

    expect(await response.json()).toEqual(mockResponse);
    expect(scope.isDone()).toBe(true);
  });

  it('signals a successful OIDC refresh before returning the response', async () => {
    const credentialChange = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialChange);
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(200, mockResponse, { 'X-Headlamp-Auth-Changed': '1' });

    await clusterFetch(testUrl, { cluster: clusterName });

    expect(credentialChange).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ cluster: clusterName }),
      })
    );
    window.removeEventListener('headlamp-credentials-changed', credentialChange);
  });

  it('signals a successful OIDC refresh even when the upstream request fails', async () => {
    const credentialChange = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialChange);
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(401, { message: 'expired upstream token' }, { 'X-Headlamp-Auth-Changed': '1' });

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow(
      'expired upstream token'
    );
    expect(credentialChange).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ cluster: clusterName }),
      })
    );
    window.removeEventListener('headlamp-credentials-changed', credentialChange);
  });

  it('scopes an inferred credential refresh to the request cluster', async () => {
    const credentialChange = vi.fn();
    const path = `/clusters/${encodeURIComponent(clusterName)}${testUrl}`;
    window.addEventListener('headlamp-credentials-changed', credentialChange);
    nock(BASE_HTTP_URL).get(path).reply(200, mockResponse, {
      'X-Headlamp-Auth-Changed': '1',
    });

    await backendFetch(path);

    expect(credentialChange).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ cluster: clusterName }),
      })
    );
    window.removeEventListener('headlamp-credentials-changed', credentialChange);
  });

  it('does not add backend credentials to non-cluster requests', async () => {
    let backendTokenHeader: string | string[] | undefined;
    nock(BASE_HTTP_URL)
      .get(testUrl)
      .reply(function () {
        backendTokenHeader = this.req.headers['x-headlamp_backend-token'];
        return [200, mockResponse];
      });

    await clusterFetch(testUrl, { cluster: '' });

    expect(backendTokenHeader).toBeUndefined();
  });

  it('Sets KUBECONFIG and X-HEADLAMP-USER-ID headers if kubeconfig exists', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .matchHeader('KUBECONFIG', kubeconfig)
      .matchHeader('X-HEADLAMP-USER-ID', userID)
      .matchHeader('X-HEADLAMP_BACKEND-TOKEN', 'desktop-token')
      .reply(200, mockResponse);

    await clusterFetch(testUrl, { cluster: clusterName });
  });

  it('preserves caller headers while adding the backend token', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .matchHeader('X-CUSTOM-HEADER', 'caller-value')
      .matchHeader('X-HEADLAMP_BACKEND-TOKEN', 'desktop-token')
      .reply(200, mockResponse);

    await clusterFetch(testUrl, {
      cluster: clusterName,
      headers: { 'X-CUSTOM-HEADER': 'caller-value' },
    });
  });

  it.each(['pending', 'failed'])(
    'pins v2 stored requests to the last prepared kubeconfig while replacement is %s',
    async state => {
      completeClusterConnectionPreparation(clusterName, {
        stored: true,
        kubeconfig: 'prepared-kubeconfig',
      });
      beginClusterConnectionPreparation(clusterName);
      if (state === 'failed') failClusterConnectionPreparation(clusterName);
      vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
      nock(BASE_HTTP_URL)
        .get(`/clusters/${clusterName}${testUrl}`)
        .matchHeader('KUBECONFIG', 'prepared-kubeconfig')
        .reply(200, mockResponse);

      await clusterFetch(testUrl, { cluster: clusterName });

      expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    }
  );

  it('does not resolve mutable stored config when backend replacement is pending', async () => {
    beginClusterConnectionPreparation(clusterName);
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
    const requestScope = nock(BASE_HTTP_URL).get(`/clusters/${clusterName}${testUrl}`).reply(200);
    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow(
      `Cluster ${clusterName} is still being prepared.`
    );

    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    expect(requestScope.isDone()).toBe(false);
  });

  it('Throws an error if response is not ok', async () => {
    nock(BASE_HTTP_URL).get(`/clusters/${clusterName}${testUrl}`).reply(500);

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow('Unreachable');
  });

  it.each([
    { name: 'proxy-generated 502', expected: true },
    { name: 'plain 502', marker: '' },
    { name: 'body-only code', marker: '', body: { code: 'upstream_unreachable' } },
    { name: 'unknown marker', marker: 'other' },
    { name: 'multiple markers', marker: 'upstream_unreachable, other' },
    { name: 'non-502 response', status: 503 },
    { name: 'non-cluster request', cluster: '' },
    { name: 'redirected response', redirected: true },
  ])('only exposes the proxy error code for a trusted 502: $name', async testCase => {
    const {
      status = 502,
      cluster = clusterName,
      marker = 'upstream_unreachable',
      body,
      redirected,
      expected,
    } = testCase;
    const path = cluster ? `/clusters/${cluster}${testUrl}` : testUrl;
    const destination = redirected ? `${path}/redirected` : path;
    if (redirected) {
      nock(BASE_HTTP_URL).get(path).reply(302, undefined, { Location: destination });
    }
    nock(BASE_HTTP_URL)
      .get(destination)
      .reply(status, body, marker ? { 'X-Headlamp-Proxy-Error': marker } : {});

    const error = await clusterFetch(testUrl, { cluster }).catch(err => err);
    expect(error).toMatchObject({ status, message: 'Unreachable', cluster });
    if (expected) {
      expect(error).toHaveProperty('code', 'upstream_unreachable');
    } else {
      expect(error).not.toHaveProperty('code');
    }
  });

  it('extracts plain text error message from non-JSON response', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(400, 'Invalid cluster name\n');

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow(
      'Invalid cluster name'
    );
  });

  it('extracts error field from JSON error response when message is absent', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(400, { error: 'invalid_grant' });

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow('invalid_grant');
  });

  it('extracts error_description from OAuth-style error response', async () => {
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(400, { error: 'invalid_request', error_description: 'Code parameter is missing' });

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow(
      'Code parameter is missing'
    );
  });

  it('omits stateless kubeconfig headers for discovery-pinned clusters', async () => {
    const previous = store.getState().config;
    store.dispatch(
      setConfig({
        clusters: {
          [clusterName]: { name: clusterName, auth_type: '' },
          spoke: {
            name: 'spoke',
            auth_type: '',
            meta_data: {
              discoveryOrigin: {
                cluster: clusterName,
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
    (findKubeconfigByClusterName as Mock).mockResolvedValue(kubeconfig);
    (getUserIdFromLocalStorage as Mock).mockReturnValue(userID);

    let capturedHeaders: Record<string, unknown> = {};
    nock(BASE_HTTP_URL)
      .get(`/clusters/${clusterName}${testUrl}`)
      .reply(function () {
        capturedHeaders = this.req.headers;
        return [200, mockResponse];
      });

    try {
      await clusterFetch(testUrl, { cluster: clusterName });
      expect(capturedHeaders.kubeconfig).toBeUndefined();
      expect(capturedHeaders['x-headlamp-user-id']).toBeUndefined();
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

  it.each([
    { name: 'direct 401 with marker', expected: true },
    { name: 'non-401 response', status: 502, expected: false },
    { name: 'unknown marker', marker: 'false', expected: false },
    { name: 'redirected response', redirected: true, expected: false },
  ])('only marks isExecAuthError for trusted 401 responses: $name', async testCase => {
    const { status = 401, marker = 'true', redirected = false, expected } = testCase;
    const path = `/clusters/${clusterName}${testUrl}`;
    const destination = redirected ? `${path}/redirected` : path;
    if (redirected) {
      nock(BASE_HTTP_URL).get(path).reply(302, undefined, { Location: destination });
    }
    nock(BASE_HTTP_URL)
      .get(destination)
      .reply(
        status,
        { message: 'exec plugin failed' },
        marker ? { 'X-Headlamp-Exec-Auth-Error': marker } : {}
      );

    const error = await clusterFetch(testUrl, { cluster: clusterName }).catch(err => err);
    expect(error).toMatchObject({ status });
    if (expected) {
      expect(error.isExecAuthError).toBe(true);
    } else {
      expect(error.isExecAuthError).toBeFalsy();
    }
  });
});
