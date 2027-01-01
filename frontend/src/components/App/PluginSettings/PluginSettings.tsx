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

import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip, { ChipProps } from '@mui/material/Chip';
import FormControlLabel from '@mui/material/FormControlLabel';
import Link from '@mui/material/Link';
import { SxProps, Theme, useTheme } from '@mui/material/styles';
import { SwitchProps } from '@mui/material/Switch';
import Switch from '@mui/material/Switch';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { MRT_Row } from 'material-react-table';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { isElectron } from '../../../helpers/isElectron';
import { useFilterFunc } from '../../../lib/util';
import { PluginInfo, reloadPage, setPluginSettings } from '../../../plugin/pluginsSlice';
import { HeadlampEventType, useEventCallback } from '../../../redux/headlampEventSlice';
import { useTypedSelector } from '../../../redux/hooks';
import { Link as HeadlampLink } from '../../common/';
import ActionButton from '../../common/ActionButton';
import SectionBox from '../../common/SectionBox';
import Table from '../../common/Table';
import { usePluginDelete } from './usePluginDelete';

/**
 * Interface of the component's props structure.
 *
 * plugins: will consist of an array of plugin data objects
 *
 * @see PluginInfo
 *
 * onSave: function that will handle the named plugins data array
 */
export interface PluginSettingsPureProps {
  plugins: PluginInfo[];
  onSave: (plugins: PluginInfo[]) => void;
  onDelete?: (plugin: PluginInfo) => Promise<void> | void;
  saveAlwaysEnable?: boolean;
  showDevelopmentPluginsSetting?: boolean;
  developmentPluginsEnabled?: boolean;
  onDevelopmentPluginsChange?: (enabled: boolean) => void;
}

/** Returns the trimmed URL when it uses an explicit http/https scheme; rejects javascript:, data:, etc. */
function getSafeHttpUrl(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

/** PluginSettingsProp intentially left empty to remain malleable */
export interface PluginSettingsProps {}

const EnableSwitch = (props: SwitchProps) => {
  const theme = useTheme();

  return (
    <Switch
      focusVisibleClassName=".Mui-focusVisible"
      disableRipple
      sx={{
        width: 42,
        height: 26,
        padding: 0,
        '& .MuiSwitch-switchBase': {
          padding: 0,
          margin: '2px',

          transitionDuration: '300ms',
          '&.Mui-checked': {
            transform: 'translateX(16px)',
            color: '#fff',
            '& + .MuiSwitch-track': {
              backgroundColor: theme.palette.mode === 'dark' ? '#2ECA45' : '#0078d4',
              opacity: 1,
              border: 0,
            },
            '&.Mui-disabled + .MuiSwitch-track': {
              opacity: 0.5,
            },
          },
          '&.Mui-focusVisible .MuiSwitch-thumb': {
            color: '#33cf4d',
            border: '6px solid #fff',
          },
          '&.Mui-disabled .MuiSwitch-thumb': {
            color:
              theme.palette.mode === 'light' ? theme.palette.grey[100] : theme.palette.grey[600],
          },
          '&.Mui-disabled + .MuiSwitch-track': {
            opacity: theme.palette.mode === 'light' ? 0.7 : 0.3,
          },
        },
        '& .MuiSwitch-thumb': {
          boxSizing: 'border-box',
          width: 22,
          height: 22,
        },
        '& .MuiSwitch-track': {
          borderRadius: 26 / 2,
          backgroundColor: theme.palette.mode === 'light' ? '#E9E9EA' : '#39393D',
          opacity: 1,
          transition: theme.transitions.create(['background-color'], {
            duration: 500,
          }),
        },
      }}
      {...props}
    />
  );
};

type NormalizedPluginInfo = PluginInfo & {
  displayName: string;
  origin: string;
  isEnabled?: boolean;
};

type PendingPluginEdits = {
  basePlugins: PluginInfo[];
  enabledByKey: Record<string, boolean>;
  deletedKeys: string[];
};

function pluginKey(plugin: { name: string; type?: string }): string {
  return `${plugin.name}\0${plugin.type ?? ''}`;
}

/** Normalizes plugin display fields and disabled state for unloaded plugins. */
function normalizePlugins(plugins: PluginInfo[], unknownOrigin: string): NormalizedPluginInfo[] {
  return plugins.map((plugin: PluginInfo) => {
    const [author, name] = plugin.name.includes('@')
      ? plugin.name.split(/\/(.+)/)
      : [null, plugin.name];

    return {
      ...plugin,
      displayName: name ?? plugin.name,
      origin: plugin.origin ?? author?.substring(1) ?? unknownOrigin,
      // If the plugin is not loaded, ensure it's disabled
      isEnabled:
        plugin.isLoaded === false && !plugin.isDevelopmentModeBlocked ? false : plugin.isEnabled,
    };
  });
}

function arePluginListsEqual(a: PluginInfo[], b: PluginInfo[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  return a.every((item, index) => {
    const other = b[index];
    return (
      item.name === other.name &&
      item.type === other.type &&
      item.source === other.source &&
      item.folderName === other.folderName &&
      item.displayName === other.displayName &&
      item.description === other.description &&
      item.version === other.version &&
      item.origin === other.origin &&
      item.homepage === other.homepage &&
      item.repository?.url === other.repository?.url &&
      item.isEnabled === other.isEnabled &&
      item.isLoaded === other.isLoaded &&
      item.isCompatible === other.isCompatible &&
      item.isDevelopmentModeBlocked === other.isDevelopmentModeBlocked &&
      item.overriddenBy === other.overriddenBy
    );
  });
}

/** PluginSettingsPure is the main component to where we render the plugin data. */
export function PluginSettingsPure(props: PluginSettingsPureProps) {
  const { t } = useTranslation(['translation']);
  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  const advancedId = useId();
  const advancedSummaryRef = useRef<HTMLDivElement>(null);

  function revealDevelopmentSettings() {
    setAdvancedExpanded(true);
    requestAnimationFrame(() => {
      advancedSummaryRef.current?.focus();
    });
  }

  /** Plugin arr to be rendered to the page from prop data */
  const pluginArr = useMemo(() => props.plugins ?? [], [props.plugins]);
  const unknownOrigin = t('translation|Unknown');

  /**
   * Tracks local toggle/delete edits against the plugin list snapshot they were made on.
   * When props.plugins changes, stale overrides automatically reset without an effect.
   */
  const [pendingEdits, setPendingEdits] = useState<PendingPluginEdits>(() => ({
    basePlugins: pluginArr,
    enabledByKey: {},
    deletedKeys: [],
  }));

  const hasCurrentBase = arePluginListsEqual(pendingEdits.basePlugins, pluginArr);
  if (!hasCurrentBase) {
    setPendingEdits({
      basePlugins: pluginArr,
      enabledByKey: {},
      deletedKeys: [],
    });
  }
  const activeEnabledByKey = useMemo(
    () => (hasCurrentBase ? pendingEdits.enabledByKey : {}),
    [hasCurrentBase, pendingEdits.enabledByKey]
  );
  const activeDeletedKeys = useMemo(
    () => (hasCurrentBase ? pendingEdits.deletedKeys : []),
    [hasCurrentBase, pendingEdits.deletedKeys]
  );

  const normalizedBasePlugins = useMemo(
    () => normalizePlugins(pluginArr, unknownOrigin),
    [pluginArr, unknownOrigin]
  );

  /**
   * pluginChanges merges props.plugins with pending user toggles and optimistic deletions.
   * The name and origin fields are split for consistency.
   * Plugins that are not loaded (isLoaded === false) are initialized with isEnabled = false.
   */
  const pluginChanges = useMemo(() => {
    const deletedSet = new Set(activeDeletedKeys);
    return normalizedBasePlugins
      .filter(plugin => !deletedSet.has(pluginKey(plugin)))
      .map(plugin => {
        const key = pluginKey(plugin);
        return key in activeEnabledByKey
          ? { ...plugin, isEnabled: activeEnabledByKey[key] }
          : plugin;
      });
  }, [normalizedBasePlugins, activeDeletedKeys, activeEnabledByKey]);

  /**
   * enableSave checks remaining pluginChanges entries against their original props.plugins entries
   * so deleting a plugin does not treat the shortened list as an unsaved toggle change.
   */
  const enableSave = useMemo(() => {
    /** For storybook usage, determines if the save button should be enabled by default */
    if (props.saveAlwaysEnable) {
      return true;
    }

    return !pluginChanges.every(changed => {
      const original = pluginArr.find(p => p.name === changed.name && p.type === changed.type);
      return (
        original !== undefined &&
        original.name === changed.name &&
        original.type === changed.type &&
        original.isEnabled === changed.isEnabled
      );
    });
  }, [pluginChanges, pluginArr, props.saveAlwaysEnable]);

  /**
   * onSaveButton function to be called once the user clicks the Save button.
   * This function then takes the current state of the pluginChanges array and inputs it to the onSave prop function.
   */
  function onSaveButtonHandler() {
    props.onSave(pluginChanges);
  }

  /**
   * Confirm with the user, optimistically remove the plugin row, and call onDelete.
   * Restores the row if onDelete rejects so the list stays in sync with the backend.
   */
  async function handleDeleteClick(plugin: PluginInfo) {
    if (!window.confirm(t('translation|Are you sure you want to delete this plugin?'))) return;

    // Optimistic update: remove the row immediately so the user gets feedback.
    // Match by both name and type so we don't remove other versions of the same plugin.
    const key = pluginKey(plugin);
    setPendingEdits(current => {
      const baseIsCurrent = arePluginListsEqual(current.basePlugins, pluginArr);
      const baseDeleted = baseIsCurrent ? current.deletedKeys : [];
      const baseEnabled = baseIsCurrent ? current.enabledByKey : {};
      return {
        basePlugins: pluginArr,
        enabledByKey: baseEnabled,
        deletedKeys: baseDeleted.includes(key) ? baseDeleted : [...baseDeleted, key],
      };
    });

    if (!props.onDelete) return;

    try {
      await props.onDelete(plugin);
    } catch {
      // Restore the row if deletion fails.
      setPendingEdits(current => {
        if (!arePluginListsEqual(current.basePlugins, pluginArr)) {
          return current;
        }
        return {
          ...current,
          deletedKeys: current.deletedKeys.filter(deletedKey => deletedKey !== key),
        };
      });
    }
  }

  /**
   * On change function handler to control the enableSave state and update the pluginChanges state.
   * This function is called on every plugin toggle action and recreates the state for pluginChanges.
   * Once the user clicks a toggle, the Save button is also rendered via enableSave.
   * Now handles plugins by both name and type to support multiple versions of the same plugin.
   * When enabling a plugin, it automatically disables other versions of the same plugin.
   */
  function switchChangeHandler(plug: { name: any; type?: string; isEnabled?: boolean }) {
    const plugName = plug.name;
    const plugType = plug.type;
    const targetKey = pluginKey({ name: plugName, type: plugType });
    const newEnabledState = !plug.isEnabled;

    setPendingEdits(current => {
      const baseIsCurrent = arePluginListsEqual(current.basePlugins, pluginArr);
      const nextEnabled = baseIsCurrent ? { ...current.enabledByKey } : {};
      const nextDeleted = baseIsCurrent ? current.deletedKeys : [];

      nextEnabled[targetKey] = newEnabledState;
      // If we're enabling this plugin, disable other versions with the same name
      if (newEnabledState) {
        for (const p of normalizedBasePlugins) {
          if (p.name === plugName && p.type !== plugType) {
            nextEnabled[pluginKey(p)] = false;
          }
        }
      }

      return {
        basePlugins: pluginArr,
        enabledByKey: nextEnabled,
        deletedKeys: nextDeleted,
      };
    });
  }

  return (
    <>
      <SectionBox
        title={t('translation|Plugin Settings')}
        headerProps={{ headerStyle: 'main' }}
        backLink
      >
        {pluginChanges.length === 0 && (
          <Box sx={{ display: 'flex', alignItems: 'center', height: '3.5rem', mb: 2 }}>
            <Typography component="h2" variant="h4" sx={theme => theme.palette.headerStyle.label}>
              {t('translation|Installed Plugins')}
            </Typography>
          </Box>
        )}
        <Table
          hideEmptyBottomToolbar
          muiTopToolbarProps={{
            sx: { height: '3.5rem', mb: 2, backgroundColor: 'transparent' },
          }}
          renderTopToolbarCustomActions={() => (
            <Typography
              component="h2"
              variant="h4"
              sx={theme => ({ ...theme.palette.headerStyle.label, ml: -1 })}
            >
              {t('translation|Installed Plugins')}
            </Typography>
          )}
          columns={[
            {
              header: t('translation|Name'),
              id: 'name',
              accessorFn: (plugin: PluginInfo) => plugin.displayName || plugin.name,
              muiTableBodyCellProps: {
                sx: {
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  width: 'unset',
                },
              },
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) => {
                // Check if there are clashing plugins (same name, different type)
                const hasClashingPlugins = pluginChanges.some(
                  (p: PluginInfo) => p.name === plugin.name && p.type !== plugin.type
                );

                return (
                  <>
                    <Typography variant="subtitle1" component="div">
                      <HeadlampLink
                        routeName={'pluginDetails'}
                        params={{ name: plugin.name, type: plugin.type || 'shipped' }}
                        align="right"
                      >
                        {plugin.displayName}
                      </HeadlampLink>
                      {hasClashingPlugins && (
                        <Chip
                          label={t('translation|Multiple versions')}
                          size="small"
                          color="warning"
                          variant="outlined"
                          sx={{ ml: 1, fontSize: '0.7rem', height: '18px' }}
                        />
                      )}
                    </Typography>
                    <Typography variant="caption">{plugin.version}</Typography>
                  </>
                );
              },
            },
            {
              header: t('translation|Description'),
              accessorKey: 'description',
            },
            {
              header: t('translation|Type'),
              accessorFn: (plugin: PluginInfo) => plugin.type || 'unknown',
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) => {
                const typeLabels: Record<
                  string,
                  { label: string; color: ChipProps['color']; sx?: SxProps<Theme> }
                > = {
                  development: {
                    label: t('translation|Development'),
                    color: 'primary',
                  },
                  user: {
                    label: t('translation|User-installed'),
                    color: 'info',
                    // info.main is a light blue whose default white text only
                    // reaches 3.85:1. Use dark text so the chip meets the WCAG
                    // AA 4.5:1 minimum (5.44:1 on light, 9.1:1 on dark themes).
                    sx: (theme: Theme) => ({
                      backgroundColor: theme.palette.info.main,
                      color: theme.palette.common.black,
                    }),
                  },
                  shipped: {
                    label: t('translation|Shipped'),
                    color: 'default',
                  },
                };
                const typeInfo = typeLabels[plugin.type || 'shipped'] ?? {
                  label: plugin.type || t('translation|Unknown'),
                  color: 'default' as const,
                };
                return (
                  <Chip
                    label={typeInfo.label}
                    size="small"
                    color={typeInfo.color}
                    sx={typeInfo.sx}
                  />
                );
              },
            },
            {
              header: t('translation|Origin'),
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) => {
                const url =
                  getSafeHttpUrl(plugin?.homepage) || getSafeHttpUrl(plugin?.repository?.url);
                return plugin?.origin ? (
                  url ? (
                    <Link href={url}>{plugin.origin}</Link>
                  ) : (
                    plugin?.origin
                  )
                ) : (
                  t('translation|Unknown')
                );
              },
            },
            {
              header: t('translation|Status'),
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) => {
                if (plugin.isDevelopmentModeBlocked) {
                  return (
                    <Tooltip
                      title={t(
                        'translation|Enable "Load development plugins" in Advanced to load this plugin'
                      )}
                    >
                      <Chip
                        label={t('translation|Not Loaded')}
                        component={props.showDevelopmentPluginsSetting ? 'button' : 'span'}
                        role={props.showDevelopmentPluginsSetting ? undefined : 'note'}
                        onClick={
                          props.showDevelopmentPluginsSetting
                            ? revealDevelopmentSettings
                            : undefined
                        }
                        aria-controls={
                          props.showDevelopmentPluginsSetting ? `${advancedId}-content` : undefined
                        }
                        tabIndex={0}
                        aria-label={`${t('translation|Not Loaded')}. ${t(
                          'translation|Enable "Load development plugins" in Advanced to load this plugin'
                        )}`}
                        size="small"
                        color="warning"
                        variant="outlined"
                      />
                    </Tooltip>
                  );
                }

                if (plugin.isCompatible === false) {
                  return (
                    <Tooltip
                      title={t(
                        'translation|This plugin is not compatible with this version of Headlamp'
                      )}
                    >
                      <Chip label={t('translation|Incompatible')} size="small" color="error" />
                    </Tooltip>
                  );
                }

                // Show if this plugin is overridden by a higher priority version
                if (plugin.isLoaded === false && plugin.overriddenBy) {
                  const overrideLabels: Record<string, string> = {
                    development: t('translation|Development'),
                    user: t('translation|User-installed'),
                    shipped: t('translation|Shipped'),
                  };
                  return (
                    <Tooltip
                      title={t('translation|Overridden by {{type}} version', {
                        type: overrideLabels[plugin.overriddenBy] ?? plugin.overriddenBy,
                      })}
                    >
                      <Chip
                        label={t('translation|Not Loaded')}
                        size="small"
                        color="warning"
                        variant="outlined"
                      />
                    </Tooltip>
                  );
                }

                // Show if disabled
                if (plugin.isEnabled === false) {
                  return (
                    <Chip
                      label={t('translation|Disabled')}
                      size="small"
                      color="default"
                      variant="outlined"
                    />
                  );
                }

                // Show if loaded and enabled
                return <Chip label={t('translation|Loaded')} size="small" color="success" />;
              },
            },
            {
              header: t('translation|Enable'),
              accessorFn: (plugin: PluginInfo) => plugin.isEnabled,
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) => {
                if (
                  plugin.isDevelopmentModeBlocked ||
                  plugin.isCompatible === false ||
                  !isElectron()
                ) {
                  return null;
                }

                // Find the current state of this plugin in pluginChanges
                const currentPlugin = pluginChanges.find(
                  (p: PluginInfo) => p.name === plugin.name && p.type === plugin.type
                );

                // Plugin should be checked if it's enabled in the current state
                const isChecked = currentPlugin?.isEnabled !== false;

                return (
                  <EnableSwitch
                    inputProps={{
                      'aria-label': t('translation|Toggle {{ name }}', { name: plugin.name }),
                    }}
                    checked={isChecked}
                    onChange={() => switchChangeHandler(plugin)}
                    color="primary"
                    name={plugin.name}
                  />
                );
              },
            },
            {
              header: t('translation|Delete'),
              accessorKey: 'delete',
              enableSorting: false,
              Cell: ({ row: { original: plugin } }: { row: MRT_Row<PluginInfo> }) =>
                plugin.type === 'shipped' ? null : (
                  <ActionButton
                    description={t('translation|Delete Plugin')}
                    icon="mdi:delete"
                    onClick={() => handleDeleteClick(plugin)}
                  />
                ),
            },
          ]
            // remove the enable and delete columns if we're not in app mode
            .filter(el => !(el.header === t('translation|Enable') && !isElectron()))
            .filter(el => !(el.header === t('translation|Delete') && !isElectron()))}
          data={[...pluginChanges].sort((a, b) =>
            (a.displayName || a.name).localeCompare(b.displayName || b.name, undefined, {
              numeric: true,
              sensitivity: 'base',
            })
          )}
          getRowId={(row: PluginInfo) => `${row.name}-${row.type}`}
          filterFunction={useFilterFunc<PluginInfo>(['.name'])}
          muiTableBodyRowProps={({ row }) => {
            const plugin = row.original as PluginInfo;
            // Check if there are clashing plugins (same name, different type)
            const hasClashingPlugins = pluginChanges.some(
              (p: PluginInfo) => p.name === plugin.name && p.type !== plugin.type
            );

            // Generate a consistent color based on plugin name
            if (hasClashingPlugins) {
              const hash = plugin.name.split('').reduce((acc, char) => {
                return char.charCodeAt(0) + ((acc << 5) - acc);
              }, 0);
              const hue = Math.abs(hash) % 360;

              return {
                sx: {
                  backgroundColor: theme =>
                    theme.palette.mode === 'dark'
                      ? `hsla(${hue}, 30%, 20%, 0.3)`
                      : `hsla(${hue}, 50%, 85%, 0.4)`,
                  '&:hover': {
                    backgroundColor: theme =>
                      theme.palette.mode === 'dark'
                        ? `hsla(${hue}, 30%, 25%, 0.4) !important`
                        : `hsla(${hue}, 50%, 80%, 0.5) !important`,
                  },
                },
              };
            }
            return {};
          }}
        />
        {props.showDevelopmentPluginsSetting && (
          <Accordion
            expanded={advancedExpanded}
            onChange={(_event, expanded) => setAdvancedExpanded(expanded)}
            disableGutters
            elevation={0}
            sx={{
              mt: 4,
              mb: 3,
              border: '1px solid',
              borderColor: 'divider',
              '&:before': { display: 'none' },
            }}
          >
            <AccordionSummary
              ref={advancedSummaryRef}
              id={`${advancedId}-header`}
              aria-controls={`${advancedId}-content`}
              expandIcon={<ExpandMoreIcon />}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'baseline',
                  flexWrap: 'wrap',
                  columnGap: 2,
                }}
              >
                <Typography component="h2" variant="subtitle1">
                  {t('translation|Advanced')}
                </Typography>
                {props.developmentPluginsEnabled && (
                  <Typography component="span" variant="body2" color="text.secondary">
                    {t('translation|Development plugins enabled')}
                  </Typography>
                )}
              </Box>
            </AccordionSummary>
            <AccordionDetails>
              <FormControlLabel
                sx={{ alignItems: 'flex-start', ml: 0, mr: 0 }}
                control={
                  <Switch
                    color="primary"
                    checked={props.developmentPluginsEnabled === true}
                    onChange={event => props.onDevelopmentPluginsChange?.(event.target.checked)}
                    inputProps={{
                      'aria-labelledby': 'development-plugins-label',
                      'aria-describedby': 'development-plugins-description',
                    }}
                    sx={{ flexShrink: 0 }}
                  />
                }
                label={
                  <Box sx={{ pt: 0.75 }}>
                    <Typography id="development-plugins-label">
                      {t('translation|Load development plugins')}
                    </Typography>
                    <Typography
                      id="development-plugins-description"
                      variant="body2"
                      color="text.secondary"
                    >
                      {t(
                        'translation|Load plugins from your local development directory. Only enable this when you trust every plugin in that directory.'
                      )}
                    </Typography>
                  </Box>
                }
              />
            </AccordionDetails>
          </Accordion>
        )}
      </SectionBox>
      {enableSave && isElectron() && (
        <Box
          sx={{
            position: 'sticky',
            bottom: 0,
            display: 'flex',
            justifyContent: 'flex-end',
            padding: '12px 16px',
            backgroundColor: theme => theme.palette.background.paper,
            borderTop: theme => `1px solid ${theme.palette.divider}`,
            zIndex: 10,
            margin: '-16px -16px 0 -16px',
          }}
        >
          <Button variant="contained" color="primary" onClick={() => onSaveButtonHandler()}>
            {t('translation|Save & Apply')}
          </Button>
        </Box>
      )}
    </>
  );
}

/** Container function for the PluginSettingsPure, onSave prop returns plugins */
export default function PluginSettings() {
  const dispatch = useDispatch();
  const pluginSettings = useTypedSelector(state => state.plugins.pluginSettings);
  const handleDelete = usePluginDelete();
  const dispatchHeadlampEvent = useEventCallback(HeadlampEventType.PLUGIN_LIST_VIEW);
  const showDevelopmentPluginsSetting = isElectron() && window.desktopApi?.isDevelopment !== true;
  const [developmentPluginsEnabled, setDevelopmentPluginsEnabled] = useState(false);

  useEffect(() => {
    dispatchHeadlampEvent({ plugins: pluginSettings });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginSettings]);

  useEffect(() => {
    if (!showDevelopmentPluginsSetting) {
      return;
    }

    const unsubscribe = window.desktopApi?.receive(
      'development-plugins',
      setDevelopmentPluginsEnabled
    );
    window.desktopApi?.send('request-development-plugins');
    return unsubscribe;
  }, [showDevelopmentPluginsSetting]);

  return (
    <PluginSettingsPure
      plugins={pluginSettings}
      showDevelopmentPluginsSetting={showDevelopmentPluginsSetting}
      developmentPluginsEnabled={developmentPluginsEnabled}
      onDevelopmentPluginsChange={enabled => {
        setDevelopmentPluginsEnabled(enabled);
        window.desktopApi?.send('set-development-plugins', enabled);
      }}
      onSave={plugins => {
        dispatch(setPluginSettings(plugins));
        dispatch(reloadPage());
      }}
      onDelete={handleDelete}
    />
  );
}
