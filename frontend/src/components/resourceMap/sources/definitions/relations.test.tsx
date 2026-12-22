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

import { configureStore } from '@reduxjs/toolkit';
import { renderHook } from '@testing-library/react';
import React from 'react';
import App from '../../../../App';
import ClusterRole from '../../../../lib/k8s/clusterRole';
import ClusterRoleBinding from '../../../../lib/k8s/clusterRoleBinding';
import CompositePodGroup from '../../../../lib/k8s/compositePodGroup';
import ConfigMap from '../../../../lib/k8s/configMap';
import CRD from '../../../../lib/k8s/crd';
import CronJob from '../../../../lib/k8s/cronJob';
import DaemonSet from '../../../../lib/k8s/daemonSet';
import Deployment from '../../../../lib/k8s/deployment';
import DeviceClass from '../../../../lib/k8s/deviceClass';
import Endpoints from '../../../../lib/k8s/endpoints';
import EndpointSlice from '../../../../lib/k8s/endpointSlices';
import Gateway from '../../../../lib/k8s/gateway';
import GatewayClass from '../../../../lib/k8s/gatewayClass';
import HPA from '../../../../lib/k8s/hpa';
import HTTPRoute from '../../../../lib/k8s/httpRoute';
import Ingress from '../../../../lib/k8s/ingress';
import Job from '../../../../lib/k8s/job';
import JobSet from '../../../../lib/k8s/jobSet';
import { KubeObject, KubeObjectClass } from '../../../../lib/k8s/KubeObject';
import LeaderWorkerSet, { LEADER_WORKER_SET_NAME_LABEL } from '../../../../lib/k8s/leaderWorkerSet';
import MutatingWebhookConfiguration from '../../../../lib/k8s/mutatingWebhookConfiguration';
import NetworkPolicy from '../../../../lib/k8s/networkpolicy';
import PersistentVolumeClaim from '../../../../lib/k8s/persistentVolumeClaim';
import Pod from '../../../../lib/k8s/pod';
import PodGroup from '../../../../lib/k8s/podGroup';
import ReplicaSet from '../../../../lib/k8s/replicaSet';
import ResourceClaim from '../../../../lib/k8s/resourceClaim';
import ResourceClaimTemplate from '../../../../lib/k8s/resourceClaimTemplate';
import Role from '../../../../lib/k8s/role';
import RoleBinding from '../../../../lib/k8s/roleBinding';
import SchedulingWorkload from '../../../../lib/k8s/schedulingWorkload';
import Secret from '../../../../lib/k8s/secret';
import Service from '../../../../lib/k8s/service';
import ServiceAccount from '../../../../lib/k8s/serviceAccount';
import StatefulSet from '../../../../lib/k8s/statefulSet';
import TCPRoute from '../../../../lib/k8s/tcpRoute';
import UDPRoute from '../../../../lib/k8s/udpRoute';
import ValidatingWebhookConfiguration from '../../../../lib/k8s/validatingWebhookConfiguration';
import { useNamespaces } from '../../../../redux/filterSlice';
import reducers from '../../../../redux/reducers/reducers';
import { TestContext } from '../../../../test';
import { GraphNode, Relation } from '../../graph/graphModel';
import { addRelation } from '../../graphViewSlice';
import { makeKubeSourceId } from './graphDefinitionUtils';
import {
  BUILT_IN_RELATION_IDS,
  matchesLabels,
  matchesLabelSelector,
  useGetAllRelations,
} from './relations';

vi.mock('../../../../redux/filterSlice', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useNamespaces: vi.fn(),
}));

// Initialize the complete Kubernetes class registry before loading relation definitions.
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const node = (kubeObject: KubeObject): GraphNode => ({
  id: kubeObject.metadata.uid,
  kubeObject,
});

const relationFor = (relations: Relation[], from: KubeObjectClass, to?: KubeObjectClass) => {
  const fromSource = makeKubeSourceId(from);
  const toSource = to ? makeKubeSourceId(to) : undefined;
  return relations.find(
    relation => relation.fromSource === fromSource && relation.toSource === toSource
  )!;
};

const renderUseGetAllRelations = () =>
  renderHook(() => useGetAllRelations(), { wrapper: TestContext });

const relationById = (relations: Relation[], id: string) => {
  const relation = relations.find(relation => relation.id === id);
  expect(relation, `relation ${id} should be registered`).toBeDefined();
  return relation!;
};

const pod = (
  metadata: Record<string, any>,
  spec: Record<string, any> = {},
  cluster = 'cluster-a'
) =>
  new Pod(
    {
      metadata,
      spec: { containers: [], nodeName: '', ...spec },
      status: {},
    } as any,
    cluster
  );

const service = (
  metadata: Record<string, any>,
  selector: Record<string, string>,
  cluster = 'cluster-a'
) => new Service({ metadata, spec: { selector, ports: [] }, status: {} } as any, cluster);

type L4RouteClass = typeof HTTPRoute | typeof TCPRoute | typeof UDPRoute;

const l4Route = (
  RouteClass: L4RouteClass,
  metadata: Record<string, any>,
  spec: Record<string, any>,
  cluster = 'cluster-a'
) => new RouteClass({ metadata, spec, status: {} } as any, cluster);

const gateway = (metadata: Record<string, any>, cluster = 'cluster-a') =>
  new Gateway({ metadata, spec: { gatewayClassName: 'example' }, status: {} } as any, cluster);

const podGroup = (
  metadata: Record<string, any>,
  spec: Record<string, any> = {},
  cluster = 'cluster-a'
) =>
  new PodGroup(
    { metadata, spec: { schedulingPolicy: { basic: {} }, ...spec }, status: {} } as any,
    cluster
  );

const compositePodGroup = (
  metadata: Record<string, any>,
  spec: Record<string, any> = {},
  cluster = 'cluster-a'
) =>
  new CompositePodGroup(
    {
      apiVersion: 'scheduling.k8s.io/v1alpha3',
      kind: 'CompositePodGroup',
      metadata,
      spec: { schedulingPolicy: { gang: { minGroupCount: 2 } }, ...spec },
      status: {},
    } as any,
    cluster
  );

const schedulingWorkload = (metadata: Record<string, any>, cluster = 'cluster-a') =>
  new SchedulingWorkload({ metadata, spec: { podGroupTemplates: [] } } as any, cluster);

const clusterRole = (metadata: Record<string, any>, cluster = 'cluster-a') =>
  new ClusterRole({ metadata, rules: [] } as any, cluster);

const clusterRoleBinding = (
  metadata: Record<string, any>,
  roleRef: Record<string, any>,
  subjects?: Record<string, any>[],
  cluster = 'cluster-a'
) => new ClusterRoleBinding({ metadata, roleRef, subjects } as any, cluster);

const serviceAccount = (metadata: Record<string, any>, cluster = 'cluster-a') =>
  new ServiceAccount({ metadata } as any, cluster);

const role = (metadata: Record<string, any>, cluster = 'cluster-a') =>
  new Role({ metadata, rules: [] } as any, cluster);

const roleBinding = (
  metadata: Record<string, any>,
  roleRef: Record<string, any>,
  subjects?: Record<string, any>[],
  cluster = 'cluster-a'
) => new RoleBinding({ metadata, roleRef, subjects } as any, cluster);

describe('KubeObject class matching', () => {
  it('does not match a generic plugin object to a typed resource class', () => {
    const resource = new KubeObject({
      kind: 'PluginResource',
      metadata: { uid: 'plugin-resource' },
    } as any);

    expect(Pod.isClassOf(resource)).toBe(false);
  });
});

describe('matchesLabels', () => {
  it('matches every requested label and rejects missing or different labels', () => {
    const item = pod({ uid: 'pod', labels: { app: 'web', tier: 'frontend' } });

    expect(matchesLabels({ app: 'web' }, item)).toBe(true);
    expect(matchesLabels({ app: 'web', tier: 'frontend' }, item)).toBe(true);
    expect(matchesLabels({ app: 'api' }, item)).toBe(false);
    expect(matchesLabels({ missing: 'value' }, item)).toBe(false);
    expect(matchesLabels({ app: 'web' }, pod({ uid: 'unlabelled' }))).toBeFalsy();
    expect(matchesLabels(undefined as any, item)).toBeFalsy();
  });
});

describe('matchesLabelSelector', () => {
  const web = pod({ uid: 'web', labels: { app: 'web', tier: 'frontend' } });
  const db = pod({ uid: 'db', labels: { app: 'db', tier: 'frontend' } });
  const unlabelled = pod({ uid: 'unlabelled' });

  it('selects every item with an empty selector', () => {
    expect(matchesLabelSelector({}, web)).toBe(true);
    expect(matchesLabelSelector({}, unlabelled)).toBe(true);
    expect(matchesLabelSelector(undefined, web)).toBe(false);
  });

  it('applies matchExpressions together with matchLabels', () => {
    const appIn = { matchExpressions: [{ key: 'app', operator: 'In', values: ['web'] }] };
    expect(matchesLabelSelector(appIn, web)).toBe(true);
    expect(matchesLabelSelector(appIn, db)).toBe(false);
    expect(matchesLabelSelector(appIn, unlabelled)).toBe(false);

    const tierNotDb = {
      matchLabels: { tier: 'frontend' },
      matchExpressions: [{ key: 'app', operator: 'NotIn', values: ['db'] }],
    };
    expect(matchesLabelSelector(tierNotDb, web)).toBe(true);
    expect(matchesLabelSelector(tierNotDb, db)).toBe(false);
  });

  it('rejects items whose labels differ from matchLabels, and unknown operators', () => {
    const labelled = new KubeObject(
      { metadata: { uid: 'labelled', labels: { app: 'web' } } } as any,
      'cluster-a'
    );

    expect(matchesLabelSelector({ matchLabels: { app: 'api' } }, labelled)).toBe(false);
    expect(
      matchesLabelSelector(
        { matchExpressions: [{ key: 'app', operator: 'Matches' as any, values: ['web'] }] },
        labelled
      )
    ).toBe(false);
  });

  it('supports Exists, DoesNotExist and NotIn on missing labels', () => {
    const exists = { matchExpressions: [{ key: 'app', operator: 'Exists', values: [] }] };
    const doesNotExist = {
      matchExpressions: [{ key: 'app', operator: 'DoesNotExist', values: [] }],
    };
    const notIn = { matchExpressions: [{ key: 'app', operator: 'NotIn', values: ['db'] }] };

    expect(matchesLabelSelector(exists, web)).toBe(true);
    expect(matchesLabelSelector(exists, unlabelled)).toBe(false);
    expect(matchesLabelSelector(doesNotExist, web)).toBe(false);
    expect(matchesLabelSelector(doesNotExist, unlabelled)).toBe(true);
    expect(matchesLabelSelector(notIn, unlabelled)).toBe(true);
  });
});

describe('useGetAllRelations', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
  });

  afterEach(() => vi.restoreAllMocks());

  it('gates selector relations by cluster and namespace', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationFor(result.current, Service, Pod);
    const matchingService = service(
      { uid: 'service', name: 'service', namespace: 'namespace-a' },
      { app: 'web' }
    );
    const matchingPod = pod({
      uid: 'pod',
      name: 'pod',
      namespace: 'namespace-a',
      labels: { app: 'web' },
    });

    expect(relation.predicate(node(matchingService), node(matchingPod))).toBe(true);
    expect(
      relation.predicate(
        node(matchingService),
        node(pod({ ...matchingPod.metadata, namespace: 'namespace-b' }))
      )
    ).toBe(false);
    expect(
      relation.predicate(
        node(matchingService),
        node(pod({ ...matchingPod.metadata }, {}, 'cluster-b'))
      )
    ).toBe(false);
    expect(
      relation.predicate(
        node(matchingService),
        node(pod({ ...matchingPod.metadata, labels: { app: 'api' } }))
      )
    ).toBe(false);
    expect(
      relation.predicate(
        node(service({ uid: 'cluster-service', name: 'service' }, { app: 'web' })),
        node(pod({ uid: 'cluster-pod', name: 'pod', labels: { app: 'web' } }))
      )
    ).toBe(true);
  });

  it('links NetworkPolicies to the Pods selected by their podSelector', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'networkpolicy-pod');
    const policy = (podSelector: Record<string, any>) =>
      new NetworkPolicy(
        {
          metadata: { uid: 'np', name: 'np', namespace: 'namespace-a' },
          spec: { podSelector, policyTypes: [] },
        } as any,
        'cluster-a'
      );
    const webPod = pod({
      uid: 'web',
      name: 'web',
      namespace: 'namespace-a',
      labels: { app: 'web' },
    });
    const dbPod = pod({ uid: 'db', name: 'db', namespace: 'namespace-a', labels: { app: 'db' } });
    const bare = pod({ uid: 'bare', name: 'bare', namespace: 'namespace-a' });
    const appIn = policy({ matchExpressions: [{ key: 'app', operator: 'In', values: ['web'] }] });

    expect(relation.predicate(node(appIn), node(webPod))).toBe(true);
    expect(relation.predicate(node(appIn), node(dbPod))).toBe(false);
    expect(relation.predicate(node(policy({})), node(bare))).toBe(true);
  });

  it('links cluster role bindings to their cluster role and service account subjects', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const binding = clusterRoleBinding(
      { uid: 'binding', name: 'read-everything' },
      { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'view' },
      [{ kind: 'ServiceAccount', name: 'reader', namespace: 'namespace-a' }]
    );

    const toClusterRole = relationById(result.current, 'clusterrolebinding-clusterrole');
    expect(
      toClusterRole.predicate(node(binding), node(clusterRole({ uid: 'view', name: 'view' })))
    ).toBe(true);
    expect(
      toClusterRole.predicate(node(binding), node(clusterRole({ uid: 'edit', name: 'edit' })))
    ).toBe(false);
    expect(
      toClusterRole.predicate(
        node(binding),
        node(clusterRole({ uid: 'view', name: 'view' }, 'cluster-b'))
      )
    ).toBe(false);

    const toServiceAccount = relationById(result.current, 'clusterrolebinding-sa');
    const reader = { uid: 'reader', name: 'reader', namespace: 'namespace-a' };
    expect(toServiceAccount.predicate(node(binding), node(serviceAccount(reader)))).toBe(true);
    // The binding names one namespace, so an account of the same name elsewhere is
    // a different subject. Cluster scoped bindings are not covered by the shared
    // namespace check in makeRelation.
    expect(
      toServiceAccount.predicate(
        node(binding),
        node(serviceAccount({ ...reader, uid: 'other', namespace: 'namespace-b' }))
      )
    ).toBe(false);
    expect(
      toServiceAccount.predicate(
        node(
          clusterRoleBinding({ uid: 'empty', name: 'empty' }, { kind: 'ClusterRole', name: 'view' })
        ),
        node(serviceAccount(reader))
      )
    ).toBe(false);
  });

  it('routes a role binding to the kind its roleRef names', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const toRole = relationById(result.current, 'rolebinding-role');
    const toClusterRole = relationById(result.current, 'rolebinding-clusterrole');
    const namespacedRole = role({ uid: 'role', name: 'view', namespace: 'namespace-a' });
    const sharedNameClusterRole = clusterRole({ uid: 'cluster-role', name: 'view' });
    const bindingTo = (kind: string) =>
      roleBinding(
        { uid: 'binding', name: 'readers', namespace: 'namespace-a' },
        { kind, name: 'view' }
      );

    // Granting the built-in view ClusterRole inside one namespace must reach the
    // ClusterRole and leave the same-named Role alone.
    expect(
      toClusterRole.predicate(node(bindingTo('ClusterRole')), node(sharedNameClusterRole))
    ).toBe(true);
    expect(toRole.predicate(node(bindingTo('ClusterRole')), node(namespacedRole))).toBe(false);

    expect(toRole.predicate(node(bindingTo('Role')), node(namespacedRole))).toBe(true);
    expect(toClusterRole.predicate(node(bindingTo('Role')), node(sharedNameClusterRole))).toBe(
      false
    );

    // A ClusterRole is cluster scoped, so a binding in any namespace can reach it.
    expect(
      toClusterRole.predicate(
        node(
          roleBinding(
            { uid: 'other', name: 'readers', namespace: 'namespace-b' },
            { kind: 'ClusterRole', name: 'view' }
          )
        ),
        node(sharedNameClusterRole)
      )
    ).toBe(true);
    expect(
      toClusterRole.predicate(
        node(bindingTo('ClusterRole')),
        node(clusterRole({ uid: 'cluster-role', name: 'view' }, 'cluster-b'))
      )
    ).toBe(false);
  });

  it('reserves the cluster scoped RBAC relation IDs against plugin registrations', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const expectedIds = [
      'rolebinding-clusterrole',
      'clusterrolebinding-clusterrole',
      'clusterrolebinding-sa',
    ];

    expect(result.current.map(relation => relation.id)).toEqual(
      expect.arrayContaining(expectedIds)
    );
    expect(BUILT_IN_RELATION_IDS).toEqual(expect.arrayContaining(expectedIds));
  });

  it.each([
    ['HTTPRoute', HTTPRoute, 'httproute-gateway'],
    ['TCPRoute', TCPRoute, 'tcproute-gateway'],
    ['UDPRoute', UDPRoute, 'udproute-gateway'],
  ] as const)(
    'matches %s parent references by resolved identity and cluster',
    (_kind, RouteClass, relationId) => {
      vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
      const { result } = renderUseGetAllRelations();
      const relation = relationById(result.current, relationId);
      const target = gateway({ uid: 'gateway', name: 'edge', namespace: 'routes' });
      const routeWithParent = (parentRef: Record<string, any>, cluster = 'cluster-a') =>
        l4Route(
          RouteClass,
          { uid: 'route', name: 'route', namespace: 'routes' },
          { parentRefs: [parentRef], rules: [] },
          cluster
        );

      expect(relation.predicate(node(routeWithParent({ name: 'edge' })), node(target))).toBe(true);
      expect(
        relation.predicate(
          node(
            routeWithParent({
              group: 'gateway.networking.k8s.io',
              kind: 'Gateway',
              name: 'edge',
              namespace: 'routes',
            })
          ),
          node(target)
        )
      ).toBe(true);
      expect(
        relation.predicate(
          node(routeWithParent({ group: 'example.io', name: 'edge' })),
          node(target)
        )
      ).toBe(false);
      expect(
        relation.predicate(node(routeWithParent({ kind: 'Service', name: 'edge' })), node(target))
      ).toBe(false);
      expect(relation.predicate(node(routeWithParent({ name: 'other' })), node(target))).toBe(
        false
      );
      expect(
        relation.predicate(
          node(routeWithParent({ name: 'edge', namespace: 'other' })),
          node(target)
        )
      ).toBe(false);
      expect(
        relation.predicate(node(routeWithParent({ name: 'edge' }, 'cluster-b')), node(target))
      ).toBe(false);

      const crossNamespaceTarget = gateway({
        uid: 'shared-gateway',
        name: 'shared',
        namespace: 'gateways',
      });
      expect(
        relation.predicate(
          node(routeWithParent({ name: 'shared', namespace: 'gateways' })),
          node(crossNamespaceTarget)
        )
      ).toBe(true);
    }
  );

  it.each([
    ['HTTPRoute', HTTPRoute, 'httproute-service'],
    ['TCPRoute', TCPRoute, 'tcproute-service'],
    ['UDPRoute', UDPRoute, 'udproute-service'],
  ] as const)(
    'matches %s backend references by resolved identity and cluster',
    (_kind, RouteClass, relationId) => {
      vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
      const { result } = renderUseGetAllRelations();
      const relation = relationById(result.current, relationId);
      const target = service(
        { uid: 'service', name: 'echo', namespace: 'routes' },
        {},
        'cluster-a'
      );
      const routeWithBackend = (backendRef: Record<string, any>, cluster = 'cluster-a') =>
        l4Route(
          RouteClass,
          { uid: 'route', name: 'route', namespace: 'routes' },
          { parentRefs: [], rules: [{ backendRefs: [backendRef] }] },
          cluster
        );

      expect(relation.predicate(node(routeWithBackend({ name: 'echo' })), node(target))).toBe(true);
      expect(
        relation.predicate(
          node(
            routeWithBackend({
              group: '',
              kind: 'Service',
              name: 'echo',
              namespace: 'routes',
            })
          ),
          node(target)
        )
      ).toBe(true);
      expect(
        relation.predicate(
          node(routeWithBackend({ group: 'example.io', name: 'echo' })),
          node(target)
        )
      ).toBe(false);
      expect(
        relation.predicate(node(routeWithBackend({ kind: 'Backend', name: 'echo' })), node(target))
      ).toBe(false);
      expect(relation.predicate(node(routeWithBackend({ name: 'other' })), node(target))).toBe(
        false
      );
      expect(
        relation.predicate(
          node(routeWithBackend({ name: 'echo', namespace: 'other' })),
          node(target)
        )
      ).toBe(false);
      expect(
        relation.predicate(node(routeWithBackend({ name: 'echo' }, 'cluster-b')), node(target))
      ).toBe(false);

      const crossNamespaceTarget = service(
        { uid: 'shared-service', name: 'shared', namespace: 'backends' },
        {}
      );
      expect(
        relation.predicate(
          node(routeWithBackend({ name: 'shared', namespace: 'backends' })),
          node(crossNamespaceTarget)
        )
      ).toBe(true);
    }
  );

  it('registers the four stable L4 relation IDs', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const expectedIds = [
      'tcproute-gateway',
      'tcproute-service',
      'udproute-gateway',
      'udproute-service',
    ];

    expect(result.current.map(relation => relation.id)).toEqual(
      expect.arrayContaining(expectedIds)
    );
    expect(BUILT_IN_RELATION_IDS).toEqual(expect.arrayContaining(expectedIds));
  });

  it('registers the scheduling relation IDs as built-in', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const expectedIds = ['podgroup-workload', 'pod-podgroup'];

    expect(result.current.map(relation => relation.id)).toEqual(
      expect.arrayContaining(expectedIds)
    );
    expect(BUILT_IN_RELATION_IDS).toEqual(expect.arrayContaining(expectedIds));
  });

  it('exercises volume, environment, and projected-secret predicates', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({
      items: [],
    } as unknown as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const configMapRelation = relationFor(result.current, Pod, ConfigMap);
    const secretRelation = relationFor(result.current, Pod, Secret);
    const configMap = new ConfigMap(
      { metadata: { uid: 'config', name: 'settings', namespace: 'namespace-a' } } as any,
      'cluster-a'
    );
    const secret = new Secret(
      { metadata: { uid: 'secret', name: 'credentials', namespace: 'namespace-a' } } as any,
      'cluster-a'
    );

    expect(
      configMapRelation.predicate(
        node(
          pod(
            { uid: 'pod-config', namespace: 'namespace-a' },
            { volumes: [{ name: 'config', configMap: { name: 'settings' } }] }
          )
        ),
        node(configMap)
      )
    ).toBe(true);
    expect(
      secretRelation.predicate(
        node(
          pod(
            { uid: 'pod-env', namespace: 'namespace-a' },
            {
              containers: [
                {
                  env: [{ valueFrom: { secretKeyRef: { name: 'credentials' } } }],
                },
              ],
            }
          )
        ),
        node(secret)
      )
    ).toBe(true);
    expect(
      secretRelation.predicate(
        node(
          pod(
            { uid: 'pod-projected', namespace: 'namespace-a' },
            {
              volumes: [
                {
                  name: 'projected',
                  projected: { sources: [{ secret: { name: 'credentials' } }] },
                },
              ],
            }
          )
        ),
        node(secret)
      )
    ).toBe(true);
    expect(
      secretRelation.predicate(
        node(pod({ uid: 'pod-empty', namespace: 'namespace-a' })),
        node(secret)
      )
    ).toBe(false);
  });

  it('links StatefulSets to the ServiceAccount they use', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'sa-statefulset');
    const serviceAccount = (name: string) =>
      new ServiceAccount(
        { metadata: { uid: `sa-${name}`, name, namespace: 'namespace-a' } } as any,
        'cluster-a'
      );
    const statefulSet = (namespace: string, serviceAccountName?: string) =>
      new StatefulSet(
        {
          metadata: { uid: 'statefulset', name: 'db', namespace },
          spec: { template: { spec: { serviceAccountName, containers: [] } } },
          status: {},
        } as any,
        'cluster-a'
      );

    expect(BUILT_IN_RELATION_IDS).toContain('sa-statefulset');
    expect(
      relation.predicate(node(serviceAccount('db-sa')), node(statefulSet('namespace-a', 'db-sa')))
    ).toBe(true);
    expect(
      relation.predicate(node(serviceAccount('db-sa')), node(statefulSet('namespace-a', 'other')))
    ).toBe(false);
    expect(
      relation.predicate(node(serviceAccount('db-sa')), node(statefulSet('namespace-b', 'db-sa')))
    ).toBe(false);
    expect(
      relation.predicate(node(serviceAccount('default')), node(statefulSet('namespace-a')))
    ).toBe(true);
  });

  it('matches and rejects Kubernetes owner references', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationFor(result.current, Pod);
    const owner = new KubeObject({ metadata: { uid: 'owner' } } as any, 'cluster-a');

    expect(
      relation.predicate(
        node(pod({ uid: 'child', ownerReferences: [{ uid: 'owner' }] })),
        node(owner)
      )
    ).toBe(true);
    expect(relation.predicate(node(pod({ uid: 'orphan' })), node(owner))).toBe(false);
  });

  it('adds reversed owner relations for discovered custom resources', () => {
    let crds: CRD[] | null = null;
    class CustomResource extends KubeObject {
      static kind = 'Widget';
      static apiName = 'widgets';
      static apiVersion = 'example.io/v1';
      static isNamespaced = true;
    }
    const customResourceDefinition = {
      makeCRClass: () => CustomResource,
      makeCRClassOrNull: () => CustomResource,
    } as unknown as CRD;
    vi.spyOn(CRD, 'useList').mockImplementation(
      () => ({ items: crds } as ReturnType<typeof CRD.useList>)
    );
    const { result, rerender } = renderUseGetAllRelations();
    // The map lists custom resources under `crd-<group>/<kind>`, and kinds it already
    // shows as built-ins (such as Gateway) under `<group>/<kind>`.
    const sourceIds = ['crd-example.io/Widget', 'example.io/Widget'];

    expect(result.current.some(relation => sourceIds.includes(relation.fromSource))).toBe(false);

    crds = [customResourceDefinition];
    rerender();

    const customResource = new CustomResource({ metadata: { uid: 'widget' } } as any, 'cluster-a');
    const child = new KubeObject(
      { metadata: { uid: 'child', ownerReferences: [{ uid: 'widget' }] } } as any,
      'cluster-a'
    );
    const other = new KubeObject({ metadata: { uid: 'other' } } as any, 'cluster-a');
    const nodesByUid = new Map(
      [customResource, child, other].map(object => [object.metadata.uid, node(object)])
    );

    for (const sourceId of sourceIds) {
      const relation = result.current.find(relation => relation.fromSource === sourceId);
      expect(relation, `owner relation from ${sourceId}`).toBeDefined();
      expect(relation!.buildEdgesWithIndex!([node(customResource)], nodesByUid)).toEqual([
        { id: 'widget-child', source: 'widget', target: 'child' },
      ]);
    }
  });

  it('links pod groups to the workload they were templated from', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'podgroup-workload');
    const workload = schedulingWorkload({
      uid: 'workload',
      name: 'training',
      namespace: 'namespace-a',
    });
    const groupOf = (spec: Record<string, any>, cluster = 'cluster-a') =>
      podGroup({ uid: 'group', name: 'group', namespace: 'namespace-a' }, spec, cluster);

    expect(
      relation.predicate(
        node(groupOf({ workloadRef: { workloadName: 'training', templateName: 'workers' } })),
        node(workload)
      )
    ).toBe(true);

    expect(
      relation.predicate(
        node(
          groupOf({
            podGroupTemplateRef: {
              workload: { workloadName: 'training', podGroupTemplateName: 'workers' },
            },
          })
        ),
        node(workload)
      )
    ).toBe(true);

    expect(
      relation.predicate(
        node(groupOf({ workloadRef: { workloadName: 'other', templateName: 'workers' } })),
        node(workload)
      )
    ).toBe(false);

    expect(relation.predicate(node(groupOf({})), node(workload))).toBe(false);

    expect(
      relation.predicate(
        node(
          groupOf(
            { workloadRef: { workloadName: 'training', templateName: 'workers' } },
            'cluster-b'
          )
        ),
        node(workload)
      )
    ).toBe(false);

    expect(
      relation.predicate(
        node(groupOf({ workloadRef: { workloadName: 'training', templateName: 'workers' } })),
        node(
          schedulingWorkload({
            uid: 'other-namespace',
            name: 'training',
            namespace: 'namespace-b',
          })
        )
      )
    ).toBe(false);
  });

  it('links pods to their scheduling group', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'pod-podgroup');
    const group = podGroup({ uid: 'group', name: 'workers', namespace: 'namespace-a' });
    const podIn = (podGroupName?: string, cluster = 'cluster-a') =>
      pod(
        { uid: 'pod', name: 'pod', namespace: 'namespace-a' },
        podGroupName ? { schedulingGroup: { podGroupName } } : {},
        cluster
      );

    expect(relation.predicate(node(podIn('workers')), node(group))).toBe(true);
    expect(relation.predicate(node(podIn('leaders')), node(group))).toBe(false);
    expect(relation.predicate(node(podIn()), node(group))).toBe(false);
    expect(relation.predicate(node(podIn('workers', 'cluster-b')), node(group))).toBe(false);
  });

  it('links a root composite group to its workload and nests the children', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const toWorkload = relationById(result.current, 'compositepodgroup-workload');
    const toParent = relationById(result.current, 'compositepodgroup-parent');
    const workload = schedulingWorkload({
      uid: 'workload',
      name: 'llm-serving',
      namespace: 'namespace-a',
    });
    const root = compositePodGroup(
      { uid: 'root', name: 'serving', namespace: 'namespace-a' },
      { workloadRef: { workloadName: 'llm-serving', templateName: 'serving' } }
    );
    const child = compositePodGroup(
      { uid: 'child', name: 'prefill', namespace: 'namespace-a' },
      {
        workloadRef: { workloadName: 'llm-serving', templateName: 'prefill' },
        parentCompositePodGroupName: 'serving',
      }
    );

    expect(toWorkload.predicate(node(root), node(workload))).toBe(true);
    expect(toWorkload.predicate(node(child), node(workload))).toBe(false);
    expect(toParent.predicate(node(child), node(root))).toBe(true);
    expect(toParent.predicate(node(root), node(root))).toBe(false);
  });

  it('links pod groups to their composite parent instead of straight to the workload', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const toComposite = relationById(result.current, 'podgroup-compositepodgroup');
    const toWorkload = relationById(result.current, 'podgroup-workload');
    const composite = compositePodGroup({
      uid: 'composite',
      name: 'prefill',
      namespace: 'namespace-a',
    });
    const workload = schedulingWorkload({
      uid: 'workload',
      name: 'llm-serving',
      namespace: 'namespace-a',
    });
    const nested = podGroup(
      { uid: 'nested', name: 'prefill-0', namespace: 'namespace-a' },
      {
        workloadRef: { workloadName: 'llm-serving', templateName: 'prefill' },
        parentCompositePodGroupName: 'prefill',
      }
    );
    const flat = podGroup(
      { uid: 'flat', name: 'workers', namespace: 'namespace-a' },
      { workloadRef: { workloadName: 'llm-serving', templateName: 'workers' } }
    );

    expect(toComposite.predicate(node(nested), node(composite))).toBe(true);
    expect(toWorkload.predicate(node(nested), node(workload))).toBe(false);
    expect(toWorkload.predicate(node(flat), node(workload))).toBe(true);
  });

  it('marks pvc-pod edges as nonGroupingSide for RWX PVCs only', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'pvc-pod');
    const matchingPod = pod({ uid: 'pod', name: 'pod', namespace: 'namespace-a' }, {}, 'cluster-a');

    const pvc = (accessModes: string[]) =>
      new PersistentVolumeClaim(
        {
          metadata: { uid: 'pvc', name: 'pvc', namespace: 'namespace-a' },
          spec: { accessModes, resources: { requests: {} } },
        } as any,
        'cluster-a'
      );

    expect(relation.edgeAttributes?.(node(pvc(['ReadWriteMany'])), node(matchingPod))).toEqual({
      nonGroupingSide: 'source',
    });
    expect(relation.edgeAttributes?.(node(pvc(['ReadWriteOnce'])), node(matchingPod))).toEqual({});
  });
});

describe('DRA relations', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
  });

  afterEach(() => vi.restoreAllMocks());

  const ids = [
    'pod-resourceclaim',
    'pod-resourceclaimtemplate',
    'resourceclaim-deviceclass',
    'resourceclaimtemplate-deviceclass',
  ];

  const draPod = pod(
    { uid: 'trainer', name: 'trainer', namespace: 'namespace-a' },
    {
      resourceClaims: [
        { name: 'shared', resourceClaimName: 'shared-gpu' },
        { name: 'gpu', resourceClaimTemplateName: 'single-gpu' },
        { name: 'scratch', resourceClaimTemplateName: 'scratch-nvme' },
      ],
    }
  );
  draPod.jsonData.status = {
    ...draPod.jsonData.status,
    resourceClaimStatuses: [{ name: 'gpu', resourceClaimName: 'trainer-gpu-x7k2q' }],
  };

  const devices = (deviceClassNames: string[]) => ({
    devices: {
      requests: [
        { name: 'gpu', exactly: { deviceClassName: deviceClassNames[0] } },
        {
          name: 'fallback',
          firstAvailable: deviceClassNames
            .slice(1)
            .map((deviceClassName, index) => ({ name: `alt-${index}`, deviceClassName })),
        },
      ],
    },
  });

  const claim = (
    name: string,
    { namespace = 'namespace-a', cluster = 'cluster-a', classes = ['gpu.example.com'] } = {}
  ) =>
    new ResourceClaim(
      {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'ResourceClaim',
        metadata: { uid: `${cluster}/${namespace}/${name}`, name, namespace },
        spec: devices(classes),
      } as any,
      cluster
    );

  const template = (name: string, classes = ['gpu.example.com']) =>
    new ResourceClaimTemplate(
      {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'ResourceClaimTemplate',
        metadata: { uid: `template/${name}`, name, namespace: 'namespace-a' },
        spec: { spec: devices(classes) },
      } as any,
      'cluster-a'
    );

  const deviceClass = (name: string, cluster = 'cluster-a') =>
    new DeviceClass(
      {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'DeviceClass',
        metadata: { uid: `${cluster}/${name}`, name },
        spec: {},
      } as any,
      cluster
    );

  const edgesOf = (id: string, from: KubeObject[], targets: KubeObject[]) => {
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, id);
    const nodesByUid = new Map(targets.map(target => [target.metadata.uid, node(target)]));
    const edges = relation.buildEdgesWithIndex!(from.map(node), nodesByUid);

    for (const source of from) {
      for (const target of targets) {
        const linked = edges.some(
          edge => edge.source === source.metadata.uid && edge.target === target.metadata.uid
        );
        expect(relation.predicate(node(source), node(target))).toBe(linked);
      }
    }
    return edges;
  };

  const targetsOf = (edges: { target: string }[]) => edges.map(edge => edge.target).sort();

  it('registers the DRA relation IDs as built-in', () => {
    const { result } = renderUseGetAllRelations();

    expect(result.current.map(relation => relation.id)).toEqual(expect.arrayContaining(ids));
    expect(BUILT_IN_RELATION_IDS).toEqual(expect.arrayContaining(ids));
  });

  it('links a Pod to the claims it names and to the claims made for it', () => {
    const edges = edgesOf(
      'pod-resourceclaim',
      [draPod],
      [
        claim('shared-gpu'),
        claim('trainer-gpu-x7k2q'),
        claim('shared-gpu', { namespace: 'namespace-b' }),
        claim('shared-gpu', { cluster: 'cluster-b' }),
        claim('unrelated'),
      ]
    );

    expect(targetsOf(edges)).toEqual([
      'cluster-a/namespace-a/shared-gpu',
      'cluster-a/namespace-a/trainer-gpu-x7k2q',
    ]);
  });

  it('links a Pod to the templates its claims come from', () => {
    const edges = edgesOf(
      'pod-resourceclaimtemplate',
      [draPod],
      [template('single-gpu'), template('scratch-nvme'), template('multiple-gpus')]
    );

    expect(targetsOf(edges)).toEqual(['template/scratch-nvme', 'template/single-gpu']);
    expect(edges.every(edge => edge.nonGroupingSide === 'target')).toBe(true);
  });

  it('links claims and templates to every device class they can use, once each', () => {
    const classes = ['big-gpu.example.com', 'gpu.example.com', 'big-gpu.example.com'];
    const targets = [
      deviceClass('big-gpu.example.com'),
      deviceClass('gpu.example.com'),
      deviceClass('gpu.example.com', 'cluster-b'),
      deviceClass('nvme.example.com'),
    ];
    const expected = ['cluster-a/big-gpu.example.com', 'cluster-a/gpu.example.com'];

    const claimEdges = edgesOf(
      'resourceclaim-deviceclass',
      [claim('fallback-gpu', { namespace: 'namespace-b', classes })],
      targets
    );
    const templateEdges = edgesOf(
      'resourceclaimtemplate-deviceclass',
      [template('prioritized-gpu', classes)],
      targets
    );

    expect(targetsOf(claimEdges)).toEqual(expected);
    expect(targetsOf(templateEdges)).toEqual(expected);
    expect(claimEdges.every(edge => edge.nonGroupingSide === 'target')).toBe(true);
    expect(templateEdges.every(edge => edge.nonGroupingSide === 'both')).toBe(true);
  });
});

describe('relation predicates', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
  });

  afterEach(() => vi.restoreAllMocks());

  const named = (name: string, extra: Record<string, any> = {}) => ({
    uid: name,
    name,
    namespace: 'namespace-a',
    ...extra,
  });
  const make = (cls: KubeObjectClass, json: Record<string, any>) =>
    new (cls as any)(json, 'cluster-a') as KubeObject;
  const podTemplate = (spec: Record<string, any>) => ({
    template: { spec: { containers: [], ...spec } },
  });
  const secretEnv = (name: string) => ({
    name: 'c',
    env: [{ name: 'TOKEN', valueFrom: { secretKeyRef: { name, key: 'token' } } }],
  });
  const webhooks = (service: string) => [
    { name: 'w', clientConfig: { service: { name: service, namespace: 'namespace-a' } } },
  ];

  // [relation id, source, a target the source refers to, a target it doesn't]
  it.each<[string, KubeObject, KubeObject, KubeObject]>([
    [
      'job-configmap',
      make(Job, {
        metadata: named('job'),
        spec: podTemplate({ volumes: [{ name: 'v', configMap: { name: 'settings' } }] }),
      }),
      make(ConfigMap, { metadata: named('settings') }),
      make(ConfigMap, { metadata: named('other') }),
    ],
    [
      'job-secret',
      make(Job, {
        metadata: named('job'),
        spec: podTemplate({ containers: [secretEnv('token')] }),
      }),
      make(Secret, { metadata: named('token') }),
      make(Secret, { metadata: named('other') }),
    ],
    [
      'hpa-deployment',
      make(HPA, {
        metadata: named('hpa'),
        spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' } },
      }),
      make(Deployment, { metadata: named('web'), spec: podTemplate({}) }),
      make(Deployment, { metadata: named('api'), spec: podTemplate({}) }),
    ],
    [
      'hpa-statefulset',
      make(HPA, {
        metadata: named('hpa'),
        spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'StatefulSet', name: 'db' } },
      }),
      make(StatefulSet, { metadata: named('db'), spec: podTemplate({}) }),
      make(StatefulSet, { metadata: named('cache'), spec: podTemplate({}) }),
    ],
    [
      'vwc-service',
      make(ValidatingWebhookConfiguration, {
        metadata: { uid: 'vwc', name: 'vwc' },
        webhooks: webhooks('hooks'),
      }),
      service(named('hooks'), {}),
      service(named('other'), {}),
    ],
    [
      'mwc-service',
      make(MutatingWebhookConfiguration, {
        metadata: { uid: 'mwc', name: 'mwc' },
        webhooks: webhooks('hooks'),
      }),
      service(named('hooks'), {}),
      service(named('other'), {}),
    ],
    [
      'endpoints-service',
      make(Endpoints, { metadata: named('web'), subsets: [] }),
      service(named('web'), {}),
      service(named('api'), {}),
    ],
    [
      'endpointslices-service',
      make(EndpointSlice, {
        metadata: named('web-abc12', { labels: { 'kubernetes.io/service-name': 'web' } }),
        endpoints: [],
        ports: [],
      }),
      service(named('web'), {}),
      service(named('api'), {}),
    ],
    [
      'ingress-service',
      make(Ingress, {
        metadata: named('ingress'),
        spec: {
          rules: [
            { host: 'example.com' },
            { http: { paths: [{ path: '/', backend: { service: { name: 'web' } } }] } },
          ],
        },
      }),
      service(named('web'), {}),
      service(named('api'), {}),
    ],
    [
      'ingress-secret',
      make(Ingress, {
        metadata: named('ingress'),
        spec: { rules: [], tls: [{ secretName: 'tls' }] },
      }),
      make(Secret, { metadata: named('tls') }),
      make(Secret, { metadata: named('other') }),
    ],
    [
      'rolebinding-sa',
      roleBinding(named('binding'), { kind: 'Role', name: 'reader' }, [
        { kind: 'User', name: 'alice' },
        { kind: 'ServiceAccount', name: 'bot' },
      ]),
      serviceAccount(named('bot')),
      // A user subject is not a service account, even with the same name.
      serviceAccount(named('alice')),
    ],
    [
      'sa-deployment',
      serviceAccount(named('default')),
      // A Deployment that names no service account runs as "default".
      make(Deployment, { metadata: named('web'), spec: podTemplate({}) }),
      make(Deployment, {
        metadata: named('api'),
        spec: podTemplate({ serviceAccountName: 'builder' }),
      }),
    ],
    [
      'sa-daemonset',
      serviceAccount(named('agent')),
      // Named apart from its service account, so the match comes from serviceAccountName.
      make(DaemonSet, {
        metadata: named('node-agent'),
        spec: podTemplate({ serviceAccountName: 'agent' }),
      }),
      make(DaemonSet, { metadata: named('logs'), spec: podTemplate({}) }),
    ],
    [
      'pvc-pod',
      new PersistentVolumeClaim(
        { metadata: named('data'), spec: { accessModes: ['ReadWriteOnce'] } } as any,
        'cluster-a'
      ),
      pod(named('db'), { volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'data' } }] }),
      pod(named('web')),
    ],
    [
      'job-cronjob',
      make(Job, {
        metadata: named('job', { ownerReferences: [{ uid: 'nightly' }] }),
        spec: podTemplate({}),
      }),
      make(CronJob, { metadata: named('nightly'), spec: {} }),
      make(CronJob, { metadata: named('weekly'), spec: {} }),
    ],
    [
      'job-jobset',
      make(Job, {
        metadata: named('job', { ownerReferences: [{ uid: 'train' }] }),
        spec: podTemplate({}),
      }),
      make(JobSet, { metadata: named('train'), spec: {} }),
      make(JobSet, { metadata: named('eval'), spec: {} }),
    ],
    [
      'statefulset-leaderworkerset',
      make(StatefulSet, {
        metadata: named('lws-0', { labels: { [LEADER_WORKER_SET_NAME_LABEL]: 'lws' } }),
        spec: podTemplate({}),
      }),
      make(LeaderWorkerSet, { metadata: named('lws'), spec: {} }),
      make(LeaderWorkerSet, { metadata: named('other'), spec: {} }),
    ],
    [
      'gateway-gatewayclass',
      gateway(named('gateway')),
      make(GatewayClass, { metadata: { uid: 'example', name: 'example' }, spec: {} }),
      make(GatewayClass, { metadata: { uid: 'other', name: 'other' }, spec: {} }),
    ],
  ])('%s links its source only to the target it refers to', (id, source, target, other) => {
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, id);

    // The map runs the predicate only on objects from these two sources.
    expect(relation.fromSource).toBe(makeKubeSourceId(source.constructor as KubeObjectClass));
    expect(relation.toSource).toBe(makeKubeSourceId(target.constructor as KubeObjectClass));
    expect(relation.predicate(node(source), node(target))).toBe(true);
    expect(relation.predicate(node(source), node(other))).toBe(false);
  });

  it('does not link an HPA to a StatefulSet named like the Deployment it scales', () => {
    const { result } = renderUseGetAllRelations();
    const relation = relationById(result.current, 'hpa-statefulset');
    const hpa = make(HPA, {
      metadata: named('hpa'),
      spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' } },
    });

    expect(
      relation.predicate(node(hpa), node(make(StatefulSet, { metadata: named('web'), spec: {} })))
    ).toBe(false);
  });

  it('builds owner edges from the index, skipping objects without a listed owner', () => {
    const { result } = renderUseGetAllRelations();
    const relation = relationFor(result.current, Pod);
    const owner = make(ReplicaSet, { metadata: named('owner'), spec: podTemplate({}) });
    const child = pod(named('child', { ownerReferences: [{ uid: 'owner' }] }));
    const orphan = pod(named('orphan'));
    const ownerGone = pod(named('owner-gone', { ownerReferences: [{ uid: 'deleted' }] }));
    const nodesByUid = new Map(
      [owner, child, orphan, ownerGone].map(object => [object.metadata.uid, node(object)])
    );

    expect(
      relation.buildEdgesWithIndex!([node(child), node(orphan), node(ownerGone)], nodesByUid)
    ).toEqual([{ id: 'child-owner', source: 'child', target: 'owner' }]);
  });
});

describe('custom resource owner relations', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
  });

  afterEach(() => vi.restoreAllMocks());

  class Widget extends KubeObject {
    static kind = 'Widget';
    static apiName = 'widgets';
    static apiVersion = 'example.io/v1';
    static isNamespaced = true;
  }

  const crd = (crClass: typeof Widget | null) =>
    ({ makeCRClass: () => crClass, makeCRClassOrNull: () => crClass } as unknown as CRD);

  it('matches dependents and skips owners without a uid or without dependents', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({
      items: [crd(Widget)],
    } as unknown as ReturnType<typeof CRD.useList>);
    const { result } = renderUseGetAllRelations();
    const relation = result.current.find(
      relation => relation.fromSource === 'crd-example.io/Widget'
    )!;
    const widget = new Widget({ metadata: { uid: 'widget' } } as any, 'cluster-a');
    const lonely = new Widget({ metadata: { uid: 'lonely' } } as any, 'cluster-a');
    const nameless = new Widget({ metadata: {} } as any, 'cluster-a');
    const child = new KubeObject(
      { metadata: { uid: 'child', ownerReferences: [{ uid: 'widget' }] } } as any,
      'cluster-a'
    );
    const nodesByUid = new Map(
      [widget, lonely, child].map(object => [object.metadata.uid, node(object)])
    );

    expect(relation.predicate(node(widget), node(child))).toBe(true);
    expect(relation.predicate(node(lonely), node(child))).toBe(false);
    expect(relation.buildEdgesWithIndex!([node(nameless), node(lonely)], nodesByUid)).toEqual([]);
  });

  it('skips a CRD whose spec is too incomplete to make a class', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: [] } as unknown as ReturnType<
      typeof CRD.useList
    >);
    const { result, rerender } = renderUseGetAllRelations();
    const count = result.current.length;

    vi.spyOn(CRD, 'useList').mockReturnValue({
      items: [crd(null)],
    } as unknown as ReturnType<typeof CRD.useList>);
    rerender();

    expect(result.current).toHaveLength(count);
  });
});

describe('plugin relations', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
  });

  afterEach(() => vi.restoreAllMocks());

  it('drops relations without a predicate and treats a throwing predicate as no edge', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
    store.dispatch(
      addRelation({
        id: 'plugin-throws',
        fromSource: 'plugin-source',
        predicate: () => {
          throw new Error('plugin bug');
        },
      })
    );
    store.dispatch(
      addRelation({
        id: 'plugin-without-predicate',
        fromSource: 'plugin-source',
        predicate: 'not a function',
      } as any)
    );
    const { result } = renderHook(() => useGetAllRelations(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TestContext store={store}>{children}</TestContext>
      ),
    });
    const relation = relationById(result.current, 'plugin-throws');

    expect(result.current.some(relation => relation.id === 'plugin-without-predicate')).toBe(false);
    expect(
      relation.predicate(node(pod({ uid: 'a', name: 'a' })), node(pod({ uid: 'b', name: 'b' })))
    ).toBe(false);
    expect(error).toHaveBeenCalledWith(
      'Error executing plugin relation predicate [plugin-throws]:',
      expect.any(Error)
    );
  });
});
