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

import { Icon } from '@iconify/react';
import { Box, Tab, Tabs, Typography } from '@mui/material';
import { isEqual } from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useHistory, useLocation } from 'react-router-dom';
import { useAutoConnectClusters } from '../../../helpers/clusterAutoConnect';
import {
  getClusterSource,
  hasConfiguredClusterSources,
} from '../../../helpers/clusterPresentation';
import { isElectron } from '../../../helpers/isElectron';
import { setRecentCluster } from '../../../helpers/recentClusters';
import { formatClusterPathParam, getSelectedClusters } from '../../../lib/cluster';
import { useClustersConf, useClustersVersion } from '../../../lib/k8s';
import { Cluster } from '../../../lib/k8s/cluster';
import { useEventWarningList } from '../../../lib/k8s/event';
import { createRouteURL } from '../../../lib/router/createRouteURL';
import { useTypedSelector } from '../../../redux/hooks';
import { PageGrid } from '../../common/Resource';
import SectionBox from '../../common/SectionBox';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';
import ProjectList from '../../project/ProjectList';
import { ClusterNavigationPendingContext } from '../ClusterRouter';
import ClusterSourceTabs from './ClusterSourceTabs';
import ClusterTable from './ClusterTable';
import { CONNECT_ON_CLUSTER_LINK, ENABLE_RECENT_CLUSTERS } from './config';
import { getCustomClusterNames } from './customClusterNames';
import RecentClusters from './RecentClusters';

export default function Home() {
  const history = useHistory();
  const location = useLocation<{
    fromAuthChooser?: boolean;
    showClusterChooser?: boolean;
  }>();
  const navigationPending = React.useContext(ClusterNavigationPendingContext);
  const committedClusters = React.useMemo(
    () => getSelectedClusters([], location.pathname),
    [location.pathname]
  );
  const clusters = useClustersConf();
  const sources = useTypedSelector(state => state.config.clusterSources);
  // Keep users on the chooser when they leave a cluster's auth screen.
  const fromAuthChooser = location.state?.fromAuthChooser;

  if (!navigationPending && !isElectron() && clusters && Object.keys(clusters).length === 1) {
    const cluster = Object.keys(clusters)[0];
    const clusterPath = formatClusterPathParam([cluster]);
    const isLogout = new URLSearchParams(location.search).get('logout') === 'true';
    if (isLogout) {
      history.push(createRouteURL('login', { clusterPathParam: clusterPath }) + '?logout=true');
      return null;
    } else if (
      !fromAuthChooser &&
      !location.state?.showClusterChooser &&
      !hasConfiguredClusterSources(sources)
    ) {
      history.push(createRouteURL('cluster', { clusterPathParam: clusterPath }));
      return null;
    }
  }

  return (
    <HomeComponent
      clusters={clusters}
      navigationPending={navigationPending}
      committedClusters={committedClusters}
      // Key forces a remount when the cluster list changes so HomeComponent
      // re-evaluates which clusters to connect. On-demand connected clusters
      // are preserved across remounts via sessionStorage in useAutoConnectClusters.
      key={
        'home-component-' +
        Object.keys(clusters || {})
          .sort()
          .join(',')
      }
    />
  );
}

interface HomeComponentProps {
  clusters: { [name: string]: Cluster } | null;
  navigationPending: boolean;
  committedClusters: string[];
}

const maxWarnings = 50;

function renderWarningsText(warnings: ReturnType<typeof useEventWarningList>, clusterName: string) {
  // Returns '⋯' for both "not fetched yet" (warnings[clusterName] === undefined)
  // and "query error". Callers that need to distinguish the two cases must check
  // warnings[clusterName] directly.
  const numWarnings = warnings[clusterName]?.error
    ? -1
    : warnings[clusterName]?.warnings?.length ?? -1;

  if (numWarnings === -1) {
    return '⋯';
  }
  if (numWarnings >= maxWarnings) {
    return `${maxWarnings}+`;
  }
  return numWarnings.toString();
}

function useWarningSettingsPerCluster(clusterNames: string[]) {
  const warningsMap = useEventWarningList(clusterNames);
  const [warningLabels, setWarningLabels] = React.useState<{ [cluster: string]: string }>({});

  React.useEffect(() => {
    setWarningLabels(currentWarningLabels => {
      const newWarningLabels: { [cluster: string]: string } = {};
      for (const cluster of clusterNames) {
        // Keep the last known count while the warnings query has no result yet
        // ('⋯' means loading or error), e.g. when it re-initialises as another
        // cluster connects, so connecting a cluster doesn't blank a loaded one.
        const newLabel = renderWarningsText(warningsMap, cluster);
        const previousLabel = currentWarningLabels[cluster];
        // Preserve the previous count only while loading (no result yet), so
        // connecting a cluster doesn't blank an already-loaded one. On error,
        // show '⋯' rather than leaving a stale count.
        const isLoading = warningsMap[cluster] === undefined;
        const preserve = newLabel === '⋯' && isLoading && previousLabel !== undefined;
        newWarningLabels[cluster] = preserve ? previousLabel : newLabel;
      }
      if (!isEqual(newWarningLabels, currentWarningLabels)) {
        return newWarningLabels;
      }
      return currentWarningLabels;
    });
  }, [warningsMap, clusterNames]);

  return warningLabels;
}

function HomeComponent(props: HomeComponentProps) {
  const [view, setView] = useLocalStorageState<'clusters' | 'projects'>(
    'home-tab-view',
    'clusters'
  );
  const { clusters, navigationPending, committedClusters } = props;
  const sources = useTypedSelector(state => state.config.clusterSources);
  const [customNameClusters, setCustomNameClusters] = React.useState(
    getCustomClusterNames(clusters)
  );
  const { t } = useTranslation(['translation', 'glossary']);
  // Only poll versions/warnings for auto-connect clusters (recently-used by
  // default, plus any connected on demand) to avoid a credential/exec process
  // per cluster on load.
  const allClusterNames = React.useMemo(
    () => Object.values(customNameClusters).map(c => c.name),
    [customNameClusters]
  );
  const { connect: handleConnectCluster, connectedClusters } =
    useAutoConnectClusters(allClusterNames);
  const history = useHistory();
  const openingClusters = React.useRef<string[]>([]);
  const [openingTargets, setOpeningTargets] = React.useState<string[]>([]);
  const handleOpenClusters = React.useCallback((names: string[]) => {
    openingClusters.current = names;
    setOpeningTargets(names);
  }, []);

  React.useLayoutEffect(
    () =>
      history.listen(location => {
        const names = openingClusters.current;
        if (!names.length) return;
        openingClusters.current = [];
        setOpeningTargets([]);
        const selected = getSelectedClusters([], location.pathname);
        if (names.length === selected.length && names.every(name => selected.includes(name))) {
          for (const name of names) {
            if (selected.length === 1 && CONNECT_ON_CLUSTER_LINK) {
              handleConnectCluster(name);
            } else {
              setRecentCluster(name);
            }
          }
        }
      }),
    [history, handleConnectCluster]
  );

  // Home may remain mounted while a destination is being prepared. Keep existing
  // connections, but defer implicit new destinations until they are committed.
  const pollingClusters = React.useMemo(() => {
    if (!navigationPending) return connectedClusters;
    return new Set(
      [...committedClusters, ...openingTargets].filter(name => connectedClusters.has(name))
    );
  }, [navigationPending, committedClusters, connectedClusters, openingTargets]);
  const autoConnectClusters = React.useMemo(
    () => Object.values(clusters || {}).filter(c => pollingClusters.has(c.name)),
    [clusters, pollingClusters]
  );

  const [versions, errors] = useClustersVersion(autoConnectClusters);

  const clusterNames = React.useMemo(
    () => allClusterNames.filter(name => pollingClusters.has(name)),
    [allClusterNames, pollingClusters]
  );

  const warningLabels = useWarningSettingsPerCluster(clusterNames);

  React.useEffect(() => {
    setCustomNameClusters(currentNames => {
      if (isEqual(currentNames, getCustomClusterNames(clusters))) {
        return currentNames;
      }
      return getCustomClusterNames(clusters);
    });
  }, [clusters]);

  const memoizedComponent = React.useMemo(
    () => (
      <>
        {ENABLE_RECENT_CLUSTERS && (
          <RecentClusters
            clusters={Object.values(customNameClusters)}
            sourceViews={sources}
            onButtonClick={() => {}}
            onOpenClusters={handleOpenClusters}
          />
        )}
        <ClusterSourceTabs
          clusters={customNameClusters}
          sources={sources ?? []}
          loading={clusters === null}
        >
          {source => (
            <ClusterTable
              key={source?.id || 'all'}
              source={source}
              sourceViews={sources}
              customNameClusters={
                source
                  ? customNameClusters.filter(cluster => getClusterSource(cluster) === source.id)
                  : customNameClusters
              }
              versions={versions}
              errors={errors}
              warningLabels={warningLabels}
              clusters={clusters}
              connectedClusterNames={pollingClusters}
              onConnectCluster={handleConnectCluster}
              onOpenCluster={name => handleOpenClusters([name])}
            />
          )}
        </ClusterSourceTabs>
      </>
    ),
    [
      customNameClusters,
      sources,
      errors,
      versions,
      warningLabels,
      clusters,
      pollingClusters,
      handleConnectCluster,
      handleOpenClusters,
    ]
  );

  return (
    <PageGrid>
      <SectionBox title={t('Home')} headerProps={{ headerStyle: 'main' }}>
        <Box sx={{ borderBottom: 1, borderColor: 'divider', mb: 2 }}>
          <Tabs value={view} onChange={(_, newView) => setView(() => newView)}>
            <Tab
              value="clusters"
              label={
                <>
                  <Icon icon="mdi:hexagon-multiple-outline" />
                  <Typography>{t('Clusters')}</Typography>
                </>
              }
              sx={{
                flexDirection: 'row',
                gap: 1,
                fontSize: '1.25rem',
              }}
            />
            <Tab
              value="projects"
              label={
                <>
                  <Icon icon="mdi:folder-multiple" />
                  <Typography>{t('Projects')}</Typography>
                </>
              }
              sx={{
                flexDirection: 'row',
                gap: 1,
                fontSize: '1.25rem',
              }}
            />
          </Tabs>
        </Box>

        {view === 'clusters' && memoizedComponent}
        {view === 'projects' && <ProjectList />}
      </SectionBox>
    </PageGrid>
  );
}
