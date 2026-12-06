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

// Keep lifecycle notifications independent of auth, Redux and schema transport
// imports so invalidation cannot introduce initialization cycles.
const listeners = new Set<(cluster?: string) => void>();
export function onSchemaCacheInvalidation(listener: (cluster?: string) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function invalidateSchemaCache(cluster?: string) {
  listeners.forEach(listener => listener(cluster));
}
// Messages carry cluster names only, never kubeconfig contents or credentials.
const channel =
  typeof window !== 'undefined' && typeof window.BroadcastChannel === 'function'
    ? new window.BroadcastChannel('headlamp-schema-invalidation')
    : undefined;
if (channel) {
  channel.onmessage = event => {
    const data = event.data;
    if (
      data &&
      typeof data === 'object' &&
      data.type === 'invalidate' &&
      (data.cluster === undefined || typeof data.cluster === 'string')
    ) {
      invalidateSchemaCache(data.cluster);
    }
  };
}
export function broadcastSchemaInvalidation(cluster?: string) {
  invalidateSchemaCache(cluster);
  channel?.postMessage({ type: 'invalidate', cluster });
}

// A backend's private revision key must never be shared with the browser. Scope
// observations to its public instance ID instead of comparing HMACs made by
// different replicas. A new instance invalidates once; known replicas can then
// alternate without repeatedly cancelling valid schema loads.
const revisionsByCluster = new Map<string, Map<string, string>>();
const maxRevisionSources = 32;

function connectionState(value: unknown) {
  if (!value || typeof value !== 'object') return { metadata: value, revision: undefined };
  const { connection_revision: revision, ...metadata } = value as Record<string, unknown>;
  return { metadata, revision: typeof revision === 'string' ? revision : undefined };
}

export function invalidateChangedConnections(
  previous: Record<string, unknown> | null,
  current: Record<string, unknown> | null
) {
  for (const name of new Set([...Object.keys(previous ?? {}), ...Object.keys(current ?? {})])) {
    const before = connectionState(previous?.[name]);
    const after = connectionState(current?.[name]);
    const metadataChanged = JSON.stringify(before.metadata) !== JSON.stringify(after.metadata);
    const separator = after.revision?.indexOf(':') ?? -1;
    if (separator <= 0) {
      // Old backends and stateless records have no replica-scoped revision.
      revisionsByCluster.delete(name);
      if (metadataChanged || before.revision !== after.revision) invalidateSchemaCache(name);
      continue;
    }
    const source = after.revision!.slice(0, separator);
    const revision = after.revision!.slice(separator + 1);
    const known = revisionsByCluster.get(name) ?? new Map<string, string>();
    if (metadataChanged) known.clear();
    if (metadataChanged || known.get(source) !== revision) invalidateSchemaCache(name);
    // Bound observations across replica restarts; evicted instances are treated
    // conservatively as new if they return. Removing a cluster clears the map.
    known.delete(source);
    known.set(source, revision);
    if (known.size > maxRevisionSources) known.delete(known.keys().next().value!);
    revisionsByCluster.set(name, known);
  }
}
