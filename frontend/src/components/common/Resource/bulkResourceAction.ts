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

import i18next from 'i18next';

interface BulkResource {
  cluster: string;
  kind: string;
  metadata: { name: string; namespace?: string };
}

const MAX_DISPLAYED_FAILURES = 5;

/** Wait for every request and report partial outcomes without retrying any mutations. */
export async function runBulkResourceAction<T extends BulkResource>(
  items: readonly T[],
  action: (item: T) => unknown
): Promise<void> {
  const results = await Promise.allSettled(items.map(async item => action(item)));
  const failures = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [];
    const item = items[index];
    const identity = [item.cluster, item.metadata.namespace, `${item.kind}/${item.metadata.name}`]
      .filter(Boolean)
      .join(' / ');
    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return [`${identity}: ${reason}`];
  });

  if (failures.length === 0) return;

  const lines = [
    i18next.t('translation|{{ succeeded }} of {{ total }} operations succeeded.', {
      succeeded: items.length - failures.length,
      total: items.length,
    }),
    ...failures.slice(0, MAX_DISPLAYED_FAILURES),
  ];
  if (failures.length > MAX_DISPLAYED_FAILURES) {
    lines.push(
      i18next.t('translation|Additional failed operations: {{ count }}', {
        count: failures.length - MAX_DISPLAYED_FAILURES,
      })
    );
  }
  throw new Error(lines.join('\n'));
}
