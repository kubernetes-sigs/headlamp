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
import { request } from '../lib/k8s/api/v1/clusterRequests';
import { JSON_HEADERS } from '../lib/k8s/api/v1/constants';
import { Cluster } from '../lib/k8s/cluster';
import { KubeconfigObject } from '../lib/k8s/kubeconfig';
import {
  ConfigState,
  setStatelessClustersUnavailable,
  setStatelessConfig,
} from '../redux/configSlice';
import store from '../redux/stores/store';
import { enqueueConfigOperation } from './configOperationQueue';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from './getUserIdFromLocalStorage';
import { toDNSFriendlyName } from './toDNSFriendlyName';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';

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
 * Store the kubeconfig for a stateless cluster in IndexedDB.
 * @param kubeconfig - The kubeconfig to store.
 * @returns promise that resolves when the kubeconfig is successfully added.
 * @throws Error if IndexedDB is not supported.
 * @throws Error if the kubeconfig is invalid.
 */
export function storeStatelessClusterKubeconfig(kubeconfig: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('kubeconfigs', 1) as any;

    // The onupgradeneeded event is fired when the database is created for the first time.
    request.onupgradeneeded = handleDatabaseUpgrade;

    /** The onsuccess event is fired when the database is opened.
     * This event is where you specify the actions to take when the database is opened.
     * Once the database is opened, it creates a transaction and an object store.
     * The transaction is used to add the kubeconfig to the object store.
     * The object store is used to store the kubeconfig.
     * */
    request.onsuccess = function handleDatabaseSuccess(event: DatabaseEvent) {
      const db = event.target ? event.target.result : null;

      if (db) {
        const transaction = db.transaction(['kubeconfigStore'], 'readwrite');
        const store = transaction.objectStore('kubeconfigStore');

        const newItem = { kubeconfig: kubeconfig };
        const addRequest = store.add(newItem);

        // The onsuccess event is fired when the request has succeeded.
        // This is where you handle the results of the request.
        addRequest.onsuccess = function requestSuccess() {
          console.debug('Kubeconfig added to IndexedDB');
          resolve(); // Resolve the promise when the kubeconfig is successfully added
        };

        // The onerror event is fired when the request has failed.
        // This is where you handle the error.
        addRequest.onerror = function requestError(event: Event) {
          const errorEvent = event as DatabaseErrorEvent;
          console.error(errorEvent.target ? errorEvent.target.error : 'An error occurred');
          reject(errorEvent.target ? errorEvent.target.error : 'An error occurred'); // Reject the promise on error
        };
      } else {
        console.error('Failed to open IndexedDB');
        reject('Failed to open IndexedDB');
      }
    };

    // The onerror event is fired when the database is opened.
    // This is where you handle errors.
    request.onerror = (event: DatabaseErrorEvent) => handleDataBaseError(event, reject);
  });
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

/** The custom name of a stored context. Stored kubeconfigs are not validated. */
function customNameOf(context: KubeconfigObject['contexts'][number]): string | undefined {
  const extensions = context.context?.extensions;
  return Array.isArray(extensions)
    ? extensions.find(extension => extension?.name === 'headlamp_info')?.extension?.customName
    : undefined;
}

/**
 * How a context is matched against a cluster name:
 * - 'stored': its name or its custom name, as written in the kubeconfig.
 * - 'current': the stored name it is listed under: its custom name if it has one, else its name.
 * - 'rewritten': the name the backend rewrites its name to, such as "team--prod" for "team/prod",
 *   if it has no custom name. Try this only after no stored kubeconfig has a 'current' match.
 */
export type NameMatch = 'stored' | 'current' | 'rewritten';

/**
 * Finds the kubeconfig and context with the matching cluster name or custom name in headlamp_info.
 * @param clusterID The ID for a cluster, composed of the kubeconfig path and cluster name
 * @param clusterName The name of the cluster to find.
 * @param parsedKubeconfig The parsed kubeconfig object.
 * @param nameMatch Which names of a context to match, see {@link NameMatch}.
 * @returns An object containing the matching kubeconfig and context.
 */
export function findMatchingContexts(
  clusterName: string,
  parsedKubeconfig: KubeconfigObject,
  clusterID?: string,
  nameMatch: NameMatch = 'stored'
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
  } else if (nameMatch !== 'stored') {
    // A renamed context is no longer reached by the name it had before.
    matchingContext = parsedKubeconfig.contexts.find(context => {
      const customName = customNameOf(context);
      if (customName) {
        return nameMatch === 'current' && customName === clusterName;
      }
      // Stored kubeconfigs are not validated, so a context may lack a usable name.
      if (typeof context.name !== 'string') {
        return false;
      }
      const name = nameMatch === 'current' ? context.name : toDNSFriendlyName(context.name);
      return name === clusterName;
    });
  } else {
    // Find the context with the matching cluster name or custom name in headlamp_info
    matchingContext = parsedKubeconfig.contexts.find(
      context => context.name === clusterName || customNameOf(context) === clusterName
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
    // First try to find the existing kubeconfig. Only its stored names count, as a name the
    // backend rewrites could also belong to an unrelated kubeconfig that must be kept.
    const existingKubeconfig = await findKubeconfigByClusterName(clusterName, undefined, true);

    if (existingKubeconfig) {
      // If found, delete the old one
      // Note: If deletion fails, we continue with storing the new kubeconfig
      // to ensure the new configuration is applied
      try {
        await deleteClusterKubeconfig(clusterName, undefined, true);
      } catch (deleteError) {
        console.warn(
          `Failed to delete existing kubeconfig for cluster ${clusterName}, but continuing with replacement:`,
          deleteError
        );
      }
      // Store the new kubeconfig
      await storeStatelessClusterKubeconfig(kubeconfig);
    } else if (create) {
      // If not found and create is true, store the new kubeconfig
      await storeStatelessClusterKubeconfig(kubeconfig);
    } else {
      // If not found and create is false, throw error
      throw new Error(
        `No existing kubeconfig found for cluster ${clusterName} and create is false`
      );
    }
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
// Browser-stored kubeconfigs the store's stateless clusters were last loaded from, or undefined
// before a successful load
let loadedStatelessInputs: unknown[] | undefined;

/**
 * Whether the browser-stored kubeconfigs are still the ones the stateless clusters were last
 * loaded from. A store that cannot be read counts as changed.
 */
async function statelessInputsUnchanged(): Promise<boolean> {
  if (loadedStatelessInputs === undefined) return false;
  try {
    return _.isEqual((await getStatelessClusterKubeConfigs()) ?? [], loadedStatelessInputs);
  } catch {
    return false;
  }
}

/**
 * Parses the cluster config from the backend and updates the redux store
 * if the present stored config is different from the fetched one.
 */
export function fetchStatelessClusterKubeConfigs(dispatch: any): Promise<void> {
  if (!pendingStatelessRefresh) {
    pendingStatelessRefresh = enqueueConfigOperation(() =>
      refreshStatelessClusterKubeConfigs(dispatch)
    )
      .then(loaded => {
        if (loaded && store.getState().config.statelessClustersUnavailable) {
          dispatch(setStatelessClustersUnavailable(false));
        }
      })
      .catch(async (err: Error) => {
        console.error('Error getting config:', err);
        // Finish the initial load without these clusters rather than block the app on it, but
        // record that they are unknown: projects may have namespaces in them.
        if (store.getState().config.statelessClusters === null) {
          loadedStatelessInputs = undefined;
          dispatch(setStatelessConfig({ statelessClusters: {} }));
          dispatch(setStatelessClustersUnavailable(true));
          return;
        }
        // Clusters loaded earlier stay shown, but once the stored kubeconfigs changed (e.g. a
        // newly imported one) they are no longer the whole inventory, so project operations
        // that need every cluster stay blocked until a load succeeds.
        if (
          !store.getState().config.statelessClustersUnavailable &&
          !(await statelessInputsUnchanged())
        ) {
          dispatch(setStatelessClustersUnavailable(true));
        }
      })
      .finally(() => {
        pendingStatelessRefresh = undefined;
      });
  }
  return pendingStatelessRefresh;
}

/**
 * Loads the browser-stored clusters into the store.
 *
 * @returns Whether the stored clusters are now loaded; false when a newer change to them made
 *          this result stale.
 */
async function refreshStatelessClusterKubeConfigs(dispatch: any): Promise<boolean> {
  const config = await getStatelessClusterKubeConfigs();

  if (!config || config.length === 0) {
    const statelessClusters = store.getState().config.statelessClusters;
    // Null means not loaded yet, so an empty result is recorded too.
    if (statelessClusters === null || Object.keys(statelessClusters).length > 0) {
      dispatch(setStatelessConfig({ statelessClusters: {} }));
    }
    loadedStatelessInputs = config ?? [];
    return true;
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
      return false;
    }
    const nextState = toStatelessConfigState(parsed);
    const statelessClusters = store.getState().config.statelessClusters;

    if (isEqualClusterConfigs(statelessClusters, nextState.statelessClusters)) {
      dispatch(setStatelessConfig(nextState));
    }
    loadedStatelessInputs = config;
    return true;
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
