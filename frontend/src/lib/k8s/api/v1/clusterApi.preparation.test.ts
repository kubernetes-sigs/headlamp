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

import * as __rstestActual0 from './clusterRequests' with { rstest: 'importActual' };
import { QueryClient } from '@tanstack/react-query';

import { decodeBase64, encodeBase64 } from '../../../../helpers/base64';
import { hasClusterPreOpenHooks, runClusterPreOpenHooks } from '../../../../plugin/clusterPreOpen';
import { Headlamp } from '../../../../plugin/lib';
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import {
  fetchStatelessClusterKubeConfigs,
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from '../../../../stateless';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import {
  clusterConfigReadiness,
  clusterPreOpenOptions,
  withPreparedCluster,
} from '../../../clusterPreOpen';
import { selectVisibleClusters } from '../../../k8s/discoveryOrigin';
import {
  beginClusterPreparationRun,
  completeClusterConnectionPreparation,
  resetPreparedClusterConnections,
  resolveClusterRequestKubeconfig,
  retainPreparedClusterConnection,
} from '../../../preparedClusterConnection';
import { put, request } from './clusterRequests';

rstest.mock('../../../../plugin/clusterPreOpen', () => ({
  hasClusterPreOpenHooks: testRunner.fn(() => true),
  runClusterPreOpenHooks: testRunner.fn(),
}));
rstest.mock('./clusterRequests', () => ({
  ...(__rstestActual0),
  request: testRunner.fn(),
}));

async function outgoingKubeconfig() {
  await put('/api/v1/test', {}, false, { cluster: 'target' });
  const init = testRunner.mocked(fetch).mock.lastCall?.[1];
  return new Headers(init?.headers).get('KUBECONFIG');
}

const document = (server: string) =>
  encodeBase64(
    `contexts:\n- name: target\n  context:\n    cluster: target\nclusters:\n- name: target\n  cluster:\n    server: https://${server}.example`
  );

beforeEach(async () => {
  testRunner.clearAllMocks();
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(true);
  testRunner.mocked(runClusterPreOpenHooks).mockResolvedValue(undefined);
  testRunner.mocked(request).mockImplementation(async (_path, options) => {
    const documents = JSON.parse(String(options?.body)).kubeconfigs as string[];
    const last = documents?.at(-1);
    const server = last ? decodeBase64(last).match(/server:\s*(\S+)/)?.[1] : undefined;
    return {
      clusters: last ? [{ name: 'target', auth_type: '', ...(server ? { server } : {}) }] : [],
    };
  });
  store.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: false }));
  store.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
  store.dispatch(
    setStatelessConfig({
      statelessClusters: null,
      statelessConfigFingerprint: null,
      statelessConfigConnectionFingerprint: null,
    })
  );
  resetPreparedClusterConnections();
  await new Promise<void>((resolve, reject) => {
    const opening = indexedDB.open('kubeconfigs', 1);
    opening.onupgradeneeded = () =>
      opening.result.createObjectStore('kubeconfigStore', { keyPath: 'id', autoIncrement: true });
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

it('keeps initial stored inventory gated while an ordinary SDK import completes', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  const stored = encodeBase64(
    'contexts:\n- name: target\n  context:\n    cluster: target\nclusters:\n- name: target\n  cluster:\n    server: https://stored.example'
  );
  const extra = encodeBase64(
    'contexts:\n- name: extra\n  context:\n    cluster: extra\nclusters:\n- name: extra\n  cluster:\n    server: https://extra.example'
  );
  await storeStatelessClusterKubeconfig(stored);
  store.dispatch(
    setConfig({
      clusters: { target: { name: 'target', auth_type: '', server: 'https://backend.example' } },
    })
  );
  let finish!: (value: object) => void;
  testRunner.mocked(request).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const initial = fetchStatelessClusterKubeConfigs(store.dispatch);
  await testRunner.waitFor(() => expect(finish).toBeTypeOf('function'));
  await Headlamp.setCluster({ kubeconfig: extra });
  expect(store.getState().config.statelessClusters).toBeNull();
  expect(store.getState().config.statelessConfigLoaded).toBe(false);
  expect(
    clusterConfigReadiness(selectVisibleClusters(store.getState().config), store.getState().config)
      .ready
  ).toBe(false);
  expect(await resolveClusterRequestKubeconfig('target')).toBe(stored);
  finish({ clusters: [{ name: 'target', auth_type: '', server: 'https://stored.example' }] });
  await initial;
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  expect(store.getState().config.statelessConfigLoaded).toBe(true);
  expect(await resolveClusterRequestKubeconfig('target')).toBe(stored);
});

it('keeps displayed and outgoing endpoints aligned when a poll sees a rejected candidate', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  const a = document('a');
  const b = document('b');
  await storeStatelessClusterKubeconfig(a);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const fetchSpy = rs
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}', { status: 200 }));
  const release = retainPreparedClusterConnection('target');
  let reject!: (error: Error) => void;
  testRunner.mocked(request).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      })
  );
  try {
    const importing = Headlamp.setCluster({ kubeconfig: b });
    const failure = expect(importing).rejects.toThrow('503');
    await testRunner.waitFor(() => expect(reject).toBeTypeOf('function'));
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(selectVisibleClusters(store.getState().config)?.target.server).toBe('https://a.example');
    expect(await outgoingKubeconfig()).toBe(a);
    reject(new Error('503'));
    await failure;
    expect(selectVisibleClusters(store.getState().config)?.target.server).toBe('https://a.example');
    expect(await outgoingKubeconfig()).toBe(a);
  } finally {
    release();
    fetchSpy.mockRestore();
  }
});

it('releases a rejected import marker for a retained backend connection', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  store.dispatch(
    setConfig({
      clusters: { target: { name: 'target', auth_type: '', server: 'https://backend.example' } },
    })
  );
  completeClusterConnectionPreparation('target', { stored: false, kubeconfig: null });
  const release = retainPreparedClusterConnection('target');
  const fetchSpy = rs
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}', { status: 200 }));
  testRunner.mocked(request).mockRejectedValueOnce(new Error('parse rejected'));
  try {
    await expect(Headlamp.setCluster({ kubeconfig: document('candidate') })).rejects.toThrow(
      'parse rejected'
    );
    expect(await resolveClusterRequestKubeconfig('target')).toBeNull();
    expect(await outgoingKubeconfig()).toBeNull();
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(await resolveClusterRequestKubeconfig('target')).toBeNull();
    expect(await outgoingKubeconfig()).toBeNull();
  } finally {
    release();
    fetchSpy.mockRestore();
  }
});

it('publishes displayed metadata and outgoing PUT together immediately after SDK success', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  const a = document('a');
  const b = document('b');
  await storeStatelessClusterKubeconfig(a);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const fetchSpy = rs
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}', { status: 200 }));
  const release = retainPreparedClusterConnection('target');
  try {
    expect(selectVisibleClusters(store.getState().config)?.target.server).toBe('https://a.example');
    expect(await outgoingKubeconfig()).toBe(a);
    await Headlamp.setCluster({ kubeconfig: b });
    expect(selectVisibleClusters(store.getState().config)?.target.server).toBe('https://b.example');
    expect(await outgoingKubeconfig()).toBe(b);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(selectVisibleClusters(store.getState().config)?.target.server).toBe('https://b.example');
    expect(await outgoingKubeconfig()).toBe(b);
  } finally {
    release();
    fetchSpy.mockRestore();
  }
});

it.each(['older first', 'newer first'])(
  'keeps outgoing PUTs on B when successful imports finish %s',
  async order => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    const old = document('old');
    const a = document('a');
    const b = document('b');
    await storeStatelessClusterKubeconfig(old);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    const finishes: Array<(value: object) => void> = [];
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishes.push(resolve);
        })
    );
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishes.push(resolve);
        })
    );
    const fetchSpy = rs
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}', { status: 200 }));
    const release = retainPreparedClusterConnection('target');
    try {
      const first = Headlamp.setCluster({ kubeconfig: a });
      await testRunner.waitFor(() => expect(finishes).toHaveLength(1));
      const second = Headlamp.setCluster({ kubeconfig: b });
      await testRunner.waitFor(() => expect(finishes).toHaveLength(2));
      const parsed = { clusters: [{ name: 'target', auth_type: '' }] };
      if (order === 'older first') {
        finishes[0](parsed);
        await first;
        finishes[1](parsed);
        await second;
      } else {
        finishes[1](parsed);
        await second;
        finishes[0](parsed);
        await first;
      }
      await fetchStatelessClusterKubeConfigs(store.dispatch);
      expect(await findKubeconfigByClusterName('target')).toBe(b);
      expect(await outgoingKubeconfig()).toBe(b);
    } finally {
      release();
      fetchSpy.mockRestore();
    }
  }
);

it('pins the accepted endpoint for outgoing PUTs while an ordinary import is unvalidated', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  const current = document('current');
  const candidate = document('candidate');
  await storeStatelessClusterKubeconfig(current);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const fetchSpy = rs
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}', { status: 200 }));
  const release = retainPreparedClusterConnection('target');
  let reject!: (error: Error) => void;
  testRunner.mocked(request).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      })
  );
  try {
    expect(await outgoingKubeconfig()).toBe(current);
    const importing = Headlamp.setCluster({ kubeconfig: candidate });
    const failure = expect(importing).rejects.toThrow('parse rejected');
    await testRunner.waitFor(() => expect(reject).toBeTypeOf('function'));
    expect(await outgoingKubeconfig()).toBe(current);
    reject(new Error('parse rejected'));
    await failure;
    expect(await outgoingKubeconfig()).toBe(current);
  } finally {
    release();
    fetchSpy.mockRestore();
  }
});

it.each(['original', 'different'])(
  'reprepares an external %s document after an SDK tunnel was polled',
  async replacement => {
    const original = document('original');
    const tunnel = document('tunnel');
    const external = replacement === 'original' ? original : document('different');
    await storeStatelessClusterKubeconfig(original);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    const client = new QueryClient();
    const options = () =>
      clusterPreOpenOptions(
        'target',
        { name: 'target', auth_type: '' },
        true,
        0,
        store.dispatch,
        true,
        store.getState().config.statelessConfigRevision ?? 0
      );
    const signal = new AbortController().signal;
    await withPreparedCluster(client, options(), signal, async () =>
      expect(await resolveClusterRequestKubeconfig('target')).toBe(original)
    );
    const release = retainPreparedClusterConnection('target');
    try {
      const run = beginClusterPreparationRun('target', signal);
      await Headlamp.setCluster({ kubeconfig: tunnel, preparationRunId: run.id });
      completeClusterConnectionPreparation('target', { stored: true, kubeconfig: tunnel });
      run.release();
      await fetchStatelessClusterKubeConfigs(store.dispatch);
      expect(await resolveClusterRequestKubeconfig('target')).toBe(tunnel);
      const tunnelKey = options().queryKey;
      await storeStatelessClusterKubeconfig(external);
      await fetchStatelessClusterKubeConfigs(store.dispatch);
      expect(options().queryKey).not.toEqual(tunnelKey);
      await withPreparedCluster(client, options(), signal, async () =>
        expect(await resolveClusterRequestKubeconfig('target')).toBe(external)
      );
      expect(runClusterPreOpenHooks).toHaveBeenCalledTimes(2);
    } finally {
      release();
      client.clear();
    }
  }
);

it.each([false, true])(
  'rolls back a rejected ordinary import without deleting a newer row (%s)',
  async newerDuringParse => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    const old = document('old');
    const rejected = document('rejected');
    const newer = document('newer');
    await storeStatelessClusterKubeconfig(old);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    let reject!: (error: Error) => void;
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    const importing = Headlamp.setCluster({ kubeconfig: rejected });
    const failure = expect(importing).rejects.toThrow('parse rejected');
    await testRunner.waitFor(() => expect(reject).toBeTypeOf('function'));
    if (newerDuringParse) await storeStatelessClusterKubeconfig(newer);
    reject(new Error('parse rejected'));
    await failure;
    expect(await getStatelessClusterKubeConfigs()).toEqual(newerDuringParse ? [old, newer] : [old]);
    expect(await resolveClusterRequestKubeconfig('target')).toBe(newerDuringParse ? newer : old);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(await findKubeconfigByClusterName('target')).toBe(newerDuringParse ? newer : old);
  }
);

it.each(['older first', 'newer first'])(
  'restores the last valid endpoint when identical imports both fail (%s)',
  async order => {
    testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
    const old = document('old');
    const rejected = document('rejected');
    await storeStatelessClusterKubeconfig(old);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    const failures: Array<(error: Error) => void> = [];
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          failures.push(fail);
        })
    );
    testRunner.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          failures.push(fail);
        })
    );
    const first = Headlamp.setCluster({ kubeconfig: rejected });
    const firstFailure = expect(first).rejects.toThrow('first failed');
    await testRunner.waitFor(() => expect(failures).toHaveLength(1));
    const second = Headlamp.setCluster({ kubeconfig: rejected });
    const secondFailure = expect(second).rejects.toThrow('second failed');
    await testRunner.waitFor(() => expect(failures).toHaveLength(2));
    const release = retainPreparedClusterConnection('target');
    try {
      if (order === 'older first') {
        failures[0](new Error('first failed'));
        await firstFailure;
        failures[1](new Error('second failed'));
        await secondFailure;
      } else {
        failures[1](new Error('second failed'));
        await secondFailure;
        failures[0](new Error('first failed'));
        await firstFailure;
      }
      expect(await getStatelessClusterKubeConfigs()).toEqual([old]);
      expect(await resolveClusterRequestKubeconfig('target')).toBe(old);
    } finally {
      release();
    }
  }
);

it('does not roll back a successful identical retry when an older parse rejects', async () => {
  testRunner.mocked(hasClusterPreOpenHooks).mockReturnValue(false);
  const old = document('old');
  const identical = document('identical');
  await storeStatelessClusterKubeconfig(old);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  let reject!: (error: Error) => void;
  testRunner.mocked(request).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      })
  );
  const first = Headlamp.setCluster({ kubeconfig: identical });
  const failure = expect(first).rejects.toThrow('older parse rejected');
  await testRunner.waitFor(() => expect(reject).toBeTypeOf('function'));
  const release = retainPreparedClusterConnection('target');
  try {
    await Headlamp.setCluster({ kubeconfig: identical });
    reject(new Error('older parse rejected'));
    await failure;
    expect(await getStatelessClusterKubeConfigs()).toEqual([old, identical]);
    expect(await resolveClusterRequestKubeconfig('target')).toBe(identical);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(await findKubeconfigByClusterName('target')).toBe(identical);
  } finally {
    release();
  }
});

it('rejects an expired SDK writer and keeps the newer successful stored endpoint after polling', async () => {
  const old = document('old');
  const newer = document('newer');
  const stale = document('stale');
  await storeStatelessClusterKubeconfig(old);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const firstController = new AbortController();
  const first = beginClusterPreparationRun('target', firstController.signal);
  firstController.abort();
  const second = beginClusterPreparationRun('target', new AbortController().signal);
  await Headlamp.setCluster({ kubeconfig: newer, preparationRunId: second.id });
  completeClusterConnectionPreparation('target', { stored: true, kubeconfig: newer });
  second.release();
  const release = retainPreparedClusterConnection('target');
  try {
    await expect(
      Headlamp.setCluster({ kubeconfig: stale, preparationRunId: first.id })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getStatelessClusterKubeConfigs()).toEqual([old, newer]);
    await fetchStatelessClusterKubeConfigs(store.dispatch);
    expect(await findKubeconfigByClusterName('target')).toBe(newer);
    expect(await resolveClusterRequestKubeconfig('target')).toBe(newer);
  } finally {
    release();
    first.release();
  }
});
