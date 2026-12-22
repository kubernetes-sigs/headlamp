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

import { useMemo } from 'react';
import BackendTLSPolicy from '../../../../lib/k8s/backendTLSPolicy';
import BackendTrafficPolicy from '../../../../lib/k8s/backendTrafficPolicy';
import type { LabelSelector } from '../../../../lib/k8s/cluster';
import ClusterRole from '../../../../lib/k8s/clusterRole';
import ClusterRoleBinding from '../../../../lib/k8s/clusterRoleBinding';
import CompositePodGroup from '../../../../lib/k8s/compositePodGroup';
import ConfigMap from '../../../../lib/k8s/configMap';
import CustomResourceDefinition from '../../../../lib/k8s/crd';
import CronJob from '../../../../lib/k8s/cronJob';
import DaemonSet from '../../../../lib/k8s/daemonSet';
import Deployment from '../../../../lib/k8s/deployment';
import DeviceClass from '../../../../lib/k8s/deviceClass';
import DisaggregatedSet from '../../../../lib/k8s/disaggregatedSet';
import Endpoints from '../../../../lib/k8s/endpoints';
import EndpointSlice from '../../../../lib/k8s/endpointSlices';
import Gateway from '../../../../lib/k8s/gateway';
import GatewayClass from '../../../../lib/k8s/gatewayClass';
import {
  resolveGatewayBackendReference,
  resolveGatewayParentReference,
} from '../../../../lib/k8s/gatewayReferences';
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
import { useTypedSelector } from '../../../../redux/hooks';
import { GraphEdge, GraphNode, Relation } from '../../graph/graphModel';
import { makeCRSourceId, makeKubeSourceId } from './graphDefinitionUtils';
import { BUILT_IN_RELATION_IDS } from './relationIds';

/**
 * Check if the given item has matching labels
 */
export const matchesLabels = (matchLabels: Record<string, string>, item: KubeObject) => {
  return (
    matchLabels &&
    item.metadata.labels &&
    Object.entries(matchLabels).every(([key, value]) => item.metadata?.labels?.[key] === value)
  );
};

/**
 * Check if the given item is selected by a Kubernetes label selector.
 * An empty selector selects every item.
 */
export const matchesLabelSelector = (selector: LabelSelector | undefined, item: KubeObject) => {
  if (!selector) {
    return false;
  }
  const labels = item.metadata.labels ?? {};
  const hasLabel = (key: string) => Object.prototype.hasOwnProperty.call(labels, key);

  const labelsMatch = Object.entries(selector.matchLabels ?? {}).every(
    ([key, value]) => hasLabel(key) && labels[key] === value
  );
  if (!labelsMatch) {
    return false;
  }

  return (selector.matchExpressions ?? []).every(({ key, operator, values = [] }) => {
    switch (operator) {
      case 'In':
        return hasLabel(key) && values.includes(labels[key]);
      case 'NotIn':
        return !hasLabel(key) || !values.includes(labels[key]);
      case 'Exists':
        return hasLabel(key);
      case 'DoesNotExist':
        return !hasLabel(key);
      default:
        return false;
    }
  });
};

const makeRelation = <From extends KubeObjectClass, To extends KubeObjectClass>(
  id: string,
  from: From,
  to: To,
  selector: (a: InstanceType<From>, b: InstanceType<To>) => unknown,
  edgeAttributes?: (
    a: InstanceType<From>,
    b: InstanceType<To>
  ) => Partial<Omit<GraphEdge, 'id' | 'source' | 'target'>>
): Relation => ({
  id,
  fromSource: makeKubeSourceId(from),
  toSource: makeKubeSourceId(to),
  predicate(fromNode, toNode) {
    const fromObject = fromNode.kubeObject as InstanceType<From>;
    const toObject = toNode.kubeObject as InstanceType<To>;

    const hasSameNamespace =
      !fromObject.metadata?.namespace || !toObject.metadata?.namespace
        ? true
        : fromObject.metadata.namespace === toObject.metadata.namespace;

    return (
      fromObject.cluster === toObject.cluster &&
      hasSameNamespace &&
      Boolean(selector(fromObject, toObject))
    );
  },
  edgeAttributes: edgeAttributes
    ? (fromNode, toNode) =>
        edgeAttributes(
          fromNode.kubeObject as InstanceType<From>,
          toNode.kubeObject as InstanceType<To>
        )
    : undefined,
});

const makeOwnerRelation = (cl: KubeObjectClass): Relation => ({
  id: `owner-${makeKubeSourceId(cl)}`,
  fromSource: makeKubeSourceId(cl),
  predicate(from, to) {
    const obj = from.kubeObject as KubeObject;

    return (
      obj.metadata.ownerReferences?.find(owner => owner.uid === to.kubeObject?.metadata?.uid) !==
      undefined
    );
  },
  buildEdgesWithIndex(fromNodes, nodesByUid) {
    const edges: GraphEdge[] = [];
    for (const from of fromNodes) {
      const obj = from.kubeObject as KubeObject;
      const refs = obj.metadata.ownerReferences;
      if (!refs) continue;
      for (const owner of refs) {
        const to = nodesByUid.get(owner.uid);
        if (to) {
          edges.push({ id: from.id + '-' + to.id, source: from.id, target: to.id });
        }
      }
    }
    return edges;
  },
});

const makeOwnerRelationReversed = (
  cl: KubeObjectClass,
  sourceId: string = makeKubeSourceId(cl)
): Relation => ({
  id: `owner-reversed-${sourceId}`,
  fromSource: sourceId,
  predicate(from, to) {
    const obj = to.kubeObject as KubeObject;

    return (
      obj.metadata.ownerReferences?.find(owner => owner.uid === from.kubeObject?.metadata?.uid) !==
      undefined
    );
  },
  buildEdgesWithIndex(fromNodes, nodesByUid) {
    // Reversed: "from" is the owner, "to" has the ownerReference pointing at "from".
    // Build a reverse index: for each node with ownerRefs, map ownerUID → [node].
    const refIndex = new Map<string, GraphNode[]>();
    for (const [, node] of nodesByUid) {
      const refs = (node.kubeObject as KubeObject)?.metadata?.ownerReferences;
      if (!refs) continue;
      for (const ref of refs) {
        let list = refIndex.get(ref.uid);
        if (!list) {
          list = [];
          refIndex.set(ref.uid, list);
        }
        list.push(node);
      }
    }

    const edges: GraphEdge[] = [];
    for (const from of fromNodes) {
      const uid = from.kubeObject?.metadata?.uid;
      if (!uid) continue;
      const targets = refIndex.get(uid);
      if (!targets) continue;
      for (const to of targets) {
        edges.push({ id: from.id + '-' + to.id, source: from.id, target: to.id });
      }
    }
    return edges;
  },
});

/**
 * Create a relation whose source names its targets, such as a Pod naming its claims.
 *
 * The edges come from one lookup per name instead of comparing every pair of nodes, so
 * the cost grows with the number of nodes rather than with their product.
 * @param id - The id of the relation.
 * @param from - The class of the objects that name their targets.
 * @param to - The class of the named objects.
 * @param targetNames - The names an object refers to, in its own namespace when `to` is
 * namespaced.
 * @param edgeAttributes - Extra attributes for every edge of the relation.
 */
const makeNamedRelation = <From extends KubeObjectClass>(
  id: string,
  from: From,
  to: KubeObjectClass,
  targetNames: (object: InstanceType<From>) => string[],
  edgeAttributes: Partial<Omit<GraphEdge, 'id' | 'source' | 'target'>> = {}
): Relation => {
  const targetKey = (object: KubeObject, name: string) =>
    JSON.stringify([object.cluster, to.isNamespaced ? object.metadata.namespace : '', name]);

  return {
    id,
    fromSource: makeKubeSourceId(from),
    toSource: makeKubeSourceId(to),
    predicate(fromNode, toNode) {
      const source = fromNode.kubeObject as InstanceType<From>;
      const target = toNode.kubeObject as KubeObject;
      return targetNames(source).some(
        name => targetKey(source, name) === targetKey(target, target.metadata.name)
      );
    },
    edgeAttributes: () => edgeAttributes,
    buildEdgesWithIndex(fromNodes, nodesByUid) {
      const targetsByKey = new Map<string, GraphNode>();
      for (const node of nodesByUid.values()) {
        if (node.kubeObject && to.isClassOf(node.kubeObject)) {
          targetsByKey.set(targetKey(node.kubeObject, node.kubeObject.metadata.name), node);
        }
      }

      const edges: GraphEdge[] = [];
      for (const fromNode of fromNodes) {
        const source = fromNode.kubeObject as InstanceType<From>;
        for (const name of new Set(targetNames(source))) {
          const toNode = targetsByKey.get(targetKey(source, name));
          if (toNode) {
            edges.push({
              ...edgeAttributes,
              id: `${fromNode.id}-${toNode.id}-${id}`,
              source: fromNode.id,
              target: toNode.id,
            });
          }
        }
      }
      return edges;
    },
  };
};

const configMapUsedInPods = makeRelation('pod-configmap', Pod, ConfigMap, (pod, configMap) =>
  pod.spec.volumes?.find(volume => volume.configMap?.name === configMap.metadata.name)
);

const configMapUsedInJobs = makeRelation('job-configmap', Job, ConfigMap, (job, configMap) =>
  job.spec.template.spec.volumes?.find(
    volume => volume?.configMap?.name === configMap.metadata.name
  )
);

const secretsUsedInPods = makeRelation(
  'pod-secret',
  Pod,
  Secret,
  (pod, secret) =>
    pod.spec.containers?.find(container =>
      container.env?.find(env => secret.metadata.name === env.valueFrom?.secretKeyRef?.name)
    ) ??
    pod.spec.volumes?.find(volume =>
      volume.projected?.sources?.find((source: any) => source.secret?.name === secret.metadata.name)
    )
);

const secretsUsedInJobs = makeRelation('job-secret', Job, Secret, (job, secret) =>
  job.spec.template.spec.containers?.find(container =>
    container.env?.find(env => secret.metadata.name === env.valueFrom?.secretKeyRef?.name)
  )
);

const hpaToDeployment = makeRelation(
  'hpa-deployment',
  HPA,
  Deployment,
  (hpa, deployment) =>
    hpa.spec.scaleTargetRef?.apiVersion === Deployment.apiVersion &&
    hpa.spec.scaleTargetRef?.kind === Deployment.kind &&
    hpa.spec.scaleTargetRef?.name === deployment.metadata.name
);

const hpaToStatefulSet = makeRelation(
  'hpa-statefulset',
  HPA,
  StatefulSet,
  (hpa, statefulSet) =>
    hpa.spec.scaleTargetRef?.apiVersion === StatefulSet.apiVersion &&
    hpa.spec.scaleTargetRef?.kind === StatefulSet.kind &&
    hpa.spec.scaleTargetRef?.name === statefulSet.metadata.name
);

const vwcToService = makeRelation(
  'vwc-service',
  ValidatingWebhookConfiguration,
  Service,
  (vwc, service) =>
    vwc.webhooks.find(webhook => service.metadata.name === webhook.clientConfig.service?.name)
);

const mwcToService = makeRelation(
  'mwc-service',
  MutatingWebhookConfiguration,
  Service,
  (mwc, service) =>
    mwc.webhooks.find(webhook => service.metadata.name === webhook.clientConfig.service?.name)
);

const serviceToPods = makeRelation('service-pod', Service, Pod, (service, pod) =>
  matchesLabels(service.spec.selector, pod)
);

const endpointsToServices = makeRelation(
  'endpoints-service',
  Endpoints,
  Service,
  (endpoint, service) => endpoint.getName() === service.getName()
);

const endpointSlicesToServices = makeRelation(
  'endpointslices-service',
  EndpointSlice,
  Service,
  (endpoint, service) => endpoint.getOwnerServiceName() === service.getName()
);

const ingressToService = makeRelation('ingress-service', Ingress, Service, (ingress, service) =>
  ingress.spec?.rules?.find((rule: any) =>
    rule.http?.paths?.find((path: any) => service.metadata.name === path?.backend?.service?.name)
  )
);

const ingressToSecret = makeRelation('ingress-secret', Ingress, Secret, (ingress, secret) =>
  ingress.spec.tls?.find(tls => tls.secretName === secret.metadata.name)
);

const networkPolicyToPod = makeRelation('networkpolicy-pod', NetworkPolicy, Pod, (np, pod) =>
  matchesLabelSelector(np.spec.podSelector, pod)
);

// roleRef.kind decides which of the two kinds the name refers to, so it has to be
// part of the match. Without it a binding that grants a ClusterRole would also draw
// an edge to any namespaced Role sharing that name, and vice versa.
const roleBindingsToRole = makeRelation(
  'rolebinding-role',
  RoleBinding,
  Role,
  (binding, role) => binding.roleRef.kind === 'Role' && role.metadata.name === binding.roleRef.name
);

// Granting a ClusterRole inside a single namespace is how the built-in view, edit
// and admin roles are usually handed out, so this is the common way a RoleBinding
// reaches a ClusterRole. makeRelation skips its shared namespace check here because
// the ClusterRole is cluster scoped.
const roleBindingToClusterRole = makeRelation(
  'rolebinding-clusterrole',
  RoleBinding,
  ClusterRole,
  (binding, clusterRole) =>
    binding.roleRef.kind === 'ClusterRole' && clusterRole.metadata.name === binding.roleRef.name
);

const roleBindingToServiceAccount = makeRelation(
  'rolebinding-sa',
  RoleBinding,
  ServiceAccount,
  (binding, sa) =>
    binding.subjects.find(
      subject => subject.kind === 'ServiceAccount' && sa.metadata.name === subject.name
    )
);

const clusterRoleBindingToClusterRole = makeRelation(
  'clusterrolebinding-clusterrole',
  ClusterRoleBinding,
  ClusterRole,
  (binding, role) => role.metadata.name === binding.roleRef.name
);

const clusterRoleBindingToServiceAccount = makeRelation(
  'clusterrolebinding-sa',
  ClusterRoleBinding,
  ServiceAccount,
  (binding, sa) =>
    binding.subjects?.find(
      subject =>
        subject.kind === 'ServiceAccount' &&
        subject.name === sa.metadata.name &&
        subject.namespace === sa.metadata.namespace
    )
);

const serviceAccountToDeployments = makeRelation(
  'sa-deployment',
  ServiceAccount,
  Deployment,
  (sa, deployment) =>
    (deployment.spec?.template?.spec?.serviceAccountName ?? 'default') === sa.metadata.name &&
    deployment.metadata.namespace === sa.metadata.namespace
);

const serviceAccountToDaemonSets = makeRelation(
  'sa-daemonset',
  ServiceAccount,
  DaemonSet,
  (sa, ds) =>
    (ds.spec?.template?.spec?.serviceAccountName ?? 'default') === sa.metadata.name &&
    ds.metadata.namespace === sa.metadata.namespace
);

const serviceAccountToStatefulSets = makeRelation(
  'sa-statefulset',
  ServiceAccount,
  StatefulSet,
  (sa, statefulSet) =>
    (statefulSet.spec?.template?.spec?.serviceAccountName ?? 'default') === sa.metadata.name &&
    statefulSet.metadata.namespace === sa.metadata.namespace
);

const pvcToPods = makeRelation(
  'pvc-pod',
  PersistentVolumeClaim,
  Pod,
  (pvc, pod) =>
    pod.spec.volumes?.find(volume => volume.persistentVolumeClaim?.claimName === pvc.metadata.name),
  // A ReadWriteMany PVC can be mounted by many otherwise-unrelated Pods; don't let
  // it bridge their components into one giant group (see #4310). 'source' names the
  // PVC (this relation's `from`), not the Pod, as the one allowed to be shared/split.
  // eslint-disable-next-line no-unused-vars
  (pvc, _pod) =>
    pvc.spec?.accessModes?.includes('ReadWriteMany') ? { nonGroupingSide: 'source' } : {}
);

const podToResourceClaim = makeNamedRelation('pod-resourceclaim', Pod, ResourceClaim, pod =>
  pod.resourceClaims.flatMap(claim => (claim.claimName ? [claim.claimName] : []))
);

const podToResourceClaimTemplate = makeNamedRelation(
  'pod-resourceclaimtemplate',
  Pod,
  ResourceClaimTemplate,
  pod => pod.resourceClaims.flatMap(claim => (claim.templateName ? [claim.templateName] : [])),
  { nonGroupingSide: 'target' }
);

// Every claim for the same kind of device names one device class, and Pods of unrelated
// workloads can share one template, so splitting them out keeps them from merging all of
// those workloads into a single group.
const resourceClaimToDeviceClass = makeNamedRelation(
  'resourceclaim-deviceclass',
  ResourceClaim,
  DeviceClass,
  claim => claim.requestedClasses,
  { nonGroupingSide: 'target' }
);

const resourceClaimTemplateToDeviceClass = makeNamedRelation(
  'resourceclaimtemplate-deviceclass',
  ResourceClaimTemplate,
  DeviceClass,
  template => template.requestedClasses,
  { nonGroupingSide: 'both' }
);

const podToOwner = makeOwnerRelation(Pod);
const replicaSetToOwner = makeOwnerRelation(ReplicaSet);

const useGetCRToOwnerRelations = () => {
  const namespace = useNamespaces();
  const { items: crds } = CustomResourceDefinition.useList({ namespace });

  return useMemo(() => {
    if (!crds) return [];

    return crds.flatMap(crd => {
      const CRClass = crd.makeCRClassOrNull();
      if (!CRClass) {
        // CRD with incomplete spec; skip it (#4824).
        return [];
      }
      // The Custom Resources group lists a CR under its prefixed id, while kinds the map
      // already has built-in sources for (such as Gateway) keep the plain id.
      return [
        makeOwnerRelationReversed(CRClass),
        makeOwnerRelationReversed(CRClass, makeCRSourceId(CRClass)),
      ];
    });
  }, [crds]);
};

const jobToCronJob = makeRelation('job-cronjob', Job, CronJob, (job, cronJob) =>
  job.metadata.ownerReferences?.find(owner => owner.uid === cronJob.metadata.uid)
);

const jobToJobSet = makeRelation('job-jobset', Job, JobSet, (job, jobSet) =>
  job.metadata.ownerReferences?.find(owner => owner.uid === jobSet.metadata.uid)
);

// A leader worker set has a stateful set per group, and the pods hang off those
// stateful sets, so the chain in the map is LWS -> StatefulSet -> Pod. Only the
// leader stateful set is owned by the leader worker set itself; each group's
// worker stateful set is owned by that group's leader pod. Matching on owner
// references would therefore leave every worker group detached from its leader
// worker set, so the controller's label is used instead. makeRelation already
// scopes the match to the same cluster and namespace.
const statefulSetToLeaderWorkerSet = makeRelation(
  'statefulset-leaderworkerset',
  StatefulSet,
  LeaderWorkerSet,
  (statefulSet, leaderWorkerSet) =>
    statefulSet.metadata.labels?.[LEADER_WORKER_SET_NAME_LABEL] === leaderWorkerSet.metadata.name
);

// A disaggregated set owns a leader worker set per role and slice, so the chain
// in the map is DisaggregatedSet -> LWS -> StatefulSet -> Pod. When the CRDs can be
// listed, the owner relation of discovered custom resources links the same pairs, so
// this builds the same edges as that relation, which then count once.
const disaggregatedSetOwnerRelation = makeOwnerRelationReversed(DisaggregatedSet);
const disaggregatedSetToLeaderWorkerSets: Relation = {
  ...disaggregatedSetOwnerRelation,
  id: 'disaggregatedset-leaderworkerset',
  toSource: makeKubeSourceId(LeaderWorkerSet),
  // Only link LeaderWorkerSets: other children are left to the owner relation of
  // discovered custom resources, so their edges don't follow the LeaderWorkerSet source.
  buildEdgesWithIndex(fromNodes, nodesByUid) {
    const leaderWorkerSets = new Map(
      [...nodesByUid].filter(
        ([, node]) => node.kubeObject && LeaderWorkerSet.isClassOf(node.kubeObject)
      )
    );
    return disaggregatedSetOwnerRelation.buildEdgesWithIndex!(fromNodes, leaderWorkerSets);
  },
};

const gatewayToGatewayClass = makeRelation(
  'gateway-gatewayclass',
  Gateway,
  GatewayClass,
  (gateway, gatewayClass) => gateway.spec?.gatewayClassName === gatewayClass.metadata.name
);

// HTTPRoute, TCPRoute and UDPRoute share the same parentRefs and backendRefs
// semantics, including references to objects in other namespaces.
type GatewayRoute = HTTPRoute | TCPRoute | UDPRoute;
type GatewayRouteClass = typeof HTTPRoute | typeof TCPRoute | typeof UDPRoute;

const makeRouteToGatewayRelation = (id: string, RouteClass: GatewayRouteClass): Relation => ({
  id,
  fromSource: makeKubeSourceId(RouteClass),
  toSource: makeKubeSourceId(Gateway),
  predicate(fromNode, toNode) {
    const route = fromNode.kubeObject as GatewayRoute;
    const gateway = toNode.kubeObject as Gateway;

    return (
      route.cluster === gateway.cluster &&
      Boolean(
        route.spec.parentRefs?.some(parentRef => {
          const reference = resolveGatewayParentReference(parentRef, route.metadata.namespace);
          return (
            reference.group === Gateway.apiGroupName &&
            reference.kind === Gateway.kind &&
            reference.name === gateway.metadata.name &&
            reference.namespace === gateway.metadata.namespace
          );
        })
      )
    );
  },
});

const makeRouteToServiceRelation = (id: string, RouteClass: GatewayRouteClass): Relation => ({
  id,
  fromSource: makeKubeSourceId(RouteClass),
  toSource: makeKubeSourceId(Service),
  predicate(fromNode, toNode) {
    const route = fromNode.kubeObject as GatewayRoute;
    const service = toNode.kubeObject as Service;

    return (
      route.cluster === service.cluster &&
      Boolean(
        route.spec.rules?.some(rule =>
          rule.backendRefs?.some(backendRef => {
            const reference = resolveGatewayBackendReference(backendRef, route.metadata.namespace);
            return (
              reference.group === (Service.apiGroupName ?? '') &&
              reference.kind === Service.kind &&
              reference.name === service.metadata.name &&
              reference.namespace === service.metadata.namespace
            );
          })
        )
      )
    );
  },
});

const httpRouteToGateway = makeRouteToGatewayRelation('httproute-gateway', HTTPRoute);
const httpRouteToService = makeRouteToServiceRelation('httproute-service', HTTPRoute);
const tcpRouteToGateway = makeRouteToGatewayRelation('tcproute-gateway', TCPRoute);
const tcpRouteToService = makeRouteToServiceRelation('tcproute-service', TCPRoute);
const udpRouteToGateway = makeRouteToGatewayRelation('udproute-gateway', UDPRoute);
const udpRouteToService = makeRouteToServiceRelation('udproute-service', UDPRoute);

// The scheduling API objects carry no owner references, so the hierarchy is read from
// the spec fields that name the parent. Edges point from child to parent, as the owner
// reference relations above do.
const podGroupToWorkload = makeRelation(
  'podgroup-workload',
  PodGroup,
  SchedulingWorkload,
  (podGroup, workload) =>
    !podGroup.parentCompositePodGroupName && podGroup.workloadName === workload.metadata.name
);

const podToPodGroup = makeRelation(
  'pod-podgroup',
  Pod,
  PodGroup,
  (pod, podGroup) => pod.spec.schedulingGroup?.podGroupName === podGroup.metadata.name
);

const compositePodGroupToWorkload = makeRelation(
  'compositepodgroup-workload',
  CompositePodGroup,
  SchedulingWorkload,
  (composite, workload) =>
    !composite.parentCompositePodGroupName && composite.workloadName === workload.metadata.name
);

const compositePodGroupToParent = makeRelation(
  'compositepodgroup-parent',
  CompositePodGroup,
  CompositePodGroup,
  (child, parent) =>
    child.metadata.uid !== parent.metadata.uid &&
    child.parentCompositePodGroupName === parent.metadata.name
);

const podGroupToCompositePodGroup = makeRelation(
  'podgroup-compositepodgroup',
  PodGroup,
  CompositePodGroup,
  (podGroup, composite) => podGroup.parentCompositePodGroupName === composite.metadata.name
);

const backendTLSPolicyToService = makeRelation(
  'backendtlspolicy-service',
  BackendTLSPolicy,
  Service,
  (tlsPolicy, service) =>
    tlsPolicy.spec.targetRef?.name === service.metadata.name &&
    tlsPolicy.spec.targetRef?.kind === 'Service'
);

const backendTrafficPolicyToService = makeRelation(
  'backendtrafficpolicy-service',
  BackendTrafficPolicy,
  Service,
  (trafficPolicy, service) =>
    trafficPolicy.spec.targetRef?.name === service.metadata.name &&
    trafficPolicy.spec.targetRef?.kind === 'Service'
);

const staticRelations = [
  configMapUsedInPods,
  configMapUsedInJobs,
  secretsUsedInPods,
  secretsUsedInJobs,
  hpaToDeployment,
  hpaToStatefulSet,
  vwcToService,
  mwcToService,
  serviceToPods,
  endpointsToServices,
  endpointSlicesToServices,
  ingressToService,
  ingressToSecret,
  networkPolicyToPod,
  roleBindingsToRole,
  roleBindingToClusterRole,
  roleBindingToServiceAccount,
  clusterRoleBindingToClusterRole,
  clusterRoleBindingToServiceAccount,
  serviceAccountToDeployments,
  serviceAccountToDaemonSets,
  serviceAccountToStatefulSets,
  pvcToPods,
  podToResourceClaim,
  podToResourceClaimTemplate,
  resourceClaimToDeviceClass,
  resourceClaimTemplateToDeviceClass,
  podToOwner,
  replicaSetToOwner,
  jobToCronJob,
  jobToJobSet,
  statefulSetToLeaderWorkerSet,
  disaggregatedSetToLeaderWorkerSets,
  gatewayToGatewayClass,
  httpRouteToGateway,
  httpRouteToService,
  tcpRouteToGateway,
  tcpRouteToService,
  udpRouteToGateway,
  udpRouteToService,
  backendTLSPolicyToService,
  backendTrafficPolicyToService,
  podGroupToWorkload,
  podToPodGroup,
  compositePodGroupToWorkload,
  compositePodGroupToParent,
  podGroupToCompositePodGroup,
];

export { BUILT_IN_RELATION_IDS };

export function useGetAllRelations(): Relation[] {
  const crdRelations = useGetCRToOwnerRelations();
  const pluginRelations = useTypedSelector(state => state.graphView.relations);

  const safePluginRelations = useMemo(() => {
    if (!pluginRelations) return [];
    return pluginRelations
      .filter(relation => typeof relation.predicate === 'function')
      .map(relation => {
        return {
          ...relation,
          predicate(from: GraphNode, to: GraphNode) {
            try {
              return relation.predicate(from, to);
            } catch (e) {
              console.error(`Error executing plugin relation predicate [${relation.id}]:`, e);
              return false;
            }
          },
        };
      });
  }, [pluginRelations]);

  return useMemo(
    () => [...staticRelations, ...crdRelations, ...safePluginRelations],
    [crdRelations, safePluginRelations]
  );
}
