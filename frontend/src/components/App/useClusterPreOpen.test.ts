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

import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement, ReactNode } from 'react';
import { encodeBase64 } from '../../helpers/base64';
import { isElectron } from '../../helpers/isElectron';
import { useCluster, useClustersConf, useSelectedClusters } from '../../lib/k8s';
import {
  completeClusterConnectionPreparation,
  rememberAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
} from '../../lib/preparedClusterConnection';
import {
  getClusterPreOpenFailurePlugin,
  hasClusterPreOpenHooks,
  runClusterPreOpenHooks,
} from '../../plugin/clusterPreOpen';
import { reloadPage, setPluginSettings } from '../../plugin/pluginsSlice';
import { fetchStatelessClusterKubeConfigs } from '../../stateless';
import { findKubeconfigByClusterName } from '../../stateless/findKubeconfigByClusterName';
import { useClusterPreOpen } from './useClusterPreOpen';

const { dispatch, config, plugins } = rstest.hoisted(() => ({
  dispatch: testRunner.fn(),
  plugins: {
    loaded: true,
    loadError: null as string | null,
    failedPlugin: undefined as string | undefined,
    pluginSettings: [] as Array<{
      name: string;
      description: string;
      homepage: string;
      folderName?: string;
      isEnabled?: boolean;
      isLoaded?: boolean;
    }>,
  },
  config: {
    isDynamicClusterEnabled: false,
    statelessClusters: null as null | object,
    statelessConfigError: null as string | null,
    statelessConfigRevision: 0,
  },
}));

rstest.mock('react-redux', () => ({ useDispatch: () => dispatch }));
rstest.mock('../../helpers/isElectron', () => ({ isElectron: testRunner.fn(() => true) }));
rstest.mock('../../lib/k8s', () => ({
  useCluster: testRunner.fn(() => 'cluster-a'),
  useClustersConf: testRunner.fn(() => ({ 'cluster-a': {} })),
  useSelectedClusters: testRunner.fn(() => ['cluster-a']),
}));
rstest.mock('../../plugin/clusterPreOpen', () => ({
  getClusterPreOpenFailurePlugin: testRunner.fn(() => undefined),
  hasClusterPreOpenHooks: testRunner.fn(() => true),
  runClusterPreOpenHooks: testRunner.fn(),
}));
rstest.mock('../../stateless', () => ({ fetchStatelessClusterKubeConfigs: testRunner.fn() }));
rstest.mock('../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(),
}));
rstest.mock('../../redux/hooks', () => ({
  useTypedSelector: (selector: (state: unknown) => unknown) =>
    selector({
      clusterProvider: { preOpenHooksRevision: 1, preparing: {} },
      config,
      plugins,
    }),
}));

describe('useClusterPreOpen', () => {
  let client: QueryClient;
  const clusterConf = { name: 'cluster-a', auth_type: '' };
  const kubeconfig = (token: string, server = 'https://cluster.example') =>
    encodeBase64(`apiVersion: v1
kind: Config
clusters:
- name: cluster-a
  cluster:
    server: ${server}
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
users:
- name: cluster-a
  user:
    token: ${token}
`);
  const acceptedKubeconfig = kubeconfig('accepted');
  const replacementKubeconfig = kubeconfig('replacement');
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);

  beforeEach(() => {
    testRunner.clearAllMocks();
    config.isDynamicClusterEnabled = false;
    config.statelessClusters = null;
    config.statelessConfigError = null;
    config.statelessConfigRevision = 0;
    plugins.loaded = true;
    plugins.loadError = null;
    plugins.failedPlugin = undefined;
    plugins.pluginSettings = [];
    testRunner.mocked(isElectron).mockReturnValue(true);
    testRunner.mocked(getClusterPreOpenFailurePlugin).mockReturnValue(undefined);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    testRunner.mocked(useCluster).mockReturnValue('cluster-a');
    testRunner.mocked(useSelectedClusters).mockReturnValue(['cluster-a']);
    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': clusterConf,
    });
    testRunner.mocked(runClusterPreOpenHooks).mockResolvedValue(undefined);
    resetPreparedClusterConnections();
    rememberAcceptedStoredKubeconfigs(0, [acceptedKubeconfig]);
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(acceptedKubeconfig);
    client = new QueryClient();
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    resetPreparedClusterConnections();
    onlineManager.setOnline(true);
  });

  it('runs preparation while React Query is offline', async () => {
    onlineManager.setOnline(false);
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
  });

  it.each(['constructor', 'toString'])(
    'passes null for unresolved prototype-named target %s',
    async cluster => {
      testRunner.mocked(useClustersConf).mockReturnValue({});

      const { result } = renderHook(() => useClusterPreOpen([cluster]), { wrapper });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(runClusterPreOpenHooks).toHaveBeenCalledWith(
        expect.objectContaining({ cluster, clusterConf: null }),
        expect.any(Function)
      );
    }
  );

  it.each([false, true])(
    'keeps known backend targets gated after unresolved stored overrides fail (hooks: %s)',
    async hasHooks => {
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(hasHooks);
      config.isDynamicClusterEnabled = true;
      const { result, rerender } = renderHook(({ destination }) => useClusterPreOpen(destination), {
        wrapper,
        initialProps: { destination: ['cluster-a'] },
      });
      expect(result.current.enabled).toBe(true);
      expect(result.current.isSuccess).toBe(false);
      expect(result.current.isError).toBe(false);
      expect(runClusterPreOpenHooks).not.toHaveBeenCalled();

      config.statelessConfigError = 'stored config unavailable';
      rerender({ destination: ['cluster-a'] });
      expect(result.current.isSuccess).toBe(false);
      expect(result.current.isError).toBe(true);
      expect(result.current.error).toEqual(new Error('stored config unavailable'));
      act(() => result.current.retry());
      expect(fetchStatelessClusterKubeConfigs).toHaveBeenCalledWith(dispatch);
      expect(runClusterPreOpenHooks).not.toHaveBeenCalled();

      config.statelessClusters = {};
      config.statelessConfigError = null;
      rerender({ destination: ['cluster-a'] });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(hasHooks ? 1 : 0);
    }
  );

  it.each([false, true])(
    'requires a safe reload after plugin initialization fails, including zero hooks (hooks: %s)',
    hasHooks => {
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(hasHooks);
      plugins.loadError = 'provider module failed';
      const { result, rerender } = renderHook(
        ({ destination }: { destination: string[] | undefined }) => useClusterPreOpen(destination),
        { wrapper, initialProps: { destination: undefined as string[] | undefined } }
      );
      for (const destination of [undefined, ['cluster-a']]) {
        rerender({ destination });
        expect(result.current.enabled).toBe(true);
        expect(result.current.isSuccess).toBe(false);
        expect(result.current.isError).toBe(true);
        expect(result.current.error).toEqual(new Error('provider module failed'));
      }
      act(() => result.current.retry());
      expect(dispatch).toHaveBeenCalledWith(reloadPage());
      expect(runClusterPreOpenHooks).not.toHaveBeenCalled();
      expect(fetchStatelessClusterKubeConfigs).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'gates entry and Retry until plugin initialization, without blocking config discovery (hooks: %s)',
    async hasHooks => {
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(hasHooks);
      plugins.loaded = false;
      const loadConfig = testRunner.fn(async () => ({}));
      testRunner.mocked(runClusterPreOpenHooks).mockImplementation(async () => {
        if (!plugins.loaded) throw new Error('plugin not initialized');
      });
      const { result, rerender } = renderHook(
        () => {
          useQuery({ queryKey: ['cluster-fetch'], queryFn: loadConfig });
          return useClusterPreOpen();
        },
        { wrapper }
      );
      expect(result.current.enabled).toBe(true);
      expect(result.current.isSuccess).toBe(false);
      act(() => result.current.retry());
      await waitFor(() => expect(loadConfig).toHaveBeenCalledOnce());
      expect(runClusterPreOpenHooks).not.toHaveBeenCalled();
      expect(result.current.isError).toBe(false);

      plugins.loaded = true;
      rerender();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(hasHooks ? 1 : 0);
    }
  );

  it('surfaces initial configuration failure and retries the configuration request', async () => {
    const loadConfig = testRunner.fn<() => Promise<object>>(async () => {
      throw new Error('configuration unavailable');
    });
    testRunner.mocked(useClustersConf).mockReturnValue(null);
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: ['cluster-fetch'], queryFn: loadConfig, retry: false });
        return useClusterPreOpen();
      },
      { wrapper }
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error('configuration unavailable'));
    expect(runClusterPreOpenHooks).not.toHaveBeenCalled();

    loadConfig.mockImplementation(async () => {
      testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
      return {};
    });
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(loadConfig).toHaveBeenCalledTimes(2);
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
  });

  it('retries stored configuration without running a null-config preparation', async () => {
    config.isDynamicClusterEnabled = true;
    config.statelessConfigError = 'parse unavailable';
    testRunner.mocked(useClustersConf).mockReturnValue({});
    const { result, rerender } = renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper });
    expect(result.current.isError).toBe(true);
    expect(result.current.isSuccess).toBe(false);
    expect(runClusterPreOpenHooks).not.toHaveBeenCalled();
    act(() => result.current.retry());
    expect(fetchStatelessClusterKubeConfigs).toHaveBeenCalledWith(dispatch);
    expect(runClusterPreOpenHooks).not.toHaveBeenCalled();

    config.statelessClusters = { 'cluster-a': clusterConf };
    config.statelessConfigError = null;
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    rerender();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenLastCalledWith(
      expect.objectContaining({ clusterConf }),
      expect.any(Function)
    );
  });

  it('does not prepare an abandoned destination when configuration retry succeeds later', async () => {
    let resolveConfig!: (config: object) => void;
    const loadConfig = testRunner.fn<() => Promise<object>>(async () => {
      throw new Error('configuration unavailable');
    });
    testRunner.mocked(useClustersConf).mockReturnValue(null);
    const { result, rerender } = renderHook(
      ({ destination }) => {
        useQuery({ queryKey: ['cluster-fetch'], queryFn: loadConfig, retry: false });
        return useClusterPreOpen(destination);
      },
      { wrapper, initialProps: { destination: ['cluster-a'] } }
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    loadConfig.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveConfig = resolve;
        })
    );
    act(() => result.current.retry());
    await waitFor(() => expect(loadConfig).toHaveBeenCalledTimes(2));
    rerender({ destination: [] });
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    await act(async () => resolveConfig({}));
    expect(result.current.enabled).toBe(false);
    expect(runClusterPreOpenHooks).not.toHaveBeenCalled();
  });

  it('reconsiders a no-op success when missing stateless config becomes available', async () => {
    config.isDynamicClusterEnabled = true;
    // An actually empty store may later receive a destination kubeconfig.
    config.statelessClusters = {};
    testRunner.mocked(useClustersConf).mockReturnValue({});
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clusterConf: null,
      }),
      expect.any(Function)
    );

    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': clusterConf,
    });
    rerender();

    expect(result.current.isSuccess).toBe(false);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
    expect(runClusterPreOpenHooks).toHaveBeenLastCalledWith(
      expect.objectContaining({ clusterConf }),
      expect.any(Function)
    );

    // Polling replaces config objects without reopening the cluster.
    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': { ...clusterConf },
    });
    rerender();
    expect(result.current.isSuccess).toBe(true);
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
  });

  it('gates even a prepared retained stored map after polling failure until overrides reload', async () => {
    config.isDynamicClusterEnabled = true;
    config.statelessClusters = { 'cluster-a': clusterConf };
    const { result, rerender } = renderHook(({ destination }) => useClusterPreOpen(destination), {
      wrapper,
      initialProps: { destination: ['cluster-a'] },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    config.statelessConfigError = 'parse unavailable';
    rerender({ destination: ['cluster-a'] });
    expect(result.current.isSuccess).toBe(false);
    expect(result.current.isError).toBe(true);
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    rerender({ destination: ['missing-destination'] });
    expect(result.current.isError).toBe(true);
    expect(result.current.isSuccess).toBe(false);
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
    act(() => result.current.retry());
    expect(fetchStatelessClusterKubeConfigs).toHaveBeenCalledOnce();
  });

  it('prepares changed connections and stored overrides without rerunning equivalent polls', async () => {
    config.statelessClusters = {};
    const backend = {
      ...clusterConf,
      meta_data: { provider: { connection: 'backend', region: 'west' } },
    };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': backend });
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': {
        auth_type: '',
        meta_data: { provider: { region: 'west', connection: 'backend' } },
        name: 'cluster-a',
      },
    });
    rerender();
    expect(result.current.isSuccess).toBe(true);
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    // Even identical parsed metadata has a different request-layer provenance.
    config.statelessClusters = { 'cluster-a': backend };
    rerender();
    expect(result.current.isSuccess).toBe(false);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);

    const changed = { ...backend, meta_data: { provider: { connection: 'stored' } } };
    config.statelessConfigRevision = 1;
    const changedKubeconfig = kubeconfig('replacement', 'https://changed.example');
    rememberAcceptedStoredKubeconfigs(1, [changedKubeconfig]);
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(changedKubeconfig);
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': changed });
    rerender();
    expect(result.current.isSuccess).toBe(false);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(3);
    expect(runClusterPreOpenHooks).toHaveBeenLastCalledWith(
      expect.objectContaining({ clusterConf: changed }),
      expect.any(Function)
    );
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': structuredClone(changed) });
    rerender();
    expect(result.current.isSuccess).toBe(true);
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(3);
  });

  it('re-prepares a stored connection when its input revision changes', async () => {
    config.statelessClusters = { 'cluster-a': clusterConf };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    config.statelessConfigRevision = 1;
    rememberAcceptedStoredKubeconfigs(1, [acceptedKubeconfig]);
    rerender();
    expect(result.current.isSuccess).toBe(true);
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    config.statelessConfigRevision = 2;
    const changedKubeconfig = kubeconfig('replacement', 'https://changed.example');
    rememberAcceptedStoredKubeconfigs(2, [changedKubeconfig]);
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(changedKubeconfig);
    rerender();
    expect(result.current.isSuccess).toBe(false);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
  });

  it('rejects a stored snapshot changed during preparation and restarts on the next revision', async () => {
    config.statelessClusters = { 'cluster-a': clusterConf };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    testRunner
      .mocked(findKubeconfigByClusterName)
      .mockResolvedValue(kubeconfig('replacement', 'https://replacement.example'));
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });

    await waitFor(() =>
      expect(result.current.error).toEqual(
        new Error('Stored kubeconfig changed during cluster preparation.')
      )
    );
    expect(result.current.isSuccess).toBe(false);

    config.statelessConfigRevision = 1;
    rememberAcceptedStoredKubeconfigs(1, [
      kubeconfig('replacement', 'https://replacement.example'),
    ]);
    rerender();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
  });

  it('accepts a credential-only refresh performed by the hook', async () => {
    config.statelessClusters = { 'cluster-a': clusterConf };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(replacementKubeconfig);
    testRunner.mocked(runClusterPreOpenHooks).mockImplementationOnce(async () => {
      completeClusterConnectionPreparation('cluster-a', {
        stored: true,
        kubeconfig: replacementKubeconfig,
      });
    });
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(findKubeconfigByClusterName).toHaveBeenCalledOnce();
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
  });

  it('does not re-prepare after a published credential-only config is polled', async () => {
    config.statelessClusters = { 'cluster-a': clusterConf };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(replacementKubeconfig);
    testRunner.mocked(runClusterPreOpenHooks).mockImplementationOnce(async () => {
      completeClusterConnectionPreparation('cluster-a', {
        stored: true,
        kubeconfig: replacementKubeconfig,
      });
    });
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();

    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': { ...clusterConf, refreshedCredential: 'new-value' } as any,
    });
    rerender();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
  });

  it('rejects an unpublished credential-only replacement during preparation', async () => {
    config.statelessClusters = { 'cluster-a': clusterConf };
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': clusterConf });
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(replacementKubeconfig);
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    await waitFor(() =>
      expect(result.current.error).toEqual(
        new Error('Stored kubeconfig changed during cluster preparation.')
      )
    );
    expect(result.current.isSuccess).toBe(false);
  });

  it('offers to disable and reload only the plugin that owned a failed hook', async () => {
    plugins.pluginSettings = [
      { name: 'cluster-provider', description: '', homepage: '', isEnabled: true },
      { name: 'other-plugin', description: '', homepage: '', isEnabled: true },
    ];
    testRunner.mocked(getClusterPreOpenFailurePlugin).mockReturnValue('cluster-provider');
    testRunner.mocked(runClusterPreOpenHooks).mockRejectedValue(new Error('provider failed'));
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.failedPlugin).toBe('cluster-provider');
    act(() => result.current.disableFailedPlugin?.());

    expect(dispatch).toHaveBeenCalledWith(
      setPluginSettings([
        { name: 'cluster-provider', description: '', homepage: '', isEnabled: false },
        { name: 'other-plugin', description: '', homepage: '', isEnabled: true },
      ])
    );
    expect(dispatch).toHaveBeenCalledWith(reloadPage());
  });

  it.each([false, true])(
    'prefers the exact installed package name over a folder match (folder first: %s)',
    async folderFirst => {
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
      const folderMatch = {
        name: 'other-package',
        folderName: 'installed-package',
        description: '',
        homepage: '',
        isEnabled: true,
      };
      const exactMatch = {
        name: 'installed-package',
        folderName: 'different-folder',
        description: '',
        homepage: '',
        isEnabled: true,
      };
      plugins.pluginSettings = folderFirst ? [folderMatch, exactMatch] : [exactMatch, folderMatch];
      plugins.failedPlugin = 'installed-package';
      const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

      expect(result.current.failedPlugin).toBe('installed-package');
      act(() => result.current.disableFailedPlugin?.());

      expect(dispatch.mock.calls).toEqual([
        [
          setPluginSettings(
            folderFirst
              ? [folderMatch, { ...exactMatch, isEnabled: false }]
              : [{ ...exactMatch, isEnabled: false }, folderMatch]
          ),
        ],
        [reloadPage()],
      ]);
    }
  );

  it('falls back to a unique folder and dispatches only that package as disabled', () => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    const other = { name: 'other-package', description: '', homepage: '', isEnabled: true };
    const folderMatch = {
      name: 'installed-package',
      folderName: 'old-folder',
      description: '',
      homepage: '',
      isEnabled: true,
    };
    plugins.pluginSettings = [other, folderMatch];
    plugins.failedPlugin = 'old-folder';
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    expect(result.current.failedPlugin).toBe('old-folder');
    act(() => result.current.disableFailedPlugin?.());

    expect(dispatch.mock.calls).toEqual([
      [setPluginSettings([other, { ...folderMatch, isEnabled: false }])],
      [reloadPage()],
    ]);
  });

  it('does not fall back to an ambiguous folder, even when only one match is enabled', () => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    plugins.pluginSettings = [
      {
        name: 'disabled-package',
        folderName: 'shared-folder',
        description: '',
        homepage: '',
        isEnabled: false,
      },
      {
        name: 'enabled-package',
        folderName: 'shared-folder',
        description: '',
        homepage: '',
        isEnabled: true,
      },
    ];
    plugins.failedPlugin = 'shared-folder';
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    expect(result.current.failedPlugin).toBeUndefined();
    expect(result.current.disableFailedPlugin).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not disable a folder match when the exact package is already disabled', () => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    plugins.pluginSettings = [
      {
        name: 'other-package',
        folderName: 'installed-package',
        description: '',
        homepage: '',
        isEnabled: true,
      },
      { name: 'installed-package', description: '', homepage: '', isEnabled: false },
    ];
    plugins.failedPlugin = 'installed-package';
    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    expect(result.current.failedPlugin).toBeUndefined();
    expect(result.current.disableFailedPlugin).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not offer plugin disabling in web mode', async () => {
    testRunner.mocked(isElectron).mockReturnValue(false);
    plugins.pluginSettings = [
      { name: 'cluster-provider', description: '', homepage: '', isEnabled: true },
    ];
    testRunner.mocked(getClusterPreOpenFailurePlugin).mockReturnValue('cluster-provider');
    testRunner.mocked(runClusterPreOpenHooks).mockRejectedValue(new Error('provider failed'));

    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.failedPlugin).toBeUndefined();
    expect(result.current.disableFailedPlugin).toBeUndefined();
  });

  it('offers recovery when a plugin fails to load before registering any hooks', async () => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    plugins.loadError = 'initialization failed';
    plugins.failedPlugin = 'broken-provider';
    plugins.pluginSettings = [
      { name: 'broken-provider', description: '', homepage: '', isEnabled: true },
    ];

    const { result } = renderHook(() => useClusterPreOpen(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.enabled).toBe(true);
    expect(result.current.failedPlugin).toBe('broken-provider');
    expect(runClusterPreOpenHooks).not.toHaveBeenCalled();

    act(() => result.current.disableFailedPlugin?.());
    expect(dispatch).toHaveBeenCalledWith(
      setPluginSettings([
        { name: 'broken-provider', description: '', homepage: '', isEnabled: false },
      ])
    );
    expect(dispatch).toHaveBeenCalledWith(reloadPage());
  });

  it('aborts pending preparation on leaving and starts a fresh run on return', async () => {
    testRunner.mocked(runClusterPreOpenHooks).mockImplementation(() => new Promise(() => {}));
    const { rerender, unmount } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(runClusterPreOpenHooks).toHaveBeenCalledOnce());
    const firstSignal = testRunner.mocked(runClusterPreOpenHooks).mock.calls[0][0].signal!;

    testRunner.mocked(useCluster).mockReturnValue(null);
    testRunner.mocked(useSelectedClusters).mockReturnValue([]);
    rerender();
    expect(firstSignal.aborted).toBe(true);

    testRunner.mocked(useCluster).mockReturnValue('cluster-a');
    testRunner.mocked(useSelectedClusters).mockReturnValue(['cluster-a']);
    rerender();
    await waitFor(() => expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2));
    const secondSignal = testRunner.mocked(runClusterPreOpenHooks).mock.calls[1][0].signal!;
    expect(secondSignal).not.toBe(firstSignal);
    expect(secondSignal.aborted).toBe(false);
    act(() => unmount());
    expect(secondSignal.aborted).toBe(true);
  });

  it('aborts a stateless no-op run when config appears before it settles', async () => {
    testRunner.mocked(useClustersConf).mockReturnValue({});
    testRunner.mocked(runClusterPreOpenHooks).mockImplementationOnce(() => new Promise(() => {}));
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(runClusterPreOpenHooks).toHaveBeenCalledOnce());
    const firstSignal = testRunner.mocked(runClusterPreOpenHooks).mock.calls[0][0].signal!;

    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': clusterConf,
    });
    rerender();

    expect(firstSignal.aborted).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending backend preparation when a same-name stored connection replaces it', async () => {
    testRunner.mocked(runClusterPreOpenHooks).mockImplementationOnce(() => new Promise(() => {}));
    const { result, rerender } = renderHook(() => useClusterPreOpen(), { wrapper });
    await waitFor(() => expect(runClusterPreOpenHooks).toHaveBeenCalledOnce());
    const backendSignal = testRunner.mocked(runClusterPreOpenHooks).mock.calls[0][0].signal!;

    config.statelessClusters = { 'cluster-a': clusterConf };
    rerender();

    expect(backendSignal.aborted).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
  });
});
