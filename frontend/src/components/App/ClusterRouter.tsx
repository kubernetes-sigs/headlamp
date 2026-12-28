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

import { hashKey, QueryObserver, useQueryClient } from '@tanstack/react-query';
import { History } from 'history';
import {
  createContext,
  PropsWithChildren,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useDispatch } from 'react-redux';
import { Router, useLocation } from 'react-router-dom';
import { getSelectedClusters } from '../../lib/cluster';
import { clusterConfigReadiness, clusterPreOpenOptions } from '../../lib/clusterPreOpen';
import { useClustersConf } from '../../lib/k8s';
import { createClusterHistory } from '../../lib/router/clusterHistory';
import { hasClusterPreOpenHooks } from '../../plugin/clusterPreOpen';
import { useTypedSelector } from '../../redux/hooks';
import { ClusterPreOpenOverlay } from './ClusterPreOpenGate';
import { useClusterPreOpen } from './useClusterPreOpen';

/** Suppresses automatic redirects through preparation and the Router handoff. */
export const ClusterNavigationPendingContext = createContext(false);

function ClusterNavigation({
  navigation,
  children,
}: PropsWithChildren<{ navigation: ReturnType<typeof createClusterHistory> }>) {
  const pending = useSyncExternalStore(navigation.subscribe, navigation.getPending);
  const routerLocation = useLocation();
  // Retain committed B before the destination observer can move to reentrant C.
  // The gate may not render B until after its gcTime: 0 eviction would have run.
  // History is synchronous even when React's Router context has not caught up.
  const committedClusters = getSelectedClusters([], navigation.history.location.pathname);
  const client = useQueryClient();
  const dispatch = useDispatch();
  const clusterConfig = useClustersConf();
  const config = useTypedSelector(state => state.config);
  const plugins = useTypedSelector(state => state.plugins);
  const revision = useTypedSelector(state => state.clusterProvider.preOpenHooksRevision);
  type PreparationKey = [...ReturnType<typeof clusterPreOpenOptions>['queryKey']];
  const observer = useRef<{
    cluster: string;
    key: string;
    observer: QueryObserver<boolean, Error, boolean, boolean, PreparationKey>;
    unsubscribe: () => void;
  } | null>(null);
  const previousCommitted = useRef(committedClusters);
  const departed = useRef(new Set<string>());
  const committedCluster = committedClusters.length === 1 ? committedClusters[0] : null;
  const options = committedCluster
    ? clusterPreOpenOptions(
        committedCluster,
        clusterConfig && Object.hasOwn(clusterConfig, committedCluster)
          ? clusterConfig[committedCluster]
          : null,
        true,
        revision,
        dispatch,
        Object.hasOwn(config.statelessClusters ?? {}, committedCluster),
        config.statelessConfigRevision ?? 0
      )
    : null;
  const enabled =
    !!options &&
    hasClusterPreOpenHooks() &&
    clusterConfigReadiness(clusterConfig, config).ready &&
    plugins.loaded &&
    !plugins.loadError;

  const release = useCallback(
    (cluster: string) => {
      if (observer.current?.cluster !== cluster) return;
      observer.current.unsubscribe();
      observer.current = null;
      client.removeQueries({ queryKey: ['clusterPreOpen', cluster], type: 'inactive' });
    },
    [client]
  );

  useLayoutEffect(() => {
    const unlisten = navigation.history.listen(location => {
      const next = getSelectedClusters([], location.pathname);
      const previous = previousCommitted.current;
      previousCommitted.current = next;
      if (previous.length === 1 && (next.length !== 1 || next[0] !== previous[0])) {
        departed.current.add(previous[0]);
        release(previous[0]);
      }
    });
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.type !== 'observerRemoved') return;
      const cluster = event.query.queryKey[1];
      if (
        event.query.queryKey[0] === 'clusterPreOpen' &&
        typeof cluster === 'string' &&
        departed.current.has(cluster) &&
        event.query.getObserversCount() === 0
      ) {
        client.removeQueries({ queryKey: ['clusterPreOpen', cluster], type: 'inactive' });
      }
    });
    return () => {
      unlisten();
      unsubscribe();
    };
  }, [navigation, client, release]);

  useLayoutEffect(() => {
    if (observer.current?.cluster !== committedCluster && observer.current) {
      release(observer.current.cluster);
    }
    if (!options) return;
    const key = hashKey(options.queryKey);
    if (observer.current?.key === key) {
      observer.current.observer.setOptions({ ...options, enabled });
      return;
    }
    if (observer.current) release(observer.current.cluster);
    const next = new QueryObserver<boolean, Error, boolean, boolean, PreparationKey>(client, {
      ...options,
      enabled,
    });
    const entry = { cluster: committedCluster!, key, observer: next, unsubscribe: () => {} };
    observer.current = entry;
    entry.unsubscribe = next.subscribe(() => {});
  });

  useLayoutEffect(
    () => () => {
      if (observer.current) release(observer.current.cluster);
    },
    [release]
  );

  const clusters = pending ? getSelectedClusters([], pending.location.pathname) : [];
  const preOpen = useClusterPreOpen(clusters);

  useEffect(() => {
    if (pending && (!preOpen.enabled || preOpen.isSuccess)) {
      navigation.commit(pending);
    }
  }, [navigation, pending, preOpen.enabled, preOpen.isSuccess]);

  return (
    <ClusterNavigationPendingContext.Provider
      value={pending !== null || routerLocation !== navigation.history.location}
    >
      {children}
      {pending && <ClusterPreOpenOverlay cluster={clusters[0]} preOpen={preOpen} />}
    </ClusterNavigationPendingContext.Provider>
  );
}

/** Prepares navigation while keeping mounted sessions on the committed cluster. */
export default function ClusterRouter({
  history,
  children,
}: PropsWithChildren<{ history: History }>) {
  const navigation = useMemo(() => createClusterHistory(history), [history]);
  useLayoutEffect(() => navigation.start(), [navigation]);

  return (
    <Router history={navigation.history}>
      <ClusterNavigation navigation={navigation}>{children}</ClusterNavigation>
    </Router>
  );
}
