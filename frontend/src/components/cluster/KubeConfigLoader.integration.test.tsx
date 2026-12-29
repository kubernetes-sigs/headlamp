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

import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import * as yaml from 'js-yaml';
import { decodeBase64, encodeBase64 } from '../../helpers/base64';
import {
  getAcceptedStoredKubeconfig,
  getAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
} from '../../lib/preparedClusterConnection';
import { createMuiTheme } from '../../lib/themes';
import { setStatelessConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import {
  fetchStatelessClusterKubeConfigs,
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from '../../stateless';
import {
  fingerprintStatelessConfig,
  fingerprintStatelessConnections,
} from '../../stateless/configFingerprint';
import { TestContext } from '../../test';
import KubeConfigLoader from './KubeConfigLoader';

function document(name: string) {
  return encodeBase64(
    yaml.dump({
      clusters: [{ name, cluster: { server: `https://${name}.example` } }],
      users: [{ name, user: { token: name } }],
      contexts: [{ name, context: { cluster: name, user: name } }],
    })
  );
}

beforeEach(() => {
  testRunner.stubGlobal('indexedDB', new IDBFactory());
  resetPreparedClusterConnections();
  testRunner.spyOn(globalThis, 'fetch').mockImplementation(async (_path, options) => {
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

it('publishes the SDK-appended import at the revision advanced by the loader', async () => {
  const existing = document('existing');
  await storeStatelessClusterKubeconfig(existing);
  await fetchStatelessClusterKubeConfigs(store.dispatch);
  const baseline = store.getState().config.statelessConfigRevision ?? 0;
  expect(getAcceptedStoredKubeconfigs(baseline)).toEqual([existing]);

  const result = render(
    <TestContext>
      <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
        <KubeConfigLoader />
      </ThemeProvider>
    </TestContext>
  );
  const input = result.baseElement.querySelector<HTMLInputElement>('input[type="file"]')!;
  const imported = document('imported');
  fireEvent.change(input, {
    target: { files: [new File([decodeBase64(imported)], 'imported.yaml')] },
  });
  await screen.findByRole('checkbox', { name: 'imported' });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Clusters successfully set up!');

  const revision = store.getState().config.statelessConfigRevision ?? 0;
  const submitted = JSON.parse(String(testRunner.mocked(fetch).mock.lastCall?.[1]?.body))
    .kubeconfigs[0] as string;
  const snapshot = [existing, submitted];
  expect(revision).toBe(baseline + 1);
  expect(getAcceptedStoredKubeconfigs(revision)).toEqual(snapshot);
  expect(getAcceptedStoredKubeconfig('existing', revision)).toBe(existing);
  expect(getAcceptedStoredKubeconfig('imported', revision)).toBe(snapshot[1]);
  expect(store.getState().config.statelessConfigFingerprint).toBe(
    fingerprintStatelessConfig(snapshot)
  );
  expect(store.getState().config.statelessConfigConnectionFingerprint).toBe(
    fingerprintStatelessConnections(snapshot)
  );
  expect(await getStatelessClusterKubeConfigs()).toEqual(snapshot);

  await fetchStatelessClusterKubeConfigs(store.dispatch);
  expect(store.getState().config.statelessConfigRevision).toBe(revision);
  expect(getAcceptedStoredKubeconfigs(revision)).toEqual(snapshot);
});
