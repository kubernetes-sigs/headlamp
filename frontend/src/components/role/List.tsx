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

import Box from '@mui/material/Box';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useHistory, useLocation } from 'react-router-dom';
import {
  getDiscoveredNamespacesVersion,
  hasAllowedNamespacesRestriction,
  isRestrictedOnlyByDiscovery,
  subscribeDiscoveredNamespaces,
} from '../../helpers/clusterSettings';
import { getCluster, getClusterPathParam } from '../../lib/cluster';
import { useSelectedClusters } from '../../lib/k8s';
import { AllowedNamespacesResolutionContext } from '../../lib/k8s/allowedNamespacesContext';
import { makeListRequests } from '../../lib/k8s/api/v2/useKubeObjectList';
import { getAllowedNamespaces } from '../../lib/k8s/cluster';
import ClusterRole from '../../lib/k8s/clusterRole';
import Role from '../../lib/k8s/role';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { useNamespaces } from '../../redux/filterSlice';
import { CreateResourceButton } from '../common/CreateResourceButton';
import ResourceListView from '../common/Resource/ResourceListView';
import SectionFilterHeader from '../common/SectionFilterHeader';
import { TabPanel } from '../common/Tabs';

export type RoleListTab = 'roles' | 'clusterroles';

export interface RoleListProps {
  namespaces?: string[];
  defaultTab?: RoleListTab;
}

interface RoleListLocationState {
  focusTab?: RoleListTab;
  [key: string]: unknown;
}

export default function RoleList({ namespaces, defaultTab = 'roles' }: RoleListProps) {
  const { t } = useTranslation(['glossary']);
  const tabIdPrefix = React.useId();
  const [activeTab, setActiveTab] = React.useState<RoleListTab>(defaultTab);
  const [prevDefaultTab, setPrevDefaultTab] = React.useState<RoleListTab>(defaultTab);
  const history = useHistory();
  const location = useLocation<RoleListLocationState | undefined>();
  const tabRefs = React.useRef<Partial<Record<RoleListTab, HTMLElement | null>>>({});
  const selectedNamespaces = useNamespaces();
  const clusters = useSelectedClusters();
  const targetCluster = clusters[0] ?? getCluster();
  React.useContext(AllowedNamespacesResolutionContext);
  React.useSyncExternalStore(subscribeDiscoveredNamespaces, getDiscoveredNamespacesVersion);
  const requestedNamespaces = (namespaces ?? selectedNamespaces).filter(Boolean);
  const liftsDiscovery = (currentCluster: string) =>
    requestedNamespaces.length > 0 && isRestrictedOnlyByDiscovery(currentCluster);
  const createNamespaces = targetCluster
    ? makeListRequests(
        [targetCluster],
        currentCluster =>
          liftsDiscovery(currentCluster ?? '') ? [] : getAllowedNamespaces(currentCluster),
        true,
        requestedNamespaces,
        currentCluster =>
          !liftsDiscovery(currentCluster) && hasAllowedNamespacesRestriction(currentCluster)
      )[0]?.namespaces ?? null
    : requestedNamespaces;

  if (defaultTab !== prevDefaultTab) {
    setPrevDefaultTab(defaultTab);
    setActiveTab(defaultTab);
  }

  const focusTab =
    typeof location.state === 'object' && location.state !== null
      ? location.state.focusTab
      : undefined;

  React.useEffect(() => {
    if (focusTab && focusTab === activeTab) {
      tabRefs.current[activeTab]?.focus();
      const restState = {
        ...(typeof location.state === 'object' && location.state !== null ? location.state : {}),
      };
      delete restState.focusTab;
      history.replace({
        pathname: location.pathname,
        search: location.search,
        state: Object.keys(restState).length > 0 ? restState : undefined,
      });
    }
  }, [focusTab, activeTab, history, location.pathname, location.search, location.state]);

  const isClusterRoles = activeTab === 'clusterroles';

  const handleTabChange = (_event: React.SyntheticEvent, nextTab: RoleListTab) => {
    setActiveTab(nextTab);
    const cluster = getClusterPathParam(location.pathname);
    const normalizedPath = location.pathname.replace(/\/+$/, '');
    if (
      cluster &&
      (normalizedPath.endsWith('/roles') || normalizedPath.endsWith('/clusterroles'))
    ) {
      const targetRoute = nextTab === 'clusterroles' ? 'clusterRoles' : 'roles';
      const targetUrl = createRouteURL(targetRoute, { clusterPathParam: cluster });
      if (targetUrl && targetUrl !== normalizedPath) {
        const existingState =
          typeof location.state === 'object' && location.state !== null ? location.state : {};
        history.push({
          pathname: targetUrl,
          search: location.search,
          state: { ...existingState, focusTab: nextTab },
        });
      }
    }
  };

  return (
    <Box py={0}>
      <SectionFilterHeader
        title={isClusterRoles ? t('glossary|Cluster Roles') : t('glossary|Roles')}
        titleSideActions={
          isClusterRoles || createNamespaces !== null
            ? [
                <CreateResourceButton
                  key="create"
                  resourceClass={isClusterRoles ? ClusterRole : Role}
                  cluster={targetCluster ?? undefined}
                  namespaces={isClusterRoles ? undefined : createNamespaces ?? undefined}
                />,
              ]
            : []
        }
        noNamespaceFilter={isClusterRoles}
      />
      <Box sx={{ borderBottom: 1, borderColor: 'divider', mx: 2, mb: 2 }}>
        <Tabs value={activeTab} onChange={handleTabChange} aria-label={t('glossary|Roles')}>
          <Tab
            ref={el => {
              tabRefs.current.roles = el;
            }}
            id={`${tabIdPrefix}-tab-roles`}
            aria-controls={`${tabIdPrefix}-tabpanel-roles`}
            label={t('glossary|Roles')}
            value="roles"
          />
          <Tab
            ref={el => {
              tabRefs.current.clusterroles = el;
            }}
            id={`${tabIdPrefix}-tab-clusterroles`}
            aria-controls={`${tabIdPrefix}-tabpanel-clusterroles`}
            label={t('glossary|Cluster Roles')}
            value="clusterroles"
          />
        </Tabs>
      </Box>
      <TabPanel
        activeValue={isClusterRoles ? 1 : 0}
        index={0}
        id={`${tabIdPrefix}-tabpanel-roles`}
        labeledBy={`${tabIdPrefix}-tab-roles`}
      >
        {!isClusterRoles ? (
          <ResourceListView
            key="roles"
            title={null}
            headerProps={{ noNamespaceFilter: false }}
            resourceClass={Role}
            namespaces={namespaces}
            columns={['name', 'namespace', 'cluster', 'labels', 'age']}
            id="headlamp-roles"
          />
        ) : null}
      </TabPanel>
      <TabPanel
        activeValue={isClusterRoles ? 1 : 0}
        index={1}
        id={`${tabIdPrefix}-tabpanel-clusterroles`}
        labeledBy={`${tabIdPrefix}-tab-clusterroles`}
      >
        {isClusterRoles ? (
          <ResourceListView
            key="clusterroles"
            title={null}
            headerProps={{ noNamespaceFilter: true }}
            resourceClass={ClusterRole}
            columns={['name', 'cluster', 'labels', 'age']}
            id="headlamp-clusterroles"
          />
        ) : null}
      </TabPanel>
    </Box>
  );
}
