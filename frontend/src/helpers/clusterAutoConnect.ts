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

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { request } from '../lib/k8s/api/v1/clusterRequests';
import { refetchClusterQueries } from '../lib/queryClient';
import { getRecentClusters, setRecentCluster } from './recentClusters';

export type AutoConnectPolicy = 'none' | 'recent' | 'all';

const settingsStorageKey = 'settings';

/**
 * Reads the configured cluster auto-connect policy from stored settings.
 * Defaults to 'none' so Headlamp only connects to clusters the user opens.
 */
export function getAutoConnectPolicy(): AutoConnectPolicy {
  try {
    const raw = localStorage.getItem(settingsStorageKey);
    if (!raw) {
      return 'none';
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed?.autoConnectPolicy === 'none' ||
      parsed?.autoConnectPolicy === 'recent' ||
      parsed?.autoConnectPolicy === 'all'
    ) {
      return parsed.autoConnectPolicy;
    }
  } catch {
    // Ignore invalid JSON in localStorage.
  }
  return 'none';
}

/**
 * Persists the cluster auto-connect policy to stored settings.
 */
export function setAutoConnectPolicy(policy: AutoConnectPolicy) {
  try {
    const raw = localStorage.getItem(settingsStorageKey);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const next =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ...parsed, autoConnectPolicy: policy }
        : { autoConnectPolicy: policy };
    localStorage.setItem(settingsStorageKey, JSON.stringify(next));
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Returns the subset of the given cluster names that may be auto-connected to
 * according to the active policy ('none', 'recent', or 'all').
 */
export function getAutoConnectClusterNames(
  clusterNames: string[],
  policy: AutoConnectPolicy = getAutoConnectPolicy()
): string[] {
  if (policy === 'none') {
    return [];
  }
  if (policy === 'all') {
    return [...clusterNames];
  }
  const recentClusters = new Set(getRecentClusters());
  return clusterNames.filter(name => recentClusters.has(name));
}

const sessionConnectedStorageKey = 'session_connected_clusters';
const sessionDisconnectedStorageKey = 'session_disconnected_clusters';
const connectionListeners = new Set<() => void>();
const sessionFallback = new Map<string, string[]>();
const pendingDisconnects = new Map<string, Promise<void>>();
const disconnectErrors = new Map<string, string>();
const connectionAborters = new Map<string, AbortController>();
const connectionRevisions = new Map<string, number>();
let connectionRevision = 0;

function readSessionList(key: string): string[] {
  if (sessionFallback.has(key)) {
    return sessionFallback.get(key) ?? [];
  }

  try {
    const stored = JSON.parse(sessionStorage.getItem(key) || '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return sessionFallback.get(key) ?? [];
  }
}

function writeSessionSet(key: string, items: Set<string>) {
  try {
    sessionStorage.setItem(key, JSON.stringify([...items]));
    sessionFallback.delete(key);
  } catch {
    // sessionStorage unavailable (e.g. private browsing with strict settings).
    sessionFallback.set(key, [...items]);
  }
}

function getSessionConnectedClusters(): string[] {
  return readSessionList(sessionConnectedStorageKey);
}

function getSessionDisconnectedClusters(): Set<string> {
  return new Set(readSessionList(sessionDisconnectedStorageKey));
}

function addSessionConnectedCluster(clusterName: string) {
  const connected = new Set(getSessionConnectedClusters());
  const wasConnected = connected.has(clusterName);
  connected.add(clusterName);
  writeSessionSet(sessionConnectedStorageKey, connected);

  const disconnected = getSessionDisconnectedClusters();
  const wasDisconnected = disconnected.delete(clusterName);
  if (wasDisconnected) {
    writeSessionSet(sessionDisconnectedStorageKey, disconnected);
  }

  return !wasConnected || wasDisconnected;
}

function removeSessionConnectedCluster(clusterName: string) {
  const connected = new Set(getSessionConnectedClusters());
  if (connected.delete(clusterName)) {
    writeSessionSet(sessionConnectedStorageKey, connected);
  }

  const disconnected = getSessionDisconnectedClusters();
  disconnected.add(clusterName);
  writeSessionSet(sessionDisconnectedStorageKey, disconnected);
}

function notifyConnectionListeners(clusterNames?: string | string[]) {
  connectionRevision++;
  if (clusterNames !== undefined) {
    for (const clusterName of typeof clusterNames === 'string' ? [clusterNames] : clusterNames) {
      connectionRevisions.set(clusterName, (connectionRevisions.get(clusterName) ?? 0) + 1);
    }
  }
  connectionListeners.forEach(listener => listener());
}

function subscribeToConnections(listener: () => void) {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

function getConnectionRevision(clusterNames?: string | string[]) {
  if (clusterNames === undefined) {
    return connectionRevision;
  }

  const names = typeof clusterNames === 'string' ? [clusterNames] : clusterNames;
  return names
    .map(clusterName => `${clusterName}:${connectionRevisions.get(clusterName) ?? 0}`)
    .join('|');
}

export function useClusterConnectionRevision(clusterNames?: string | string[]) {
  const getSnapshot = () => getConnectionRevision(clusterNames);
  return useSyncExternalStore(subscribeToConnections, getSnapshot, getSnapshot);
}

function persistPolicyConnections(clusterNames: string[]): string[] {
  const disconnected = getSessionDisconnectedClusters();
  const changed: string[] = [];

  for (const clusterName of clusterNames) {
    if (!disconnected.has(clusterName) && addSessionConnectedCluster(clusterName)) {
      changed.push(clusterName);
    }
  }

  return changed;
}

export function connectCluster(clusterName: string): Promise<void> {
  const connect = () => {
    const reconnecting = connectionAborters.get(clusterName)?.signal.aborted === true;
    if (reconnecting) {
      connectionAborters.delete(clusterName);
    }

    setRecentCluster(clusterName);
    const clearedError = disconnectErrors.delete(clusterName);
    if (addSessionConnectedCluster(clusterName) || clearedError) {
      notifyConnectionListeners(clusterName);
    }
    if (reconnecting) {
      refetchClusterQueries(clusterName);
    }
  };
  const teardown = pendingDisconnects.get(clusterName);
  if (teardown) {
    return teardown.then(connect);
  }

  connect();

  return Promise.resolve();
}

export function isClusterTeardownPending(clusterName: string) {
  return pendingDisconnects.has(clusterName);
}

export function getClusterConnectionSignal(clusterName: string): AbortSignal {
  let controller = connectionAborters.get(clusterName);
  if (!controller) {
    controller = new AbortController();
    if (getSessionDisconnectedClusters().has(clusterName)) {
      controller.abort();
    }
    connectionAborters.set(clusterName, controller);
  }

  return controller.signal;
}

export function disconnectCluster(clusterName: string) {
  if (pendingDisconnects.has(clusterName)) {
    return;
  }

  let controller = connectionAborters.get(clusterName);
  if (!controller) {
    controller = new AbortController();
    connectionAborters.set(clusterName, controller);
  }
  controller.abort();
  disconnectErrors.delete(clusterName);
  removeSessionConnectedCluster(clusterName);
  const teardown = request('/connection', { method: 'DELETE', cluster: clusterName }, false, false)
    .catch(error => {
      const message =
        error instanceof Error
          ? `Failed to disconnect: ${error.message}`
          : `Failed to disconnect cluster "${clusterName}".`;
      disconnectErrors.set(clusterName, message);
      console.warn(message);
    })
    .then(() => undefined)
    .finally(() => {
      pendingDisconnects.delete(clusterName);
      notifyConnectionListeners(clusterName);
    });
  pendingDisconnects.set(clusterName, teardown);
  notifyConnectionListeners(clusterName);
}

/**
 * Hook that tracks which clusters to connect to during this session.
 *
 * The connected set combines the configured policy ('none' by default) with
 * clusters connected on demand this session, minus any clusters explicitly
 * disconnected via disconnect().
 */
export function useAutoConnectClusters(
  availableClusterNames: string[],
  policy: AutoConnectPolicy = getAutoConnectPolicy()
) {
  const currentConnectionRevision = useSyncExternalStore(
    subscribeToConnections,
    getConnectionRevision,
    getConnectionRevision
  );

  useEffect(() => {
    const policyConnections = getAutoConnectClusterNames(availableClusterNames, policy);
    const changedClusters = persistPolicyConnections(policyConnections);
    if (changedClusters.length > 0) {
      notifyConnectionListeners(changedClusters);
    }
  }, [availableClusterNames, policy]);

  const connectedClusters = useMemo(() => {
    void currentConnectionRevision;
    const disconnected = getSessionDisconnectedClusters();
    const initial = new Set([
      ...getAutoConnectClusterNames(availableClusterNames, policy),
      ...getSessionConnectedClusters(),
    ]);
    disconnected.forEach(name => initial.delete(name));
    return initial;
  }, [availableClusterNames, policy, currentConnectionRevision]);

  const displayConnectedClusters = useMemo(() => {
    void currentConnectionRevision;

    return new Set([
      ...connectedClusters,
      ...pendingDisconnects.keys(),
      ...disconnectErrors.keys(),
    ]);
  }, [connectedClusters, currentConnectionRevision]);

  const disconnectErrorMap = useMemo(() => {
    void currentConnectionRevision;
    return new Map(disconnectErrors);
  }, [currentConnectionRevision]);

  const connect = useCallback((clusterName: string) => {
    void connectCluster(clusterName);
  }, []);
  const connectAndWait = useCallback((clusterName: string) => connectCluster(clusterName), []);

  const disconnect = useCallback((clusterName: string) => disconnectCluster(clusterName), []);

  return {
    connect,
    connectAndWait,
    disconnect,
    connectedClusters,
    displayConnectedClusters,
    disconnectErrors: disconnectErrorMap,
  };
}
