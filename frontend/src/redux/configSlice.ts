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

import type { PayloadAction } from '@reduxjs/toolkit';
import { createSlice } from '@reduxjs/toolkit';
import type { ClusterSourceView } from '../helpers/clusterPresentation';
import { getClusterTagIdentity } from '../helpers/clusterTags';
import type { Cluster } from '../lib/k8s/cluster';

export interface ConfigState {
  /**
   * Definitions of the cluster sources known to the backend, used to group and label
   * clusters. Empty for a backend that does not send them.
   */
  clusterSources?: ClusterSourceView[];
  /**
   * Clusters is a map of cluster names to cluster objects.
   * Null indicates that the clusters have not been loaded yet.
   */
  clusters: {
    [clusterName: string]: Cluster;
  } | null;
  /**
   * Stateless Clusters is a map of cluster names to cluster objects.
   * Null indicates that the clusters have not been loaded yet.
   */
  statelessClusters: {
    [clusterName: string]: Cluster;
  } | null;
  /** Whether the complete browser-stored kubeconfig inventory has loaded. */
  statelessConfigLoaded?: boolean;
  /**
   * Whether the browser-stored clusters could not be loaded at all. `statelessClusters` is
   * then empty so the app can proceed, but projects may have namespaces in those clusters.
   */
  statelessClustersUnavailable?: boolean;
  /** The last stored-kubeconfig loading failure, distinct from an empty store. */
  statelessConfigError?: string | null;
  /** SHA-256 fingerprint of the last accepted stored kubeconfig snapshot. */
  statelessConfigFingerprint?: string | null;
  /** SHA-256 fingerprint of stored connection inputs excluding user credentials. */
  statelessConfigConnectionFingerprint?: string | null;
  /** Increments when the accepted stored connection inputs change. */
  statelessConfigRevision?: number;
  /** Increments for every accepted stored-document change, including credentials. */
  statelessConfigSnapshotRevision?: number;

  /**
   * All Clusters is a map of cluster names to cluster objects.
   * They are comination of clusters and statelessClusters.
   * Null indicates that the clusters have not been loaded yet.
   */
  allClusters: {
    [clusterName: string]: Cluster;
  } | null;
  /**
   * Whether dynamic clusters are enabled.
   * When true, users can add and delete clusters dynamically.
   */
  isDynamicClusterEnabled: boolean;
  /**
   * Whether the backend can discover the namespaces a user may access when the
   * user is not allowed to list namespaces.
   */
  namespaceDiscoveryEnabled: boolean;
  /**
   * Whether users are allowed to remove clusters from their kubeconfig.
   * When true, the UI will show options to delete kubeconfig-sourced clusters.
   * Defaults to false to prevent accidental removal in company-deployed environments.
   */
  allowKubeconfigChanges: boolean;
  /**
   * Default image used for pod debug containers when no per-cluster override is configured.
   * An empty string indicates that no default image is configured.
   */
  defaultPodDebugImage: string;
  /**
   * Default image used for node shell pods when no per-cluster override is configured.
   * An empty string indicates that no default image is configured.
   */
  defaultNodeShellImage: string;
  /**
   * Default namespace used for node shell pods when no per-cluster override is configured.
   * An empty string indicates that no default namespace is configured.
   */
  defaultNodeShellNamespace: string;
  /**
   * Theme configuration from the backend server.
   */
  defaultLightTheme?: string;
  defaultDarkTheme?: string;
  forceTheme?: string;
  /**
   * Settings is a map of settings names to settings values.
   */
  settings: {
    /**
     * tableRowsPerPageOptions is the list of options for the number of rows per page in a table.
     */
    tableRowsPerPageOptions: number[];
    /** Delay before executing cluster actions, in milliseconds. */
    actionDelay?: number;
    /**
     * timezone is the timezone to use for displaying dates and times.
     */
    timezone: string;
    sidebarSortAlphabetically: boolean;
    useEvict: boolean;
    expandLargeGraph: boolean;
    /**
     * tutorialTooltips shows guided tooltips that help new users navigate Headlamp.
     */
    tutorialTooltips: boolean;
    [key: string]: any;
  };
  /**
   * The subset of `settings` the user has set explicitly. Only these are
   * persisted, and only these take precedence over admin defaults.
   */
  userSettings?: Partial<ConfigState['settings']>;
  /**
   * Whether OIDC auto-login is enabled. Null indicates the value hasn't been loaded from the backend yet.
   */
  oidcAutoLogin: boolean | null;
  /**
   * Comma-separated list of trusted Backstage origins from the backend server.
   */
  backstageOrigin?: string;
}

export const defaultTableRowsPerPageOptions = [15, 25, 50, 100];
export const defaultActionDelay = 5000;
export const maxActionDelay = 600000;

function defaultTimezone() {
  return import.meta.env.UNDER_TEST ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(item => Number.isInteger(item) && item > 0)
  );
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function isValidDelayRange(value: number): boolean {
  return Number.isInteger(value / 1000) && value >= 0 && value <= maxActionDelay;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isValidTimeZone(value: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function loadStoredSettings(): Partial<ConfigState['settings']> {
  try {
    const rawSettings = localStorage.getItem('settings');
    if (!rawSettings) {
      return {};
    }

    const parsed: unknown = JSON.parse(rawSettings);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }

    const parsedSettings = parsed as Record<string, unknown>;
    const sanitizedSettings: Partial<ConfigState['settings']> = {};

    if (isNumberArray(parsedSettings.tableRowsPerPageOptions)) {
      sanitizedSettings.tableRowsPerPageOptions = parsedSettings.tableRowsPerPageOptions;
    }
    if (isNumber(parsedSettings.actionDelay) && isValidDelayRange(parsedSettings.actionDelay)) {
      sanitizedSettings.actionDelay = parsedSettings.actionDelay;
    }
    if (isString(parsedSettings.timezone) && isValidTimeZone(parsedSettings.timezone)) {
      sanitizedSettings.timezone = parsedSettings.timezone;
    }
    if (isBoolean(parsedSettings.sidebarSortAlphabetically)) {
      sanitizedSettings.sidebarSortAlphabetically = parsedSettings.sidebarSortAlphabetically;
    }
    if (isBoolean(parsedSettings.useEvict)) {
      sanitizedSettings.useEvict = parsedSettings.useEvict;
    }
    if (isBoolean(parsedSettings.expandLargeGraph)) {
      sanitizedSettings.expandLargeGraph = parsedSettings.expandLargeGraph;
    }
    if (isBoolean(parsedSettings.tutorialTooltips)) {
      sanitizedSettings.tutorialTooltips = parsedSettings.tutorialTooltips;
    }

    return sanitizedSettings;
  } catch {
    return {};
  }
}

export const builtInSettings: Record<string, any> = {
  actionDelay: defaultActionDelay,
  tableRowsPerPageOptions: defaultTableRowsPerPageOptions,
  timezone: defaultTimezone(),
  sidebarSortAlphabetically: false,
  expandLargeGraph: false,
  useEvict: true,
  tutorialTooltips: true,
};

/**
 * Settings that older versions never persisted on their own, so a stored
 * value is always an explicit user choice, even when it equals the default.
 */
const alwaysUserChosenSettings = new Set(['actionDelay']);

/**
 * Drops stored values equal to the built-in default. Older versions persisted
 * every setting on opening the Settings page, so such values are not taken
 * as user choices and do not hide admin defaults.
 */
function withoutBuiltInValues(
  settings: Partial<ConfigState['settings']>
): Partial<ConfigState['settings']> {
  return Object.fromEntries(
    Object.entries(settings).filter(
      ([key, value]) =>
        alwaysUserChosenSettings.has(key) ||
        JSON.stringify(value) !== JSON.stringify(builtInSettings[key])
    )
  );
}

const storedSettings = withoutBuiltInValues(loadStoredSettings());

export const initialState: ConfigState = {
  clusterSources: [],
  clusters: null,
  statelessClusters: null,
  statelessConfigLoaded: false,
  statelessConfigError: null,
  statelessConfigFingerprint: null,
  statelessConfigConnectionFingerprint: null,
  statelessConfigRevision: 0,
  statelessConfigSnapshotRevision: 0,
  allClusters: null,
  isDynamicClusterEnabled: false,
  namespaceDiscoveryEnabled: false,
  allowKubeconfigChanges: false,
  defaultPodDebugImage: '',
  defaultNodeShellImage: '',
  defaultNodeShellNamespace: '',
  oidcAutoLogin: null,
  settings: {
    actionDelay: storedSettings.actionDelay ?? defaultActionDelay,
    tableRowsPerPageOptions:
      storedSettings.tableRowsPerPageOptions ?? builtInSettings.tableRowsPerPageOptions,
    timezone: storedSettings.timezone ?? builtInSettings.timezone,
    sidebarSortAlphabetically:
      storedSettings.sidebarSortAlphabetically ?? builtInSettings.sidebarSortAlphabetically,
    expandLargeGraph: storedSettings.expandLargeGraph ?? builtInSettings.expandLargeGraph,
    useEvict: storedSettings.useEvict ?? builtInSettings.useEvict,
    tutorialTooltips: storedSettings.tutorialTooltips ?? builtInSettings.tutorialTooltips,
  },
  userSettings: storedSettings,
};

const configSlice = createSlice({
  name: 'config',
  initialState,
  reducers: {
    /**
     * Save the config. To both the store, and localStorage.
     * @param state - The current state.
     * @param action - The payload action containing the config.
     */
    setConfig(
      state,
      action: PayloadAction<{
        clusters: ConfigState['clusters'];
        clusterSources?: ClusterSourceView[];
        isDynamicClusterEnabled?: boolean;
        namespaceDiscoveryEnabled?: boolean;
        allowKubeconfigChanges?: boolean;
        defaultPodDebugImage?: string;
        defaultNodeShellImage?: string;
        defaultNodeShellNamespace?: string;
        defaultLightTheme?: string;
        defaultDarkTheme?: string;
        forceTheme?: string;
        oidcAutoLogin?: boolean;
        backstageOrigin?: string;
      }>
    ) {
      state.clusters = action.payload.clusters;
      if (action.payload.clusterSources !== undefined) {
        state.clusterSources = action.payload.clusterSources;
      }

      if (action.payload.oidcAutoLogin !== undefined) {
        state.oidcAutoLogin = action.payload.oidcAutoLogin;
      }
      if (action.payload.backstageOrigin !== undefined) {
        state.backstageOrigin = action.payload.backstageOrigin;
      }
      if (action.payload.isDynamicClusterEnabled !== undefined) {
        if (!action.payload.isDynamicClusterEnabled) {
          state.statelessClusters = null;
          state.statelessConfigLoaded = false;
        }
        state.isDynamicClusterEnabled = action.payload.isDynamicClusterEnabled;
      }
      if (action.payload.namespaceDiscoveryEnabled !== undefined) {
        state.namespaceDiscoveryEnabled = action.payload.namespaceDiscoveryEnabled;
      }
      if (action.payload.allowKubeconfigChanges !== undefined) {
        state.allowKubeconfigChanges = action.payload.allowKubeconfigChanges;
      }
      if (action.payload.defaultPodDebugImage !== undefined) {
        state.defaultPodDebugImage = action.payload.defaultPodDebugImage;
      }
      if (action.payload.defaultNodeShellImage !== undefined) {
        state.defaultNodeShellImage = action.payload.defaultNodeShellImage;
      }
      if (action.payload.defaultNodeShellNamespace !== undefined) {
        state.defaultNodeShellNamespace = action.payload.defaultNodeShellNamespace;
      }
      state.defaultLightTheme = action.payload.defaultLightTheme;
      state.defaultDarkTheme = action.payload.defaultDarkTheme;
      state.forceTheme = action.payload.forceTheme;
    },
    /**
     * Save the config. To both the store, and localStorage.
     * @param state - The current state.
     * @param action - The payload action containing the config.
     */
    setStatelessConfig(
      state,
      action: PayloadAction<{
        statelessClusters: ConfigState['statelessClusters'];
        statelessConfigFingerprint?: string | null;
        statelessConfigConnectionFingerprint?: string | null;
        statelessConfigLoaded?: boolean;
        advanceStatelessConfigRevision?: boolean;
        preserveStatelessConfigRevision?: boolean;
      }>
    ) {
      state.statelessClusters = action.payload.statelessClusters;
      state.statelessConfigLoaded =
        action.payload.statelessConfigLoaded ?? action.payload.statelessClusters !== null;
      if (
        action.payload.statelessConfigFingerprint !== undefined &&
        action.payload.statelessConfigFingerprint !== state.statelessConfigFingerprint
      ) {
        state.statelessConfigFingerprint = action.payload.statelessConfigFingerprint;
        state.statelessConfigSnapshotRevision = (state.statelessConfigSnapshotRevision ?? 0) + 1;
      }
      if (
        action.payload.statelessConfigConnectionFingerprint !== undefined &&
        action.payload.statelessConfigConnectionFingerprint !==
          state.statelessConfigConnectionFingerprint
      ) {
        state.statelessConfigConnectionFingerprint =
          action.payload.statelessConfigConnectionFingerprint;
        if (!action.payload.preserveStatelessConfigRevision) {
          state.statelessConfigRevision = (state.statelessConfigRevision ?? 0) + 1;
        }
      } else if (action.payload.advanceStatelessConfigRevision) {
        state.statelessConfigRevision = (state.statelessConfigRevision ?? 0) + 1;
        state.statelessConfigSnapshotRevision = (state.statelessConfigSnapshotRevision ?? 0) + 1;
      }
    },
    setStatelessConfigError(state, action: PayloadAction<string | null>) {
      state.statelessConfigError = action.payload;
    },
    /** Cache the auth probe result on the connection that was tested. */
    setClusterUseToken(state, action: PayloadAction<{ cluster: Cluster; useToken: boolean }>) {
      const { cluster, useToken } = action.payload;
      const name = cluster.name;
      const current =
        state.statelessClusters?.[name] ?? state.clusters?.[name] ?? state.allClusters?.[name];
      if (
        current &&
        getClusterTagIdentity(name, current) === getClusterTagIdentity(name, cluster)
      ) {
        current.useToken = useToken;
      }
    },
    /**
     * Records whether the browser-stored clusters could not be loaded at all.
     * @param state - The current state.
     * @param action - The payload action containing whether they are unavailable.
     */
    setStatelessClustersUnavailable(state, action: PayloadAction<boolean>) {
      state.statelessClustersUnavailable = action.payload;
    },
    /**
     * Save the settings. To both the store, and localStorage.
     * @param state - The current state.
     * @param action - The payload action containing the settings.
     */
    setAppSettings(state, action: PayloadAction<Partial<ConfigState['settings']>>) {
      Object.keys(action.payload).forEach(key => {
        state.settings[key] = action.payload[key];
      });
      state.userSettings = { ...state.userSettings, ...action.payload };
      localStorage.setItem('settings', JSON.stringify(state.userSettings));
    },
  },
});

export const {
  setConfig,
  setAppSettings,
  setStatelessConfig,
  setStatelessClustersUnavailable,
  setClusterUseToken,
  setStatelessConfigError,
} = configSlice.actions;

export default configSlice.reducer;
