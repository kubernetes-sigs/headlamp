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
import { render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Pod, { KubePod } from '../../lib/k8s/pod';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import PodDetails from './Details';

vi.mock('../../lib/k8s/event', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/k8s/event')>();
  return {
    ...actual,
    default: class MockEvent extends actual.default {
      static useObjectEvents() {
        return [];
      }
      static objectEvents() {
        return Promise.resolve([]);
      }
    },
  };
});

vi.mock('../common/Resource/AuthVisible', () => ({
  default: ({ children }: any) => <>{children}</>,
}));

describe('PodDetails missing status integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders PodDetails with real DetailsGrid when pod.status is undefined', () => {
    const podJson = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'pending-pod',
        namespace: 'default',
        uid: 'pod-uid-pending',
        creationTimestamp: '2025-01-01T00:00:00Z',
        resourceVersion: '1',
      },
      spec: {
        containers: [{ name: 'app', image: 'nginx:latest' }],
        nodeName: 'worker-1',
      },
    } as unknown as KubePod;

    const pod = new Pod(podJson, 'main');
    vi.spyOn(Pod, 'useGet').mockReturnValue([pod, null] as any);

    render(
      <TestContext
        routerMap={{ namespace: 'default', name: 'pending-pod' }}
        urlPrefix="/c/main/pods"
      >
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <PodDetails name="pending-pod" namespace="default" cluster="main" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Host IP')).toBeInTheDocument();
    expect(screen.getByText('Pod IP')).toBeInTheDocument();
    expect(screen.getByText('QoS Class')).toBeInTheDocument();
    expect(screen.getByText('worker-1')).toBeInTheDocument();
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(screen.queryByText('Nominated Node')).not.toBeInTheDocument();
    expect(screen.queryByText('Start Time')).not.toBeInTheDocument();
    expect(screen.queryByText('Reason')).not.toBeInTheDocument();
    expect(screen.queryByText('Message')).not.toBeInTheDocument();
  });
});
