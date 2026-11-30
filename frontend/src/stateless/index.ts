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

import _ from 'lodash';
import { addBackstageAuthHeaders } from '../helpers/addBackstageAuthHeaders';
import { getHeadlampAPIHeaders } from '../helpers/getHeadlampAPIHeaders';
import { setToken } from '../lib/auth';
import { request } from '../lib/k8s/api/v1/clusterRequests';
import { JSON_HEADERS } from '../lib/k8s/api/v1/constants';
import { Cluster } from '../lib/k8s/cluster';
import { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { ConfigState, setStatelessConfig } from '../redux/configSlice';
import store from '../redux/stores/store';
import { enqueueConfigOperation } from './configOperationQueue';
import { deleteClusterKubeconfig, deleteContextFromRows } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from './getUserIdFromLocalStorage';
import {
  listedNames,
  nameConflict,
  previewReplacement,
  replaceOlderContexts,
} from './kubeconfigContexts';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';
import { editKubeconfigRows, type KubeconfigRow } from './visitKubeconfigRows';

/**
 * ParsedConfig is the object that is fetched from the backend.
 * It contains a list of parsed cluster entries under the `clusters` field.
 * Each item corresponds to a parsed cluster object used by stateless config state.
 * @see KubeconfigObject
 * @see fetchStatelessClusterKubeConfigs
 */
interface ParsedConfig {
  clusters?: Cluster[];
}

/**
 * Converts parsed `/parseKubeConfig` response data into the redux stateless state shape.
 *
 * @param parsedConfig Parsed backend response that may include a `clusters` array.
 * @returns Object with `statelessClusters` indexed by cluster name.
 */
export function toStatelessConfigState(parsedConfig: ParsedConfig | null | undefined) {
  const statelessClusters: NonNullable<ConfigState['statelessClusters']> = {};

  if (parsedConfig?.clusters && Array.isArray(parsedConfig.clusters)) {
    parsedConfig.clusters.forEach((cluster: Cluster) => {
      statelessClusters[cluster.name] = cluster;
    });
  }

  return { statelessClusters };
}

/**
 * Merges freshly parsed stateless clusters into the currently loaded stateless map.
 *
 * Existing clusters are preserved, and clusters with matching names are overwritten
 * by the latest parsed values.
 *
 * @param currentStatelessClusters Current stateless cluster map from redux state.
 * @param parsedConfig Newly parsed backend response.
 * @returns Merged `statelessClusters` payload suitable for `setStatelessConfig`.
 */
export function mergeStatelessConfigState(
  currentStatelessClusters: ConfigState['statelessClusters'],
  parsedConfig: ParsedConfig | null | undefined
) {
  const nextState = toStatelessConfigState(parsedConfig);

  return {
    statelessClusters: {
      ...(currentStatelessClusters || {}),
      ...nextState.statelessClusters,
    },
  };
}

/**
 * DatabaseEvent is the event that is fired when the IndexedDB is upgraded.
 * It is used to create the object store. It is also used to get the result of the
 * IndexedDB open request. The result is the IndexedDB database. It is used to create
 * the transaction and the object store. It is also used to get the result of the
 * IndexedDB add request. The result is the key of the added object.
 * @see storeStatelessClusterKubeconfig
 * @see getStatelessClusterKubeConfigs
 * @see findKubeconfigByClusterName
 */
export interface DatabaseEvent extends Event {
  // target is the request that generated the event.
  target: IDBOpenDBRequest & {
    // result is the IndexedDB database. It is used to create the transaction and the object store.
    result: IDBDatabase;
  };
}

/**
 * DatabaseErrorEvent is the event that is fired when the IndexedDB is upgraded.
 * It is used to get the error of the IndexedDB open request. It is also used to get
 * the error of the IndexedDB add request.
 * @see storeStatelessClusterKubeconfig
 * @see getStatelessClusterKubeConfigs
 * @see findKubeconfigByClusterName
 */
export interface DatabaseErrorEvent extends Event {
  // target is the request that generated the event.
  target: IDBOpenDBRequest & {
    // error is the error of the request.
    error: DOMException | null;
  };
}

/**
 * CursorSuccessEvent is the event that is fired when the IndexedDB is upgraded.
 * It is used to get the result of the IndexedDB open request. The result is the
 * cursor. It is used to iterate through the object store. It is also used to get
 * the result of the IndexedDB add request. The result is the cursor. It is used to
 * iterate through the object store.
 * @see getStatelessClusterKubeConfigs
 * @see findKubeconfigByClusterName
 * */
export interface CursorSuccessEvent extends Event {
  // target is the request that generated the event.
  target: EventTarget & {
    // result is the cursor. It is used to iterate through the object store.
    result: IDBCursorWithValue | null;
  };
}

/** handleDatabaseUpgrade creates the object store if it doesn't exist.
 * this upgrade is only called when the database is created.
 * It is not called when the database is opened.
 * @param event - The event that is fired when the IndexedDB is upgraded.
 * @see storeStatelessClusterKubeconfig
 * @see getStatelessClusterKubeConfigs
 * @see findKubeconfigByClusterName
 * **/
export function handleDatabaseUpgrade(event: DatabaseEvent) {
  const db = event.target ? event.target.result : null;
  // Create the object store if it doesn't exist
  if (db && !db.objectStoreNames.contains('kubeconfigStore')) {
    db.createObjectStore('kubeconfigStore', { keyPath: 'id', autoIncrement: true });
  }
}

/** handleDataBaseError handles errors when opening IndexedDB.
 * @param event - The event that is fired when the IndexedDB is upgraded.
 * @see storeStatelessClusterKubeconfig
 * @see getStatelessClusterKubeConfigs
 * @see findKubeconfigByClusterName
 * */

export function handleDataBaseError(event: DatabaseErrorEvent, reject: (reason?: any) => void) {
  console.error(event.target ? event.target.error : 'An error occurred while opening IndexedDB');
  reject(event.target ? event.target.error : 'An error occurred while opening IndexedDB');
}

/**
 * Stores a kubeconfig in the rows of one edit, replacing older copies of its contexts so that they
 * are no longer used. See replaceOlderContexts.
 */
function storeInRows(
  kubeconfig: string,
  rows: KubeconfigRow[],
  store: IDBObjectStore,
  replacing?: { clusterName: string; create: boolean }
) {
  // What the stored clusters are when the edit starts, so a login to a server that is replaced
  // is found even if another tab changed it after the caller looked.
  const before = rows.map(row => row.value.kubeconfig);
  const { changingUpstream } = previewReplacement(kubeconfig, before);
  if (replacing) {
    // The named cluster is replaced in the same transaction, so a failure leaves it as it was.
    const found = deleteContextFromRows(rows, replacing.clusterName);
    if (found === null && !replacing.create) {
      throw new Error(
        `No existing kubeconfig found for cluster ${replacing.clusterName} and create is false`
      );
    }
  }
  const remaining = rows.filter(row => !row.deleted);
  // Checked here as well as before, as another tab may have stored a cluster in between.
  const conflict = nameConflict(
    previewReplacement(
      kubeconfig,
      remaining.map(row => row.value.kubeconfig)
    )
  );
  if (conflict) {
    throw new Error(conflict);
  }
  const stored = replaceOlderContexts(kubeconfig, remaining);
  // Added in the same transaction as the removals.
  const addRequest = store.add({ kubeconfig: stored });
  addRequest.onsuccess = () => console.debug('Kubeconfig added to IndexedDB');
  // A name that no cluster is listed under any more must not keep its login for the next one.
  const after = listedNames([
    ...rows.filter(row => !row.deleted).map(row => row.value.kubeconfig),
    stored,
  ]);
  const retired = [...listedNames(before)].filter(name => !after.has(name));
  return { stored, loginsToClear: [...new Set([...changingUpstream, ...retired])] };
}

/** A login token is saved by cluster name, and must not follow that name to another server. */
async function clearLogins(names: string[], alreadyCleared: string[]) {
  for (const name of names.filter(name => !alreadyCleared.includes(name))) {
    await setToken(name, null);
  }
}

/**
 * Store the kubeconfig for a stateless cluster in IndexedDB, replacing older copies of its
 * contexts so that they are no longer used. See replaceOlderContexts.
 * @param kubeconfig - The kubeconfig to store.
 * @param clearedLogins - The names whose saved login the caller has already cleared. A login
 * for any other name that now reaches another server, or that no cluster is listed under any
 * more, is cleared once the kubeconfig is stored.
 * @returns The kubeconfig as stored, which keeps the settings of the copies it replaced.
 * @throws Error if IndexedDB is not supported.
 * @throws Error if the kubeconfig is invalid.
 */
export async function storeStatelessClusterKubeconfig(
  kubeconfig: string,
  clearedLogins: string[] = []
): Promise<string> {
  const { stored, loginsToClear } = await editKubeconfigRows((rows, store) =>
    storeInRows(kubeconfig, rows, store)
  );
  await clearLogins(loginsToClear, clearedLogins);
  return stored;
}

/**
 * Gets stateless cluster kubeconfigs from IndexedDB.
 * @returns A promise that resolves with the kubeconfigs.
 * @throws Error if IndexedDB is not supported.
 * @throws Error if the kubeconfig is invalid.
 */
export function getStatelessClusterKubeConfigs(): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    const request = indexedDB.open('kubeconfigs', 1);

    // The onupgradeneeded event is fired when the database is created for the first time.
    request.onupgradeneeded = (event: Event) => handleDatabaseUpgrade(event as DatabaseEvent);

    /** The onsuccess event is fired when the database is opened.
     * This event is where you specify the actions to take when the database is opened.
     * Once the database is opened, it creates a transaction and an object store.
     * It returns all the kubeconfigs from the object store.
     * */
    request.onsuccess = function handleDatabaseSuccess() {
      const db = request.result;

      if (db) {
        let transaction: IDBTransaction;
        try {
          transaction = db.transaction(['kubeconfigStore'], 'readonly');
        } catch (error) {
          db.close();
          console.error(error);
          reject(error);
          return;
        }
        const store = transaction.objectStore('kubeconfigStore');

        const kubeconfigs: string[] = [];
        transaction.oncomplete = () => {
          db.close();
          resolve(kubeconfigs);
        };
        transaction.onabort = () => {
          db.close();
          const error = transaction.error ?? new Error('Failed to read IndexedDB');
          console.error(error);
          reject(error);
        };

        /** The onsuccess event is fired when the request has succeeded.
         * This is where you handle the results of the request.
         * The result is the cursor. It is used to iterate through the object store.
         * The cursor is null when there are no more objects to iterate through.
         * */
        store.openCursor().onsuccess = function storeSuccess(event: Event) {
          const successEvent = event as CursorSuccessEvent;
          const cursor = successEvent.target.result;
          if (cursor) {
            kubeconfigs.push(cursor.value.kubeconfig);
            cursor.continue();
          }
        };
      } else {
        reject('Failed to open IndexedDB');
      }
    };

    // The onerror event is fired when the database is opened.
    // This is where you handle errors.
    request.onerror = event => handleDataBaseError(event as DatabaseErrorEvent, reject);
  });
}

/**
 * Finds the kubeconfig and context with the matching cluster name or custom name in headlamp_info.
 * @param clusterID The ID for a cluster, composed of the kubeconfig path and cluster name
 * @param clusterName The name of the cluster to find.
 * @param parsedKubeconfig The parsed kubeconfig object.
 * @returns An object containing the matching kubeconfig and context.
 */
export function findMatchingContexts(
  clusterName: string,
  parsedKubeconfig: KubeconfigObject,
  clusterID?: string
) {
  let matchingContext;
  let matchingKubeconfig;

  // Note: currently clusterID is being used for non dynamic clusters only
  if (clusterID) {
    // Find source for the kubeconfig
    const source = parsedKubeconfig.contexts.find(
      context => context.context.clusterID === clusterID
    )?.context.source;

    // Find the context with the matching clusterID
    if (source === 'kubeconfig') {
      matchingKubeconfig = parsedKubeconfig.contexts.find(
        context => context.context.clusterID === clusterID
      );
    }
  } else {
    // Find the context with the matching cluster name or custom name in headlamp_info
    matchingContext = parsedKubeconfig.contexts.find(
      context =>
        context.name === clusterName ||
        context.context.extensions?.find(extension => extension.name === 'headlamp_info')?.extension
          .customName === clusterName
    );

    matchingKubeconfig = parsedKubeconfig.contexts.find(context => context.name === clusterName);
  }

  return { matchingKubeconfig, matchingContext };
}

/**
 * Finds and replaces a kubeconfig by cluster name.
 * @param clusterName - The name of the cluster to find and replace.
 * @param kubeconfig - The base64 encoded kubeconfig to replace the existing one with.
 * @param create - If true, create a new kubeconfig if it doesn't exist. If false, only replace existing kubeconfigs.
 * @returns A promise that resolves when the kubeconfig is successfully replaced.
 * @throws Error if the kubeconfig replacement fails at any step.
 *
 * Note: If deletion of the existing kubeconfig fails, the operation will still proceed
 * to store the new kubeconfig. This ensures the new configuration is applied even if
 * cleanup of the old one encounters issues.
 */
export async function findAndReplaceKubeconfig(
  clusterName: string,
  kubeconfig: string,
  create: boolean = false
): Promise<void> {
  try {
    // A login token is saved by cluster name, and must not follow that name to another server.
    // This is done before the old kubeconfig is replaced, as that is what it is compared with.
    const { changingUpstream } = previewReplacement(
      kubeconfig,
      await getStatelessClusterKubeConfigs()
    );
    await clearLogins(changingUpstream, []);

    // The old kubeconfig is deleted and the new one stored in one transaction, so a refused
    // or failed write leaves the old one in place.
    const { loginsToClear } = await editKubeconfigRows((rows, store) =>
      storeInRows(kubeconfig, rows, store, { clusterName, create })
    );
    await clearLogins(loginsToClear, changingUpstream);
  } catch (error) {
    console.error('Error in findAndReplaceKubeconfig:', error);
    throw error;
  }
}

/**
 * Generates a cryptographically secure random token using the browser's crypto API.
 * @param {number} length - The length of the token.
 * @returns {string} - The generated token.
 */
export function generateSecureToken(length = 16): string {
  const buffer = new Uint8Array(length);
  if (import.meta.env.NODE_ENV === 'test') {
    // Use Math.random() in the testing environment
    return Array.from(buffer, () => Math.floor(Math.random() * 16).toString(16)).join('');
  }
  window.crypto.getRandomValues(buffer);
  return Array.from(buffer, byte => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

/**
 * Compares the cluster config from the backend and the redux store
 * @param clusters
 * @param clustersToConfig
 * @returns true if the present stored config is different from the fetched one.
 */
export function isEqualClusterConfigs(
  currentConfig: ConfigState['clusters'],
  newConfig: ConfigState['clusters']
): boolean {
  if (!currentConfig || !newConfig) {
    return true; // Config is different if either is null/undefined
  }

  const currentKeys = Object.keys(currentConfig);
  const newKeys = Object.keys(newConfig);

  if (currentKeys.length !== newKeys.length) {
    return true; // Different number of clusters
  }

  return currentKeys.some(key => {
    if (!newConfig[key]) {
      return true; // Cluster in current config doesn't exist in new config
    }
    const currentCluster = _.omit(currentConfig[key], ['useToken']);
    const newCluster = _.omit(newConfig[key], ['useToken']);
    return !_.isEqual(currentCluster, newCluster);
  });
}

let pendingStatelessRefresh: Promise<void> | undefined;

/**
 * Parses the cluster config from the backend and updates the redux store
 * if the present stored config is different from the fetched one.
 */
export function fetchStatelessClusterKubeConfigs(dispatch: any): Promise<void> {
  if (!pendingStatelessRefresh) {
    pendingStatelessRefresh = enqueueConfigOperation(() =>
      refreshStatelessClusterKubeConfigs(dispatch)
    )
      .catch((err: Error) => {
        console.error('Error getting config:', err);
      })
      .finally(() => {
        pendingStatelessRefresh = undefined;
      });
  }
  return pendingStatelessRefresh;
}

async function refreshStatelessClusterKubeConfigs(dispatch: any) {
  const config = await getStatelessClusterKubeConfigs();

  if (!config || config.length === 0) {
    const statelessClusters = store.getState().config.statelessClusters;
    if (statelessClusters && Object.keys(statelessClusters).length > 0) {
      dispatch(setStatelessConfig({ statelessClusters: {} }));
    }
    return;
  }

  const headers = addBackstageAuthHeaders(JSON_HEADERS);
  const clusterReq = {
    kubeconfigs: config,
  };

  return request(
    '/parseKubeConfig',
    {
      method: 'POST',
      body: JSON.stringify(clusterReq),
      headers: {
        ...headers,
        ...getHeadlampAPIHeaders(),
      },
    },
    false,
    false
  ).then(async (parsed: ParsedConfig) => {
    if (!_.isEqual(config, await getStatelessClusterKubeConfigs())) {
      return;
    }
    const nextState = toStatelessConfigState(parsed);
    const statelessClusters = store.getState().config.statelessClusters;

    if (isEqualClusterConfigs(statelessClusters, nextState.statelessClusters)) {
      dispatch(setStatelessConfig(nextState));
    }
  });
}

const exportFunctions = {
  storeStatelessClusterKubeconfig,
  getStatelessClusterKubeConfigs,
  findKubeconfigByClusterName,
  getUserIdFromLocalStorage,
  isEqualClusterConfigs,
  fetchStatelessClusterKubeConfigs,
  deleteClusterKubeconfig,
  updateStatelessClusterKubeconfig,
  // @deprecated - use isEqualClusterConfigs instead
  processClusterComparison: isEqualClusterConfigs,
};

export default exportFunctions;
