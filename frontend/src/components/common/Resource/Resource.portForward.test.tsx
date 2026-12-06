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
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import { ContainerInfo } from './Resource';

const { mockPortForward } = vi.hoisted(() => ({ mockPortForward: vi.fn() }));

vi.mock('./PortForward', () => ({
  default: (props: any) => {
    mockPortForward(props);
    return null;
  },
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });

const container = {
  name: 'dns',
  image: 'coredns',
  imagePullPolicy: 'IfNotPresent',
  ports: [
    { name: 'dns', containerPort: 1053, protocol: 'UDP' },
    { name: 'dns-tcp', containerPort: 1054, protocol: 'TCP' },
    { name: 'sctp', containerPort: 9899, protocol: 'SCTP' },
    // The API server defaults the protocol to TCP.
    { name: 'metrics', containerPort: 9153 },
  ],
} as any;

const pod = {
  kind: 'Pod',
  metadata: { name: 'coredns', namespace: 'kube-system' },
  spec: { containers: [container] },
  status: {},
} as any;

describe('ContainerInfo ports', () => {
  beforeEach(() => {
    mockPortForward.mockReset();
  });

  it('offers port forwarding only for TCP ports', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ContainerInfo container={container} resource={pod} />
        </ThemeProvider>
      </TestContext>
    );

    const forwardedPorts = new Set(mockPortForward.mock.calls.map(([p]) => p.containerPort));
    expect([...forwardedPorts]).toEqual([1054, 9153]);
  });
});
