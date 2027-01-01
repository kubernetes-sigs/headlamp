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

// Registers the app's routes (via setDefaultRoutes) so createRouteURL below has routes to resolve.
import '../router';
import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, vi } from 'vitest';
import { useClusterTags } from '../../components/App/Home/useClusterTags';
import { loadClusterTags, storeClusterTags } from '../../helpers/clusterTags';
import configReducer, { setConfig, setStatelessConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { createRouteURL } from '../router/createRouteURL';
import {
  getResourceClass,
  labelSelectorToQuery,
  ResourceClasses,
  useClustersConf,
  useClustersVersion,
} from '.';
import * as clusterApi from './api/v1/clusterApi';
import { clusterRequest } from './api/v1/clusterRequests';
import { Cluster, LabelSelector } from './cluster';
import type { KubeEvent } from './event';
import { KubeObjectClass } from './KubeObject';
import Namespace from './namespace';

it('exposes the management connection only once browser routes are known and its name is available', () => {
  const hub: Cluster = { name: 'management', auth_type: '' };
  const origin = {
    cluster: hub.name,
    resource: {
      apiVersion: 'test/v1',
      plural: 'profiles',
      namespace: 'ns',
      name: 'member',
      uid: '123',
    },
    entryKey: 'access',
  };
  const member: Cluster = {
    name: 'member',
    auth_type: '',
    meta_data: { discoveryOrigin: origin },
  };
  const store = configureStore({ reducer: { config: configReducer } });
  store.dispatch(
    setConfig({
      clusters: { management: hub, member },
      isDynamicClusterEnabled: true,
    })
  );
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });
  const { result } = renderHook(useClustersConf, { wrapper });
  const currentOrigin = () => result.current?.member.meta_data?.discoveryOrigin;

  expect(currentOrigin()).toEqual({ ...origin, cluster: '' });
  act(() => {
    store.dispatch(
      setStatelessConfig({
        statelessClusters: { other: { ...hub, name: 'other' } },
      })
    );
  });
  expect(currentOrigin()).toEqual(origin);
  act(() => {
    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          management: { ...hub, server: 'https://browser.example' },
        },
      })
    );
  });
  expect(result.current?.management.server).toBe('https://browser.example');
  expect(currentOrigin()).toEqual({ ...origin, cluster: '' });
  expect(store.getState().config.clusters?.member.meta_data?.discoveryOrigin).toEqual(origin);
  act(() => {
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
  });
  expect(currentOrigin()).toEqual(origin);
});

it('preserves __proto__ as an ordinary cluster map key', () => {
  const prototypeCluster: Cluster = {
    name: '__proto__',
    auth_type: '',
    server: 'https://prototype.example',
  };
  const statelessClusters = Object.fromEntries([['__proto__', prototypeCluster]]);
  const store = configureStore({ reducer: { config: configReducer } });
  store.dispatch(setConfig({ clusters: {} }));
  store.dispatch(setStatelessConfig({ statelessClusters }));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });

  const { result } = renderHook(() => useClustersConf(), { wrapper });

  expect(Object.keys(result.current ?? {})).toContain('__proto__');
  expect(Object.hasOwn(result.current ?? {}, '__proto__')).toBe(true);
  expect(result.current?.__proto__).toEqual(prototypeCluster);
});

it('refreshes Home and Settings tags after a context save with unchanged names', async () => {
  const { useClusterTagStorage } = await import(
    '../../components/App/Settings/useClusterTagStorage'
  );
  const original: Cluster = {
    name: 'test',
    auth_type: '',
    meta_data: {
      source: 'kubeconfig',
      extensions: { headlamp_info: { tags: { env: 'old' } } },
    },
  };
  const saved: Cluster = {
    ...original,
    meta_data: {
      ...original.meta_data,
      extensions: { headlamp_info: { tags: { env: 'new' } } },
    },
  };
  const store = configureStore({ reducer: { config: configReducer } });
  store.dispatch(
    setConfig({
      clusters: { test: original },
      isDynamicClusterEnabled: true,
      allowKubeconfigChanges: true,
    })
  );
  storeClusterTags('test', { env: 'local' });
  const update = vi
    .spyOn(clusterApi, 'updateClusterTags')
    .mockResolvedValue({ clusters: { test: saved } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });
  try {
    const { result } = renderHook(
      () => {
        const clusters = useClustersConf();
        const cluster = clusters?.test;
        const storage = useClusterTagStorage('test', cluster);
        const homeTags = useClusterTags(['test'], Object.values(clusters ?? {}));
        return {
          storage,
          homeTags,
          settingsTags: loadClusterTags('test', cluster),
        };
      },
      { wrapper }
    );
    expect(result.current.settingsTags).toEqual({ env: 'local' });
    await act(async () => {
      expect(await result.current.storage.save({ env: 'new' })).toBe(true);
    });
    expect(result.current.settingsTags).toEqual({ env: 'new' });
    expect(result.current.homeTags.test).toEqual({ env: 'new' });
  } finally {
    update.mockRestore();
    localStorage.clear();
  }
});

it('publishes only the saved browser target and preserves a duplicate sibling from another document', async () => {
  const { useClusterTagStorage } = await import(
    '../../components/App/Settings/useClusterTagStorage'
  );
  const stateless = await import('../../stateless/updateStatelessClusterTags');
  const { default: store } = await import('../../redux/stores/store');
  const previousConfig = store.getState().config;
  const a: Cluster = {
    name: 'a',
    auth_type: '',
    server: 'https://first.example',
    meta_data: { source: 'dynamic_cluster' },
  };
  const firstB: Cluster = { ...a, name: 'b' };
  const displayedB: Cluster = {
    ...firstB,
    server: 'https://second.example',
    meta_data: {
      source: 'dynamic_cluster',
      extensions: { headlamp_info: { tags: { env: 'second' } } },
    },
  };
  const savedA: Cluster = {
    ...a,
    meta_data: {
      ...a.meta_data,
      extensions: { headlamp_info: { tags: { env: 'saved' } } },
    },
  };
  store.dispatch(
    setConfig({
      clusters: previousConfig.clusters,
      isDynamicClusterEnabled: true,
    })
  );
  store.dispatch(setStatelessConfig({ statelessClusters: { a, b: displayedB } }));
  const update = vi
    .spyOn(stateless, 'updateStatelessClusterTags')
    .mockResolvedValue('first-document');
  const configs = vi
    .spyOn(stateless, 'readStatelessClusterTagTarget')
    .mockResolvedValue('first-document');
  const parse = vi
    .spyOn(clusterApi, 'parseKubeConfig')
    .mockResolvedValue({ clusters: [savedA, firstB] });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });
  try {
    const { result } = renderHook(() => useClusterTagStorage('a', a), {
      wrapper,
    });
    await act(async () => {
      expect(await result.current.save({ env: 'saved' })).toBe(true);
    });
    expect(store.getState().config.statelessClusters).toEqual({
      a: savedA,
      b: displayedB,
    });
  } finally {
    update.mockRestore();
    configs.mockRestore();
    parse.mockRestore();
    act(() => {
      store.dispatch(
        setConfig({
          ...previousConfig,
          oidcAutoLogin: previousConfig.oidcAutoLogin ?? undefined,
        })
      );
      store.dispatch(
        setStatelessConfig({
          statelessClusters: previousConfig.statelessClusters,
        })
      );
    });
    localStorage.clear();
  }
});

it('isolates delayed save failures and busy state across selection changes with the real storage hook', async () => {
  const { useClusterTagStorage } = await import(
    '../../components/App/Settings/useClusterTagStorage'
  );
  const a: Cluster = {
    name: 'a',
    auth_type: '',
    meta_data: { source: 'kubeconfig', clusterID: 'file+a' },
  };
  const b: Cluster = {
    name: 'b',
    auth_type: '',
    meta_data: { source: 'kubeconfig', clusterID: 'file+b' },
  };
  const store = configureStore({ reducer: { config: configReducer } });
  store.dispatch(
    setConfig({
      clusters: { a, b },
      isDynamicClusterEnabled: true,
      allowKubeconfigChanges: true,
    })
  );
  let failA!: (error: Error) => void;
  let finishB!: (config: { clusters: Record<string, Cluster> }) => void;
  const update = vi
    .spyOn(clusterApi, 'updateClusterTags')
    .mockReturnValueOnce(new Promise((_resolve, reject) => (failA = reject)))
    .mockReturnValueOnce(new Promise(resolve => (finishB = resolve)));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });
  try {
    const { result, rerender } = renderHook(
      ({ selected }: { selected: Cluster }) => useClusterTagStorage(selected.name, selected),
      { wrapper, initialProps: { selected: a } }
    );
    let saveA!: Promise<boolean>;
    let saveB!: Promise<boolean>;
    act(() => {
      saveA = result.current.save({ env: 'a' });
    });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    rerender({ selected: b });
    expect(result.current.saving).toBe(false);
    expect(result.current.error).toBe('');
    act(() => {
      saveB = result.current.save({ env: 'b' });
    });
    await act(async () => {
      failA(new Error('A permission denied'));
      expect(await saveA).toBe(false);
    });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(result.current.error).toBe('');
    expect(result.current.saving).toBe(true);
    await act(async () => {
      finishB({ clusters: { a, b } });
      expect(await saveB).toBe(true);
    });
    expect(result.current.saving).toBe(false);
    rerender({ selected: a });
    expect(result.current.error).toBe('');
    expect(result.current.saving).toBe(false);
  } finally {
    update.mockRestore();
    localStorage.clear();
  }
});

vi.mock('./api/v1/clusterRequests', async () => {
  const actual = await vi.importActual<typeof import('./api/v1/clusterRequests')>(
    './api/v1/clusterRequests'
  );
  return { ...actual, clusterRequest: vi.fn() };
});

// Remove NetworkPolicy and ControllerRevision since we don't have list/details pages for them.
const k8sClassesToTest = Object.values(ResourceClasses).filter(
  cls => cls.className !== 'NetworkPolicy' && cls.className !== 'ControllerRevision'
);

const mockK8sObject = (className: string) => ({
  apiVersion: 'v1',
  kind: className,
  metadata: {
    name: 'phony',
    namespace: 'macaroni',
    creationTimestamp: '2020-01-01T00:00:00Z',
    uid: 'phony-01-02-03',
    resourceVersion: '01',
    selfLink: 'http://localhost/api/v1/phony/01',
  },
});

describe('Event resource references', () => {
  const pluginResourceKind = 'PluginResource';
  const resourceClasses = ResourceClasses as Record<string, KubeObjectClass>;

  afterEach(() => {
    delete resourceClasses[pluginResourceKind];
  });

  test('Ignore registered resource classes that do not create valid KubeObjects', async () => {
    class InvalidPluginResource {
      static isNamespaced = true;
      static detailsRoute = 'pluginresource';
      jsonData: unknown;

      constructor(jsonData: unknown) {
        this.jsonData = jsonData;
      }

      getName() {
        return 'plugin-resource';
      }

      getNamespace() {
        return 'default';
      }

      _class() {
        return InvalidPluginResource;
      }
    }

    resourceClasses[pluginResourceKind] = InvalidPluginResource as unknown as KubeObjectClass;

    const { default: Event } = await import('./event');
    const event = new Event(
      {
        kind: 'Event',
        type: 'Warning',
        reason: 'InvalidPluginResource',
        message: 'Plugin registered a class that does not implement the KubeObject contract',
        metadata: {
          name: 'invalid-plugin-resource',
          namespace: 'default',
          creationTimestamp: '2026-08-13T00:00:00Z',
          uid: 'invalid-plugin-resource',
        },
        involvedObject: {
          kind: pluginResourceKind,
          namespace: 'default',
          name: 'plugin-resource',
          uid: 'plugin-resource',
          apiVersion: 'example.com/v1',
          resourceVersion: '1',
          fieldPath: '',
        },
      } as KubeEvent,
      'test-cluster'
    );

    expect(event.involvedObjectInstance).toBeNull();
  });
});

describe('Class tests', () => {
  Object.values(ResourceClasses).forEach((cls: KubeObjectClass) => {
    test(`Check plurals for ${cls.className}`, () => {
      expect(cls.pluralName).toBe(cls.pluralName.toLowerCase());
      // Check naive plural for classes ending in 's'. E.g. Check plural for myClass != myClasss
      if (cls.className.endsWith('s')) {
        expect(cls.pluralName.toLowerCase()).not.toBe(cls.className.toLowerCase() + 's');
      }
      if (cls.className.endsWith('s')) {
        expect(cls.listRoute.toLowerCase()).not.toBe(cls.className.toLowerCase() + 's');
      }
    });
  });

  k8sClassesToTest.forEach((cls: KubeObjectClass) => {
    const instance = new cls(mockK8sObject(cls.className));

    test(`List routes for "${cls.className}"`, () => {
      const route = createRouteURL(instance.listRoute, {
        cluster: 'MyCluster',
      });
      expect(route).not.toBe('');
      expect(route).not.toBe('/');
    });
  });

  k8sClassesToTest.forEach((cls: KubeObjectClass) => {
    const instance = new cls(mockK8sObject(cls.className));

    test(`Details routes for "${cls.className}"`, () => {
      const route = createRouteURL(instance.detailsRoute, {
        cluster: 'MyCluster',
        name: instance.metadata.name,
        namespace: instance.metadata.namespace,
      });
      expect(route).not.toBe('');
      expect(route).not.toBe('/');
    });
  });
});

const labelSelector: LabelSelector = {
  matchLabels: {
    app: 'test',
    label1: 'value1',
  },
};

describe('Label selector', () => {
  test('Match labels alone', () => {
    const query = labelSelectorToQuery(labelSelector);
    expect(query).toBe('app=test,label1=value1');
  });

  test('Match labels and match expressions', () => {
    const query = labelSelectorToQuery({
      ...labelSelector,
      matchExpressions: [
        {
          key: 'label2',
          operator: 'In',
          values: ['value2', 'value3'],
        },
      ],
    });
    expect(query).toBe('app=test,label1=value1,label2 in (value2,value3)');
  });

  test('Match expression In', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'In',
          values: ['value2', 'value3'],
        },
      ],
    });
    expect(query).toBe('label2 in (value2,value3)');
  });

  test('Match expression NotIn', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'NotIn',
          values: ['value2', 'value3'],
        },
      ],
    });
    expect(query).toBe('label2 notin (value2,value3)');
  });

  test('Match expression Equals', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'Equals',
          values: ['value2'],
        },
      ],
    });
    expect(query).toBe('label2=value2');
  });

  test('Match expression DoubleEquals', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'DoubleEquals',
          values: ['value2'],
        },
      ],
    });
    expect(query).toBe('label2==value2');
  });

  test('Match expression NotEquals', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'NotEquals',
          values: ['value2'],
        },
      ],
    });
    expect(query).toBe('label2!=value2');
  });

  test('Match expression GreaterThan', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'GreaterThan',
          values: ['value2'],
        },
      ],
    });
    expect(query).toBe('label2>value2');
  });

  test('Match expression LessThan', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'LessThan',
          values: ['value2'],
        },
      ],
    });
    expect(query).toBe('label2<value2');
  });

  test('Match expression Exists', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'Exists',
          values: [],
        },
      ],
    });
    expect(query).toBe('label2');
  });

  test('Match expression DoesNotExist', () => {
    const query = labelSelectorToQuery({
      matchExpressions: [
        {
          key: 'label2',
          operator: 'DoesNotExist',
          values: [],
        },
      ],
    });
    expect(query).toBe('!label2');
  });
});

describe('useClustersConf', () => {
  const cluster = (name: string, resourceGroup: string) =>
    ({ name, auth_type: '', meta_data: { resourceGroup } } as Cluster);

  it('updates when metadata changes without changing the cluster name', async () => {
    const store = configureStore({ reducer: { config: configReducer } });
    store.dispatch(
      setConfig({
        clusters: { 'test-cluster': cluster('test-cluster', 'old-rg') },
      })
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(Provider, { store, children });

    const { result } = renderHook(() => useClustersConf(), { wrapper });
    expect(result.current?.['test-cluster'].meta_data?.resourceGroup).toBe('old-rg');

    act(() => {
      store.dispatch(
        setConfig({
          clusters: { 'test-cluster': cluster('test-cluster', 'new-rg') },
        })
      );
    });

    await waitFor(() =>
      expect(result.current?.['test-cluster'].meta_data?.resourceGroup).toBe('new-rg')
    );
  });

  it('waits for config and combines configured and stateless clusters', async () => {
    const store = configureStore({ reducer: { config: configReducer } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(Provider, { store, children });
    const { result } = renderHook(() => useClustersConf(), { wrapper });

    expect(result.current).toBeNull();

    act(() => {
      store.dispatch(
        setConfig({
          clusters: { configured: cluster('configured', 'config-rg') },
        })
      );
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            stateless: cluster('stateless', 'stateless-rg'),
          },
        })
      );
    });

    await waitFor(() =>
      expect(Object.keys(result.current || {})).toEqual(['configured', 'stateless'])
    );
  });
});

describe('useClustersVersion', () => {
  let queryClient: QueryClient;

  function wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          refetchOnWindowFocus: false,
          retry: false,
          staleTime: 3 * 60_000,
        },
      },
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('returns versions and errors by cluster name', async () => {
    const request = vi.mocked(clusterRequest);
    request.mockImplementation((_path, params) => {
      if (params?.cluster === 'unavailable') {
        return Promise.reject(new Error('unavailable'));
      }
      return Promise.resolve({ gitVersion: 'v1.32.0' });
    });

    const clusters = [{ name: 'available' }, { name: 'unavailable' }] as Cluster[];
    const { result } = renderHook(() => useClustersVersion(clusters), {
      wrapper,
    });

    await waitFor(() => expect(result.current[1].unavailable).toBeInstanceOf(Error));

    expect(result.current[0]).toEqual({ available: { gitVersion: 'v1.32.0' } });
    expect(result.current[1].available).toBeNull();
  });

  test('pauses polling while hidden and refetches immediately when visible', async () => {
    const request = vi.mocked(clusterRequest).mockResolvedValue({ gitVersion: 'v1.32.0' });
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get');
    visibilityState.mockReturnValue('visible');

    renderHook(() => useClustersVersion([{ name: 'cluster' }] as Cluster[]), {
      wrapper,
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    visibilityState.mockReturnValue('hidden');
    act(() => window.dispatchEvent(new Event('visibilitychange')));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(request).toHaveBeenCalledTimes(1);

    visibilityState.mockReturnValue('visible');
    act(() => window.dispatchEvent(new Event('visibilitychange')));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  });
});

const notNamespacedClasses = [
  'CertificateSigningRequest',
  'ClusterRole',
  'ClusterTrustBundle',
  'ClusterRoleBinding',
  'CustomResourceDefinition',
  'DeviceClass',
  'GatewayClass',
  'IngressClass',
  'MutatingAdmissionPolicy',
  'MutatingAdmissionPolicyBinding',
  'Namespace',
  'Node',
  'PersistentVolume',
  'PriorityClass',
  'ResourceSlice',
  'RuntimeClass',
  'StorageClass',
  'VolumeAttributesClass',
];

const namespacedClasses = [
  'CompositePodGroup',
  'ConfigMap',
  'ControllerRevision',
  'CronJob',
  'DaemonSet',
  'Deployment',
  'Endpoint',
  'Endpoints',
  'EndpointSlice',
  'GRPCRoute',
  'Gateway',
  'HorizontalPodAutoscaler',
  'HTTPRoute',
  'Ingress',
  'Job',
  'JobSet',
  'LeaderWorkerSet',
  'Lease',
  'LimitRange',
  'NetworkPolicy',
  'Pod',
  'PodGroup',
  'ReplicaSet',
  'ResourceClaim',
  'ResourceClaimTemplate',
  'ResourceQuota',
  'Role',
  'RoleBinding',
  'Secret',
  'Service',
  'ServiceAccount',
  'StatefulSet',
  'TCPRoute',
  'UDPRoute',
  'PodDisruptionBudget',
  'PersistentVolumeClaim',
  'Workload',
];

describe('Test class namespaces', () => {
  const classCopy: Record<string, KubeObjectClass> = { ...ResourceClasses };
  namespacedClasses.forEach(cls => {
    test(`Check namespaced ${cls}`, () => {
      expect(classCopy[cls]).toBeDefined();
      expect(classCopy[cls].isNamespaced).toBe(true);
      delete classCopy[cls];
    });
  });

  notNamespacedClasses.forEach(cls => {
    test(`Check not namespaced ${cls}`, () => {
      expect(classCopy[cls]).toBeDefined();
      expect(classCopy[cls].isNamespaced).toBe(false);
      delete classCopy[cls];
    });
  });

  test('Check all classes', () => {
    expect(classCopy).toEqual({});
  });
});

/**
 * This is a function test for the Namespace class.
 * note: this test will not work correctly if used in its own environment (i.e. namespace.test.ts)
 */
describe('Namespace testing', () => {
  describe('test working isValidNamespaceFormat', () => {
    it('should return true for valid namespace', () => {
      expect(Namespace.isValidNamespaceFormat('valid-namespace')).toBe(true);
    });

    it('should return false for namespace longer than 63 characters', () => {
      const longNamespace = 'a'.repeat(64);
      expect(Namespace.isValidNamespaceFormat(longNamespace)).toBe(false);
    });

    it('should return false for namespace with invalid characters', () => {
      expect(Namespace.isValidNamespaceFormat('invalid_namespace')).toBe(false);
    });

    it('should return false for namespace with capital letters', () => {
      expect(Namespace.isValidNamespaceFormat('InvalidNamespace')).toBe(false);
    });

    it('should return false for empty namespace', () => {
      expect(Namespace.isValidNamespaceFormat('')).toBe(false);
    });
  });

  describe('test isProtected', () => {
    const makeNamespace = (name: string, labelName?: string) =>
      new Namespace({
        kind: 'Namespace',
        apiVersion: 'v1',
        metadata: {
          name,
          uid: `uid-${name}`,
          creationTimestamp: '',
          ...(labelName ? { labels: { 'kubernetes.io/metadata.name': labelName } } : {}),
        },
        status: { phase: 'Active' },
      });

    it.each(Namespace.PROTECTED_NAMESPACES)('should protect system namespace %s', name => {
      expect(makeNamespace(name).isProtected()).toBe(true);
    });

    it('should not protect a regular namespace', () => {
      expect(makeNamespace('my-app').isProtected()).toBe(false);
    });

    it('should match the kubernetes.io/metadata.name label over the object name', () => {
      // Label says kube-system even though metadata.name differs.
      expect(makeNamespace('renamed', 'kube-system').isProtected()).toBe(true);
      expect(makeNamespace('kube-system', 'my-app').isProtected()).toBe(false);
    });
  });
});

describe('getResourceClass', () => {
  it('returns null for a kind that has no registered class', () => {
    expect(getResourceClass('TotallyUnknownKind')).toBeNull();
  });

  it('returns the class unchanged when no apiVersion is given, even for a known kind', () => {
    expect(getResourceClass('Pod')).toBe(ResourceClasses.Pod);
  });

  it('matches a core-group (bare version) apiVersion against a class declaring "v1"', () => {
    expect(getResourceClass('Pod', 'v1')).toBe(ResourceClasses.Pod);
  });

  it('matches a grouped apiVersion against a class declaring the same group/version', () => {
    expect(getResourceClass('Deployment', 'apps/v1')).toBe(ResourceClasses.Deployment);
  });

  it('matches when the version differs but the group matches', () => {
    // PodDisruptionBudget is registered as policy/v1, but a CRD/older cluster
    // reporting policy/v1beta1 is still the same group and should match.
    expect(getResourceClass('PodDisruptionBudget', 'policy/v1beta1')).toBe(
      ResourceClasses.PodDisruptionBudget
    );
  });

  it('matches against any entry when the static apiVersion is an array', () => {
    expect(getResourceClass('Gateway', 'gateway.networking.k8s.io/v1beta1')).toBe(
      ResourceClasses.Gateway
    );
  });

  it('returns null when the kind matches but the group does not (issue #7321)', () => {
    // Reproduces the reported ambiguity: a CRD (e.g. Kueue's kueue.x-k8s.io/v1beta1
    // Workload) can share a kind name with a built-in resource registered under a
    // different group (here: PriorityClass under scheduling.k8s.io/v1). Only the
    // group match should resolve to the built-in class.
    expect(getResourceClass('PriorityClass', 'kueue.x-k8s.io/v1beta1')).toBeNull();
    expect(getResourceClass('PriorityClass', 'scheduling.k8s.io/v1')).toBe(
      ResourceClasses.PriorityClass
    );
  });

  it('returns null for inherited Object.prototype properties instead of throwing', () => {
    // `kind` can come straight off the wire (e.g. an ownerReference or an advanced-search
    // result). A kind like "constructor" or "toString" is not an own property of the
    // ResourceClasses map, but a plain `obj[kind]` lookup still finds it on the prototype
    // chain, so it must be rejected before any apiVersion handling touches it.
    expect(getResourceClass('constructor')).toBeNull();
    expect(getResourceClass('toString')).toBeNull();
    expect(() => getResourceClass('constructor', 'v1')).not.toThrow();
    expect(getResourceClass('constructor', 'v1')).toBeNull();
    expect(getResourceClass('hasOwnProperty', 'apps/v1')).toBeNull();
  });
});

describe('useClustersConf reactivity', () => {
  it('reflects same-name replacement, retains stateless precedence and does not expose mutable store objects', () => {
    store.dispatch(setConfig({ clusters: { sample: { name: 'sample', auth_type: '' } } }));
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    const { result, unmount } = renderHook(() => useClustersConf(), {
      wrapper: ({ children }) => createElement(Provider, { store, children }),
    });
    expect(result.current?.sample.auth_type).toBe('');
    act(() =>
      store.dispatch(
        setConfig({
          clusters: { sample: { name: 'sample', auth_type: 'oidc' } },
        })
      )
    );
    expect(result.current?.sample.auth_type).toBe('oidc');
    act(() =>
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            sample: {
              name: 'sample',
              auth_type: '',
              server: 'https://imported',
            },
          },
        })
      )
    );
    expect(result.current?.sample.server).toBe('https://imported');
    result.current!.sample.server = 'local-mutation';
    expect(store.getState().config.statelessClusters?.sample.server).toBe('https://imported');
    act(() => store.dispatch(setConfig({ clusters: null })));
    expect(result.current).toBeNull();
    unmount();
  });
});
