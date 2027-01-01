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

import '../../../i18n/config';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../../../lib/k8s/api/v2/fetch';
import KubeconfigDownloadDialog, { KUBELOGIN_URL } from './KubeconfigDownloadDialog';

vi.mock('../../../lib/k8s/api/v2/fetch', () => ({
  clusterFetch: vi.fn(),
}));

describe('KubeconfigDownloadDialog', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:kubeconfig');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(clusterFetch).mockReset();
  });

  it('says that kubelogin is required without fetching anything', () => {
    render(<KubeconfigDownloadDialog open cluster="prod" onClose={vi.fn()} />);

    expect(screen.getByText(/needs the kubelogin kubectl plugin/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Install kubelogin' })).toHaveAttribute(
      'href',
      KUBELOGIN_URL
    );
    expect(clusterFetch).not.toHaveBeenCalled();
  });

  it('saves the kubeconfig and closes', async () => {
    vi.mocked(clusterFetch).mockResolvedValue(new Response('apiVersion: v1\n'));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const onClose = vi.fn();

    render(<KubeconfigDownloadDialog open cluster="prod" onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(clusterFetch).toHaveBeenCalledWith('kubeconfig', { cluster: 'prod' });
    expect(click).toHaveBeenCalledTimes(1);
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('prod-kubeconfig.yaml');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:kubeconfig');
  });

  it('asks the user to sign in when the cluster has no session', async () => {
    vi.mocked(clusterFetch).mockRejectedValue(
      new ApiError('user authentication is required', { status: 401 })
    );
    const onClose = vi.fn();

    render(<KubeconfigDownloadDialog open cluster="prod" onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(
      await screen.findByText(
        'Sign in to this cluster in Headlamp first, then download the kubeconfig.'
      )
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('explains that Headlamp must be served over HTTPS', async () => {
    vi.mocked(clusterFetch).mockRejectedValue(
      new ApiError('kubeconfig download requires Headlamp to be served over HTTPS', {
        status: 409,
      })
    );

    render(<KubeconfigDownloadDialog open cluster="prod" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(
      await screen.findByText(
        'Headlamp must be served over HTTPS to download a kubeconfig, because kubectl sends credentials only over HTTPS.'
      )
    ).toBeInTheDocument();
  });

  it('shows other errors', async () => {
    vi.mocked(clusterFetch).mockRejectedValue(new ApiError('404 page not found', { status: 404 }));

    render(<KubeconfigDownloadDialog open cluster="prod" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    expect(
      await screen.findByText('Failed to download the kubeconfig: 404 page not found')
    ).toBeInTheDocument();
  });

  it('does not show an old error when it is opened again', async () => {
    vi.mocked(clusterFetch).mockRejectedValue(new ApiError('404 page not found', { status: 404 }));
    const onClose = vi.fn();

    const { rerender } = render(<KubeconfigDownloadDialog open cluster="prod" onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await screen.findByText(/Failed to download the kubeconfig/);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<KubeconfigDownloadDialog open={false} cluster="prod" onClose={onClose} />);
    rerender(<KubeconfigDownloadDialog open cluster="prod" onClose={onClose} />);

    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(screen.queryByText(/Failed to download the kubeconfig/)).not.toBeInTheDocument();
  });
});
