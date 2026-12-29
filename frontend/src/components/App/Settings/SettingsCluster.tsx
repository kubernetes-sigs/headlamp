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

import { Icon, InlineIcon } from '@iconify/react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import { useTheme } from '@mui/material/styles';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useSnackbar } from 'notistack';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useHistory, useLocation } from 'react-router-dom';
import { sanitizeCssColor } from '../../../helpers/clusterAppearance';
import { loadClusterSettings } from '../../../helpers/clusterSettings';
import { ClusterTags, getClusterTagIdentity, loadClusterTags } from '../../../helpers/clusterTags';
import { isElectron } from '../../../helpers/isElectron';
import { formatClusterPathParam } from '../../../lib/cluster';
import { useCluster, useClustersConf } from '../../../lib/k8s';
import { useAllowedNamespacesFromSelector } from '../../../lib/k8s/allowedNamespaces';
import { deleteCluster } from '../../../lib/k8s/api/v1/clusterApi';
import {
  completeClusterConnectionPreparation,
  getAcceptedStoredKubeconfig,
  retainPreparedClusterConnection,
} from '../../../lib/preparedClusterConnection';
import { setConfig } from '../../../redux/configSlice';
import { HeadlampEventType, useEventCallback } from '../../../redux/headlampEventSlice';
import { useTypedSelector } from '../../../redux/hooks';
import { useSetting } from '../../../settings/useAdminSettings';
import { enqueueConfigOperation } from '../../../stateless/configOperationQueue';
import ConfirmButton from '../../common/ConfirmButton';
import Empty from '../../common/EmptyContent';
import Link from '../../common/Link';
import Loader from '../../common/Loader';
import NameValueTable from '../../common/NameValueTable';
import { labelMapsEqual } from '../../common/Resource/CreateResourceForm/CreateResourceForm';
import SectionBox from '../../common/SectionBox';
import { useClusterPreOpen } from '../useClusterPreOpen';
import { ClusterNameEditor } from './ClusterNameEditor';
import ClusterSelector from './ClusterSelector';
import { canSaveClusterTags, ClusterTagsEditor } from './ClusterTagsEditor';
import ColorPicker from './ColorPicker';
import IconPicker from './IconPicker';
import NodeShellSettings from './NodeShellSettings';
import PodDebugSettings from './PodDebugSettings';
import { useClusterSettings } from './useClusterSettings';
import { useClusterTagStorage } from './useClusterTagStorage';
import { isValidNamespaceFormat } from './util';

export default function SettingsCluster() {
  const clusterConf = useClustersConf();
  const location = useLocation();
  const clusterFromUrl = useMemo(
    () => new URLSearchParams(location.search).get('c'),
    [location.search]
  );
  const clusters = Object.values(clusterConf || {})
    .map(cluster => cluster.name)
    .sort((a, b) => a.localeCompare(b));
  const { t } = useTranslation(['translation']);
  const currentCluster = useCluster() || '';
  const cluster = clusterFromUrl || currentCluster;
  const statelessCluster = useTypedSelector(state => state.config.statelessClusters?.[cluster]);
  const metadata = clusterConf?.[cluster]?.meta_data;
  const canRename = !!statelessCluster || (metadata?.canRename ?? !!metadata?.origin?.kubeconfig);

  const [clusterSettings, setClusterSettings] = useClusterSettings(cluster);
  const settingsCluster = React.useRef(cluster);
  React.useLayoutEffect(() => {
    settingsCluster.current = cluster;
  }, [cluster]);
  // useClusterSettings refreshes in a layout effect; never pair its old state with a new URL target.
  const storedNamespacesSelector =
    (settingsCluster.current === cluster
      ? clusterSettings.allowedNamespacesSelector
      : loadClusterSettings(cluster).allowedNamespacesSelector) || '';

  const adminAllowedNamespaces = useSetting<string[]>('clusters.*.allowedNamespaces', cluster);
  const adminAllowedNamespacesSelector = useSetting<string>(
    'clusters.*.allowedNamespacesSelector',
    cluster
  );

  const allowedNamespaces =
    adminAllowedNamespaces.disabled || adminAllowedNamespaces.hidden
      ? adminAllowedNamespaces.value ?? []
      : clusterSettings.allowedNamespaces && clusterSettings.allowedNamespaces.length > 0
      ? clusterSettings.allowedNamespaces
      : adminAllowedNamespaces.value ?? [];

  const allowedNamespacesSelector =
    adminAllowedNamespacesSelector.disabled || adminAllowedNamespacesSelector.hidden
      ? adminAllowedNamespacesSelector.value ?? ''
      : storedNamespacesSelector || adminAllowedNamespacesSelector.value || '';

  const [newAllowedNamespace, setNewAllowedNamespace] = React.useState('');
  const [namespacesSelectorInput, setNamespacesSelectorInput] =
    React.useState(allowedNamespacesSelector);
  const [colorPickerOpen, setColorPickerOpen] = React.useState(false);
  const [iconPickerOpen, setIconPickerOpen] = React.useState(false);

  const theme = useTheme();

  const history = useHistory();
  const dispatch = useDispatch();
  const { enqueueSnackbar } = useSnackbar();
  const dispatchHeadlampEvent = useEventCallback(HeadlampEventType.CLUSTER_SETTINGS_VIEW);

  React.useEffect(() => {
    if (!cluster) {
      return;
    }
    dispatchHeadlampEvent({ cluster });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster]);

  const removeCluster = () => {
    enqueueConfigOperation(async () => {
      const config = await deleteCluster(cluster || '');
      dispatch(setConfig(config));
    })
      .then(() => {
        history.push('/');
      })
      .catch((err: Error) => {
        enqueueSnackbar(
          t('translation|Failed to delete cluster: {{ error }}', { error: err.message }),
          {
            variant: 'error',
            preventDuplicate: true,
          }
        );
      });
  };

  // check if cluster was loaded by user
  const removableCluster = React.useMemo(() => {
    if (!cluster) {
      return false;
    }

    const clusterInfo = (clusterConf && clusterConf[cluster]) || null;
    return clusterInfo?.meta_data?.source === 'dynamic_cluster';
  }, [cluster, clusterConf]);

  const appearanceAccentColor = sanitizeCssColor(clusterSettings.appearance?.accentColor) || '';
  const appearanceIcon = clusterSettings.appearance?.icon || '';

  function updateAppearance(patch: { accentColor?: string; icon?: string }) {
    setClusterSettings(s => ({
      ...s,
      appearance: { ...s.appearance, ...patch },
    }));
  }

  React.useLayoutEffect(() => {
    if (clusters.length > 0 && !clusterFromUrl) {
      history.replace(`/settings/cluster?c=${encodeURIComponent(clusters[0])}`);
    }
  }, [clusters, history, clusterFromUrl]);

  const clusterInfo = (clusterConf && clusterConf[cluster || '']) || null;
  const placeholderNamespace = clusterInfo?.meta_data?.namespace || 'default';
  const defaultNamespace = clusterSettings.defaultNamespace || '';

  const [defaultNamespaceInput, setDefaultNamespaceInput] = React.useState(defaultNamespace);
  React.useEffect(() => {
    setDefaultNamespaceInput(defaultNamespace);
  }, [defaultNamespace, cluster]);

  React.useEffect(() => {
    setNamespacesSelectorInput(allowedNamespacesSelector);
  }, [
    allowedNamespacesSelector,
    cluster,
    adminAllowedNamespacesSelector.disabled,
    adminAllowedNamespacesSelector.hidden,
  ]);

  React.useEffect(() => {
    setNewAllowedNamespace('');
  }, [cluster]);
  const savedTags = useMemo(
    () => loadClusterTags(cluster, clusterInfo, { tags: clusterSettings.tags }),
    [cluster, clusterInfo, clusterSettings.tags]
  );
  const tagStorage = useClusterTagStorage(cluster, clusterInfo);
  const tagIdentity = getClusterTagIdentity(cluster, clusterInfo);
  const [tagsDraft, setTagsDraft] = React.useState<ClusterTags>(savedTags);
  const [tagRowsValid, setTagRowsValid] = React.useState(true);
  // Remounts the editor, so discarding also drops rows that aren't part of the draft,
  // such as rows without a key.
  const [tagsEditorRevision, setTagsEditorRevision] = React.useState(0);
  const previousSavedTags = React.useRef({ identity: tagIdentity, tags: savedTags });
  React.useEffect(() => {
    if (
      previousSavedTags.current.identity !== tagIdentity ||
      !labelMapsEqual(previousSavedTags.current.tags, savedTags)
    ) {
      setTagsDraft(savedTags);
      setTagsEditorRevision(revision => revision + 1);
    }
    previousSavedTags.current = { identity: tagIdentity, tags: savedTags };
  }, [savedTags, tagIdentity]);

  // Resolve the configured selector (via Namespace.useList) and keep the cache in
  // sync. The resolution is keyed on the persisted selector, so it re-runs after
  // applyNamespacesSelector persists a new value.
  const namespacePreparationTarget =
    cluster && (!clusterConf?.[cluster] || allowedNamespacesSelector.trim()) ? cluster : null;
  const namespacePreOpen = useClusterPreOpen(
    namespacePreparationTarget ? [namespacePreparationTarget] : []
  );
  const namespaceReady = !namespacePreOpen.enabled || namespacePreOpen.isSuccess;
  const statelessClusters = useTypedSelector(state => state.config.statelessClusters);
  const storedConfigRevision = useTypedSelector(state => state.config.statelessConfigRevision ?? 0);
  const storedSnapshotRevision = useTypedSelector(
    state => state.config.statelessConfigSnapshotRevision ?? 0
  );
  React.useLayoutEffect(() => {
    if (!namespacePreparationTarget || !namespaceReady) return;
    if (!namespacePreOpen.enabled && Object.hasOwn(statelessClusters ?? {}, cluster)) {
      const kubeconfig = getAcceptedStoredKubeconfig(cluster, storedConfigRevision);
      if (kubeconfig === undefined) return;
      completeClusterConnectionPreparation(cluster, { stored: true, kubeconfig });
    } else if (!namespacePreOpen.enabled) {
      completeClusterConnectionPreparation(cluster, { stored: false, kubeconfig: null });
    }
    return retainPreparedClusterConnection(namespacePreparationTarget);
  }, [
    cluster,
    namespacePreparationTarget,
    namespacePreOpen.enabled,
    namespaceReady,
    statelessClusters,
    storedConfigRevision,
    storedSnapshotRevision,
  ]);
  const namespacesSelectorResolution = useAllowedNamespacesFromSelector(
    namespaceReady ? cluster : '',
    allowedNamespacesSelector
  );
  const namespacesSelectorError = namespacesSelectorResolution.error
    ? t('translation|Failed to fetch namespaces for this selector: {{ error }}', {
        error: namespacesSelectorResolution.error.message,
      })
    : '';
  // A valid selector that resolved to no namespaces: warn the user so an empty
  // list is not mistaken for a still-loading or misconfigured state.
  const namespacesSelectorMatchedNothing =
    !!allowedNamespacesSelector &&
    namespacesSelectorResolution.isSuccess &&
    namespacesSelectorResolution.namespaces.length === 0;
  const preparationStatus = !namespaceReady ? (
    namespacePreOpen.isError ? (
      <Alert
        severity="error"
        action={
          <Button onClick={() => namespacePreOpen.retry()} color="inherit">
            {t('translation|Retry')}
          </Button>
        }
      >
        {namespacePreOpen.error instanceof Error
          ? namespacePreOpen.error.message
          : String(namespacePreOpen.error)}
      </Alert>
    ) : (
      <Typography role="status" aria-live="polite">
        {namespacePreOpen.message || t('translation|Preparing cluster…')}
      </Typography>
    )
  ) : null;

  function applyNamespacesSelector(selector: string) {
    if (adminAllowedNamespacesSelector.disabled) {
      return;
    }
    const trimmedSelector = selector.trim();
    // Persist the selector only; the resolution (and cache update) is handled by
    // useAllowedNamespacesFromSelector, which reacts to this change.
    setClusterSettings(settings => {
      const newSettings = { ...settings };
      if (trimmedSelector) {
        newSettings.allowedNamespacesSelector = trimmedSelector;
      } else {
        delete newSettings.allowedNamespacesSelector;
      }
      return newSettings;
    });
  }

  function storeNewAllowedNamespace(namespace: string) {
    if (adminAllowedNamespaces.disabled || !namespace || !isValidNamespaceFormat(namespace)) {
      return;
    }
    setNewAllowedNamespace('');
    setClusterSettings(settings => {
      const newSettings = { ...settings };
      const baseNamespaces =
        settings.allowedNamespaces && settings.allowedNamespaces.length > 0
          ? settings.allowedNamespaces
          : adminAllowedNamespaces.value ?? [];
      // Sort and avoid duplicates
      newSettings.allowedNamespaces = [...new Set([...baseNamespaces, namespace])].sort();
      return newSettings;
    });
  }

  const isValidDefaultNamespace = isValidNamespaceFormat(defaultNamespaceInput);
  const isValidNewAllowedNamespace = isValidNamespaceFormat(newAllowedNamespace);
  const invalidNamespaceMessage = t(
    "translation|Namespaces must contain only lowercase alphanumeric characters or '-', and must start and end with an alphanumeric character."
  );

  // If we don't have yet a cluster name from the URL, we are still loading.
  if (!clusterFromUrl) {
    return <Loader title={t('Loading')} />;
  }

  if (!clusterConf?.[cluster] && !namespaceReady) {
    return (
      <SectionBox title={t('translation|Cluster Settings')} backLink>
        {preparationStatus}
        <ClusterSelector currentCluster="" clusters={clusters} />
      </SectionBox>
    );
  }

  if (clusters.length === 0) {
    return (
      <>
        <SectionBox title={t('translation|Cluster Settings')} backLink />
        <Empty color={theme.palette.mode === 'dark' ? 'error.light' : 'error.main'}>
          {t('translation|There seem to be no clusters configured…')}
        </Empty>
      </>
    );
  }

  if (!clusterConf?.[cluster]) {
    return (
      <>
        <SectionBox title={t('translation|Cluster Settings')} backLink>
          <Typography
            color={theme.palette.mode === 'dark' ? 'error.light' : 'error.main'}
            component="h3"
            variant="h6"
          >
            {t(
              'translation|Cluster {{ clusterName }} does not exist. Please select a valid cluster:',
              {
                clusterName: clusterFromUrl,
              }
            )}
          </Typography>
          <ClusterSelector currentCluster="" clusters={clusters} />
        </SectionBox>
      </>
    );
  }

  const defaultNamespaceLabelID = 'default-namespace-label';
  const allowedNamespaceLabelID = 'allowed-namespace-label';
  const allowedNamespacesSelectorLabelID = 'allowed-namespaces-selector-label';
  const appearanceLabelID = 'cluster-appearance-label';
  const tagsLabelID = 'cluster-tags-label';
  const accentColorLabelID = 'accent-color-label';
  const clusterIconLabelID = 'cluster-icon-label';
  const colorButtonID = 'color-picker-button';
  const iconButtonID = 'icon-picker-button';

  return (
    <>
      <SectionBox title={t('translation|Cluster Settings')} backLink>
        <Box display="flex" justifyContent="space-between" alignItems="center">
          <ClusterSelector clusters={clusters} currentCluster={cluster} />
          <Link
            routeName="cluster"
            params={{ clusterPathParam: formatClusterPathParam([cluster]) }}
            tooltip={t('translation|Go to cluster')}
          >
            {t('translation|Go to cluster')}
          </Link>
        </Box>
        {isElectron() && canRename && (
          <ClusterNameEditor
            cluster={cluster}
            clusterConf={clusterConf}
            clusterSettings={clusterSettings}
            setClusterSettings={setClusterSettings}
          />
        )}
        <NameValueTable
          rows={[
            {
              name: (
                <Box>
                  <Typography id={appearanceLabelID}>{t('translation|Appearance')}</Typography>
                  <Typography variant="body2" color="textSecondary">
                    {t("translation|Stored in your browser's localStorage (per-browser setting).")}
                  </Typography>
                </Box>
              ),
              value: (
                <Box display="flex" flexDirection="column" gap={2} sx={{ minWidth: 280 }}>
                  {/* Color Picker */}
                  <Box>
                    <Typography
                      id={accentColorLabelID}
                      variant="subtitle2"
                      component="span"
                      sx={{ mb: 1 }}
                    >
                      {t('translation|Accent color')}
                    </Typography>
                    <Box display="flex" alignItems="center" gap={1}>
                      {appearanceAccentColor && (
                        <Box
                          sx={{
                            width: 32,
                            height: 32,
                            borderRadius: 1,
                            backgroundColor: appearanceAccentColor,
                            border: `1px solid ${theme.palette.divider}`,
                          }}
                        />
                      )}
                      <Button
                        id={colorButtonID}
                        variant="outlined"
                        size="small"
                        onClick={() => setColorPickerOpen(true)}
                        startIcon={<Icon icon="mdi:palette" />}
                        aria-labelledby={`${appearanceLabelID} ${accentColorLabelID} ${colorButtonID}`}
                      >
                        {appearanceAccentColor
                          ? t('translation|Change Color')
                          : t('translation|Choose Color')}
                      </Button>
                      {appearanceAccentColor && (
                        <IconButton
                          size="small"
                          onClick={() => updateAppearance({ accentColor: '' })}
                          aria-label={t('translation|Clear accent color')}
                        >
                          <Icon icon="mdi:close" />
                        </IconButton>
                      )}
                    </Box>
                  </Box>

                  {/* Icon Picker */}
                  <Box>
                    <Typography
                      id={clusterIconLabelID}
                      variant="subtitle2"
                      component="span"
                      sx={{ mb: 1 }}
                    >
                      {t('translation|Cluster icon')}
                    </Typography>
                    <Box display="flex" alignItems="center" gap={1}>
                      {appearanceIcon && <Icon icon={appearanceIcon} width={24} />}
                      <Button
                        id={iconButtonID}
                        variant="outlined"
                        size="small"
                        onClick={() => setIconPickerOpen(true)}
                        startIcon={<Icon icon="mdi:emoticon-outline" />}
                        aria-labelledby={`${appearanceLabelID} ${clusterIconLabelID} ${iconButtonID}`}
                      >
                        {appearanceIcon
                          ? t('translation|Change Icon')
                          : t('translation|Choose Icon')}
                      </Button>
                      {appearanceIcon && (
                        <IconButton
                          size="small"
                          onClick={() => updateAppearance({ icon: '' })}
                          aria-label={t('translation|Clear cluster icon')}
                        >
                          <Icon icon="mdi:close" />
                        </IconButton>
                      )}
                    </Box>
                  </Box>
                </Box>
              ),
            },
            {
              name: (
                <Box>
                  <Typography id={tagsLabelID}>{t('translation|Tags')}</Typography>
                  <Typography variant="body2" color="textSecondary">
                    {tagStorage.helpText}
                  </Typography>
                </Box>
              ),
              value: (
                <Box role="group" aria-labelledby={tagsLabelID} sx={{ minWidth: 280 }}>
                  <ClusterTagsEditor
                    key={`${cluster}-${tagsEditorRevision}`}
                    value={tagsDraft}
                    onChange={setTagsDraft}
                    onValidityChange={setTagRowsValid}
                    disabled={tagStorage.saving}
                  />
                  {tagStorage.error && <Alert severity="error">{tagStorage.error}</Alert>}
                  <Box display="flex" gap={1} sx={{ mt: 1 }}>
                    <Button
                      variant="contained"
                      size="small"
                      disabled={
                        tagStorage.saving ||
                        !tagRowsValid ||
                        !canSaveClusterTags(savedTags, tagsDraft)
                      }
                      onClick={async () => {
                        await tagStorage.save(tagsDraft);
                      }}
                    >
                      {t('translation|Save tags')}
                    </Button>
                    <Button
                      variant="outlined"
                      size="small"
                      color="secondary"
                      disabled={
                        tagStorage.saving || (tagRowsValid && labelMapsEqual(savedTags, tagsDraft))
                      }
                      onClick={() => {
                        setTagsDraft(savedTags);
                        setTagsEditorRevision(revision => revision + 1);
                      }}
                    >
                      {t('translation|Discard changes')}
                    </Button>
                  </Box>
                </Box>
              ),
            },
          ]}
        />
        <NameValueTable
          rows={[
            {
              name: t('translation|Default namespace'),
              nameID: defaultNamespaceLabelID,
              value: (
                <TextField
                  onChange={event => {
                    const value = event.target.value.replace(/\s/g, '');
                    setDefaultNamespaceInput(value);
                    if (isValidNamespaceFormat(value) || value === '') {
                      setClusterSettings(s => ({ ...s, defaultNamespace: value }));
                    }
                  }}
                  value={defaultNamespaceInput}
                  placeholder={placeholderNamespace}
                  error={!isValidDefaultNamespace}
                  inputProps={{
                    'aria-labelledby': defaultNamespaceLabelID,
                  }}
                  helperText={
                    isValidDefaultNamespace
                      ? t(
                          'translation|The default namespace for e.g. when applying resources (when not specified directly).'
                        )
                      : invalidNamespaceMessage
                  }
                  variant="outlined"
                  size="small"
                  InputProps={{
                    sx: { maxWidth: 250 },
                  }}
                />
              ),
            },
            {
              name: (
                <Typography id={allowedNamespaceLabelID}>
                  {t('translation|Allowed namespaces')}
                </Typography>
              ),
              hide: adminAllowedNamespaces.hidden,
              value: (
                <>
                  <TextField
                    disabled={adminAllowedNamespaces.disabled}
                    onChange={event => {
                      let value = event.target.value;
                      value = value.replace(/\s/g, '');
                      setNewAllowedNamespace(value);
                    }}
                    placeholder={t('glossary|Namespace')}
                    error={!isValidNewAllowedNamespace}
                    value={newAllowedNamespace}
                    helperText={
                      isValidNewAllowedNamespace
                        ? t(
                            'translation|The list of namespaces you are allowed to access in this cluster.'
                          )
                        : invalidNamespaceMessage
                    }
                    autoComplete="off"
                    inputProps={{
                      'aria-labelledby': allowedNamespaceLabelID,
                      form: {
                        autocomplete: 'off',
                      },
                    }}
                    variant="outlined"
                    size="small"
                    InputProps={{
                      endAdornment: (
                        <IconButton
                          onClick={() => {
                            storeNewAllowedNamespace(newAllowedNamespace);
                          }}
                          disabled={
                            !newAllowedNamespace ||
                            !isValidNewAllowedNamespace ||
                            adminAllowedNamespaces.disabled
                          }
                          size="medium"
                          aria-label={t('translation|Add namespace')}
                        >
                          <InlineIcon icon="mdi:plus-circle" />
                        </IconButton>
                      ),
                      onKeyDown: event => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          if (newAllowedNamespace && isValidNewAllowedNamespace) {
                            storeNewAllowedNamespace(newAllowedNamespace);
                          }
                        }
                      },
                      autoComplete: 'off',
                      sx: { maxWidth: 250 },
                    }}
                  />
                  <Box
                    sx={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      '& > *': {
                        margin: theme.spacing(0.5),
                      },
                      marginTop: theme.spacing(1),
                    }}
                  >
                    {allowedNamespaces.map(namespace => (
                      <Chip
                        key={namespace}
                        label={namespace}
                        size="small"
                        clickable={false}
                        onDelete={
                          adminAllowedNamespaces.disabled
                            ? undefined
                            : () => {
                                setClusterSettings(settings => {
                                  const newSettings = { ...settings };
                                  const baseNamespaces =
                                    settings.allowedNamespaces &&
                                    settings.allowedNamespaces.length > 0
                                      ? settings.allowedNamespaces
                                      : adminAllowedNamespaces.value ?? [];
                                  newSettings.allowedNamespaces = baseNamespaces.filter(
                                    ns => ns !== namespace
                                  );
                                  return newSettings;
                                });
                              }
                        }
                      />
                    ))}
                  </Box>
                </>
              ),
            },
            {
              name: (
                <Typography id={allowedNamespacesSelectorLabelID}>
                  {t('translation|Allowed namespaces label selector')}
                </Typography>
              ),
              hide: adminAllowedNamespacesSelector.hidden,
              value: (
                <>
                  {preparationStatus}
                  <TextField
                    disabled={adminAllowedNamespacesSelector.disabled}
                    onChange={event => {
                      setNamespacesSelectorInput(event.target.value);
                    }}
                    placeholder={'team=frontend,env=prod'}
                    error={!!namespacesSelectorError}
                    value={
                      adminAllowedNamespacesSelector.disabled
                        ? allowedNamespacesSelector
                        : namespacesSelectorInput
                    }
                    helperText={
                      namespacesSelectorError ||
                      t(
                        'translation|A label selector used to automatically find the namespaces you are allowed to access in this cluster. Press Enter or the apply button to resolve it. The resolved namespaces are combined with the allowed namespaces list above.'
                      )
                    }
                    autoComplete="off"
                    inputProps={{
                      'aria-labelledby': allowedNamespacesSelectorLabelID,
                    }}
                    variant="outlined"
                    size="small"
                    InputProps={{
                      endAdornment: (
                        <IconButton
                          onClick={() => {
                            applyNamespacesSelector(namespacesSelectorInput);
                          }}
                          disabled={
                            adminAllowedNamespacesSelector.disabled ||
                            namespacesSelectorResolution.isFetching ||
                            namespacesSelectorInput.trim() === allowedNamespacesSelector
                          }
                          size="medium"
                          aria-label={t('translation|Apply label selector')}
                        >
                          <InlineIcon icon="mdi:check-circle" />
                        </IconButton>
                      ),
                      onKeyDown: event => {
                        if (event.key === 'Enter') {
                          applyNamespacesSelector(namespacesSelectorInput);
                        }
                      },
                      autoComplete: 'off',
                      sx: { maxWidth: 250 },
                    }}
                  />
                  <Box
                    sx={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      '& > *': {
                        margin: theme.spacing(0.5),
                      },
                      marginTop: theme.spacing(1),
                    }}
                  >
                    {namespacesSelectorMatchedNothing ? (
                      <Typography variant="body2" sx={{ color: 'warning.main' }}>
                        {t('translation|No namespaces match this selector')}
                      </Typography>
                    ) : (
                      namespacesSelectorResolution.namespaces.map(namespace => (
                        <Chip key={namespace} label={namespace} size="small" clickable={false} />
                      ))
                    )}
                  </Box>
                </>
              ),
            },
          ]}
        />
      </SectionBox>
      <NodeShellSettings
        cluster={cluster}
        clusterSettings={clusterSettings}
        setClusterSettings={setClusterSettings}
      />
      <PodDebugSettings
        cluster={cluster}
        clusterSettings={clusterSettings}
        setClusterSettings={setClusterSettings}
      />
      {removableCluster && isElectron() && (
        <Box pt={2} textAlign="right">
          <ConfirmButton
            color="secondary"
            onConfirm={() => removeCluster()}
            confirmTitle={t('translation|Remove Cluster')}
            confirmDescription={t(
              'translation|Are you sure you want to remove the cluster "{{ clusterName }}"?',
              { clusterName: cluster }
            )}
          >
            {t('translation|Remove Cluster')}
          </ConfirmButton>
        </Box>
      )}

      <ColorPicker
        open={colorPickerOpen}
        currentColor={appearanceAccentColor}
        onClose={() => setColorPickerOpen(false)}
        onSelectColor={color => updateAppearance({ accentColor: color })}
      />

      <IconPicker
        open={iconPickerOpen}
        currentIcon={appearanceIcon}
        onClose={() => setIconPickerOpen(false)}
        onSelectIcon={icon => updateAppearance({ icon })}
      />
    </>
  );
}
