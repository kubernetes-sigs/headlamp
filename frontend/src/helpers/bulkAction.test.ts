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

import type { KubeObject } from '../lib/k8s/KubeObject';
import { BulkActionError, getBulkErrorOptions, runBulkAction } from './bulkAction';

const makeItems = (...names: string[]) =>
  names.map(name => ({ metadata: { name } } as unknown as KubeObject));

const apiError = (message: string, status: number) => Object.assign(new Error(message), { status });

// Fills in the values like i18next does.
const t = ((key: string, values: Record<string, unknown> = {}) =>
  key
    .replace('translation|', '')
    .replace(/{{ (\w+) }}/g, (_match, name) => String(values[name]))) as any;

/** Runs a bulk action where the given items fail, and returns the message and its variant. */
async function getResult(names: string[], errors: Record<string, unknown>) {
  const { errorMessageFormatter, errorOptions } = getBulkErrorOptions(
    t,
    `Error deleting ${names.length} items.`,
    (succeeded, failed) => `${succeeded} items deleted, ${failed} failed`
  );
  const error = await runBulkAction(makeItems(...names), async item => {
    if (item.metadata.name in errors) throw errors[item.metadata.name];
  }).catch(err => err);

  return {
    error,
    message: errorMessageFormatter!(error),
    variant: (errorOptions as (error: Error) => { variant: string })(error).variant,
  };
}

describe('runBulkAction', () => {
  it('runs the action on every item, even after one fails', async () => {
    const action = vi.fn(item => {
      if (item.metadata.name === 'a') throw new Error('failed');
    });

    await expect(runBulkAction(makeItems('a', 'b', 'c'), action)).rejects.toMatchObject({
      succeeded: 2,
      failures: [{ name: 'a' }],
    });
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('waits for the slow items before it reports a failure', async () => {
    let slowItemDone = false;
    const run = runBulkAction(makeItems('fails', 'slow'), async item => {
      if (item.metadata.name === 'fails') throw new Error('failed');
      await new Promise(resolve => setTimeout(resolve, 20));
      slowItemDone = true;
    });

    await expect(run).rejects.toBeInstanceOf(BulkActionError);
    expect(slowItemDone).toBe(true);
  });

  it('resolves when every item succeeds', async () => {
    await expect(runBulkAction(makeItems('a', 'b'), async () => {})).resolves.toBeUndefined();
  });

  it('keeps the original error for a single item', async () => {
    const original = new Error('failed');
    const { error, message, variant } = await getResult(['a'], { a: original });

    expect(error).toBe(original);
    expect(message).toBe('');
    expect(variant).toBe('error');
  });
});

describe('getBulkErrorOptions', () => {
  it('warns about a partial failure and names the failed item', async () => {
    const { message, variant } = await getResult(['bulk-1', 'bulk-2', 'bulk-3'], {
      'bulk-2': apiError('Not Found - configmaps "bulk-2" not found', 404),
    });

    expect(message).toBe('2 items deleted, 1 failed: bulk-2 not found');
    expect(variant).toBe('warning');
  });

  it('shows an error when every item failed', async () => {
    const { message, variant } = await getResult(['a', 'b'], {
      a: apiError('Forbidden - pods "a" is forbidden', 403),
      b: 'Unreachable',
    });

    expect(message).toBe(
      'Error deleting 2 items:\n• Forbidden - pods "a" is forbidden\n• b: Unreachable'
    );
    expect(variant).toBe('error');
  });

  it.each([
    ['namespace', { metadata: { name: 'web', namespace: 'team-b' } }, 'team-a/web'],
    ['kind', { kind: 'StatefulSet' }, 'Deployment web'],
    ['cluster', { cluster: 'prod' }, 'web (dev)'],
  ])('tells items with the same name apart by %s', async (_field, difference, label) => {
    const item = {
      kind: 'Deployment',
      cluster: 'dev',
      metadata: { name: 'web', namespace: 'team-a' },
    };
    const items = [item, { ...item, ...difference }] as unknown as KubeObject[];
    const { errorMessageFormatter } = getBulkErrorOptions(t, 'Error', () => '1 failed');
    const getMessage = async (failure: Error) =>
      errorMessageFormatter!(
        await runBulkAction(items, async current => {
          if (current === items[0]) throw failure;
        }).catch(err => err)
      );

    expect(await getMessage(apiError('', 404))).toBe(`1 failed: ${label} not found`);
    expect(await getMessage(apiError('"web" is forbidden', 403))).toBe(
      `1 failed: ${label}: "web" is forbidden`
    );
  });

  it('lists the first three failed items and counts the rest', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const errors = Object.fromEntries(names.map(name => [name, apiError('', 404)]));
    const { message } = await getResult([...names, 'f'], errors);

    expect(message).toBe(
      '1 items deleted, 5 failed:\n• a not found\n• b not found\n• c not found\n• and 2 more'
    );
  });
});
