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

const encodedPathnameKey = Symbol('encodedClusterPathname');
interface EncodedPathname {
  pathname: string;
  encoded: string;
}

type LocationWithEncodedPathname = Location & {
  [encodedPathnameKey]?: EncodedPathname;
};

function isDecodedLocation(path: LocationDescriptor): path is Location {
  return (
    typeof path !== 'string' &&
    typeof path.pathname === 'string' &&
    typeof path.search === 'string' &&
    typeof path.hash === 'string'
  );
}

export function encodePathname(pathname: string): string {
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

function preserveEncodedSegment(segment: string): string {
  return segment
    .split(/(%[0-9a-f]{2})/i)
    .map((part, index) => (index % 2 === 0 ? encodeURIComponent(part) : part))
    .join('');
}

function encodeFullLocationPathname(pathname: string): string {
  const segments = pathname.split('/');
  return segments
    .map((segment, index) => {
      if (segments[index - 1] === 'c') {
        return segment.split('+').map(preserveEncodedSegment).join('+');
      }
      return preserveEncodedSegment(segment);
    })
    .join('/');
}

function encodeHistoryPathname(pathname: string): string {
  // Native history calls decodeURI again when it writes. Encode a cluster's
  // percent once more so that its encoded pathname survives that decode.
  return pathname
    .split('/')
    .map(segment => encodeURI(segment))
    .join('/');
}

function decodeURLPathname(pathname: string): string {
  const segments = pathname.split('/');
  return segments
    .map((segment, index) => {
      if (segments[index - 1] === 'c' || /%(?:25)*2f/i.test(segment)) return segment;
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
  const encodedPathnames = new WeakMap<Location, EncodedPathname>();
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
  const pendingHashPopTimers = new Set<number>();
  const pendingHashPopListeners = new Set<() => void>();

  function clearPendingHashPop() {
    pendingHashPopTimers.forEach(timer => window.clearTimeout(timer));
    pendingHashPopTimers.clear();
    pendingHashPopListeners.forEach(listener => window.removeEventListener('hashchange', listener));
    pendingHashPopListeners.clear();
  }

  function rememberPathname(next: Location, pathname: string) {
    const remembered = { pathname: next.pathname, encoded: pathname };
    (next as LocationWithEncodedPathname)[encodedPathnameKey] = remembered;
    encodedPathnames.set(next, remembered);
  }

  function rememberedPathname(next: Location) {
    const remembered =
      encodedPathnames.get(next) ?? (next as LocationWithEncodedPathname)[encodedPathnameKey];
    if (
      remembered &&
      (remembered.pathname === next.pathname ||
        decodeURLPathname(remembered.encoded) === next.pathname)
    ) {
      return remembered.encoded;
    }
  }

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
    rememberPathname(normalized, raw);
    return normalized;
  }

  function write(next: Location, replace: boolean) {
    const previous = browserHistory.location;
    // history v4 decodes its input before writing it to the DOM URL.
    const pathname = rememberedPathname(next) ?? encodePathname(next.pathname);
    const encoded = { ...next, pathname: encodeHistoryPathname(pathname) };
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
      const pathname = rememberedPathname(writing);
      if (pathname) rememberPathname(normalized, pathname);
      writtenLocations.set(next, normalized);
      return normalized;
    }
    // Memory histories reuse entries on POP; DOM histories decode their URL anew.
    return writtenLocations.get(next) ?? normalizeDOMLocation(next);
  }

  function normalizeNavigationLocation(path: Location): Location {
    const encodedPathname = rememberedPathname(path) ?? encodeFullLocationPathname(path.pathname);
    const next = {
      ...path,
      pathname: encodedPathname ? decodeURLPathname(encodedPathname) : path.pathname,
    };
    if (encodedPathname) rememberPathname(next, encodedPathname);
    return next;
  }

  function retainDescriptorPathname(next: Location, rawPathname: string | undefined): Location {
    let encodedPathname =
      rawPathname ?? rememberedPathname(location) ?? encodeFullLocationPathname(location.pathname);
    if (encodedPathname === '') {
      encodedPathname = rememberedPathname(location) ?? encodeDecodedPathname(location.pathname);
    } else if (!encodedPathname.startsWith('/')) {
      const currentPathname =
        rememberedPathname(location) ?? encodeDecodedPathname(location.pathname);
      encodedPathname = new URL(encodedPathname, `http://headlamp${currentPathname}`).pathname;
    }
    rememberPathname(next, encodedPathname);
    next.pathname = decodeURLPathname(encodedPathname);
    return next;
  }

  function navigate(nextLocation: Location, nextAction: Action, complete: () => void) {
    clearPendingHashPop();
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
      const pathname = rememberedPathname(next) ?? encodeFullLocationPathname(next.pathname);
      rememberPathname(next, pathname);
      return browserHistory.createHref({ ...next, pathname });
    },
    push(path, state) {
      const next = isDecodedLocation(path)
        ? normalizeNavigationLocation(path)
        : retainDescriptorPathname(
            createLocation(path, state, undefined, location),
            typeof path === 'string'
              ? path.split(/[?#]/, 1)[0]
              : path.pathname === undefined
              ? undefined
              : encodeFullLocationPathname(path.pathname)
          );
      if (typeof path === 'string') {
        const rawPathname = path.split(/[?#]/, 1)[0];
        if (rawPathname.startsWith('/')) {
          next.pathname = decodeURLPathname(rawPathname);
          rememberPathname(next, rawPathname);
        } else if (rawPathname === '') {
          const currentPathname = rememberedPathname(location);
          if (currentPathname) rememberPathname(next, currentPathname);
        } else {
          const currentPathname = rememberedPathname(location) ?? encodePathname(location.pathname);
          const resolvedPathname = new URL(rawPathname, `http://headlamp${currentPathname}`)
            .pathname;
          next.pathname = decodeURLPathname(resolvedPathname);
          rememberPathname(next, resolvedPathname);
        }
      }
      navigate(next, 'PUSH', () => write(next, false));
    },
    replace(path, state) {
      const next = isDecodedLocation(path)
        ? normalizeNavigationLocation(path)
        : retainDescriptorPathname(
            createLocation(path, state, undefined, location),
            typeof path === 'string'
              ? path.split(/[?#]/, 1)[0]
              : path.pathname === undefined
              ? undefined
              : encodeFullLocationPathname(path.pathname)
          );
      if (typeof path === 'string') {
        const rawPathname = path.split(/[?#]/, 1)[0];
        if (rawPathname.startsWith('/')) {
          next.pathname = decodeURLPathname(rawPathname);
          rememberPathname(next, rawPathname);
        } else if (rawPathname === '') {
          const currentPathname = rememberedPathname(location);
          if (currentPathname) rememberPathname(next, currentPathname);
        } else {
          const currentPathname = rememberedPathname(location) ?? encodePathname(location.pathname);
          const resolvedPathname = new URL(rawPathname, `http://headlamp${currentPathname}`)
            .pathname;
          next.pathname = decodeURLPathname(resolvedPathname);
          rememberPathname(next, resolvedPathname);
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
      const handleHistoryChange = (rawNext: Location, nextAction: Action) => {
        const next =
          nextAction === 'POP' ? normalizeDOMLocation(rawNext) : normalizeWrittenLocation(rawNext);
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
      };
      const unlisten = browserHistory.listen((rawNext, nextAction) => {
        const raw = rawDOMPathname();
        const committedRaw =
          rememberedPathname(location) ?? encodeFullLocationPathname(location.pathname);
        if (usesHashHistory && nextAction === 'POP' && raw !== undefined && raw === committedRaw) {
          if (pending?.action === 'POP') {
            handleHistoryChange(rawNext, nextAction);
            return;
          }
          const timer = window.setTimeout(() => {
            pendingHashPopTimers.delete(timer);
            const domPathname = rawDOMPathname();
            if (domPathname === committedRaw && domPathname !== rawNext.pathname) {
              const handleHashChange = () => {
                pendingHashPopListeners.delete(handleHashChange);
                handleHistoryChange(rawNext, nextAction);
              };
              pendingHashPopListeners.add(handleHashChange);
              window.addEventListener('hashchange', handleHashChange, { once: true });
              return;
            }
            handleHistoryChange(rawNext, nextAction);
          }, 0);
          pendingHashPopTimers.add(timer);
          return;
        }
        handleHistoryChange(rawNext, nextAction);
      });
      return () => {
        listening = false;
        unlisten();
        clearPendingHashPop();
        unregister();
      };
    },
  };
}
