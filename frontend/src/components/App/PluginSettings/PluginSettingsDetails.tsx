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

import Box, { BoxProps } from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import _ from 'lodash';
import { isValidElement, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useHistory, useParams } from 'react-router-dom';
import { isElectron } from '../../../helpers/isElectron';
import { ConfigStore } from '../../../plugin/configStore';
import { PluginInfo } from '../../../plugin/pluginsSlice';
import { HeadlampEventType, useEventCallback } from '../../../redux/headlampEventSlice';
import { useTypedSelector } from '../../../redux/hooks';
import {
  AdminSettingsState,
  initialAdminSettingsState,
} from '../../../settings/adminSettingsSlice';
import { joinSettingsPath } from '../../../settings/settingsPath';
import { getDisplayMode } from '../../../settings/settingsResolution';
import NotFoundComponent from '../../404';
import { SectionHeader } from '../../common';
import ActionButton from '../../common/ActionButton';
import { ConfirmDialog } from '../../common/Dialog';
import ErrorBoundary from '../../common/ErrorBoundary';
import { SectionBox } from '../../common/SectionBox';
import PluginSettingsSchemaForm, {
  resolveRootSchema,
  schemaAllowsKey,
} from './PluginSettingsSchemaForm';
import { usePluginDelete } from './usePluginDelete';

// Helper function to open plugin folder in file explorer (Electron only)
function openPluginFolder(plugin: PluginInfo) {
  if (!isElectron()) {
    return;
  }

  const folderName = plugin.folderName || plugin.name.split('/').pop();
  if (!folderName || !plugin.type) {
    return;
  }

  const { desktopApi } = window as any;
  if (desktopApi?.send) {
    desktopApi.send('open-plugin-folder', {
      folderName,
      type: plugin.type,
    });
  }
}

// Helper to check if we can open the plugin folder
function canOpenPluginFolder(plugin: PluginInfo): boolean {
  if (!isElectron()) {
    return false;
  }

  const folderName = plugin.folderName || plugin.name.split('/').pop();
  return !!(folderName && plugin.type);
}

const PluginSettingsDetailsInitializer = (props: { plugin: PluginInfo }) => {
  const { plugin } = props;
  const store = new ConfigStore(plugin.name);
  const pluginConf = store.useConfig();
  const config = pluginConf() as { [key: string]: any };
  const adminSettings = useTypedSelector(state => state.adminSettings);
  const deletePluginAction = usePluginDelete();
  const dispatchHeadlampEvent = useEventCallback(HeadlampEventType.PLUGIN_DETAILS_VIEW);

  useEffect(() => {
    dispatchHeadlampEvent({ plugin });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin]);

  function handleSave(data: { [key: string]: any }) {
    store.set(data);
  }

  function handleDeleteConfirm() {
    // The hook handles the snackbar, navigation, and reload. The promise rejects
    // on failure but we ignore it here since the user stays on the detail page.
    deletePluginAction(plugin).catch(() => {});
  }

  return (
    <PluginSettingsDetailsPure
      config={config}
      plugin={plugin}
      onSave={handleSave}
      onDelete={handleDeleteConfirm}
      adminSettings={adminSettings}
    />
  );
};

export default function PluginSettingsDetails() {
  const pluginSettings = useTypedSelector(state => state.plugins.pluginSettings);
  const { name, type } = useParams<{ name: string; type?: string }>();

  const plugin = useMemo(() => {
    let decodedName: string;
    let decodedType: string | undefined;
    try {
      decodedName = decodeURIComponent(name);
      decodedType = type ? decodeURIComponent(type) : undefined;
    } catch {
      return undefined;
    }

    // If type is specified, find exact match by name and type
    if (decodedType) {
      return pluginSettings.find(
        plugin => plugin.name === decodedName && (plugin.type || 'shipped') === decodedType
      );
    }

    // Otherwise, prefer the loaded copy before falling back for backwards compatibility
    const matches = pluginSettings.filter(plugin => plugin.name === decodedName);
    return matches.find(plugin => plugin.isLoaded === true) ?? matches[0];
  }, [pluginSettings, name, type]);

  if (!plugin) {
    return <NotFoundComponent />;
  }

  return <PluginSettingsDetailsInitializer plugin={plugin} />;
}

const ScrollableBox = (props: BoxProps) => (
  <Box
    sx={{
      overflowY: 'scroll',
      msOverflowStyle: 'none',
      scrollbarWidth: 'none',
      '&::-webkit-scrollbar': {
        display: 'none',
      },
    }}
    {...props}
  />
);

/**
 * Represents the properties expected by the PluginSettingsDetails component.
 *
 * @property {Object} [config] - Optional configuration settings for the plugin. This is an object that contains current configuration of the plugin.
 * @property {PluginInfo} plugin - Information about the plugin.
 * @property {(data: { [key: string]: any }) => void} [onSave] - Optional callback function that is called when the settings are saved. The function receives an object representing the updated configuration settings for the plugin.
 * @property {() => void} onDelete - Callback function that is called when the plugin is requested to be deleted. This function does not take any parameters and does not return anything.
 *
 * @see PluginInfo - Refer to the PluginInfo documentation for details on what this object should contain.
 */
export interface PluginSettingsDetailsPureProps {
  config?: { [key: string]: any };
  plugin: PluginInfo;
  onSave?: (data: { [key: string]: any }) => void;
  onDelete: () => void;
  adminSettings?: AdminSettingsState;
}

export function PluginSettingsDetailsPure(props: PluginSettingsDetailsPureProps) {
  const { config, plugin, onSave, onDelete, adminSettings = initialAdminSettingsState } = props;
  const { t } = useTranslation(['translation']);
  const settingsSchema = plugin.headlamp?.settingsSchema;
  const hasCustomSettings =
    isValidElement(plugin.settingsComponent) || typeof plugin.settingsComponent === 'function';
  const usesSchemaForm = settingsSchema !== undefined && !hasCustomSettings;
  const [data, setData] = useState<{ [key: string]: any } | undefined>(config);
  const [isValid, setIsValid] = useState(!usesSchemaForm);
  const dataToSave = useMemo(() => {
    if (!usesSchemaForm) {
      return data;
    }
    const resolvedRoot =
      settingsSchema !== undefined ? resolveRootSchema(settingsSchema) : undefined;
    const schemaObject =
      typeof resolvedRoot === 'object' && resolvedRoot !== null ? resolvedRoot : {};
    const safeEntries =
      data && typeof data === 'object' && !Array.isArray(data) ? Object.entries(data) : [];
    const result: Record<string, any> = {};
    for (const [key, value] of safeEntries) {
      if (value === undefined) {
        continue;
      }
      if (
        schemaObject.additionalProperties !== false ||
        (settingsSchema !== undefined && schemaAllowsKey(settingsSchema, key))
      ) {
        const path = joinSettingsPath('plugins', plugin.name, key);
        const display = getDisplayMode(adminSettings, path);
        if (display === 'hidden' || display === 'disabled') {
          continue;
        }
        Object.defineProperty(result, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      }
    }
    return data === undefined && Object.keys(result).length === 0 ? undefined : result;
  }, [adminSettings, data, plugin.name, settingsSchema, usesSchemaForm]);
  const enableSaveButton = useMemo(
    () => !_.isEqual(config, dataToSave) && (!usesSchemaForm || isValid),
    [config, dataToSave, isValid, usesSchemaForm]
  );
  const [openDeleteDialog, setOpenDeleteDialog] = useState(false);
  const history = useHistory();
  const [author, name] = plugin.name.includes('@')
    ? plugin.name.substring(1).split(/\/(.+)/)
    : [null, plugin.name];

  function onDataChange(data: { [key: string]: any }) {
    setData(data);
  }

  async function handleSave() {
    if (onSave && dataToSave) {
      await onSave(dataToSave);
      history.push('/settings/plugins');
    }
  }

  function handleDelete() {
    setOpenDeleteDialog(true);
  }

  function handleDeleteConfirm() {
    onDelete();
  }

  async function handleCancel() {
    await setData(config);
    history.push('/settings/plugins');
  }

  let component;
  // Only show settings component if this plugin is actually loaded
  if (plugin.isLoaded !== false) {
    if (isValidElement(plugin.settingsComponent)) {
      component = plugin.settingsComponent;
    } else if (typeof plugin.settingsComponent === 'function') {
      const Comp = plugin.settingsComponent;
      if (plugin.displaySettingsComponentWithSaveButton) {
        component = <Comp onDataChange={onDataChange} data={data} />;
      } else {
        component = <Comp />;
      }
    } else if (usesSchemaForm) {
      component = (
        <PluginSettingsSchemaForm
          pluginName={plugin.name}
          schema={settingsSchema!}
          data={data ?? {}}
          adminSettings={adminSettings}
          onDataChange={onDataChange}
          onValidityChange={setIsValid}
        />
      );
    } else {
      component = null;
    }
  } else {
    component = null;
  }

  return (
    <>
      <SectionBox
        aria-live="polite"
        title={
          <SectionHeader
            title={name}
            titleSideActions={[
              usesSchemaForm && (
                <Chip
                  label={t('translation|Preview')}
                  size="small"
                  color="warning"
                  variant="outlined"
                />
              ),
              plugin.type && (
                <Chip
                  label={
                    plugin.type === 'development'
                      ? t('translation|Development')
                      : plugin.type === 'user'
                      ? t('translation|User-installed')
                      : t('translation|Shipped')
                  }
                  size="small"
                  color={
                    plugin.type === 'development'
                      ? 'primary'
                      : plugin.type === 'user'
                      ? 'info'
                      : 'default'
                  }
                />
              ),
              plugin.isLoaded === false && plugin.overriddenBy && (
                <Chip
                  label={t('translation|Not Loaded')}
                  size="small"
                  color="warning"
                  variant="outlined"
                />
              ),
            ]}
            actions={
              isElectron()
                ? [
                    ...(canOpenPluginFolder(plugin)
                      ? [
                          <ActionButton
                            description={t('translation|Open Plugin Folder')}
                            icon="mdi:folder-open"
                            onClick={() => openPluginFolder(plugin)}
                          />,
                        ]
                      : []),
                    ...(plugin.type !== 'shipped'
                      ? [
                          <ActionButton
                            description={t('translation|Delete Plugin')}
                            icon="mdi:delete"
                            onClick={handleDelete}
                            color="error"
                          />,
                        ]
                      : []),
                  ]
                : []
            }
            subtitle={
              author ? (
                <Typography
                  component="span"
                  variant="body2"
                  color="text.secondary"
                  sx={{ display: 'block', fontStyle: 'normal', mt: 0.5 }}
                >
                  {t('translation|Published by {{author}}', { author })}
                </Typography>
              ) : undefined
            }
            noPadding={false}
            headerStyle="main"
          />
        }
        backLink={'/settings/plugins'}
      >
        {plugin.description && (
          <Typography color="text.secondary" sx={{ mb: 2 }}>
            {plugin.description}
          </Typography>
        )}
        {plugin.isLoaded === false && plugin.overriddenBy && (
          <Box mt={2} p={2} sx={{ bgcolor: 'warning.light', borderRadius: 1 }}>
            <Typography variant="body2">
              {t(
                'translation|This plugin is not currently loaded because a "{{type}}" version is being used instead.',
                {
                  type:
                    plugin.overriddenBy === 'development'
                      ? t('translation|development')
                      : plugin.overriddenBy === 'user'
                      ? t('translation|user-installed')
                      : t('translation|shipped'),
                }
              )}
            </Typography>
          </Box>
        )}
        <ScrollableBox style={{ height: '70vh' }} py={0}>
          <ConfirmDialog
            open={openDeleteDialog}
            title={t('translation|Delete Plugin')}
            description={t('translation|Are you sure you want to delete this plugin?')}
            handleClose={() => setOpenDeleteDialog(false)}
            onConfirm={() => handleDeleteConfirm()}
          />
          <ErrorBoundary>{component}</ErrorBoundary>
        </ScrollableBox>
      </SectionBox>
      {plugin.isLoaded !== false &&
        (plugin.displaySettingsComponentWithSaveButton || usesSchemaForm) && (
          <Box py={0}>
            <Stack
              direction="row"
              spacing={2}
              justifyContent="flex-start"
              alignItems="center"
              sx={{ borderTop: '2px solid', borderColor: 'divider', padding: '10px' }}
            >
              <Button variant="contained" disabled={!enableSaveButton} onClick={handleSave}>
                {t('translation|Save')}
              </Button>
              <Button onClick={handleCancel}>{t('translation|Cancel')}</Button>
            </Stack>
          </Box>
        )}
    </>
  );
}
