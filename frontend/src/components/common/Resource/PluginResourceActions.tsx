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
import MenuItem from '@mui/material/MenuItem';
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
}: {
  resource: KubeObject;
  definition: ResourceAction;
  buttonStyle: 'primary' | 'menu';
  closeMenu?: () => void;
}) {
  const { enqueueSnackbar } = useSnackbar();
  const [pending, setPending] = useState(false);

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
      <MenuItem disabled={pending} onClick={runAction}>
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
                closeMenu={() => setAnchorEl(null)}
              />
            ))}
          </Menu>
        </>
      )}
    </>
  );
}
