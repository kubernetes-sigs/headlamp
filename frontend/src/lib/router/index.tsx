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

import React from 'react';
import { useHistory } from 'react-router';
import AuthToken from '../../components/account/Auth';
import AddCluster from '../../components/App/CreateCluster/AddCluster';
import Home from '../../components/App/Home';
import NotificationList from '../../components/App/Notifications/List';
import PluginSettings from '../../components/App/PluginSettings';
import PluginSettingsDetails from '../../components/App/PluginSettings/PluginSettingsDetails';
import Settings from '../../components/App/Settings';
import SettingsCluster from '../../components/App/Settings/SettingsCluster';
import SettingsClusters from '../../components/App/Settings/SettingsClusters';
import AuthChooser from '../../components/authchooser';
import CertificateSigningRequestDetails from '../../components/certificatesigningrequest/Details';
import CertificateSigningRequestList from '../../components/certificatesigningrequest/List';
import Overview from '../../components/cluster/Overview';
import ClusterTrustBundleDetails from '../../components/clustertrustbundle/Details';
import ClusterTrustBundleList from '../../components/clustertrustbundle/List';
import { PageGrid } from '../../components/common/Resource/Resource';
import CompositePodGroupDetails from '../../components/compositePodGroup/Details';
import CompositePodGroupList from '../../components/compositePodGroup/List';
import ConfigDetails from '../../components/configmap/Details';
import ConfigMapList from '../../components/configmap/List';
import CustomResourceDetails from '../../components/crd/CustomResourceDetails';
import { CrInstanceList } from '../../components/crd/CustomResourceInstancesList';
import CustomResourceList from '../../components/crd/CustomResourceList';
import CustomResourceDefinitionDetails from '../../components/crd/Details';
import CustomResourceDefinitionList from '../../components/crd/List';
import DaemonSetList from '../../components/daemonset/List';
import DeploymentsList from '../../components/deployments/List';
import DeviceClassDetails from '../../components/device/DeviceClassDetails';
import DeviceClassList from '../../components/device/DeviceClassList';
import PoolAvailability from '../../components/device/PoolAvailability';
import ResourceClaimDetails from '../../components/device/ResourceClaimDetails';
import ResourceClaimList from '../../components/device/ResourceClaimList';
import ResourceClaimTemplateDetails from '../../components/device/ResourceClaimTemplateDetails';
import ResourceClaimTemplateList from '../../components/device/ResourceClaimTemplateList';
import ResourceSliceDetails from '../../components/device/ResourceSliceDetails';
import ResourceSliceList from '../../components/device/ResourceSliceList';
import EndpointDetails from '../../components/endpoints/Details';
import EndpointList from '../../components/endpoints/List';
import EndpointSliceDetails from '../../components/endpointSlices/Details';
import EndpointSliceList from '../../components/endpointSlices/List';
import BackendTLSPolicyDetails from '../../components/gateway/BackendTLSPolicyDetails';
import BackendTLSPolicyList from '../../components/gateway/BackendTLSPolicyList';
import BackendTrafficPolicyDetails from '../../components/gateway/BackendTrafficPolicyDetails';
import BackendTrafficPolicyList from '../../components/gateway/BackendTrafficPolicyList';
import GatewayClassDetails from '../../components/gateway/ClassDetails';
import GatewayClassList from '../../components/gateway/ClassList';
import GatewayDetails from '../../components/gateway/GatewayDetails';
import GatewayList from '../../components/gateway/GatewayList';
import GRPCRouteDetails from '../../components/gateway/GRPCRouteDetails';
import GRPCRouteList from '../../components/gateway/GRPCRouteList';
import HTTPRouteDetails from '../../components/gateway/HTTPRouteDetails';
import HTTPRouteList from '../../components/gateway/HTTPRouteList';
import ReferenceGrantDetails from '../../components/gateway/ReferenceGrantDetails';
import ReferenceGrantList from '../../components/gateway/ReferenceGrantList';
import TCPRouteDetails from '../../components/gateway/TCPRouteDetails';
import TCPRouteList from '../../components/gateway/TCPRouteList';
import UDPRouteDetails from '../../components/gateway/UDPRouteDetails';
import UDPRouteList from '../../components/gateway/UDPRouteList';
import HpaDetails from '../../components/horizontalPodAutoscaler/Details';
import HpaList from '../../components/horizontalPodAutoscaler/List';
import IngressClassDetails from '../../components/ingress/ClassDetails';
import IngressClassList from '../../components/ingress/ClassList';
import IngressDetails from '../../components/ingress/Details';
import IngressList from '../../components/ingress/List';
import JobDetails from '../../components/job/Details';
import JobsList from '../../components/job/List';
import JobSetList from '../../components/jobset/List';
import LeaderWorkerSetList from '../../components/leaderworkerset/List';
import { LeaseDetails } from '../../components/lease/Details';
import { LeaseList } from '../../components/lease/List';
import { LimitRangeDetails } from '../../components/limitRange/Details';
import { LimitRangeList } from '../../components/limitRange/List';
import MutatingAdmissionPolicyDetails from '../../components/mutatingAdmissionPolicy/Details';
import MutatingAdmissionPolicyList from '../../components/mutatingAdmissionPolicy/List';
import MutatingAdmissionPolicyBindingDetails from '../../components/mutatingAdmissionPolicyBinding/Details';
import MutatingAdmissionPolicyBindingList from '../../components/mutatingAdmissionPolicyBinding/List';
import NamespaceDetails from '../../components/namespace/Details';
import NamespacesList from '../../components/namespace/List';
import { NetworkPolicyDetails } from '../../components/networkpolicy/Details';
import { NetworkPolicyList } from '../../components/networkpolicy/List';
import NodeDetails from '../../components/node/Details';
import NodeList from '../../components/node/List';
import OIDCAuth from '../../components/oidcauth';
import PodDetails from '../../components/pod/Details';
import PodList from '../../components/pod/List';
import PDBDetails from '../../components/podDisruptionBudget/Details';
import PDBList from '../../components/podDisruptionBudget/List';
import PodGroupDetails from '../../components/podGroup/Details';
import PodGroupList from '../../components/podGroup/List';
import PortForwardingList from '../../components/portforward';
import PriorityClassDetails from '../../components/priorityClass/Details';
import PriorityClassList from '../../components/priorityClass/List';
import ReplicaSetList from '../../components/replicaset/List';
import ResourceQuotaDetails from '../../components/resourceQuota/Details';
import ResourceQuotaList from '../../components/resourceQuota/List';
import RoleBindingDetails from '../../components/role/BindingDetails';
import RoleBindingList from '../../components/role/BindingList';
import RoleDetails from '../../components/role/Details';
import RoleList from '../../components/role/List';
import { RuntimeClassDetails } from '../../components/runtimeClass/Details';
import { RuntimeClassList } from '../../components/runtimeClass/List';
import SchedulingWorkloadDetails from '../../components/schedulingWorkload/Details';
import SchedulingWorkloadList from '../../components/schedulingWorkload/List';
import SecretDetails from '../../components/secret/Details';
import SecretList from '../../components/secret/List';
import ServiceDetails from '../../components/service/Details';
import ServiceList from '../../components/service/List';
import ServiceAccountDetails from '../../components/serviceaccount/Details';
import ServiceAccountList from '../../components/serviceaccount/List';
import { DefaultSidebars } from '../../components/Sidebar/sidebarSlice';
import StatefulSetList from '../../components/statefulset/List';
import PersistentVolumeClaimDetails from '../../components/storage/ClaimDetails';
import PersistentVolumeClaimList from '../../components/storage/ClaimList';
import StorageClassDetails from '../../components/storage/ClassDetails';
import StorageClassList from '../../components/storage/ClassList';
import CSIDriverDetails from '../../components/storage/CSIDriverDetails';
import CSIDriverList from '../../components/storage/CSIDriverList';
import CSINodeDetails from '../../components/storage/CSINodeDetails';
import CSINodeList from '../../components/storage/CSINodeList';
import CSIStorageCapacityDetails from '../../components/storage/CSIStorageCapacityDetails';
import CSIStorageCapacityList from '../../components/storage/CSIStorageCapacityList';
import VolumeAttachmentDetails from '../../components/storage/VolumeAttachmentDetails';
import VolumeAttachmentList from '../../components/storage/VolumeAttachmentList';
import VolumeAttributesClassDetails from '../../components/storage/VolumeAttributesClassDetails';
import VolumeAttributesClassList from '../../components/storage/VolumeAttributesClassList';
import PersistentVolumeDetails from '../../components/storage/VolumeDetails';
import PersistentVolumeList from '../../components/storage/VolumeList';
import VpaDetails from '../../components/verticalPodAutoscaler/Details';
import VpaList from '../../components/verticalPodAutoscaler/List';
import MutatingWebhookConfigurationDetails from '../../components/webhookconfiguration/MutatingWebhookConfigDetails';
import MutatingWebhookConfigList from '../../components/webhookconfiguration/MutatingWebhookConfigList';
import ValidatingWebhookConfigurationDetails from '../../components/webhookconfiguration/ValidatingWebhookConfigDetails';
import ValidatingWebhookConfigurationList from '../../components/webhookconfiguration/ValidatingWebhookConfigList';
import WorkloadDetails from '../../components/workload/Details';
import WorkloadOverview from '../../components/workload/Overview';
import { isElectron } from '../../helpers/isElectron';
import LocaleSelect from '../../i18n/LocaleSelect/LocaleSelect';
import { useCluster } from '..//k8s';
import DaemonSet from '../k8s/daemonSet';
import Deployment from '../k8s/deployment';
import JobSet from '../k8s/jobSet';
import LeaderWorkerSet from '../k8s/leaderWorkerSet';
import ReplicaSet from '../k8s/replicaSet';
import StatefulSet from '../k8s/statefulSet';
import type { RouteURLProps } from './createRouteURL';
import { createRouteURL } from './createRouteURL';
import { getDefaultRoutes, setDefaultRoutes } from './getDefaultRoutes';
import { getRoute } from './getRoute';
import { getRoutePath } from './getRoutePath';
import { getRouteUseClusterURL } from './getRouteUseClusterURL';
import { Route } from './Route';
export type { Route, RouteURLProps };

export { getDefaultRoutes, getRouteUseClusterURL, getRoutePath, getRoute, createRouteURL };

// Keep infrequently visited route modules out of the initial renderer heap.
const LazyGraphView = React.lazy(() =>
  import('../../components/resourceMap/GraphView').then(it => ({ default: it.GraphView }))
);
const CronJobDetails = React.lazy(() => import('../../components/cronjob/Details'));
const CronJobList = React.lazy(() => import('../../components/cronjob/List'));
const KubeConfigLoader = React.lazy(() => import('../../components/cluster/KubeConfigLoader'));

function SettingsClusterRedirect() {
  const cluster = useCluster();
  const history = useHistory();

  React.useEffect(() => {
    history.replace(`/settings/cluster?c=${encodeURIComponent(cluster || '')}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <></>;
}

/** @private */
const defaultRoutes: { [routeName: string]: Route } = {
  projectCreateYaml: {
    path: '/project/create-yaml',
    exact: true,
    name: 'Create Project YAML',
    sidebar: {
      item: 'projects',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: React.lazy(() =>
      import('../../components/project/ProjectCreateFromYaml').then(m => ({ default: m.CreateNew }))
    ),
  },
  projectDetails: {
    path: '/project/:name',
    exact: true,
    name: 'Project Details',
    sidebar: {
      item: 'projects',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: React.lazy(() => import('../../components/project/ProjectDetails')),
  },
  cluster: {
    path: '/',
    exact: true,
    name: 'Cluster',
    sidebar: 'cluster',
    component: () => <Overview />,
  },
  chooser: {
    path: '/',
    exact: true,
    name: 'Choose a cluster',
    sidebar: {
      item: 'home',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: () => <Home />,
  },
  advancedSearch: {
    path: '/advanced-search',
    exact: true,
    name: 'Advanced Search',
    sidebar: 'advancedSearch',
    component: React.lazy(() =>
      import('../../components/advancedSearch/AdvancedSearch').then(it => ({
        default: it.AdvancedSearch,
      }))
    ),
  },
  namespaces: {
    path: '/namespaces',
    name: 'Namespaces',
    exact: true,
    sidebar: 'namespaces',
    component: () => <NamespacesList />,
  },
  namespace: {
    path: '/namespaces/:name',
    sidebar: 'namespaces',
    component: () => <NamespaceDetails />,
  },
  nodes: {
    path: '/nodes',
    name: 'Nodes',
    exact: true,
    sidebar: 'nodes',
    component: () => <NodeList />,
  },
  node: {
    path: '/nodes/:name',
    sidebar: 'nodes',
    component: () => <NodeDetails />,
  },
  storageClasses: {
    path: '/storage/classes',
    exact: true,
    sidebar: 'storageClasses',
    name: 'Storage Classes',
    component: () => <StorageClassList />,
  },
  storageClass: {
    path: '/storage/classes/:name',
    name: 'Storage Classes',
    sidebar: 'storageClasses',
    component: () => <StorageClassDetails />,
  },
  volumeAttributesClasses: {
    path: '/storage/volumeattributesclasses',
    exact: true,
    sidebar: 'volumeAttributesClasses',
    name: 'Volume Attributes Classes',
    component: () => <VolumeAttributesClassList />,
  },
  volumeAttributesClass: {
    path: '/storage/volumeattributesclasses/:name',
    name: 'Volume Attributes Classes',
    sidebar: 'volumeAttributesClasses',
    component: () => <VolumeAttributesClassDetails />,
  },
  persistentVolumes: {
    path: '/storage/persistentvolumes',
    exact: true,
    sidebar: 'persistentVolumes',
    name: 'Persistent Volumes',
    component: () => <PersistentVolumeList />,
  },
  persistentVolume: {
    path: '/storage/persistentvolumes/:name',
    exact: true,
    sidebar: 'persistentVolumes',
    name: 'Persistent Volume',
    component: () => <PersistentVolumeDetails />,
  },
  persistentVolumeClaims: {
    path: '/storage/persistentvolumeclaims',
    exact: true,
    sidebar: 'persistentVolumeClaims',
    name: 'Persistent Volume Claims',
    component: () => <PersistentVolumeClaimList />,
  },
  persistentVolumeClaim: {
    path: '/storage/persistentvolumeclaims/:namespace/:name',
    sidebar: 'persistentVolumeClaims',
    exact: true,
    component: () => <PersistentVolumeClaimDetails />,
  },
  csiDrivers: {
    path: '/storage/csidrivers',
    exact: true,
    sidebar: 'csiDrivers',
    name: 'CSI Drivers',
    component: () => <CSIDriverList />,
  },
  csiDriver: {
    path: '/storage/csidrivers/:name',
    sidebar: 'csiDrivers',
    name: 'CSI Driver',
    component: () => <CSIDriverDetails />,
  },
  csiNodes: {
    path: '/storage/csinodes',
    exact: true,
    sidebar: 'csiNodes',
    name: 'CSI Nodes',
    component: () => <CSINodeList />,
  },
  csiNode: {
    path: '/storage/csinodes/:name',
    sidebar: 'csiNodes',
    name: 'CSI Node',
    component: () => <CSINodeDetails />,
  },
  csiStorageCapacities: {
    path: '/storage/csistoragecapacities',
    exact: true,
    sidebar: 'csiStorageCapacities',
    name: 'CSI Storage Capacities',
    component: () => <CSIStorageCapacityList />,
  },
  csiStorageCapacity: {
    path: '/storage/csistoragecapacities/:namespace/:name',
    sidebar: 'csiStorageCapacities',
    exact: true,
    component: () => <CSIStorageCapacityDetails />,
  },
  volumeAttachments: {
    path: '/storage/volumeattachments',
    exact: true,
    sidebar: 'volumeAttachments',
    name: 'Volume Attachments',
    component: () => <VolumeAttachmentList />,
  },
  volumeAttachment: {
    path: '/storage/volumeattachments/:name',
    sidebar: 'volumeAttachments',
    name: 'Volume Attachment',
    component: () => <VolumeAttachmentDetails />,
  },
  workloads: {
    path: '/workloads',
    exact: true,
    name: 'Workloads',
    sidebar: 'workloads',
    component: () => <WorkloadOverview />,
  },
  DaemonSet: {
    path: '/daemonsets/:namespace/:name',
    exact: true,
    sidebar: 'DaemonSets',
    component: () => <WorkloadDetails workloadKind={DaemonSet} />,
  },
  StatefulSet: {
    path: '/statefulsets/:namespace/:name',
    exact: true,
    sidebar: 'StatefulSets',
    component: () => <WorkloadDetails workloadKind={StatefulSet} />,
  },
  Deployment: {
    path: '/deployments/:namespace/:name',
    exact: true,
    sidebar: 'Deployments',
    component: () => <WorkloadDetails workloadKind={Deployment} />,
  },
  Job: {
    path: '/jobs/:namespace/:name',
    exact: true,
    sidebar: 'Jobs',
    component: () => <JobDetails />,
  },
  CronJob: {
    path: '/cronjobs/:namespace/:name',
    exact: true,
    sidebar: 'CronJobs',
    component: () => <CronJobDetails />,
  },
  Pods: {
    path: '/pods',
    exact: true,
    name: 'Pods',
    sidebar: 'Pods',
    component: () => <PodList />,
  },
  Pod: {
    path: '/pods/:namespace/:name',
    exact: true,
    sidebar: 'Pods',
    component: () => <PodDetails />,
  },
  services: {
    path: '/services',
    exact: true,
    name: 'Services',
    sidebar: 'services',
    component: () => <ServiceList />,
  },
  service: {
    path: '/services/:namespace/:name',
    exact: true,
    sidebar: 'services',
    component: () => <ServiceDetails />,
  },
  endpoints: {
    path: '/endpoints',
    exact: true,
    name: 'Endpoints',
    sidebar: 'endpoints',
    component: () => <EndpointList />,
  },
  endpoint: {
    path: '/endpoints/:namespace/:name',
    exact: true,
    sidebar: 'endpoints',
    component: () => <EndpointDetails />,
  },
  endpointslices: {
    path: '/endpointslices',
    exact: true,
    name: 'EndpointSlices',
    sidebar: 'endpointslices',
    component: () => <EndpointSliceList />,
  },
  endpointslice: {
    path: '/endpointslices/:namespace/:name',
    exact: true,
    sidebar: 'endpointslices',
    component: () => <EndpointSliceDetails />,
  },
  ingresses: {
    path: '/ingresses',
    exact: true,
    name: 'Ingresses',
    sidebar: 'ingresses',
    component: () => <IngressList />,
  },
  ingress: {
    path: '/ingresses/:namespace/:name',
    exact: true,
    sidebar: 'ingresses',
    component: () => <IngressDetails />,
  },
  ingressclasses: {
    path: '/ingressclasses',
    exact: true,
    name: 'IngressClasses',
    sidebar: 'ingressclasses',
    component: () => <IngressClassList />,
  },
  ingressclass: {
    path: '/ingressclasses/:name',
    exact: true,
    sidebar: 'ingressclasses',
    component: () => <IngressClassDetails />,
  },
  networkPolicies: {
    path: '/networkpolicies',
    exact: true,
    sidebar: 'NetworkPolicies',
    component: () => <NetworkPolicyList />,
  },
  networkPolicy: {
    path: '/networkpolicies/:namespace/:name',
    exact: true,
    sidebar: 'NetworkPolicies',
    component: () => <NetworkPolicyDetails />,
  },
  gateways: {
    // fix magic name gateway
    path: '/gateways',
    exact: true,
    name: 'Gateways',
    sidebar: 'gateways',
    component: () => <GatewayList />,
  },
  gateway: {
    // fix magic name gateway
    path: '/gateways/:namespace/:name',
    exact: true,
    name: 'Gateways',
    sidebar: 'gateways',
    component: () => <GatewayDetails />,
  },
  httproutes: {
    path: '/httproutes',
    exact: true,
    name: 'HttpRoutes',
    sidebar: 'httproutes',
    component: () => <HTTPRouteList />,
  },
  httproute: {
    path: '/httproutes/:namespace/:name',
    exact: true,
    name: 'HttpRoutes',
    sidebar: 'httproutes',
    component: () => <HTTPRouteDetails />,
  },
  grpcroutes: {
    path: '/grpcroutes',
    exact: true,
    name: 'GRPCRoutes',
    sidebar: 'grpcroutes',
    component: () => <GRPCRouteList />,
  },
  grpcroute: {
    path: '/grpcroutes/:namespace/:name',
    exact: true,
    name: 'GRPCRoutes',
    sidebar: 'grpcroutes',
    component: () => <GRPCRouteDetails />,
  },
  tcproutes: {
    path: '/tcproutes',
    exact: true,
    name: 'TCPRoutes',
    sidebar: 'tcproutes',
    component: () => <TCPRouteList />,
  },
  tcproute: {
    path: '/tcproutes/:namespace/:name',
    exact: true,
    name: 'TCPRoutes',
    sidebar: 'tcproutes',
    component: () => <TCPRouteDetails />,
  },
  udproutes: {
    path: '/udproutes',
    exact: true,
    name: 'UDPRoutes',
    sidebar: 'udproutes',
    component: () => <UDPRouteList />,
  },
  udproute: {
    path: '/udproutes/:namespace/:name',
    exact: true,
    name: 'UDPRoutes',
    sidebar: 'udproutes',
    component: () => <UDPRouteDetails />,
  },
  gatewayclasses: {
    path: '/gatewayclasses',
    exact: true,
    name: 'GatewayClasses',
    sidebar: 'gatewayclasses',
    component: () => <GatewayClassList />,
  },
  gatewayclass: {
    path: '/gatewayclasses/:name',
    exact: true,
    sidebar: 'gatewayclasses',
    component: () => <GatewayClassDetails />,
  },
  referencegrants: {
    path: '/referencegrants',
    exact: true,
    name: 'ReferenceGrants',
    sidebar: 'referencegrants',
    component: () => <ReferenceGrantList />,
  },
  referencegrant: {
    path: '/referencegrant/:namespace/:name',
    exact: true,
    name: 'ReferenceGrants',
    sidebar: 'referencegrants',
    component: () => <ReferenceGrantDetails />,
  },
  backendtlspolicies: {
    path: '/backendtlspolicies',
    exact: true,
    name: 'BackendTLSPolicies',
    sidebar: 'backendtlspolicies',
    component: () => <BackendTLSPolicyList />,
  },
  backendtlspolicy: {
    path: '/backendtlspolicy/:namespace/:name',
    exact: true,
    name: 'BackendTLSPolicies',
    sidebar: 'backendtlspolicies',
    component: () => <BackendTLSPolicyDetails />,
  },
  backendtrafficpolicies: {
    path: '/backendtrafficpolicies',
    exact: true,
    name: 'BackendTrafficPolicies',
    sidebar: 'backendtrafficpolicies',
    component: () => <BackendTrafficPolicyList />,
  },
  xbackendtrafficpolicy: {
    path: '/backendtrafficpolicy/:namespace/:name',
    exact: true,
    name: 'BackendTrafficPolicies',
    sidebar: 'backendtrafficpolicies',
    component: () => <BackendTrafficPolicyDetails />,
  },
  DaemonSets: {
    path: '/daemonsets',
    exact: true,
    sidebar: 'DaemonSets',
    name: 'DaemonSets',
    component: () => <DaemonSetList />,
  },
  Jobs: {
    path: '/jobs',
    exact: true,
    sidebar: 'Jobs',
    name: 'Jobs',
    component: () => <JobsList />,
  },
  CronJobs: {
    path: '/cronjobs',
    exact: true,
    sidebar: 'CronJobs',
    name: 'CronJobs',
    component: () => <CronJobList />,
  },
  JobSets: {
    path: '/jobsets',
    exact: true,
    sidebar: 'JobSets',
    name: 'JobSets',
    component: () => <JobSetList />,
  },
  JobSet: {
    path: '/jobsets/:namespace/:name',
    exact: true,
    sidebar: 'JobSets',
    component: () => <WorkloadDetails workloadKind={JobSet} />,
  },
  LeaderWorkerSets: {
    path: '/leaderworkersets',
    exact: true,
    sidebar: 'LeaderWorkerSets',
    name: 'LeaderWorkerSets',
    component: () => <LeaderWorkerSetList />,
  },
  LeaderWorkerSet: {
    path: '/leaderworkersets/:namespace/:name',
    exact: true,
    sidebar: 'LeaderWorkerSets',
    component: () => <WorkloadDetails workloadKind={LeaderWorkerSet} />,
  },
  Deployments: {
    path: '/deployments',
    exact: true,
    sidebar: 'Deployments',
    name: 'Deployments',
    component: () => <DeploymentsList />,
  },
  StatefulSets: {
    path: '/statefulsets',
    exact: true,
    sidebar: 'StatefulSets',
    name: 'StatefulSets',
    component: () => <StatefulSetList />,
  },
  ReplicaSets: {
    path: '/replicasets',
    exact: true,
    name: 'ReplicaSets',
    sidebar: 'ReplicaSets',
    component: () => <ReplicaSetList />,
  },
  ReplicaSet: {
    path: '/replicasets/:namespace/:name',
    exact: true,
    sidebar: 'ReplicaSets',
    component: () => <WorkloadDetails workloadKind={ReplicaSet} />,
  },
  configMaps: {
    path: '/configmaps',
    exact: true,
    name: 'Config Maps',
    sidebar: 'configMaps',
    component: () => <ConfigMapList />,
  },
  configMap: {
    path: '/configmaps/:namespace/:name',
    exact: true,
    sidebar: 'configMaps',
    component: () => <ConfigDetails />,
  },
  serviceAccounts: {
    path: '/serviceaccounts',
    exact: true,
    name: 'Service Accounts',
    sidebar: 'serviceAccounts',
    component: () => <ServiceAccountList />,
  },
  serviceAccount: {
    path: '/serviceaccounts/:namespace/:name',
    exact: true,
    sidebar: 'serviceAccounts',
    component: () => <ServiceAccountDetails />,
  },
  certificateSigningRequests: {
    path: '/certificatesigningrequests',
    exact: true,
    name: 'Certificate Signing Requests',
    sidebar: 'certificateSigningRequests',
    component: () => <CertificateSigningRequestList />,
  },
  certificateSigningRequest: {
    path: '/certificatesigningrequests/:name',
    exact: true,
    sidebar: 'certificateSigningRequests',
    component: () => <CertificateSigningRequestDetails />,
  },
  clusterTrustBundles: {
    path: '/clustertrustbundles',
    exact: true,
    name: 'Cluster Trust Bundles',
    sidebar: 'clusterTrustBundles',
    component: () => <ClusterTrustBundleList />,
  },
  clusterTrustBundle: {
    path: '/clustertrustbundles/:name',
    exact: true,
    sidebar: 'clusterTrustBundles',
    component: () => <ClusterTrustBundleDetails />,
  },
  roles: {
    path: '/roles',
    exact: true,
    name: 'Roles',
    sidebar: 'roles',
    component: () => <RoleList />,
  },
  role: {
    path: '/roles/:namespace/:name',
    exact: true,
    sidebar: 'roles',
    component: () => <RoleDetails />,
  },
  clusterrole: {
    path: '/clusterroles/:name',
    exact: true,
    sidebar: 'roles',
    component: () => <RoleDetails />,
  },
  clusterRoles: {
    path: '/clusterroles',
    exact: true,
    name: 'Roles',
    sidebar: 'roles',
    component: () => <RoleList />,
  },
  roleBindings: {
    path: '/rolebindings',
    exact: true,
    name: 'Role Bindings',
    sidebar: 'roleBindings',
    component: () => <RoleBindingList />,
  },
  roleBinding: {
    path: '/rolebinding/:namespace/:name',
    exact: true,
    name: 'Role Binding',
    sidebar: 'roleBindings',
    component: () => <RoleBindingDetails />,
  },
  clusterRoleBinding: {
    path: '/clusterrolebinding/:name',
    exact: true,
    name: 'Role Binding',
    sidebar: 'roleBindings',
    component: () => <RoleBindingDetails />,
  },
  clusterRoleBindings: {
    path: '/clusterrolebindings',
    exact: true,
    sidebar: 'roleBindings',
    component: () => <RoleBindingList />,
  },
  secrets: {
    path: '/secrets',
    exact: true,
    name: 'Secrets',
    sidebar: 'secrets',
    component: () => <SecretList />,
  },
  secret: {
    path: '/secrets/:namespace/:name',
    exact: true,
    sidebar: 'secrets',
    component: () => <SecretDetails />,
  },
  horizontalPodAutoscalers: {
    path: '/horizontalpodautoscalers',
    exact: true,
    name: 'Horizontal Pod Autoscalers',
    sidebar: 'horizontalPodAutoscalers',
    component: () => <HpaList />,
  },
  horizontalPodAutoscaler: {
    path: '/horizontalpodautoscalers/:namespace/:name',
    exact: true,
    name: 'Horizontal Pod Autoscaler',
    sidebar: 'horizontalPodAutoscalers',
    component: () => <HpaDetails />,
  },
  podDisruptionBudgets: {
    path: '/poddisruptionbudgets',
    exact: true,
    name: 'Pod Disruption Budgets',
    sidebar: 'podDisruptionBudgets',
    component: () => <PDBList />,
  },
  podDisruptionBudget: {
    path: '/poddisruptionbudgets/:namespace/:name',
    exact: true,
    name: 'Pod Disruption Budget',
    sidebar: 'podDisruptionBudgets',
    component: () => <PDBDetails />,
  },
  podgroups: {
    path: '/podgroups',
    exact: true,
    name: 'Pod Groups',
    sidebar: 'podGroups',
    component: () => <PodGroupList />,
  },
  PodGroup: {
    path: '/podgroups/:namespace/:name',
    exact: true,
    name: 'Pod Group',
    sidebar: 'podGroups',
    component: () => <PodGroupDetails />,
  },
  compositepodgroups: {
    path: '/compositepodgroups',
    exact: true,
    name: 'Composite Pod Groups',
    sidebar: 'compositePodGroups',
    component: () => <CompositePodGroupList />,
  },
  CompositePodGroup: {
    path: '/compositepodgroups/:namespace/:name',
    exact: true,
    name: 'Composite Pod Group',
    sidebar: 'compositePodGroups',
    component: () => <CompositePodGroupDetails />,
  },
  // The 'workloads' route name is taken by the Workloads overview page, so the
  // scheduling.k8s.io Workload uses 'schedulingWorkloads' as its list route.
  schedulingWorkloads: {
    path: '/scheduling/workloads',
    exact: true,
    name: 'Workloads (scheduling)',
    sidebar: 'schedulingWorkloads',
    component: () => <SchedulingWorkloadList />,
  },
  Workload: {
    path: '/scheduling/workloads/:namespace/:name',
    exact: true,
    name: 'Workload',
    sidebar: 'schedulingWorkloads',
    component: () => <SchedulingWorkloadDetails />,
  },
  deviceclasses: {
    path: '/deviceclasses',
    exact: true,
    name: 'Device Classes',
    sidebar: 'deviceClasses',
    component: () => <DeviceClassList />,
  },
  deviceClass: {
    path: '/deviceclasses/:name',
    exact: true,
    name: 'Device Class',
    sidebar: 'deviceClasses',
    component: () => <DeviceClassDetails />,
  },
  resourceclaims: {
    path: '/resourceclaims',
    exact: true,
    name: 'Resource Claims',
    sidebar: 'resourceClaims',
    component: () => <ResourceClaimList />,
  },
  resourceClaim: {
    path: '/resourceclaims/:namespace/:name',
    exact: true,
    name: 'Resource Claim',
    sidebar: 'resourceClaims',
    component: () => <ResourceClaimDetails />,
  },
  resourceclaimtemplates: {
    path: '/resourceclaimtemplates',
    exact: true,
    name: 'Resource Claim Templates',
    sidebar: 'resourceClaimTemplates',
    component: () => <ResourceClaimTemplateList />,
  },
  resourceClaimTemplate: {
    path: '/resourceclaimtemplates/:namespace/:name',
    exact: true,
    name: 'Resource Claim Template',
    sidebar: 'resourceClaimTemplates',
    component: () => <ResourceClaimTemplateDetails />,
  },
  resourceslices: {
    path: '/resourceslices',
    exact: true,
    name: 'Resource Slices',
    sidebar: 'resourceSlices',
    component: () => <ResourceSliceList />,
  },
  resourceSlice: {
    path: '/resourceslices/:name',
    exact: true,
    name: 'Resource Slice',
    sidebar: 'resourceSlices',
    component: () => <ResourceSliceDetails />,
  },
  poolAvailability: {
    path: '/poolavailability',
    exact: true,
    name: 'Pool Availability',
    sidebar: 'poolAvailability',
    component: () => <PoolAvailability />,
  },
  priorityclasses: {
    path: '/priorityclasses',
    exact: true,
    name: 'Priority Classes',
    sidebar: 'priorityClasses',
    component: () => <PriorityClassList />,
  },
  priorityClass: {
    path: '/priorityclasses/:name',
    exact: true,
    name: 'PriorityClass',
    sidebar: 'priorityClasses',
    component: () => <PriorityClassDetails />,
  },
  resourceQuotas: {
    path: '/resourcequotas',
    exact: true,
    name: 'Resource Quotas',
    sidebar: 'resourceQuotas',
    component: () => <ResourceQuotaList />,
  },
  resourceQuota: {
    path: '/resourcequotas/:namespace/:name',
    exact: true,
    name: 'Resource Quota',
    sidebar: 'resourceQuotas',
    component: () => <ResourceQuotaDetails />,
  },
  leases: {
    path: '/leases',
    exact: true,
    name: 'Leases',
    sidebar: 'leases',
    component: () => <LeaseList />,
  },
  lease: {
    path: '/leases/:namespace/:name',
    exact: true,
    name: 'Lease',
    sidebar: 'leases',
    component: () => <LeaseDetails />,
  },
  runtimeClasses: {
    path: '/runtimeclasses',
    exact: true,
    name: 'Runtime Classes',
    sidebar: 'runtimeClasses',
    component: () => <RuntimeClassList />,
  },
  runtimeClass: {
    path: '/runtimeclasses/:name',
    exact: true,
    name: 'Runtime Class',
    sidebar: 'runtimeClasses',
    component: () => <RuntimeClassDetails />,
  },
  limitRanges: {
    path: '/limitranges',
    exact: true,
    name: 'Limit Ranges',
    sidebar: 'limitRanges',
    component: () => <LimitRangeList />,
  },
  limitRange: {
    path: '/limitranges/:namespace/:name',
    exact: true,
    name: 'Limit Range',
    sidebar: 'limitRanges',
    component: () => <LimitRangeDetails />,
  },
  mutatingWebhookConfigurations: {
    path: '/mutatingwebhookconfigurations',
    exact: true,
    name: 'Mutating Webhook Configurations',
    sidebar: 'mutatingWebhookConfigurations',
    component: () => <MutatingWebhookConfigList />,
  },
  mutatingWebhookConfiguration: {
    path: '/mutatingwebhookconfigurations/:name',
    exact: true,
    name: 'Mutating Webhook Configuration',
    sidebar: 'mutatingWebhookConfigurations',
    component: () => <MutatingWebhookConfigurationDetails />,
  },
  mutatingAdmissionPolicies: {
    path: '/mutatingadmissionpolicies',
    exact: true,
    name: 'Mutating Admission Policies',
    sidebar: 'mutatingAdmissionPolicies',
    component: () => <MutatingAdmissionPolicyList />,
  },
  mutatingAdmissionPolicy: {
    path: '/mutatingadmissionpolicies/:name',
    exact: true,
    name: 'Mutating Admission Policy',
    sidebar: 'mutatingAdmissionPolicies',
    component: () => <MutatingAdmissionPolicyDetails />,
  },
  mutatingAdmissionPolicyBindings: {
    path: '/mutatingadmissionpolicybindings',
    exact: true,
    name: 'Mutating Admission Policy Bindings',
    sidebar: 'mutatingAdmissionPolicyBindings',
    component: () => <MutatingAdmissionPolicyBindingList />,
  },
  mutatingAdmissionPolicyBinding: {
    path: '/mutatingadmissionpolicybindings/:name',
    exact: true,
    name: 'Mutating Admission Policy Binding',
    sidebar: 'mutatingAdmissionPolicyBindings',
    component: () => <MutatingAdmissionPolicyBindingDetails />,
  },
  validatingWebhookConfigurations: {
    path: '/validatingwebhookconfigurations',
    exact: true,
    name: 'Validating Webhook Configurations',
    sidebar: 'validatingWebhookConfigurations',
    component: () => <ValidatingWebhookConfigurationList />,
  },
  validatingWebhookConfiguration: {
    path: '/validatingwebhookconfigurations/:name',
    exact: true,
    name: 'Validating Webhook Configuration',
    sidebar: 'validatingWebhookConfigurations',
    component: () => <ValidatingWebhookConfigurationDetails />,
  },
  verticalPodAutoscalers: {
    path: '/verticalpodautoscalers',
    exact: true,
    name: 'Vertical Pod Autoscalers',
    sidebar: 'verticalPodAutoscalers',
    component: () => <VpaList />,
  },
  verticalPodAutoscaler: {
    path: '/verticalpodautoscalers/:namespace/:name',
    exact: true,
    name: 'Vertical Pod Autoscaler',
    sidebar: 'verticalPodAutoscalers',
    component: () => <VpaDetails />,
  },
  token: {
    path: '/token',
    exact: true,
    name: 'Token',
    sidebar: null,
    noAuthRequired: true,
    component: () => <AuthToken />,
  },
  oidcAuth: {
    path: '/auth',
    name: 'OidcAuth',
    sidebar: null,
    useClusterURL: false,
    noAuthRequired: true,
    component: () => <OIDCAuth />,
  },
  login: {
    path: '/login',
    exact: true,
    name: 'Login',
    sidebar: null,
    noAuthRequired: true,
    component: () => (
      <AuthChooser>
        <LocaleSelect />
      </AuthChooser>
    ),
  },
  encodedClusterLogin: {
    path: '/encoded-clusters/:encodedCluster/login',
    exact: true,
    name: 'Login',
    sidebar: null,
    useClusterURL: false,
    noAuthRequired: true,
    component: () => (
      <AuthChooser>
        <LocaleSelect />
      </AuthChooser>
    ),
  },
  crds: {
    path: '/crds',
    exact: true,
    name: 'CRDs',
    sidebar: 'crds',
    component: () => <CustomResourceDefinitionList />,
  },
  crd: {
    path: '/crds/:name',
    exact: true,
    name: 'CRD',
    sidebar: 'crds',
    component: () => <CustomResourceDefinitionDetails />,
  },
  customresource: {
    path: '/customresources/:crd/:namespace/:crName',
    exact: true,
    name: 'Custom Resource',
    sidebar: 'customresources',
    component: () => <CustomResourceDetails />,
  },
  customresources: {
    path: '/customresources/:crd',
    exact: true,
    name: 'Custom Resources',
    sidebar: 'customresources',
    component: () => <CustomResourceList />,
  },
  crs: {
    path: '/crs',
    exact: true,
    name: 'CRInstances',
    sidebar: 'crs',
    component: () => <CrInstanceList />,
  },
  notifications: {
    path: '/notifications',
    exact: true,
    useClusterURL: false,
    name: 'Notifications',
    sidebar: {
      item: 'notifications',
      sidebar: DefaultSidebars.HOME,
    },
    noAuthRequired: true,
    component: () => (
      <PageGrid>
        <NotificationList />
      </PageGrid>
    ),
  },
  settings: {
    path: '/settings/general',
    exact: true,
    name: 'Settings',
    sidebar: {
      item: 'settingsGeneral',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: () => (
      <PageGrid>
        <Settings />
      </PageGrid>
    ),
  },
  settingsClusters: {
    path: '/settings/clusters',
    exact: true,
    name: 'Clusters',
    sidebar: 'settingsClusters',
    useClusterURL: false,
    noAuthRequired: true,
    component: () => (
      <PageGrid>
        <SettingsClusters />
      </PageGrid>
    ),
  },
  settingsCluster: {
    path: '/settings',
    exact: true,
    name: 'Cluster Settings',
    sidebar: {
      item: 'settingsCluster',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: true,
    noAuthRequired: true,
    component: SettingsClusterRedirect,
  },
  settingsClusterHomeContext: {
    path: '/settings/cluster',
    exact: true,
    name: 'Cluster Settings',
    sidebar: {
      item: 'settingsCluster',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: () => (
      <PageGrid>
        <SettingsCluster />
      </PageGrid>
    ),
  },
  // DISABLED UNTIL DATA HOOK UP
  plugins: {
    path: '/settings/plugins',
    exact: true,
    name: 'Plugins',
    sidebar: {
      item: 'plugins',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: () => <PluginSettings />,
  },
  pluginDetails: {
    path: '/settings/plugins/:name/:type?',
    exact: true,
    name: 'Plugin Details',
    sidebar: {
      item: 'plugins',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    component: () => <PluginSettingsDetails />,
  },
  portforwards: {
    path: '/portforwards',
    exact: true,
    name: 'PortForwards',
    sidebar: 'portforwards',
    disabled: !isElectron(),
    component: () => <PortForwardingList />,
  },
  loadKubeConfig: {
    path: '/load-kube-config',
    exact: true,
    name: 'Load KubeConfig',
    sidebar: null,
    useClusterURL: false,
    noAuthRequired: true,
    disabled: !isElectron(),
    component: () => <KubeConfigLoader />,
  },
  addCluster: {
    path: '/add-cluster',
    exact: true,
    name: 'Add Cluster',
    sidebar: {
      item: 'addCluster',
      sidebar: DefaultSidebars.HOME,
    },
    useClusterURL: false,
    noAuthRequired: true,
    disabled: !isElectron(),
    component: () => <AddCluster open onChoice={() => {}} />,
  },
  map: {
    path: '/map',
    exact: true,
    name: 'Map',
    sidebar: 'map',
    isFullWidth: true,
    component: () => <LazyGraphView height="100%" />,
  },
};

setDefaultRoutes(defaultRoutes);

export { NotFoundRoute } from './notFoundRoute';
