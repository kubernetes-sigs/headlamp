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
import {
  beginClusterConnectionContextMutation,
  beginClusterConnectionKubeconfigMutation,
  beginPreparationOwnedKubeconfigMutation,
  completeClusterConnectionContextMutation,
  completeClusterConnectionPreparation,
  completedConnectionNeedsReplacement,
  findStoredKubeconfigInSnapshot,
  getAcceptedStoredKubeconfigs,
  isActivePreparationOwnedKubeconfig,
  isCredentialOnlyKubeconfigReplacement,
  reconcileCompletedKubeconfigImports,
  rememberAcceptedStoredKubeconfigs,
} from '../lib/preparedClusterConnection';
import { hasClusterPreOpenHooks } from '../plugin/clusterPreOpen';
import {
  ConfigState,
  setStatelessClustersUnavailable,
  setStatelessConfig,
  setStatelessConfigError,
} from '../redux/configSlice';
import store from '../redux/stores/store';
import { fingerprintStatelessConfig, fingerprintStatelessConnections } from './configFingerprint';
import { enqueueConfigOperation } from './configOperationQueue';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import { findMatchingContexts } from './findMatchingContexts';
import { getUserIdFromLocalStorage } from './getUserIdFromLocalStorage';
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
export function storeStatelessClusterKubeconfig(
  kubeconfig: string,
  cluster?: string,
  preparationOwned = false
): Promise<void> {
  const mutation = preparationOwned
    ? beginPreparationOwnedKubeconfigMutation(kubeconfig, cluster)
    : beginClusterConnectionKubeconfigMutation(kubeconfig, cluster);
  const operation = new Promise<void>((resolve, reject) => {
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
        try {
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
        } catch (error) {
          db.close();
          reject(error);
        }
      } else {
        console.error('Failed to open IndexedDB');
        reject('Failed to open IndexedDB');
      }
    };

    // The onerror event is fired when the database is opened.
    // This is where you handle errors.
    request.onerror = (event: DatabaseErrorEvent) => handleDataBaseError(event, reject);
  });
  return operation.then(
    () => {
      const committedClusters = mutation.commit();
      if (!hasClusterPreOpenHooks()) {
        for (const committedCluster of committedClusters) {
          completeClusterConnectionPreparation(committedCluster, {
            stored: true,
            kubeconfig,
          });
        }
      }
    },
    error => {
      mutation.rollback();
      throw error;
    }
  );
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
    request.onsuccess = function handleDatabaseSuccess(event: Event) {
      const db = (event.target as IDBOpenDBRequest)?.result;

      if (db) {
        const fail = (error: unknown) => {
          db.close();
          console.error(error);
          reject(error);
        };
        try {
          const transaction = db.transaction(['kubeconfigStore'], 'readonly');
          transaction.oncomplete = () => db.close();
          transaction.onerror = () => fail(transaction.error);
          transaction.onabort = () => fail(new Error('Failed to read IndexedDB'));
          const store = transaction.objectStore('kubeconfigStore');
          const kubeconfigs: string[] = [];

          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = function storeSuccess(event: Event) {
            try {
              const successEvent = event as CursorSuccessEvent;
              const cursor = successEvent.target.result;
              if (cursor) {
                kubeconfigs.push(cursor.value.kubeconfig);
                cursor.continue();
              } else {
                resolve(kubeconfigs);
              }
            } catch (error) {
              fail(error);
            }
          };
          cursorRequest.onerror = (event: Event) => {
            const error = (event as DatabaseErrorEvent).target?.error;
            if (error?.name === 'AbortError' || transaction.error?.name === 'AbortError') {
              fail(new Error('Failed to read IndexedDB'));
            } else {
              handleDataBaseError(event as DatabaseErrorEvent, fail);
            }
          };
        } catch (error) {
          fail(error);
        }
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
    // First try to find the existing kubeconfig
    const existingKubeconfig = await findKubeconfigByClusterName(clusterName, undefined, true);

    if (existingKubeconfig) {
      beginClusterConnectionContextMutation(existingKubeconfig, clusterName);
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
      await storeStatelessClusterKubeconfig(kubeconfig, clusterName, true);
      if (
        !hasClusterPreOpenHooks() ||
        isCredentialOnlyKubeconfigReplacement(existingKubeconfig, kubeconfig)
      ) {
        completeClusterConnectionContextMutation(existingKubeconfig, kubeconfig, clusterName);
      }
    } else if (create) {
      // If not found and create is true, store the new kubeconfig
      await storeStatelessClusterKubeconfig(kubeconfig, clusterName, true);
      if (!hasClusterPreOpenHooks()) {
        completeClusterConnectionPreparation(clusterName, {
          stored: true,
          kubeconfig,
        });
      }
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

// Explicit replacement loads supersede older results; polling joins the current load.
let latestStatelessConfigLoad = 0;
let pendingStatelessConfigLoad: Promise<void> | undefined;

/**
 * Parses the cluster config from the backend and updates the redux store
 * if the present stored config is different from the fetched one.
 * Periodic callers coalesce so a slow load can settle without an unbounded queue.
 * Explicit callers (including Retry) replace an in-flight load by default.
 */
export function fetchStatelessClusterKubeConfigs(
  dispatch: any,
  { coalesce = false }: { coalesce?: boolean } = {}
): Promise<void> {
  if (coalesce && pendingStatelessConfigLoad) return pendingStatelessConfigLoad;
  const load = ++latestStatelessConfigLoad;
  const operation = () => loadStatelessClusterKubeConfigs(dispatch, load);
  const pending = (coalesce ? enqueueConfigOperation(operation) : operation())
    .catch((error: unknown) => {
      console.error('Error getting config:', error);
    })
    .finally(() => {
      if (pendingStatelessConfigLoad === pending) pendingStatelessConfigLoad = undefined;
    });
  pendingStatelessConfigLoad = pending;
  return pending;
}

async function loadStatelessClusterKubeConfigs(dispatch: any, load: number) {
  try {
    const config = await getStatelessClusterKubeConfigs();
    if (load !== latestStatelessConfigLoad) return;

    if (!config || config.length === 0) {
      const fingerprint = fingerprintStatelessConfig(config ?? []);
      const connectionFingerprint = fingerprintStatelessConnections(config ?? []);
      const acceptedConfig = await getStatelessClusterKubeConfigs();
      if (load !== latestStatelessConfigLoad || !_.isEqual(config, acceptedConfig)) return;
      const statelessClusters = store.getState().config.statelessClusters;
      const currentConfig = store.getState().config;
      const nextRevision =
        currentConfig.statelessConfigConnectionFingerprint !== connectionFingerprint
          ? (currentConfig.statelessConfigRevision ?? 0) + 1
          : currentConfig.statelessConfigRevision ?? 0;
      rememberAcceptedStoredKubeconfigs(nextRevision, acceptedConfig);
      if (
        statelessClusters === null ||
        Object.keys(statelessClusters).length > 0 ||
        store.getState().config.statelessConfigFingerprint !== fingerprint ||
        !store.getState().config.statelessConfigLoaded
      ) {
        dispatch(
          setStatelessConfig({
            statelessClusters: {},
            statelessConfigFingerprint: fingerprint,
            statelessConfigConnectionFingerprint: connectionFingerprint,
          })
        );
      }
      if (store.getState().config.statelessConfigError) {
        dispatch(setStatelessConfigError(null));
      }
      if (store.getState().config.statelessClustersUnavailable) {
        dispatch(setStatelessClustersUnavailable(false));
      }
      return;
    }

    const headers = addBackstageAuthHeaders(JSON_HEADERS);
    const clusterReq = {
      kubeconfigs: config,
    };

    const parsed = (await request(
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
    )) as ParsedConfig;
    const acceptedConfig = await getStatelessClusterKubeConfigs();
    if (load !== latestStatelessConfigLoad || !_.isEqual(config, acceptedConfig)) return;
    const fingerprint = fingerprintStatelessConfig(acceptedConfig);
    const connectionFingerprint = fingerprintStatelessConnections(acceptedConfig);
    const finalConfig = await getStatelessClusterKubeConfigs();
    if (load !== latestStatelessConfigLoad || !_.isEqual(acceptedConfig, finalConfig)) return;
    const nextState = toStatelessConfigState(parsed);
    const statelessClusters = store.getState().config.statelessClusters;
    const currentConfig = store.getState().config;
    const externalCredentialRefresh =
      hasClusterPreOpenHooks() &&
      currentConfig.statelessConfigFingerprint !== fingerprint &&
      currentConfig.statelessConfigConnectionFingerprint === connectionFingerprint &&
      Object.keys(nextState.statelessClusters).some(cluster => {
        const kubeconfig = findStoredKubeconfigInSnapshot(cluster, finalConfig);
        return !!kubeconfig && completedConnectionNeedsReplacement(cluster, kubeconfig);
      });
    const snapshotChanged =
      currentConfig.statelessConfigFingerprint !== fingerprint ||
      currentConfig.statelessConfigConnectionFingerprint !== connectionFingerprint;
    const preparationOwnedUpdate =
      snapshotChanged &&
      Object.keys(nextState.statelessClusters).some(cluster => {
        const kubeconfig = findStoredKubeconfigInSnapshot(cluster, finalConfig);
        return !!kubeconfig && isActivePreparationOwnedKubeconfig(cluster, kubeconfig);
      });
    const previousSnapshot = preparationOwnedUpdate
      ? getAcceptedStoredKubeconfigs(currentConfig.statelessConfigRevision ?? 0)
      : [];
    const unrelatedConnectionUpdate =
      preparationOwnedUpdate &&
      Object.keys(nextState.statelessClusters).some(cluster => {
        const previousKubeconfig = findStoredKubeconfigInSnapshot(cluster, previousSnapshot);
        const kubeconfig = findStoredKubeconfigInSnapshot(cluster, finalConfig);
        return (
          kubeconfig !== previousKubeconfig &&
          !!kubeconfig &&
          !isActivePreparationOwnedKubeconfig(cluster, kubeconfig)
        );
      });
    const preservePreparationRevision = preparationOwnedUpdate && !unrelatedConnectionUpdate;
    const nextRevision =
      !preservePreparationRevision &&
      (currentConfig.statelessConfigConnectionFingerprint !== connectionFingerprint ||
        externalCredentialRefresh)
        ? (currentConfig.statelessConfigRevision ?? 0) + 1
        : currentConfig.statelessConfigRevision ?? 0;
    rememberAcceptedStoredKubeconfigs(nextRevision, finalConfig);
    reconcileCompletedKubeconfigImports();
    if (
      isEqualClusterConfigs(statelessClusters, nextState.statelessClusters) ||
      store.getState().config.statelessConfigFingerprint !== fingerprint ||
      !store.getState().config.statelessConfigLoaded
    ) {
      dispatch(
        setStatelessConfig({
          ...nextState,
          statelessConfigFingerprint: fingerprint,
          statelessConfigConnectionFingerprint: connectionFingerprint,
          advanceStatelessConfigRevision: externalCredentialRefresh && !preservePreparationRevision,
          preserveStatelessConfigRevision: preservePreparationRevision,
        })
      );
    }
    if (store.getState().config.statelessConfigError) {
      dispatch(setStatelessConfigError(null));
    }
    if (store.getState().config.statelessClustersUnavailable) {
      dispatch(setStatelessClustersUnavailable(false));
    }
  } catch (error) {
    if (load !== latestStatelessConfigLoad) return;
    console.error('Error getting stateless config:', error);
    dispatch(
      setStatelessConfigError(
        error instanceof Error && error.message ? error.message : 'Error getting stateless config'
      )
    );
    dispatch(setStatelessClustersUnavailable(true));
    throw error;
  }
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

export { findMatchingContexts };

export default exportFunctions;
