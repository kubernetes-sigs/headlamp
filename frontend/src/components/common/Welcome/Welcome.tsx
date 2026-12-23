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
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import FormControlLabel from '@mui/material/FormControlLabel';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { skipToken, useQuery } from '@tanstack/react-query';
import React from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useHistory } from 'react-router-dom';
import { isElectron } from '../../../helpers/isElectron';
import { getRecentClusters, setRecentCluster } from '../../../helpers/recentClusters';
import { formatClusterPathParam } from '../../../lib/cluster';
import { useClustersConf } from '../../../lib/k8s';
import { useCluster } from '../../../lib/k8s/api/v1/hooks';
import { getClusterAuthQueryState } from '../../../lib/k8s/clusterAuthType';
import { createRouteURL } from '../../../lib/router/createRouteURL';
import { setAppSettings } from '../../../redux/configSlice';
import { useTypedSelector } from '../../../redux/hooks';
import { useSetting } from '../../../settings/useAdminSettings';
import { Dialog } from '../Dialog';

export const WELCOME_DISMISSED_STORAGE_KEY = 'headlamp.welcome.dismissed';
/**
 * Set once the user has signed in to a configured cluster, including through the single-cluster
 * redirect or a bookmark, which don't record recent clusters. Kept apart from the dismissed
 * flag, which means the user chose to dismiss the welcome.
 */
export const WELCOME_CLUSTER_VISITED_STORAGE_KEY = 'headlamp.welcome.clusterVisited';

function persistWelcomeDismissed() {
  try {
    localStorage.setItem(WELCOME_DISMISSED_STORAGE_KEY, 'true');
  } catch (error) {
    console.warn('Failed to persist welcome dismissal:', error);
  }
}

function persistClusterVisited() {
  try {
    localStorage.setItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY, 'true');
  } catch (error) {
    console.warn('Failed to persist welcome cluster visit:', error);
  }
}

/** Whether to show the first-run welcome. Existing users are marked as dismissed. */
function shouldShowWelcome(): boolean {
  try {
    if (localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY) === 'true') {
      return false;
    }
  } catch (error) {
    console.warn('Failed to read welcome dismissal:', error);
  }
  // Having connected to a cluster before means this isn't a first run.
  if (getRecentClusters().length > 0) {
    persistWelcomeDismissed();
    return false;
  }
  try {
    if (localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY) === 'true') {
      return false;
    }
  } catch (error) {
    console.warn('Failed to read welcome cluster visit:', error);
  }
  return true;
}

const panelSx = {
  flex: 1,
  p: 2,
  border: 1,
  borderColor: 'divider',
  borderRadius: 2,
  bgcolor: 'background.paper',
  display: 'flex',
  flexDirection: 'column',
} as const;

const actionButtonSx = {
  mt: 1,
  fontSize: '.9rem',
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 2,
  },
} as const;

const documentationLinkSx = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  minHeight: 24,
} as const;

function Section(props: { icon: string; title: string; children: React.ReactNode }) {
  const { icon, title, children } = props;
  return (
    <Box>
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.5 }}>
        <Icon icon={icon} aria-hidden="true" />
        <Typography variant="subtitle1" component="h2" fontWeight={600}>
          {title}
        </Typography>
      </Stack>
      {children}
    </Box>
  );
}

export default function Welcome() {
  const { t } = useTranslation();
  const cluster = useCluster();
  const history = useHistory();
  const dispatch = useDispatch();
  const tutorialTooltips = useSetting<boolean>('tutorialTooltips');
  const clusters = useClustersConf();
  const config = useTypedSelector(state => state.config);
  const { queryKey: authQueryKey } = getClusterAuthQueryState(cluster, config, clusters);
  // Observes the auth check that AuthRoute in RouteSwitcher runs under the same key, without
  // running it here. It succeeds once the user is signed in, and is cleared on logout.
  const { isSuccess: isSignedIn } = useQuery({
    queryKey: authQueryKey,
    queryFn: skipToken,
  });
  const [shownOnLoad] = React.useState(shouldShowWelcome);
  const [open, setOpen] = React.useState(shownOnLoad);
  const [dontShowAgain, setDontShowAgain] = React.useState(false);
  const tooltipsDescriptionId = React.useId();
  const isConfiguredCluster =
    !!cluster && !!clusters && Object.prototype.hasOwnProperty.call(clusters, cluster);

  React.useEffect(() => {
    // Only needed when the welcome was shown. Wait until it's closed, so a remount can't
    // hide it mid-read.
    if (shownOnLoad && !open && isConfiguredCluster && isSignedIn) {
      persistClusterVisited();
    }
  }, [shownOnLoad, open, isConfiguredCluster, isSignedIn]);

  const handleClose = () => {
    if (dontShowAgain) {
      persistWelcomeDismissed();
    }
    setOpen(false);
  };

  const goTo = (url: string) => {
    persistWelcomeDismissed();
    setOpen(false);
    history.push(url);
  };

  const clusterNames = clusters ? Object.keys(clusters) : null;
  const hasClusters = !!clusterNames && clusterNames.length > 0;

  // Only the desktop app can add clusters in-app; web deployments get clusters from the server.
  // While cluster config is still loading (null), assume clusters exist and point at them.
  let quickStart: {
    description: string;
    label?: string;
    icon?: string;
    onClick?: () => void;
    /** Alternative setups to choose from, shown instead of a single action. */
    choices?: React.ReactNode;
  };
  if (isElectron()) {
    quickStart = {
      description: t(
        'Add a cluster to start exploring its workloads, services, and configuration.'
      ),
      label: t('Add a cluster'),
      icon: 'mdi:server-plus',
      onClick: () => goTo(createRouteURL('addCluster')),
    };
  } else if (clusterNames === null || hasClusters) {
    const singleCluster = clusterNames?.length === 1 ? clusterNames[0] : null;
    quickStart = {
      description: t(
        'Your clusters are ready. Open one to start exploring its workloads, services, and configuration.'
      ),
      label: singleCluster ? t('Open your cluster') : t('View your clusters'),
      icon: 'mdi:server',
      onClick: () => {
        if (singleCluster) {
          // Record it like the cluster choosers do, so Home and Notifications treat it as in use.
          setRecentCluster(singleCluster);
          goTo(
            createRouteURL('cluster', {
              clusterPathParam: formatClusterPathParam([singleCluster]),
            })
          );
        } else {
          goTo(createRouteURL('chooser'));
        }
      },
    };
  } else {
    // Web users can't add clusters in-app, so list every way to give Headlamp clusters.
    const docLink = (href: string) => ({
      1: <Link href={href} target="_blank" rel="noopener noreferrer" underline="always" />,
    });
    quickStart = {
      description: t(
        "Headlamp doesn't have access to any clusters yet. Clusters come from how Headlamp is set up:"
      ),
      choices: (
        <Stack component="ul" spacing={0.75} sx={{ m: 0, mt: 1, pl: 2.5 }}>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to view the cluster Headlamp is deployed in, use an <1>in-cluster deployment</1>."
              components={docLink(
                'https://headlamp.dev/docs/latest/installation/in-cluster/#using-helm'
              )}
            />
          </Typography>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to add other clusters, use a <1>mounted kubeconfig file</1>."
              components={docLink(
                'https://headlamp.dev/docs/latest/installation/in-cluster/#use-a-non-default-kube-config-file'
              )}
            />
          </Typography>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to discover clusters automatically, use the <1>Cluster Inventory API</1>."
              components={docLink(
                'https://headlamp.dev/docs/latest/installation/in-cluster/#cluster-inventory'
              )}
            />
          </Typography>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to add clusters from a plugin, use <1>dynamic clusters</1>."
              components={docLink(
                'https://headlamp.dev/docs/latest/development/plugins/functionality/#dynamic-clusters'
              )}
            />
          </Typography>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to use your local kubeconfig in a browser, use the desktop app's <1>headless mode</1>."
              components={docLink('https://headlamp.dev/docs/latest/installation/desktop/headless')}
            />
          </Typography>
          <Typography component="li" variant="body2">
            <Trans
              t={t}
              i18nKey="If you wish to add clusters from within Headlamp, use the <1>desktop app</1>."
              components={docLink('https://headlamp.dev/docs/latest/installation/desktop/')}
            />
          </Typography>
        </Stack>
      ),
    };
  }

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title={t('Welcome to Headlamp')}
      titleProps={{ focusTitle: true }}
      maxWidth="md"
    >
      <DialogContent dividers>
        <Stack spacing={2.5}>
          <Typography>
            {hasClusters
              ? t(
                  'Headlamp is an extensible Kubernetes UI for browsing workloads, networking, and more. Pick a cluster to get started.'
                )
              : t(
                  'Headlamp is an extensible Kubernetes UI for browsing workloads, networking, and more. Connect a cluster to get started.'
                )}
          </Typography>

          <Section icon="mdi:home-outline" title={t('Your home page')}>
            <Typography variant="body2" color="text.secondary">
              {t(
                'The home page lists every cluster Headlamp can connect to. Switch between them and see recent activity at a glance.'
              )}
            </Typography>
            {cluster && (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {t('Current cluster:')}{' '}
                <Box component="span" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                  {cluster}
                </Box>
              </Typography>
            )}
          </Section>

          <Section icon="mdi:bell-outline" title={t('Notifications')}>
            <Typography variant="body2" color="text.secondary">
              {t(
                'The Notifications tab gathers warnings and events from your clusters so you can catch problems early.'
              )}
            </Typography>
          </Section>

          <Section icon="mdi:cog-outline" title={t('Settings')}>
            <Typography variant="body2" color="text.secondary">
              {t(
                'Open Settings to adjust themes, language, cluster preferences, and plugin options.'
              )}
            </Typography>
          </Section>

          <Stack direction="column" spacing={2} alignItems="stretch">
            <Box sx={panelSx}>
              <Section icon="mdi:rocket-launch-outline" title={t('Quick start')}>
                <Typography variant="body2" color="text.secondary">
                  {quickStart.description}
                </Typography>
                {quickStart.choices}
                {quickStart.label && (
                  <Button
                    variant="outlined"
                    size="medium"
                    sx={actionButtonSx}
                    startIcon={
                      quickStart.icon && <Icon icon={quickStart.icon} aria-hidden="true" />
                    }
                    onClick={quickStart.onClick}
                  >
                    {quickStart.label}
                  </Button>
                )}
              </Section>
            </Box>

            <Box sx={panelSx}>
              <Section icon="mdi:school-outline" title={t('Learn more')}>
                <Typography variant="body2" color="text.secondary">
                  {t('Browse the docs, guides, and tutorials to get the most out of Headlamp.')}
                </Typography>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={2}
                  sx={{ mt: 2, alignItems: 'flex-start' }}
                >
                  <Link
                    href="https://headlamp.dev/docs/latest/"
                    target="_blank"
                    rel="noopener noreferrer"
                    underline="always"
                    sx={documentationLinkSx}
                  >
                    <Icon icon="mdi:open-in-new" aria-hidden="true" />
                    <Typography component="span" variant="body2">
                      {t('Read the docs')}
                    </Typography>
                  </Link>
                  <Link
                    href="https://headlamp.dev/docs/latest/learn"
                    target="_blank"
                    rel="noopener noreferrer"
                    underline="always"
                    sx={documentationLinkSx}
                  >
                    <Icon icon="mdi:open-in-new" aria-hidden="true" />
                    <Typography component="span" variant="body2">
                      {t('Explore Learn')}
                    </Typography>
                  </Link>
                </Stack>
              </Section>
            </Box>
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{
          flexDirection: { xs: 'column', sm: 'row' },
          alignItems: { xs: 'stretch', sm: 'center' },
          justifyContent: 'space-between',
          gap: 1,
          px: 3,
          py: 2,
        }}
      >
        {!tutorialTooltips.hidden && (
          <Box>
            <FormControlLabel
              control={
                <Checkbox
                  checked={!(tutorialTooltips.value ?? true)}
                  onChange={e => dispatch(setAppSettings({ tutorialTooltips: !e.target.checked }))}
                  disabled={tutorialTooltips.disabled}
                  inputProps={{ 'aria-describedby': tooltipsDescriptionId }}
                />
              }
              label={t('Disable guided tooltips')}
            />
            <Typography id={tooltipsDescriptionId} variant="body2" color="text.secondary">
              {t('Disable helpful tooltips for navigating Headlamp')}
            </Typography>
          </Box>
        )}
        <FormControlLabel
          control={
            <Checkbox checked={dontShowAgain} onChange={e => setDontShowAgain(e.target.checked)} />
          }
          label={t("Don't show again")}
        />
      </DialogActions>
    </Dialog>
  );
}
