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

import { useTheme } from '@mui/material/styles';
import _ from 'lodash';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getClusterAppearanceFromMeta } from '../../helpers/clusterAppearance';
import { hasConfiguredClusterSources } from '../../helpers/clusterPresentation';
import { isElectron } from '../../helpers/isElectron';
import { useClusterPresentation } from '../../helpers/useClusterPresentation';
import { formatClusterPathParam } from '../../lib/cluster';
import { useClustersConf, useSelectedClusters } from '../../lib/k8s';
import ClusterTrustBundle from '../../lib/k8s/clusterTrustBundle';
import CRD from '../../lib/k8s/crd';
import DeviceClass from '../../lib/k8s/deviceClass';
import { useGatewayL4RouteAvailability } from '../../lib/k8s/gatewayL4RouteAvailability';
import { useIsResourceServed } from '../../lib/k8s/resourceAvailability';
import ResourcePoolStatusRequest from '../../lib/k8s/resourcePoolStatusRequest';
import {
  useCompositePodGroupClusters,
  useSchedulingApisEnabled,
} from '../../lib/k8s/schedulingApis';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { getRoute } from '../../lib/router/getRoute';
import { useTypedSelector } from '../../redux/hooks';
import { selectEffectiveSettings } from '../../settings/useAdminSettings';
import { DefaultSidebars, SidebarEntryProps, SidebarItemProps } from '.';
import ClusterBadge from './ClusterBadge';

/** Iterates over every entry in the list, including children */
const forEachEntry = (items: SidebarItemProps[], cb: (item: SidebarItemProps) => void) => {
  items.forEach(it => {
    cb(it);
    if (it.subList) {
      forEachEntry(it.subList, cb);
    }
  });
};

const sortSidebarItems = (items: SidebarItemProps[]): SidebarItemProps[] => {
  const homeItems = items.filter(({ name }) => name === 'home');
  const otherItems = items
    .filter(({ name }) => name !== 'home')
    .sort((a, b) => {
      const aLabel = ((a.label ?? a.name) + '').toLowerCase();
      const bLabel = ((b.label ?? b.name) + '').toLowerCase();
      return aLabel.localeCompare(bLabel);
    });
  return [...homeItems, ...otherItems].map(item => ({
    ...item,
    subList: item.subList ? sortSidebarItems(item.subList) : undefined,
  }));
};

export const useSidebarItems = (sidebarName: string = DefaultSidebars.IN_CLUSTER) => {
  const clusters = useTypedSelector(state => state.config.clusters) ?? {};
  const settings = useTypedSelector(selectEffectiveSettings);
  const customSidebarEntries = useTypedSelector(state => state.sidebar.entries);
  const customSidebarFilters = useTypedSelector(state => state.sidebar.filters);
  const customHomeSidebarFilters = useTypedSelector(state => state.sidebar.homeFilters);
  const customRoutes = useTypedSelector(state => state.routes?.routes);
  const { getLabel, sources } = useClusterPresentation();
  const shouldShowHomeItem =
    isElectron() || Object.keys(clusters).length !== 1 || hasConfiguredClusterSources(sources);
  const selectedClusters = useSelectedClusters();
  const allClustersConf = useClustersConf();
  const { t } = useTranslation();
  const theme = useTheme();

  const { data: availableGatewayL4RouteKinds } = useGatewayL4RouteAvailability();
  const gatewayKinds = useMemo(
    () => new Set(availableGatewayL4RouteKinds),
    [availableGatewayL4RouteKinds]
  );

  const [crds, error] = CRD.useList();
  if (error !== null) {
    console.error('Failed to fetch CRDs:', error);
  }

  const schedulingWorkloadsEnabled = useSchedulingApisEnabled();

  // Trust bundles sit behind their own feature gate, so only offer them on clusters
  // that actually serve the resource.
  const clusterTrustBundlesEnabled = useIsResourceServed(ClusterTrustBundle);

  // Dynamic resource allocation is stable from Kubernetes 1.34, so only show the
  // Devices section on clusters that serve resource.k8s.io/v1.
  const devicesEnabled = useIsResourceServed(DeviceClass);
  const poolStatusEnabled = useIsResourceServed(ResourcePoolStatusRequest);

  // CompositePodGroup needs its own feature gate on top, and unlike the flat resources
  // it is only ever served by v1alpha3, so ask for the resource itself.
  const compositePodGroupsEnabled = useCompositePodGroupClusters().length > 0;

  const crdsSidebarEntries = useMemo(() => {
    const crdsSidebarEntries: SidebarItemProps[] = [];
    if (sidebarName !== DefaultSidebars.IN_CLUSTER) {
      return crdsSidebarEntries;
    }

    if (crds === null) {
      return crdsSidebarEntries;
    }

    const entriesGroup = new Map<string, SidebarItemProps>();
    crds.forEach(item => {
      // A partially-populated CRD (transient watch update, in-flight refetch)
      // can arrive with `spec.names` or `spec.group` undefined. Skip those
      // rather than crash the whole sidebar via `Cannot read properties of
      // undefined (reading 'kind')`; the CRD will re-render into the sidebar
      // on a later fetch once the spec is fully populated (#4824).
      const group = item.jsonData.spec?.group;
      const kind = item.jsonData.spec?.names?.kind;
      if (!group || !kind) {
        return;
      }
      if (!entriesGroup.has(group)) {
        entriesGroup.set(group, {
          name: `group-${group}`,
          label: group,
          isCR: true,
          subList: [
            {
              name: item.jsonData.metadata.name,
              label: kind,
              isCR: true,
            },
          ],
        });
      } else {
        const entryGroup = entriesGroup.get(group);
        if (entryGroup?.subList) {
          const crdName = item.jsonData.metadata.name;

          if (!entryGroup.subList.some(subItem => subItem.name === crdName)) {
            entryGroup.subList.push({
              name: crdName,
              label: kind,
              isCR: true,
            });
          }
        }
      }
    });
    entriesGroup.forEach(item => {
      crdsSidebarEntries.push(item);
    });
    return sortSidebarItems(crdsSidebarEntries);
  }, [sidebarName, crds]);

  const sidebars = useMemo(() => {
    // Create cluster badges for sidebar
    const clusterBadgesSubtitle =
      selectedClusters.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' }}>
          {selectedClusters.map(clusterName => {
            const appearance = getClusterAppearanceFromMeta(clusterName);
            return (
              <ClusterBadge
                key={clusterName}
                name={getLabel(clusterName).name}
                secondary={getLabel(clusterName).secondary}
                accentColor={
                  appearance.accentColor ||
                  theme.palette.getContrastText(theme.palette.text.primary)
                }
                icon={appearance.icon}
              />
            );
          })}
        </div>
      ) : undefined;

    const homeItems: SidebarItemProps[] = [
      {
        name: 'home',
        icon: shouldShowHomeItem ? 'mdi:home' : 'mdi:hexagon-multiple-outline',
        label: shouldShowHomeItem ? t('translation|Home') : t('glossary|Cluster'),
        url: shouldShowHomeItem
          ? '/'
          : createRouteURL('cluster', {
              clusterPathParam: formatClusterPathParam([Object.keys(clusters)[0]]),
            }),
        divider: !shouldShowHomeItem,
      },
      {
        name: 'notifications',
        icon: 'mdi:bell',
        label: t('translation|Notifications'),
        url: '/notifications',
      },
      {
        name: 'settings',
        icon: 'mdi:cog',
        label: t('translation|Settings'),
        url: '/settings/general',
        subList: [
          {
            name: 'settingsGeneral',
            label: t('translation|General'),
            url: '/settings/general',
          },
          {
            name: 'plugins',
            label: t('translation|Plugins'),
            url: '/settings/plugins',
          },
          {
            name: 'settingsCluster',
            label: t('glossary|Cluster'),
            url: '/settings/cluster',
          },
        ],
      },
    ];
    const inClusterItems: SidebarItemProps[] = [
      {
        name: 'home',
        icon: 'mdi:home',
        label: t('translation|Home'),
        url: '/',
        hide: !shouldShowHomeItem,
      },

      {
        name: 'cluster',
        label: selectedClusters.length ? t('Clusters') : t('glossary|Cluster'),
        subtitle: clusterBadgesSubtitle,
        icon: 'mdi:hexagon-multiple-outline',
        subList: [
          {
            name: 'cluster',
            label: t('translation|Overview'),
          },
          {
            name: 'namespaces',
            label: t('glossary|Namespaces'),
          },
          {
            name: 'nodes',
            label: t('glossary|Nodes'),
          },
          {
            name: 'advancedSearch',
            label: t('Advanced Search (Beta)'),
          },
        ],
      },
      {
        name: 'map',
        icon: 'mdi:map',
        label: t('glossary|Map'),
      },
      {
        name: 'workloads',
        label: t('glossary|Workloads'),
        icon: 'mdi:circle-slice-2',
        subList: [
          {
            name: 'workloads',
            label: t('translation|Overview'),
          },
          {
            name: 'Pods',
            label: t('glossary|Pods'),
          },
          {
            name: 'Deployments',
            label: t('glossary|Deployments'),
          },
          {
            name: 'StatefulSets',
            label: t('glossary|Stateful Sets'),
          },
          {
            name: 'DaemonSets',
            label: t('glossary|Daemon Sets'),
          },
          {
            name: 'ReplicaSets',
            label: t('glossary|Replica Sets'),
          },
          {
            name: 'Jobs',
            label: t('glossary|Jobs'),
          },
          {
            name: 'CronJobs',
            label: t('glossary|CronJobs'),
          },
          {
            name: 'JobSets',
            label: t('glossary|Job Sets'),
          },
          {
            name: 'LeaderWorkerSets',
            label: t('glossary|Leader Worker Sets'),
          },
        ],
      },
      {
        name: 'storage',
        label: t('glossary|Storage'),
        icon: 'mdi:database',
        subList: [
          {
            name: 'persistentVolumeClaims',
            label: t('glossary|Persistent Volume Claims'),
          },
          {
            name: 'persistentVolumes',
            label: t('glossary|Persistent Volumes'),
          },
          {
            name: 'storageClasses',
            label: t('glossary|Storage Classes'),
          },
          {
            name: 'volumeAttributesClasses',
            label: t('glossary|Volume Attributes Classes'),
          },
        ],
      },
      {
        name: 'network',
        label: t('glossary|Network'),
        icon: 'mdi:folder-network-outline',
        subList: [
          {
            name: 'services',
            label: t('glossary|Services'),
          },
          {
            name: 'endpoints',
            label: t('glossary|Endpoints'),
          },
          {
            name: 'endpointslices',
            label: t('glossary|Endpoint Slices'),
          },
          {
            name: 'ingresses',
            label: t('glossary|Ingresses'),
          },
          {
            name: 'ingressclasses',
            label: t('glossary|Ingress Classes'),
          },
          {
            name: 'portforwards',
            label: t('glossary|Port Forwarding'),
            hide: !isElectron(),
          },
          {
            name: 'NetworkPolicies',
            label: t('glossary|Network Policies'),
          },
        ],
      },
      {
        name: 'gatewayapi',
        label: t('glossary|Gateway (beta)'),
        icon: 'mdi:lan-connect',
        subList: [
          {
            name: 'gateways',
            label: t('glossary|Gateways'),
          },
          {
            name: 'gatewayclasses',
            label: t('glossary|Gateway Classes'),
          },
          {
            name: 'httproutes',
            label: t('glossary|HTTP Routes'),
          },
          {
            name: 'grpcroutes',
            label: t('glossary|GRPC Routes'),
          },
          ...(gatewayKinds.has('TCPRoute')
            ? [
                {
                  name: 'tcproutes',
                  label: t('glossary|TCP Routes'),
                },
              ]
            : []),
          ...(gatewayKinds.has('UDPRoute')
            ? [
                {
                  name: 'udproutes',
                  label: t('glossary|UDP Routes'),
                },
              ]
            : []),
          {
            name: 'referencegrants',
            label: t('glossary|Reference Grants'),
          },
          {
            name: 'backendtlspolicies',
            label: t('glossary|BackendTLSPolicies'),
          },
          {
            name: 'backendtrafficpolicies',
            label: t('glossary|BackendTrafficPolicies'),
          },
        ],
      },
      {
        name: 'security',
        label: t('glossary|Security'),
        icon: 'mdi:lock',
        subList: [
          {
            name: 'serviceAccounts',
            label: t('glossary|Service Accounts'),
          },
          ...(clusterTrustBundlesEnabled
            ? [
                {
                  name: 'clusterTrustBundles',
                  label: t('glossary|Cluster Trust Bundles'),
                },
              ]
            : []),
          {
            name: 'certificateSigningRequests',
            label: t('glossary|Certificate Signing Requests'),
          },
          {
            name: 'roles',
            label: t('glossary|Roles'),
          },
          {
            name: 'roleBindings',
            label: t('glossary|Role Bindings'),
          },
        ],
      },
      {
        name: 'config',
        label: t('glossary|Configuration'),
        icon: 'mdi:format-list-checks',
        subList: [
          {
            name: 'configMaps',
            label: t('glossary|Config Maps'),
          },
          {
            name: 'secrets',
            label: t('glossary|Secrets'),
          },
          {
            name: 'horizontalPodAutoscalers',
            label: t('glossary|HPAs'),
          },
          {
            name: 'verticalPodAutoscalers',
            label: t('glossary|VPAs'),
          },
          {
            name: 'podDisruptionBudgets',
            label: t('glossary|Pod Disruption Budgets'),
          },
          {
            name: 'resourceQuotas',
            label: t('glossary|Resource Quotas'),
          },
          {
            name: 'limitRanges',
            label: t('glossary|Limit Ranges'),
          },
          {
            name: 'priorityClasses',
            label: t('glossary|Priority Classes'),
          },
          {
            name: 'runtimeClasses',
            label: t('glossary|Runtime Classes'),
          },
          {
            name: 'leases',
            label: t('glossary|Leases'),
          },
          {
            name: 'mutatingWebhookConfigurations',
            label: t('glossary|Mutating Webhook Configurations'),
          },
          {
            name: 'mutatingAdmissionPolicies',
            label: t('glossary|Mutating Admission Policies'),
          },
          {
            name: 'mutatingAdmissionPolicyBindings',
            label: t('glossary|Mutating Admission Policy Bindings'),
          },
          {
            name: 'validatingWebhookConfigurations',
            label: t('glossary|Validating Webhook Configurations'),
          },
        ],
      },
    ];

    if (devicesEnabled) {
      inClusterItems.push({
        name: 'devices',
        label: t('glossary|Devices (alpha)'),
        icon: 'mdi:expansion-card',
        subList: [
          {
            name: 'deviceClasses',
            label: t('glossary|Device Classes'),
          },
          {
            name: 'resourceClaims',
            label: t('glossary|Resource Claims'),
          },
          {
            name: 'resourceClaimTemplates',
            label: t('glossary|Resource Claim Templates'),
          },
          {
            name: 'resourceSlices',
            label: t('glossary|Resource Slices'),
          },
          ...(poolStatusEnabled
            ? [
                {
                  name: 'poolAvailability',
                  label: t('glossary|Pool Availability'),
                },
              ]
            : []),
        ],
      });
    }

    if (schedulingWorkloadsEnabled) {
      inClusterItems.push({
        name: 'scheduling',
        label: t('glossary|Scheduling (alpha)'),
        icon: 'mdi:group',
        subList: [
          {
            name: 'podGroups',
            label: t('glossary|Pod Groups'),
          },
          ...(compositePodGroupsEnabled
            ? [
                {
                  name: 'compositePodGroups',
                  label: t('glossary|Composite Pod Groups'),
                },
              ]
            : []),
          {
            name: 'schedulingWorkloads',
            label: t('glossary|Workloads'),
          },
        ],
      });
    }

    if (crdsSidebarEntries.length !== 0) {
      const sublist: SidebarItemProps[] = [
        {
          name: 'crds',
          label: t('translation|Definitions'),
        },
        {
          name: 'crs',
          label: t('translation|Instances'),
          divider: true,
        },
      ];

      crdsSidebarEntries.forEach(item => {
        sublist.push(item);
      });
      inClusterItems.push({
        name: 'crds',
        label: t('glossary|Custom Resources'),
        icon: 'mdi:puzzle',
        subList: sublist,
      });
    } else {
      inClusterItems.push({
        name: 'crds',
        label: t('glossary|Custom Resources'),
        icon: 'mdi:puzzle',
        subList: [
          {
            name: 'crds',
            label: t('translation|Definitions'),
          },
          {
            name: 'crs',
            label: t('translation|Instances'),
          },
        ],
      });
    }

    // List of sidebars, they act as roots for the sidebar tree
    const sidebarsList: SidebarItemProps[] = [
      { name: DefaultSidebars.HOME, subList: homeItems, label: '' },
      { name: DefaultSidebars.IN_CLUSTER, subList: inClusterItems, label: '' },
    ];

    // Create a copy of all the custom entries so we don't accidentaly mutate them
    const customEntries = _.cloneDeep(Object.values(customSidebarEntries));

    // Lookup map of every sidebar entry
    const entryLookup = new Map<string, SidebarItemProps>();

    // Put all the entries in the map, preserving outer built-in groups when a same-named destination child exists
    forEachEntry(sidebarsList, item => {
      const existing = entryLookup.get(item.name);
      if (!existing?.subList || item.subList) {
        entryLookup.set(item.name, item);
      }
    });
    forEachEntry(customEntries, item => entryLookup.set(item.name, item));

    // Place all custom entries in the tree
    customEntries.forEach(item => {
      if (item.parent) {
        const parentEntry = entryLookup.get(item.parent);
        if (!parentEntry) {
          return;
        }
        parentEntry.subList ??= [];
        parentEntry?.subList?.push(item);
      } else {
        const sidebar = item.sidebar ?? DefaultSidebars.IN_CLUSTER;
        let sidebarEntry = entryLookup.get(sidebar);

        // Create the sidebar entry if it doesn't exist
        if (!sidebarEntry) {
          sidebarEntry = { name: sidebar, subList: [], label: '' };
          sidebarsList.push(sidebarEntry);
          entryLookup.set(sidebar, sidebarEntry);
        }

        sidebarEntry.subList?.push(item);
      }
    });

    const hasNamedRouteDestination = (entry: SidebarItemProps) => {
      if (entry.isCR && !entry.name.startsWith('group-')) {
        return true;
      }
      if (getRoute(entry.name)) {
        return true;
      }
      const normalizedName = entry.name.toLowerCase();
      return Object.entries(customRoutes ?? {}).some(
        ([path, route]) =>
          route.name?.toLowerCase() === normalizedName || path.toLowerCase() === normalizedName
      );
    };

    // Ensure URL- and route-backed parent groups retain navigation via an Overview destination child
    sidebarsList.forEach(sidebarEntry => {
      forEachEntry(sidebarEntry.subList ?? [], item => {
        if (item.entryType === 'subheader' || !item.subList || item.subList.length === 0) {
          return;
        }

        const hasOwnUrl = Boolean(item.url);
        const hasDestination = hasOwnUrl || hasNamedRouteDestination(item);
        if (!hasDestination) {
          return;
        }

        const hasDestinationChild = item.subList.some(
          child =>
            child.name === item.name ||
            (hasOwnUrl &&
              child.url === item.url &&
              Boolean(child.useClusterURL) === Boolean(item.useClusterURL))
        );

        if (!hasDestinationChild) {
          item.subList.unshift({
            name: item.name,
            label: t('translation|Overview'),
            ...(item.url !== undefined ? { url: item.url } : {}),
            ...(item.useClusterURL !== undefined ? { useClusterURL: item.useClusterURL } : {}),
            ...(item.isCR ? { isCR: item.isCR } : {}),
          });
        }
      });
    });

    const sidebars = Object.fromEntries(sidebarsList.map(item => [item.name, item.subList]));

    const filterSublist = (
      item: SidebarItemProps,
      filter: (entry: SidebarEntryProps) => SidebarEntryProps | null
    ): SidebarItemProps | null => {
      const filtered = filter(item);
      if (!filtered) {
        return null;
      }

      const newItem = { ...item, ...filtered };

      if (newItem.subList) {
        newItem.subList = newItem.subList
          .map(it => filterSublist(it, filter))
          .filter((it): it is SidebarItemProps => it !== null);
      }

      return newItem;
    };

    // Filter in-cluster sidebar
    if (customSidebarFilters.length > 0) {
      customSidebarFilters.forEach(customFilter => {
        sidebars[DefaultSidebars.IN_CLUSTER] = sidebars[DefaultSidebars.IN_CLUSTER]!.map(it =>
          filterSublist(it, customFilter)
        ).filter((it): it is SidebarItemProps => it !== null);
      });
    }

    // Filter home sidebar
    if (customHomeSidebarFilters.length > 0) {
      customHomeSidebarFilters.forEach(customFilter => {
        sidebars[DefaultSidebars.HOME] = sidebars[DefaultSidebars.HOME]!.map(it =>
          filterSublist(it, customFilter)
        ).filter((it): it is SidebarItemProps => it !== null);
      });
    }

    return sidebars;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    customSidebarEntries,
    shouldShowHomeItem,
    customSidebarFilters,
    customHomeSidebarFilters,
    customRoutes,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    Object.keys(clusters).join(','),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    selectedClusters.join(','),
    allClustersConf,
    sources,
    getLabel,
    crdsSidebarEntries,
    gatewayKinds,
    clusterTrustBundlesEnabled,
    devicesEnabled,
    poolStatusEnabled,
    schedulingWorkloadsEnabled,
    compositePodGroupsEnabled,
    t,
  ]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const unsortedItems =
    sidebars[sidebarName === '' ? DefaultSidebars.IN_CLUSTER : sidebarName] ?? [];

  const sortedItems = useMemo(() => {
    // Make a copy so that we always start from the original (unsorted) order.
    const itemsCopy = [...unsortedItems];
    return settings?.sidebarSortAlphabetically ? sortSidebarItems(itemsCopy) : itemsCopy;
  }, [unsortedItems, settings.sidebarSortAlphabetically]);

  return sortedItems;
};
