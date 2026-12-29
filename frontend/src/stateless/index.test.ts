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

import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { IDBDatabase } from 'fake-indexeddb';
import * as jsyaml from 'js-yaml';
import { clusterPreOpenOptions } from '../lib/clusterPreOpen';
import type { Cluster } from '../lib/k8s/cluster';
import { getRequestKubeconfig, observeDiscoveryRouteChanges } from '../lib/k8s/discoveryOrigin';
import {
  beginClusterConnectionPreparation,
  beginClusterPreparationRun,
  beginPreparationOwnedKubeconfigMutation,
  completeClusterConnectionPreparation,
  getAcceptedStoredKubeconfig,
  getCompletedClusterConnection,
  getPreparedClusterConnection,
  releaseClusterConnectionPreparation,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
} from '../lib/preparedClusterConnection';
import { hasClusterPreOpenHooks, runClusterPreOpenHooks } from '../plugin/clusterPreOpen';
import {
  setConfig,
  setStatelessClustersUnavailable,
  setStatelessConfig,
  setStatelessConfigError,
} from '../redux/configSlice';
import store from '../redux/stores/store';
import { enqueueConfigOperation } from './configOperationQueue';
import { deleteClusterKubeconfig } from './deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from './findKubeconfigByClusterName';
import {
  fetchStatelessClusterKubeConfigs,
  findAndReplaceKubeconfig,
  getStatelessClusterKubeConfigs,
  mergeStatelessConfigState,
  storeStatelessClusterKubeconfig,
  toStatelessConfigState,
} from './index';
import { updateStatelessClusterKubeconfig } from './updateStatelessClusterKubeconfig';

rstest.mock('../lib/k8s/api/v1/clusterRequests', () => {
  const actual = testRunner.requireActual<typeof import('../lib/k8s/api/v1/clusterRequests')>(
    '../lib/k8s/api/v1/clusterRequests'
  ) as any;
  return { ...actual, request: testRunner.fn() };
});

rstest.mock('../plugin/clusterPreOpen', () => ({
  hasClusterPreOpenHooks: testRunner.fn(() => false),
  runClusterPreOpenHooks: testRunner.fn(),
}));
import { request } from '../lib/k8s/api/v1/clusterRequests';

async function failNextDatabaseOpen() {
  const name = 'tag-read-error';
  await new Promise<void>((resolve, reject) => {
    const opening = indexedDB.open(name, 2);
    opening.onsuccess = () => {
      opening.result.close();
      resolve();
    };
    opening.onerror = () => reject(opening.error);
  });
  const open = indexedDB.open.bind(indexedDB);
  return testRunner.spyOn(indexedDB, 'open').mockImplementationOnce(() => open(name, 1));
}

describe('IndexedDB failures', () => {
  afterEach(async () => {
    testRunner.restoreAllMocks();
    indexedDB.deleteDatabase('tag-read-error');
    await new Promise<void>((resolve, reject) => {
      const opening = indexedDB.open('kubeconfigs', 1);
      opening.onupgradeneeded = () => {
        opening.result.createObjectStore('kubeconfigStore', {
          keyPath: 'id',
          autoIncrement: true,
        });
      };
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        const transaction = db.transaction('kubeconfigStore', 'readwrite');
        transaction.objectStore('kubeconfigStore').clear();
        transaction.oncomplete = () => {
          db.close();
          resolve();
        };
        transaction.onabort = () => reject(transaction.error);
      };
    });
  });

  it('rejects an aborted add transaction without publishing its prepared snapshot', async () => {
    const original = btoa('apiVersion: v1\nkind: Config\ncontexts: []');
    const replacement = btoa(
      'apiVersion: v1\nkind: Config\ncontexts:\n- name: cluster-a\n  context: {}'
    );
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('cluster-a', { stored: true, kubeconfig: original });
    const transaction = IDBDatabase.prototype.transaction;
    const spy = rs
      .spyOn(IDBDatabase.prototype, 'transaction')
      .mockImplementation(function (this: IDBDatabase, ...args) {
        const tx = transaction.apply(this, args);
        if (args[1] === 'readwrite') {
          const objectStore = tx.objectStore('kubeconfigStore');
          const add = objectStore.add.bind(objectStore);
          testRunner.spyOn(objectStore, 'add').mockImplementation(value => {
            const request = add(value);
            request.addEventListener('success', () => tx.abort());
            return request;
          });
        }
        return tx;
      });
    try {
      await expect(storeStatelessClusterKubeconfig(replacement)).rejects.toBeDefined();
      expect(getCompletedClusterConnection('cluster-a')?.kubeconfig).toBe(original);
    } finally {
      spy.mockRestore();
    }
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([original]);
  });

  it.each([
    ['read', () => getStatelessClusterKubeConfigs()],
    ['write', () => storeStatelessClusterKubeconfig('document')],
    ['lookup', () => findKubeconfigByClusterName('test')],
    ['delete', () => deleteClusterKubeconfig('test')],
    ['rename', () => updateStatelessClusterKubeconfig('', 'new', 'test')],
  ] as const)('rejects a failed %s open with the original error', async (_, operation) => {
    await failNextDatabaseOpen();
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    await expect(operation()).rejects.toMatchObject({ name: 'VersionError' });
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ name: 'VersionError' }));
  });

  it('rejects a synchronous open failure instead of leaving an async executor pending', async () => {
    const error = new Error('IndexedDB unavailable');
    testRunner.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw error;
    });
    await expect(getStatelessClusterKubeConfigs()).rejects.toBe(error);
    await expect(storeStatelessClusterKubeconfig('document')).rejects.toBe(error);
  });

  it('rolls back preparation markers when an import cannot open storage', async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
contexts:
- name: active
  context: {}
`);
    completeClusterConnectionPreparation('active', {
      stored: false,
      kubeconfig: null,
    });
    await failNextDatabaseOpen();
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    await expect(storeStatelessClusterKubeconfig(kubeconfig)).rejects.toMatchObject({
      name: 'VersionError',
    });
    expect(getPreparedClusterConnection('active')).toBeUndefined();
    logged.mockRestore();
  });

  it('rolls back preparation markers when transaction setup throws', async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
contexts:
- name: active
  context: {}
`);
    const error = new Error('transaction unavailable');
    completeClusterConnectionPreparation('active', {
      stored: false,
      kubeconfig: null,
    });
    testRunner.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      throw error;
    });

    await expect(storeStatelessClusterKubeconfig(kubeconfig)).rejects.toBe(error);
    expect(getPreparedClusterConnection('active')).toBeUndefined();
  });

  it('rejects an aborted read transaction and allows a subsequent read', async () => {
    await getStatelessClusterKubeConfigs();
    const transaction = IDBDatabase.prototype.transaction;
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const abort = rs
      .spyOn(IDBDatabase.prototype, 'transaction')
      .mockImplementationOnce(function (this: IDBDatabase, ...args) {
        const reading = transaction.apply(this, args);
        queueMicrotask(() => reading.abort());
        return reading;
      });
    await expect(getStatelessClusterKubeConfigs()).rejects.toThrow('Failed to read IndexedDB');
    expect(logged).toHaveBeenCalledWith(expect.any(Error));
    abort.mockRestore();
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual(expect.any(Array));
  });

  it('rejects a transaction aborted after the final cursor event', async () => {
    const cursorRequest: { onsuccess?: (event: Event) => void } = {};
    const transaction = {
      error: null,
      objectStore: () => ({ openCursor: () => cursorRequest }),
    } as unknown as IDBTransaction;
    const close = testRunner.fn();
    const openRequest = {} as IDBOpenDBRequest;
    const open = testRunner.spyOn(indexedDB, 'open').mockReturnValue(openRequest);
    const error = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = getStatelessClusterKubeConfigs();
      openRequest.onsuccess?.({
        target: { result: { close, transaction: () => transaction } },
      } as unknown as Event);
      cursorRequest.onsuccess?.({
        target: { result: null },
      } as unknown as Event);
      transaction.onabort?.(new Event('abort'));

      await expect(result).rejects.toThrow('Failed to read IndexedDB');
      expect(close).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
      error.mockRestore();
    }
  });

  it('rejects a failed transaction start instead of stalling a read', async () => {
    await getStatelessClusterKubeConfigs();
    const error = new Error('transaction unavailable');
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      throw error;
    });
    await expect(getStatelessClusterKubeConfigs()).rejects.toBe(error);
  });

  it.each([
    ['lookup', () => findKubeconfigByClusterName('test')],
    ['delete', () => deleteClusterKubeconfig('test')],
    ['rename', () => updateStatelessClusterKubeconfig('', 'new', 'test')],
  ] as const)(
    'rejects %s cursor processing errors and releases the queue',
    async (kind, operation) => {
      await storeStatelessClusterKubeconfig(btoa(`contexts: [invalid yaml\n# ${kind}`));
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      const warning = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
      if (kind === 'lookup' || kind === 'delete') {
        await expect(enqueueConfigOperation<unknown>(operation)).resolves.toBeNull();
        expect(warning).toHaveBeenCalled();
      } else {
        await expect(enqueueConfigOperation<unknown>(operation)).rejects.toBeInstanceOf(Error);
      }
      await expect(enqueueConfigOperation(async () => 'released')).resolves.toBe('released');
    }
  );

  it('rejects when reading the IndexedDB cursor fails', async () => {
    const cursorRequest: {
      onsuccess?: (event: Event) => void;
      onerror?: (event: Event) => void;
    } = {};
    const openRequest: {
      onupgradeneeded?: (event: any) => void;
      onsuccess?: (event: any) => void;
      onerror?: (event: Event) => void;
    } = {};
    const openSpy = testRunner
      .spyOn(indexedDB, 'open')
      .mockReturnValue(openRequest as IDBOpenDBRequest);
    const errorSpy = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const cursorError = new DOMException('Cursor failed', 'UnknownError');

    try {
      const result = getStatelessClusterKubeConfigs();
      openRequest.onsuccess?.({
        target: {
          result: {
            close: testRunner.fn(),
            transaction: () => ({
              objectStore: () => ({ openCursor: () => cursorRequest }),
            }),
          },
        },
      });
      cursorRequest.onerror?.({
        target: { error: cursorError },
      } as unknown as Event);

      await expect(result).rejects.toBe(cursorError);
    } finally {
      errorSpy.mockRestore();
      openSpy.mockRestore();
    }
  });
});

describe('findAndReplaceKubeconfig', () => {
  beforeEach(() => {
    // Clear any existing data
    localStorage.clear();
    resetPreparedClusterConnections();
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  });

  afterEach(async () => {
    // Clear the object store instead of deleting the database
    return new Promise<void>(resolve => {
      const request = indexedDB.open('kubeconfigs', 1);
      request.onsuccess = event => {
        const db = (event.target as any).result;
        if (db) {
          const transaction = db.transaction(['kubeconfigStore'], 'readwrite');
          const store = transaction.objectStore('kubeconfigStore');
          const clearRequest = store.clear();
          clearRequest.onsuccess = () => {
            db.close();
            resolve();
          };
          clearRequest.onerror = () => {
            db.close();
            resolve();
          };
        } else {
          resolve();
        }
      };
      request.onerror = () => resolve();
    });
  });

  it('rejects stale explicit preparation before storage and aborts an active transaction', async () => {
    const kubeconfig = btoa('contexts:\n- name: active\n  context: {}');
    const controller = new AbortController();
    const run = beginClusterPreparationRun('active', controller.signal);
    const transaction = IDBDatabase.prototype.transaction;
    const spy = rs
      .spyOn(IDBDatabase.prototype, 'transaction')
      .mockImplementation(function (this: IDBDatabase, ...args) {
        const tx = transaction.apply(this, args);
        if (args[1] === 'readwrite') {
          const objectStore = tx.objectStore('kubeconfigStore');
          const add = objectStore.add.bind(objectStore);
          testRunner.spyOn(objectStore, 'add').mockImplementation(value => {
            const request = add(value);
            request.addEventListener('success', () => controller.abort());
            return request;
          });
        }
        return tx;
      });
    try {
      await expect(
        storeStatelessClusterKubeconfig(kubeconfig, undefined, true, run.id)
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([]);
      await expect(
        storeStatelessClusterKubeconfig(kubeconfig, undefined, true, run.id)
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      spy.mockRestore();
      run.release();
    }
  });

  const replacementDocument = (names: string[], server = 'https://original.example') =>
    btoa(
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        contexts: names.map(name => ({ name, context: { cluster: name, user: name } })),
        clusters: names.map(name => ({
          name,
          cluster: { server: name === 'cluster-a' ? server : `https://${name}.example` },
        })),
        users: names.map(name => ({ name, user: { token: name } })),
        'current-context': names[0],
      })
    );

  it.each([
    ['explicit', 'lookup'],
    ['explicit', 'insertion'],
    ['inferred', 'lookup'],
    ['inferred', 'insertion'],
  ] as const)(
    'preserves the original and siblings when an %s hook is cancelled during %s',
    async (ownership, timing) => {
      const original = replacementDocument(['cluster-a', 'sibling']);
      const unrelated = replacementDocument(['unrelated']);
      const replacement = replacementDocument(['cluster-a'], 'https://replacement.example');
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
      await storeStatelessClusterKubeconfig(original);
      await storeStatelessClusterKubeconfig(unrelated);
      completeClusterConnectionPreparation('cluster-a', { stored: true, kubeconfig: original });
      const controller = new AbortController();
      const run = beginClusterPreparationRun('cluster-a', controller.signal);
      const transaction = IDBDatabase.prototype.transaction;
      let insertions = 0;
      const spy = rs
        .spyOn(IDBDatabase.prototype, 'transaction')
        .mockImplementation(function (this: IDBDatabase, ...args) {
          const tx = transaction.apply(this, args);
          if (timing === 'lookup' && args[1] === 'readonly') {
            tx.addEventListener('complete', () => controller.abort(), { once: true });
          } else if (timing === 'insertion' && args[1] === 'readwrite') {
            const objectStore = tx.objectStore('kubeconfigStore');
            const add = objectStore.add.bind(objectStore);
            testRunner.spyOn(objectStore, 'add').mockImplementation(value => {
              const request = add(value);
              insertions++;
              request.addEventListener('success', () => controller.abort(), { once: true });
              return request;
            });
          }
          return tx;
        });
      const log = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          findAndReplaceKubeconfig(
            'cluster-a',
            replacement,
            true,
            ownership === 'explicit' ? run.id : undefined
          )
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(insertions).toBe(timing === 'insertion' ? 1 : 0);
        expect(getCompletedClusterConnection('cluster-a')?.kubeconfig).toBe(original);
      } finally {
        spy.mockRestore();
        log.mockRestore();
        run.release();
      }
      await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([original, unrelated]);
      await expect(findKubeconfigByClusterName('cluster-a')).resolves.toBe(original);
      await expect(findKubeconfigByClusterName('sibling')).resolves.toBe(original);
      testRunner.mocked(request).mockResolvedValueOnce({ clusters: [] });
      await fetchStatelessClusterKubeConfigs(store.dispatch);
      expect(request).toHaveBeenLastCalledWith(
        '/parseKubeConfig',
        expect.objectContaining({ body: JSON.stringify({ kubeconfigs: [original, unrelated] }) }),
        false,
        false
      );
    }
  );

  it.each(['explicit', 'inferred'] as const)(
    'commits a successful %s replacement while retaining sibling contexts',
    async ownership => {
      const original = replacementDocument(['cluster-a', 'sibling']);
      const unrelated = replacementDocument(['unrelated']);
      const replacement = replacementDocument(['cluster-a'], 'https://replacement.example');
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
      await storeStatelessClusterKubeconfig(original);
      await storeStatelessClusterKubeconfig(unrelated);
      const controller = new AbortController();
      const run = beginClusterPreparationRun('cluster-a', controller.signal);
      try {
        await findAndReplaceKubeconfig(
          'cluster-a',
          replacement,
          true,
          ownership === 'explicit' ? run.id : undefined
        );
        expect(controller.signal.aborted).toBe(false);
        const inventory = await getStatelessClusterKubeConfigs();
        expect(inventory).toHaveLength(3);
        expect(inventory).toContain(unrelated);
        expect(inventory).toContain(replacement);
        const sibling = await findKubeconfigByClusterName('sibling');
        expect(sibling).not.toBeNull();
        expect(jsyaml.load(atob(sibling!))).toMatchObject({
          contexts: [{ name: 'sibling' }],
          clusters: [{ name: 'sibling' }],
          users: [{ name: 'sibling' }],
          'current-context': 'sibling',
        });
        await expect(findKubeconfigByClusterName('cluster-a')).resolves.toBe(replacement);
      } finally {
        run.release();
      }
    }
  );

  it('releases connection pins when replacement storage fails', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
`);
    const replacement = btoa(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: replacement
    user: replacement
`);
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('cluster-a', {
      stored: true,
      kubeconfig: original,
    });
    const transaction = IDBDatabase.prototype.transaction;
    const failure = new Error('replacement storage failed');
    const transactionSpy = rs
      .spyOn(IDBDatabase.prototype, 'transaction')
      .mockImplementation(function (this: IDBDatabase, ...args) {
        if (args[1] === 'readwrite') {
          throw failure;
        }
        return transaction.apply(this, args);
      });

    try {
      await expect(findAndReplaceKubeconfig('cluster-a', replacement)).rejects.toBe(failure);
      expect(beginClusterConnectionPreparation('cluster-a')).toBe(true);
      releaseClusterConnectionPreparation('cluster-a');
    } finally {
      transactionSpy.mockRestore();
    }
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([original]);
  });

  it('uses the last stored document for an overlapping custom alias', async () => {
    const first = btoa(`apiVersion: v1
kind: Config
contexts:
- name: first
  context:
    cluster: first
    user: first
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    const last = btoa(`apiVersion: v1
kind: Config
contexts:
- name: last
  context:
    cluster: last
    user: last
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    await storeStatelessClusterKubeconfig(first);
    await storeStatelessClusterKubeconfig(last);

    await expect(findKubeconfigByClusterName('cluster-a')).resolves.toBe(last);
  });

  it('renames the last stored document for an overlapping custom alias', async () => {
    const first = btoa(`apiVersion: v1
kind: Config
contexts:
- name: first
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    const last = btoa(`apiVersion: v1
kind: Config
contexts:
- name: last
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    await storeStatelessClusterKubeconfig(first);
    await storeStatelessClusterKubeconfig(last);

    await updateStatelessClusterKubeconfig(last, 'renamed', 'cluster-a');

    await expect(findKubeconfigByClusterName('cluster-a')).resolves.toBe(first);
    await expect(findKubeconfigByClusterName('renamed')).resolves.not.toBeNull();
  });

  it('mutates the effective old name instead of a newer raw-name collision', async () => {
    const old = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context: {}
`);
    const newer = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: renamed
`);
    await storeStatelessClusterKubeconfig(old);
    await storeStatelessClusterKubeconfig(newer);

    await expect(findKubeconfigByClusterName('prod')).resolves.toBe(old);
    await updateStatelessClusterKubeconfig(old, 'old-renamed', 'prod');

    await expect(findKubeconfigByClusterName('renamed')).resolves.toBe(newer);
    await expect(findKubeconfigByClusterName('old-renamed')).resolves.not.toBeNull();
  });

  it('replaces the effective stored context instead of a newer raw-name collision', async () => {
    const old = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context: {}
`);
    const newer = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: renamed
`);
    const refreshed = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context:
    cluster: refreshed
`);
    await storeStatelessClusterKubeconfig(old);
    await storeStatelessClusterKubeconfig(newer);

    await findAndReplaceKubeconfig('prod', refreshed, true);

    expect(await getStatelessClusterKubeConfigs()).toEqual([newer, refreshed]);
    expect(await findKubeconfigByClusterName('renamed')).toBe(newer);
    expect(await findKubeconfigByClusterName('prod')).toBe(refreshed);
  });

  it('deletes the last stored document for an overlapping custom alias', async () => {
    const first = btoa(`apiVersion: v1
kind: Config
contexts:
- name: first
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    const last = btoa(`apiVersion: v1
kind: Config
contexts:
- name: last
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: cluster-a
`);
    await storeStatelessClusterKubeconfig(first);
    await storeStatelessClusterKubeconfig(last);

    await deleteClusterKubeconfig('cluster-a');

    await expect(findKubeconfigByClusterName('cluster-a')).resolves.toBe(first);
  });

  it('deletes the effective old name without touching a newer custom name', async () => {
    const old = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context: {}
`);
    const newer = btoa(`apiVersion: v1
kind: Config
contexts:
- name: prod
  context:
    extensions:
    - name: headlamp_info
      extension:
        customName: renamed
`);
    await storeStatelessClusterKubeconfig(old);
    await storeStatelessClusterKubeconfig(newer);

    await deleteClusterKubeconfig('prod');

    await expect(findKubeconfigByClusterName('prod')).resolves.toBeNull();
    await expect(findKubeconfigByClusterName('renamed')).resolves.toBe(newer);
  });

  it('resolves an exact incoming raw/effective pair before a newer display alias collision', async () => {
    const document = (raw: string, custom: string, token: string) =>
      btoa(
        JSON.stringify({
          contexts: [
            {
              name: raw,
              context: {
                user: raw,
                extensions: [{ name: 'headlamp_info', extension: { customName: custom } }],
              },
            },
          ],
          users: [{ name: raw, user: { token } }],
        })
      );
    const original = document('raw', 'Display', 'old');
    const collision = document('another', 'raw', 'other');
    const refreshed = document('raw', 'Display', 'new');
    await storeStatelessClusterKubeconfig(original);
    await storeStatelessClusterKubeconfig(collision);
    await findAndReplaceKubeconfig('raw', refreshed);
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([collision, refreshed]);
  });

  it('rejects an ambiguous raw display alias instead of replacing the unrelated document', async () => {
    const document = (raw: string, custom: string) =>
      btoa(
        JSON.stringify({
          contexts: [
            {
              name: raw,
              context: {
                extensions: [{ name: 'headlamp_info', extension: { customName: custom } }],
              },
            },
          ],
        })
      );
    const collision = document('another', 'raw');
    const replacement = document('raw', 'Display');
    await storeStatelessClusterKubeconfig(collision);
    await expect(findAndReplaceKubeconfig('raw', replacement, true)).rejects.toThrow('Ambiguous');
    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([collision]);
  });

  it('should store first kubeconfig and verify it exists', async () => {
    const kubeconfig1 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://test-cluster.example.com
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-user
users:
- name: test-user
  user:
    token: test-token-1
extensions:
- name: headlamp_info
  extension:
    cluster_name: test-cluster`);

    await storeStatelessClusterKubeconfig(kubeconfig1);

    const configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(1);
    expect(configs[0]).toBe(kubeconfig1);
  });

  it('should store second kubeconfig and verify 2 exist', async () => {
    const kubeconfig1 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://test-cluster.example.com
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-user
users:
- name: test-user
  user:
    token: test-token-1
extensions:
- name: headlamp_info
  extension:
    cluster_name: test-cluster`);

    const kubeconfig2 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: second-cluster
  cluster:
    server: https://second-cluster.example.com
contexts:
- name: second-cluster
  context:
    cluster: second-cluster
    user: second-user
users:
- name: second-user
  user:
    token: test-token-2
extensions:
- name: headlamp_info
  extension:
    cluster_name: second-cluster`);

    await storeStatelessClusterKubeconfig(kubeconfig1);
    await storeStatelessClusterKubeconfig(kubeconfig2);

    const configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(2);
    expect(configs).toContain(kubeconfig1);
    expect(configs).toContain(kubeconfig2);
  });

  it('should find and replace existing kubeconfig', async () => {
    const kubeconfig1 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://test-cluster.example.com
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-user
users:
- name: test-user
  user:
    token: test-token-1
extensions:
- name: headlamp_info
  extension:
    cluster_name: test-cluster`);

    const kubeconfig2 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: second-cluster
  cluster:
    server: https://second-cluster.example.com
contexts:
- name: second-cluster
  context:
    cluster: second-cluster
    user: second-user
users:
- name: second-user
  user:
    token: test-token-2
extensions:
- name: headlamp_info
  extension:
    cluster_name: second-cluster`);

    const replacementKubeconfig = btoa(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://test-cluster-replaced.example.com
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-user
users:
- name: test-user
  user:
    token: test-token-replaced
extensions:
- name: headlamp_info
  extension:
    cluster_name: test-cluster`);

    // Store initial kubeconfigs
    await storeStatelessClusterKubeconfig(kubeconfig1);
    await storeStatelessClusterKubeconfig(kubeconfig2);

    // Verify initial state
    let configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(2);

    // Replace the first kubeconfig
    await findAndReplaceKubeconfig('test-cluster', replacementKubeconfig);

    // Verify replacement
    configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(2);
    expect(configs).toContain(replacementKubeconfig);
    expect(configs).toContain(kubeconfig2);
  });

  it('publishes refreshed Backstage credentials for an open no-hook connection', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster: {}
users:
- name: backstage
  user:
    token: old
`);
    const refreshed = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster: {}
users:
- name: backstage
  user:
    token: refreshed
`);
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('backstage', {
      stored: true,
      kubeconfig: original,
    });

    await findAndReplaceKubeconfig('backstage', refreshed);

    beginClusterConnectionPreparation('backstage');
    expect(getPreparedClusterConnection('backstage')).toEqual({
      stored: true,
      kubeconfig: refreshed,
    });
  });

  it('publishes credential-only Backstage refreshes without rerunning registered hooks', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster:
    server: https://backstage.example
users:
- name: backstage
  user:
    token: old
`);
    const refreshed = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster:
    server: https://backstage.example
users:
- name: backstage
  user:
    token: refreshed
`);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('backstage', {
      stored: true,
      kubeconfig: original,
    });

    await findAndReplaceKubeconfig('backstage', refreshed);

    beginClusterConnectionPreparation('backstage');
    expect(getPreparedClusterConnection('backstage')).toEqual({
      stored: true,
      kubeconfig: refreshed,
    });
  });

  it('publishes refreshed credentials to every alias without releasing unrelated contexts', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage-raw
  context:
    cluster: backstage
    user: backstage
    extensions:
    - name: headlamp_info
      extension:
        customName: Backstage
- name: unrelated
  context:
    cluster: unrelated
    user: unrelated
clusters:
- name: backstage
  cluster: {}
- name: unrelated
  cluster: {}
users:
- name: backstage
  user:
    token: old
- name: unrelated
  user:
    token: unchanged
`);
    const refreshed = btoa(atob(original).replace('token: old', 'token: refreshed'));
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('backstage-raw', {
      stored: true,
      kubeconfig: original,
    });
    completeClusterConnectionPreparation('Backstage', {
      stored: true,
      kubeconfig: original,
    });
    completeClusterConnectionPreparation('unrelated', {
      stored: true,
      kubeconfig: original,
    });

    await findAndReplaceKubeconfig('backstage-raw', refreshed);

    beginClusterConnectionPreparation('Backstage');
    expect(getPreparedClusterConnection('Backstage')).toEqual({
      stored: true,
      kubeconfig: refreshed,
    });
    beginClusterConnectionPreparation('backstage-raw');
    expect(getPreparedClusterConnection('backstage-raw')).toEqual({
      stored: true,
      kubeconfig: original,
    });
    beginClusterConnectionPreparation('unrelated');
    expect(getPreparedClusterConnection('unrelated')).toEqual({
      stored: true,
      kubeconfig: original,
    });
  });

  it('keeps non-credential Backstage replacements isolated until hooks prepare them', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster:
    server: https://old.example
users:
- name: backstage
  user:
    token: old
`);
    const replacement = btoa(`apiVersion: v1
kind: Config
contexts:
- name: backstage
  context:
    cluster: backstage
    user: backstage
clusters:
- name: backstage
  cluster:
    server: https://replacement.example
users:
- name: backstage
  user:
    token: replacement
`);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('backstage', {
      stored: true,
      kubeconfig: original,
    });

    await findAndReplaceKubeconfig('backstage', replacement);

    beginClusterConnectionPreparation('backstage');
    expect(getPreparedClusterConnection('backstage')).toEqual({
      stored: true,
      kubeconfig: original,
    });
  });

  it('pins only the refreshed context from a multi-context replacement', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
- name: cluster-b
  context:
    cluster: cluster-b
    user: cluster-b
clusters:
- name: cluster-a
  cluster:
    server: https://a-old.example
- name: cluster-b
  cluster:
    server: https://b.example
users:
- name: cluster-a
  user:
    token: a
- name: cluster-b
  user:
    token: b
`);
    const replacement = btoa(
      atob(original).replace('https://a-old.example', 'https://a-new.example')
    );
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    await storeStatelessClusterKubeconfig(original);
    completeClusterConnectionPreparation('cluster-a', {
      stored: true,
      kubeconfig: original,
    });
    completeClusterConnectionPreparation('cluster-b', {
      stored: true,
      kubeconfig: original,
    });

    await findAndReplaceKubeconfig('cluster-a', replacement);

    expect(getPreparedClusterConnection('cluster-a')).toEqual({
      stored: true,
      kubeconfig: original,
    });
    expect(getPreparedClusterConnection('cluster-b')).toBeUndefined();
  });

  it('removes the old document when refreshing by a custom context raw name', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
contexts:
- name: raw-context
  context:
    cluster: raw-context
    user: raw-context
    extensions:
    - name: headlamp_info
      extension:
        customName: Display Context
users:
- name: raw-context
  user:
    token: original
`);
    const refreshed = btoa(atob(original).replace('token: original', 'token: refreshed'));
    await storeStatelessClusterKubeconfig(original);

    await findAndReplaceKubeconfig('raw-context', refreshed);

    await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([refreshed]);
  });

  it('should create new kubeconfig when create=true', async () => {
    const kubeconfig1 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://test-cluster.example.com
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-user
users:
- name: test-user
  user:
    token: test-token-1
extensions:
- name: headlamp_info
  extension:
    cluster_name: test-cluster`);

    const kubeconfig2 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: second-cluster
  cluster:
    server: https://second-cluster.example.com
contexts:
- name: second-cluster
  context:
    cluster: second-cluster
    user: second-user
users:
- name: second-user
  user:
    token: test-token-2
extensions:
- name: headlamp_info
  extension:
    cluster_name: second-cluster`);

    const kubeconfig3 = btoa(`apiVersion: v1
kind: Config
clusters:
- name: new-cluster
  cluster:
    server: https://new-cluster.example.com
contexts:
- name: new-cluster
  context:
    cluster: new-cluster
    user: new-user
users:
- name: new-user
  user:
    token: test-token-3
extensions:
- name: headlamp_info
  extension:
    cluster_name: new-cluster`);

    // Store initial kubeconfigs
    await storeStatelessClusterKubeconfig(kubeconfig1);
    await storeStatelessClusterKubeconfig(kubeconfig2);

    // Verify initial state
    let configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(2);

    // Add third kubeconfig with create=true
    await findAndReplaceKubeconfig('new-cluster', kubeconfig3, true);

    // Verify 3 exist
    configs = await getStatelessClusterKubeConfigs();
    expect(configs).toHaveLength(3);
    expect(configs).toContain(kubeconfig1);
    expect(configs).toContain(kubeconfig2);
    expect(configs).toContain(kubeconfig3);
  });
});

describe('fetchStatelessClusterKubeConfigs', () => {
  const clearIndexedDB = () =>
    new Promise<void>(resolve => {
      const request = indexedDB.open('kubeconfigs', 1);
      request.onupgradeneeded = (event: any) => {
        const db = event.target.result as IDBDatabase;
        if (!db.objectStoreNames.contains('kubeconfigStore')) {
          db.createObjectStore('kubeconfigStore', {
            keyPath: 'id',
            autoIncrement: true,
          });
        }
      };
      request.onsuccess = (event: any) => {
        const db = event.target.result as IDBDatabase;
        const tx = db.transaction(['kubeconfigStore'], 'readwrite');
        const clearReq = tx.objectStore('kubeconfigStore').clear();

        tx.oncomplete = () => {
          db.close();
          resolve();
        };

        tx.onerror = () => {
          db.close();
          resolve();
        };

        tx.onabort = () => {
          db.close();
          resolve();
        };

        clearReq.onerror = () => {
          // The transaction handlers above finalize the promise.
        };
      };
      request.onerror = () => resolve();
    });

  beforeEach(async () => {
    await clearIndexedDB();
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessClustersUnavailable(false));
    store.dispatch(setStatelessConfigError(null));
  });

  afterEach(async () => {
    await clearIndexedDB();
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessClustersUnavailable(false));
    store.dispatch(setStatelessConfigError(null));
  });

  const hub: Cluster = { name: 'management', auth_type: '' };
  const member: Cluster = {
    name: 'member',
    auth_type: '',
    meta_data: {
      discoveryOrigin: {
        cluster: hub.name,
        resource: {
          apiVersion: 'test/v1',
          plural: 'profiles',
          namespace: 'test',
          name: 'member',
          uid: '123',
        },
        entryKey: 'access',
      },
    },
  };

  it.each([
    { dynamicEnabled: true, hasBrowserMatch: false, effectiveMatch: false },
    { dynamicEnabled: true, hasBrowserMatch: true, effectiveMatch: false },
    { dynamicEnabled: true, hasBrowserMatch: true, effectiveMatch: true },
    { dynamicEnabled: false, hasBrowserMatch: false, effectiveMatch: false },
    { dynamicEnabled: false, hasBrowserMatch: true, effectiveMatch: false },
    { dynamicEnabled: false, hasBrowserMatch: true, effectiveMatch: true },
  ])(
    'resets the management identity only for an active browser route (dynamic: $dynamicEnabled, match: $hasBrowserMatch, effective: $effectiveMatch)',
    async ({ dynamicEnabled, hasBrowserMatch, effectiveMatch }) => {
      const previous = store.getState().config;
      const contexts = [
        {
          name: hasBrowserMatch && !effectiveMatch ? hub.name : 'unrelated',
          context: {
            extensions: [
              {
                name: 'headlamp_info',
                extension: { customName: effectiveMatch ? hub.name : 'browser-alias' },
              },
            ],
          },
        },
      ];
      const stored = btoa(JSON.stringify({ contexts }));
      await storeStatelessClusterKubeconfig(stored);
      await expect(findKubeconfigByClusterName(hub.name)).resolves.toBe(
        effectiveMatch ? stored : null
      );
      const shared = { name: 'shared', auth_type: '' };
      const publish = (includeMember: boolean, isDynamicClusterEnabled: boolean) =>
        store.dispatch(
          setConfig({
            clusters: includeMember
              ? { management: hub, shared, member }
              : { management: hub, shared },
            isDynamicClusterEnabled,
          })
        );
      publish(false, true);
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            shared,
            'browser-alias': { name: 'browser-alias', auth_type: '' },
          },
        })
      );
      const reset = testRunner.fn();
      const stop = observeDiscoveryRouteChanges(reset);
      try {
        // A backend restart can disable browser routes while leaving the kubeconfig in IndexedDB.
        publish(false, dynamicEnabled);
        if (!dynamicEnabled) {
          await storeStatelessClusterKubeconfig(btoa(JSON.stringify({ contexts: [] })));
          expect(reset.mock.calls.map(([name]) => name).sort()).toEqual(
            ['browser-alias', 'shared', ...(hasBrowserMatch ? [hub.name] : [])].sort()
          );
          reset.mockClear();
        }
        for (const includeMember of [true, false]) {
          publish(includeMember, dynamicEnabled);
          // Wait for a later write transaction on the same store to drain the route lookups.
          await storeStatelessClusterKubeconfig(btoa(JSON.stringify({ contexts: [] })));
          expect(reset.mock.calls).toEqual(dynamicEnabled && hasBrowserMatch ? [[hub.name]] : []);
          reset.mockClear();
        }
      } finally {
        stop();
        store.dispatch(
          setConfig({
            clusters: previous.clusters,
            isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
          })
        );
        store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
      }
    }
  );

  it.each([true, false])(
    'resets after a failed browser lookup only while the management route is pinned (still pinned: %s)',
    async stillPinned => {
      const previous = store.getState().config;
      const clusters = { management: hub };
      store.dispatch(setConfig({ clusters, isDynamicClusterEnabled: true }));
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      const reset = testRunner.fn();
      const stop = observeDiscoveryRouteChanges(reset);
      const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      const open = await failNextDatabaseOpen();
      try {
        store.dispatch(setConfig({ clusters: { ...clusters, member } }));
        if (!stillPinned) store.dispatch(setConfig({ clusters }));
        // Wait for the failed open and any subsequent route lookups to finish.
        await waitFor(() =>
          expect(logged).toHaveBeenCalledWith(expect.objectContaining({ name: 'VersionError' }))
        );
        await storeStatelessClusterKubeconfig(btoa(JSON.stringify({ contexts: [] })));
        expect(reset.mock.calls).toEqual(stillPinned ? [[hub.name]] : []);
      } finally {
        stop();
        open.mockRestore();
        logged.mockRestore();
        indexedDB.deleteDatabase('tag-read-error');
        store.dispatch(
          setConfig({
            clusters: previous.clusters,
            isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
          })
        );
        store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
      }
    }
  );

  it.each(['management', 'browser-alias'])(
    'keeps a published origin on the server when IndexedDB contains a context displayed as %s',
    async displayedName => {
      const previous = store.getState().config;
      const document = btoa(
        JSON.stringify({
          contexts: [
            {
              name: hub.name,
              context: {
                extensions: [
                  {
                    name: 'headlamp_info',
                    extension: { customName: displayedName },
                  },
                ],
              },
            },
            {
              name: member.name,
              context: {
                extensions: [
                  {
                    name: 'headlamp_info',
                    extension: { customName: 'local-member' },
                  },
                ],
              },
            },
            { name: 'ordinary', context: {} },
          ],
        })
      );
      store.dispatch(
        setConfig({
          clusters: { management: hub, member },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      try {
        // Another tab adds the document before this tab's next configuration poll.
        await storeStatelessClusterKubeconfig(document);
        await expect(findKubeconfigByClusterName('management')).resolves.toBe(
          displayedName === 'management' ? document : null
        );
        await expect(getRequestKubeconfig('management')).resolves.toBeNull();
        await expect(getRequestKubeconfig('ordinary')).resolves.toBe(document);
        await expect(findKubeconfigByClusterName(member.name)).resolves.toBeNull();
        await expect(getRequestKubeconfig(member.name)).resolves.toBeNull();
        await expect(getRequestKubeconfig('local-member')).resolves.toBe(document);

        store.dispatch(
          setStatelessConfig({
            statelessClusters: {
              [displayedName]: { ...hub, name: displayedName },
              'local-member': { name: 'local-member', auth_type: '' },
            },
          })
        );
        await expect(getRequestKubeconfig(displayedName)).resolves.toBe(document);
        await expect(getRequestKubeconfig(member.name)).resolves.toBeNull();
        await expect(getRequestKubeconfig('local-member')).resolves.toBe(document);
        if (displayedName !== 'management') {
          await expect(getRequestKubeconfig('management')).resolves.toBeNull();
        }

        // Without a discovered member, even the management name follows the usual lookup.
        store.dispatch(
          setConfig({
            clusters: { management: hub },
            isDynamicClusterEnabled: true,
          })
        );
        await expect(getRequestKubeconfig('management')).resolves.toBe(
          displayedName === 'management' ? document : null
        );
      } finally {
        store.dispatch(
          setConfig({
            clusters: previous.clusters,
            isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
          })
        );
      }
    }
  );

  it('dispatches setStatelessConfig({}) when IndexedDB is empty and stale state exists', async () => {
    // Seed stale redux state (simulates a previous session leaving clusters behind)
    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          'stale-cluster': { name: 'stale-cluster' } as any,
        },
      })
    );
    expect(store.getState().config.statelessClusters).not.toBeNull();

    const dispatch = testRunner.fn();
    // IndexedDB is empty — fetchStatelessClusterKubeConfigs should clear stale state
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: setStatelessConfig({ statelessClusters: {} }).type,
        payload: expect.objectContaining({
          statelessClusters: {},
          statelessConfigFingerprint: expect.any(String),
        }),
      })
    );
  });

  it('reconciles a removed import after an empty full snapshot', async () => {
    const document = btoa(
      'apiVersion: v1\nkind: Config\ncontexts:\n- name: cluster-a\n  context: {}'
    );
    await storeStatelessClusterKubeconfig(document);
    completeClusterConnectionPreparation('cluster-a', { stored: true, kubeconfig: document });
    beginPreparationOwnedKubeconfigMutation(document, 'cluster-a').commit();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('kubeconfigs', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('kubeconfigStore', 'readwrite');
      tx.objectStore('kubeconfigStore').clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(store.getState().config.statelessClusters).toEqual({});
    await expect(resolveClusterRequestKubeconfig('cluster-a')).resolves.toBeNull();
  });

  it('reconciles a removed target while unrelated stored data remains', async () => {
    const document = btoa(
      'apiVersion: v1\nkind: Config\ncontexts:\n- name: cluster-a\n  context: {}'
    );
    const other = btoa('apiVersion: v1\nkind: Config\ncontexts:\n- name: cluster-b\n  context: {}');
    await storeStatelessClusterKubeconfig(document);
    completeClusterConnectionPreparation('cluster-a', { stored: true, kubeconfig: document });
    beginPreparationOwnedKubeconfigMutation(document, 'cluster-a').commit();
    await storeStatelessClusterKubeconfig(other);
    await deleteClusterKubeconfig('cluster-a');
    testRunner
      .mocked(request)
      .mockResolvedValueOnce({ clusters: [{ name: 'cluster-b', auth_type: '' }] });
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(store.getState().config.statelessClusters).toHaveProperty('cluster-b');
    await expect(resolveClusterRequestKubeconfig('cluster-a')).resolves.toBeNull();
  });

  it('records an empty IndexedDB as loaded once', async () => {
    // statelessClusters is null in the store: not loaded yet
    expect(store.getState().config.statelessClusters).toBeNull();

    const dispatch = testRunner.fn((action: ReturnType<typeof setStatelessConfig>) =>
      store.dispatch(action)
    );
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: setStatelessConfig({ statelessClusters: {} }).type,
        payload: expect.objectContaining({
          statelessClusters: {},
          statelessConfigFingerprint: expect.any(String),
        }),
      })
    );
    expect(store.getState().config.statelessClusters).toEqual({});

    dispatch.mockClear();
    await fetchStatelessClusterKubeConfigs(dispatch);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps a loading failure when IndexedDB fails to open', async () => {
    const openError = new Error('IndexedDB unavailable');
    const open = testRunner.spyOn(indexedDB, 'open').mockImplementation(() => {
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onerror?.call(request, { target: { error: openError } } as any));
      return request;
    });
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.fn();

    try {
      await fetchStatelessClusterKubeConfigs(dispatch);

      expect(dispatch).toHaveBeenCalledWith(setStatelessConfigError('IndexedDB unavailable'));
      expect(store.getState().config.statelessClusters).toBeNull();
      expect(consoleError).toHaveBeenCalledWith('Error getting stateless config:', openError);
    } finally {
      open.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('keeps a loading failure when IndexedDB open throws synchronously', async () => {
    const openError = new DOMException('IndexedDB blocked', 'SecurityError');
    const open = testRunner.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw openError;
    });

    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.fn();

    try {
      await fetchStatelessClusterKubeConfigs(dispatch);

      expect(dispatch).toHaveBeenCalledWith(
        setStatelessConfigError('Error getting stateless config')
      );
      expect(store.getState().config.statelessClusters).toBeNull();
      expect(consoleError).toHaveBeenCalledWith('Error getting stateless config:', openError);
    } finally {
      open.mockRestore();
      consoleError.mockRestore();
    }
  });

  it.each(['missing store', 'openCursor'])(
    'rejects synchronous %s failures inside IndexedDB onsuccess and reports retryable status',
    async failurePoint => {
      const failure =
        failurePoint === 'missing store'
          ? new DOMException('kubeconfigStore not found', 'NotFoundError')
          : new Error('openCursor failed');
      const close = testRunner.fn();
      const db = {
        close,
        transaction: () => {
          if (failurePoint === 'missing store') throw failure;
          return {
            objectStore: () => ({
              openCursor: () => {
                throw failure;
              },
            }),
          };
        },
      };
      const open = testRunner.spyOn(indexedDB, 'open').mockImplementation(() => {
        const request = {} as IDBOpenDBRequest;
        queueMicrotask(() => request.onsuccess?.call(request, { target: { result: db } } as any));
        return request;
      });
      const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(getStatelessClusterKubeConfigs()).rejects.toBe(failure);
        expect(close).toHaveBeenCalledOnce();
        await fetchStatelessClusterKubeConfigs(store.dispatch);
        expect(store.getState().config.statelessClusters).toBeNull();
        expect(store.getState().config.statelessConfigError).toBe(
          failure instanceof Error ? failure.message : 'Error getting stateless config'
        );
        expect(close).toHaveBeenCalledTimes(2);
      } finally {
        open.mockRestore();
        consoleError.mockRestore();
      }
    }
  );
});

describe('toStatelessConfigState', () => {
  it('maps parsed clusters by name for redux state', () => {
    const parsedConfig = {
      clusters: [
        { name: 'alpha', meta_data: {} },
        { name: 'beta', meta_data: {} },
      ],
    } as any;

    const nextState = toStatelessConfigState(parsedConfig);

    expect(Object.keys(nextState.statelessClusters)).toEqual(['alpha', 'beta']);
    expect(nextState.statelessClusters.alpha.name).toBe('alpha');
    expect(nextState.statelessClusters.beta.name).toBe('beta');
  });

  it('returns an empty statelessClusters map for missing clusters', () => {
    expect(toStatelessConfigState(undefined)).toEqual({
      statelessClusters: {},
    });
    expect(toStatelessConfigState({} as any)).toEqual({
      statelessClusters: {},
    });
  });
});

describe('mergeStatelessConfigState', () => {
  it('preserves existing clusters while adding parsed clusters', () => {
    const currentState = {
      alpha: { name: 'alpha', meta_data: {} },
    } as any;

    const parsedConfig = {
      clusters: [{ name: 'beta', meta_data: {} }],
    } as any;

    const nextState = mergeStatelessConfigState(currentState, parsedConfig);

    expect(Object.keys(nextState.statelessClusters)).toEqual(['alpha', 'beta']);
  });

  it('updates existing cluster entries when parsed data has same key', () => {
    const currentState = {
      alpha: { name: 'alpha', meta_data: { old: true } },
    } as any;

    const parsedConfig = {
      clusters: [{ name: 'alpha', meta_data: { old: false, fresh: true } }],
    } as any;

    const nextState = mergeStatelessConfigState(currentState, parsedConfig);

    expect(nextState.statelessClusters.alpha.meta_data).toEqual({
      old: false,
      fresh: true,
    });
  });

  it('does not drop pre-existing clusters when a renamed cluster is re-parsed', () => {
    // Simulates the ClusterNameEditor bug: after renaming "alpha", parseKubeConfig
    // returns only the renamed cluster's config. Without merging, all other stateless
    // clusters are wiped from the UI until the next periodic refresh.
    const sessionClusters = {
      alpha: { name: 'alpha', meta_data: {} },
      beta: { name: 'beta', meta_data: {} },
      gamma: { name: 'gamma', meta_data: {} },
    } as any;

    // Only "alpha" (now renamed to "alpha-new") comes back from the rename parse
    const parsedConfig = {
      clusters: [{ name: 'alpha-new', meta_data: {} }],
    } as any;

    const nextState = mergeStatelessConfigState(sessionClusters, parsedConfig);

    // All three original clusters must still be present
    expect(nextState.statelessClusters).toHaveProperty('beta');
    expect(nextState.statelessClusters).toHaveProperty('gamma');
    // The newly renamed cluster should also be present
    expect(nextState.statelessClusters).toHaveProperty('alpha-new');
  });
});

describe('fetchStatelessClusterKubeConfigs corner cases', () => {
  const clearIndexedDB = () =>
    new Promise<void>(resolve => {
      const req = indexedDB.open('kubeconfigs', 1);
      req.onupgradeneeded = (event: any) => {
        const db = event.target.result as IDBDatabase;
        if (!db.objectStoreNames.contains('kubeconfigStore')) {
          db.createObjectStore('kubeconfigStore', {
            keyPath: 'id',
            autoIncrement: true,
          });
        }
      };
      req.onsuccess = (event: any) => {
        const db = event.target.result as IDBDatabase;
        const tx = db.transaction(['kubeconfigStore'], 'readwrite');
        tx.objectStore('kubeconfigStore').clear();
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          resolve();
        };
      };
      req.onerror = () => resolve();
    });

  beforeEach(async () => {
    await clearIndexedDB();
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessClustersUnavailable(false));
    store.dispatch(setStatelessConfigError(null));
    testRunner.clearAllMocks();
  });

  afterEach(async () => {
    await clearIndexedDB();
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessClustersUnavailable(false));
    store.dispatch(setStatelessConfigError(null));
  });

  it('dispatches update when cluster names change even if count is the same', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');

    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          alpha: { name: 'alpha', meta_data: {} } as any,
          beta: { name: 'beta', meta_data: {} } as any,
        },
      })
    );

    testRunner.mocked(request).mockResolvedValue({
      clusters: [
        { name: 'alpha', meta_data: {} },
        { name: 'gamma', meta_data: {} }, // 'beta' replaced by 'gamma'
      ],
    });

    const dispatch = testRunner.fn();
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(dispatch).toHaveBeenCalled();
  });

  it('orders a delayed polling response before a queued tag save and reads fresh data afterward', async () => {
    await storeStatelessClusterKubeconfig('old-kubeconfig');
    const oldCluster: Cluster = {
      name: 'test',
      auth_type: '',
      meta_data: { extensions: { headlamp_info: { tags: { env: 'old' } } } },
    };
    const savedCluster: Cluster = {
      ...oldCluster,
      meta_data: { extensions: { headlamp_info: { tags: { env: 'new' } } } },
    };
    let completePoll!: (value: { clusters: Cluster[] }) => void;
    const pendingPoll = new Promise<{ clusters: Cluster[] }>(resolve => {
      completePoll = resolve;
    });
    testRunner.mocked(request).mockReturnValueOnce(pendingPoll);
    const dispatch = testRunner.fn((action: ReturnType<typeof setStatelessConfig>) =>
      store.dispatch(action)
    );
    const polling = fetchStatelessClusterKubeConfigs(dispatch, {
      coalesce: true,
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const save = testRunner.fn(async () => {
      await clearIndexedDB();
      await storeStatelessClusterKubeconfig('new-kubeconfig');
      dispatch(setStatelessConfig({ statelessClusters: { test: savedCluster } }));
    });
    const saving = enqueueConfigOperation(save);
    const redundantPolls = Array.from({ length: 12 }, () =>
      fetchStatelessClusterKubeConfigs(dispatch, { coalesce: true })
    );
    expect(redundantPolls.every(poll => poll === polling)).toBe(true);
    expect(save).not.toHaveBeenCalled();
    completePoll({ clusters: [oldCluster] });
    await polling;
    await saving;
    await Promise.all(redundantPolls);
    expect(request).toHaveBeenCalledTimes(1);
    expect(store.getState().config.statelessClusters?.test).toEqual(savedCluster);
    expect(dispatch.mock.calls.map(([action]) => action.payload.statelessClusters?.test)).toEqual([
      oldCluster,
      savedCluster,
    ]);
    testRunner.mocked(request).mockResolvedValueOnce({ clusters: [savedCluster] });
    await fetchStatelessClusterKubeConfigs(dispatch);
    expect(
      JSON.parse(testRunner.mocked(request).mock.calls[1][1]!.body as string).kubeconfigs
    ).toEqual(['new-kubeconfig']);
    expect(store.getState().config.statelessClusters?.test).toEqual(savedCluster);
  });

  it('coalesces queued refreshes and accepts a fresh refresh after a failed parse', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');
    let releaseSave!: () => void;
    const save = enqueueConfigOperation(
      () => new Promise<void>(resolve => (releaseSave = resolve))
    );
    await waitFor(() => expect(releaseSave).toBeDefined());
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(request).mockRejectedValueOnce(new Error('parse unavailable'));
    const dispatch = testRunner.fn();
    try {
      const polling = fetchStatelessClusterKubeConfigs(dispatch, {
        coalesce: true,
      });
      expect(fetchStatelessClusterKubeConfigs(dispatch, { coalesce: true })).toBe(polling);
      expect(request).not.toHaveBeenCalled();
      releaseSave();
      await save;
      await polling;
      expect(request).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith('Error getting config:', expect.any(Error));
      testRunner.mocked(request).mockResolvedValueOnce({ clusters: [] });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });

  it('clears committed import protection after a failed parse recovers', async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
contexts:
- name: imported
  context:
    cluster: imported
    user: imported
users:
- name: imported
  user:
    token: token
`);
    await storeStatelessClusterKubeconfig(kubeconfig);
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    testRunner.mocked(request).mockRejectedValueOnce(new Error('parse failed'));
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await fetchStatelessClusterKubeConfigs(store.dispatch);
      testRunner.mocked(request).mockResolvedValueOnce({
        clusters: [{ name: 'imported', auth_type: '' }],
      });
      await fetchStatelessClusterKubeConfigs(store.dispatch);
    } finally {
      logged.mockRestore();
    }

    await expect(resolveClusterRequestKubeconfig('imported')).resolves.toBe(kubeconfig);
  });

  it('keeps failed browser-cluster loading gated while retaining known clusters', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(request).mockRejectedValue(new Error('parse unavailable'));
    const dispatch = testRunner.fn((action: ReturnType<typeof setStatelessConfig>) =>
      store.dispatch(action)
    );
    try {
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessClusters).toBeNull();
      expect(store.getState().config.statelessClustersUnavailable).toBe(true);
      expect(store.getState().config.statelessConfigError).toBe('parse unavailable');

      // A later success makes them known again.
      testRunner.mocked(request).mockResolvedValueOnce({
        clusters: [{ name: 'alpha', meta_data: {} }],
      });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessClustersUnavailable).toBe(false);
      expect(Object.keys(store.getState().config.statelessClusters ?? {})).toEqual(['alpha']);

      // A later failure keeps clusters that were loaded before it.
      const loaded = { alpha: { name: 'alpha', meta_data: {} } as any };
      store.dispatch(setStatelessConfig({ statelessClusters: loaded }));
      dispatch.mockClear();
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessClusters).toEqual(loaded);
      expect(store.getState().config.statelessClustersUnavailable).toBe(true);
      expect(store.getState().config.statelessConfigError).toBe('parse unavailable');
    } finally {
      logged.mockRestore();
    }
  });

  it('flags browser clusters as unavailable when changed kubeconfigs cannot be loaded', async () => {
    await storeStatelessClusterKubeconfig('first-kubeconfig');
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.fn((action: any) => store.dispatch(action));
    try {
      testRunner.mocked(request).mockResolvedValueOnce({
        clusters: [{ name: 'alpha', meta_data: {} }],
      });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(Object.keys(store.getState().config.statelessClusters ?? {})).toEqual(['alpha']);
      expect(store.getState().config.statelessClustersUnavailable).toBe(false);

      // A newly imported kubeconfig is stored before it is parsed, and the parse fails
      await storeStatelessClusterKubeconfig('second-kubeconfig');
      testRunner.mocked(request).mockRejectedValueOnce(new Error('parse unavailable'));
      await fetchStatelessClusterKubeConfigs(dispatch);

      // The clusters loaded before stay shown, but they are no longer the whole inventory
      expect(Object.keys(store.getState().config.statelessClusters ?? {})).toEqual(['alpha']);
      expect(store.getState().config.statelessClustersUnavailable).toBe(true);

      testRunner.mocked(request).mockResolvedValueOnce({
        clusters: [
          { name: 'alpha', meta_data: {} },
          { name: 'beta', meta_data: {} },
        ],
      });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessClustersUnavailable).toBe(false);
      expect(Object.keys(store.getState().config.statelessClusters ?? {}).sort()).toEqual([
        'alpha',
        'beta',
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it('releases queued server polling and tag saves after a failed browser read', async () => {
    const { fetchClusterConfig } = await import('../components/App/fetchClusterConfig');
    const { updateClusterTags } = await import('../lib/k8s/api/v1/clusterApi');
    const open = await failNextDatabaseOpen();
    const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(request).mockResolvedValue({ clusters: [] });
    try {
      const polling = fetchStatelessClusterKubeConfigs(testRunner.fn());
      const serverPolling = fetchClusterConfig(store.dispatch);
      const saving = enqueueConfigOperation(() => updateClusterTags('server', { env: 'prod' }));
      await polling;
      await serverPolling;
      await saving;
      expect(logged).toHaveBeenCalledWith(
        'Error getting config:',
        expect.objectContaining({ name: 'VersionError' })
      );
      expect(testRunner.mocked(request).mock.calls.map(([url]) => url)).toEqual([
        '/config',
        '/cluster/server/tags',
      ]);
      await fetchStatelessClusterKubeConfigs(testRunner.fn());
    } finally {
      open.mockRestore();
      logged.mockRestore();
      indexedDB.deleteDatabase('tag-read-error');
    }
  });

  it.each(['delete', 'rename'])(
    'releases polling and saves after a queued %s encounters an IndexedDB open failure',
    async operation => {
      const { fetchClusterConfig } = await import('../components/App/fetchClusterConfig');
      const { deleteCluster, renameCluster, updateClusterTags } = await import(
        '../lib/k8s/api/v1/clusterApi'
      );
      const open = await failNextDatabaseOpen();
      const logged = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      testRunner.mocked(request).mockResolvedValue({ clusters: [] });
      try {
        const mutation = enqueueConfigOperation(() =>
          operation === 'delete'
            ? deleteCluster('server')
            : renameCluster('server', 'renamed', 'kubeconfig')
        );
        const failed = expect(mutation).rejects.toMatchObject({
          name: 'VersionError',
        });
        const polling = fetchClusterConfig(store.dispatch);
        const saving = enqueueConfigOperation(() => updateClusterTags('server', { env: 'prod' }));
        await failed;
        await polling;
        await saving;
        expect(testRunner.mocked(request).mock.calls.map(([url]) => url)).toEqual([
          '/config',
          '/cluster/server/tags',
        ]);
      } finally {
        open.mockRestore();
        logged.mockRestore();
        indexedDB.deleteDatabase('tag-read-error');
      }
    }
  );

  it('does not publish a parse snapshot invalidated by an independent replacement', async () => {
    await storeStatelessClusterKubeconfig('old-document');
    let finish!: (value: { clusters: Cluster[] }) => void;
    testRunner.mocked(request).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const dispatch = testRunner.fn();
    const polling = fetchStatelessClusterKubeConfigs(dispatch);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await clearIndexedDB();
    await storeStatelessClusterKubeconfig('replacement-document');
    finish({ clusters: [{ name: 'old', auth_type: '' }] });
    await polling;
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('uses latest redux statelessClusters when parse response resolves', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');

    // Initial state before request starts.
    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          alpha: { name: 'alpha', meta_data: {} } as any,
        },
      })
    );

    let resolveRequest: (value: any) => void;
    const pendingRequest = new Promise(resolve => {
      resolveRequest = resolve;
    });

    testRunner.mocked(request).mockReturnValue(pendingRequest as any);

    const dispatch = testRunner.fn();
    const inFlight = fetchStatelessClusterKubeConfigs(dispatch);

    // State changes while /parseKubeConfig is still in-flight.
    // The decision must use this latest value, not a stale captured value.
    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          alpha: { name: 'alpha', meta_data: {} } as any,
          beta: { name: 'beta', meta_data: {} } as any,
        },
      })
    );

    resolveRequest!({
      clusters: [
        { name: 'alpha', meta_data: {} },
        { name: 'beta', meta_data: {} },
      ],
    });

    await inFlight;

    // The latest map is published, with its fingerprint, rather than the stale captured map.
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          statelessClusters: {
            alpha: { name: 'alpha', meta_data: {} },
            beta: { name: 'beta', meta_data: {} },
          },
          statelessConfigFingerprint: expect.any(String),
        }),
      })
    );
  });

  it('dispatches update when cluster payload changes but keys stay the same', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');

    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          alpha: {
            name: 'alpha',
            meta_data: { project: 'old' },
            cluster: { server: 'https://old.example.com' },
          } as any,
        },
      })
    );

    testRunner.mocked(request).mockResolvedValue({
      clusters: [
        {
          name: 'alpha',
          meta_data: { project: 'new' },
          cluster: { server: 'https://new.example.com' },
        },
      ],
    });

    const dispatch = testRunner.fn();
    await fetchStatelessClusterKubeConfigs(dispatch);

    // Same key set, but payload differs, so redux state must still update.
    expect(dispatch).toHaveBeenCalled();
  });

  it('revisions stored preparation when CA or proxy input changes behind stable metadata', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
clusters:
- name: unchanged
  cluster:
    server: https://cluster.example
    certificate-authority-data: b2xkLWNh
    proxy-url: http://127.0.0.1:9000
contexts:
- name: unchanged
  context:
    cluster: unchanged
users: []
`);
    const replacement = btoa(
      atob(original)
        .replace('b2xkLWNh', 'bmV3LWNh')
        .replace('http://127.0.0.1:9000', 'http://127.0.0.1:9001')
    );
    const parsed = { name: 'unchanged', auth_type: '' };
    testRunner.mocked(request).mockResolvedValue({ clusters: [parsed] });
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(original);

    await fetchStatelessClusterKubeConfigs(dispatch);
    const firstRevision = store.getState().config.statelessConfigRevision ?? 0;
    expect(store.getState().config.statelessClusters).toEqual({
      unchanged: parsed,
    });

    await findAndReplaceKubeconfig('unchanged', replacement);
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessClusters).toEqual({
      unchanged: parsed,
    });
    expect(store.getState().config.statelessConfigRevision).toBeGreaterThan(firstRevision);
  });

  it('does not restart preparation when polling accepts that run endpoint update', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
clusters:
- name: unchanged
  cluster:
    server: https://cluster.example
contexts:
- name: unchanged
  context:
    cluster: unchanged
users: []
`);
    const replacement = btoa(
      atob(original).replace('https://cluster.example', 'https://tunnel.example')
    );
    const parsed = { name: 'unchanged', auth_type: '' };
    testRunner.mocked(request).mockResolvedValue({ clusters: [parsed] });
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(original);
    await fetchStatelessClusterKubeConfigs(dispatch);
    const revision = store.getState().config.statelessConfigRevision ?? 0;
    const run = beginClusterPreparationRun('unchanged', new AbortController().signal);
    const mutation = beginPreparationOwnedKubeconfigMutation(replacement, 'unchanged');

    await clearIndexedDB();
    await storeStatelessClusterKubeconfig(replacement);
    mutation.commit();
    completeClusterConnectionPreparation('unchanged', { stored: true, kubeconfig: replacement });
    run.release();
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessConfigRevision).toBe(revision);
    expect(getAcceptedStoredKubeconfig('unchanged', revision)).toBe(replacement);
  });

  it('keeps a live hook query stable when its explicit endpoint publish is polled before settlement', async () => {
    const { setCluster } = await import('../lib/k8s/api/v1/clusterApi');
    const document = (server: string) =>
      btoa(
        JSON.stringify({
          clusters: [{ name: 'live', cluster: { server } }],
          contexts: [{ name: 'live', context: { cluster: 'live' } }],
          users: [],
        })
      );
    const original = document('https://original.example');
    const published = document('https://endpoint.example');
    const parsed = { name: 'live', auth_type: '' };
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    testRunner.mocked(request).mockResolvedValue({ clusters: [parsed] });
    let finishHook!: () => void;
    let hookSignal: AbortSignal | undefined;
    let hookRun: number | undefined;
    testRunner
      .mocked(runClusterPreOpenHooks)
      .mockImplementationOnce(({ signal, preparationRunId }) => {
        hookSignal = signal;
        hookRun = preparationRunId;
        return new Promise(resolve => (finishHook = resolve));
      });
    const client = new QueryClient();
    const dispatch = store.dispatch;
    await storeStatelessClusterKubeconfig(original);
    await fetchStatelessClusterKubeConfigs(dispatch);
    const revision = store.getState().config.statelessConfigRevision ?? 0;
    const options = () =>
      clusterPreOpenOptions(
        'live',
        parsed,
        true,
        0,
        dispatch,
        true,
        store.getState().config.statelessConfigRevision ?? 0
      );
    const observer = new QueryObserver(client, options());
    const stop = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(runClusterPreOpenHooks).toHaveBeenCalledOnce());
      expect(hookRun).toBeDefined();
      await setCluster({ kubeconfig: published, preparationRunId: hookRun });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessConfigRevision).toBe(revision);
      expect(getAcceptedStoredKubeconfig('live', revision)).toBe(published);
      const nextOptions = options();
      expect(nextOptions.queryKey).toEqual(observer.options.queryKey);
      observer.setOptions(nextOptions);
      await Promise.resolve();
      expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
      expect(hookSignal?.aborted).toBe(false);
      expect(observer.getCurrentResult().status).toBe('pending');
      finishHook();
      await waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
      expect(hookSignal?.aborted).toBe(false);
      expect(runClusterPreOpenHooks).toHaveBeenCalledOnce();
      expect(getCompletedClusterConnection('live')?.kubeconfig).toBe(published);
    } finally {
      finishHook?.();
      stop();
      client.clear();
      testRunner.mocked(runClusterPreOpenHooks).mockReset();
      testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    }
  });

  it('revisions a mixed snapshot when another cluster changed externally', async () => {
    const document = (cluster: string, server: string) =>
      btoa(`apiVersion: v1
kind: Config
clusters:
- name: ${cluster}
  cluster:
    server: ${server}
contexts:
- name: ${cluster}
  context:
    cluster: ${cluster}
users: []
`);
    const originalA = document('cluster-a', 'https://a.example');
    const originalB = document('cluster-b', 'https://b.example');
    const ownedA = document('cluster-a', 'https://a-tunnel.example');
    const externalB = document('cluster-b', 'https://b-external.example');
    testRunner.mocked(request).mockResolvedValue({
      clusters: [
        { name: 'cluster-a', auth_type: '' },
        { name: 'cluster-b', auth_type: '' },
      ],
    });
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(originalA);
    await storeStatelessClusterKubeconfig(originalB);
    await fetchStatelessClusterKubeConfigs(dispatch);
    const revision = store.getState().config.statelessConfigRevision ?? 0;
    const run = beginClusterPreparationRun('cluster-a', new AbortController().signal);
    const ownedMutation = beginPreparationOwnedKubeconfigMutation(ownedA, 'cluster-a');

    await clearIndexedDB();
    await storeStatelessClusterKubeconfig(ownedA);
    await storeStatelessClusterKubeconfig(externalB);
    ownedMutation.commit();
    await fetchStatelessClusterKubeConfigs(dispatch);

    const nextRevision = store.getState().config.statelessConfigRevision ?? 0;
    expect(nextRevision).toBeGreaterThan(revision);
    expect(getAcceptedStoredKubeconfig('cluster-a', nextRevision)).toBe(ownedA);
    expect(getAcceptedStoredKubeconfig('cluster-b', nextRevision)).toBe(externalB);
    run.release();
  });

  it('updates the stored snapshot without re-preparing credential-only changes', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
clusters:
- name: unchanged
  cluster:
    server: https://cluster.example
contexts:
- name: unchanged
  context:
    cluster: unchanged
    user: unchanged
users:
- name: unchanged
  user:
    token: original
`);
    const refreshed = btoa(atob(original).replace('token: original', 'token: refreshed'));
    const parsed = { name: 'unchanged', auth_type: '' };
    testRunner.mocked(request).mockResolvedValue({ clusters: [parsed] });
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(original);
    await fetchStatelessClusterKubeConfigs(dispatch);
    const state = store.getState().config;
    const connectionRevision = state.statelessConfigRevision ?? 0;
    const snapshotRevision = state.statelessConfigSnapshotRevision ?? 0;

    await clearIndexedDB();
    await storeStatelessClusterKubeconfig(refreshed);
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessConfigRevision).toBe(connectionRevision);
    expect(store.getState().config.statelessConfigSnapshotRevision).toBe(snapshotRevision + 1);
    expect(getAcceptedStoredKubeconfig('unchanged', connectionRevision)).toBe(refreshed);
  });

  it('marks discovery complete when a full reload matches a partial import', async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
contexts:
- name: unchanged
  context: {}
`);
    testRunner.mocked(request).mockResolvedValue({
      clusters: [{ name: 'unchanged', auth_type: '' }],
    });
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(kubeconfig);
    await fetchStatelessClusterKubeConfigs(dispatch);
    store.dispatch(
      setStatelessConfig({
        statelessClusters: store.getState().config.statelessClusters,
        statelessConfigLoaded: false,
      })
    );

    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessConfigLoaded).toBe(true);
  });

  it('prepares a cross-tab credential-only change that was not published locally', async () => {
    const original = btoa(`apiVersion: v1
kind: Config
clusters:
- name: unchanged
  cluster:
    server: https://cluster.example
contexts:
- name: unchanged
  context:
    cluster: unchanged
    user: unchanged
users:
- name: unchanged
  user:
    token: original
`);
    const refreshed = btoa(atob(original).replace('token: original', 'token: refreshed'));
    const parsed = { name: 'unchanged', auth_type: '' };
    testRunner.mocked(request).mockResolvedValue({ clusters: [parsed] });
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
    const dispatch = testRunner.fn(store.dispatch);
    await storeStatelessClusterKubeconfig(original);
    await fetchStatelessClusterKubeConfigs(dispatch);
    const connectionRevision = store.getState().config.statelessConfigRevision ?? 0;
    completeClusterConnectionPreparation('unchanged', {
      stored: true,
      kubeconfig: original,
    });

    await clearIndexedDB();
    await storeStatelessClusterKubeconfig(refreshed);
    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessConfigRevision).toBe(connectionRevision + 1);
    expect(
      getAcceptedStoredKubeconfig('unchanged', store.getState().config.statelessConfigRevision ?? 0)
    ).toBe(refreshed);
  });

  it('fingerprints stored inputs when Web Crypto subtle is unavailable', async () => {
    await storeStatelessClusterKubeconfig('a'.repeat(200));
    testRunner.mocked(request).mockResolvedValue({
      clusters: [{ name: 'insecure-http-cluster', auth_type: '' }],
    });
    testRunner.stubGlobal('crypto', { subtle: undefined });
    const dispatch = testRunner.fn(store.dispatch);

    await fetchStatelessClusterKubeConfigs(dispatch);

    expect(store.getState().config.statelessConfigError).toBeNull();
    expect(store.getState().config.statelessConfigFingerprint).toBe(
      '14bee5e9dffe85d3f991def05a348b6ddcbb4c78129b4492f1d86c2d378a3d39'
    );
    testRunner.unstubAllGlobals();
  });

  it('does not resolve before parse request settles', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');

    let resolveRequest: (value: any) => void;
    const pendingRequest = new Promise(resolve => {
      resolveRequest = resolve;
    });

    testRunner.mocked(request).mockReturnValue(pendingRequest as any);

    const dispatch = testRunner.fn();
    const settled = testRunner.fn();
    const inFlight = fetchStatelessClusterKubeConfigs(dispatch).then(settled);

    // Flush microtasks and verify the function is still waiting for request.
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    resolveRequest!({
      clusters: [],
    });

    await inFlight;
    expect(settled).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'clears the load error after a confirmed full reload with unchanged data (stored config: %s)',
    async hasStoredConfig => {
      const existing = { name: 'existing', auth_type: '' };
      if (hasStoredConfig) {
        await storeStatelessClusterKubeconfig('dummy-kubeconfig');
        testRunner.mocked(request).mockResolvedValue({ clusters: [existing] });
      }
      store.dispatch(
        setStatelessConfig({
          statelessClusters: hasStoredConfig ? { existing } : {},
        })
      );
      store.dispatch(setStatelessConfigError('previous full load failed'));
      const dispatch = testRunner.fn(store.dispatch);

      await fetchStatelessClusterKubeConfigs(dispatch);

      expect(store.getState().config.statelessConfigError).toBeNull();
      const actions = dispatch.mock.calls.map(([action]) => action.type);
      expect(actions.at(-1)).toBe(setStatelessConfigError(null).type);
      const acceptedIndex = actions.lastIndexOf(setStatelessConfig({ statelessClusters: {} }).type);
      const clearedIndex = actions.lastIndexOf(setStatelessConfigError(null).type);
      expect(acceptedIndex).toBeLessThanOrEqual(clearedIndex);
    }
  );

  it('reloads a superseded parse failure without blocking the current snapshot', async () => {
    const first = btoa('apiVersion: v1\nkind: Config\ncontexts:\n- name: old\n  context: {}');
    const next = btoa('apiVersion: v1\nkind: Config\ncontexts:\n- name: current\n  context: {}');
    await storeStatelessClusterKubeconfig(first);
    let reject!: (error: Error) => void;
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    testRunner
      .mocked(request)
      .mockResolvedValueOnce({ clusters: [{ name: 'current', auth_type: '' }] });
    const loading = fetchStatelessClusterKubeConfigs(store.dispatch);
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    await clearIndexedDB();
    await storeStatelessClusterKubeconfig(next);
    reject(new Error('obsolete parse failure'));
    await loading;
    expect(store.getState().config.statelessConfigError).toBeNull();
    expect(store.getState().config.statelessClusters).toHaveProperty('current');
  });

  it.each([
    'contexts: [broken',
    'contexts: [null]',
    'contexts:\n- name: bad',
    'contexts:\n- name: 42\n  context: {}',
    'contexts:\n- name: valid\n  context: {}\n- name: null\n  context: {}',
  ])('warns and skips malformed stored contexts before matching: %s', async invalidYaml => {
    const valid = btoa('apiVersion: v1\nkind: Config\ncontexts:\n- name: valid\n  context: {}');
    const invalid = btoa(invalidYaml);
    await storeStatelessClusterKubeconfig(valid);
    await storeStatelessClusterKubeconfig(invalid);
    const warning = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(findKubeconfigByClusterName('valid')).resolves.toBe(valid);
      await expect(findKubeconfigByClusterName('missing')).resolves.toBeNull();
      expect(warning).toHaveBeenCalledTimes(1);
      await expect(deleteClusterKubeconfig('missing')).resolves.toBeNull();
      await expect(getStatelessClusterKubeConfigs()).resolves.toEqual([valid, invalid]);
    } finally {
      warning.mockRestore();
    }
  });

  it('preserves parse failures and stored kubeconfigs until a successful retry', async () => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');
    const parseError = new Error('parse failed');
    testRunner.mocked(request).mockRejectedValue(parseError);
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.fn(store.dispatch);

    try {
      await fetchStatelessClusterKubeConfigs(dispatch);

      expect(dispatch).toHaveBeenCalledWith(setStatelessConfigError('parse failed'));
      expect(store.getState().config.statelessClusters).toBeNull();
      expect(store.getState().config.statelessConfigError).toBe('parse failed');
      expect(await getStatelessClusterKubeConfigs()).toEqual(['dummy-kubeconfig']);
      expect(consoleError).toHaveBeenCalledWith('Error getting stateless config:', parseError);

      store.dispatch(
        setStatelessConfig({
          statelessClusters: { existing: { name: 'existing' } as any },
        })
      );
      dispatch.mockClear();
      await fetchStatelessClusterKubeConfigs(dispatch);

      expect(dispatch).toHaveBeenCalledWith(setStatelessConfigError('parse failed'));
      expect(store.getState().config.statelessClusters).toHaveProperty('existing');
      expect(store.getState().config.statelessConfigError).toBe('parse failed');

      testRunner.mocked(request).mockResolvedValue({
        clusters: [{ name: 'destination', auth_type: '' }],
      });
      await fetchStatelessClusterKubeConfigs(dispatch);
      expect(store.getState().config.statelessClusters).toHaveProperty('destination');
      expect(store.getState().config.statelessConfigError).toBeNull();
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    ['success', 'success'],
    ['success', 'error'],
    ['error', 'success'],
    ['error', 'error'],
  ])('ignores older %s after newer %s full-load results', async (olderResult, newerResult) => {
    await storeStatelessClusterKubeconfig('dummy-kubeconfig');
    const oldCluster = { name: 'older', auth_type: '' };
    const newCluster = { name: 'newer', auth_type: '' };
    let resolveOlder!: (value: object) => void;
    let rejectOlder!: (error: Error) => void;
    let resolveNewer!: (value: object) => void;
    let rejectNewer!: (error: Error) => void;
    testRunner
      .mocked(request)
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveOlder = resolve;
            rejectOlder = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveNewer = resolve;
            rejectNewer = reject;
          })
      );
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.fn(store.dispatch);
    try {
      const older = fetchStatelessClusterKubeConfigs(dispatch, {
        coalesce: true,
      });
      await testRunner.waitFor(() => expect(request).toHaveBeenCalledOnce());
      const newer = fetchStatelessClusterKubeConfigs(dispatch);
      await testRunner.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(fetchStatelessClusterKubeConfigs(dispatch, { coalesce: true })).toBe(newer);
      if (newerResult === 'success') resolveNewer({ clusters: [newCluster] });
      else rejectNewer(new Error('newer failure'));
      await newer;
      const latestState = store.getState().config;
      expect(latestState.statelessClusters).toEqual(
        newerResult === 'success' ? { newer: newCluster } : null
      );
      expect(latestState.statelessConfigError).toBe(
        newerResult === 'success' ? null : 'newer failure'
      );
      dispatch.mockClear();

      if (olderResult === 'success') resolveOlder({ clusters: [oldCluster] });
      else rejectOlder(new Error('older failure'));
      await older;
      expect(dispatch).not.toHaveBeenCalled();
      expect(store.getState().config).toBe(latestState);
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each(['success', 'failure'])(
    'coalesces multiple periodic ticks until a slow parse %s settles, then allows a retry',
    async outcome => {
      await storeStatelessClusterKubeconfig('dummy-kubeconfig');
      const cluster = { name: 'slow-cluster', auth_type: '' };
      let resolveParse!: (value: object) => void;
      let rejectParse!: (error: Error) => void;
      testRunner
        .mocked(request)
        .mockResolvedValue({ clusters: [cluster] })
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              resolveParse = resolve;
              rejectParse = reject;
            })
        );
      const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      const dispatch = testRunner.fn(store.dispatch);
      const poll = testRunner.fn(() =>
        fetchStatelessClusterKubeConfigs(dispatch, { coalesce: true })
      );
      const first = poll();
      await testRunner.waitFor(() => expect(request).toHaveBeenCalledOnce());
      testRunner.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
      const interval = setInterval(poll, 10_000);
      try {
        await testRunner.advanceTimersByTimeAsync(35_000);
        expect(poll).toHaveBeenCalledTimes(4);
        expect(request).toHaveBeenCalledOnce();
        expect(poll.mock.results.every(result => result.value === first)).toBe(true);

        if (outcome === 'success') resolveParse({ clusters: [cluster] });
        else rejectParse(new Error('slow parse failed'));
        await first;
        expect(store.getState().config.statelessClusters).toEqual(
          outcome === 'success' ? { 'slow-cluster': cluster } : null
        );
        expect(store.getState().config.statelessConfigError).toBe(
          outcome === 'success' ? null : 'slow parse failed'
        );
        clearInterval(interval);
        testRunner.useRealTimers();

        await fetchStatelessClusterKubeConfigs(dispatch);
        expect(request).toHaveBeenCalledTimes(2);
        expect(store.getState().config.statelessClusters).toEqual({
          'slow-cluster': cluster,
        });
        expect(store.getState().config.statelessConfigError).toBeNull();
      } finally {
        clearInterval(interval);
        testRunner.useRealTimers();
        resolveParse({ clusters: [] });
        await first;
        consoleError.mockRestore();
      }
    }
  );
});
