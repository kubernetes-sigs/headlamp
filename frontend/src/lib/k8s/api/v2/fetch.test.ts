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
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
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
    nock(BASE_HTTP_URL).get(`/clusters/${clusterName}${testUrl}`).reply(200, mockResponse);
    const caller = new AbortController();
    const requestInit = { cluster: clusterName, signal: caller.signal };

    const response = await clusterFetch(testUrl, requestInit);
    const responseBody = await response.json();

    expect(responseBody).toEqual(mockResponse);
    expect(requestInit.signal).toBe(caller.signal);
  });

  it('does not send a request when aborted during kubeconfig lookup', async () => {
    let resolveLookup!: (value: string) => void;
    (findKubeconfigByClusterName as Mock).mockReturnValueOnce(
      new Promise(resolve => {
        resolveLookup = resolve;
      })
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const controller = new AbortController();
    const pending = clusterFetch(testUrl, {
      cluster: clusterName,
      signal: controller.signal,
    });

    controller.abort();
    resolveLookup(kubeconfig);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('does not start discovery traffic for a disconnected cluster', async () => {
    sessionStorage.setItem(
      'session_disconnected_clusters',
      JSON.stringify(['disconnected-v2-cluster'])
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(
      clusterFetch(testUrl, { cluster: 'disconnected-v2-cluster' })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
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

  it('Throws an error if response is not ok', async () => {
    nock(BASE_HTTP_URL).get(`/clusters/${clusterName}${testUrl}`).reply(500);

    await expect(clusterFetch(testUrl, { cluster: clusterName })).rejects.toThrow('Unreachable');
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
});
