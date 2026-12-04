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

import {
  Action,
  createLocation,
  History,
  Location,
  LocationDescriptor,
  LocationListener,
  locationsAreEqual,
} from 'history';
import { getSelectedClusters } from '../cluster';
import { registerClusterLocation } from './clusterLocation';

interface PendingNavigation {
  location: Location;
  action: Action;
  complete: () => void;
}

function isDecodedLocation(path: LocationDescriptor): path is Location {
  return (
    typeof path !== 'string' &&
    typeof path.pathname === 'string' &&
    typeof path.search === 'string' &&
    typeof path.hash === 'string' &&
    'state' in path
  );
}

function encodePathname(pathname: string): string {
  return pathname
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function encodeDecodedPathname(pathname: string): string {
  return pathname
    .split('/')
    .map(segment =>
      encodeURIComponent(segment.replace(/%2f/gi, '/').replace(/%23/gi, '#').replace(/%3f/gi, '?'))
    )
    .join('/');
}

function decodeURLPathname(pathname: string): string {
  return pathname
    .split('/')
    .map(segment => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

/**
 * Keeps the router and URL-defaulted API helpers on the last prepared location.
 * PUSH/REPLACE wait before touching browser history. POP has already changed the
 * address bar, so it waits before publishing the new selected location instead.
 * No history blocking, index bookkeeping, or POP reversal is needed.
 */
export function createClusterHistory(browserHistory: History) {
  const rootHref = browserHistory.createHref({ pathname: '/' });
  const usesHashHistory = rootHref.includes('#');
  const basePath = usesHashHistory
    ? rootHref.slice(rootHref.indexOf('#') + 1, -1)
    : rootHref.slice(0, -1);
  const encodedPathnames = new WeakMap<Location, string>();
  let location = normalizeDOMLocation(browserHistory.location);
  let observedLocation = location;
  let action = browserHistory.action;
  let pending: PendingNavigation | null = null;
  let committing = false;
  let listening = false;
  let writing: Location | null = null;
  const writtenLocations = new WeakMap<Location, Location>();
  const listeners = new Set<LocationListener>();
  const pendingListeners = new Set<() => void>();

  function notifyPending() {
    pendingListeners.forEach(listener => listener());
  }

  function publish(nextLocation: Location, nextAction: Action) {
    location = nextLocation;
    action = nextAction;
    listeners.forEach(listener => listener(location, action));
  }

  function rawDOMPathname(): string | undefined {
    if (typeof window === 'undefined') return;
    const raw = usesHashHistory
      ? window.location.hash.slice(1).split(/[?#]/, 1)[0]
      : window.location.pathname;
    if (basePath && raw === basePath) return '/';
    if (basePath && raw.startsWith(`${basePath}/`)) return raw.slice(basePath.length);
    return basePath ? undefined : raw;
  }

  function normalizeDOMLocation(next: Location): Location {
    const raw = rawDOMPathname();
    if (!raw) return next;
    const normalized = { ...next, pathname: decodeURLPathname(raw) };
    encodedPathnames.set(normalized, raw);
    return normalized;
  }

  function write(next: Location, replace: boolean) {
    const previous = browserHistory.location;
    // history v4 decodes its input before writing it to the DOM URL.
    const pathname = encodedPathnames.get(next) ?? encodePathname(next.pathname);
    const encoded = { ...next, pathname: encodeURI(pathname) };
    writing = next;
    try {
      if (replace) {
        browserHistory.replace(encoded);
      } else {
        browserHistory.push(encoded);
      }
      if (browserHistory.location !== previous) {
        const normalized = normalizeWrittenLocation(browserHistory.location);
        // Redirect mounts can navigate before the parent's layout effect listens.
        if (!listening) {
          observedLocation = normalized;
          publish(normalized, browserHistory.action);
        }
      }
    } finally {
      writing = null;
    }
  }

  function normalizeWrittenLocation(next: Location): Location {
    if (writing) {
      const normalized = { ...next, pathname: writing.pathname };
      const pathname = encodedPathnames.get(writing);
      if (pathname) encodedPathnames.set(normalized, pathname);
      writtenLocations.set(next, normalized);
      return normalized;
    }
    // Memory histories reuse entries on POP; DOM histories decode their URL anew.
    return writtenLocations.get(next) ?? normalizeDOMLocation(next);
  }

  function navigate(nextLocation: Location, nextAction: Action, complete: () => void) {
    const clusters = getSelectedClusters([], nextLocation.pathname);
    const currentClusters = getSelectedClusters([], location.pathname);
    const needsPreparation =
      clusters.length === 1 && (currentClusters.length !== 1 || clusters[0] !== currentClusters[0]);

    pending = needsPreparation ? { location: nextLocation, action: nextAction, complete } : null;
    if (!needsPreparation) {
      complete();
    }
    notifyPending();
  }

  const history: History = {
    ...browserHistory,
    get location() {
      return location;
    },
    get action() {
      return action;
    },
    get length() {
      return browserHistory.length;
    },
    createHref(next) {
      if (typeof next === 'string') return browserHistory.createHref(next);
      if (!isDecodedLocation(next)) return browserHistory.createHref(next);
      const pathname = encodedPathnames.get(next) ?? encodeDecodedPathname(next.pathname);
      return browserHistory.createHref({ ...next, pathname });
    },
    push(path, state) {
      // Full locations from React Router/history have already been decoded.
      const next = isDecodedLocation(path)
        ? { ...path }
        : createLocation(path, state, undefined, location);
      if (typeof path === 'string') {
        const rawPathname = path.split(/[?#]/, 1)[0];
        if (rawPathname.startsWith('/')) {
          next.pathname = decodeURLPathname(rawPathname);
          encodedPathnames.set(next, rawPathname);
        } else if (rawPathname === '') {
          const currentPathname = encodedPathnames.get(location);
          if (currentPathname) encodedPathnames.set(next, currentPathname);
        } else {
          const currentPathname =
            encodedPathnames.get(location) ?? encodePathname(location.pathname);
          const resolvedPathname = new URL(rawPathname, `http://headlamp${currentPathname}`)
            .pathname;
          next.pathname = decodeURLPathname(resolvedPathname);
          encodedPathnames.set(next, resolvedPathname);
        }
      }
      navigate(next, 'PUSH', () => write(next, false));
    },
    replace(path, state) {
      const next = isDecodedLocation(path)
        ? { ...path }
        : createLocation(path, state, undefined, location);
      if (typeof path === 'string') {
        const rawPathname = path.split(/[?#]/, 1)[0];
        if (rawPathname.startsWith('/')) {
          next.pathname = decodeURLPathname(rawPathname);
          encodedPathnames.set(next, rawPathname);
        } else if (rawPathname === '') {
          const currentPathname = encodedPathnames.get(location);
          if (currentPathname) encodedPathnames.set(next, currentPathname);
        } else {
          const currentPathname =
            encodedPathnames.get(location) ?? encodePathname(location.pathname);
          const resolvedPathname = new URL(rawPathname, `http://headlamp${currentPathname}`)
            .pathname;
          next.pathname = decodeURLPathname(resolvedPathname);
          encodedPathnames.set(next, resolvedPathname);
        }
      }
      navigate(next, 'REPLACE', () => write(next, true));
    },
    listen(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    history,
    getPending: () => pending,
    subscribe(listener: () => void) {
      pendingListeners.add(listener);
      return () => {
        pendingListeners.delete(listener);
      };
    },
    commit(target: PendingNavigation) {
      if (pending !== target) {
        return;
      }
      committing = true;
      try {
        target.complete();
      } finally {
        committing = false;
        if (pending === target) {
          pending = null;
        }
        notifyPending();
      }
    },
    start() {
      const unregister = registerClusterLocation(() => location.pathname);
      listening = true;
      const unlisten = browserHistory.listen((rawNext, nextAction) => {
        const next = normalizeWrittenLocation(rawNext);
        const previousObserved = observedLocation;
        observedLocation = next;
        // Hash writes emit a decoded POP without persisted state. It must not
        // supersede a newer pending destination when the URL has not changed.
        if (
          usesHashHistory &&
          nextAction === 'POP' &&
          locationsAreEqual({ ...next, state: previousObserved.state }, previousObserved)
        ) {
          return;
        }
        if (committing) {
          publish(next, nextAction);
        } else {
          navigate(next, nextAction, () => publish(next, nextAction));
        }
      });
      return () => {
        listening = false;
        unlisten();
        unregister();
      };
    },
  };
}
