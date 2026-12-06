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
import { getClusterPathParam } from '../../lib/cluster';
import ClusterRole from '../../lib/k8s/clusterRole';
import Role from '../../lib/k8s/role';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { CreateResourceButton } from '../common/CreateResourceButton';
import ResourceListView from '../common/Resource/ResourceListView';
import SectionFilterHeader from '../common/SectionFilterHeader';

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
  const [activeTab, setActiveTab] = React.useState<RoleListTab>(defaultTab);
  const history = useHistory();
  const location = useLocation<RoleListLocationState | undefined>();
  const tabRefs = React.useRef<Partial<Record<RoleListTab, HTMLElement | null>>>({});

  React.useEffect(() => {
    setActiveTab(defaultTab);
  }, [defaultTab]);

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
    if (
      cluster &&
      (location.pathname.endsWith('/roles') || location.pathname.endsWith('/clusterroles'))
    ) {
      const targetRoute = nextTab === 'clusterroles' ? 'clusterRoles' : 'roles';
      const targetUrl = createRouteURL(targetRoute, { cluster });
      if (targetUrl && targetUrl !== location.pathname) {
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
        titleSideActions={[
          <CreateResourceButton key="create" resourceClass={isClusterRoles ? ClusterRole : Role} />,
        ]}
        noNamespaceFilter={isClusterRoles}
      />
      <Box sx={{ borderBottom: 1, borderColor: 'divider', mx: 2, mb: 2 }}>
        <Tabs value={activeTab} onChange={handleTabChange} aria-label={t('glossary|Roles')}>
          <Tab
            ref={el => {
              tabRefs.current.roles = el;
            }}
            label={t('glossary|Roles')}
            value="roles"
          />
          <Tab
            ref={el => {
              tabRefs.current.clusterroles = el;
            }}
            label={t('glossary|Cluster Roles')}
            value="clusterroles"
          />
        </Tabs>
      </Box>
      {isClusterRoles ? (
        <ResourceListView
          key="clusterroles"
          title={null}
          headerProps={{ noNamespaceFilter: true }}
          resourceClass={ClusterRole}
          columns={['name', 'cluster', 'labels', 'age']}
          id="headlamp-clusterroles"
        />
      ) : (
        <ResourceListView
          key="roles"
          title={null}
          headerProps={{ noNamespaceFilter: false }}
          resourceClass={Role}
          namespaces={namespaces}
          columns={['name', 'namespace', 'cluster', 'labels', 'age']}
          id="headlamp-roles"
        />
      )}
    </Box>
  );
}
