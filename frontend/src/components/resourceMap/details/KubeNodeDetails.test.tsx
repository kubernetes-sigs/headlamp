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

import { render, screen } from '@testing-library/react';
import { canRenderDetails, KubeObjectDetails } from './KubeNodeDetails';

const makeDetails = rs.hoisted(
  () =>
    (label: string) =>
    ({ name, namespace, cluster }: { name?: string; namespace?: string; cluster?: string }) =>
      `${label}:${name ?? ''}:${namespace ?? ''}:${cluster ?? ''}`
);

rs.mock('../../../lib/k8s/deployment', () => ({ default: class Deployment {} }));
rs.mock('../../../lib/k8s/jobSet', () => ({ default: class JobSet {} }));
rs.mock('../../../lib/k8s/leaderWorkerSet', () => ({ default: class LeaderWorkerSet {} }));
rs.mock('../../../lib/k8s/replicaSet', () => ({ default: class ReplicaSet {} }));
rs.mock('../../certificatesigningrequest/Details', () => ({
  default: makeDetails('CertificateSigningRequest'),
}));
rs.mock('../../compositePodGroup/Details', () => ({
  default: makeDetails('CompositePodGroup'),
}));
rs.mock('../../clustertrustbundle/Details', () => ({
  default: makeDetails('ClusterTrustBundle'),
}));
rs.mock('../../configmap/Details', () => ({ default: makeDetails('ConfigMap') }));
rs.mock('../../crd/CustomResourceDetails', () => ({
  CustomResourceDetails: ({ crName, crd, namespace, cluster }: any) =>
    `CustomResource:${crName}:${crd}:${namespace ?? ''}:${cluster ?? ''}`,
}));
rs.mock('../../crd/Details', () => ({ default: makeDetails('CustomResourceDefinition') }));
rs.mock('../../cronjob/Details', () => ({ default: makeDetails('CronJob') }));
rs.mock('../../daemonset/Details', () => ({ default: makeDetails('DaemonSet') }));
rs.mock('../../endpoints/Details', () => ({ default: makeDetails('Endpoints') }));
rs.mock('../../endpointSlices/Details', () => ({ default: makeDetails('EndpointSlice') }));
rs.mock('../../gateway/BackendTLSPolicyDetails', () => ({
  default: makeDetails('BackendTLSPolicy'),
}));
rs.mock('../../gateway/ClassDetails', () => ({ default: makeDetails('GatewayClass') }));
rs.mock('../../gateway/GatewayDetails', () => ({ default: makeDetails('Gateway') }));
rs.mock('../../gateway/GRPCRouteDetails', () => ({ default: makeDetails('GRPCRoute') }));
rs.mock('../../gateway/HTTPRouteDetails', () => ({ default: makeDetails('HTTPRoute') }));
rs.mock('../../gateway/ReferenceGrantDetails', () => ({
  default: makeDetails('ReferenceGrant'),
}));
rs.mock('../../gateway/TCPRouteDetails', () => ({ default: makeDetails('TCPRoute') }));
rs.mock('../../gateway/UDPRouteDetails', () => ({ default: makeDetails('UDPRoute') }));
rs.mock('../../horizontalPodAutoscaler/Details', () => ({
  default: makeDetails('HorizontalPodAutoscaler'),
}));
rs.mock('../../ingress/ClassDetails', () => ({ default: makeDetails('IngressClass') }));
rs.mock('../../ingress/Details', () => ({ default: makeDetails('Ingress') }));
rs.mock('../../job/Details', () => ({ default: makeDetails('Job') }));
rs.mock('../../lease/Details', () => ({ LeaseDetails: makeDetails('Lease') }));
rs.mock('../../limitRange/Details', () => ({ LimitRangeDetails: makeDetails('LimitRange') }));
rs.mock('../../mutatingAdmissionPolicy/Details', () => ({
  default: makeDetails('MutatingAdmissionPolicy'),
}));
rs.mock('../../mutatingAdmissionPolicyBinding/Details', () => ({
  default: makeDetails('MutatingAdmissionPolicyBinding'),
}));
rs.mock('../../namespace/Details', () => ({ default: makeDetails('Namespace') }));
rs.mock('../../networkpolicy/Details', () => ({
  NetworkPolicyDetails: makeDetails('NetworkPolicy'),
}));
rs.mock('../../node/Details', () => ({ default: makeDetails('Node') }));
rs.mock('../../pod/Details', () => ({ default: makeDetails('Pod') }));
rs.mock('../../podDisruptionBudget/Details', () => ({
  default: makeDetails('PodDisruptionBudget'),
}));
rs.mock('../../podGroup/Details', () => ({ default: makeDetails('PodGroup') }));
rs.mock('../../priorityClass/Details', () => ({ default: makeDetails('PriorityClass') }));
rs.mock('../../device/DeviceClassDetails', () => ({ default: makeDetails('DeviceClass') }));
rs.mock('../../device/ResourceClaimDetails', () => ({ default: makeDetails('ResourceClaim') }));
rs.mock('../../device/ResourceClaimTemplateDetails', () => ({
  default: makeDetails('ResourceClaimTemplate'),
}));
rs.mock('../../device/ResourceSliceDetails', () => ({
  default: makeDetails('ResourceSlice'),
}));
rs.mock('../../resourceQuota/Details', () => ({ default: makeDetails('ResourceQuota') }));
rs.mock('../../role/BindingDetails', () => ({ default: makeDetails('RoleBinding') }));
rs.mock('../../role/Details', () => ({ default: makeDetails('Role') }));
rs.mock('../../runtimeClass/Details', () => ({
  RuntimeClassDetails: makeDetails('RuntimeClass'),
}));
rs.mock('../../schedulingWorkload/Details', () => ({
  default: makeDetails('SchedulingWorkload'),
}));
rs.mock('../../secret/Details', () => ({ default: makeDetails('Secret') }));
rs.mock('../../service/Details', () => ({ default: makeDetails('Service') }));
rs.mock('../../serviceaccount/Details', () => ({ default: makeDetails('ServiceAccount') }));
rs.mock('../../statefulset/Details', () => ({ default: makeDetails('StatefulSet') }));
rs.mock('../../storage/ClaimDetails', () => ({
  default: makeDetails('PersistentVolumeClaim'),
}));
rs.mock('../../storage/ClassDetails', () => ({ default: makeDetails('StorageClass') }));
rs.mock('../../storage/VolumeAttributesClassDetails', () => ({
  default: makeDetails('VolumeAttributesClass'),
}));
rs.mock('../../storage/VolumeDetails', () => ({ default: makeDetails('PersistentVolume') }));
rs.mock('../../verticalPodAutoscaler/Details', () => ({
  default: makeDetails('VerticalPodAutoscaler'),
}));
rs.mock('../../webhookconfiguration/MutatingWebhookConfigDetails', () => ({
  default: makeDetails('MutatingWebhookConfiguration'),
}));
rs.mock('../../webhookconfiguration/ValidatingWebhookConfigDetails', () => ({
  default: makeDetails('ValidatingWebhookConfiguration'),
}));
rs.mock('../../workload/Details', () => ({ default: makeDetails('Workload') }));

const dispatchCases = [
  ['Pod', 'Pod'],
  ['Deployment', 'Workload'],
  ['ReplicaSet', 'Workload'],
  ['Job', 'Job'],
  ['JobSet', 'Workload'],
  ['LeaderWorkerSet', 'Workload'],
  ['Service', 'Service'],
  ['CronJob', 'CronJob'],
  ['DaemonSet', 'DaemonSet'],
  ['ConfigMap', 'ConfigMap'],
  ['Endpoints', 'Endpoints'],
  ['EndpointSlice', 'EndpointSlice'],
  ['HorizontalPodAutoscaler', 'HorizontalPodAutoscaler'],
  ['Ingress', 'Ingress'],
  ['Lease', 'Lease'],
  ['LimitRange', 'LimitRange'],
  ['Namespace', 'Namespace'],
  ['NetworkPolicy', 'NetworkPolicy'],
  ['Node', 'Node'],
  ['PodDisruptionBudget', 'PodDisruptionBudget'],
  ['PriorityClass', 'PriorityClass'],
  ['DeviceClass', 'DeviceClass'],
  ['ResourceClaim', 'ResourceClaim'],
  ['ResourceClaimTemplate', 'ResourceClaimTemplate'],
  ['ResourceSlice', 'ResourceSlice'],
  ['ResourceQuota', 'ResourceQuota'],
  ['ClusterRole', 'Role'],
  ['ClusterRoleBinding', 'RoleBinding'],
  ['ClusterTrustBundle', 'ClusterTrustBundle'],
  ['Role', 'Role'],
  ['RoleBinding', 'RoleBinding'],
  ['RuntimeClass', 'RuntimeClass'],
  ['Secret', 'Secret'],
  ['ServiceAccount', 'ServiceAccount'],
  ['StatefulSet', 'StatefulSet'],
  ['PersistentVolumeClaim', 'PersistentVolumeClaim'],
  ['StorageClass', 'StorageClass'],
  ['VolumeAttributesClass', 'VolumeAttributesClass'],
  ['PersistentVolume', 'PersistentVolume'],
  ['VerticalPodAutoscaler', 'VerticalPodAutoscaler'],
  ['MutatingAdmissionPolicy', 'MutatingAdmissionPolicy'],
  ['MutatingAdmissionPolicyBinding', 'MutatingAdmissionPolicyBinding'],
  ['MutatingWebhookConfiguration', 'MutatingWebhookConfiguration'],
  ['ValidatingWebhookConfiguration', 'ValidatingWebhookConfiguration'],
  ['CertificateSigningRequest', 'CertificateSigningRequest'],
  ['IngressClass', 'IngressClass'],
  ['CustomResourceDefinition', 'CustomResourceDefinition'],
  ['crd', 'CustomResourceDefinition'],
  ['Gateway', 'Gateway'],
  ['GatewayClass', 'GatewayClass'],
  ['HTTPRoute', 'HTTPRoute'],
  ['GRPCRoute', 'GRPCRoute'],
  ['TCPRoute', 'TCPRoute'],
  ['UDPRoute', 'UDPRoute'],
  ['ReferenceGrant', 'ReferenceGrant'],
  ['BackendTLSPolicy', 'BackendTLSPolicy'],
  ['XBackendTrafficPolicy', 'BackendTLSPolicy'],
  ['Workload', 'SchedulingWorkload'],
  ['CompositePodGroup', 'CompositePodGroup'],
  ['PodGroup', 'PodGroup'],
] as const;

describe('canRenderDetails', () => {
  it.each(dispatchCases)('supports %s', (kind, dispatchTarget) => {
    void dispatchTarget;
    expect(canRenderDetails(kind)).toBe(true);
  });

  it('supports custom resources and rejects missing or unsupported kinds', () => {
    expect(canRenderDetails('customresource')).toBe(true);
    expect(canRenderDetails('pOd')).toBe(true);
    expect(canRenderDetails('Unknown')).toBe(false);
    expect(canRenderDetails(undefined as any)).toBe(false);
  });
});

describe('KubeObjectDetails', () => {
  let consoleErrorSpy: ReturnType<typeof testRunner.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = testRunner.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it.each(dispatchCases)('dispatches %s to its details component', async (kind, label) => {
    render(
      <KubeObjectDetails
        resource={{
          kind,
          cluster: 'cluster-a',
          metadata: { name: 'resource-a', namespace: 'default' },
        }}
      />
    );

    expect(await screen.findByText(`${label}:resource-a:default:cluster-a`)).toBeInTheDocument();
  });

  it('matches details components case-insensitively', () => {
    render(<KubeObjectDetails resource={{ kind: 'pOd', metadata: { name: 'pod-a' } }} />);

    expect(screen.getByText('Pod:pod-a::')).toBeInTheDocument();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'No details component for kind pOd was found. See KubeNodeDetails.tsx for more info'
    );
  });

  it('uses custom resource details when a CRD is supplied', () => {
    render(
      <KubeObjectDetails
        resource={{
          kind: 'Widget',
          cluster: 'cluster-a',
          metadata: { name: 'widget-a', namespace: 'widgets' },
        }}
        customResourceDefinition="widgets.example.io"
      />
    );

    expect(
      screen.getByText('CustomResource:widget-a:widgets.example.io:widgets:cluster-a')
    ).toBeInTheDocument();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'No details component for kind Widget was found. See KubeNodeDetails.tsx for more info'
    );
  });

  it('uses custom resource details for a custom resource named like a scheduling kind', () => {
    render(
      <KubeObjectDetails
        resource={{
          kind: 'PodGroup',
          cluster: 'cluster-a',
          metadata: { name: 'volcano-group', namespace: 'default' },
        }}
        customResourceDefinition="podgroups.scheduling.volcano.sh"
      />
    );

    expect(
      screen.getByText(
        'CustomResource:volcano-group:podgroups.scheduling.volcano.sh:default:cluster-a'
      )
    ).toBeInTheDocument();
  });

  it('passes a missing namespace through to custom resource details', () => {
    render(
      <KubeObjectDetails
        resource={{ kind: 'Widget', metadata: { name: 'cluster-widget' } }}
        customResourceDefinition="widgets.example.io"
      />
    );

    expect(
      screen.getByText('CustomResource:cluster-widget:widgets.example.io::')
    ).toBeInTheDocument();
  });

  it('renders no content and reports an unsupported kind', () => {
    const { container } = render(
      <KubeObjectDetails resource={{ kind: 'Unknown', metadata: { name: 'unknown-a' } }} />
    );

    expect(container).toHaveTextContent('');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'No details component for kind Unknown was found. See KubeNodeDetails.tsx for more info'
    );
  });
});
