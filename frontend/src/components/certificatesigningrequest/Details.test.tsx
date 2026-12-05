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
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCluster } from '../../lib/cluster';
import { kubeObjectQueryKey } from '../../lib/k8s/api/v2/hooks';
import CertificateSigningRequest, {
  DEFAULT_APPROVE_MESSAGE,
  DEFAULT_APPROVE_REASON,
  DEFAULT_DENY_MESSAGE,
  DEFAULT_DENY_REASON,
  type KubeCertificateSigningRequest,
} from '../../lib/k8s/certificateSigningRequest';
import { resetAccessibleNamespaces } from '../../lib/queryClient';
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

vi.mock('../../lib/cluster', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/cluster')>();
  return {
    ...actual,
    getCluster: vi.fn((...args: Parameters<typeof actual.getCluster>) =>
      actual.getCluster(...args)
    ),
  };
});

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

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

function renderDetails(
  csr: CertificateSigningRequest,
  cluster?: string,
  queryClient = makeQueryClient()
) {
  currentCSR = csr;
  return {
    queryClient,
    ...render(
      <TestContext routerMap={{ name: csr.getName() }}>
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails cluster={cluster} />
        </QueryClientProvider>
      </TestContext>
    ),
  };
}

describe('CertificateSigningRequestDetails', () => {
  let canApproveSignerSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockClusterAction.mockClear();
    mockAuthVisible.mockClear();
    mockDetailsGrid.mockReset();
    currentCSR = null;
    canApproveSignerSpy = vi
      .spyOn(CertificateSigningRequest, 'canApproveSigner')
      .mockResolvedValue(true);
  });

  afterEach(() => {
    canApproveSignerSpy.mockRestore();
  });

  it('renders Approve and Deny actions gated by approval subresource and signer RBAC for a pending CSR', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-east');

    renderDetails(pendingCSR);

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();

    expect(canApproveSignerSpy).toHaveBeenCalledWith(pendingCSR.signerName, 'cluster-east');
    expect(mockAuthVisible).toHaveBeenCalledTimes(2);
    for (const [authProps] of mockAuthVisible.mock.calls) {
      expect(authProps.item).toBe(pendingCSR);
      expect(authProps.authVerb).toBe('update');
      expect(authProps.subresource).toBe('approval');
      expect(authProps.cluster).toBe('cluster-east');
    }
  });

  it('hides both Approve and Deny when signer approval permission is denied and rechecks after identity reset', async () => {
    canApproveSignerSpy.mockResolvedValueOnce(false).mockResolvedValue(true);
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-east');

    renderDetails(pendingCSR);

    await waitFor(() => {
      expect(canApproveSignerSpy).toHaveBeenCalledWith(pendingCSR.signerName, 'cluster-east');
    });
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(mockAuthVisible).not.toHaveBeenCalled();

    // After a cluster identity reset, the cached denial is cleared and permissions are rechecked.
    act(() => {
      resetAccessibleNamespaces('cluster-east');
    });

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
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

  it('opens the Approve dialog with defaults, dispatches approve with edited values, and refreshes the details cache', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    const approvedData: KubeCertificateSigningRequest = {
      ...CSR_DUMMY_DATA[0],
      status: {
        conditions: [
          {
            type: 'Approved',
            status: 'True',
            reason: 'AdminVerified',
            message: 'Verified node identity',
          },
        ],
      },
    };
    pendingCSR.approve = vi.fn().mockResolvedValue(approvedData);

    const { queryClient } = renderDetails(pendingCSR);
    const queryKey = kubeObjectQueryKey({
      cluster: 'cluster-1',
      endpoint: CertificateSigningRequest.apiEndpoint.apiInfo[0],
      name: pendingCSR.getName(),
    });
    queryClient.setQueryData(queryKey, pendingCSR);
    const setQueryDataSpy = vi.spyOn(queryClient, 'setQueryData');
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));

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
    expect(setQueryDataSpy).not.toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey, exact: true });
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('opens the Deny dialog with defaults, dispatches deny with cluster override, and re-enables buttons on cancelCallback', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');

    renderDetails(pendingCSR, 'cluster-override');

    fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));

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

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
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

  it('closes an open confirmation dialog when switching CSR, recreating with a new UID, or when no longer Pending', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    const queryClient = makeQueryClient();
    currentCSR = pendingCSR;

    const { rerender } = render(
      <TestContext routerMap={{ name: pendingCSR.getName() }}>
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails name={pendingCSR.getName()} cluster="cluster-1" />
        </QueryClientProvider>
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    rerender(
      <TestContext routerMap={{ name: 'other-csr' }}>
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails name="other-csr" cluster="cluster-1" />
        </QueryClientProvider>
      </TestContext>
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Re-open and simulate a live resource update moving the CSR to Approved.
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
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

    // Re-open and simulate the CSR being recreated under the same name with a new UID.
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    const recreatedSameNameCSR = makeCSRInstance(
      {
        ...CSR_DUMMY_DATA[0],
        metadata: {
          ...CSR_DUMMY_DATA[0].metadata,
          uid: 'csr-recreated-uid',
          resourceVersion: '200',
        },
      },
      'cluster-1'
    );
    act(() => {
      latestDetailsProps.onResourceUpdate?.(recreatedSameNameCSR);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Re-open and simulate the CSR being deleted / returning null.
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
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

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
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
    const queryClient = makeQueryClient();
    currentCSR = csrA;

    const { rerender } = render(
      <TestContext routerMap={{ name: csrA.getName() }}>
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails name={csrA.getName()} cluster="cluster-1" />
        </QueryClientProvider>
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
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
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails name={csrB.getName()} cluster="cluster-1" />
        </QueryClientProvider>
      </TestContext>
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );

    // Switching back to CSR A still shows it disabled until its callback completes.
    currentCSR = csrA;
    rerender(
      <TestContext routerMap={{ name: csrA.getName() }}>
        <QueryClientProvider client={queryClient}>
          <CertificateSigningRequestDetails name={csrA.getName()} cluster="cluster-1" />
        </QueryClientProvider>
      </TestContext>
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toHaveAttribute(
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

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));

    for (const [authProps] of mockAuthVisible.mock.calls) {
      expect(authProps.cluster).toBeUndefined();
    }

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

  it('closes the dialog without dispatching when Cancel is clicked', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0]);

    renderDetails(pendingCSR);

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockClusterAction).not.toHaveBeenCalled();
  });

  it('aborts without calling approve or deny if the cluster identity changes during the grace period', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');

    renderDetails(pendingCSR);

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(mockClusterAction).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    // Simulate a user/identity change while waiting out the 5-second grace period.
    act(() => {
      resetAccessibleNamespaces('cluster-1');
    });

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
    expect((caughtError as Error).message).toMatch(/cluster identity changed/i);
    expect(pendingCSR.approve).not.toHaveBeenCalled();
    expect(pendingCSR.deny).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('skips query invalidation if the cluster identity changes while approval is in flight', async () => {
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], 'cluster-1');
    pendingCSR.approve = vi.fn().mockImplementation(async () => {
      resetAccessibleNamespaces('cluster-1');
      return pendingCSR.jsonData;
    });

    const { queryClient } = renderDetails(pendingCSR);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    const [callback] = mockClusterAction.mock.calls[0];
    await act(async () => {
      await callback();
    });

    expect(pendingCSR.approve).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('pins AuthVisible and approval options to the initial active cluster when csr.cluster is empty', async () => {
    const mockedGetCluster = vi.mocked(getCluster);
    mockedGetCluster.mockReturnValue(null);
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], '');
    mockedGetCluster.mockReturnValue('cluster-a');

    try {
      renderDetails(pendingCSR);

      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));

      for (const [authProps] of mockAuthVisible.mock.calls) {
        expect(authProps.cluster).toBe('cluster-a');
      }

      const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);

      // Switch active cluster during the grace period.
      mockedGetCluster.mockReturnValue('cluster-b');

      const [callback] = mockClusterAction.mock.calls[0];
      await act(async () => {
        await callback();
      });

      expect(pendingCSR.approve).toHaveBeenCalledWith({
        reason: DEFAULT_APPROVE_REASON,
        message: DEFAULT_APPROVE_MESSAGE,
        cluster: 'cluster-a',
      });
    } finally {
      mockedGetCluster.mockReturnValue(null);
    }
  });

  it('aborts without calling approve if active cluster changes from empty to a cluster during the grace period', async () => {
    const mockedGetCluster = vi.mocked(getCluster);
    mockedGetCluster.mockReturnValue(null);
    const pendingCSR = makeCSRInstance(CSR_DUMMY_DATA[0], '');

    try {
      renderDetails(pendingCSR);

      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      const confirmButtons = screen.getAllByRole('button', { name: 'Approve' });
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);

      mockedGetCluster.mockReturnValue('cluster-b');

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
      expect((caughtError as Error).message).toMatch(/cluster identity changed/i);
      expect(pendingCSR.approve).not.toHaveBeenCalled();
      expect(pendingCSR.deny).not.toHaveBeenCalled();
      expect(await screen.findByRole('button', { name: 'Approve' })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      );
    } finally {
      mockedGetCluster.mockReturnValue(null);
    }
  });
});
