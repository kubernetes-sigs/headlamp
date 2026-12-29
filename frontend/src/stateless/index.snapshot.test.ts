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

import { QueryClient } from '@tanstack/react-query';
import { IDBFactory } from 'fake-indexeddb';
import * as yaml from 'js-yaml';
import { decodeBase64, encodeBase64 } from '../helpers/base64';
import { clusterPreOpenOptions } from '../lib/clusterPreOpen';
import { put } from '../lib/k8s/api/v1/clusterRequests';
import {
  getAcceptedStoredKubeconfig,
  getAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
  retainPreparedClusterConnection,
} from '../lib/preparedClusterConnection';
import { setStatelessConfig } from '../redux/configSlice';
import store from '../redux/stores/store';
import {
  fetchStatelessClusterKubeConfigs,
  findAndReplaceKubeconfig,
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from './index';

function document(names: string[], server = 'https://old.example') {
  return encodeBase64(
    yaml.dump({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: names.map(name => ({
        name,
        cluster: { server: name === 'target' ? server : `https://${name}.example` },
      })),
      users: names.map(name => ({ name, user: { token: name } })),
      contexts: names.map(name => ({ name, context: { cluster: name, user: name } })),
      'current-context': names[0],
    })
  );
}

beforeEach(() => {
  testRunner.stubGlobal('indexedDB', new IDBFactory());
  resetPreparedClusterConnections();
  testRunner.spyOn(globalThis, 'fetch').mockImplementation(async (path, options) => {
    if (String(path).endsWith('/parseKubeConfig')) {
      const documents = JSON.parse(String(options?.body)).kubeconfigs as string[];
      return new Response(
        JSON.stringify({
          clusters: documents.flatMap(document => {
            const parsed = yaml.load(decodeBase64(document)) as { contexts: { name: string }[] };
            return parsed.contexts.map(context => ({ name: context.name, auth_type: '' }));
          }),
        }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 200 });
  });
  store.dispatch(
    setStatelessConfig({
      statelessClusters: null,
      statelessConfigLoaded: false,
      statelessConfigFingerprint: null,
      statelessConfigConnectionFingerprint: null,
    })
  );
});

afterEach(() => {
  testRunner.unstubAllGlobals();
  testRunner.restoreAllMocks();
});

it('makes replacement immediately available to the gate and outgoing PUT while preserving siblings', async () => {
  const original = document(['target', 'sibling']);
  const unrelated = document(['unrelated']);
  const replacement = document(['target'], 'https://replacement.example');
  await storeStatelessClusterKubeconfig(original);
  await storeStatelessClusterKubeconfig(unrelated);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const revision = store.getState().config.statelessConfigRevision ?? 0;
  const client = new QueryClient();
  const gate = () =>
    clusterPreOpenOptions(
      'target',
      { name: 'target', auth_type: '' },
      true,
      0,
      store.dispatch,
      true,
      store.getState().config.statelessConfigRevision ?? 0
    );
  const oldGate = gate();
  const release = retainPreparedClusterConnection('target');
  try {
    await client.fetchQuery(oldGate);
    await findAndReplaceKubeconfig('target', replacement);

    const snapshot = await getStatelessClusterKubeConfigs();
    expect(snapshot).toEqual([expect.any(String), unrelated, replacement]);
    expect(snapshot[0]).not.toBe(original);
    expect(yaml.load(decodeBase64(snapshot[0]))).toMatchObject({
      contexts: [{ name: 'sibling' }],
      clusters: [{ name: 'sibling' }],
      users: [{ name: 'sibling' }],
      'current-context': 'sibling',
    });
    expect(getAcceptedStoredKubeconfigs(revision)).toEqual(snapshot);
    expect(getAcceptedStoredKubeconfig('target', revision)).toBe(replacement);
    expect(getAcceptedStoredKubeconfig('sibling', revision)).toBe(snapshot[0]);
    expect(getAcceptedStoredKubeconfig('unrelated', revision)).toBe(unrelated);
    expect(gate().queryKey).not.toEqual(oldGate.queryKey);
    await client.fetchQuery(gate());
    await put('/api/v1/test', {}, false, { cluster: 'target' });
    expect(new Headers(testRunner.mocked(fetch).mock.lastCall?.[1]?.headers).get('KUBECONFIG')).toBe(
      replacement
    );
  } finally {
    release();
    client.clear();
  }
});
