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

import { Typography } from '@mui/material';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Container from '@mui/material/Container';
import CssBaseline from '@mui/material/CssBaseline';
import Link from '@mui/material/Link';
import { styled } from '@mui/material/styles';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useLocation } from 'react-router-dom';
import {
  getTrustedBackstageOrigins,
  setupBackstageMessageReceiver,
} from '../../helpers/backstageMessageReceiver';
import { useAutoConnectClusters } from '../../helpers/clusterAutoConnect';
import { isBackstage } from '../../helpers/isBackstage';
import { getCluster } from '../../lib/cluster';
import { getSelectedClusters } from '../../lib/cluster';
import { useCluster, useClustersConf, useSelectedClusters } from '../../lib/k8s';
import { getSavedNamespaces } from '../../lib/storage';
import { getUserSelectedThemeName } from '../../lib/themes';
import { setNamespaceFilter } from '../../redux/filterSlice';
import { useTypedSelector } from '../../redux/hooks';
import { useUIPanelsGroupedBySide } from '../../redux/uiSlice';
import { useClusterDefinedSettings } from '../../settings/fetchClusterSettings';
import { useSetting } from '../../settings/useAdminSettings';
import { ActivitiesRenderer } from '../activity/Activity';
import { ErrorPage, Loader } from '../common';
import ActionsNotifier from '../common/ActionsNotifier';
import AlertNotification from '../common/AlertNotification';
import DetailsDrawer from '../common/Resource/DetailsDrawer';
import Sidebar, { NavigationTabs } from '../Sidebar';
import AllowedNamespacesSelectorGate, {
  AllowedNamespacesSelectorProvider,
} from './AllowedNamespacesSelectorGate';
import { fetchClusterConfig } from './fetchClusterConfig';
import ResourceShortcuts from './ResourceShortcuts';
import RouteSwitcher from './RouteSwitcher';
import ShortcutsSettings from './Settings/ShortcutsSettings';
import { applyAdminTheme, applyBackendThemeConfig, useAppThemes } from './themeSlice';
import TopBar from './TopBar';
import VersionDialog from './VersionDialog';

export interface LayoutProps {}

const CLUSTER_FETCH_INTERVAL = 10 * 1000; // ms

function ClusterNotFoundPopup({ cluster }: { cluster?: string }) {
  const problemCluster = cluster || getCluster();
  const { t } = useTranslation();

  return (
    <Box
      display={'flex'}
      justifyContent="center"
      sx={{
        position: 'absolute',
        color: 'common.white',
        textAlign: 'center',
      }}
      bgcolor={'error.main'}
      zIndex={1400}
      width={'100%'}
      p={0.5}
      alignItems="center"
    >
      <Box p={0.5}>
        {t(`Something went wrong with cluster {{ cluster }}`, { cluster: problemCluster })}
      </Box>
      <Button variant="contained" size="small" href={window.desktopApi ? '#' : '/'}>
        {t('Choose another cluster')}
      </Button>
    </Box>
  );
}
const Div = styled('div')``;
const Main = styled('main')``;

declare global {
  interface Window {
    clusterConfigFetchHandler: number;
  }
}

const disableBackendLoader = true;

export default function Layout({}: LayoutProps) {
  const arePluginsLoaded = useTypedSelector(state => state.plugins.loaded);
  const isThemeConfigReady = useTypedSelector(state => state.theme.backendConfigReady);
  const dispatch = useDispatch();
  const clusters = useTypedSelector(state => state.config.clusters);
  const isFullWidth = useTypedSelector(state => state.ui.isFullWidth);
  const { t } = useTranslation();
  const allClusters = useClustersConf();
  const location = useLocation();
  const cluster = useCluster();
  const selectedClusters = useSelectedClusters();
  const autoConnectPolicy = useSetting<'none' | 'recent' | 'all'>('autoConnectPolicy');
  const allClusterNames = useMemo(
    () => Object.values(allClusters ?? {}).map(item => item.name),
    [allClusters]
  );
  const { connectAndWait, connectedClusters } = useAutoConnectClusters(
    allClusterNames,
    autoConnectPolicy.value ?? 'none'
  );
  const { pathname } = location;
  const configuredClusters = useMemo(
    () => (pathname.startsWith('/project/') ? Object.keys(allClusters || {}) : []),
    [allClusters, pathname]
  );
  const openClusterNames = useMemo(
    () => [...new Set([...(cluster ? [cluster] : []), ...selectedClusters].filter(Boolean))],
    [cluster, selectedClusters]
  );
  const openClusterKey = useMemo(
    () => JSON.stringify([...openClusterNames].sort()),
    [openClusterNames]
  );
  const [readyOpenClusterKey, setReadyOpenClusterKey] = useState('');

  useEffect(() => {
    let active = true;
    void Promise.all(openClusterNames.map(connectAndWait)).then(() => {
      if (active) {
        setReadyOpenClusterKey(openClusterKey);
      }
    });

    return () => {
      active = false;
    };
  }, [connectAndWait, openClusterKey, openClusterNames]);
  const openClustersReady = openClusterNames.length === 0 || readyOpenClusterKey === openClusterKey;

  useEffect(() => {
    const trayClusterNames = [
      ...new Set(
        [...connectedClusters].map(clusterName => {
          const cluster = allClusters?.[clusterName];
          return cluster?.meta_data?.originalName || cluster?.name || clusterName;
        })
      ),
    ];
    window.desktopApi?.send?.('connected-clusters-changed', trayClusterNames);
  }, [allClusters, connectedClusters]);

  useClusterDefinedSettings(connectedClusters);

  // Bridge the admin theme to the active theme state. CLI forceTheme has
  // precedence and is applied via applyBackendThemeConfig. A restricted admin
  // theme always applies; otherwise the user's own pick wins and the admin
  // theme is only the default.
  const adminTheme = useSetting<string>('theme');
  const appThemes = useAppThemes();
  const forceTheme = useTypedSelector(state => state.config.forceTheme);
  useEffect(() => {
    if (forceTheme) {
      return;
    }
    const restricted = adminTheme.disabled || adminTheme.hidden;
    const target = restricted
      ? adminTheme.value
      : getUserSelectedThemeName(appThemes) ?? adminTheme.value;
    if (target) {
      dispatch(applyAdminTheme(target));
    }
    // appThemes is read only for the user's pick; theme registration alone must
    // not re-apply the admin theme over what the user is looking at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminTheme.value, adminTheme.disabled, adminTheme.hidden, forceTheme, dispatch]);

  /** This fetches the cluster config from the backend and updates the redux store on an interval.
   * When stateless clusters are enabled, it also fetches the stateless cluster config from the
   * indexDB and then sends the backend to parse it and then updates the parsed value into redux
   * store on an interval.
   * */
  const {
    data: config,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['cluster-fetch'],
    queryFn: () => fetchClusterConfig(dispatch),
    retry: false,
    refetchInterval: disableBackendLoader
      ? CLUSTER_FETCH_INTERVAL
      : query => (query.state.status === 'error' ? false : CLUSTER_FETCH_INTERVAL),
  });

  // Remove splash screen styles from the body
  // that are added in frontend/index.html
  useEffect(() => {
    document.body.removeAttribute('style');
  }, []);

  useEffect(() => {
    if (error && !isThemeConfigReady) {
      dispatch(applyBackendThemeConfig({}));
    }
  }, [dispatch, error, isThemeConfigReady]);

  useEffect(() => {
    if (cluster) {
      const saved = getSavedNamespaces(cluster);
      dispatch(setNamespaceFilter(saved));
    }
  }, [cluster, dispatch]);

  const backstageOrigin = useTypedSelector(state => state.config.backstageOrigin);
  const notifiedBackstageOriginsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (isBackstage()) {
      return setupBackstageMessageReceiver();
    }
  }, []);

  useEffect(() => {
    if (isBackstage()) {
      // Only announce readiness to configured, trusted Backstage origins.
      getTrustedBackstageOrigins(backstageOrigin).forEach(origin => {
        if (!notifiedBackstageOriginsRef.current.has(origin)) {
          notifiedBackstageOriginsRef.current.add(origin);
          window.parent.postMessage({ type: 'HEADLAMP_READY' }, origin);
        }
      });
    }
  }, [backstageOrigin]);

  const clustersToResolve = [
    ...new Set([...configuredClusters, cluster || '', ...selectedClusters].filter(Boolean)),
  ].filter(clusterName => connectedClusters.has(clusterName));

  const urlClusters = getSelectedClusters();
  const clustersNotInURL =
    allClusters && urlClusters.length !== 0
      ? urlClusters.filter(clusterName => !Object.keys(allClusters).includes(clusterName))
      : [];
  const containerProps = isFullWidth
    ? ({ maxWidth: false, disableGutters: true } as const)
    : ({ maxWidth: 'xl' } as const);
  const MAXIMUM_NUM_ALERTS = 2;

  const panels = useUIPanelsGroupedBySide();

  if (!arePluginsLoaded || !isThemeConfigReady) {
    return <Loader title={t('Loading')} color="inherit" style={{ color: 'GrayText' }} />;
  }

  if (!disableBackendLoader) {
    if (error && !config) {
      return <ErrorPage message={<Trans>Failed to connect to the backend</Trans>} error={error} />;
    }

    if (isLoading) {
      return (
        <Box
          sx={{
            position: 'fixed',
            top: 0,
            left: 0,
            width: '100dvw',
            height: '100dvh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 2,
            animation: 'loader-appear',
            animationFillMode: 'both',
            animationDelay: '2s',
            animationDuration: '0.3s',

            '@keyframes loader-appear': {
              from: { opacity: 0 },
              to: { opacity: 1 },
            },
          }}
        >
          <Loader title={t('Connecting to backend...')} />
          <Typography>{t('Connecting to backend...')}</Typography>
        </Box>
      );
    }
  }

  return (
    <AllowedNamespacesSelectorProvider clusters={openClustersReady ? clustersToResolve : []}>
      <Link
        href="#main"
        sx={{
          border: 0,
          clip: 'rect(0 0 0 0)',
          height: '1px',
          margin: -1,
          overflow: 'hidden',
          padding: 0,
          position: 'absolute',
          whiteSpace: 'nowrap',
          width: '1px',
        }}
      >
        {t('Skip to main content')}
      </Link>
      <VersionDialog />
      <ShortcutsSettings />
      <ResourceShortcuts />
      <CssBaseline enableColorScheme />
      <ActionsNotifier />
      <Box sx={{ display: 'flex', height: '100dvh' }}>
        {panels.left.map(it => (
          <it.component key={it.id} />
        ))}
        <Box
          sx={{
            display: 'flex',
            overflow: 'auto',
            flexDirection: 'column',
            flexGrow: 1,
          }}
        >
          {panels.top.map(it => (
            <it.component key={it.id} />
          ))}
          <TopBar />
          <Box
            sx={{
              display: 'grid',
              overflow: 'hidden',
              flexGrow: 1,
              position: 'relative',
              gridTemplateRows: '1fr min-content',
              gridTemplateColumns: 'min-content 1fr',
            }}
          >
            <Sidebar />
            <Main
              id="main"
              sx={{
                overflow: 'auto',
                position: 'relative',
                minHeight: 0,
                gridColumn: '2 / 3',
                gridRow: '1 / 2',
              }}
            >
              {clustersNotInURL.slice(0, MAXIMUM_NUM_ALERTS).map(clusterName => (
                <ClusterNotFoundPopup key={clusterName} cluster={clusterName} />
              ))}
              <AlertNotification />
              <Box sx={{ height: '100%' }}>
                <Div />
                <Container {...containerProps} sx={{ height: '100%' }}>
                  <NavigationTabs />
                  {openClustersReady ? (
                    <AllowedNamespacesSelectorGate key={pathname}>
                      <RouteSwitcher
                        requiresToken={() => {
                          const clusterName = getCluster() || '';
                          const cluster = clusters ? clusters[clusterName] : undefined;
                          return cluster?.useToken === undefined || cluster?.useToken;
                        }}
                      />
                    </AllowedNamespacesSelectorGate>
                  ) : (
                    <Loader title={t('Connecting…')} />
                  )}
                </Container>
              </Box>
            </Main>
            <ActivitiesRenderer />
            <DetailsDrawer />
          </Box>
          {panels.bottom.map(it => (
            <it.component key={it.id} />
          ))}
        </Box>
        {panels.right.map(it => (
          <it.component key={it.id} />
        ))}
      </Box>
    </AllowedNamespacesSelectorProvider>
  );
}
