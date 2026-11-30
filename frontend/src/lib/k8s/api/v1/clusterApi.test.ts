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
import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { ConfigState, setConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import {
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from '../../../../stateless';
import { deleteClusterKubeconfig } from '../../../../stateless/deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { setToken } from '../../../auth';
import { deleteCluster, renameCluster, setCluster, updateClusterTags } from './clusterApi';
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
  getStatelessClusterKubeConfigs: vi.fn(async () => []),
  storeStatelessClusterKubeconfig: vi.fn(async (kubeconfig: string) => kubeconfig),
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

vi.mock('../../../auth', () => ({
  setToken: vi.fn(),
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

    expect(storeStatelessClusterKubeconfig).toHaveBeenCalledWith(kubeconfig, []);
    expect(addBackstageAuthHeaders).toHaveBeenCalled();
    expect(getHeadlampAPIHeaders).toHaveBeenCalled();
    expect(requestMock).toHaveBeenCalledWith(
      '/parseKubeConfig',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ kubeconfigs: [kubeconfig] }),
        headers: expect.objectContaining({
          'X-HEADLAMP_BACKEND-TOKEN': 'backend-token',
          // Without it the backend keeps this browser's previous connections.
          'X-HEADLAMP-USER-ID': 'browser-user',
        }),
      }),
      false,
      false
    );
  });
});

describe('setCluster with a kubeconfig', () => {
  it('parses the kubeconfig as it was stored', async () => {
    vi.mocked(request).mockResolvedValue({ clusters: [] });
    vi.mocked(storeStatelessClusterKubeconfig).mockResolvedValueOnce('stored-kubeconfig');

    await setCluster({ kubeconfig: 'given-kubeconfig' });

    expect(request).toHaveBeenLastCalledWith(
      '/parseKubeConfig',
      expect.objectContaining({
        body: JSON.stringify({ kubeconfigs: ['stored-kubeconfig'] }),
      }),
      false,
      false
    );
  });
});

describe('setCluster with a kubeconfig for a stored cluster', () => {
  function kubeconfigFor(
    server: string,
    user?: object,
    { name = 'prod', customName }: { name?: string; customName?: string } = {}
  ) {
    const extensions = customName && [{ name: 'headlamp_info', extension: { customName } }];
    return btoa(
      JSON.stringify({
        clusters: [{ name: 'c', cluster: { server } }],
        users: user ? [{ name: 'u', user }] : [],
        contexts: [
          {
            name,
            context: {
              cluster: 'c',
              ...(user && { user: 'u' }),
              ...(extensions && { extensions }),
            },
          },
        ],
      })
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(request).mockResolvedValue({ clusters: [] });
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue([
      kubeconfigFor('https://old.example.com'),
    ]);
  });

  it('forgets the saved login before the cluster moves to another server', async () => {
    await setCluster({ kubeconfig: kubeconfigFor('https://new.example.com') });

    expect(setToken).toHaveBeenCalledWith('prod', null);
    expect(vi.mocked(setToken).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(storeStatelessClusterKubeconfig).mock.invocationCallOrder[0]
    );
  });

  it('keeps the saved login for the same server', async () => {
    await setCluster({ kubeconfig: kubeconfigFor('https://old.example.com') });

    expect(setToken).not.toHaveBeenCalled();
  });

  it('forgets the saved login when only the API proxy changes', async () => {
    const through = (proxy: string) =>
      kubeconfigFor('https://old.example.com', {
        'auth-provider': { config: { 'api-proxy': proxy } },
      });
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue([
      through('https://one.example.com'),
    ]);

    await setCluster({ kubeconfig: through('https://one.example.com') });
    expect(setToken).not.toHaveBeenCalled();

    await setCluster({ kubeconfig: through('https://two.example.com') });
    expect(setToken).toHaveBeenCalledWith('prod', null);
  });

  it('is not stopped by a stored kubeconfig that cannot be read', async () => {
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue(['not base64!']);

    await setCluster({ kubeconfig: kubeconfigFor('https://new.example.com') });

    expect(setToken).not.toHaveBeenCalled();
    expect(storeStatelessClusterKubeconfig).toHaveBeenCalled();
  });

  it('keeps the login of the cluster that has the context name, if another is replaced', async () => {
    const renamed = (server: string) =>
      kubeconfigFor(server, undefined, { name: 'prod', customName: 'Production' });
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue([
      renamed('https://old.example.com'),
      kubeconfigFor('https://other.example.com'),
    ]);

    // This one stays listed as Production, so the login for "prod" is not its concern.
    await setCluster({ kubeconfig: kubeconfigFor('https://old.example.com') });

    expect(setToken).not.toHaveBeenCalled();
  });

  it('forgets the saved login under the name the cluster is listed as', async () => {
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue([
      kubeconfigFor('https://old.example.com', undefined, { name: 'team/prod' }),
    ]);

    await setCluster({
      kubeconfig: kubeconfigFor('https://new.example.com', undefined, { name: 'team/prod' }),
    });

    expect(setToken).toHaveBeenCalledWith('team--prod', null);
  });

  it('refuses a kubeconfig that lists two clusters under one name', async () => {
    const twice = btoa(
      JSON.stringify({
        clusters: [{ name: 'c', cluster: { server: 'https://new.example.com' } }],
        users: [],
        contexts: ['first', 'second'].map(name => ({
          name,
          context: {
            cluster: 'c',
            extensions: [{ name: 'headlamp_info', extension: { customName: 'dup' } }],
          },
        })),
      })
    );

    await expect(setCluster({ kubeconfig: twice })).rejects.toThrow(
      'lists more than one cluster as: dup'
    );

    expect(setToken).not.toHaveBeenCalled();
    expect(storeStatelessClusterKubeconfig).not.toHaveBeenCalled();
  });

  it('refuses a name that a cluster which is not replaced is listed under', async () => {
    vi.mocked(getStatelessClusterKubeConfigs).mockResolvedValue([
      kubeconfigFor('https://old.example.com', undefined, { name: 'legacy', customName: 'prod' }),
    ]);

    await expect(
      setCluster({ kubeconfig: kubeconfigFor('https://new.example.com') })
    ).rejects.toThrow('already listed as: prod');

    expect(setToken).not.toHaveBeenCalled();
    expect(storeStatelessClusterKubeconfig).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('deleteCluster', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('location', { ...window.location, reload: vi.fn() });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clears the saved login of a cluster stored in the browser', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('base64-kubeconfig');

    await deleteCluster('prod');

    expect(deleteClusterKubeconfig).toHaveBeenCalledWith('prod', undefined, expect.any(Function));
    // Or it would be sent to whichever server is added under that name next.
    expect(setToken).toHaveBeenCalledWith('prod', null);
  });

  it('clears the login of the name the deleted cluster was listed under', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('base64-kubeconfig');
    vi.mocked(deleteClusterKubeconfig).mockImplementationOnce(async (_name, _id, onDeleted) => {
      onDeleted?.('renamed');
      return 'base64-kubeconfig';
    });

    await deleteCluster('prod');

    expect(setToken).toHaveBeenCalledWith('renamed', null);
  });

  it('leaves the login of a cluster that is not stored in the browser', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue(null);
    vi.mocked(request).mockResolvedValue({ clusters: [] });

    await deleteCluster('prod');

    expect(setToken).not.toHaveBeenCalled();
  });
});

describe('renameCluster', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(request).mockResolvedValue({ clusters: [] });
  });

  it('identifies the browser whose cached IndexedDB connection must be removed', async () => {
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('base64-kubeconfig');

    await renameCluster('shared-connection', 'my-workload', 'dynamic_cluster');

    expect(request).toHaveBeenCalledWith(
      '/cluster/shared-connection',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({
          'X-HEADLAMP_BACKEND-TOKEN': 'backend-token',
          'X-HEADLAMP-USER-ID': 'browser-user',
        }),
        body: JSON.stringify({
          newClusterName: 'my-workload',
          source: 'dynamic_cluster',
          stateless: true,
        }),
      }),
      false,
      false
    );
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
