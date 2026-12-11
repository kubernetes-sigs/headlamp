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

import { useMemo } from 'react';
import { shallowEqual, useSelector } from 'react-redux';
import store, { type RootState } from '../redux/stores/store';
import {
  type AdminSettingsState,
  initialAdminSettingsState,
  type SettingSource,
} from './adminSettingsSlice';
import {
  createPluginSettingsValidator,
  type PluginSettingsSchema,
  type PluginSettingsValidationResult,
  type PluginSettingsValidator,
  type PluginSettingsValueResult,
  validatePluginSettings,
} from './pluginSettingsValidation';
import { joinSettingsPath } from './settingsPath';
import {
  getDisplayMode,
  getNestedValue,
  isSettingClusterDefined,
  resolveSettingValue,
} from './settingsResolution';

export interface PluginSettingsValidatedOptions {
  clusterName?: string;
  candidate?: unknown;
}

type PluginSettingsValidationState = Partial<
  Pick<RootState, 'plugins' | 'pluginConfigs' | 'adminSettings'>
>;

function getPluginSchema(
  state: PluginSettingsValidationState,
  pluginName: string
): PluginSettingsSchema | undefined {
  const pluginSettings = state.plugins?.pluginSettings ?? [];
  const matches = pluginSettings.filter(plugin => plugin.name === pluginName);
  const loaded = matches.find(plugin => plugin.isLoaded === true);
  if (loaded) {
    return loaded.headlamp?.settingsSchema;
  }
  return matches.length === 1 ? matches[0].headlamp?.settingsSchema : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownKeys(value: unknown): string[] {
  return isPlainObject(value) ? Object.keys(value) : [];
}

function hasNestedDisplayLock(display: AdminSettingsState['display'], pathPrefix: string): boolean {
  const prefix = `${pathPrefix}.`;
  return Object.entries(display).some(
    ([key, mode]) => key.startsWith(prefix) && (mode === 'hidden' || mode === 'disabled')
  );
}

function hasNestedClusterAllowance(
  clusterDefined: AdminSettingsState['clusterDefined'],
  pathPrefix: string,
  clusterName: string
): boolean {
  const prefix = `${pathPrefix}.`;
  return Object.entries(clusterDefined).some(
    ([key, clusters]) =>
      key.startsWith(prefix) &&
      Array.isArray(clusters) &&
      clusters.some(c => c === '*' || c === clusterName)
  );
}

function hasNestedClusterRestriction(
  clusterDefined: AdminSettingsState['clusterDefined'],
  pathPrefix: string,
  clusterName: string
): boolean {
  const prefix = `${pathPrefix}.`;
  return Object.entries(clusterDefined).some(
    ([key, clusters]) =>
      key.startsWith(prefix) &&
      Array.isArray(clusters) &&
      !clusters.some(c => c === '*' || c === clusterName)
  );
}

function resolveSchemaChild(schemaNode: unknown, key: string): unknown {
  if (!isPlainObject(schemaNode)) {
    return undefined;
  }
  if (isPlainObject(schemaNode.properties) && Object.hasOwn(schemaNode.properties, key)) {
    return schemaNode.properties[key];
  }
  if (isPlainObject(schemaNode.additionalProperties)) {
    return schemaNode.additionalProperties;
  }
  return undefined;
}

function resolveEffectiveObject(
  state: PluginSettingsValidationState,
  segments: string[],
  userObj: unknown,
  adminObj: unknown,
  clusterObj: unknown,
  schemaNode: unknown,
  clusterName: string | undefined,
  inheritedLock: 'hidden' | 'disabled' | undefined
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const adminSettings = state.adminSettings ?? initialAdminSettingsState;
  const hasAdminDefaults = adminSettings.defaults !== null;
  const currentPath = joinSettingsPath(...segments);
  const currentDisplay = hasAdminDefaults ? getDisplayMode(adminSettings, currentPath) : undefined;
  const activeLock =
    inheritedLock ??
    (currentDisplay === 'hidden' || currentDisplay === 'disabled' ? currentDisplay : undefined);

  const keys = new Set<string>([
    ...(!activeLock ? ownKeys(userObj) : []),
    ...(hasAdminDefaults ? ownKeys(adminObj) : []),
    ...(hasAdminDefaults && clusterName ? ownKeys(clusterObj) : []),
    ...(isPlainObject(schemaNode) ? ownKeys(schemaNode.properties) : []),
  ]);

  for (const key of keys) {
    const childSegments = [...segments, key];
    const childPath = joinSettingsPath(...childSegments);
    const childDisplay = hasAdminDefaults ? getDisplayMode(adminSettings, childPath) : undefined;
    const childLock =
      activeLock ??
      (childDisplay === 'hidden' || childDisplay === 'disabled' ? childDisplay : undefined);

    const rawUser =
      isPlainObject(userObj) && Object.hasOwn(userObj, key) ? userObj[key] : undefined;
    const rawAdmin =
      hasAdminDefaults && isPlainObject(adminObj) && Object.hasOwn(adminObj, key)
        ? adminObj[key]
        : undefined;
    const rawCluster =
      hasAdminDefaults && clusterName && isPlainObject(clusterObj) && Object.hasOwn(clusterObj, key)
        ? clusterObj[key]
        : undefined;

    const clusterAllowedHere = Boolean(
      hasAdminDefaults &&
        clusterName &&
        isSettingClusterDefined(adminSettings, childPath, clusterName)
    );
    const effectiveUser = childLock ? undefined : rawUser;
    const effectiveCluster = clusterAllowedHere ? rawCluster : undefined;

    const hasNestedLock =
      hasAdminDefaults && hasNestedDisplayLock(adminSettings.display, childPath);
    const hasNestedClusterAllow = Boolean(
      hasAdminDefaults &&
        clusterName &&
        hasNestedClusterAllowance(adminSettings.clusterDefined, childPath, clusterName)
    );
    const hasNestedClusterDeny = Boolean(
      hasAdminDefaults &&
        clusterName &&
        hasNestedClusterRestriction(adminSettings.clusterDefined, childPath, clusterName)
    );
    const userBlockedByNestedLock =
      effectiveUser !== undefined && !isPlainObject(effectiveUser) && hasNestedLock;
    const effectiveUserOrBlocked = userBlockedByNestedLock ? undefined : effectiveUser;
    const highestValue =
      effectiveUserOrBlocked !== undefined
        ? effectiveUserOrBlocked
        : effectiveCluster !== undefined
        ? effectiveCluster
        : rawAdmin;

    const clusterBlockedByNestedDeny =
      effectiveUserOrBlocked === undefined &&
      effectiveCluster !== undefined &&
      !isPlainObject(effectiveCluster) &&
      hasNestedClusterDeny &&
      isPlainObject(rawAdmin);

    const shouldRecurse =
      isPlainObject(highestValue) ||
      clusterBlockedByNestedDeny ||
      (highestValue === undefined && hasNestedClusterAllow && isPlainObject(rawCluster));

    let resolvedValue: unknown;
    if (shouldRecurse) {
      const childClusterObj =
        (clusterAllowedHere || hasNestedClusterAllow) && isPlainObject(rawCluster)
          ? rawCluster
          : undefined;
      const merged = resolveEffectiveObject(
        state,
        childSegments,
        isPlainObject(effectiveUserOrBlocked) ? effectiveUserOrBlocked : undefined,
        isPlainObject(rawAdmin) ? rawAdmin : undefined,
        childClusterObj,
        resolveSchemaChild(schemaNode, key),
        clusterName,
        childLock
      );
      const hasExplicitObject =
        isPlainObject(effectiveUserOrBlocked) ||
        isPlainObject(effectiveCluster) ||
        isPlainObject(rawAdmin);
      if (Object.keys(merged).length > 0 || hasExplicitObject) {
        resolvedValue = merged;
      }
    } else {
      resolvedValue = highestValue;
    }

    if (resolvedValue !== undefined) {
      Object.defineProperty(result, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: resolvedValue,
      });
    }
  }
  return result;
}

function effectiveCandidate(
  state: PluginSettingsValidationState,
  pluginName: string,
  schema: PluginSettingsSchema,
  clusterName?: string
): Record<string, unknown> {
  const pluginPath = joinSettingsPath(pluginName);
  const adminPluginPath = joinSettingsPath('plugins', pluginName);
  const adminSettings = state.adminSettings ?? initialAdminSettingsState;
  const userObj = getNestedValue(state.pluginConfigs, pluginPath);
  const adminObj = getNestedValue(adminSettings.defaults, adminPluginPath);
  const clusterObj = clusterName
    ? getNestedValue(
        getNestedValue(adminSettings.clusterSettings, joinSettingsPath(clusterName)),
        adminPluginPath
      )
    : undefined;

  return resolveEffectiveObject(
    state,
    ['plugins', pluginName],
    userObj,
    adminObj,
    clusterObj,
    schema,
    clusterName,
    undefined
  );
}

function compactResult<T>(result: PluginSettingsValidationResult<T>): PluginSettingsValueResult<T> {
  if (result.valid) {
    return { valid: true, value: result.settings, errors: [] };
  }
  return {
    valid: false,
    error: result.errors[0]?.message ?? 'Invalid plugin settings',
    errors: result.errors,
  };
}

function malformedRootError<T>(message: string): PluginSettingsValueResult<T> {
  return {
    valid: false,
    error: message,
    errors: [
      {
        keyword: 'type',
        instancePath: '',
        schemaPath: '',
        params: { type: 'object' },
        message,
      },
    ],
  };
}

function findMalformedRoot<T>(
  state: PluginSettingsValidationState,
  pluginName: string,
  clusterName?: string
): PluginSettingsValueResult<T> | undefined {
  const pluginPath = joinSettingsPath(pluginName);
  const adminPluginPath = joinSettingsPath('plugins', pluginName);
  const adminSettings = state.adminSettings ?? initialAdminSettingsState;
  const hasAdminDefaults = adminSettings.defaults !== null;
  const rootDisplay = hasAdminDefaults ? getDisplayMode(adminSettings, adminPluginPath) : undefined;
  const rootLocked = rootDisplay === 'hidden' || rootDisplay === 'disabled';

  const userObj = getNestedValue(state.pluginConfigs, pluginPath);
  if (!rootLocked && userObj !== undefined && !isPlainObject(userObj)) {
    return malformedRootError<T>(`Persisted settings for plugin "${pluginName}" must be an object`);
  }

  if (hasAdminDefaults && clusterName) {
    const clusterAllowedAtRoot = isSettingClusterDefined(
      adminSettings,
      adminPluginPath,
      clusterName
    );
    if (clusterAllowedAtRoot) {
      const clusterObj = getNestedValue(
        getNestedValue(adminSettings.clusterSettings, joinSettingsPath(clusterName)),
        adminPluginPath
      );
      if (clusterObj !== undefined && !isPlainObject(clusterObj)) {
        return malformedRootError<T>(
          `Cluster settings for plugin "${pluginName}" must be an object`
        );
      }
    }
  }

  if (hasAdminDefaults) {
    const adminObj = getNestedValue(adminSettings.defaults, adminPluginPath);
    if (adminObj !== undefined && !isPlainObject(adminObj)) {
      return malformedRootError<T>(`Admin settings for plugin "${pluginName}" must be an object`);
    }
  }

  return undefined;
}

function validatedSettings<T>(
  state: PluginSettingsValidationState,
  pluginName: string,
  options: PluginSettingsValidatedOptions = {},
  validator?: PluginSettingsValidator<T>
): PluginSettingsValueResult<T> {
  const schema = getPluginSchema(state, pluginName);
  if (schema === undefined) {
    const message = `Plugin "${pluginName}" does not declare headlamp.settingsSchema`;
    return {
      valid: false,
      error: message,
      errors: [
        {
          keyword: 'schema',
          instancePath: '',
          schemaPath: '',
          params: {},
          message,
        },
      ],
    };
  }
  if (options.candidate === undefined) {
    const malformedRoot = findMalformedRoot<T>(state, pluginName, options.clusterName);
    if (malformedRoot) {
      return malformedRoot;
    }
  }
  const candidate =
    options.candidate === undefined
      ? effectiveCandidate(state, pluginName, schema, options.clusterName)
      : options.candidate;
  return compactResult(
    validator ? validator(candidate) : validatePluginSettings<T>(schema, candidate)
  );
}

/**
 * Read-only access to admin- and cluster-supplied configuration delivered to a
 * plugin, exposed via window.pluginLib.Settings. Distinct from `ConfigStore`,
 * which is the read/write store for plugin-owned per-user state: this API
 * reads the layered hierarchy of admin defaults, cluster settings, and
 * (via ConfigStore writes) user overrides.
 *
 * Experimental / Preview: this API may change. Plugins should retain their own
 * fallback values and validate managed behavior across Headlamp upgrades.
 */
export const PluginSettingsAPI = {
  /**
   * Validate and normalize candidate plugin settings with a Draft 7 schema.
   * Defaults are applied to a clone; structured errors do not expose AJV.
   */
  validate: validatePluginSettings,

  /**
   * Compile a reusable validator around a Draft 7 plugin settings schema.
   */
  createValidator: createPluginSettingsValidator,

  /**
   * Validate a candidate with the schema declared by the named plugin.
   */
  validateForPlugin<T>(pluginName: string, candidate: unknown): PluginSettingsValidationResult<T> {
    const schema = getPluginSchema(store.getState(), pluginName);
    if (schema === undefined) {
      return {
        valid: false,
        settings: candidate,
        errors: [
          {
            keyword: 'schema',
            instancePath: '',
            schemaPath: '',
            params: {},
            message: `Plugin "${pluginName}" does not declare headlamp.settingsSchema`,
          },
        ],
      };
    }
    return validatePluginSettings<T>(schema, candidate);
  },

  /**
   * Resolve and validate all effective values for a plugin in one call.
   */
  getValidated<T>(
    pluginName: string,
    options: PluginSettingsValidatedOptions = {}
  ): PluginSettingsValueResult<T> {
    return validatedSettings<T>(store.getState(), pluginName, options);
  },

  /**
   * React hook for schema-aware effective values or a supplied candidate.
   * The hook subscribes to plugin metadata, user settings, and admin sources.
   */
  useValidated<T>(
    pluginName: string,
    options: PluginSettingsValidatedOptions = {}
  ): PluginSettingsValueResult<T> {
    const state = useSelector(
      (state: RootState) => ({
        plugins: state.plugins,
        pluginConfigs: state.pluginConfigs,
        adminSettings: state.adminSettings,
      }),
      shallowEqual
    );
    const schema = getPluginSchema(state, pluginName);
    const validator = useMemo(
      () => (schema === undefined ? undefined : createPluginSettingsValidator<T>(schema)),
      [schema]
    );
    const { clusterName, candidate } = options;
    return useMemo(
      () => validatedSettings<T>(state, pluginName, { clusterName, candidate }, validator),
      [state, pluginName, clusterName, candidate, validator]
    );
  },

  /**
   * Get the effective setting value for a plugin, respecting the full hierarchy
   * (admin defaults, cluster settings, user overrides, display modes).
   *
   * User overrides are sourced from `state.pluginConfigs[pluginName][key]`,
   * which is the slice that `ConfigStore` writes to — so a plugin that uses
   * `new ConfigStore(pluginName)` to persist user preferences participates
   * automatically in this hierarchy.
   */
  get(pluginName: string, key: string, clusterName?: string): any {
    const state = store.getState();
    const adminSettings = state.adminSettings ?? initialAdminSettingsState;
    const path = joinSettingsPath('plugins', pluginName, key);
    const userValue = getNestedValue(state.pluginConfigs, joinSettingsPath(pluginName, key));

    const { value } = resolveSettingValue(path, userValue, undefined, adminSettings, clusterName);
    if (adminSettings.defaults !== null) {
      const adminDefault = getNestedValue(adminSettings.defaults, path);
      const clusterValue = clusterName
        ? getNestedValue(
            getNestedValue(adminSettings.clusterSettings, joinSettingsPath(clusterName)),
            path
          )
        : undefined;
      if (
        isPlainObject(value) ||
        (userValue !== undefined &&
          !isPlainObject(userValue) &&
          hasNestedDisplayLock(adminSettings.display, path) &&
          (isPlainObject(adminDefault) || isPlainObject(clusterValue))) ||
        (Boolean(clusterName) &&
          hasNestedClusterRestriction(adminSettings.clusterDefined, path, clusterName!) &&
          isPlainObject(adminDefault))
      ) {
        const resolved = effectiveCandidate(state, pluginName, true, clusterName);
        return Object.hasOwn(resolved, key) ? resolved[key] : value;
      }
    }
    return value;
  },

  /**
   * Check if a plugin setting is hidden by the admin.
   */
  isHidden(pluginName: string, key: string): boolean {
    const state = store.getState();
    const path = joinSettingsPath('plugins', pluginName, key);
    return getDisplayMode(state.adminSettings ?? null, path) === 'hidden';
  },

  /**
   * Check if a plugin setting is disabled by the admin.
   */
  isDisabled(pluginName: string, key: string): boolean {
    const state = store.getState();
    const path = joinSettingsPath('plugins', pluginName, key);
    return getDisplayMode(state.adminSettings ?? null, path) === 'disabled';
  },

  /**
   * Get the source of the effective value for a plugin setting.
   */
  getSource(pluginName: string, key: string, clusterName?: string): SettingSource {
    const state = store.getState();
    const adminSettings = state.adminSettings ?? initialAdminSettingsState;
    const path = joinSettingsPath('plugins', pluginName, key);
    const userValue = getNestedValue(state.pluginConfigs, joinSettingsPath(pluginName, key));

    const { source } = resolveSettingValue(path, userValue, undefined, adminSettings, clusterName);
    return source;
  },

  /**
   * Get the admin default value for a plugin setting (if any).
   */
  getAdminDefault(pluginName: string, key: string): any {
    const state = store.getState();
    const adminSettings = state.adminSettings ?? initialAdminSettingsState;
    if (!adminSettings.defaults) {
      return undefined;
    }
    return getNestedValue(adminSettings.defaults, joinSettingsPath('plugins', pluginName, key));
  },

  /**
   * Get the cluster-provided value for a plugin setting (if any).
   */
  getClusterSetting(pluginName: string, key: string, clusterName: string): any {
    const state = store.getState();
    const adminSettings = state.adminSettings ?? initialAdminSettingsState;
    const clusterData = Object.hasOwn(adminSettings.clusterSettings, clusterName)
      ? adminSettings.clusterSettings[clusterName]
      : undefined;
    if (!clusterData) {
      return undefined;
    }
    return getNestedValue(clusterData, joinSettingsPath('plugins', pluginName, key));
  },
};
