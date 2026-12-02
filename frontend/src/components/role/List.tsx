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

export default function RoleList({ namespaces, defaultTab = 'roles' }: RoleListProps) {
  const { t } = useTranslation(['glossary']);
  const [activeTab, setActiveTab] = React.useState<RoleListTab>(defaultTab);
  const history = useHistory();
  const location = useLocation();

  React.useEffect(() => {
    setActiveTab(defaultTab);
  }, [defaultTab]);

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
        history.push(`${targetUrl}${location.search}`);
      }
    }
  };

  const title = (
    <>
      <SectionFilterHeader
        title={isClusterRoles ? t('glossary|Cluster Roles') : t('glossary|Roles')}
        titleSideActions={[
          <CreateResourceButton key="create" resourceClass={isClusterRoles ? ClusterRole : Role} />,
        ]}
        noNamespaceFilter={isClusterRoles}
      />
      <Box sx={{ borderBottom: 1, borderColor: 'divider', mx: 2, mb: 2 }}>
        <Tabs value={activeTab} onChange={handleTabChange} aria-label={t('glossary|Roles')}>
          <Tab label={t('glossary|Roles')} value="roles" />
          <Tab label={t('glossary|Cluster Roles')} value="clusterroles" />
        </Tabs>
      </Box>
    </>
  );

  if (isClusterRoles) {
    return (
      <ResourceListView
        key="clusterroles"
        title={title}
        headerProps={{ noNamespaceFilter: true }}
        resourceClass={ClusterRole}
        columns={['name', 'cluster', 'labels', 'age']}
        id="headlamp-clusterroles"
      />
    );
  }

  return (
    <ResourceListView
      key="roles"
      title={title}
      headerProps={{ noNamespaceFilter: false }}
      resourceClass={Role}
      namespaces={namespaces}
      columns={['name', 'namespace', 'cluster', 'labels', 'age']}
      id="headlamp-roles"
    />
  );
}
