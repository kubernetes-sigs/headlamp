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

import type { AdminSettingsState, DisplayMode, SettingSource } from './adminSettingsSlice';
import { joinSettingsPath, splitSettingsPath } from './settingsPath';

/**
 * Retrieves a value from a nested object using a dotted path.
 */
export function getNestedValue(obj: Record<string, any> | null | undefined, path: string): any {
  if (!obj) {
    return undefined;
  }

  const parts = splitSettingsPath(path);
  let current: any = obj;

  for (const part of parts) {
    if (
      current === null ||
      current === undefined ||
      (typeof current !== 'object' && typeof current !== 'function') ||
      !Object.prototype.hasOwnProperty.call(current, part)
    ) {
      return undefined;
    }
    current = current[part];
  }

  return current;
}

/**
 * Checks if a cluster is allowed to define a given setting path.
 * Walks ancestor prefixes from most specific to least specific before falling
 * back to global clusterDefinedSettings so parent $clusterDefined rules apply
 * to nested settings unless a deeper path overrides them.
 */
export function isSettingClusterDefined(
  adminSettings: AdminSettingsState,
  path: string,
  clusterName: string
): boolean {
  const parts = splitSettingsPath(path);
  for (let i = parts.length; i >= 1; i--) {
    const prefix = joinSettingsPath(...parts.slice(0, i));
    if (Object.hasOwn(adminSettings.clusterDefined, prefix)) {
      const perSetting = adminSettings.clusterDefined[prefix];
      if (Array.isArray(perSetting)) {
        return matchesClusterList(perSetting, clusterName);
      }
    }
  }

  // Fall back to global clusterDefinedSettings
  return isClusterInGlobalAllowList(adminSettings.clusterDefinedSettings, clusterName);
}

function matchesClusterList(clusters: string[], clusterName: string): boolean {
  return clusters.some(c => c === '*' || c === clusterName);
}

function isClusterInGlobalAllowList(clusterDefinedSettings: any, clusterName: string): boolean {
  if (!clusterDefinedSettings) {
    return false;
  }

  // Short form: array of cluster names
  if (Array.isArray(clusterDefinedSettings)) {
    return matchesClusterList(clusterDefinedSettings, clusterName);
  }

  // Long form: object with cluster names as keys
  if (typeof clusterDefinedSettings === 'object') {
    if (Object.hasOwn(clusterDefinedSettings, '*')) {
      return true;
    }
    return Object.hasOwn(clusterDefinedSettings, clusterName);
  }

  return false;
}

/**
 * Strips "clusters.*." or "clusters.<clusterName>." prefix from a path.
 * ConfigMap data is already per-cluster, so it doesn't have this prefix.
 */
function stripClusterPrefix(path: string, clusterName: string): string {
  const wildcardPrefix = 'clusters.*.';
  if (path.startsWith(wildcardPrefix)) {
    return path.slice(wildcardPrefix.length);
  }

  const namedPrefix = `${joinSettingsPath('clusters', clusterName)}.`;
  if (path.startsWith(namedPrefix)) {
    return path.slice(namedPrefix.length);
  }

  return path;
}

/**
 * Gets the effective display mode for a setting path, inheriting restrictive
 * ancestor locks (hidden > disabled > normal) so locking a parent object or
 * plugin root applies across all nested settings.
 */
export function getDisplayMode(
  adminSettings: AdminSettingsState | null,
  path: string
): DisplayMode | undefined {
  if (!adminSettings) {
    return undefined;
  }
  const parts = splitSettingsPath(path);
  let effective: DisplayMode | undefined;
  for (let i = 1; i <= parts.length; i++) {
    const prefix = joinSettingsPath(...parts.slice(0, i));
    if (!Object.hasOwn(adminSettings.display, prefix)) {
      continue;
    }
    const mode = adminSettings.display[prefix];
    if (mode === 'hidden') {
      return 'hidden';
    }
    if (mode === 'disabled') {
      effective = 'disabled';
    } else if (effective === undefined) {
      effective = mode;
    }
  }
  return effective;
}

/**
 * Resolves the effective value for a setting according to the admin settings hierarchy.
 *
 * Resolution order:
 * - Hidden/Disabled: cluster settings (if allowed) > admin default (user localStorage ignored)
 * - Normal: user localStorage > cluster settings (if allowed) > admin default > built-in default
 */
export function resolveSettingValue<T>(
  path: string,
  userValue: T | undefined,
  builtInDefault: T,
  adminSettings: AdminSettingsState | null,
  clusterName?: string
): { value: T; source: SettingSource } {
  if (!adminSettings || adminSettings.defaults === null) {
    // No admin settings configured - use user value or built-in
    if (userValue !== undefined) {
      return { value: userValue, source: 'user' };
    }
    return { value: builtInDefault, source: 'built-in' };
  }

  const displayMode = getDisplayMode(adminSettings, path);
  const adminDefault = getNestedValue(adminSettings.defaults, path);
  const isHiddenOrDisabled = displayMode === 'hidden' || displayMode === 'disabled';

  // Try to get cluster value if a cluster is specified.
  // Paths like "clusters.*.foo" or "clusters.myCluster.foo" are scoped to a cluster
  // in admin defaults, but ConfigMap data is already per-cluster, so we strip that prefix.
  let clusterValue: T | undefined;
  if (clusterName && isSettingClusterDefined(adminSettings, path, clusterName)) {
    const clusterData = Object.hasOwn(adminSettings.clusterSettings, clusterName)
      ? adminSettings.clusterSettings[clusterName]
      : undefined;
    if (clusterData) {
      const clusterPath = stripClusterPrefix(path, clusterName);
      const val = getNestedValue(clusterData, clusterPath);
      if (val !== undefined) {
        clusterValue = val as T;
      }
    }
  }

  if (isHiddenOrDisabled) {
    // User localStorage is ignored
    if (clusterValue !== undefined) {
      return { value: clusterValue, source: displayMode as SettingSource };
    }
    if (adminDefault !== undefined) {
      return { value: adminDefault as T, source: displayMode as SettingSource };
    }
    return { value: builtInDefault, source: displayMode as SettingSource };
  }

  // Normal: user > cluster > admin > built-in
  if (userValue !== undefined) {
    return { value: userValue, source: 'user' };
  }
  if (clusterValue !== undefined) {
    return { value: clusterValue, source: 'cluster' };
  }
  if (adminDefault !== undefined) {
    return { value: adminDefault as T, source: 'default' };
  }
  return { value: builtInDefault, source: 'built-in' };
}
