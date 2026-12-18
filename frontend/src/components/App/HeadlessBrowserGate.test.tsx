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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getHeadlampAPIHeaders, setBackendToken } from '../../helpers/getHeadlampAPIHeaders';
import HeadlessBrowserGate from './HeadlessBrowserGate';

const proofKey = 'headlamp-headless-browser-proof';
const pairingHeaders = { 'X-Headlamp-Headless-Pairing': '1' };

function renderGate() {
  render(
    <HeadlessBrowserGate>
      <div>Cluster view</div>
    </HeadlessBrowserGate>
  );
}

describe('HeadlessBrowserGate', () => {
  afterEach(() => {
    window.localStorage.removeItem(proofKey);
    setBackendToken(null);
    vi.unstubAllGlobals();
  });

  it('renders ordinary browser deployments without a pairing endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>')));
    renderGate();
    expect(await screen.findByText('Cluster view')).toBeInTheDocument();
  });

  it('pairs the browser before rendering the cluster view', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401, headers: pairingHeaders }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify('browser-proof'), { headers: pairingHeaders })
      );
    vi.stubGlobal('fetch', fetchMock);
    renderGate();

    const field = await screen.findByLabelText('Pairing code');
    expect(screen.queryByText('Cluster view')).not.toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'one-time-code' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair browser' }));

    expect(await screen.findByText('Cluster view')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/auth/headless-pairing',
      expect.objectContaining({
        method: 'POST',
        body: 'one-time-code',
        credentials: 'same-origin',
        redirect: 'error',
      })
    );
    expect(getHeadlampAPIHeaders()).toEqual({ 'X-HEADLAMP_BACKEND-TOKEN': 'browser-proof' });
    expect(window.localStorage.getItem(proofKey)).toBe('browser-proof');
  });

  it('reuses the existing session when reopening the app in the same browser', async () => {
    window.localStorage.setItem(proofKey, 'saved-proof');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204, headers: pairingHeaders }));
    vi.stubGlobal('fetch', fetchMock);
    renderGate();

    expect(await screen.findByText('Cluster view')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/auth/headless-pairing',
      expect.objectContaining({
        headers: { 'X-HEADLAMP_BACKEND-TOKEN': 'saved-proof' },
      })
    );
    expect(getHeadlampAPIHeaders()).toEqual({ 'X-HEADLAMP_BACKEND-TOKEN': 'saved-proof' });
  });

  it('discards an expired proof before prompting for a new pairing code', async () => {
    window.localStorage.setItem(proofKey, 'expired-proof');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 401, headers: pairingHeaders }))
    );
    renderGate();

    expect(await screen.findByLabelText('Pairing code')).toBeInTheDocument();
    expect(window.localStorage.getItem(proofKey)).toBeNull();
    expect(screen.queryByText('Cluster view')).not.toBeInTheDocument();
  });
});
