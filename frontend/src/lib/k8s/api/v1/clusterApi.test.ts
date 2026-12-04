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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { encodeBase64 } from '../../../../helpers/base64';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { hasClusterPreOpenHooks } from '../../../../plugin/clusterPreOpen';
import { ConfigState, setConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { storeStatelessClusterKubeconfig } from '../../../../stateless';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { updateStatelessClusterKubeconfig } from '../../../../stateless/updateStatelessClusterKubeconfig';
import {
  beginClusterConnectionKubeconfigMutation,
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  getPreparedClusterConnection,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
  retainPreparedClusterConnection,
} from '../../../preparedClusterConnection';
import { renameCluster, setCluster, updateClusterTags } from './clusterApi';
import { request } from './clusterRequests';

vi.mock('../../../../helpers/addBackstageAuthHeaders', () => ({
  addBackstageAuthHeaders: vi.fn((headers: Record<string, string>) => headers),
}));

vi.mock('../../../../helpers/getHeadlampAPIHeaders', () => ({
  getHeadlampAPIHeaders: vi.fn(() => ({
    'X-HEADLAMP_BACKEND-TOKEN': 'backend-token',
  })),
}));

vi.mock('../../../../stateless', () => ({
  storeStatelessClusterKubeconfig: vi.fn(),
}));

vi.mock('../../../../stateless/deleteClusterKubeconfig', () => ({
  deleteClusterKubeconfig: vi.fn(),
}));

vi.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn(),
}));

vi.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: vi.fn(() => 'browser-user'),
}));

vi.mock('../../../../stateless/updateStatelessClusterKubeconfig', () => ({
  updateStatelessClusterKubeconfig: vi.fn(),
}));

vi.mock('../../../../plugin/clusterPreOpen', () => ({
  hasClusterPreOpenHooks: vi.fn(() => false),
}));

vi.mock('../../../cluster', () => ({
  getCluster: vi.fn(),
  getSelectedClusters: vi.fn(() => []),
}));

vi.mock('./clusterRequests', () => ({
  clusterRequest: vi.fn(),
  post: vi.fn(),
  request: vi.fn(),
}));

describe('setCluster', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreparedClusterConnections();
    store.dispatch(setConfig({ clusters: null }));
  });

  describe('updateClusterTags', () => {
    it.each(['delete target', 'rename sibling', 'replace same-ID server', 'replace same-ID auth'])(
      'rejects a delayed full snapshot after %s',
      async mutation => {
        const target = {
          name: 'target',
          auth_type: '',
          server: 'https://first.example',
          meta_data: { source: 'kubeconfig', clusterID: 'file+target' },
        };
        const sibling = { name: 'sibling', auth_type: '' };
        store.dispatch(setConfig({ clusters: { target, sibling } }));
        let finish!: (value: unknown) => void;
        vi.mocked(request).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
        const saving = updateClusterTags('target', { env: 'prod' }, 'file+target');
        const failure = expect(saving).rejects.toThrow(
          'Cluster configuration changed while saving cluster tags'
        );
        const next: NonNullable<ConfigState['clusters']> =
          mutation === 'delete target'
            ? { sibling }
            : mutation === 'rename sibling'
            ? { target, renamed: { ...sibling, name: 'renamed' } }
            : {
                target: {
                  ...target,
                  server:
                    mutation === 'replace same-ID server'
                      ? 'https://replacement.example'
                      : target.server,
                  auth_type: mutation === 'replace same-ID auth' ? 'oidc' : target.auth_type,
                },
                sibling,
              };
        store.dispatch(setConfig({ clusters: next }));
        finish({ clusters: [target, sibling] });
        await failure;
        expect(store.getState().config.clusters).toEqual(next);
      }
    );

    it('preserves latest true and false token choices for every returned display name', async () => {
      store.dispatch(
        setConfig({
          clusters: {
            renamed: { name: 'renamed', auth_type: '', useToken: false },
            sibling: { name: 'sibling', auth_type: '', useToken: true },
          },
        })
      );
      let finish!: (value: unknown) => void;
      vi.mocked(request).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      const saving = updateClusterTags('renamed', { env: 'prod' });
      store.dispatch(
        setConfig({
          clusters: {
            renamed: { name: 'renamed', auth_type: '', useToken: true },
            sibling: { name: 'sibling', auth_type: '', useToken: false },
          },
        })
      );
      const response = {
        clusters: [
          {
            name: 'original',
            auth_type: '',
            meta_data: {
              extensions: { headlamp_info: { customName: 'renamed', tags: { env: 'prod' } } },
            },
          },
          { name: 'sibling', auth_type: '' },
          { name: 'new', auth_type: '' },
        ],
      };
      finish(response);
      const config = await saving;
      expect(config.clusters.renamed.useToken).toBe(true);
      expect(config.clusters.sibling.useToken).toBe(false);
      expect(config.clusters.new).not.toHaveProperty('useToken');
      expect(response.clusters.every(cluster => !('useToken' in cluster))).toBe(true);
    });

    it('normalizes the server cluster array into the name-keyed config shape', async () => {
      vi.mocked(request).mockResolvedValue({
        clusters: [
          {
            name: 'original',
            auth_type: '',
            meta_data: {
              extensions: { headlamp_info: { customName: 'renamed', tags: { env: 'prod' } } },
            },
          },
        ],
        allowKubeconfigChanges: true,
        isDynamicClusterEnabled: true,
      });
      const config = await updateClusterTags(
        'renamed',
        { env: 'prod' },
        'file+original',
        'https://original.example',
        'oidc'
      );
      expect(config.clusters.renamed.name).toBe('renamed');
      expect(config.clusters.renamed.meta_data?.extensions?.headlamp_info?.tags).toEqual({
        env: 'prod',
      });
      expect(config.allowKubeconfigChanges).toBe(true);
      expect(request).toHaveBeenLastCalledWith(
        '/cluster/renamed/tags',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            tags: { env: 'prod' },
            clusterID: 'file+original',
            server: 'https://original.example',
            authType: 'oidc',
          }),
          headers: expect.objectContaining({ 'X-HEADLAMP_BACKEND-TOKEN': 'backend-token' }),
        }),
        false,
        false
      );
    });
  });

  it('includes backend auth headers for stateless parseKubeConfig request', async () => {
    const kubeconfig = 'base64-kubeconfig';
    const requestMock = vi.mocked(request);

    requestMock.mockResolvedValue({ clusters: [] });

    await setCluster({ kubeconfig });

    expect(storeStatelessClusterKubeconfig).toHaveBeenCalledWith(kubeconfig);
    expect(addBackstageAuthHeaders).toHaveBeenCalled();
    expect(getHeadlampAPIHeaders).toHaveBeenCalled();
    expect(requestMock).toHaveBeenCalledWith(
      '/parseKubeConfig',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ kubeconfigs: [kubeconfig] }),
        headers: expect.objectContaining({
          'X-HEADLAMP_BACKEND-TOKEN': 'backend-token',
        }),
      }),
      false,
      false
    );
  });

  it('finalizes a same-name stored replacement when no pre-open hooks are registered', async () => {
    const kubeconfig = encodeBase64(`contexts:
  - name: same-name
    context: {}
`);
    vi.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    vi.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored).commit();
    });
    vi.mocked(request).mockResolvedValue({ clusters: [{ name: 'same-name', auth_type: '' }] });
    completeClusterConnectionPreparation('same-name', {
      stored: true,
      kubeconfig: 'old-kubeconfig',
    });

    await setCluster({ kubeconfig });

    beginClusterConnectionPreparation('same-name');
    expect(getPreparedClusterConnection('same-name')).toEqual({
      stored: true,
      kubeconfig,
    });
  });

  it('releases an imported-only marker when hooks will not run for a combined view', async () => {
    const kubeconfig = encodeBase64(`contexts:
  - name: imported
    context: {}
`);
    vi.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    vi.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored).commit();
    });
    vi.mocked(request).mockResolvedValue({ clusters: [{ name: 'imported', auth_type: '' }] });
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue(kubeconfig);
    completeClusterConnectionPreparation('imported', {
      stored: false,
      kubeconfig: null,
    });

    await setCluster({ kubeconfig });

    await expect(resolveClusterRequestKubeconfig('imported')).resolves.toBe(kubeconfig);
    expect(findKubeconfigByClusterName).toHaveBeenCalledWith('imported');
  });

  it('retains the previous connection while a prepared view is mounted', async () => {
    const kubeconfig = encodeBase64(`contexts:
  - name: active
    context: {}
`);
    vi.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    vi.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored);
    });
    vi.mocked(request).mockResolvedValue({ clusters: [{ name: 'active', auth_type: '' }] });
    completeClusterConnectionPreparation('active', {
      stored: true,
      kubeconfig: 'old-kubeconfig',
    });
    const release = retainPreparedClusterConnection('active');

    await setCluster({ kubeconfig });

    await expect(resolveClusterRequestKubeconfig('active')).resolves.toBe('old-kubeconfig');
    expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    release();
  });
});

describe('renameCluster', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(request).mockResolvedValue({ clusters: [] });
  });

  it('renames browser-owned stateless clusters without a global mutation request', async () => {
    vi.mocked(findKubeconfigByClusterName)
      .mockResolvedValueOnce('base64-kubeconfig')
      .mockResolvedValueOnce('renamed-kubeconfig');

    await renameCluster('shared-connection', 'my-workload', 'dynamic_cluster');

    expect(updateStatelessClusterKubeconfig).toHaveBeenCalledWith(
      'base64-kubeconfig',
      'my-workload',
      'shared-connection'
    );
    expect(findKubeconfigByClusterName).toHaveBeenLastCalledWith('my-workload', undefined);
    expect(
      vi.mocked(request).mock.calls.some(([url]) => url === '/cluster/shared-connection')
    ).toBe(false);
    expect(getUserIdFromLocalStorage).not.toHaveBeenCalled();
  });

  it('keeps file-backed renames independent of the browser identity', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue(null);

    await renameCluster('file-context', 'my-workload', 'kubeconfig');

    const [, options] = vi.mocked(request).mock.calls[0];
    expect(new Headers(options?.headers).has('X-HEADLAMP-USER-ID')).toBe(false);
    expect(JSON.parse(options!.body as string)).toMatchObject({ stateless: false });
    expect(getUserIdFromLocalStorage).not.toHaveBeenCalled();
  });
});
