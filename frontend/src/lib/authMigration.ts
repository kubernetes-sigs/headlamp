/*
 * Copyright 2026 The Kubernetes Authors.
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
import { encodeClusterRoute } from './clusterRoute';
import { makeUrl } from './k8s/api/v2/makeUrl';

const migrations = new Map<string, Promise<void>>();
const completedMigrations = new Set<string>();
const migrationGenerations = new Map<string, number>();
const migrationControllers = new Map<string, AbortController>();
const MIGRATION_TIMEOUT_MS = 5_000;
const HTTP_STATUS_UNAUTHORIZED = 401;
const HTTP_STATUS_CONFLICT = 409;
const IDENTITY_RESET_CHANNEL = 'headlamp-identity-reset';
const localAuthLocks = new Map<string, Promise<void>>();

const identityResetChannel =
  typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel(IDENTITY_RESET_CHANNEL);
if (identityResetChannel) {
  identityResetChannel.onmessage = (event: MessageEvent) => {
    const cluster = event.data?.cluster;
    invalidateClusterAuthMigration(typeof cluster === 'string' && cluster ? cluster : undefined);
  };
}

export function invalidateClusterAuthMigration(cluster?: string, notifyOtherTabs = false) {
  const affectedClusters = cluster ? [cluster] : [...migrationControllers.keys()];
  for (const affectedCluster of affectedClusters) {
    migrationControllers.get(affectedCluster)?.abort();
    migrationControllers.delete(affectedCluster);
    migrations.delete(affectedCluster);
  }

  if (notifyOtherTabs) {
    identityResetChannel?.postMessage({ cluster });
  }

  if (cluster) {
    completedMigrations.delete(cluster);
    migrationGenerations.set(cluster, (migrationGenerations.get(cluster) ?? 0) + 1);
    return;
  }

  completedMigrations.clear();
  for (const key of migrationGenerations.keys()) {
    migrationGenerations.set(key, (migrationGenerations.get(key) ?? 0) + 1);
  }
}

export async function withClusterAuthLock<T>(
  cluster: string,
  operation: () => Promise<T>
): Promise<T> {
  const lockName = `headlamp-auth:${encodeURIComponent(cluster)}`;
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(lockName, operation);
  }

  const previous = localAuthLocks.get(cluster) ?? Promise.resolve();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => barrier);
  localAuthLocks.set(cluster, tail);

  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (localAuthLocks.get(cluster) === tail) {
      localAuthLocks.delete(cluster);
    }
  }
}

function legacyClusterSegment(cluster: string): string {
  const forbidden = new Set(
    ['"', '#', '<', '>', '?', '`', '{', '}'].map(char => char.charCodeAt(0))
  );
  return Array.from(new TextEncoder().encode(cluster), byte => {
    if (byte <= 0x20 || byte >= 0x7f || forbidden.has(byte)) {
      return `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    return String.fromCharCode(byte);
  }).join('');
}

function waitForMigration(migration: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return migration;
  }

  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      abort();
      return;
    }

    signal.addEventListener('abort', abort, { once: true });
    migration.then(
      () => {
        signal.removeEventListener('abort', abort);
        resolve();
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      }
    );
  });
}

export function clusterAuthPathNeedsMigration(cluster: string): boolean {
  const segments = cluster.split('/');
  if (segments.some(segment => segment === '' || segment.includes('\\'))) {
    return false;
  }

  for (const segment of segments) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }

    if (decoded.split('/').some(part => part === '.' || part === '..')) {
      return false;
    }
  }

  return legacyClusterSegment(cluster) !== encodeClusterRoute(cluster);
}

export function migrateClusterAuthCookie(cluster: string, signal?: AbortSignal): Promise<void> {
  if (!clusterAuthPathNeedsMigration(cluster)) {
    return Promise.resolve();
  }

  if (completedMigrations.has(cluster)) {
    return Promise.resolve();
  }

  const pending = migrations.get(cluster);
  if (pending) {
    return waitForMigration(pending, signal);
  }

  const legacySegment = legacyClusterSegment(cluster);
  const controller = new AbortController();
  migrationControllers.set(cluster, controller);
  const generation = migrationGenerations.get(cluster) ?? 0;
  const migration = withClusterAuthLock(cluster, async () => {
    if (controller.signal.aborted || (migrationGenerations.get(cluster) ?? 0) !== generation) {
      return;
    }

    const timeout = window.setTimeout(() => controller.abort(), MIGRATION_TIMEOUT_MS);
    const requestOptions = {
      credentials: 'include' as RequestCredentials,
      signal: controller.signal,
      headers: addBackstageAuthHeaders(getHeadlampAPIHeaders()),
    };

    try {
      const canonicalResponse = await fetch(
        makeUrl([getAppUrl(), `/clusters/${encodeClusterRoute(cluster)}/has-auth-cookie`]),
        requestOptions
      );
      if (canonicalResponse.ok) {
        if ((migrationGenerations.get(cluster) ?? 0) === generation) {
          completedMigrations.add(cluster);
        }

        return;
      }

      if (canonicalResponse.status !== HTTP_STATUS_UNAUTHORIZED) {
        throw new Error('Failed to check canonical cluster authentication');
      }

      if ((migrationGenerations.get(cluster) ?? 0) !== generation) {
        return;
      }

      const response = await fetch(
        makeUrl([getAppUrl(), `/clusters/${legacySegment}/migrate-auth`]),
        {
          ...requestOptions,
          method: 'POST',
          headers: addBackstageAuthHeaders({
            'Content-Type': 'application/json',
            ...getHeadlampAPIHeaders(),
          }),
          body: JSON.stringify({ cluster }),
        }
      );
      if (response.status === HTTP_STATUS_CONFLICT) {
        if ((migrationGenerations.get(cluster) ?? 0) === generation) {
          completedMigrations.add(cluster);
        }

        return;
      }

      if (!response.ok) {
        throw new Error('Failed to migrate cluster authentication cookie');
      }

      if ((migrationGenerations.get(cluster) ?? 0) === generation) {
        completedMigrations.add(cluster);
      }
    } finally {
      window.clearTimeout(timeout);
    }
  })
    .catch(error => {
      migrations.delete(cluster);
      throw error;
    })
    .finally(() => {
      if (migrations.get(cluster) === migration) {
        migrations.delete(cluster);
      }
      if (migrationControllers.get(cluster) === controller) {
        migrationControllers.delete(cluster);
      }
    });
  migrations.set(cluster, migration);

  return waitForMigration(migration, signal);
}
