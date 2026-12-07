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

import { describe, expect, it, vi } from 'vitest';
import { runBulkResourceAction } from './bulkResourceAction';

vi.mock('i18next', () => ({
  default: {
    t: (key: string, values: Record<string, number>) =>
      key.replace(/\{\{ (\w+) \}\}/g, (_, name) => String(values[name])),
  },
}));

function resource(name: string, cluster = 'east') {
  return { cluster, kind: 'Deployment', metadata: { namespace: 'apps', name } };
}

describe('runBulkResourceAction', () => {
  it('completes normally when all operations succeed', async () => {
    const action = vi.fn().mockResolvedValue(undefined);
    const result = runBulkResourceAction([resource('a'), resource('b')], action);
    await expect(result).resolves.toBeUndefined();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('waits for outstanding requests before reporting a partial failure', async () => {
    let complete!: () => void;
    const pending = new Promise<void>(resolve => {
      complete = resolve;
    });
    const action = vi.fn();
    action.mockRejectedValueOnce(new Error('Forbidden')).mockReturnValueOnce(pending);
    const settled = vi.fn();
    const result = runBulkResourceAction([resource('a'), resource('b', 'west')], action);
    void result.then(settled, settled);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    complete();
    await expect(result).rejects.toThrow('1 of 2 operations succeeded.');
    await expect(result).rejects.toThrow('east / apps / Deployment/a: Forbidden');
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('captures synchronous failures without skipping other resources', async () => {
    const action = vi.fn(item => {
      if (item.metadata.name === 'a') throw new Error('Invalid');
    });
    const result = runBulkResourceAction([resource('a'), resource('b')], action);
    await expect(result).rejects.toThrow('east / apps / Deployment/a: Invalid');
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('bounds the number of failed resources displayed', async () => {
    const items = Array.from({ length: 7 }, (_, index) => resource(`app-${index}`));
    const result = runBulkResourceAction(items, () => Promise.reject(new Error('Unavailable')));
    await expect(result).rejects.toThrow('Additional failed operations: 2');
    await expect(result).rejects.toThrow('0 of 7 operations succeeded.');
    await expect(result).rejects.not.toThrow('Deployment/app-6');
  });
});
