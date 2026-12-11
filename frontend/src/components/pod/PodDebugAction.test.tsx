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

import { render } from '@testing-library/react';
import React from 'react';
import { TestContext } from '../../test';
import { PodDebugAction } from './PodDebugAction';

const { mockAuthVisible } = vi.hoisted(() => ({ mockAuthVisible: vi.fn() }));

vi.mock('../../helpers/clusterSettings', () => ({
  loadClusterSettings: () => ({ podDebugTerminal: { isEnabled: true } }),
}));

vi.mock('../../lib/cluster', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/cluster')>()),
  getCluster: () => 'minikube',
}));

vi.mock('../common/Resource', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Resource')>()),
  AuthVisible: (props: { children: React.ReactNode }) => {
    mockAuthVisible(props);
    return <>{props.children}</>;
  },
}));

describe('PodDebugAction', () => {
  it('checks create on pods/attach, which the API server requires to attach', () => {
    const pod: any = {
      metadata: { name: 'demo', namespace: 'default', uid: 'demo-uid' },
      spec: { containers: [{ name: 'app' }] },
    };

    render(
      <TestContext>
        <PodDebugAction item={pod} />
      </TestContext>
    );

    const checks = mockAuthVisible.mock.calls.map(([props]) => ({
      verb: props.authVerb,
      subresource: props.subresource,
    }));
    expect(checks).toContainEqual({ verb: 'patch', subresource: 'ephemeralcontainers' });
    expect(checks).toContainEqual({ verb: 'create', subresource: 'attach' });
  });
});
