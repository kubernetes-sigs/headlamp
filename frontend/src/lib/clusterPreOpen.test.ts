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

import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { encodeBase64 } from '../helpers/base64';
import { runClusterPreOpenHooks } from '../plugin/clusterPreOpen';
import { findKubeconfigByClusterName } from '../stateless/findKubeconfigByClusterName';
import { clusterPreOpenOptions, withPreparedCluster } from './clusterPreOpen';
import {
  beginClusterConnectionKubeconfigMutation,
  beginClusterPreparationRun,
  beginPreparationOwnedKubeconfigMutation,
  completeClusterConnectionPreparation,
  getAcceptedStoredKubeconfig,
  getCompletedClusterConnection,
  isPreparationOwnedKubeconfig,
  rememberAcceptedStoredKubeconfigs,
  rememberImportedStoredKubeconfig,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
  retireClusterPreparationRun,
} from './preparedClusterConnection';

vi.mock('../plugin/clusterPreOpen', () => ({
  hasClusterPreOpenHooks: vi.fn(() => true),
  runClusterPreOpenHooks: vi.fn(),
}));
vi.mock('../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn(),
}));

const accepted = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
users:
- name: cluster-a
  user:
    token: accepted
`);
const otherAccepted = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-b
  context:
    cluster: cluster-b
    user: cluster-b
users:
- name: cluster-b
  user:
    token: accepted-b
`);

beforeEach(() => {
  vi.clearAllMocks();
  resetPreparedClusterConnections();
  rememberAcceptedStoredKubeconfigs(1, [accepted]);
  vi.mocked(runClusterPreOpenHooks).mockResolvedValue(undefined);
  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(accepted);
});

it('retains a prepared connection for the full background read', async () => {
  const client = new QueryClient();
  const options = clusterPreOpenOptions(
    'cluster-a',
    { name: 'cluster-a', auth_type: '' },
    true,
    0,
    vi.fn(),
    true,
    1
  );

  await withPreparedCluster(client, options, new AbortController().signal, async () => {
    expect(await resolveClusterRequestKubeconfig('cluster-a')).toBe(accepted);
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement');
    expect(await resolveClusterRequestKubeconfig('cluster-a')).toBe(accepted);
    return 'read complete';
  });

  await expect(resolveClusterRequestKubeconfig('cluster-a')).resolves.toBe('replacement');
});

it('preserves previously accepted documents when publishing an import revision', () => {
  rememberAcceptedStoredKubeconfigs(0, [accepted, otherAccepted]);

  const imported = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: imported
  context:
    cluster: imported
    user: imported
users:
- name: imported
  user:
    token: imported
`);
  rememberImportedStoredKubeconfig(0, 1, imported);

  expect(getAcceptedStoredKubeconfig('cluster-b', 1)).toBe(otherAccepted);
  expect(getAcceptedStoredKubeconfig('imported', 1)).toBe(imported);
});

it('keeps mutation protection owned by an overlapping import alive after another rollback', async () => {
  const kubeconfig = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: raw-prod
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: renamed
`);
  completeClusterConnectionPreparation('renamed', {
    stored: false,
    kubeconfig: null,
  });
  const first = beginClusterConnectionKubeconfigMutation(kubeconfig);
  const second = beginClusterConnectionKubeconfigMutation(kubeconfig);

  first.rollback();
  expect(getCompletedClusterConnection('renamed')).toEqual({
    stored: false,
    kubeconfig: null,
  });
  await expect(resolveClusterRequestKubeconfig('renamed')).rejects.toThrow(
    'Cluster renamed is still being prepared.'
  );

  second.commit();
  await expect(resolveClusterRequestKubeconfig('renamed')).rejects.toThrow(
    'Cluster renamed is still being prepared.'
  );
});

it('prepares unaffected contexts from the original document after alias overlap', async () => {
  const multiContext = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
- name: cluster-b
  context:
    cluster: cluster-b
    user: cluster-b
clusters:
- name: cluster-a
  cluster: {}
- name: cluster-b
  cluster: {}
users:
- name: cluster-a
  user:
    token: a
- name: cluster-b
  user:
    token: b
`);
  const imported = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: replacement
  context:
    cluster: replacement
    user: replacement
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
users:
- name: replacement
  user:
    token: replacement
`);
  rememberAcceptedStoredKubeconfigs(0, [multiContext]);

  rememberImportedStoredKubeconfig(0, 1, imported);

  expect(getAcceptedStoredKubeconfig('cluster-a', 1)).toBe(imported);
  expect(getAcceptedStoredKubeconfig('cluster-b', 1)).toBe(multiContext);

  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(multiContext);
  const options = clusterPreOpenOptions(
    'cluster-b',
    { name: 'cluster-b', auth_type: '' },
    true,
    0,
    vi.fn(),
    true,
    1
  );

  await withPreparedCluster(new QueryClient(), options, new AbortController().signal, async () => {
    expect(await resolveClusterRequestKubeconfig('cluster-b')).toBe(multiContext);
  });
  expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
});

it('accepts a kubeconfig endpoint update committed by the current preparation run', async () => {
  const updated = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
clusters:
- name: cluster-a
  cluster:
    server: https://tunnel.example
users:
- name: cluster-a
  user:
    token: accepted
`);
  vi.mocked(runClusterPreOpenHooks).mockImplementation(async () => {
    beginPreparationOwnedKubeconfigMutation(updated, 'cluster-a').commit();
  });
  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(updated);
  const options = clusterPreOpenOptions(
    'cluster-a',
    { name: 'cluster-a', auth_type: '' },
    true,
    0,
    vi.fn(),
    true,
    1
  );

  await withPreparedCluster(
    new QueryClient(),
    options,
    new AbortController().signal,
    async () => {}
  );

  expect(getCompletedClusterConnection('cluster-a')?.kubeconfig).toBe(updated);
});

it('adopts a stored override created for a backend cluster by the current run', async () => {
  const created = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
clusters:
- name: cluster-a
  cluster:
    server: https://created-by-hook.example
users:
- name: cluster-a
  user:
    token: created
`);
  vi.mocked(runClusterPreOpenHooks).mockImplementation(async () => {
    beginPreparationOwnedKubeconfigMutation(created, 'cluster-a').commit();
  });
  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(created);
  const options = clusterPreOpenOptions(
    'cluster-a',
    { name: 'cluster-a', auth_type: '' },
    true,
    0,
    vi.fn()
  );

  await withPreparedCluster(
    new QueryClient(),
    options,
    new AbortController().signal,
    async () => {}
  );

  expect(getCompletedClusterConnection('cluster-a')).toEqual({
    stored: true,
    kubeconfig: created,
  });
});

it('rejects an unrelated endpoint update during preparation', async () => {
  const updated = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
clusters:
- name: cluster-a
  cluster:
    server: https://other-tab.example
users:
- name: cluster-a
  user:
    token: accepted
`);
  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(updated);
  const options = clusterPreOpenOptions(
    'cluster-a',
    { name: 'cluster-a', auth_type: '' },
    true,
    0,
    vi.fn(),
    true,
    1
  );

  await expect(
    withPreparedCluster(new QueryClient(), options, new AbortController().signal, async () => {})
  ).rejects.toThrow('Stored kubeconfig changed during cluster preparation.');
});

it('does not attribute an overlapping import to the active preparation run', async () => {
  vi.mocked(runClusterPreOpenHooks).mockImplementation(async () => {
    beginClusterConnectionKubeconfigMutation(accepted, 'cluster-a').commit();
  });
  const updated = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context: {}
clusters:
- name: cluster-a
  cluster:
    server: https://independent.example
`);
  vi.mocked(findKubeconfigByClusterName).mockResolvedValue(updated);
  const options = clusterPreOpenOptions(
    'cluster-a',
    { name: 'cluster-a', auth_type: '' },
    true,
    0,
    vi.fn(),
    true,
    1
  );

  await expect(
    withPreparedCluster(new QueryClient(), options, new AbortController().signal, async () => {})
  ).rejects.toThrow('Stored kubeconfig changed during cluster preparation.');
});

it('rejects a delayed mutation from an aborted preparation run', () => {
  const firstAbort = new AbortController();
  const firstRun = beginClusterPreparationRun('cluster-a', firstAbort.signal);
  firstAbort.abort();
  retireClusterPreparationRun('cluster-a', firstRun.id);
  const retryRun = beginClusterPreparationRun('cluster-a', new AbortController().signal);
  const mutation = beginPreparationOwnedKubeconfigMutation(accepted, 'cluster-a');

  mutation.commit();

  expect(isPreparationOwnedKubeconfig('cluster-a', accepted, firstRun.id)).toBe(false);
  expect(isPreparationOwnedKubeconfig('cluster-a', accepted, retryRun.id)).toBe(false);
  firstRun.release();
  retryRun.release();
});
