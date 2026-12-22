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
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Typography,
} from '@mui/material';
import IconButton from '@mui/material/IconButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Tooltip from '@mui/material/Tooltip';
import { useSnackbar } from 'notistack';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useHistory } from 'react-router-dom';
import helpers from '../../../helpers';
import {
  getClusterField,
  getClusterSource,
  getClusterSourceLabel,
  translateClusterLabel,
} from '../../../helpers/clusterPresentation';
import { useClusterPresentation } from '../../../helpers/useClusterPresentation';
import { formatClusterPathParam } from '../../../lib/cluster';
import { deleteCluster } from '../../../lib/k8s/api/v1/clusterApi';
import { Cluster } from '../../../lib/k8s/cluster';
import { createRouteURL } from '../../../lib/router/createRouteURL';
import { useId } from '../../../lib/util';
import { BUILT_IN_DELETE_DIALOG, ClusterDeleteHandler } from '../../../redux/clusterProviderSlice';
import { setConfig } from '../../../redux/configSlice';
import { useTypedSelector } from '../../../redux/hooks';
import { enqueueConfigOperation } from '../../../stateless/configOperationQueue';
import { ConfirmDialog } from '../../common/ConfirmDialog';
import ErrorBoundary from '../../common/ErrorBoundary/ErrorBoundary';
import CopyButton from '../../common/Resource/CopyButton';
import ClusterTagsDialog from '../Settings/ClusterTagsEditor';
import KubeconfigDownloadDialog from './KubeconfigDownloadDialog';

/**
 * The dialog of the first plugin delete handler that owns the cluster, or null when no plugin
 * owns it. A handler that throws owns nothing.
 */
function findPluginDeleteDialog(handlers: ClusterDeleteHandler[], cluster: Cluster): string | null {
  for (const handler of handlers) {
    try {
      if (handler.owns(cluster)) {
        return handler.dialog;
      }
    } catch (err) {
      console.error('Cluster delete handler failed', err);
    }
  }
  return null;
}

interface ClusterContextMenuProps {
  /** The cluster for the context menu to act on. */
  cluster: Cluster;
  /** Called after the cluster is successfully removed. */
  onClusterRemoved?: () => void;
}

/**
 * ClusterContextMenu component displays a context menu for a given cluster.
 */
export default function ClusterContextMenu({
  cluster,
  onClusterRemoved = () => window.location.reload(),
}: ClusterContextMenuProps) {
  const { t } = useTranslation(['translation']);
  const { getLabel, sources } = useClusterPresentation();
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const source = sources.find(view => view.id === getClusterSource(cluster));
  const detailFields = [...(source?.columns || []), ...(source?.detailFields || [])];
  const history = useHistory();
  const dispatch = useDispatch();
  const [anchorEl, setAnchorEl] = React.useState<null | HTMLElement>(null);
  const menuId = useId('context-menu');
  const [openConfirmDialog, setOpenConfirmDialog] = React.useState<string | null>(null);
  const [tagsDialogOpen, setTagsDialogOpen] = React.useState(false);
  const [kubeconfigDialogOpen, setKubeconfigDialogOpen] = React.useState(false);
  const dialogs = useTypedSelector(state => state.clusterProvider.dialogs);
  const menuItems = useTypedSelector(state => state.clusterProvider.menuItems);
  const deleteHandlers = useTypedSelector(state => state.clusterProvider.deleteHandlers);
  const isDynamicClusterEnabled = useTypedSelector(state => state.config.isDynamicClusterEnabled);
  const allowKubeconfigChanges = useTypedSelector(state => state.config.allowKubeconfigChanges);
  const { enqueueSnackbar } = useSnackbar();

  const kubeconfigOrigin = cluster.meta_data?.origin?.kubeconfig;
  const deleteFromKubeconfig = cluster.meta_data?.source === 'kubeconfig';
  // A plugin that owns this cluster handles its Delete with the plugin's own dialog.
  const pluginDeleteDialog = findPluginDeleteDialog(deleteHandlers, cluster);

  function removeCluster(cluster: Cluster) {
    const clusterID = cluster.meta_data?.clusterID;
    const originalName = cluster.meta_data?.originalName ?? '';
    const clusterName = cluster.name;

    enqueueConfigOperation(async () => {
      const config = await deleteCluster(
        clusterName,
        deleteFromKubeconfig,
        clusterID,
        kubeconfigOrigin,
        originalName
      );
      dispatch(setConfig(config));
    })
      .then(() => {
        onClusterRemoved();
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
  }

  function removeClusterDescription(cluster: Cluster) {
    const description = deleteFromKubeconfig
      ? t(
          'translation|This action will remove context "{{ clusterName }}" from "{{ source }}". It will not delete the cluster.',
          {
            clusterName: cluster.name,
            source: kubeconfigOrigin,
          }
        )
      : t('translation|This action will remove cluster "{{ clusterName }}".', {
          clusterName: cluster.name,
        });

    const removeFromKubeconfigDes = deleteFromKubeconfig
      ? t('translation|This action cannot be undone! Do you want to proceed?')
      : t('translation|Remove this cluster?');

    return (
      <>
        {description}
        {removeFromKubeconfigDes && (
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              marginTop: '1rem',
              marginBottom: '1rem',
            }}
          >
            <DialogContentText id="alert-dialog-description">
              {removeFromKubeconfigDes}
            </DialogContentText>
          </Box>
        )}
      </>
    );
  }

  function handleMenuClose() {
    setAnchorEl(null);
  }

  return (
    <>
      <Tooltip title={t('Actions')}>
        <IconButton
          size="small"
          onClick={event => {
            setAnchorEl(event.currentTarget);
          }}
          aria-haspopup="menu"
          aria-controls={menuId}
          aria-label={t('Actions')}
        >
          <Icon icon="mdi:more-vert" />
        </IconButton>
      </Tooltip>
      <Menu
        id={menuId}
        anchorEl={anchorEl}
        open={Boolean(anchorEl)}
        onClose={() => {
          handleMenuClose();
        }}
      >
        <MenuItem
          onClick={() => {
            history.push(
              createRouteURL('cluster', {
                clusterPathParam: formatClusterPathParam([cluster.name]),
              })
            );
            handleMenuClose();
          }}
        >
          <ListItemText>{t('translation|View')}</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            history.push(createRouteURL('settingsCluster', { cluster: cluster.name }));
            handleMenuClose();
          }}
        >
          <ListItemText>{t('translation|Settings')}</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            setDetailsOpen(true);
            handleMenuClose();
          }}
        >
          <ListItemText>{t('Connection details')}</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            setTagsDialogOpen(true);
            handleMenuClose();
          }}
        >
          <ListItemText>{t('translation|Edit tags')}</ListItemText>
        </MenuItem>
        {cluster.kubeconfig_download && (
          <MenuItem
            onClick={() => {
              setKubeconfigDialogOpen(true);
              handleMenuClose();
            }}
          >
            <ListItemText>{t('translation|Download kubeconfig')}</ListItemText>
          </MenuItem>
        )}
        {(pluginDeleteDialog !== null ||
          (cluster.meta_data?.source === 'dynamic_cluster' &&
            (helpers.isElectron() || isDynamicClusterEnabled)) ||
          (cluster.meta_data?.source === 'kubeconfig' &&
            (helpers.isElectron() || allowKubeconfigChanges))) && (
          <MenuItem
            onClick={() => {
              setOpenConfirmDialog(pluginDeleteDialog ?? BUILT_IN_DELETE_DIALOG);
              handleMenuClose();
            }}
          >
            <ListItemText>
              {pluginDeleteDialog !== null
                ? t('translation|Delete')
                : deleteFromKubeconfig
                ? t('translation|Remove Context')
                : t('translation|Remove Cluster')}
            </ListItemText>
          </MenuItem>
        )}
        {menuItems.map((Item, index) => {
          return (
            <Item
              cluster={cluster}
              setOpenConfirmDialog={setOpenConfirmDialog}
              handleMenuClose={handleMenuClose}
              key={index}
            />
          );
        })}
      </Menu>
      <Dialog
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        fullWidth
        maxWidth="sm"
        aria-labelledby={`${menuId}-details`}
      >
        <DialogTitle id={`${menuId}-details`}>{t('Connection details')}</DialogTitle>
        <DialogContent sx={{ overflowWrap: 'anywhere' }}>
          <Typography variant="h6">{getLabel(cluster).name}</Typography>
          <Typography color="text.secondary">
            {translateClusterLabel(getClusterSourceLabel(cluster, sources), t)}
          </Typography>
          <Box component="dl" sx={{ '& dt': { mt: 2, color: 'text.secondary' }, '& dd': { m: 0 } }}>
            <dt>{t('Connection ID')}</dt>
            <dd>
              {cluster.name}
              <CopyButton text={cluster.name} />
            </dd>
            {cluster.server && (
              <>
                <dt>{t('API server')}</dt>
                <dd>{cluster.server}</dd>
              </>
            )}
            {detailFields.map(column => (
              <React.Fragment key={column.key}>
                <dt>{translateClusterLabel(column.label, t)}</dt>
                <dd>{getClusterField(cluster, column.key) || '—'}</dd>
              </React.Fragment>
            ))}
            {getClusterField(cluster, 'root') &&
              !detailFields.some(field => field.key === 'root') && (
                <>
                  <dt>{t('Management context')}</dt>
                  <dd>{getClusterField(cluster, 'root')}</dd>
                </>
              )}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDetailsOpen(false)}>{t('Close')}</Button>
        </DialogActions>
      </Dialog>
      <ConfirmDialog
        open={openConfirmDialog === BUILT_IN_DELETE_DIALOG}
        handleClose={() => setOpenConfirmDialog('')}
        confirmLabel={t('translation|Remove')}
        onConfirm={() => {
          setOpenConfirmDialog('');
          removeCluster(cluster);
        }}
        title={
          deleteFromKubeconfig ? t('translation|Remove Context') : t('translation|Remove Cluster')
        }
        description={removeClusterDescription(cluster)}
      />
      <ClusterTagsDialog
        open={tagsDialogOpen}
        cluster={cluster.name}
        clusterInfo={cluster}
        onClose={() => setTagsDialogOpen(false)}
      />
      {cluster.kubeconfig_download && (
        <KubeconfigDownloadDialog
          open={kubeconfigDialogOpen}
          cluster={cluster.name}
          onClose={() => setKubeconfigDialogOpen(false)}
        />
      )}
      {openConfirmDialog !== null &&
        dialogs.map((Dialog, index) => {
          return (
            <ErrorBoundary>
              <Dialog
                cluster={cluster}
                openConfirmDialog={openConfirmDialog}
                setOpenConfirmDialog={setOpenConfirmDialog}
                key={index}
              />
            </ErrorBoundary>
          );
        })}
    </>
  );
}
