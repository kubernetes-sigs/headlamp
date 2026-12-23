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

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import Node from '../../lib/k8s/node';
import store from '../../redux/stores/store';
import { setAdminSettings } from '../../settings/adminSettingsSlice';
import { parseAdminSettings } from '../../settings/parseAdminSettings';
import { TestContext } from '../../test';
import { NodeShellAction } from './NodeShellAction';

const { authChecks, loadClusterSettings } = vi.hoisted(() => ({
  authChecks: [] as Array<Record<string, unknown>>,
  loadClusterSettings: vi.fn(() => ({})),
}));

vi.mock('../../lib/cluster', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/cluster')>()),
  getCluster: () => 'page-cluster',
}));

vi.mock('../../helpers/clusterSettings', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/clusterSettings')>()),
  loadClusterSettings,
}));

vi.mock('../common/Resource', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Resource')>()),
  AuthVisible: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    authChecks.push(props);
    return <>{props.children}</>;
  },
}));

describe('NodeShellAction', () => {
  it("checks the settings and permissions of the node's cluster", () => {
    const node = new Node(
      {
        apiVersion: 'v1',
        kind: 'Node',
        metadata: { name: 'worker', uid: 'node-1', creationTimestamp: '' },
        status: { nodeInfo: { operatingSystem: 'linux' } },
      } as any,
      'node-cluster'
    );
    store.dispatch(setAdminSettings(parseAdminSettings({})));

    render(
      <TestContext>
        <NodeShellAction item={node} />
      </TestContext>
    );

    expect(loadClusterSettings).toHaveBeenCalledWith('node-cluster');
    expect(loadClusterSettings).not.toHaveBeenCalledWith('page-cluster');
    expect(
      authChecks.map(({ authVerb, subresource, cluster }) => ({
        authVerb,
        subresource,
        cluster,
      }))
    ).toEqual([
      { authVerb: 'create', subresource: undefined, cluster: 'node-cluster' },
      { authVerb: 'get', subresource: 'exec', cluster: 'node-cluster' },
    ]);
  });
});
