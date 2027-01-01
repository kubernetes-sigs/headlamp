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

import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

const HIDDEN_GRACE_MS = 30_000;
const initialVisibility = { paused: false, generation: 0 };
let visibility = initialVisibility;
let pauseTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function updateVisibility(paused: boolean) {
  visibility = { paused, generation: visibility.generation + (paused ? 0 : 1) };
  listeners.forEach(listener => listener());
}

function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    if (!visibility.paused && pauseTimer === undefined) {
      pauseTimer = setTimeout(() => {
        pauseTimer = undefined;
        if (document.visibilityState === 'hidden') updateVisibility(true);
      }, HIDDEN_GRACE_MS);
    }
    return;
  }

  clearTimeout(pauseTimer);
  pauseTimer = undefined;
  if (visibility.paused) updateVisibility(false);
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', handleVisibilityChange);
  handleVisibilityChange();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getResourceWatchVisibility() {
  return visibility;
}

export function useResourceWatchVisibility() {
  return useSyncExternalStore(subscribe, getResourceWatchVisibility, () => initialVisibility);
}

const refreshGenerations = new WeakMap<object, number>();

// Multiple observers of the same query share one resume request.
export function refreshWatchOnResume(
  client: QueryClient,
  queryKey: QueryKey,
  generation: number,
  prepare?: () => void
) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query || !query.isActive() || refreshGenerations.get(query) === generation) return;
  refreshGenerations.set(query, generation);
  prepare?.();
  const filters = { queryKey, exact: true };
  // React Query otherwise reuses a pending first fetch when there is no cached data.
  void client.cancelQueries(filters).then(() => client.invalidateQueries(filters));
}
