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

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAppUrl } from '../helpers/getAppUrl';
import { migrateClusterAuthCookie } from './authMigration';
import { backendFetch } from './k8s/api/v2/fetch';
import { redirectToOIDCLogout } from './oidcLogout';

vi.mock('../helpers/getAppUrl', () => ({ getAppUrl: vi.fn() }));
vi.mock('./authMigration', () => ({ migrateClusterAuthCookie: vi.fn() }));
vi.mock('./k8s/api/v2/fetch', () => ({ backendFetch: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

it('uses trusted desktop IPC rather than navigating the file renderer', async () => {
  const oidcLogout = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('desktopApi', { oidcLogout });
  await redirectToOIDCLogout('team/cluster');
  expect(oidcLogout).toHaveBeenCalledWith('team/cluster');
  expect(backendFetch).toHaveBeenCalledWith(
    '/clusters/team%2Fcluster/set-token',
    expect.objectContaining({ body: JSON.stringify({ token: null }) })
  );
  expect(migrateClusterAuthCookie).toHaveBeenCalledWith('team/cluster');
});

it('does not invoke desktop IPC when session revocation fails', async () => {
  const oidcLogout = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('desktopApi', { oidcLogout });
  vi.mocked(backendFetch).mockResolvedValueOnce({ ok: false } as Response);

  await expect(redirectToOIDCLogout('main')).rejects.toThrow('Failed to revoke cluster session');
  expect(oidcLogout).not.toHaveBeenCalled();
});

it('does not navigate when session revocation fails in the browser', async () => {
  vi.stubGlobal('desktopApi', undefined);
  vi.stubGlobal('location', { href: '' });
  vi.mocked(backendFetch).mockResolvedValueOnce({ ok: false } as Response);

  await expect(redirectToOIDCLogout('main')).rejects.toThrow('Failed to revoke cluster session');
  expect(backendFetch).toHaveBeenCalledTimes(1);
  expect(window.location.href).toBe('');
});

it('skips migration and token revocation for an already-revoked session', async () => {
  const oidcLogout = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('desktopApi', { oidcLogout });

  await redirectToOIDCLogout('main', true);

  expect(migrateClusterAuthCookie).not.toHaveBeenCalled();
  expect(backendFetch).not.toHaveBeenCalled();
  expect(oidcLogout).toHaveBeenCalledWith('main');
});

it('resolves a backend-relative transition against the application backend origin', async () => {
  vi.stubGlobal('desktopApi', undefined);
  vi.stubGlobal('location', { href: '' });
  vi.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  vi.mocked(backendFetch).mockResolvedValue({
    json: async () => ({
      redirectURL: '/base/encoded-clusters/bWFpbg/oidc-logout/redirect?state=signed',
    }),
  } as Response);
  await redirectToOIDCLogout('main');
  expect(window.location.href).toBe(
    'https://headlamp.example/base/encoded-clusters/bWFpbg/oidc-logout/redirect?state=signed'
  );
});

it('rejects redirect URLs with unsupported protocols', async () => {
  vi.stubGlobal('desktopApi', undefined);
  vi.stubGlobal('location', { href: '' });
  vi.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  vi.mocked(backendFetch).mockResolvedValue({
    json: async () => ({
      redirectURL: 'javascript:alert(1)',
    }),
  } as Response);

  await expect(redirectToOIDCLogout('main')).rejects.toThrow(
    'Invalid redirect URL protocol: javascript:'
  );
  expect(window.location.href).toBe('');
});

it('accepts valid https redirect URLs', async () => {
  vi.stubGlobal('desktopApi', undefined);
  vi.stubGlobal('location', { href: '' });
  vi.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  vi.mocked(backendFetch).mockResolvedValue({
    json: async () => ({
      redirectURL: 'https://idp.example.com/logout',
    }),
  } as Response);

  await redirectToOIDCLogout('main');
  expect(window.location.href).toBe('https://idp.example.com/logout');
});
