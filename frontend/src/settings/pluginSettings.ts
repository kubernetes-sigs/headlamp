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
import type { SettingSource } from './adminSettingsSlice';
import {
  createPluginSettingsValidator,
  type PluginSettingsSchema,
  type PluginSettingsValidationResult,
  type PluginSettingsValidator,
  type PluginSettingsValueResult,
  validatePluginSettings,
} from './pluginSettingsValidation';
import { joinSettingsPath } from './settingsPath';
import { getNestedValue, resolveSettingValue } from './settingsResolution';

export interface PluginSettingsValidatedOptions {
  clusterName?: string;
  candidate?: unknown;
}

type PluginSettingsValidationState = Pick<RootState, 'plugins' | 'pluginConfigs' | 'adminSettings'>;

function getPluginSchema(
  state: PluginSettingsValidationState,
  pluginName: string
): PluginSettingsSchema | undefined {
  const matches = state.plugins.pluginSettings.filter(plugin => plugin.name === pluginName);
  const loaded = matches.find(plugin => plugin.isLoaded === true);
  if (loaded) {
    return loaded.headlamp?.settingsSchema;
  }
  return matches.length === 1 ? matches[0].headlamp?.settingsSchema : undefined;
}

function ownKeys(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
}

function effectiveCandidate(
  state: PluginSettingsValidationState,
  pluginName: string,
  schema: PluginSettingsSchema,
  clusterName?: string
): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>;
  const pluginPath = joinSettingsPath(pluginName);
  const adminPluginPath = joinSettingsPath('plugins', pluginName);
  const keys = new Set([
    ...ownKeys(getNestedValue(state.pluginConfigs, pluginPath)),
    ...ownKeys(getNestedValue(state.adminSettings.defaults, adminPluginPath)),
    ...ownKeys(
      clusterName
        ? getNestedValue(
            getNestedValue(state.adminSettings.clusterSettings, joinSettingsPath(clusterName)),
            adminPluginPath
          )
        : undefined
    ),
  ]);
  if (typeof schema === 'object' && schema !== null) {
    for (const key of ownKeys(schema.properties)) {
      keys.add(key);
    }
  }

  for (const key of keys) {
    const path = joinSettingsPath('plugins', pluginName, key);
    const userValue = getNestedValue(state.pluginConfigs, joinSettingsPath(pluginName, key));
    const { value } = resolveSettingValue(
      path,
      userValue,
      undefined,
      state.adminSettings,
      clusterName
    );
    if (value !== undefined) {
      Object.defineProperty(result, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
    }
  }
  return result;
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
    return validatedSettings<T>(state, pluginName, options, validator);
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
    const adminSettings = state.adminSettings;
    const path = joinSettingsPath('plugins', pluginName, key);
    const userValue = getNestedValue(state.pluginConfigs, joinSettingsPath(pluginName, key));

    const { value } = resolveSettingValue(path, userValue, undefined, adminSettings, clusterName);
    return value;
  },

  /**
   * Check if a plugin setting is hidden by the admin.
   */
  isHidden(pluginName: string, key: string): boolean {
    const state = store.getState();
    const path = joinSettingsPath('plugins', pluginName, key);
    return (
      Object.hasOwn(state.adminSettings.display, path) &&
      state.adminSettings.display[path] === 'hidden'
    );
  },

  /**
   * Check if a plugin setting is disabled by the admin.
   */
  isDisabled(pluginName: string, key: string): boolean {
    const state = store.getState();
    const path = joinSettingsPath('plugins', pluginName, key);
    return (
      Object.hasOwn(state.adminSettings.display, path) &&
      state.adminSettings.display[path] === 'disabled'
    );
  },

  /**
   * Get the source of the effective value for a plugin setting.
   */
  getSource(pluginName: string, key: string, clusterName?: string): SettingSource {
    const state = store.getState();
    const adminSettings = state.adminSettings;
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
    if (!state.adminSettings.defaults) {
      return undefined;
    }
    return getNestedValue(
      state.adminSettings.defaults,
      joinSettingsPath('plugins', pluginName, key)
    );
  },

  /**
   * Get the cluster-provided value for a plugin setting (if any).
   */
  getClusterSetting(pluginName: string, key: string, clusterName: string): any {
    const state = store.getState();
    const clusterData = Object.hasOwn(state.adminSettings.clusterSettings, clusterName)
      ? state.adminSettings.clusterSettings[clusterName]
      : undefined;
    if (!clusterData) {
      return undefined;
    }
    return getNestedValue(clusterData, joinSettingsPath('plugins', pluginName, key));
  },
};
