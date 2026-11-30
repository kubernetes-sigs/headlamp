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

import { ThemeProvider } from '@mui/material/styles';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import * as jsyaml from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from '../../../helpers/base64';
import { loadClusterSettings, storeClusterSettings } from '../../../helpers/clusterSettings';
import { notifyClusterTagsChanged } from '../../../helpers/clusterTags';
import { parseKubeConfig, renameCluster } from '../../../lib/k8s/api/v1/clusterApi';
import type { KubeconfigObject } from '../../../lib/k8s/kubeconfig';
import { createMuiTheme } from '../../../lib/themes';
import {
  getStatelessClusterKubeConfigs,
  storeStatelessClusterKubeconfig,
} from '../../../stateless';
import { TestContext } from '../../../test';
import { ClusterNameEditor } from './ClusterNameEditor';
import { useClusterSettings } from './useClusterSettings';

vi.mock('../../../lib/k8s/api/v1/clusterApi', () => ({
  parseKubeConfig: vi.fn(),
  renameCluster: vi.fn(),
}));

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
const theme = createMuiTheme({ base: 'light', name: 'light' });

function Editor({ cluster = 'test' }: { cluster?: string }) {
  const [settings, setSettings] = useClusterSettings(cluster);
  return (
    <ThemeProvider theme={theme}>
      <ClusterNameEditor
        cluster={cluster}
        clusterConf={{
          [cluster]: { name: cluster, auth_type: '', meta_data: { source: 'kubeconfig' } },
        }}
        clusterSettings={settings}
        setClusterSettings={setSettings}
      />
      <output data-testid="tags">{JSON.stringify(settings.tags)}</output>
    </ThemeProvider>
  );
}

it.each(['same-cluster storage', 'other-cluster notification'])(
  'retains a name draft during %s',
  async notification => {
    storeClusterSettings('test', { currentName: 'saved', tags: { env: 'old' } });
    render(
      <TestContext>
        <Editor />
      </TestContext>
    );
    const name = screen.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'unsaved');
    act(() => {
      if (notification === 'same-cluster storage') {
        storeClusterSettings('test', { currentName: 'saved', tags: { env: 'new' } });
        window.dispatchEvent(new StorageEvent('storage', { key: 'cluster_settings.test' }));
      } else {
        storeClusterSettings('other', { tags: { env: 'new' } });
        notifyClusterTagsChanged();
      }
    });
    expect(name).toHaveValue('unsaved');
    expect(screen.getByTestId('tags')).toHaveTextContent(
      notification === 'same-cluster storage' ? 'new' : 'old'
    );
  }
);

it('resets the name input when the selected cluster changes', async () => {
  storeClusterSettings('test', { currentName: 'first' });
  storeClusterSettings('next', { currentName: 'second' });
  const { rerender } = render(
    <TestContext>
      <Editor />
    </TestContext>
  );
  const name = screen.getByRole('textbox', { name: 'Name' });
  await userEvent.clear(name);
  await userEvent.type(name, 'unsaved');
  rerender(
    <TestContext>
      <Editor cluster="next" />
    </TestContext>
  );
  expect(name).toHaveValue('second');
});

it('parses the renamed kubeconfig after renaming a cluster listed by a rewritten name', async () => {
  const reload = vi.fn();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('location', { ...window.location, reload });
  vi.mocked(renameCluster).mockResolvedValue({ clusters: {} });
  vi.mocked(parseKubeConfig).mockResolvedValue({ clusters: [] });
  const context = { name: 'team/prod', context: { cluster: 'prod', user: 'prod' } };
  await storeStatelessClusterKubeconfig(encodeBase64(jsyaml.dump({ contexts: [context] })));

  render(
    <TestContext>
      <Editor cluster="team--prod" />
    </TestContext>
  );
  await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'renamed{Enter}');
  await waitFor(() => expect(reload).toHaveBeenCalled());

  const [stored] = await getStatelessClusterKubeConfigs();
  const [renamed] = (jsyaml.load(decodeBase64(stored)) as KubeconfigObject).contexts;
  expect(renamed.context.extensions).toEqual([
    { name: 'headlamp_info', extension: { customName: 'renamed' } },
  ]);
  expect(parseKubeConfig).toHaveBeenCalledWith({ kubeconfig: stored });
  expect(loadClusterSettings('team--prod').currentName).toBe('renamed');
});
