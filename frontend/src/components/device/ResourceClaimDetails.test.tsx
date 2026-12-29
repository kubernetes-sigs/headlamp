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
import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import Pod from '../../lib/k8s/pod';
import ResourceClaim, { type KubeResourceClaim } from '../../lib/k8s/resourceClaim';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ResourceClaimAllocatedDevices from './ResourceClaimAllocatedDevices';
import ResourceClaimConsumers from './ResourceClaimConsumers';
import { DEVICE_HEALTH_POD, RESOURCE_CLAIM_DUMMY_DATA } from './storyHelper';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

const renderInContext = (ui: ReactElement) =>
  render(
    <TestContext>
      <ThemeProvider theme={theme}>{ui}</ThemeProvider>
    </TestContext>
  );

const cluster = 'gpu-cluster';
const [pendingClaim, sharedClaim, fallbackClaim, trainerClaim] = RESOURCE_CLAIM_DUMMY_DATA.map(
  claim => new ResourceClaim(claim, cluster)
);

/** Serves the given Pods by name, keeps loading when null, and fails for any other Pod. */
const mockPods = (pods: Pod[] | null, isError = false) =>
  vi.spyOn(Pod, 'useGet').mockImplementation(((name: string) => {
    if (isError) {
      return [null, { status: 403, message: 'forbidden' }];
    }
    if (pods === null) {
      return [null, null];
    }
    const pod = pods.find(pod => pod.getName() === name);
    return pod ? [pod, null] : [null, { status: 404, message: 'not found' }];
  }) as any);

const healthLabels = () =>
  screen.queryAllByText(/^(Healthy|Unhealthy|Unknown)$/).map(label => label.textContent);

describe('ResourceClaimAllocatedDevices', () => {
  beforeEach(() => {
    mockPods([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists each granted device with its pool and driver', () => {
    renderInContext(<ResourceClaimAllocatedDevices claim={sharedClaim} />);

    const row = screen.getByText('gpu-5').closest('tr')!;
    expect(within(row).getByText('gpu')).toBeVisible();
    expect(within(row).getByText('gpu.example.com')).toBeVisible();
    expect(screen.queryByText('Chosen Alternative')).not.toBeInTheDocument();
  });

  it('names the alternative the scheduler chose from a prioritized list', () => {
    renderInContext(<ResourceClaimAllocatedDevices claim={fallbackClaim} />);

    const row = screen.getByText('gpu-6').closest('tr')!;
    expect(within(row).getByText('gpu')).toBeVisible();
    expect(within(row).getByText('small')).toBeVisible();
    expect(screen.getByText('Chosen Alternative')).toBeVisible();
  });

  it('says that a pending claim has no devices yet', () => {
    renderInContext(<ResourceClaimAllocatedDevices claim={pendingClaim} />);

    expect(screen.getByRole('status')).toHaveTextContent('No devices are allocated yet.');
  });

  it('shows the health the consuming Pod reports for each device', () => {
    mockPods([new Pod(DEVICE_HEALTH_POD)]);

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(healthLabels()).toEqual(['Healthy', 'Unhealthy']);
    expect(screen.getByLabelText('ECC error count exceeded threshold')).toBeVisible();
  });

  it('lets the keyboard reach a health label that has a message', () => {
    mockPods([new Pod(DEVICE_HEALTH_POD)]);

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(screen.getByLabelText('ECC error count exceeded threshold')).toHaveAttribute(
      'tabindex',
      '0'
    );
    expect(screen.getByText('Healthy')).not.toHaveAttribute('tabindex');
  });

  it('fetches only the Pods the claim is reserved for', () => {
    const useGet = mockPods([new Pod(DEVICE_HEALTH_POD)]);
    const useList = vi.spyOn(Pod, 'useList');

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(new Set(useGet.mock.calls.map(([name]) => name))).toEqual(new Set(['trainer-2']));
    expect(useGet).toHaveBeenCalledWith('trainer-2', 'default', { cluster });
    expect(useList).not.toHaveBeenCalled();
  });

  it('fetches no Pods when the claim has no devices', () => {
    const useGet = mockPods([]);

    renderInContext(<ResourceClaimAllocatedDevices claim={pendingClaim} />);

    expect(useGet).not.toHaveBeenCalled();
  });

  it('shows Unknown when no Pod reports the health', () => {
    renderInContext(<ResourceClaimAllocatedDevices claim={sharedClaim} />);

    expect(healthLabels()).toEqual(['Unknown']);
  });

  it('ignores Pods the claim is not reserved for', () => {
    mockPods([
      new Pod({ ...DEVICE_HEALTH_POD, metadata: { ...DEVICE_HEALTH_POD.metadata, uid: 'other' } }),
    ]);

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(healthLabels()).toEqual(['Unknown', 'Unknown']);
  });

  it('shows no health until the Pods are loaded', () => {
    mockPods(null);

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(screen.getByText('gpu-3')).toBeVisible();
    expect(healthLabels()).toEqual([]);
  });

  it('shows Unknown when the Pods cannot be read', () => {
    mockPods(null, true);

    renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);

    expect(healthLabels()).toEqual(['Unknown', 'Unknown']);
  });

  it('shows binding and consumed-capacity details for allocated devices', () => {
    const claim = new ResourceClaim(
      {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'ResourceClaim',
        metadata: {
          name: 'gpu',
          namespace: 'default',
          uid: 'gpu',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {},
        status: {
          allocation: {
            devices: {
              results: [
                {
                  request: 'gpu',
                  driver: 'gpu.example.com',
                  pool: 'worker',
                  device: 'gpu-0',
                  bindingConditions: ['driver.example.com/Ready'],
                  bindingFailureConditions: ['driver.example.com/Failed'],
                  consumedCapacity: { shares: '10' },
                  skipNodeOperations: ['NodeUnprepareResources'],
                },
              ],
            },
          },
          devices: [
            {
              driver: 'gpu.example.com',
              pool: 'worker',
              device: 'gpu-0',
              conditions: [
                {
                  type: 'driver.example.com/Ready',
                  status: 'False',
                  reason: 'ProbeFailed',
                  message: 'Device readiness probe failed',
                },
              ],
            },
          ],
        },
      } as KubeResourceClaim,
      cluster
    );

    renderInContext(<ResourceClaimAllocatedDevices claim={claim} />);

    expect(screen.getByText('driver.example.com/Ready')).toBeVisible();
    expect(screen.getByText('driver.example.com/Failed')).toBeVisible();
    expect(screen.getByText('shares: 10')).toBeVisible();
    expect(screen.getByText('NodeUnprepareResources')).toBeVisible();
    expect(screen.getByText(/driver\.example\.com\/Ready: False/)).toHaveTextContent(
      'ProbeFailed: Device readiness probe failed'
    );
  });

  it('does not reuse loaded pod state when switching to a different claim with the same consumer pod name', () => {
    const claimA = new ResourceClaim(
      {
        ...RESOURCE_CLAIM_DUMMY_DATA[3],
        metadata: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].metadata,
          namespace: 'ns-a',
          uid: 'claim-a-uid',
        },
        status: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].status,
          reservedFor: [{ resource: 'pods', name: 'worker-0', uid: 'pod-a-uid' }],
        },
      },
      'cluster-a'
    );
    const claimB = new ResourceClaim(
      {
        ...RESOURCE_CLAIM_DUMMY_DATA[3],
        metadata: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].metadata,
          namespace: 'ns-b',
          uid: 'claim-b-uid',
        },
        status: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].status,
          reservedFor: [{ resource: 'pods', name: 'worker-0', uid: 'pod-b-uid' }],
        },
      },
      'cluster-b'
    );

    const podA = new Pod({
      ...DEVICE_HEALTH_POD,
      metadata: {
        ...DEVICE_HEALTH_POD.metadata,
        name: 'worker-0',
        namespace: 'ns-a',
        uid: 'pod-a-uid',
      },
    });
    const podB = new Pod({
      ...DEVICE_HEALTH_POD,
      metadata: {
        ...DEVICE_HEALTH_POD.metadata,
        name: 'worker-0',
        namespace: 'ns-b',
        uid: 'pod-b-uid',
      },
      status: {
        ...DEVICE_HEALTH_POD.status,
        containerStatuses: DEVICE_HEALTH_POD.status?.containerStatuses?.map(status => ({
          ...status,
          allocatedResourcesStatus: status.allocatedResourcesStatus?.map(entry => ({
            ...entry,
            resources: entry.resources?.map(resource => ({ ...resource, health: 'Healthy' })),
          })),
        })),
      },
    });

    let claimBPending = true;
    vi.spyOn(Pod, 'useGet').mockImplementation(((
      name: string,
      namespace?: string,
      opts?: { cluster?: string }
    ) => {
      if (name === 'worker-0' && namespace === 'ns-a' && opts?.cluster === 'cluster-a') {
        return [podA, null];
      }
      if (name === 'worker-0' && namespace === 'ns-b' && opts?.cluster === 'cluster-b') {
        return claimBPending ? [null, null] : [podB, null];
      }
      return [null, { status: 404, message: 'not found' }];
    }) as any);

    const { rerender } = renderInContext(<ResourceClaimAllocatedDevices claim={claimA} />);
    expect(healthLabels()).toEqual(['Healthy', 'Unhealthy']);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={claimB} />
        </ThemeProvider>
      </TestContext>
    );

    // Claim B's pod request is still pending, so health must not be evaluated from Claim A's cache.
    expect(healthLabels()).toEqual([]);

    claimBPending = false;
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={claimB} />
        </ThemeProvider>
      </TestContext>
    );
    expect(healthLabels()).toEqual(['Healthy', 'Healthy']);
  });

  it('does not reuse a cached error from a prior claim in the same namespace and cluster', () => {
    const claimA = new ResourceClaim(
      {
        ...RESOURCE_CLAIM_DUMMY_DATA[3],
        metadata: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].metadata,
          namespace: 'default',
          uid: 'claim-a-uid',
        },
        status: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].status,
          reservedFor: [{ resource: 'pods', name: 'worker-0', uid: 'pod-a-uid' }],
        },
      },
      cluster
    );
    const claimB = new ResourceClaim(
      {
        ...RESOURCE_CLAIM_DUMMY_DATA[3],
        metadata: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].metadata,
          namespace: 'default',
          uid: 'claim-b-uid',
        },
        status: {
          ...RESOURCE_CLAIM_DUMMY_DATA[3].status,
          reservedFor: [{ resource: 'pods', name: 'worker-0', uid: 'pod-b-uid' }],
        },
      },
      cluster
    );

    let claimBState: [Pod | null, any] = [null, null];
    let currentClaim = 'a';
    vi.spyOn(Pod, 'useGet').mockImplementation((() => {
      if (currentClaim === 'a') {
        return [null, { status: 404, message: 'not found' }];
      }
      return claimBState;
    }) as any);

    const { rerender } = renderInContext(<ResourceClaimAllocatedDevices claim={claimA} />);
    expect(healthLabels()).toEqual(['Unknown', 'Unknown']);

    currentClaim = 'b';
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={claimB} />
        </ThemeProvider>
      </TestContext>
    );
    expect(healthLabels()).toEqual([]);

    claimBState = [
      new Pod({
        ...DEVICE_HEALTH_POD,
        metadata: {
          ...DEVICE_HEALTH_POD.metadata,
          name: 'worker-0',
          namespace: 'default',
          uid: 'pod-b-uid',
        },
      }),
      null,
    ];
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={claimB} />
        </ThemeProvider>
      </TestContext>
    );
    expect(healthLabels()).toEqual(['Healthy', 'Unhealthy']);
  });

  it('resets cached pod state across A -> B -> A claim switches when B has no consumers', () => {
    const podA = new Pod(DEVICE_HEALTH_POD);
    let claimAPending = false;
    vi.spyOn(Pod, 'useGet').mockImplementation((() =>
      claimAPending ? [null, null] : [podA, null]) as any);

    const { rerender } = renderInContext(<ResourceClaimAllocatedDevices claim={trainerClaim} />);
    expect(healthLabels()).toEqual(['Healthy', 'Unhealthy']);

    // Switch to Claim B (pendingClaim has no allocated devices / no consumers).
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={pendingClaim} />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByRole('status')).toHaveTextContent('No devices are allocated yet.');

    // Return to Claim A while its consumer pod request is still pending.
    claimAPending = true;
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={trainerClaim} />
        </ThemeProvider>
      </TestContext>
    );
    expect(healthLabels()).toEqual([]);

    // Once Claim A's pod request resolves, health renders again.
    claimAPending = false;
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceClaimAllocatedDevices claim={trainerClaim} />
        </ThemeProvider>
      </TestContext>
    );
    expect(healthLabels()).toEqual(['Healthy', 'Unhealthy']);
  });
});

describe('ResourceClaimConsumers', () => {
  it('links every Pod reserved for the claim to its page', () => {
    renderInContext(<ResourceClaimConsumers claim={sharedClaim} />);

    for (const pod of ['trainer-0', 'trainer-1']) {
      expect(screen.getByRole('link', { name: pod })).toHaveAttribute(
        'href',
        `/c/${cluster}/pods/default/${pod}`
      );
    }
  });

  it('shows a consumer of another resource without a link', () => {
    const claim = new ResourceClaim(
      {
        ...RESOURCE_CLAIM_DUMMY_DATA[1],
        status: {
          ...RESOURCE_CLAIM_DUMMY_DATA[1].status,
          reservedFor: [
            { apiGroup: 'batch.example.com', resource: 'trainers', name: 'run-1', uid: 'u' },
          ],
        },
      },
      cluster
    );
    renderInContext(<ResourceClaimConsumers claim={claim} />);

    expect(screen.getByText('trainers.batch.example.com')).toBeVisible();
    expect(screen.getByText('run-1')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('says that nothing uses a pending claim', () => {
    renderInContext(<ResourceClaimConsumers claim={pendingClaim} />);

    expect(screen.getByRole('status')).toHaveTextContent('Nothing uses this claim yet.');
  });
});
