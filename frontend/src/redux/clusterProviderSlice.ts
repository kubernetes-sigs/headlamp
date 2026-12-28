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

import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { ReactNode } from 'react';
import type { ApiError } from '../lib/k8s/api/v2/ApiError';

export interface DialogProps {
  cluster: any;
  openConfirmDialog: string;
  setOpenConfirmDialog: (value: string) => void;
}

export interface MenuItemProps {
  cluster: any;
  handleMenuClose: () => void;
  setOpenConfirmDialog: (value: string) => void;
}

export interface ClusterStatusProps {
  cluster: any;
  error: ApiError | null | undefined;
  /**
   * The status shown if this callback returns null: the next registered
   * callback's status, or Headlamp's own (with its Connect action). Render it
   * to wrap the status rather than replace it. Headlamp always passes it;
   * it is optional so code that calls a status callback directly still works.
   */
  defaultStatus?: ReactNode;
}

/** Props passed to a custom Home page cluster empty-state component. */
export interface ClusterEmptyStateProps {
  /** Headlamp's standard empty state, for products that want to wrap rather than replace it. */
  defaultContent: ReactNode;
}

export type DialogComponent = (props: DialogProps) => React.ReactElement | null;
export type MenuItemComponent = (props: MenuItemProps) => React.ReactElement | null;
export type ClusterStatusComponent = (props: ClusterStatusProps) => React.ReactElement | null;
/** A component that replaces or wraps the Home page cluster empty state. */
export type ClusterEmptyStateComponent = (
  props: ClusterEmptyStateProps
) => React.ReactElement | null;

/**
 * Context passed to a {@link ClusterPreOpenHook} when a cluster is about to be opened.
 */
export interface ClusterPreOpenContext {
  /** The name of the cluster being opened. */
  readonly cluster: string;
  /**
   * The cluster's configuration, as known to the app, or `null` if unavailable.
   * Typed `unknown` so this slice does not depend on the k8s cluster
   * types while still requiring hook authors to narrow before use.
   */
  readonly clusterConf: unknown;
  /**
   * Aborts when preparation is no longer wanted — the user left the cluster
   * before the hooks finished. Long-running hooks should pass it to whatever
   * they await, or check it between steps, so abandoned preparation does not
   * keep running; the app stops waiting on it either way.
   */
  readonly signal?: AbortSignal;
  /** Pass to Headlamp.setCluster when publishing a kubeconfig from this run. */
  readonly preparationRunId?: number;
  /**
   * Reports human-readable progress for the "connecting" popup shown while the
   * cluster is being prepared (e.g. "Starting proxy…", "Verifying connection…").
   * Optional — hooks that don't report progress just show a generic message.
   */
  readonly reportProgress?: (message: string) => void;
}

/**
 * A hook run once, before a cluster's views are rendered.
 *
 * Use it to perform any asynchronous preparation a cluster needs before it can
 * be used — starting a proxy/tunnel, refreshing credentials, writing a
 * kubeconfig context, warming a cache, etc. Hooks run for each single-cluster
 * open; combined multi-cluster views currently skip preparation. A hook that
 * only applies to certain clusters should inspect the context and resolve
 * immediately for the ones it does not own.
 *
 * The returned promise gates entry to the cluster: while it is pending the app
 * shows a neutral loading state, and if it rejects the thrown error's message
 * is surfaced to the user with a retry affordance. Resolve to allow the cluster
 * to open.
 */
export type ClusterPreOpenHook = (context: ClusterPreOpenContext) => Promise<void>;

/** State owned by one active cluster pre-open run. */
export interface ClusterPreparingState {
  /** Unique identifier that prevents an abandoned run from mutating a newer run. */
  runId: string;
  /** Latest human-readable progress reported by the run. */
  message: string;
}

/**
 * Information about a cluster provider, that is shown on the add cluster page.
 */
export interface ClusterProviderInfo {
  /** The title of the provider. */
  title: string;
  /** An icon component, an imported SVG. */
  icon: React.FunctionComponent<React.SVGAttributes<SVGElement>>;
  /** Description of the provider. Explaining a bit about what it is. */
  description: string;
  /** Url for where the Add button should go to. */
  url: string;
}

/**
 * A plugin's claim on the Delete action of the clusters it manages.
 *
 * For a cluster that `owns` returns true for, the Delete item in the Home page's
 * cluster action menu opens the plugin's dialog named `dialog` (registered with
 * `registerClusterProviderDialog`) instead of removing the cluster from the
 * kubeconfig.
 */
export interface ClusterDeleteHandler {
  /** Whether the plugin handles Delete for this cluster entry. */
  owns: (cluster: any) => boolean;
  /**
   * The `openConfirmDialog` value that opens the plugin's delete dialog. It must not be empty or
   * `deleteDynamic` (`BUILT_IN_DELETE_DIALOG`), the name of Headlamp's own confirmation.
   */
  dialog: string;
}

/** The `openConfirmDialog` value of Headlamp's own Delete confirmation in the cluster action menu. */
export const BUILT_IN_DELETE_DIALOG = 'deleteDynamic';

/**
 * Whether a delete handler may use `dialog`: an empty name opens nothing, and the built-in name
 * would also open Headlamp's confirmation, which only removes the cluster from the kubeconfig.
 */
export function isPluginDeleteDialog(dialog: unknown): dialog is string {
  return typeof dialog === 'string' && dialog !== '' && dialog !== BUILT_IN_DELETE_DIALOG;
}

export interface ClusterProviderSliceState {
  /** Dialog components that can be rendered by the application, on the Home. */
  dialogs: DialogComponent[];
  /** Menu items that can be rendered by the application, on the Home page in the cluster action menu. */
  menuItems: MenuItemComponent[];
  /** Plugins that handle Delete in the cluster action menu, in registration order. */
  deleteHandlers: ClusterDeleteHandler[];
  /** Cluster providers for the Add Cluster page. */
  clusterProviders: ClusterProviderInfo[];
  /** Cluster statuses for the Home page. */
  clusterStatuses: ClusterStatusComponent[];
  /** Optional product-owned replacement for the Home page's empty cluster state. */
  clusterEmptyState: ClusterEmptyStateComponent | null;
  /** Revision incremented when the private pre-open hook registry changes. */
  preOpenHooksRevision: number;
  /**
   * Clusters currently being prepared by pre-open hooks. Each key is a cluster
   * name and its value identifies the active run and its optional latest progress
   * message. Presence of a cluster name in this map means "preparation in
   * progress" and keeps cluster-dependent UI and health polling behind the
   * connecting popup until preparation succeeds.
   */
  preparing: Record<string, ClusterPreparingState>;
}

export const initialState: ClusterProviderSliceState = {
  menuItems: [],
  dialogs: [],
  deleteHandlers: [],
  clusterProviders: [],
  clusterStatuses: [],
  clusterEmptyState: null,
  preOpenHooksRevision: 0,
  preparing: Object.create(null),
};

const clusterProviderSlice = createSlice({
  name: 'clusterProviderSlice',
  initialState,
  reducers: {
    addDialog(state, action: PayloadAction<DialogComponent>) {
      state.dialogs.push(action.payload);
    },
    addMenuItem(state, action: PayloadAction<MenuItemComponent>) {
      state.menuItems.push(action.payload);
    },
    addDeleteHandler(state, action: PayloadAction<ClusterDeleteHandler>) {
      state.deleteHandlers.push(action.payload);
    },
    addAddClusterProvider(state, action: PayloadAction<ClusterProviderInfo>) {
      state.clusterProviders.push(action.payload);
    },
    addClusterStatus(state, action: PayloadAction<ClusterStatusComponent>) {
      state.clusterStatuses.push(action.payload);
    },
    setClusterEmptyState(state, action: PayloadAction<ClusterEmptyStateComponent>) {
      state.clusterEmptyState = action.payload;
    },
    clusterPreOpenHooksChanged(state) {
      state.preOpenHooksRevision += 1;
    },
    /** Starts a new preparation run, replacing ownership from an abandoned run. */
    startClusterPreparing(state, action: PayloadAction<{ cluster: string; runId: string }>) {
      // Ensure a null-prototype map, including when rehydrating persisted/older
      // state that predates this field or was stored as a plain object.
      if (!state.preparing || Object.getPrototypeOf(state.preparing) !== null) {
        state.preparing = Object.assign(Object.create(null), state.preparing);
      }
      state.preparing[action.payload.cluster] = { runId: action.payload.runId, message: '' };
    },
    /** Updates progress only while the reporting run still owns the cluster. */
    setClusterPreparing(
      state,
      action: PayloadAction<{ cluster: string; runId: string; message: string }>
    ) {
      const current = state.preparing?.[action.payload.cluster];
      if (current?.runId === action.payload.runId) {
        current.message = action.payload.message;
      }
    },
    /** Clears preparation only while the settling run still owns the cluster. */
    clearClusterPreparing(state, action: PayloadAction<{ cluster: string; runId: string }>) {
      if (state.preparing?.[action.payload.cluster]?.runId === action.payload.runId) {
        delete state.preparing[action.payload.cluster];
      }
    },
  },
});

export const {
  addDialog,
  addMenuItem,
  addDeleteHandler,
  addAddClusterProvider,
  addClusterStatus,
  setClusterEmptyState,
  clusterPreOpenHooksChanged,
  startClusterPreparing,
  setClusterPreparing,
  clearClusterPreparing,
} = clusterProviderSlice.actions;

export default clusterProviderSlice.reducer;
