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

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStatus } from '../../../redux/headlampEventSlice';
import store from '../../../redux/stores/store';
import { TestContext } from '../../../test';

const { MockKubeObject, mockDispatchEvent, mockClusterAction } = vi.hoisted(() => {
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
    static isClassOf(maybeInstance: any) {
      return (
        maybeInstance._class().apiGroupName === (this as any).apiGroupName &&
        maybeInstance.kind === (this as any).kind
      );
    }
    _class() {
      return this.constructor as any;
    }
    get metadata() {
      return this.jsonData?.metadata ?? {};
    }
    getDetailsLink() {
      return `/details/${this.kind}/${this.metadata?.name}`;
    }
  }

  return {
    MockKubeObject,
    mockDispatchEvent: vi.fn(),
    mockClusterAction: vi.fn((fn: () => Promise<any>, options: any) => ({
      type: 'CLUSTER_ACTION',
      fn,
      options,
    })),
  };
});

vi.mock('../../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));

vi.mock('../../../lib/k8s/deployment', () => {
  class Deployment extends MockKubeObject {
    static kind = 'Deployment';
  }
  return { default: Deployment, __esModule: true };
});

vi.mock('../../../lib/k8s/daemonSet', () => {
  class DaemonSet extends MockKubeObject {
    static kind = 'DaemonSet';
  }
  return { default: DaemonSet, __esModule: true };
});

vi.mock('../../../lib/k8s/statefulSet', () => {
  class StatefulSet extends MockKubeObject {
    static kind = 'StatefulSet';
  }
  return { default: StatefulSet, __esModule: true };
});

vi.mock('../../../lib/k8s/pod', () => {
  class Pod extends MockKubeObject {
    static kind = 'Pod';
  }
  return { default: Pod, __esModule: true };
});

let capturedAuthProps: any = null;
vi.mock('./AuthVisible', () => ({
  default: (props: any) => {
    capturedAuthProps = props;
    return <div data-testid="auth-visible">{props.children}</div>;
  },
}));

let capturedDialogProps: any = null;
vi.mock('./RollbackDialog', () => ({
  default: (props: any) => {
    capturedDialogProps = props;
    if (!props.open) return null;
    return (
      <div data-testid="rollback-dialog">
        <span data-testid="dialog-resource-kind">{props.resourceKind}</span>
        <span data-testid="dialog-resource-name">{props.resourceName}</span>
        <button
          data-testid="dialog-confirm"
          onClick={() => props.onConfirm(props.testRevision ?? 2)}
        >
          Confirm Rollback
        </button>
        <button data-testid="dialog-close" onClick={props.onClose}>
          Close Dialog
        </button>
      </div>
    );
  },
}));

vi.mock('../../../redux/headlampEventSlice', async () => {
  const actual = (await vi.importActual('../../../redux/headlampEventSlice')) as Record<
    string,
    any
  >;
  return {
    ...actual,
    useEventCallback: () => mockDispatchEvent,
  };
});

vi.mock('../../../redux/clusterActionSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    clusterAction: (fn: () => Promise<any>, options: any) => mockClusterAction(fn, options),
  };
});

import DaemonSet from '../../../lib/k8s/daemonSet';
import Deployment from '../../../lib/k8s/deployment';
import Pod from '../../../lib/k8s/pod';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { isRollbackableResource, RollbackButton } from './RollbackButton';

function createMockResource(
  ResourceClass: any,
  name: string,
  overrides?: {
    rollback?: (opts?: any) => Promise<any>;
    getRevisionHistory?: () => Promise<any>;
  }
) {
  const instance = new (ResourceClass as any)({
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    kind: (ResourceClass as any).kind,
  });

  instance.rollback =
    overrides?.rollback ?? vi.fn().mockResolvedValue({ success: true, message: 'OK' });
  instance.getRevisionHistory = overrides?.getRevisionHistory ?? vi.fn().mockResolvedValue([]);
  return instance;
}

describe('RollbackButton', () => {
  let mockDispatch: any;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedAuthProps = null;
    capturedDialogProps = null;
    mockDispatch = vi.spyOn(store, 'dispatch').mockImplementation((action: any) => action);
  });

  afterEach(() => {
    mockDispatch.mockRestore();
  });

  describe('isRollbackableResource', () => {
    it('returns true for Deployment, DaemonSet, and StatefulSet', () => {
      const deployment = createMockResource(Deployment, 'my-dep');
      const daemonSet = createMockResource(DaemonSet, 'my-ds');
      const statefulSet = createMockResource(StatefulSet, 'my-sts');

      expect(isRollbackableResource(deployment)).toBe(true);
      expect(isRollbackableResource(daemonSet)).toBe(true);
      expect(isRollbackableResource(statefulSet)).toBe(true);
    });

    it('returns false for non-rollbackable resources', () => {
      const pod = createMockResource(Pod, 'my-pod');

      expect(isRollbackableResource(pod as any)).toBe(false);
    });

    it('throws for null, undefined, or plain objects without _class', () => {
      expect(() => isRollbackableResource(null as any)).toThrow();
      expect(() => isRollbackableResource(undefined as any)).toThrow();
      expect(() => isRollbackableResource({} as any)).toThrow();
    });
  });

  describe('rendering', () => {
    it('renders nothing when item is undefined or null', () => {
      const { container: c1 } = render(
        <TestContext>
          <RollbackButton item={undefined as any} />
        </TestContext>
      );
      expect(c1).toBeEmptyDOMElement();

      const { container: c2 } = render(
        <TestContext>
          <RollbackButton item={null as any} />
        </TestContext>
      );
      expect(c2).toBeEmptyDOMElement();
    });

    it('renders nothing when item is not a rollbackable resource', () => {
      const pod = createMockResource(Pod, 'my-pod');
      const { container } = render(
        <TestContext>
          <RollbackButton item={pod as any} />
        </TestContext>
      );
      expect(container).toBeEmptyDOMElement();
    });

    it('renders rollback button when item is a Deployment', () => {
      const deployment = createMockResource(Deployment, 'my-dep');
      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      expect(screen.getByLabelText('Rollback')).toBeInTheDocument();
      expect(capturedAuthProps?.item).toBe(deployment);
      expect(capturedAuthProps?.authVerb).toBe('update');
    });

    it('renders rollback button when item is a DaemonSet', () => {
      const daemonSet = createMockResource(DaemonSet, 'my-ds');
      render(
        <TestContext>
          <RollbackButton item={daemonSet} />
        </TestContext>
      );

      expect(screen.getByLabelText('Rollback')).toBeInTheDocument();
    });

    it('renders rollback button when item is a StatefulSet', () => {
      const statefulSet = createMockResource(StatefulSet, 'my-sts');
      render(
        <TestContext>
          <RollbackButton item={statefulSet} />
        </TestContext>
      );

      expect(screen.getByLabelText('Rollback')).toBeInTheDocument();
    });

    it('logs an error when AuthVisible triggers onError', () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deployment = createMockResource(Deployment, 'my-dep');
      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      const testError = new Error('Permission query failed');
      capturedAuthProps?.onError(testError);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error while getting authorization for rollback button'),
        testError
      );
      consoleErrorSpy.mockRestore();
    });

    it('supports buttonStyle="menu"', () => {
      const deployment = createMockResource(Deployment, 'my-dep');
      render(
        <TestContext>
          <RollbackButton item={deployment} buttonStyle="menu" />
        </TestContext>
      );

      expect(screen.getByText('Rollback')).toBeInTheDocument();
    });
  });

  describe('dialog interaction and confirmation', () => {
    it('opens RollbackDialog when the button is clicked and closes on onClose', () => {
      const deployment = createMockResource(Deployment, 'web-deploy');
      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      expect(screen.queryByTestId('rollback-dialog')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('Rollback'));

      expect(screen.getByTestId('rollback-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('dialog-resource-kind')).toHaveTextContent('Deployment');
      expect(screen.getByTestId('dialog-resource-name')).toHaveTextContent('web-deploy');

      fireEvent.click(screen.getByTestId('dialog-close'));
      expect(screen.queryByTestId('rollback-dialog')).not.toBeInTheDocument();
    });

    it('delegates getRevisionHistory to the resource', async () => {
      const mockRevisions = [
        { revision: 2, createdAt: '2026-11-01', images: ['v2'], isCurrent: true },
        { revision: 1, createdAt: '2026-10-01', images: ['v1'], isCurrent: false },
      ];
      const getHistoryMock = vi.fn().mockResolvedValue(mockRevisions);
      const deployment = createMockResource(Deployment, 'web-deploy', {
        getRevisionHistory: getHistoryMock,
      });

      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      fireEvent.click(screen.getByLabelText('Rollback'));

      const result = await capturedDialogProps.getRevisionHistory();
      expect(getHistoryMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual(mockRevisions);
    });

    it('handles rollback confirmation, dispatches events, and calls afterConfirm', async () => {
      const afterConfirmMock = vi.fn();
      const rollbackMock = vi.fn().mockResolvedValue({ success: true, message: 'Rolled back' });
      const deployment = createMockResource(Deployment, 'web-deploy', {
        rollback: rollbackMock,
      });

      render(
        <TestContext>
          <RollbackButton item={deployment} afterConfirm={afterConfirmMock} />
        </TestContext>
      );

      fireEvent.click(screen.getByLabelText('Rollback'));
      expect(screen.getByTestId('rollback-dialog')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('dialog-confirm'));

      expect(screen.queryByTestId('rollback-dialog')).not.toBeInTheDocument();
      expect(afterConfirmMock).toHaveBeenCalledTimes(1);

      expect(mockDispatchEvent).toHaveBeenCalledWith({
        resource: deployment,
        status: EventStatus.CONFIRMED,
      });

      expect(mockClusterAction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          startMessage: 'Rolling back web-deploy to previous version…',
          cancelledMessage: 'Cancelled rollback of web-deploy.',
          successMessage: 'Rolled back web-deploy to previous version.',
          errorMessage: 'Failed to rollback web-deploy.',
          startUrl: '/details/Deployment/web-deploy',
          errorUrl: '/details/Deployment/web-deploy',
        })
      );
      expect(mockDispatch).toHaveBeenCalledWith(mockClusterAction.mock.results[0].value);

      const actionFn = mockClusterAction.mock.calls[0][0];
      const result = await actionFn();
      expect(rollbackMock).toHaveBeenCalledWith({ toRevision: 2 });
      expect(result).toEqual({ success: true, message: 'Rolled back' });
    });

    it('throws error in performRollback when resource rollback returns success: false', async () => {
      const rollbackMock = vi
        .fn()
        .mockResolvedValue({ success: false, message: 'Target revision missing' });
      const deployment = createMockResource(Deployment, 'web-deploy', {
        rollback: rollbackMock,
      });

      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      fireEvent.click(screen.getByLabelText('Rollback'));
      fireEvent.click(screen.getByTestId('dialog-confirm'));

      const actionFn = mockClusterAction.mock.calls[0][0];
      await expect(actionFn()).rejects.toThrow('Target revision missing');
    });

    it('completes confirmation without error when afterConfirm is omitted', async () => {
      const deployment = createMockResource(Deployment, 'web-deploy');
      render(
        <TestContext>
          <RollbackButton item={deployment} />
        </TestContext>
      );

      fireEvent.click(screen.getByLabelText('Rollback'));
      expect(() => fireEvent.click(screen.getByTestId('dialog-confirm'))).not.toThrow();
    });
  });
});
