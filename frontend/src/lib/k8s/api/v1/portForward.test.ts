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


import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { clusterFetch } from '../v2/fetch';
import { listPortForward, startPortForward, stopOrDeletePortForward } from './portForward';

rstest.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(),
}));

rstest.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: testRunner.fn(),
}));

rstest.mock('../v2/fetch', () => ({
  clusterFetch: testRunner.fn(),
}));

describe('portForward discovery server-context pinning', () => {
  beforeEach(() => {
    testRunner.clearAllMocks();
    (findKubeconfigByClusterName as TestMock).mockResolvedValue('browser-kubeconfig');
    (getUserIdFromLocalStorage as TestMock).mockReturnValue('browser-user');
  });

  it('omits X-HEADLAMP-USER-ID for discovery-pinned clusters across start, stop, and list', async () => {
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

    (clusterFetch as TestMock)
      .mockResolvedValueOnce(Response.json({ id: 'pf-1' }))
      .mockResolvedValueOnce(new Response('stopped'))
      .mockResolvedValueOnce(Response.json([]));

    try {
      await startPortForward('management', 'default', 'pod-1', 80, 'svc', 'default');
      await stopOrDeletePortForward('management', 'pf-1', true);
      await listPortForward('management');

      expect(clusterFetch).toHaveBeenCalledTimes(3);
      for (const [, options] of (clusterFetch as TestMock).mock.calls) {
        expect(new Headers(options.headers).get('X-HEADLAMP-USER-ID')).toBeNull();
      }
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

  it('sends the stopOrDelete body flag for stop and delete', async () => {
    (clusterFetch as TestMock)
      .mockResolvedValueOnce(new Response('stopped'))
      .mockResolvedValueOnce(new Response('deleted'));

    await stopOrDeletePortForward('management', 'pf-1', true);
    await stopOrDeletePortForward('management', 'pf-1', false);

    expect(clusterFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse((clusterFetch as TestMock).mock.calls[0][1].body)).toEqual({
      id: 'pf-1',
      stopOrDelete: true,
    });
    expect(JSON.parse((clusterFetch as TestMock).mock.calls[1][1].body)).toEqual({
      id: 'pf-1',
      stopOrDelete: false,
    });
  });
});
