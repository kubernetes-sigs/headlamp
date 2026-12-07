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

import store from '../redux/stores/store';
import type { SettingSource } from './adminSettingsSlice';
import { joinSettingsPath } from './settingsPath';
import { getNestedValue, resolveSettingValue } from './settingsResolution';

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
