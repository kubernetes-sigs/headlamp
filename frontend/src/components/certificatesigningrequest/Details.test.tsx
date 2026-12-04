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

import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CertificateSigningRequest, {
  DEFAULT_APPROVE_MESSAGE,
  DEFAULT_APPROVE_REASON,
  DEFAULT_DENY_MESSAGE,
  DEFAULT_DENY_REASON,
  type KubeCertificateSigningRequest,
} from '../../lib/k8s/certificateSigningRequest';
import { TestContext } from '../../test';
import CertificateSigningRequestDetails from './Details';
import { CSR_DUMMY_DATA } from './storyHelper';

const { mockClusterAction, mockAuthVisible, mockDetailsGrid } = vi.hoisted(() => {
  const mockClusterAction = vi.fn(
    (callback: () => Promise<unknown>, options: { cancelCallback?: () => void }) => ({
      type: 'clusterAction/mock',
      callback,
      options,
    })
  );
  const mockAuthVisible = vi.fn();
  const mockDetailsGrid = vi.fn();

  return { mockClusterAction, mockAuthVisible, mockDetailsGrid };
});

let currentCSR: CertificateSigningRequest | null = null;

vi.mock('../../redux/clusterActionSlice', async importOriginal => {
  const actual = await importOriginal<typeof import('../../redux/clusterActionSlice')>();
  return {
    ...actual,
    clusterAction: mockClusterAction,
  };
});

vi.mock('../common/Resource/AuthVisible', () => ({
  __esModule: true,
  default: (props: { children: React.ReactNode }) => {
    mockAuthVisible(props);
    return <>{props.children}</>;
  },
}));

vi.mock('../common/Resource', async importOriginal => {
  const actual = await importOriginal<typeof import('../common/Resource')>();
  return {
    ...actual,
    DetailsGrid: (props: any) => {
      mockDetailsGrid(props);
      const renderedActions =
        typeof props.actions === 'function' ? props.actions(currentCSR) : props.actions;
      return (
        <div>
          {renderedActions?.map((entry: any) => (
            <React.Fragment key={entry.id}>{entry.action}</React.Fragment>
          ))}
        </div>
      );
    },
  };
});

function makeCSRInstance(data: KubeCertificateSigningRequest, cluster = 'cluster-1') {
  const csr = new CertificateSigningRequest(data, cluster);
  csr.approve = vi.fn().mockResolvedValue(data);
  csr.deny = vi.fn().mockResolvedValue(data);
  return csr;
}

function renderDetails(csr: CertificateSigningRequest, cluster?: string) {
  currentCSR = csr;
  return render(
    <TestContext routerMap={{ name: csr.getName() }}>
      <CertificateSigningRequestDetails cluster={cluster} />
    </TestContext>
  );
}

describe('CertificateSigningRequestDetails', () => {
  beforeEach(() => {
    mockClusterAction.mockClear();
    mockAuthVisible.mockClear();
    mockDetailsGrid.mockReset();
    currentCSR = null;
  });

  it('renders Approve and Deny actions gated by approval subresource RBAC for a pending CSR', () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-east');

    renderDetails(pendingCSR);

    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();

    expect(mockAuthVisible).toHaveBeenCalledTimes(2);
    for (const [authProps] of mockAuthVisible.mock.calls) {
      expect(authProps.item).toBe(pendingCSR);
      expect(authProps.authVerb).toBe('update');
      expect(authProps.subresource).toBe('approval');
      expect(authProps.cluster).toBe('cluster-east');
    }
  });

  it('does not render Approve or Deny actions for non-Pending CSRs', () => {
    const approvedCSR = makeCSRInstance({
      ...CSR_DUMMY_DATA[0],
      metadata: {
        ...CSR_DUMMY_DATA[0].metadata,
        name: 'csr-approved-only',
        uid: 'csr-uid-approved',
      },
      status: {
        conditions: [{ type: 'Approved', status: 'True' }],
      },
    });
    const failedCSR = makeCSRInstance({
      ...CSR_DUMMY_DATA[0],
      metadata: { ...CSR_DUMMY_DATA[0].metadata, name: 'csr-failed', uid: 'csr-uid-failed' },
      status: {
        conditions: [{ type: 'Failed', status: 'True' }],
      },
    });

    for (const csr of [
      makeCSRInstance(CSR_DUMMY_DATA[1]),
      makeCSRInstance(CSR_DUMMY_DATA[2]),
      approvedCSR,
      failedCSR,
    ]) {
      const { unmount } = renderDetails(csr);
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
      unmount();
    }
  });

  it('opens the Approve dialog with defaults and dispatches approve with edited values', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');

    renderDetails(pendingCSR);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const reasonInput = screen.getByLabelText('Reason') as HTMLInputElement;
    const messageInput = screen.getByLabelText('Message') as HTMLInputElement;
    expect(reasonInput.value).toBe(DEFAULT_APPROVE_REASON);
    expect(messageInput.value).toBe(DEFAULT_APPROVE_MESSAGE);

    fireEvent.change(reasonInput, { target: { value: 'AdminVerified' } });
    fireEvent.change(messageInput, { target: { value: 'Verified node identity' } });

    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(mockClusterAction).toHaveBeenCalledTimes(1);

    // Both actions are disabled while the action is pending.
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('button', { name: 'Deny' })).toHaveAttribute('aria-disabled', 'true');

    const [callback] = mockClusterAction.mock.calls[0];
    await act(async () => {
      await callback();
    });

    expect(pendingCSR.approve).toHaveBeenCalledWith({
      reason: 'AdminVerified',
      message: 'Verified node identity',
      cluster: 'cluster-1',
    });
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('opens the Deny dialog with defaults, dispatches deny with cluster override, and re-enables buttons on cancelCallback', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');

    renderDetails(pendingCSR, 'cluster-override');

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-describedby', 'csr-approval-dialog-description');
    const reasonInput = screen.getByLabelText('Reason') as HTMLInputElement;
    const messageInput = screen.getByLabelText('Message') as HTMLInputElement;
    expect(reasonInput.value).toBe(DEFAULT_DENY_REASON);
    expect(messageInput.value).toBe(DEFAULT_DENY_MESSAGE);

    const confirmButtons = screen.getAllByRole('button', { name: 'Deny' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(mockClusterAction).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Deny' })).toHaveAttribute('aria-disabled', 'true');

    const [callback, options] = mockClusterAction.mock.calls[0];
    act(() => {
      options.cancelCallback?.();
    });

    expect(screen.getByRole('button', { name: 'Deny' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );

    await act(async () => {
      await callback();
    });

    expect(pendingCSR.deny).toHaveBeenCalledWith({
      reason: DEFAULT_DENY_REASON,
      message: DEFAULT_DENY_MESSAGE,
      cluster: 'cluster-override',
    });
  });

  it('re-enables buttons and propagates errors when approval fails', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    pendingCSR.approve = vi.fn().mockRejectedValue(new Error('Forbidden'));

    renderDetails(pendingCSR);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    const [callback] = mockClusterAction.mock.calls[0];
    let caughtError: unknown;
    await act(async () => {
      try {
        await callback();
      } catch (err) {
        caughtError = err;
      }
    });

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe('Forbidden');
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('closes an open confirmation dialog when switching CSR or when the CSR is no longer Pending', () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    currentCSR = pendingCSR;

    const { rerender } = render(
      <TestContext routerMap={{ name: pendingCSR.getName() }}>
        <CertificateSigningRequestDetails name={pendingCSR.getName()} cluster="cluster-1" />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    rerender(
      <TestContext routerMap={{ name: 'other-csr' }}>
        <CertificateSigningRequestDetails name="other-csr" cluster="cluster-1" />
      </TestContext>
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Re-open and simulate a live resource update moving the CSR to Approved.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    const latestDetailsProps = mockDetailsGrid.mock.calls[mockDetailsGrid.mock.calls.length - 1][0];
    const approvedSameCSR = makeCSRInstance(
      {
        ...CSR_DUMMY_DATA[0],
        status: { conditions: [{ type: 'Approved', status: 'True' }] },
      },
      'cluster-1'
    );

    act(() => {
      latestDetailsProps.onResourceUpdate?.(approvedSameCSR);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Re-open and simulate the CSR being deleted / returning null.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    act(() => {
      latestDetailsProps.onResourceUpdate?.(null, new Error('Not Found'));
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('refreshes the pending CSR on live Pending updates without resetting dialog inputs', async () => {
    const initialCSR = makeCSRInstance(
      {
        ...CSR_DUMMY_DATA[0],
        metadata: { ...CSR_DUMMY_DATA[0].metadata, resourceVersion: '100' },
      },
      'cluster-1'
    );
    const updatedCSR = makeCSRInstance(
      {
        ...CSR_DUMMY_DATA[0],
        metadata: { ...CSR_DUMMY_DATA[0].metadata, resourceVersion: '101' },
      },
      'cluster-1'
    );
    renderDetails(initialCSR, 'cluster-1');

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'CustomReason' } });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Custom message' } });

    const latestDetailsProps = mockDetailsGrid.mock.calls[mockDetailsGrid.mock.calls.length - 1][0];
    act(() => {
      latestDetailsProps.onResourceUpdate?.(updatedCSR);
    });

    // Dialog stays open and preserves user input.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('CustomReason');
    expect((screen.getByLabelText('Message') as HTMLInputElement).value).toBe('Custom message');

    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    const [callback] = mockClusterAction.mock.calls[0];
    await act(async () => {
      await callback();
    });

    expect(initialCSR.approve).not.toHaveBeenCalled();
    expect(updatedCSR.approve).toHaveBeenCalledWith({
      reason: 'CustomReason',
      message: 'Custom message',
      cluster: 'cluster-1',
    });
  });

  it('tracks submitting state per CSR independently and prevents duplicate confirm dispatches', async () => {
    const csrA = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    const csrB = makeCSRInstance(
      {
        ...CSR_DUMMY_DATA[0],
        metadata: { ...CSR_DUMMY_DATA[0].metadata, name: 'csr-node-2', uid: 'csr-uid-2' },
      },
      'cluster-1'
    );
    currentCSR = csrA;

    const { rerender } = render(
      <TestContext routerMap={{ name: csrA.getName() }}>
        <CertificateSigningRequestDetails name={csrA.getName()} cluster="cluster-1" />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    const confirmButton = confirmButtons[confirmButtons.length - 1];
    // Rapid double-click must only dispatch once.
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    expect(mockClusterAction).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    // Switching to CSR B leaves CSR B's actions enabled.
    currentCSR = csrB;
    rerender(
      <TestContext routerMap={{ name: csrB.getName() }}>
        <CertificateSigningRequestDetails name={csrB.getName()} cluster="cluster-1" />
      </TestContext>
    );
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );

    // Switching back to CSR A still shows it disabled until its callback completes.
    currentCSR = csrA;
    rerender(
      <TestContext routerMap={{ name: csrA.getName() }}>
        <CertificateSigningRequestDetails name={csrA.getName()} cluster="cluster-1" />
      </TestContext>
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    const [callback] = mockClusterAction.mock.calls[0];
    await act(async () => {
      await callback();
    });
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('passes undefined cluster instead of empty string when neither prop nor CSR specifies a cluster', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], '');

    renderDetails(pendingCSR);

    for (const [authProps] of mockAuthVisible.mock.calls) {
      expect(authProps.cluster).toBeUndefined();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    const [callback] = mockClusterAction.mock.calls[0];
    await act(async () => {
      await callback();
    });

    expect(pendingCSR.approve).toHaveBeenCalledWith({
      reason: DEFAULT_APPROVE_REASON,
      message: DEFAULT_APPROVE_MESSAGE,
      cluster: undefined,
    });
  });

  it('closes the dialog without dispatching when Cancel is clicked', () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0]);

    renderDetails(pendingCSR);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockClusterAction).not.toHaveBeenCalled();
  });
});
