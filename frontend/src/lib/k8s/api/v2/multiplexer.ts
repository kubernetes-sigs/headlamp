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

import { useCallback, useEffect, useMemo } from 'react';
import {
  getHeadlampAPIHeaders,
  getHeadlampWebSocketProtocol,
} from '../../../../helpers/getHeadlampAPIHeaders';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  isCredentialOnlyKubeconfigReplacement,
  resolveClusterRequestKubeconfig,
} from '../../../preparedClusterConnection';
import { usesDiscoveryServerContext } from '../../discoveryOrigin';
import {
  BACKEND_CONNECTION_PROTOCOL,
  ensureClusterConnectionCapability,
} from './connectionCapability';
import { clusterFetch } from './fetch';
import { getBaseWsUrl } from './webSocket';

export const MULTIPLEXER_PROTOCOL = 'headlamp.multiplexer.k8s.io';
const MULTIPLEXER_WATCH_PROTOCOL = 'headlamp.multiplexer.v2.k8s.io';
const WATCH_REQUEST_TIMEOUT = 60_000;
const WATCH_ACK_TIMEOUT_CLOSE_CODE = 4000;
const MAX_WATCH_RECOVERIES = 3;
const multiplexerAuthBootstraps = new Map<string, Promise<boolean>>();
const multiplexerCookieBootstraps = new Set<string>();
/**
 * Per-cluster count of reconnect hints from the backend. The backend sends
 * `X-Headlamp-Multiplexer-Reconnect: true` after clearing a multiplexer owner
 * cookie that named an expired stateless connection. A socket whose handshake
 * saw a lower count authenticated with that stale cookie, so subscribe()
 * reconnects it before subscribing again.
 */
const multiplexerAuthGenerations = new Map<string, number>();
const multiplexerCredentialVersions = new Map<string, number>();
let allMultiplexerCredentialVersion = 0;

function multiplexerCredentialVersion(cluster: string): string {
  return `${allMultiplexerCredentialVersion}:${multiplexerCredentialVersions.get(cluster) ?? 0}`;
}

function matchesSubscriptionRoute(
  frame: { userId?: string; serverContext?: boolean },
  subscription: { userId: string; serverContext?: boolean }
): boolean {
  // Older frames can omit routing fields; never apply a supplied identity to a different route.
  if (typeof frame.userId === 'string' && frame.userId !== subscription.userId) return false;
  if (
    typeof frame.serverContext === 'boolean' &&
    frame.serverContext !== !!subscription.serverContext
  )
    return false;
  return true;
}

/**
 * Returns the routing ID a multiplexer subscription to cluster is sent with: none for a
 * discovery server context, the cluster's connection capability for a browser kubeconfig,
 * the backend connection marker on a shared cookie connection, or else the user's ID.
 *
 * @param cluster - The cluster subscribed to.
 * @param sharedConnection - Whether the socket carries the stateless owner cookie.
 * @returns The routing ID, and the kubeconfig it was derived from, if any.
 */
export async function multiplexerSubscriptionUserID(
  cluster: string,
  sharedConnection: boolean
): Promise<{ userId: string; kubeconfig: string | null }> {
  if (usesDiscoveryServerContext(cluster)) return { userId: '', kubeconfig: null };
  const kubeconfig = await resolveClusterRequestKubeconfig(cluster);
  if (usesDiscoveryServerContext(cluster)) return { userId: '', kubeconfig: null };
  if (kubeconfig !== null) {
    const capability = await ensureClusterConnectionCapability(cluster, kubeconfig);
    if (usesDiscoveryServerContext(cluster)) return { userId: '', kubeconfig: null };
    return { userId: capability || getUserIdFromLocalStorage() || '', kubeconfig };
  }
  return {
    userId: sharedConnection ? BACKEND_CONNECTION_PROTOCOL : getUserIdFromLocalStorage() || '',
    kubeconfig,
  };
}

/**
 * Asks the backend how the multiplexer socket for a cluster authenticates,
 * sharing one request per cluster. A reconnect hint bumps the cluster's auth
 * generation (see multiplexerAuthGenerations), and a credential change during
 * the request restarts it.
 *
 * @param cluster - The cluster whose multiplexer auth to bootstrap.
 * @returns Whether the socket must carry the stateless owner cookie.
 */
export function bootstrapMultiplexerAuth(cluster: string): Promise<boolean> {
  const existing = multiplexerAuthBootstraps.get(cluster);
  if (existing) return existing;
  const credentialVersion = multiplexerCredentialVersion(cluster);

  const bootstrap = clusterFetch('multiplexer-auth', {
    cluster,
    method: 'POST',
    headers: getHeadlampAPIHeaders(),
  }).then(
    response => {
      if (credentialVersion === multiplexerCredentialVersion(cluster)) {
        // The backend cleared a stale owner cookie. Bump the generation so
        // sockets that handshook with that cookie reconnect without it.
        if (response.headers?.get('X-Headlamp-Multiplexer-Reconnect') === 'true') {
          multiplexerAuthGenerations.set(
            cluster,
            (multiplexerAuthGenerations.get(cluster) ?? 0) + 1
          );
        }

        const usesCookie = response.headers?.get('X-Headlamp-Multiplexer-Auth') === 'cookie';
        if (usesCookie) multiplexerCookieBootstraps.add(cluster);
        else multiplexerCookieBootstraps.delete(cluster);
        return usesCookie;
      }
      if (multiplexerAuthBootstraps.get(cluster) === bootstrap) {
        multiplexerAuthBootstraps.delete(cluster);
      }
      return bootstrapMultiplexerAuth(cluster);
    },
    error => {
      if (multiplexerAuthBootstraps.get(cluster) === bootstrap) {
        multiplexerAuthBootstraps.delete(cluster);
      }
      throw error;
    }
  );
  multiplexerAuthBootstraps.set(cluster, bootstrap);
  return bootstrap;
}

async function refreshMultiplexerAuth(clusters: Iterable<string>): Promise<void> {
  await Promise.all(
    [...new Set(clusters)].map(cluster => {
      multiplexerAuthBootstraps.delete(cluster);
      return bootstrapMultiplexerAuth(cluster);
    })
  );
}

/** Clears all cached multiplexer auth state. For tests only. */
export function resetMultiplexerAuthForTesting(): void {
  multiplexerAuthBootstraps.clear();
  multiplexerCookieBootstraps.clear();
  multiplexerAuthGenerations.clear();
  multiplexerCredentialVersions.clear();
  allMultiplexerCredentialVersion = 0;
}

/**
 * WebSocket manager to handle connections across the application.
 * Provides a singleton-like interface for managing WebSocket connections,
 * subscriptions, and message handling. Implements connection multiplexing
 * to optimize network usage.
 *
 * @param isolated - Whether the manager serves a single owner and closes its
 *   socket once its last subscription ends.
 * @param budget - Overload recovery budget, shared with earlier managers of
 *   the same owner.
 * @param isCurrent - Reports whether this manager is still the owner's
 *   current one; stale managers neither recover watches nor spend the budget.
 * @returns A new manager.
 */
const createWebSocketManager = (
  isolated = false,
  budget = { recoveries: 0 },
  isCurrent = () => true
) => ({
  /** Current WebSocket connection instance */
  socketMultiplexer: null as WebSocket | null,

  /** Flag to track if a connection attempt is in progress */
  connecting: false,
  connectionPromise: null as Promise<WebSocket> | null,
  connectionGeneration: 0,

  /** Flag to track if we're reconnecting after a disconnect */
  isReconnecting: false,

  /** Map of message handlers for each subscription path */
  listeners: new Map<string, Set<(data: any) => void>>(),

  /** Map of error handlers for each subscription path */
  errorListeners: new Map<string, Set<(err: Error) => void>>(),

  /** Set of paths that have received a COMPLETE message */
  completedPaths: new Set<string>(),

  /** Map of active WebSocket subscriptions with their details */
  activeSubscriptions: new Map<
    string,
    {
      clusterId: string;
      path: string;
      query: string;
      userId: string;
      serverContext?: boolean;
      connectionGeneration?: number;
      generation: number;
      resourceVersion?: string;
      kubeconfig?: string | null;
      endpointChanged?: boolean;
      snapshotRouteChanged?: boolean;
      needsSnapshot?: boolean;
      missedUpdate?: boolean;
      readyListeners: Set<() => void>;
    }
  >(),
  staleCredentialClusters: new Set<string>(),
  socketCookieClusters: new Set<string>(),
  connectionCookieClusters: new Set<string>(),
  /** Auth generations per cluster when the open socket's handshake started. */
  socketAuthGenerations: new Map<string, number>(),
  /** Auth generations per cluster for the connection attempt in progress. */
  connectionAuthGenerations: new Map<string, number>(),

  /** Only known watch callers opt in; arbitrary/exec subscriptions never retry here. */
  retryableWatches: new Set<string>(),
  pendingWatchRetries: new Set<string>(),
  connectedRoutes: new Set<string>(),
  pendingWatchRequests: new Map<string, WebSocketMessage>(),
  inFlightWatchRequest: null as {
    key: string;
    requestId: string;
    socket: WebSocket;
    generation: number;
    message: WebSocketMessage;
  } | null,
  watchRequestTimeout: null as ReturnType<typeof setTimeout> | null,
  subscriptionSequence: 0,
  requestSequence: 0,
  lastCredentialChangeIds: new Map<string, number>(),
  pendingCredentialReconnect: null as { cluster?: string } | null,
  get overloadRecoveries() {
    return budget.recoveries;
  },
  set overloadRecoveries(value: number) {
    if (isCurrent()) budget.recoveries = value;
  },
  watchRecoveryTimer: null as ReturnType<typeof setTimeout> | null,
  legacyWatchHealthTimer: null as ReturnType<typeof setTimeout> | null,

  /** Map to track pending unsubscribe operations for debouncing */
  pendingUnsubscribes: new Map<string, NodeJS.Timeout>(),

  /**
   * Creates a unique key for identifying WebSocket subscriptions
   * @param clusterId - Cluster identifier
   * @param path - API resource path
   * @param query - Query parameters
   * @returns Unique subscription key
   */
  createKey(clusterId: string, path: string, query: string): string {
    return `${clusterId}:${path}:${query}`;
  },

  /**
   * Establishes or returns an existing WebSocket connection.
   *
   * Concurrent subscribers share one connection promise, without polling timers.
   *
   * @returns Promise resolving to WebSocket connection
   */
  async connect(): Promise<WebSocket> {
    // Return existing connection if available
    if (this.socketMultiplexer?.readyState === WebSocket.OPEN) {
      return this.socketMultiplexer;
    }

    // Wait for existing connection attempt if in progress
    if (this.connectionPromise) {
      return this.connectionPromise;
    }

    if (this.socketMultiplexer) {
      this.handleWebSocketClose();
    }
    const generation = ++this.connectionGeneration;
    this.connectionCookieClusters = new Set(multiplexerCookieBootstraps);
    this.connectionAuthGenerations = new Map(multiplexerAuthGenerations);
    this.connecting = true;
    const wsUrl = `${getBaseWsUrl()}${MULTIPLEXER_ENDPOINT}`;

    const connection = new Promise<WebSocket>((resolve, reject) => {
      let socket: WebSocket;
      let opened = false;
      try {
        const backendTokenProtocol = getHeadlampWebSocketProtocol();
        const protocols = [MULTIPLEXER_WATCH_PROTOCOL, MULTIPLEXER_PROTOCOL];
        if (backendTokenProtocol) protocols.push(backendTokenProtocol);
        socket = new WebSocket(wsUrl, protocols);
      } catch (e) {
        this.connecting = false;
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }

      socket.onopen = () => {
        if (generation !== this.connectionGeneration) {
          socket.close();
          reject(new Error('WebSocket connection superseded'));
          return;
        }
        opened = true;
        this.cancelWatchRecovery();
        this.socketMultiplexer = socket;
        this.socketCookieClusters = new Set(this.connectionCookieClusters);
        this.socketAuthGenerations = new Map(this.connectionAuthGenerations);
        this.connecting = false;
        this.staleCredentialClusters.clear();
        const pendingCredentialReconnect = this.pendingCredentialReconnect;
        this.pendingCredentialReconnect = null;

        // Only resubscribe if we're reconnecting after a disconnect
        if (this.isReconnecting) {
          this.resubscribeAll(socket);
        }
        this.isReconnecting = false;

        resolve(socket);
        if (pendingCredentialReconnect) {
          queueMicrotask(() => this.reconnectForCredentials(pendingCredentialReconnect.cluster));
        }
      };

      socket.onmessage = event => {
        if (generation === this.connectionGeneration) this.handleWebSocketMessage(event);
      };

      socket.onerror = event => {
        if (generation !== this.connectionGeneration) return;
        this.connecting = false;
        console.error('WebSocket error:', event);
        reject(new Error('WebSocket connection failed'));
      };

      socket.onclose = event => {
        if (!opened) reject(new Error('WebSocket closed before opening'));
        if (generation !== this.connectionGeneration) return;
        this.handleWebSocketClose(event);
      };
    });
    this.connectionPromise = connection;
    const clear = () => {
      if (this.connectionPromise === connection) this.connectionPromise = null;
    };
    void connection.then(clear, clear);
    return connection;
  },

  /**
   * Resubscribes all active subscriptions to a new socket
   * @param socket - WebSocket connection to subscribe to
   */
  resubscribeAll(socket: WebSocket): void {
    this.activeSubscriptions.forEach((subscription, key) => {
      if (!this.retryableWatches.has(key) || !this.listeners.has(key)) return;
      const { clusterId, path, query, userId, serverContext } = subscription;
      if (
        !!serverContext !== usesDiscoveryServerContext(clusterId) ||
        subscription.endpointChanged ||
        (subscription.resourceVersion &&
          subscription.resourceVersion !== new URLSearchParams(query).get('resourceVersion'))
      ) {
        // The new backend session cannot resume its previous cursor.
        this.requestWatchSnapshot(key, subscription);
        return;
      }
      const requestMsg: WebSocketMessage = {
        clusterId,
        path,
        query,
        userId,
        serverContext,
        type: 'REQUEST',
      };
      this.sendSubscriptionRequest(key, socket, requestMsg);
    });
  },

  /** Reopen a suspended watch on a new socket after a LIST confirms its opening cursor. */
  resumeWatchAfterSnapshot(clusterId: string, path: string, query: string): void {
    const key = this.createKey(clusterId, path, query);
    const subscription = this.activeSubscriptions.get(key);
    if (
      !subscription?.needsSnapshot ||
      subscription.connectionGeneration === this.connectionGeneration ||
      !this.retryableWatches.has(key)
    ) {
      return;
    }
    subscription.needsSnapshot = false;
    subscription.missedUpdate = false;
    subscription.endpointChanged = false;
    subscription.snapshotRouteChanged = false;
    subscription.resourceVersion = undefined;
    subscription.serverContext = usesDiscoveryServerContext(clusterId) || undefined;
    if (subscription.serverContext) subscription.userId = '';
    const socket = this.socketMultiplexer;
    if (socket?.readyState === WebSocket.OPEN) {
      this.sendSubscriptionRequest(key, socket, {
        clusterId,
        path,
        query,
        userId: subscription.userId,
        serverContext: subscription.serverContext,
        type: 'REQUEST',
      });
    }
  },

  async refreshSubscriptionUserIDs(): Promise<void> {
    const clusters = [
      ...new Set([...this.activeSubscriptions.values()].map(value => value.clusterId)),
    ];
    const userIDs = new Map(
      await Promise.all(
        clusters.map(
          async cluster =>
            [
              cluster,
              await multiplexerSubscriptionUserID(
                cluster,
                multiplexerCookieBootstraps.has(cluster)
              ),
            ] as const
        )
      )
    );
    for (const subscription of this.activeSubscriptions.values()) {
      const route = userIDs.get(subscription.clusterId);
      if (!route) continue;
      const serverContext = usesDiscoveryServerContext(subscription.clusterId) || undefined;
      if (!!subscription.serverContext !== !!serverContext) {
        subscription.endpointChanged = true;
        subscription.snapshotRouteChanged = true;
      }
      if (
        subscription.kubeconfig !== undefined &&
        subscription.kubeconfig !== route.kubeconfig &&
        (subscription.kubeconfig === null ||
          route.kubeconfig === null ||
          !isCredentialOnlyKubeconfigReplacement(subscription.kubeconfig, route.kubeconfig))
      ) {
        subscription.endpointChanged = true;
      }
      subscription.kubeconfig = route.kubeconfig;
      subscription.userId = route.userId;
      subscription.serverContext = serverContext;
    }
  },

  requestWatchSnapshot(
    key: string,
    subscription: {
      clusterId: string;
      path: string;
      query: string;
      needsSnapshot?: boolean;
    }
  ): void {
    subscription.needsSnapshot = true;
    this.connectedRoutes.delete(key);
    const { clusterId, path, query } = subscription;
    this.handleWebSocketMessage(
      new MessageEvent('message', {
        data: JSON.stringify({
          clusterId,
          path,
          query,
          type: 'DATA',
          data: JSON.stringify({
            type: 'ERROR',
            object: {
              kind: 'Status',
              apiVersion: 'v1',
              metadata: {},
              code: 410,
            },
          }),
        }),
      }),
      true
    );
  },

  /**
   * Subscribe to WebSocket updates for a specific resource
   * @param clusterId - Cluster identifier
   * @param path - API resource path
   * @param query - Query parameters
   * @param onMessage - Callback for handling incoming messages
   * @param onError - Callback for handling errors
   * @param options - Enables reconnect retries only for known watch subscriptions.
   * @returns Promise resolving to cleanup function
   */
  async subscribe(
    clusterId: string,
    path: string,
    query: string,
    onMessage: (data: any) => void,
    onError?: (err: Error) => void,
    options: { retryWatch?: boolean; onReady?: () => void; signal?: AbortSignal } = {}
  ): Promise<() => void> {
    const { signal } = options;
    if (signal?.aborted) return () => {};
    const usesCookie = await bootstrapMultiplexerAuth(clusterId);
    if (signal?.aborted) return () => {};
    const { userId, kubeconfig } = await multiplexerSubscriptionUserID(clusterId, usesCookie);
    if (signal?.aborted) return () => {};
    const listener = (data: any) => onMessage(data);
    const errorListener = onError ? (error: Error) => onError(error) : undefined;
    const readyListener = options.onReady ? () => options.onReady?.() : undefined;
    const authGeneration = multiplexerAuthGenerations.get(clusterId) ?? 0;
    const handshakeAuthGeneration =
      this.socketMultiplexer?.readyState === WebSocket.OPEN
        ? this.socketAuthGenerations.get(clusterId) ?? 0
        : this.connectionAuthGenerations.get(clusterId) ?? 0;
    const reconnectRequired = authGeneration > handshakeAuthGeneration;
    const handshakeHasCookie =
      this.socketMultiplexer?.readyState === WebSocket.OPEN
        ? this.socketCookieClusters.has(clusterId)
        : this.connectionPromise
        ? this.connectionCookieClusters.has(clusterId)
        : true;
    if (
      (reconnectRequired || (usesCookie && !handshakeHasCookie)) &&
      (this.socketMultiplexer || this.connectionPromise)
    ) {
      this.reconnectForCredentials(clusterId);
    }
    if (
      this.staleCredentialClusters.delete(clusterId) &&
      (this.socketMultiplexer || this.connectionPromise)
    ) {
      this.reconnectForCredentials(clusterId);
    }
    const key = this.createKey(clusterId, path, query);
    const serverContext = usesDiscoveryServerContext(clusterId) || undefined;
    const previous = this.activeSubscriptions.get(key);
    if (
      previous?.kubeconfig !== undefined &&
      previous.kubeconfig !== kubeconfig &&
      (previous.kubeconfig === null ||
        kubeconfig === null ||
        !isCredentialOnlyKubeconfigReplacement(previous.kubeconfig, kubeconfig))
    ) {
      previous.endpointChanged = true;
    }
    // Keep a live transport's routing fields until CLOSE, and preserve a pending
    // reconnect snapshot fence while active listeners are still waiting on it.
    const reuse =
      previous &&
      (previous.snapshotRouteChanged && previous.needsSnapshot && !this.listeners.has(key)
        ? false
        : previous.serverContext === serverContext ||
          previous.connectionGeneration === this.connectionGeneration ||
          (previous.needsSnapshot && this.listeners.has(key)));
    const subscription = reuse
      ? previous
      : {
          clusterId,
          path,
          query,
          userId: serverContext ? '' : userId,
          serverContext,
          kubeconfig,
          generation: ++this.subscriptionSequence,
          missedUpdate: false,
          readyListeners: previous?.readyListeners ?? new Set<() => void>(),
        };
    if (
      previous &&
      (previous.userId !== (serverContext ? '' : userId) ||
        previous.serverContext !== serverContext) &&
      previous.connectionGeneration === this.connectionGeneration &&
      this.socketMultiplexer?.readyState === WebSocket.OPEN
    ) {
      this.socketMultiplexer.send(
        JSON.stringify({
          clusterId,
          path,
          query,
          userId: previous.userId,
          serverContext: previous.serverContext,
          type: 'CLOSE',
        })
      );
      this.connectedRoutes.delete(key);
      this.completedPaths.delete(key);
      this.pendingWatchRequests.delete(key);
      if (this.inFlightWatchRequest?.key === key) {
        if (this.watchRequestTimeout) clearTimeout(this.watchRequestTimeout);
        this.watchRequestTimeout = null;
        this.inFlightWatchRequest = null;
      }
      previous.generation = ++this.subscriptionSequence;
    }
    subscription.userId = serverContext ? '' : userId;
    subscription.serverContext = serverContext;
    subscription.kubeconfig = kubeconfig;
    const pendingUnsubscribe = this.pendingUnsubscribes.get(key);
    if (pendingUnsubscribe) {
      clearTimeout(pendingUnsubscribe);
      this.pendingUnsubscribes.delete(key);
    }
    const watch = new URLSearchParams(query).get('watch');
    if (options.retryWatch && (watch === 'true' || watch === '1')) {
      this.retryableWatches.add(key);
    }

    // Add to active subscriptions
    this.activeSubscriptions.set(key, subscription);

    // Add message listener
    const listeners = this.listeners.get(key) || new Set();
    listeners.add(listener);
    this.listeners.set(key, listeners);

    // Add error listener if provided
    if (errorListener) {
      const errListeners = this.errorListeners.get(key) || new Set();
      errListeners.add(errorListener);
      this.errorListeners.set(key, errListeners);
    }

    if (readyListener) subscription.readyListeners.add(readyListener);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      signal?.removeEventListener('abort', cleanup);
      if (readyListener) subscription.readyListeners.delete(readyListener);
      this.unsubscribe(key, clusterId, path, query, listener, errorListener);
    };
    signal?.addEventListener('abort', cleanup, { once: true });

    if (
      (subscription.missedUpdate || subscription.needsSnapshot) &&
      this.retryableWatches.has(key)
    ) {
      subscription.missedUpdate = false;
      this.requestWatchSnapshot(key, subscription);
      return cleanup;
    }

    // Establish connection and send REQUEST
    const socket = await this.connect().catch(error => {
      cleanup();
      throw error;
    });
    if (signal?.aborted) {
      cleanup();
      return cleanup;
    }
    if (this.activeSubscriptions.get(key) !== subscription) return cleanup;
    if (this.retryableWatches.has(key) && this.connectedRoutes.has(key)) {
      readyListener?.();
      return cleanup;
    }
    const requestMsg: WebSocketMessage = {
      clusterId,
      path,
      query,
      userId: subscription.userId,
      serverContext: subscription.serverContext,
      type: 'REQUEST',
    };
    this.sendSubscriptionRequest(key, socket, requestMsg);

    // Return cleanup function
    return cleanup;
  },

  /**
   * Unsubscribes from WebSocket updates with debouncing to prevent rapid subscribe/unsubscribe cycles.
   *
   * State Management:
   * - Manages pendingUnsubscribes: Map of timeouts for delayed unsubscription
   * - Manages listeners: Map of message handlers for each subscription
   * - Manages activeSubscriptions: Set of currently active WebSocket subscriptions
   * - Manages completedPaths: Set of paths that have completed their initial data fetch
   *
   * Debouncing Logic:
   * 1. Clears any pending unsubscribe timeout for the subscription
   * 2. Removes the message handler from listeners
   * 3. If no listeners remain, sets a timeout before actually unsubscribing
   * 4. Only sends CLOSE message if no new listeners are added during timeout
   *
   * @param key - Subscription key that uniquely identifies this subscription
   * @param clusterId - Cluster identifier for routing to correct cluster
   * @param path - API resource path being watched
   * @param query - Query parameters for filtering
   * @param onMessage - Message handler to remove from subscription
   * @param onError - Error handler to remove from subscription
   */
  unsubscribe(
    key: string,
    clusterId: string,
    path: string,
    query: string,
    onMessage: (data: any) => void,
    onError?: (err: Error) => void
  ): void {
    // Clear any pending unsubscribe for this key
    const pendingTimeout = this.pendingUnsubscribes.get(key);
    if (pendingTimeout) {
      clearTimeout(pendingTimeout);
      this.pendingUnsubscribes.delete(key);
    }

    // Remove the listener
    const listeners = this.listeners.get(key);
    if (listeners) {
      listeners.delete(onMessage);
      if (listeners.size === 0) {
        this.listeners.delete(key);
        this.retryableWatches.delete(key);
        if (!this.retryableWatches.size) {
          this.cancelWatchRecovery();
          this.cancelLegacyWatchHealth();
          if (!isolated && !this.activeSubscriptions.get(key)?.needsSnapshot)
            this.overloadRecoveries = 0;
        }
        this.pendingWatchRetries.delete(key);
        this.pendingWatchRequests.delete(key);

        // Delay unsubscription to handle rapid re-subscriptions
        // This prevents unnecessary WebSocket churn when a component quickly unmounts and remounts
        // For example: during route changes or component updates in React's strict mode
        const timeout = setTimeout(() => {
          // Only unsubscribe if there are still no listeners
          if (!this.listeners.has(key)) {
            const subscription = this.activeSubscriptions.get(key);
            this.activeSubscriptions.delete(key);
            this.completedPaths.delete(key);
            this.connectedRoutes.delete(key);

            if (subscription && this.socketMultiplexer?.readyState === WebSocket.OPEN) {
              const closeMsg: WebSocketMessage = {
                clusterId,
                path,
                query,
                userId: subscription.userId,
                serverContext: subscription.serverContext,
                type: 'CLOSE',
              };
              this.socketMultiplexer.send(JSON.stringify(closeMsg));
            }
            if (isolated && !this.activeSubscriptions.size) {
              const socket = this.socketMultiplexer;
              this.handleWebSocketClose();
              socket?.close();
            }
          }
          this.pendingUnsubscribes.delete(key);
        }, 100); // 100ms debounce

        this.pendingUnsubscribes.set(key, timeout);
      }
    }

    // Remove the error listener
    if (onError) {
      const errListeners = this.errorListeners.get(key);
      if (errListeners) {
        errListeners.delete(onError);
        if (errListeners.size === 0) {
          this.errorListeners.delete(key);
        }
      }
    }
  },

  /**
   * Handles WebSocket connection close event
   * Sets up state for potential reconnection
   */
  handleWebSocketClose(event?: CloseEvent, ackTimedOut = false): void {
    const interruptedStreams = [...this.errorListeners.keys()].filter(
      key => !this.retryableWatches.has(key) && !this.completedPaths.has(key)
    );
    this.connectionGeneration++;
    this.socketMultiplexer = null;
    this.socketCookieClusters.clear();
    this.connectionCookieClusters.clear();
    this.connecting = false;
    this.connectionPromise = null;
    this.completedPaths.clear();
    this.connectedRoutes.clear();
    this.pendingWatchRetries.clear();
    this.pendingWatchRequests.clear();
    if (this.watchRequestTimeout) clearTimeout(this.watchRequestTimeout);
    this.watchRequestTimeout = null;
    this.inFlightWatchRequest = null;
    this.cancelLegacyWatchHealth();

    // Only log reconnecting if we have active subscriptions
    this.isReconnecting = this.activeSubscriptions.size > 0;
    const timedOut = ackTimedOut || event?.code === WATCH_ACK_TIMEOUT_CLOSE_CODE;
    const error = new Error(
      timedOut
        ? 'Multiplexer acknowledgement timed out; watch recovery is required'
        : event?.code === 1013
        ? 'Multiplexer overloaded; watch recovery is required'
        : 'Multiplexer disconnected; interrupted operations require a new request'
    );
    this.notifyCloseErrors(interruptedStreams, error);
    if (event || timedOut) {
      console.error(error.message);
      if (!timedOut && event?.code !== 1013 && this.overloadRecoveries < MAX_WATCH_RECOVERIES) {
        this.notifyCloseErrors(this.retryableWatches, error);
      }
      this.recoverWatches(error);
    }
  },

  credentialsChanged(cluster?: string, changeId?: number): void {
    const scope = cluster ?? '';
    if (changeId !== undefined && this.lastCredentialChangeIds.get(scope) === changeId) return;
    if (changeId !== undefined) this.lastCredentialChangeIds.set(scope, changeId);

    if (cluster) {
      multiplexerCredentialVersions.set(
        cluster,
        (multiplexerCredentialVersions.get(cluster) ?? 0) + 1
      );
      multiplexerAuthBootstraps.delete(cluster);
      multiplexerCookieBootstraps.delete(cluster);
    } else {
      allMultiplexerCredentialVersion++;
      multiplexerAuthBootstraps.clear();
      multiplexerCookieBootstraps.clear();
    }
    if (cluster) {
      if (
        ![...this.activeSubscriptions.values()].some(
          subscription => subscription.clusterId === cluster
        )
      ) {
        this.staleCredentialClusters.add(cluster);
        return;
      }
    } else {
      this.staleCredentialClusters.clear();
    }
    this.reconnectForCredentials(cluster);
  },

  reconnectForCredentials(cluster?: string): void {
    this.overloadRecoveries = 0;
    if (this.connecting) {
      if (!cluster || !this.pendingCredentialReconnect) {
        this.pendingCredentialReconnect = { cluster };
      }
      return;
    }

    const socket = this.socketMultiplexer;
    this.handleWebSocketClose();
    socket?.close(1000, 'cluster credentials changed');
    const scope = cluster ? `Cluster ${cluster}` : 'Cluster credentials';
    this.recoverWatches(new Error(`${scope} changed; refreshing watch session`), 0, true);
  },

  cancelLegacyWatchHealth(): void {
    if (this.legacyWatchHealthTimer !== null) clearTimeout(this.legacyWatchHealthTimer);
    this.legacyWatchHealthTimer = null;
  },

  markLegacyWatchHealthy(key: string): void {
    const socket = this.socketMultiplexer;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      socket.protocol === MULTIPLEXER_WATCH_PROTOCOL ||
      !this.retryableWatches.has(key) ||
      this.legacyWatchHealthTimer !== null
    )
      return;
    this.legacyWatchHealthTimer = setTimeout(() => {
      this.legacyWatchHealthTimer = null;
      if (this.socketMultiplexer === socket && socket.readyState === WebSocket.OPEN) {
        this.overloadRecoveries = 0;
      }
    }, WATCH_REQUEST_TIMEOUT);
  },

  cancelWatchRecovery(): void {
    if (this.watchRecoveryTimer !== null) clearTimeout(this.watchRecoveryTimer);
    this.watchRecoveryTimer = null;
  },

  recoverWatches(error: Error, delay = 0, credentialRotation = false): void {
    if (
      !isCurrent() ||
      !this.retryableWatches.size ||
      this.watchRecoveryTimer !== null ||
      this.connecting
    )
      return;
    if (!credentialRotation && this.overloadRecoveries >= MAX_WATCH_RECOVERIES) {
      this.notifyCloseErrors(this.retryableWatches, error);
      return;
    }

    const attempt = async () => {
      this.watchRecoveryTimer = null;
      if (
        !isCurrent() ||
        !this.retryableWatches.size ||
        this.socketMultiplexer?.readyState === WebSocket.OPEN
      ) {
        return;
      }
      const generation = this.connectionGeneration;
      const stillNeeded = () => {
        if (isCurrent() && this.retryableWatches.size && generation === this.connectionGeneration)
          return true;
        if (generation === this.connectionGeneration) this.connecting = false;
        return false;
      };
      const attemptNumber = credentialRotation ? 0 : ++this.overloadRecoveries;
      this.connecting = true;
      try {
        await refreshMultiplexerAuth(
          [...this.activeSubscriptions.values()].map(subscription => subscription.clusterId)
        );
        if (!stillNeeded()) return;
        await this.refreshSubscriptionUserIDs();
        if (!stillNeeded()) return;
        await this.connect();
      } catch (error) {
        if (!stillNeeded()) return;
        this.connecting = false;
        this.recoverWatches(
          error instanceof Error ? error : new Error(String(error)),
          credentialRotation ? 0 : 250 * 2 ** (attemptNumber - 1)
        );
      }
    };

    if (delay > 0) this.watchRecoveryTimer = setTimeout(() => void attempt(), delay);
    else void attempt();
  },

  /**
   * Handles incoming WebSocket messages
   * Processes different message types and notifies appropriate listeners
   * @param event - WebSocket message event
   */
  handleWebSocketMessage(event: MessageEvent, snapshotRequested = false): void {
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'ACK') {
        const request = this.inFlightWatchRequest;
        if (
          request &&
          request.requestId === data.requestId &&
          request.socket === this.socketMultiplexer
        ) {
          this.finishWatchRequest();
        }
        return;
      }
      if (!data.clusterId || !data.path) {
        return;
      }

      const key = this.createKey(data.clusterId, data.path, data.query || '');
      const subscription = this.activeSubscriptions.get(key);
      if (subscription && !matchesSubscriptionRoute(data, subscription)) return;

      if (data.type === 'STATUS') {
        const status = data.data ? JSON.parse(data.data) : {};
        const query =
          this.socketMultiplexer?.protocol !== MULTIPLEXER_WATCH_PROTOCOL && !data.query
            ? undefined
            : data.query;
        const keys = this.statusKeys(data.clusterId, data.path, query);
        for (const route of keys) {
          const subscription = this.activeSubscriptions.get(route);
          if (subscription && !matchesSubscriptionRoute(data, subscription)) continue;
          if (status.state === 'connected' && subscription && !subscription.needsSnapshot) {
            this.markLegacyWatchHealthy(route);
            this.connectedRoutes.add(route);
            this.retryPendingWatch(route);
            for (const listener of subscription.readyListeners) listener();
          } else {
            this.connectedRoutes.delete(route);
            if (status.state === 'error') {
              this.cancelLegacyWatchHealth();
              this.notifyCloseErrors(
                [route],
                new Error(status.error || 'Kubernetes watch recovery failed')
              );
            }
          }
        }
        return;
      }

      // Handle COMPLETE messages
      if (data.type === 'COMPLETE') {
        this.completedPaths.add(key);
        return;
      }

      // Handle ERROR messages from backend
      if (data.type === 'ERROR') {
        this.connectedRoutes.delete(key);
        this.cancelLegacyWatchHealth();
        let errorMessage = 'Unknown error';
        try {
          const parsedData = data.data ? JSON.parse(data.data) : {};
          errorMessage = parsedData.error || errorMessage;
          if (
            parsedData.code === 'subscription_reconnecting' &&
            this.retryableWatches.has(key) &&
            this.listeners.has(key)
          ) {
            this.pendingWatchRetries.add(key);
            // A pre-reconnect connected status is stale. Only the backend's
            // writer-ordered readiness acknowledgement permits an immediate retry.
            if (parsedData.retryReady === true) {
              this.connectedRoutes.add(key);
            } else {
              this.connectedRoutes.delete(key);
            }
            this.retryPendingWatch(key);
            return;
          }
        } catch (e) {
          errorMessage = data.data || errorMessage;
        }

        if (subscription) subscription.generation = ++this.subscriptionSequence;
        const errListeners = this.errorListeners.get(key);
        if (errListeners && errListeners.size > 0) {
          const errorObj = new Error(errorMessage);
          for (const errListener of errListeners) {
            try {
              errListener(errorObj);
            } catch (err) {
              console.error('Failed to process WebSocket error message:', err);
            }
          }
        } else {
          // Fallback to data listeners as a safety net for legacy/direct callers
          const update = {
            type: 'ERROR',
            object: {
              kind: 'Status',
              status: 'Failure',
              message: errorMessage,
              metadata: {
                uid: `${key}:ERROR:${errorMessage}`,
                resourceVersion: '0',
              },
            },
          };

          const listeners = this.listeners.get(key);
          if (listeners) {
            for (const listener of listeners) {
              try {
                listener(update);
              } catch (err) {
                console.error('Failed to process WebSocket error message:', err);
              }
            }
          }
        }
        return;
      }

      // Parse and validate update data
      let update;
      try {
        update = data.data ? JSON.parse(data.data) : data;
      } catch (err) {
        console.error('Failed to parse update data:', err);
        return;
      }

      // Notify listeners if update is valid
      if (update && typeof update === 'object') {
        const listeners = this.listeners.get(key);
        if (subscription?.needsSnapshot && !snapshotRequested) return;
        if (!listeners && subscription && this.pendingUnsubscribes.has(key)) {
          subscription.missedUpdate = true;
        }
        if (listeners) {
          let delivered = false;
          for (const listener of listeners) {
            try {
              listener(update);
              delivered = true;
            } catch (err) {
              console.error('Failed to process WebSocket message:', err);
            }
          }
          const resourceVersion =
            update.object?.metadata?.resourceVersion ?? update.metadata?.resourceVersion;
          if (
            delivered &&
            subscription &&
            this.retryableWatches.has(key) &&
            update.type !== 'ERROR' &&
            typeof resourceVersion === 'string' &&
            resourceVersion
          ) {
            subscription.resourceVersion = resourceVersion;
            this.markLegacyWatchHealthy(key);
          }
        }
      }
    } catch (err) {
      console.error('Failed to process WebSocket message:', err);
    }
  },

  statusKeys(clusterId: string, path: string, query?: string): string[] {
    if (query !== undefined) return [this.createKey(clusterId, path, query)];
    // Older backends omit the query from STATUS messages.
    return [...this.activeSubscriptions]
      .filter(
        ([, subscription]) => subscription.clusterId === clusterId && subscription.path === path
      )
      .map(([key]) => key);
  },

  retryPendingWatch(key: string): void {
    const socket = this.socketMultiplexer;
    if (
      socket?.readyState !== WebSocket.OPEN ||
      !this.connectedRoutes.has(key) ||
      !this.pendingWatchRetries.has(key)
    ) {
      return;
    }
    const subscription = this.activeSubscriptions.get(key);
    if (subscription && this.retryableWatches.has(key) && this.listeners.has(key)) {
      this.pendingWatchRetries.delete(key);
      this.completedPaths.delete(key);
      const { clusterId, path, query, userId, serverContext } = subscription;
      this.sendSubscriptionRequest(key, socket, {
        clusterId,
        path,
        query,
        userId,
        serverContext,
        type: 'REQUEST',
        reopen: true,
      });
    }
  },

  notifyCloseErrors(keys: Iterable<string>, error: Error): void {
    for (const key of keys) {
      for (const listener of this.errorListeners.get(key) || []) {
        try {
          listener(error);
        } catch (error) {
          console.error('Failed to process WebSocket close error:', error);
        }
      }
    }
  },

  sendSubscriptionRequest(key: string, socket: WebSocket, request: WebSocketMessage): void {
    const subscription = this.activeSubscriptions.get(key);
    if (socket !== this.socketMultiplexer || !subscription || subscription.needsSnapshot) return;
    subscription.connectionGeneration = this.connectionGeneration;
    if (!this.retryableWatches.has(key) || socket.protocol !== MULTIPLEXER_WATCH_PROTOCOL) {
      socket.send(JSON.stringify(request));
      return;
    }
    if (
      !request.reopen &&
      (this.pendingWatchRequests.has(key) ||
        (this.inFlightWatchRequest?.key === key &&
          this.inFlightWatchRequest.generation === this.activeSubscriptions.get(key)?.generation))
    )
      return;
    this.pendingWatchRequests.set(key, request);
    this.flushWatchRequests();
  },

  finishWatchRequest(): void {
    if (this.watchRequestTimeout) clearTimeout(this.watchRequestTimeout);
    this.watchRequestTimeout = null;
    this.inFlightWatchRequest = null;
    this.overloadRecoveries = 0;
    this.flushWatchRequests();
  },

  flushWatchRequests(): void {
    const socket = this.socketMultiplexer;
    if (socket?.readyState !== WebSocket.OPEN || this.inFlightWatchRequest) return;
    for (const [key, request] of this.pendingWatchRequests) {
      this.pendingWatchRequests.delete(key);
      const subscription = this.activeSubscriptions.get(key);
      if (!subscription || !this.retryableWatches.has(key) || !this.listeners.has(key)) continue;
      const requestId = String(++this.requestSequence);
      const generation = subscription.generation;
      this.inFlightWatchRequest = {
        key,
        requestId,
        socket,
        generation,
        message: request,
      };
      const pacedRequest = { ...request, requestId };
      this.watchRequestTimeout = setTimeout(() => {
        if (this.inFlightWatchRequest?.requestId !== requestId) return;
        const error = new Error(
          'Multiplexer watch request timed out waiting for processing confirmation'
        );
        console.error(error.message);
        this.notifyCloseErrors(this.retryableWatches, error);
        this.handleWebSocketClose(undefined, true);
        socket.close(WATCH_ACK_TIMEOUT_CLOSE_CODE, 'processing confirmation timed out');
      }, WATCH_REQUEST_TIMEOUT);
      socket.send(JSON.stringify(pacedRequest));
      return;
    }
  },
});

export const WebSocketManager = createWebSocketManager();
export const createWebSocketManagerForTesting = createWebSocketManager;

if (typeof window !== 'undefined') {
  window.addEventListener('headlamp-credentials-changed', event => {
    const detail = (event as CustomEvent<{ cluster?: string; changeId?: number }>).detail;
    WebSocketManager.credentialsChanged(detail?.cluster, detail?.changeId);
  });
  window.addEventListener('headlamp-dynamic-owner-changed', () => {
    WebSocketManager.credentialsChanged();
  });
}

const scopedManagers = new WeakMap<
  object,
  {
    generation: number;
    manager: ReturnType<typeof createWebSocketManager>;
    budget: { recoveries: number };
  }
>();

function watchManager(owner: object, generation: number) {
  const previous = scopedManagers.get(owner);
  if (previous?.generation === generation) return previous.manager;
  const budget = previous?.budget ?? {
    recoveries: WebSocketManager.overloadRecoveries,
  };
  const manager = createWebSocketManager(
    true,
    budget,
    () => scopedManagers.get(owner)?.generation === generation
  );
  scopedManagers.set(owner, { generation, manager, budget });
  return manager;
}

/**
 * React hook for WebSocket subscription to Kubernetes resources
 * @template T - Type of data expected from the WebSocket
 * @param options - Configuration options for the WebSocket connection
 * @param options.url - Function that returns the WebSocket URL to connect to
 * @param options.enabled - Whether the WebSocket connection should be active
 * @param options.cluster - The Kubernetes cluster ID to watch
 * @param options.onMessage - Callback function to handle incoming messages
 * @param options.onError - Callback function to handle connection errors
 */
export function useWebSocket<T>({
  url: createUrl,
  enabled = true,
  cluster = '',
  onMessage,
  onError,
  onReady,
  retryWatch = false,
  recoveryOwner,
  generation = 0,
}: {
  /** Function that returns the WebSocket URL to connect to */
  url: () => string;
  /** Whether the WebSocket connection should be active */
  enabled?: boolean;
  /** The Kubernetes cluster ID to watch */
  cluster?: string;
  /** Callback function to handle incoming messages */
  onMessage: (data: T) => void;
  /** Callback function to handle connection errors */
  onError?: (error: Error) => void;
  /** Called when the upstream watch is connected. */
  onReady?: () => void;
  /** Only known Kubernetes watches may opt into pacing and automatic recovery. */
  retryWatch?: boolean;
  /** Renewed object snapshots need a new session: frames have no stream-generation ID. */
  recoveryOwner?: object;
  generation?: number;
}) {
  const url = useMemo(() => (enabled ? createUrl() : ''), [enabled, createUrl]);
  const manager = useMemo(
    () => (recoveryOwner ? watchManager(recoveryOwner, generation) : WebSocketManager),
    [recoveryOwner, generation]
  );

  const stableOnMessage = useCallback(
    (rawData: any) => {
      try {
        let parsedData: T;
        try {
          parsedData = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
        } catch (parseError) {
          console.error('Failed to parse WebSocket message:', parseError);
          onError?.(parseError as Error);
          return;
        }

        onMessage(parsedData);
      } catch (err) {
        console.error('Failed to process WebSocket message:', err);
        onError?.(err as Error);
      }
    },
    [onMessage, onError]
  );

  useEffect(() => {
    if (!enabled || !url) {
      return;
    }

    let cleanup: (() => void) | undefined;
    let isCancelled = false;
    const controller = new AbortController();

    const connectWebSocket = async () => {
      try {
        const parsedUrl = new URL(url, getBaseWsUrl());
        const subscriptionPath = parsedUrl.pathname;
        const subscriptionQuery = parsedUrl.search.slice(1);
        const stableOnError = (err: Error) => {
          console.error('WebSocket error for', subscriptionPath, err);
          onError?.(err);
        };
        const unsubscribe = await manager.subscribe(
          cluster,
          subscriptionPath,
          subscriptionQuery,
          stableOnMessage,
          stableOnError,
          { retryWatch, onReady, signal: controller.signal }
        );
        if (isCancelled) {
          unsubscribe();
        } else {
          cleanup = unsubscribe;
        }
      } catch (err) {
        if (isCancelled) {
          return;
        }
        console.error('WebSocket connection failed:', err);
        onError?.(err as Error);
      }
    };

    connectWebSocket();
    const handleCredentialChange = (event: Event) => {
      const detail = (event as CustomEvent<{ cluster?: string; changeId?: number }>).detail;
      const changedCluster = detail?.cluster;
      if (manager !== WebSocketManager && (!changedCluster || changedCluster === cluster))
        manager.credentialsChanged(cluster, detail?.changeId);
    };
    const handleDynamicOwnerChange = () => {
      if (manager !== WebSocketManager) manager.credentialsChanged(cluster);
    };
    if (manager !== WebSocketManager) {
      window.addEventListener('headlamp-credentials-changed', handleCredentialChange);
      window.addEventListener('headlamp-dynamic-owner-changed', handleDynamicOwnerChange);
    }

    return () => {
      isCancelled = true;
      controller.abort();
      if (manager !== WebSocketManager) {
        window.removeEventListener('headlamp-credentials-changed', handleCredentialChange);
        window.removeEventListener('headlamp-dynamic-owner-changed', handleDynamicOwnerChange);
      }
      if (cleanup) {
        cleanup();
      }
    };
  }, [url, enabled, cluster, stableOnMessage, onError, onReady, retryWatch, manager]);
}

/**
 * Multiplexer endpoint for WebSocket connections
 * This endpoint allows multiple subscriptions over a single connection
 */
export const MULTIPLEXER_ENDPOINT = 'wsMultiplexer';

/**
 * Message format for WebSocket communication between client and server.
 * Used to manage subscriptions to Kubernetes resource updates.
 */
export interface WebSocketMessage {
  /**
   * Cluster identifier used to route messages to the correct Kubernetes cluster.
   * This is particularly important in multi-cluster environments.
   */
  clusterId: string;

  /**
   * API resource path that identifies the Kubernetes resource being watched.
   * Example: '/api/v1/pods' or '/apis/apps/v1/deployments'
   */
  path: string;

  /**
   * Query parameters for filtering or modifying the watch request.
   * Example: 'labelSelector=app%3Dnginx&fieldSelector=status.phase%3DRunning'
   */
  query: string;

  /**
   * Client routing identifier, not an authenticated identity.
   * The socket handshake credentials authorize upstream requests.
   */
  userId: string;
  /** Select the registered server context even if a browser context was cached for this name. */
  serverContext?: boolean;
  /** Explicitly replace a watch transport using this request's query. */
  reopen?: boolean;
  /** Opt into a processing ACK, used to pace list-watch requests. */
  requestId?: string;

  /**
   * Message type that indicates the purpose of the message:
   * - REQUEST: Client is requesting to start watching a resource
   * - CLOSE: Client wants to stop watching a resource
   * - COMPLETE: Server indicates the watch request has completed (e.g., due to timeout or error)
   */
  type: 'REQUEST' | 'CLOSE' | 'COMPLETE';
}
