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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStatus, HeadlampEventType } from '../../../redux/headlampEventSlice';
import store from '../../../redux/stores/store';
import { TestContext } from '../../../test';

const { MockKubeObject, mockDispatchEvent, mockUseEventCallback, mockClusterAction } = vi.hoisted(
  () => {
    class MockKubeObject {
      jsonData: any;
      static kind = '';
      static apiGroupName: string | undefined = '';
      constructor(data: any) {
        this.jsonData = data;
      }
      get kind() {
        return this.jsonData?.kind ?? (this.constructor as any).kind;
      }
      get isScalable() {
        return this.jsonData?.isScalable ?? true;
      }
      get metadata() {
        return this.jsonData?.metadata ?? {};
      }
      get spec() {
        return this.jsonData?.spec;
      }
      get cluster() {
        return this.jsonData?.cluster ?? 'main';
      }
      static isClassOf(maybeInstance: any) {
        return maybeInstance?.kind === this.kind;
      }
      _class() {
        return this.constructor as any;
      }
    }

    const dispatchEvent = vi.fn();
    return {
      MockKubeObject,
      mockDispatchEvent: dispatchEvent,
      mockUseEventCallback: vi.fn((...args: any[]) => {
        void args;
        return dispatchEvent;
      }),
      mockClusterAction: vi.fn((fn: () => Promise<any>, options: any) => ({
        type: 'CLUSTER_ACTION',
        fn,
        options,
      })),
    };
  }
);

vi.mock('../../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));

vi.mock('../../../lib/k8s/deployment', () => {
  class Deployment extends MockKubeObject {
    static kind = 'Deployment';
  }
  return { default: Deployment, __esModule: true };
});

vi.mock('../../../lib/k8s/statefulSet', () => {
  class StatefulSet extends MockKubeObject {
    static kind = 'StatefulSet';
  }
  return { default: StatefulSet, __esModule: true };
});

vi.mock('../../../lib/k8s/replicaSet', () => {
  class ReplicaSet extends MockKubeObject {
    static kind = 'ReplicaSet';
  }
  return { default: ReplicaSet, __esModule: true };
});

vi.mock('../../../lib/k8s/pod', () => {
  class Pod extends MockKubeObject {
    static kind = 'Pod';
  }
  return { default: Pod, __esModule: true };
});

vi.mock('../../../redux/headlampEventSlice', async () => {
  const actual = (await vi.importActual('../../../redux/headlampEventSlice')) as Record<
    string,
    any
  >;
  return {
    ...actual,
    useEventCallback: (eventType: any) => mockUseEventCallback(eventType),
  };
});

vi.mock('../../../redux/clusterActionSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    clusterAction: (fn: () => Promise<any>, options: any) => mockClusterAction(fn, options),
  };
});

vi.mock('../Tooltip', () => ({
  LightTooltip: ({ title, children }: any) => (
    <div data-testid="scale-warning-tooltip" title={title}>
      {children}
    </div>
  ),
}));

import Deployment from '../../../lib/k8s/deployment';
import Pod from '../../../lib/k8s/pod';
import ReplicaSet from '../../../lib/k8s/replicaSet';
import StatefulSet from '../../../lib/k8s/statefulSet';
import ScaleMultipleButton, { isScalableResource, ScalableResource } from './ScaleMultipleButton';

function createMockResource(
  ResourceClass: any,
  name: string,
  options?: {
    replicas?: any;
    isScalable?: boolean;
    allowed?: boolean;
    getAuthorization?: () => Promise<any>;
    scale?: (replicas: number) => Promise<any>;
  }
) {
  const instance = new ResourceClass({
    kind: ResourceClass.kind,
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    spec: options?.replicas !== undefined ? { replicas: options.replicas } : undefined,
    isScalable: options?.isScalable ?? true,
  });

  const allowed = options?.allowed ?? true;
  instance.getAuthorization =
    options?.getAuthorization ?? vi.fn().mockResolvedValue({ status: { allowed } });
  instance.scale = options?.scale ?? vi.fn().mockResolvedValue(undefined);
  return instance;
}

function renderScaleMultipleButton(
  items: ScalableResource[],
  props?: { buttonStyle?: 'action' | 'menu'; afterConfirm?: () => void }
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <ScaleMultipleButton items={items} {...props} />
        </TestContext>
      </QueryClientProvider>
    ),
  };
}

describe('ScaleMultipleButton', () => {
  let mockDispatch: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatch = vi.spyOn(store, 'dispatch').mockImplementation((action: any) => action);
  });

  afterEach(() => {
    mockDispatch.mockRestore();
  });

  describe('isScalableResource', () => {
    it('returns true for scalable Deployment, StatefulSet, and ReplicaSet', () => {
      const dep = createMockResource(Deployment, 'dep-1');
      const sts = createMockResource(StatefulSet, 'sts-1');
      const rs = createMockResource(ReplicaSet, 'rs-1');

      expect(isScalableResource(dep)).toBe(true);
      expect(isScalableResource(sts)).toBe(true);
      expect(isScalableResource(rs)).toBe(true);
    });

    it('returns false when isScalable is false or kind is unsupported', () => {
      const nonScalableDep = createMockResource(Deployment, 'dep-2', { isScalable: false });
      const pod = createMockResource(Pod, 'pod-1');

      expect(isScalableResource(nonScalableDep)).toBe(false);
      expect(isScalableResource(pod)).toBe(false);
    });
  });

  describe('RBAC and visibility', () => {
    it('renders nothing when items is empty or undefined', () => {
      const { container: c1 } = renderScaleMultipleButton([]);
      expect(c1).toBeEmptyDOMElement();

      const { container: c2 } = renderScaleMultipleButton(undefined as any);
      expect(c2).toBeEmptyDOMElement();
    });

    it('renders nothing while authorization checks are pending', async () => {
      const depAllowed = createMockResource(Deployment, 'dep-allowed', { allowed: true });
      const pendingPromise = new Promise(() => {});
      const depPending = createMockResource(Deployment, 'dep-pending', {
        getAuthorization: () => pendingPromise,
      });

      const { container, queryClient, rerender } = renderScaleMultipleButton([depAllowed]);
      expect(await screen.findByLabelText('Scale items')).toBeInTheDocument();

      rerender(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <ScaleMultipleButton items={[depAllowed, depPending]} />
          </TestContext>
        </QueryClientProvider>
      );
      expect(container).toBeEmptyDOMElement();
    });

    it('renders nothing when no items are authorized', async () => {
      const dep = createMockResource(Deployment, 'dep-denied', { allowed: false });
      const { container, queryClient } = renderScaleMultipleButton([dep]);

      await waitFor(() => {
        expect(dep.getAuthorization).toHaveBeenCalled();
        expect(queryClient.isFetching()).toBe(0);
        const query = queryClient.getQueryCache().findAll()[0];
        expect(query?.state.status).toBe('success');
      });
      expect(container).toBeEmptyDOMElement();
    });

    it('renders button once authorized and requests scale patch permission', async () => {
      const dep = createMockResource(Deployment, 'dep-allowed', { replicas: 3 });
      renderScaleMultipleButton([dep]);

      const button = await screen.findByLabelText('Scale items');
      expect(button).toBeInTheDocument();
      expect(dep.getAuthorization).toHaveBeenCalledWith('patch', { subresource: 'scale' });
    });

    it('supports buttonStyle="menu"', async () => {
      const dep = createMockResource(Deployment, 'dep-menu', { replicas: 2 });
      renderScaleMultipleButton([dep], { buttonStyle: 'menu' });

      expect(await screen.findByText('Scale items')).toBeInTheDocument();
    });
  });

  describe('dialog interactions and scaling', () => {
    it('initializes replicas from the first authorized item and lists only authorized items', async () => {
      const depAllowed = createMockResource(Deployment, 'web-app', { replicas: 4, allowed: true });
      const depDenied = createMockResource(Deployment, 'secret-app', {
        replicas: 10,
        allowed: false,
      });

      renderScaleMultipleButton([depDenied, depAllowed]);

      fireEvent.click(await screen.findByLabelText('Scale items'));

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('web-app')).toBeInTheDocument();
      expect(within(dialog).queryByText('secret-app')).not.toBeInTheDocument();

      const input = within(dialog).getByRole('spinbutton') as HTMLInputElement;
      expect(input.value).toBe('4');
    });

    it('falls back to 0 replicas when spec.replicas is missing', async () => {
      const depNoSpec = createMockResource(Deployment, 'no-spec');
      renderScaleMultipleButton([depNoSpec]);

      fireEvent.click(await screen.findByLabelText('Scale items'));

      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByRole('spinbutton') as HTMLInputElement;
      expect(input.value).toBe('0');
      expect(within(dialog).getByLabelText('Decrement')).toBeDisabled();
    });

    it('falls back to 0 replicas when spec.replicas is non-numeric', async () => {
      const depInvalidReplicas = createMockResource(Deployment, 'invalid-replicas', {
        replicas: 'invalid',
      });
      renderScaleMultipleButton([depInvalidReplicas]);

      fireEvent.click(await screen.findByLabelText('Scale items'));

      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByRole('spinbutton') as HTMLInputElement;
      expect(input.value).toBe('0');
      expect(within(dialog).getByLabelText('Decrement')).toBeDisabled();
    });

    it('increments, decrements, clamps negative/NaN input, and shows warning at >= 100 replicas', async () => {
      const dep = createMockResource(Deployment, 'web-app', { replicas: 1 });
      renderScaleMultipleButton([dep]);

      fireEvent.click(await screen.findByLabelText('Scale items'));
      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByRole('spinbutton') as HTMLInputElement;

      fireEvent.click(within(dialog).getByLabelText('Increment'));
      expect(input.value).toBe('2');

      fireEvent.click(within(dialog).getByLabelText('Decrement'));
      expect(input.value).toBe('1');

      fireEvent.change(input, { target: { value: '-5' } });
      expect(input.value).toBe('0');

      fireEvent.change(input, { target: { value: '' } });
      expect(input.value).toBe('0');

      expect(within(dialog).queryByTestId('scale-warning-tooltip')).not.toBeInTheDocument();

      fireEvent.change(input, { target: { value: '100' } });
      expect(input.value).toBe('100');
      expect(within(dialog).getByTestId('scale-warning-tooltip')).toHaveAttribute(
        'title',
        "A large number of replicas may negatively impact the cluster's performance"
      );
    });

    it('closes dialog on Cancel without dispatching clusterAction', async () => {
      const dep = createMockResource(Deployment, 'web-app', { replicas: 2 });
      renderScaleMultipleButton([dep]);

      fireEvent.click(await screen.findByLabelText('Scale items'));
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('cancel-button'));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(mockClusterAction).not.toHaveBeenCalled();
      expect(dep.scale).not.toHaveBeenCalled();
    });

    it('scales only authorized items, dispatches event, and calls afterConfirm on Apply', async () => {
      const afterConfirmMock = vi.fn();
      const dep1 = createMockResource(Deployment, 'dep-1', { replicas: 2, allowed: true });
      const dep2 = createMockResource(StatefulSet, 'sts-2', { replicas: 5, allowed: true });
      const depDenied = createMockResource(ReplicaSet, 'rs-denied', {
        replicas: 1,
        allowed: false,
      });

      renderScaleMultipleButton([dep1, depDenied, dep2], { afterConfirm: afterConfirmMock });

      fireEvent.click(await screen.findByLabelText('Scale items'));
      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByRole('spinbutton');
      fireEvent.change(input, { target: { value: '6' } });

      fireEvent.click(within(dialog).getByTestId('confirm-button'));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(afterConfirmMock).toHaveBeenCalledTimes(1);

      expect(mockUseEventCallback).toHaveBeenCalledWith(HeadlampEventType.SCALE_RESOURCES);
      expect(mockDispatchEvent).toHaveBeenCalledWith({
        resources: [dep1, dep2],
        numReplicas: 6,
        status: EventStatus.CONFIRMED,
      });

      expect(mockClusterAction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          startMessage: 'Scaling 2 items…',
          cancelledMessage: 'Cancelled scaling 2 items.',
          successMessage: 'Scaled 2 items.',
          errorMessage: 'Failed to scale 2 items.',
        })
      );
      expect(mockDispatch).toHaveBeenCalledWith(mockClusterAction.mock.results[0].value);

      const actionFn = mockClusterAction.mock.calls[0][0];
      await actionFn();
      expect(dep1.scale).toHaveBeenCalledWith(6);
      expect(dep2.scale).toHaveBeenCalledWith(6);
      expect(depDenied.scale).not.toHaveBeenCalled();
    });

    it('completes Apply cleanly when afterConfirm is omitted', async () => {
      const dep = createMockResource(Deployment, 'dep-1', { replicas: 2, allowed: true });
      renderScaleMultipleButton([dep]);

      fireEvent.click(await screen.findByLabelText('Scale items'));
      expect(() => fireEvent.click(screen.getByTestId('confirm-button'))).not.toThrow();
    });
  });
});
