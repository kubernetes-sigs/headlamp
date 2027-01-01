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

import { composeStories, setProjectAnnotations } from '@storybook/react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { baseMocks } from '../../../.storybook/baseMocks';
import * as previewAnnotations from '../../../.storybook/preview';
import { CLUSTER_ACTION_GRACE_PERIOD } from '../../redux/clusterActionSlice';
import * as stories from './Details.stories';

vi.mock('@iconify/react', () => ({
  Icon: () => null,
  InlineIcon: () => null,
  addCollection: () => {},
}));

setProjectAnnotations([previewAnnotations]);

const { Pending } = composeStories(stories);
const server = setupServer(...baseMocks);

describe('CertificateSigningRequest/Details Pending story', () => {
  beforeAll(() => {
    server.listen({ onUnhandledRequest: 'bypass' });
  });

  afterEach(() => {
    vi.useRealTimers();
    server.resetHandlers();
    previewAnnotations.queryClient.clear();
  });

  afterAll(() => {
    server.close();
  });

  it('persists approval and emits a MODIFIED watch event that updates status and hides actions', async () => {
    const storyHandlers = Pending.parameters?.msw?.handlers?.story ?? [];
    server.use(...storyHandlers);

    render(<Pending />);

    const approveButton = await screen.findByRole('button', { name: 'Approve' });
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();

    fireEvent.click(approveButton);
    const confirmApprove = await screen.findByRole('button', { name: 'Approve' });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(confirmApprove);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLUSTER_ACTION_GRACE_PERIOD + 100);
    });
    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.queryByText('Pending')).not.toBeInTheDocument();
      expect(screen.getAllByText('Approved').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('HeadlampApprove')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    });

    // Verify GET handler persisted the updated CSR.
    const persisted = await fetch(
      'http://localhost:4466/apis/certificates.k8s.io/v1/certificatesigningrequests/csr-kubelet-serving-node-1'
    ).then(res => res.json());
    expect(persisted.status?.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'Approved',
          status: 'True',
        }),
      ])
    );
  });

  it('resets back to Pending on remount and updates to Denied after Deny', async () => {
    const storyHandlers = Pending.parameters?.msw?.handlers?.story ?? [];
    server.use(...storyHandlers);

    render(<Pending />);

    const denyButton = await screen.findByRole('button', { name: 'Deny' });
    expect(screen.getByText('Pending')).toBeInTheDocument();

    fireEvent.click(denyButton);
    const confirmDeny = await screen.findByRole('button', { name: 'Deny' });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(confirmDeny);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLUSTER_ACTION_GRACE_PERIOD + 100);
    });
    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.queryByText('Pending')).not.toBeInTheDocument();
      expect(screen.getAllByText('Denied').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('HeadlampDeny')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    });
  });
});
