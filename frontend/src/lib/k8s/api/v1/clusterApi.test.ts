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

import { QueryClient } from '@tanstack/react-query';
import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { encodeBase64 } from '../../../../helpers/base64';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { hasClusterPreOpenHooks, runClusterPreOpenHooks } from '../../../../plugin/clusterPreOpen';
import { Headlamp } from '../../../../plugin/lib';
import { ConfigState, setConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { storeStatelessClusterKubeconfig } from '../../../../stateless';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { updateStatelessClusterKubeconfig } from '../../../../stateless/updateStatelessClusterKubeconfig';
import { clusterPreOpenOptions, withPreparedCluster } from '../../../clusterPreOpen';
import {
  beginClusterConnectionKubeconfigMutation,
  beginClusterConnectionPreparation,
  beginClusterPreparationRun,
  beginPreparationOwnedKubeconfigMutation,
  completeClusterConnectionPreparation,
  getPreparedClusterConnection,
  isPreparationOwnedKubeconfig,
  rememberAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
  retainPreparedClusterConnection,
} from '../../../preparedClusterConnection';
import { deleteCluster, renameCluster, setCluster, updateClusterTags } from './clusterApi';
import { request } from './clusterRequests';

rstest.mock('../../../../helpers/addBackstageAuthHeaders', () => ({
  addBackstageAuthHeaders: testRunner.fn((headers: Record<string, string>) => headers),
}));

rstest.mock('../../../../helpers/getHeadlampAPIHeaders', () => ({
  getHeadlampAPIHeaders: testRunner.fn(() => ({
    'X-HEADLAMP_BACKEND-TOKEN': 'backend-token',
  })),
}));

rstest.mock('../../../../stateless', () => ({
  storeStatelessClusterKubeconfig: testRunner.fn(),
}));

rstest.mock('../../../../stateless/deleteClusterKubeconfig', () => ({
  deleteClusterKubeconfig: testRunner.fn(),
  removeStatelessClusterKubeconfigRow: testRunner.fn(),
}));

rstest.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(),
}));

rstest.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: testRunner.fn(() => 'browser-user'),
}));

rstest.mock('../../../../stateless/updateStatelessClusterKubeconfig', () => ({
  updateStatelessClusterKubeconfig: testRunner.fn(),
}));

rstest.mock('../../../../plugin/clusterPreOpen', () => ({
  hasClusterPreOpenHooks: testRunner.fn(() => false),
  runClusterPreOpenHooks: testRunner.fn(),
}));

rstest.mock('../../../cluster', () => ({
  getCluster: testRunner.fn(),
  getSelectedClusters: testRunner.fn(() => []),
}));

rstest.mock('./clusterRequests', () => ({
  clusterRequest: testRunner.fn(),
  post: testRunner.fn(),
  request: testRunner.fn(),
}));

describe('setCluster', () => {
  beforeEach(() => {
    testRunner.clearAllMocks();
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
        testRunner.mocked(request).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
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
      testRunner.mocked(request).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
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
      testRunner.mocked(request).mockResolvedValue({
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
    const requestMock = testRunner.mocked(request);

    requestMock.mockResolvedValue({ clusters: [] });

    await setCluster({ kubeconfig });

    expect(storeStatelessClusterKubeconfig).toHaveBeenCalledWith(
      kubeconfig,
      undefined,
      false,
      undefined,
      false
    );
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

  it.each([false, true])(
    'binds public SDK writes to an active hook (explicit ID: %s)',
    async explicit => {
      const kubeconfig = encodeBase64('contexts:\n- name: target\n  context: {}');
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
      testRunner
        .mocked(request)
        .mockResolvedValue({ clusters: [{ name: 'target', auth_type: '' }] });
      testRunner
        .mocked(storeStatelessClusterKubeconfig)
        .mockImplementation(async (document, cluster, owned, runId) => {
          if (owned) beginPreparationOwnedKubeconfigMutation(document, cluster, runId).commit();
          return undefined;
        });
      const run = beginClusterPreparationRun('target', new AbortController().signal);
      try {
        await Headlamp.setCluster(
          explicit ? { kubeconfig, preparationRunId: run.id } : { kubeconfig }
        );
        if (explicit) {
          expect(storeStatelessClusterKubeconfig).toHaveBeenCalledWith(
            kubeconfig,
            undefined,
            true,
            run.id
          );
          expect(isPreparationOwnedKubeconfig('target', kubeconfig, run.id)).toBe(true);
        } else {
          expect(storeStatelessClusterKubeconfig).toHaveBeenCalledWith(
            kubeconfig,
            undefined,
            false,
            undefined,
            false
          );
          expect(isPreparationOwnedKubeconfig('target', kubeconfig, run.id)).toBe(false);
        }
      } finally {
        run.release();
      }
    }
  );

  it.each([false, true])('publishes public SDK writes from a hook for stored=%s', async stored => {
    const old = encodeBase64('contexts:\n- name: target\n  context: {}');
    const updated = encodeBase64('contexts:\n- name: target\n  context:\n    cluster: tunnel');
    rememberAcceptedStoredKubeconfigs(1, [old]);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    testRunner.mocked(request).mockResolvedValue({ clusters: [{ name: 'target', auth_type: '' }] });
    testRunner
      .mocked(storeStatelessClusterKubeconfig)
      .mockImplementation(async (document, cluster, owned, runId) => {
        if (owned) beginPreparationOwnedKubeconfigMutation(document, cluster, runId).commit();
        return undefined;
      });
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(updated);
    testRunner.mocked(runClusterPreOpenHooks).mockImplementation(async context => {
      await Headlamp.setCluster({
        kubeconfig: updated,
        preparationRunId: context.preparationRunId,
      });
    });
    const options = clusterPreOpenOptions(
      'target',
      { name: 'target', auth_type: '' },
      true,
      0,
      testRunner.fn(),
      stored,
      1
    );
    await withPreparedCluster(
      new QueryClient(),
      options,
      new AbortController().signal,
      async () => {
        expect(await resolveClusterRequestKubeconfig('target')).toBe(updated);
      }
    );
  });

  it('rejects an expired explicit SDK run before storage or parsing', async () => {
    const kubeconfig = encodeBase64('contexts:\n- name: target\n  context: {}');
    const old = beginClusterPreparationRun('target', new AbortController().signal);
    const current = beginClusterPreparationRun('target', new AbortController().signal);
    try {
      await expect(
        Headlamp.setCluster({ kubeconfig, preparationRunId: old.id })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(storeStatelessClusterKubeconfig).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      current.release();
      old.release();
    }
  });

  it.each([false, true])(
    'propagates rejected SDK parsing without publishing an import (explicit: %s)',
    async explicit => {
      const kubeconfig = encodeBase64('contexts:\n- name: target\n  context: {}');
      const old = encodeBase64('contexts:\n- name: target\n  context:\n    cluster: old');
      rememberAcceptedStoredKubeconfigs(1, [old]);
      completeClusterConnectionPreparation('target', { stored: true, kubeconfig: old });
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
      testRunner.mocked(request).mockRejectedValue(new Error('parse rejected'));
      testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(old);
      testRunner.mocked(runClusterPreOpenHooks).mockImplementation(async context => {
        await Headlamp.setCluster({
          kubeconfig,
          ...(explicit ? { preparationRunId: context.preparationRunId } : {}),
        });
      });
      const release = retainPreparedClusterConnection('target');
      try {
        const options = clusterPreOpenOptions(
          'target',
          { name: 'target', auth_type: '' },
          true,
          0,
          testRunner.fn(),
          true,
          1
        );
        await expect(
          withPreparedCluster(
            new QueryClient(),
            options,
            new AbortController().signal,
            async () => {}
          )
        ).rejects.toThrow('parse rejected');
        expect(storeStatelessClusterKubeconfig).not.toHaveBeenCalled();
        expect(await resolveClusterRequestKubeconfig('target')).toBe(old);
      } finally {
        release();
      }
    }
  );

  it('finalizes a same-name stored replacement when no pre-open hooks are registered', async () => {
    const kubeconfig = encodeBase64(`contexts:
  - name: same-name
    context: {}
`);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    testRunner.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored).commit();
      return undefined;
    });
    testRunner
      .mocked(request)
      .mockResolvedValue({ clusters: [{ name: 'same-name', auth_type: '' }] });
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
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    testRunner.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored).commit();
      return undefined;
    });
    testRunner
      .mocked(request)
      .mockResolvedValue({ clusters: [{ name: 'imported', auth_type: '' }] });
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(kubeconfig);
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
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    testRunner.mocked(storeStatelessClusterKubeconfig).mockImplementation(async stored => {
      beginClusterConnectionKubeconfigMutation(stored);
      return undefined;
    });
    testRunner.mocked(request).mockResolvedValue({ clusters: [{ name: 'active', auth_type: '' }] });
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
    testRunner.clearAllMocks();
    testRunner.mocked(request).mockResolvedValue({ clusters: [] });
  });

  describe('deleteCluster', () => {
    beforeEach(() => {
      testRunner.clearAllMocks();
      testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(null);
      testRunner.mocked(request).mockResolvedValue({ clusters: [] });
    });

    it.each(['prod?replica=2', 'alpha#2', 'team/cluster + dev'])(
      'encodes the route name %s without targeting a different cluster',
      async name => {
        await deleteCluster(name);

        expect(request).toHaveBeenCalledWith(
          `/cluster/${encodeURIComponent(name)}`,
          expect.objectContaining({ method: 'DELETE' }),
          false,
          false
        );
      }
    );

    it('sends encoded identity independently of administrator file deletion', async () => {
      const name = 'prod?replica=2';
      const clusterID = '/kube config+prod?replica=2';
      const origin = '/kube config#1';
      const original = 'prod?replica=2';

      await deleteCluster(name, false, clusterID, origin, original);

      const [url] = testRunner.mocked(request).mock.calls[0];
      const parsed = new URL(url, 'http://localhost');
      expect(parsed.pathname).toBe(`/cluster/${encodeURIComponent(name)}`);
      expect(parsed.hash).toBe('');
      expect(Object.fromEntries(parsed.searchParams)).toEqual({
        clusterID,
        configPath: origin,
        originalName: original,
      });
      expect(url).toContain(`clusterID=${encodeURIComponent(clusterID)}`);
      expect(url).toContain(`configPath=${encodeURIComponent(origin)}`);
      expect(url).toContain(`originalName=${encodeURIComponent(original)}`);
    });

    it('includes administrator deletion even without identity fields', async () => {
      await deleteCluster('selected', true);

      expect(testRunner.mocked(request).mock.calls[0][0]).toBe(
        '/cluster/selected?removeKubeConfig=true'
      );
    });
  });

  it('renames browser-owned stateless clusters without a global mutation request', async () => {
    testRunner
      .mocked(findKubeconfigByClusterName)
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
      testRunner.mocked(request).mock.calls.some(([url]) => url === '/cluster/shared-connection')
    ).toBe(false);
    expect(getUserIdFromLocalStorage).not.toHaveBeenCalled();
  });

  it('keeps file-backed renames independent of the browser identity', async () => {
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(null);

    await renameCluster('file-context', 'my-workload', 'kubeconfig');

    const [, options] = testRunner.mocked(request).mock.calls[0];
    expect(new Headers(options?.headers).has('X-HEADLAMP-USER-ID')).toBe(false);
    expect(JSON.parse(options!.body as string)).toMatchObject({ stateless: false });
    expect(getUserIdFromLocalStorage).not.toHaveBeenCalled();
  });
});
