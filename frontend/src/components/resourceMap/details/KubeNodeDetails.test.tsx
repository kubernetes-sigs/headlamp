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

const makeDetails = rstest.hoisted(
  () =>
    (label: string) =>
    ({ name, namespace, cluster }: { name?: string; namespace?: string; cluster?: string }) =>
      `${label}:${name ?? ''}:${namespace ?? ''}:${cluster ?? ''}`
);

rstest.mock('../../../lib/k8s/deployment', () => ({ default: class Deployment {} }));
rstest.mock('../../../lib/k8s/jobSet', () => ({ default: class JobSet {} }));
rstest.mock('../../../lib/k8s/leaderWorkerSet', () => ({ default: class LeaderWorkerSet {} }));
rstest.mock('../../../lib/k8s/replicaSet', () => ({ default: class ReplicaSet {} }));
rstest.mock('../../certificatesigningrequest/Details', () => ({
  default: makeDetails('CertificateSigningRequest'),
}));
rstest.mock('../../compositePodGroup/Details', () => ({
  default: makeDetails('CompositePodGroup'),
}));
rstest.mock('../../clustertrustbundle/Details', () => ({
  default: makeDetails('ClusterTrustBundle'),
}));
rstest.mock('../../configmap/Details', () => ({ default: makeDetails('ConfigMap') }));
rstest.mock('../../crd/CustomResourceDetails', () => ({
  CustomResourceDetails: ({ crName, crd, namespace, cluster }: any) =>
    `CustomResource:${crName}:${crd}:${namespace ?? ''}:${cluster ?? ''}`,
}));
rstest.mock('../../crd/Details', () => ({ default: makeDetails('CustomResourceDefinition') }));
rstest.mock('../../cronjob/Details', () => ({ default: makeDetails('CronJob') }));
rstest.mock('../../daemonset/Details', () => ({ default: makeDetails('DaemonSet') }));
rstest.mock('../../endpoints/Details', () => ({ default: makeDetails('Endpoints') }));
rstest.mock('../../endpointSlices/Details', () => ({ default: makeDetails('EndpointSlice') }));
rstest.mock('../../gateway/BackendTLSPolicyDetails', () => ({
  default: makeDetails('BackendTLSPolicy'),
}));
rstest.mock('../../gateway/ClassDetails', () => ({ default: makeDetails('GatewayClass') }));
rstest.mock('../../gateway/GatewayDetails', () => ({ default: makeDetails('Gateway') }));
rstest.mock('../../gateway/GRPCRouteDetails', () => ({ default: makeDetails('GRPCRoute') }));
rstest.mock('../../gateway/HTTPRouteDetails', () => ({ default: makeDetails('HTTPRoute') }));
rstest.mock('../../gateway/ReferenceGrantDetails', () => ({
  default: makeDetails('ReferenceGrant'),
}));
rstest.mock('../../gateway/TCPRouteDetails', () => ({ default: makeDetails('TCPRoute') }));
rstest.mock('../../gateway/UDPRouteDetails', () => ({ default: makeDetails('UDPRoute') }));
rstest.mock('../../horizontalPodAutoscaler/Details', () => ({
  default: makeDetails('HorizontalPodAutoscaler'),
}));
rstest.mock('../../ingress/ClassDetails', () => ({ default: makeDetails('IngressClass') }));
rstest.mock('../../ingress/Details', () => ({ default: makeDetails('Ingress') }));
rstest.mock('../../job/Details', () => ({ default: makeDetails('Job') }));
rstest.mock('../../lease/Details', () => ({ LeaseDetails: makeDetails('Lease') }));
rstest.mock('../../limitRange/Details', () => ({ LimitRangeDetails: makeDetails('LimitRange') }));
rstest.mock('../../mutatingAdmissionPolicy/Details', () => ({
  default: makeDetails('MutatingAdmissionPolicy'),
}));
rstest.mock('../../mutatingAdmissionPolicyBinding/Details', () => ({
  default: makeDetails('MutatingAdmissionPolicyBinding'),
}));
rstest.mock('../../namespace/Details', () => ({ default: makeDetails('Namespace') }));
rstest.mock('../../networkpolicy/Details', () => ({
  NetworkPolicyDetails: makeDetails('NetworkPolicy'),
}));
rstest.mock('../../node/Details', () => ({ default: makeDetails('Node') }));
rstest.mock('../../pod/Details', () => ({ default: makeDetails('Pod') }));
rstest.mock('../../podDisruptionBudget/Details', () => ({
  default: makeDetails('PodDisruptionBudget'),
}));
rstest.mock('../../podGroup/Details', () => ({ default: makeDetails('PodGroup') }));
rstest.mock('../../priorityClass/Details', () => ({ default: makeDetails('PriorityClass') }));
rstest.mock('../../device/DeviceClassDetails', () => ({ default: makeDetails('DeviceClass') }));
rstest.mock('../../device/ResourceClaimDetails', () => ({ default: makeDetails('ResourceClaim') }));
rstest.mock('../../device/ResourceClaimTemplateDetails', () => ({
  default: makeDetails('ResourceClaimTemplate'),
}));
rstest.mock('../../device/ResourceSliceDetails', () => ({
  default: makeDetails('ResourceSlice'),
}));
rstest.mock('../../resourceQuota/Details', () => ({ default: makeDetails('ResourceQuota') }));
rstest.mock('../../role/BindingDetails', () => ({ default: makeDetails('RoleBinding') }));
rstest.mock('../../role/Details', () => ({ default: makeDetails('Role') }));
rstest.mock('../../runtimeClass/Details', () => ({
  RuntimeClassDetails: makeDetails('RuntimeClass'),
}));
rstest.mock('../../schedulingWorkload/Details', () => ({
  default: makeDetails('SchedulingWorkload'),
}));
rstest.mock('../../secret/Details', () => ({ default: makeDetails('Secret') }));
rstest.mock('../../service/Details', () => ({ default: makeDetails('Service') }));
rstest.mock('../../serviceaccount/Details', () => ({ default: makeDetails('ServiceAccount') }));
rstest.mock('../../statefulset/Details', () => ({ default: makeDetails('StatefulSet') }));
rstest.mock('../../storage/ClaimDetails', () => ({
  default: makeDetails('PersistentVolumeClaim'),
}));
rstest.mock('../../storage/ClassDetails', () => ({ default: makeDetails('StorageClass') }));
rstest.mock('../../storage/VolumeAttributesClassDetails', () => ({
  default: makeDetails('VolumeAttributesClass'),
}));
rstest.mock('../../storage/VolumeDetails', () => ({ default: makeDetails('PersistentVolume') }));
rstest.mock('../../verticalPodAutoscaler/Details', () => ({
  default: makeDetails('VerticalPodAutoscaler'),
}));
rstest.mock('../../webhookconfiguration/MutatingWebhookConfigDetails', () => ({
  default: makeDetails('MutatingWebhookConfiguration'),
}));
rstest.mock('../../webhookconfiguration/ValidatingWebhookConfigDetails', () => ({
  default: makeDetails('ValidatingWebhookConfiguration'),
}));
rstest.mock('../../workload/Details', () => ({ default: makeDetails('Workload') }));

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
