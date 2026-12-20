/*
 * Copyright 2026 The Kubernetes Authors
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

import { addBackstageAuthHeaders } from '../helpers/addBackstageAuthHeaders';
import { getAppUrl } from '../helpers/getAppUrl';
import { getHeadlampAPIHeaders } from '../helpers/getHeadlampAPIHeaders';

/** Response header a shared deployment sets when a stateless request needs an owner session. */
export const DYNAMIC_OWNER_SESSION_HEADER = 'X-Headlamp-Dynamic-Owner';

let pendingSession: Promise<boolean> | null = null;
let credentialGeneration = 0;

if (typeof window !== 'undefined') {
  window.addEventListener('headlamp-credentials-changed', () => {
    credentialGeneration++;
    pendingSession = null;
  });
}

/**
 * Reports whether a response asks the client to establish an owner session
 * before retrying a stateless cluster request.
 *
 * @param response - The response to a stateless cluster request.
 * @returns Whether an owner session is required.
 */
export function requiresDynamicOwnerSession(response: Pick<Response, 'status' | 'headers'>) {
  return (
    response.status === 401 && response.headers?.get(DYNAMIC_OWNER_SESSION_HEADER) === 'required'
  );
}

/**
 * Builds an absolute URL for a backend path under the app's base URL.
 *
 * @param path - Backend path, with or without a leading slash.
 * @returns The URL to fetch.
 */
function appUrl(path: string) {
  return `${getAppUrl().replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Lists the server-configured clusters whose login could validate an owner
 * session. Stateless clusters are excluded because their credentials never
 * prove a Headlamp login.
 *
 * @returns The cluster names, or an empty list when the config is unavailable.
 */
async function serverClusterNames(): Promise<string[]> {
  const response = await fetch(appUrl('config'), {
    credentials: 'include',
    headers: addBackstageAuthHeaders({ ...getHeadlampAPIHeaders() }),
  });
  if (!response.ok) {
    return [];
  }

  const config = await response.json();
  const clusters: Array<{ name?: string; meta_data?: Record<string, unknown> }> =
    config?.clusters ?? [];

  return clusters
    .filter(cluster => cluster.meta_data?.isStateless !== true)
    .map(cluster => cluster.name)
    .filter((name): name is string => !!name);
}

/**
 * Escapes only the bytes that the backend cookie Path escapes (WHATWG path
 * percent-encode set plus '%'), so browsers still send Path-scoped login
 * cookies for characters left unencoded in URL paths such as '+', ':', and '@'.
 */
function encodeCookiePathSegment(segment: string): string {
  return Array.from(new TextEncoder().encode(segment), byte =>
    byte <= 0x20 || byte >= 0x7f || '"#<>?`{}%'.includes(String.fromCharCode(byte))
      ? `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
      : String.fromCharCode(byte)
  ).join('');
}

/**
 * Tries each server-configured cluster's login in turn until one yields an
 * owner session, then asks open multiplexer sockets to reconnect.
 *
 * @returns Whether an owner session was established.
 */
async function tryEstablishDynamicOwnerSession(generation: number): Promise<boolean> {
  for (const cluster of await serverClusterNames()) {
    try {
      const endpoint = appUrl(`clusters/${encodeCookiePathSegment(cluster)}/dynamic-owner-session`);
      let response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: addBackstageAuthHeaders({ ...getHeadlampAPIHeaders() }),
      });
      if (
        response.status === 409 &&
        response.headers.get('X-Headlamp-Dynamic-Owner-Retry') === 'required'
      ) {
        response = await fetch(endpoint, {
          method: 'POST',
          credentials: 'include',
          headers: addBackstageAuthHeaders({ ...getHeadlampAPIHeaders() }),
        });
      }
      if (generation !== credentialGeneration) return false;
      if (response.ok) {
        // A shared multiplexer socket opened before this session cannot
        // present it, so reconnect only that credential-sensitive path.
        window.dispatchEvent(new CustomEvent('headlamp-dynamic-owner-changed'));
        return true;
      }
    } catch (err) {
      console.debug('Could not establish a dynamic owner session with cluster', cluster, err);
    }
  }

  return false;
}

/**
 * Exchanges the Headlamp login of a server-configured cluster for the
 * short-lived owner session that shared deployments require for stateless
 * clusters. The login cookie is path-scoped to its own cluster, so it never
 * reaches stateless cluster requests directly. Concurrent callers share one
 * attempt.
 *
 * @returns Whether an owner session was established.
 */
export function establishDynamicOwnerSession(): Promise<boolean> {
  if (!pendingSession) {
    const generation = credentialGeneration;
    const attempt = tryEstablishDynamicOwnerSession(generation)
      .catch(err => {
        console.debug('Could not establish a dynamic owner session', err);
        return false;
      })
      .finally(() => {
        if (pendingSession === attempt) pendingSession = null;
      });
    pendingSession = attempt;
  }

  return pendingSession;
}
