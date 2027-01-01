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

import type { TFunction } from 'i18next';
import type { KubeObject } from '../lib/k8s/KubeObject';
import type { CallbackActionOptions } from '../redux/clusterActionSlice';

/** How many failed items a message lists before it only counts the rest. */
const MAX_LISTED_FAILURES = 3;

interface BulkFailure {
  /** The item's name, with more details if other items share it. */
  name: string;
  error: Error & { status?: number };
}

/** Thrown when an action on several items failed for at least one of them. */
export class BulkActionError extends Error {
  constructor(public succeeded: number, public failures: BulkFailure[]) {
    super(failures.map(({ name, error }) => `${name}: ${error.message}`).join('\n'));
  }
}

/**
 * Gets the name to show for an item. If other items share its name, this adds the kind,
 * namespace or cluster that tells them apart.
 */
function getItemLabel(item: KubeObject, items: KubeObject[]): string {
  const { name, namespace } = item.metadata;
  const sameName = items.filter(other => other.metadata.name === name);

  let label = name;
  if (namespace && sameName.some(other => other.metadata.namespace !== namespace)) {
    label = `${namespace}/${label}`;
  }
  if (sameName.some(other => other.kind !== item.kind)) {
    label = `${item.kind} ${label}`;
  }
  if (sameName.some(other => other.cluster !== item.cluster)) {
    label = `${label} (${item.cluster})`;
  }
  return label;
}

/**
 * Runs an action on every item and waits for all of them, even if some fail.
 *
 * @param items - The items to run the action on.
 * @param action - The action to run on each item.
 * @throws A {@link BulkActionError} if any item failed. With a single item, its own error.
 */
export async function runBulkAction<T extends KubeObject>(
  items: T[],
  action: (item: T) => unknown
): Promise<void> {
  const results = await Promise.allSettled(items.map(async item => action(item)));

  const failures = results.flatMap((result, i): BulkFailure[] => {
    if (result.status === 'fulfilled') return [];
    const { reason } = result;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    return [{ name: getItemLabel(items[i], items), error }];
  });

  if (failures.length === 0) return;
  if (items.length === 1) throw failures[0].error;
  throw new BulkActionError(items.length - failures.length, failures);
}

/**
 * Makes the cluster action options that report the result of {@link runBulkAction}: a warning
 * if only some items failed, and an error if all of them did.
 *
 * @param t - The translation function.
 * @param errorMessage - The message for when every item failed.
 * @param partialMessage - Makes the message for when only some items failed.
 */
export function getBulkErrorOptions(
  t: TFunction,
  errorMessage: string,
  partialMessage: (succeeded: number, failed: number) => string
): Pick<CallbackActionOptions, 'errorMessage' | 'errorMessageFormatter' | 'errorOptions'> {
  const describeFailure = ({ name, error }: BulkFailure) => {
    if (error.status === 404) {
      return t('translation|{{ name }} not found', { name });
    }
    // Kubernetes errors usually name the item already, such as: pods "my-pod" is forbidden.
    return error.message.includes(`"${name}"`) ? error.message : `${name}: ${error.message}`;
  };

  return {
    errorMessage,
    errorMessageFormatter: error => {
      // An empty message keeps the default one.
      if (!(error instanceof BulkActionError)) return '';

      const { succeeded, failures } = error;
      const summary =
        succeeded > 0
          ? partialMessage(succeeded, failures.length)
          : errorMessage.replace(/\.$/, '');
      const lines = failures.slice(0, MAX_LISTED_FAILURES).map(describeFailure);
      const hidden = failures.length - lines.length;
      if (hidden > 0) {
        lines.push(t('translation|and {{ count }} more', { count: hidden }));
      }

      return lines.length === 1
        ? `${summary}: ${lines[0]}`
        : `${summary}:\n${lines.map(line => `• ${line}`).join('\n')}`;
    },
    errorOptions: error => ({
      variant: error instanceof BulkActionError && error.succeeded > 0 ? 'warning' : 'error',
    }),
  };
}
