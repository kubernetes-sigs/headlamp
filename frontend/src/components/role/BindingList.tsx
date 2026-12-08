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
import ClusterRoleBinding from '../../lib/k8s/clusterRoleBinding';
import RoleBinding from '../../lib/k8s/roleBinding';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { useNamespaces } from '../../redux/filterSlice';
import { CreateResourceButton } from '../common/CreateResourceButton';
import LabelListItem from '../common/LabelListItem';
import Link from '../common/Link';
import ResourceListView from '../common/Resource/ResourceListView';
import { ResourceTableColumn } from '../common/Resource/ResourceTable';
import SectionFilterHeader from '../common/SectionFilterHeader';
import { TabPanel } from '../common/Tabs';
import { LightTooltip } from '../common/Tooltip';

/** Compares two bindings by the names of their subjects of the given kind (e.g. 'User', 'Group', 'ServiceAccount'). */
export function sortBindingsByKind(kind: string) {
  return function (r1: RoleBinding, r2: RoleBinding) {
    const groups1 = r1?.subjects
      ?.filter(subject => subject.kind === kind)
      .map(subject => subject.name);
    const groups2 = r2?.subjects
      ?.filter(subject => subject.kind === kind)
      .map(subject => subject.name);
    if (groups1 && groups2) {
      return groups1.join('').localeCompare(groups2.join(''));
    } else if (groups1) {
      return 1;
    } else if (groups2) {
      return -1;
    } else {
      return 0;
    }
  };
}

function RoleLink(props: { role: string; kind: string; namespace?: string; cluster: string }) {
  const { role, kind, namespace, cluster } = props;

  // A RoleBinding can reference a namespaced Role or a cluster-scoped
  // ClusterRole, so route by roleRef.kind; only a Role lives in the
  // binding's namespace.
  if (kind === 'Role' && namespace) {
    return (
      <Link routeName="role" params={{ name: role, namespace }} activeCluster={cluster} tooltip>
        {role}
      </Link>
    );
  }

  return (
    <Link routeName="clusterrole" params={{ name: role }} activeCluster={cluster} tooltip>
      {role}
    </Link>
  );
}

function getServiceAccounts(binding: RoleBinding) {
  const bindingNamespace = binding.getNamespace();

  return (binding.subjects ?? [])
    .filter(subject => subject.kind === 'ServiceAccount')
    .map(subject => {
      const namespace = subject.namespace || bindingNamespace;
      const label =
        namespace && namespace !== bindingNamespace
          ? `${subject.name} (${namespace})`
          : subject.name;

      return { name: subject.name, namespace, label };
    });
}

function ServiceAccountList(props: { binding: RoleBinding }) {
  const { binding } = props;
  const subjects = getServiceAccounts(binding);

  if (subjects.length === 0) {
    return null;
  }

  return (
    <LightTooltip title={subjects.map(subject => subject.label).join('\n')} interactive>
      <span>
        {subjects.map(({ name, namespace, label }, index) => (
          <React.Fragment key={`${name}__${index}`}>
            {index > 0 && ', '}
            {namespace ? (
              <Link
                routeName="serviceAccount"
                params={{ name, namespace }}
                activeCluster={binding.cluster}
              >
                {label}
              </Link>
            ) : (
              label
            )}
          </React.Fragment>
        ))}
      </span>
    </LightTooltip>
  );
}

function createSharedColumns<T extends RoleBinding | ClusterRoleBinding>(
  t: (key: string) => string
): ResourceTableColumn<T>[] {
  return [
    {
      id: 'role',
      label: t('glossary|Role'),
      getValue: item => item.roleRef.name,
      render: item => (
        <RoleLink
          role={item.roleRef.name}
          kind={item.roleRef.kind}
          namespace={item.getNamespace()}
          cluster={item.cluster}
        />
      ),
    },
    {
      id: 'users',
      label: t('translation|Users'),
      getValue: item =>
        item?.subjects
          ?.filter(s => s.kind === 'User')
          ?.map(s => s.name)
          ?.join(' '),
      render: item => (
        <LabelListItem
          labels={
            item?.subjects
              ?.filter(subject => subject.kind === 'User')
              .map(subject => subject.name) || []
          }
        />
      ),
      sort: sortBindingsByKind('User'),
    },
    {
      id: 'groups',
      label: t('glossary|Groups'),
      getValue: item =>
        item?.subjects
          ?.filter(subject => subject.kind === 'Group')
          ?.map(s => s.name)
          ?.join(' '),
      render: item => (
        <LabelListItem
          labels={
            item?.subjects
              ?.filter(subject => subject.kind === 'Group')
              .map(subject => subject.name) || []
          }
        />
      ),
      sort: sortBindingsByKind('Group'),
    },
    {
      id: 'serviceaccounts',
      label: t('glossary|Service Accounts'),
      getValue: item =>
        getServiceAccounts(item)
          .map(subject => subject.label)
          .join(' '),
      render: item => <ServiceAccountList binding={item} />,
      sort: sortBindingsByKind('ServiceAccount'),
    },
  ];
}

export type RoleBindingListTab = 'rolebindings' | 'clusterrolebindings';

export interface RoleBindingListProps {
  namespaces?: string[];
  defaultTab?: RoleBindingListTab;
}

interface RoleBindingListLocationState {
  focusTab?: RoleBindingListTab;
  [key: string]: unknown;
}

export default function RoleBindingList({
  namespaces,
  defaultTab = 'rolebindings',
}: RoleBindingListProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const tabIdPrefix = React.useId();
  const [activeTab, setActiveTab] = React.useState<RoleBindingListTab>(defaultTab);
  const [prevDefaultTab, setPrevDefaultTab] = React.useState<RoleBindingListTab>(defaultTab);
  const history = useHistory();
  const location = useLocation<RoleBindingListLocationState | undefined>();
  const tabRefs = React.useRef<Partial<Record<RoleBindingListTab, HTMLElement | null>>>({});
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

  const isClusterRoleBindings = activeTab === 'clusterrolebindings';

  const handleTabChange = (_event: React.SyntheticEvent, nextTab: RoleBindingListTab) => {
    setActiveTab(nextTab);
    const cluster = getClusterPathParam(location.pathname);
    const normalizedPath = location.pathname.replace(/\/+$/, '');
    if (
      cluster &&
      (normalizedPath.endsWith('/rolebindings') || normalizedPath.endsWith('/clusterrolebindings'))
    ) {
      const targetRoute =
        nextTab === 'clusterrolebindings' ? 'clusterRoleBindings' : 'roleBindings';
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
        title={
          isClusterRoleBindings ? t('glossary|Cluster Role Bindings') : t('glossary|Role Bindings')
        }
        titleSideActions={
          isClusterRoleBindings || createNamespaces !== null
            ? [
                <CreateResourceButton
                  key="create"
                  resourceClass={isClusterRoleBindings ? ClusterRoleBinding : RoleBinding}
                  cluster={targetCluster ?? undefined}
                  namespaces={isClusterRoleBindings ? undefined : createNamespaces ?? undefined}
                />,
              ]
            : []
        }
        noNamespaceFilter={isClusterRoleBindings}
      />
      <Box sx={{ borderBottom: 1, borderColor: 'divider', mx: 2, mb: 2 }}>
        <Tabs value={activeTab} onChange={handleTabChange} aria-label={t('glossary|Role Bindings')}>
          <Tab
            ref={el => {
              tabRefs.current.rolebindings = el;
            }}
            id={`${tabIdPrefix}-tab-rolebindings`}
            aria-controls={`${tabIdPrefix}-tabpanel-rolebindings`}
            label={t('glossary|Role Bindings')}
            value="rolebindings"
          />
          <Tab
            ref={el => {
              tabRefs.current.clusterrolebindings = el;
            }}
            id={`${tabIdPrefix}-tab-clusterrolebindings`}
            aria-controls={`${tabIdPrefix}-tabpanel-clusterrolebindings`}
            label={t('glossary|Cluster Role Bindings')}
            value="clusterrolebindings"
          />
        </Tabs>
      </Box>
      <TabPanel
        activeValue={isClusterRoleBindings ? 1 : 0}
        index={0}
        id={`${tabIdPrefix}-tabpanel-rolebindings`}
        labeledBy={`${tabIdPrefix}-tab-rolebindings`}
      >
        {!isClusterRoleBindings ? (
          <ResourceListView
            key="rolebindings"
            title={null}
            headerProps={{ noNamespaceFilter: false }}
            resourceClass={RoleBinding}
            namespaces={namespaces}
            columns={[
              'name',
              'namespace',
              'cluster',
              ...createSharedColumns<RoleBinding>(t),
              'labels',
              'age',
            ]}
            id="headlamp-rolebindings"
          />
        ) : null}
      </TabPanel>
      <TabPanel
        activeValue={isClusterRoleBindings ? 1 : 0}
        index={1}
        id={`${tabIdPrefix}-tabpanel-clusterrolebindings`}
        labeledBy={`${tabIdPrefix}-tab-clusterrolebindings`}
      >
        {isClusterRoleBindings ? (
          <ResourceListView
            key="clusterrolebindings"
            title={null}
            headerProps={{ noNamespaceFilter: true }}
            resourceClass={ClusterRoleBinding}
            columns={[
              'name',
              'cluster',
              ...createSharedColumns<ClusterRoleBinding>(t),
              'labels',
              'age',
            ]}
            id="headlamp-clusterrolebindings"
          />
        ) : null}
      </TabPanel>
    </Box>
  );
}
