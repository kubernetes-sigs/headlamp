/*
 * Copyright 2026 The Kubernetes Authors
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
import Button from '@mui/material/Button';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem, { MenuItemProps } from '@mui/material/MenuItem';
import { useSnackbar } from 'notistack';
import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { ResourceAction, ResourceActionProvider } from '../../../redux/actionButtonsSlice';
import { useTypedSelector } from '../../../redux/hooks';

export function getResourceActions(resource: KubeObject, providers: ResourceActionProvider[]) {
  return providers
    .flatMap(provider => provider(resource))
    .filter(action =>
      typeof action.visible === 'function' ? action.visible(resource) : action.visible !== false
    );
}

const NO_PROVIDERS: ResourceActionProvider[] = [];

/** Selects the registered providers, tolerating partial stores that lack the actionButtons slice. */
export function useResourceActionProviders() {
  return useTypedSelector(state => state.actionButtons?.resourceActionProviders ?? NO_PROVIDERS);
}

export function useResourceActions(resource: KubeObject | null) {
  const providers = useResourceActionProviders();
  return resource ? getResourceActions(resource, providers) : [];
}

export function PluginResourceAction({
  resource,
  definition,
  buttonStyle,
  closeMenu,
  pendingState,
  ...menuItemProps
}: {
  resource: KubeObject;
  definition: ResourceAction;
  buttonStyle: 'primary' | 'menu';
  closeMenu?: () => void;
  /** In-flight state owned by a parent that outlives the menu; falls back to local state. */
  pendingState?: { pending: boolean; setPending: (pending: boolean) => void };
} & Omit<MenuItemProps, 'onClick' | 'disabled' | 'children' | 'resource'>) {
  const { enqueueSnackbar } = useSnackbar();
  const [localPending, setLocalPending] = useState(false);
  const pending = pendingState ? pendingState.pending : localPending;
  const setPending = pendingState ? pendingState.setPending : setLocalPending;

  async function runAction() {
    if (pending) return;
    setPending(true);
    try {
      await definition.action(resource);
    } catch (error) {
      enqueueSnackbar(error instanceof Error ? error.message : String(error), { variant: 'error' });
    } finally {
      setPending(false);
      // Close only once the action settles so the item stays disabled while it runs.
      closeMenu?.();
    }
  }

  if (buttonStyle === 'menu') {
    return (
      <MenuItem {...menuItemProps} disabled={pending} onClick={runAction}>
        {definition.icon && (
          <ListItemIcon>
            <Icon icon={definition.icon} width="20" />
          </ListItemIcon>
        )}
        <ListItemText>{definition.label}</ListItemText>
      </MenuItem>
    );
  }

  return (
    <Button
      disabled={pending}
      onClick={runAction}
      startIcon={definition.icon ? <Icon icon={definition.icon} /> : undefined}
    >
      {definition.label}
    </Button>
  );
}

export function PluginResourceActions({
  resource,
  actions,
}: {
  resource: KubeObject;
  actions: ResourceAction[];
}) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const menuId = useId();
  // Keyed by action id so an in-flight action stays blocked when the menu is dismissed and reopened.
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const pendingStateFor = (id: string) => ({
    pending: pendingIds.has(id),
    setPending: (pending: boolean) =>
      setPendingIds(previous => {
        const next = new Set(previous);
        if (pending) next.add(id);
        else next.delete(id);
        return next;
      }),
  });
  const { t } = useTranslation();
  const primary = actions.filter(action => action.type === 'primary');
  const secondary = actions.filter(action => action.type !== 'primary');

  return (
    <>
      {primary.map(action => (
        <PluginResourceAction
          key={action.id}
          resource={resource}
          definition={action}
          buttonStyle="primary"
          pendingState={pendingStateFor(action.id)}
        />
      ))}
      {secondary.length > 0 && (
        <>
          <Button
            aria-controls={anchorEl ? menuId : undefined}
            aria-expanded={Boolean(anchorEl)}
            aria-haspopup="menu"
            onClick={event => setAnchorEl(event.currentTarget)}
          >
            {t('translation|Actions')}
          </Button>
          <Menu
            id={menuId}
            anchorEl={anchorEl}
            open={Boolean(anchorEl)}
            onClose={() => setAnchorEl(null)}
          >
            {secondary.map(action => (
              <PluginResourceAction
                key={action.id}
                resource={resource}
                definition={action}
                buttonStyle="menu"
                pendingState={pendingStateFor(action.id)}
                closeMenu={() => setAnchorEl(null)}
              />
            ))}
          </Menu>
        </>
      )}
    </>
  );
}
