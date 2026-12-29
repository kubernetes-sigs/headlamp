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

import { getAppUrl } from '../helpers/getAppUrl';
import { backendFetch } from './k8s/api/v2/fetch';
import { redirectToOIDCLogout } from './oidcLogout';

rstest.mock('../helpers/getAppUrl', () => ({ getAppUrl: testRunner.fn() }));
rstest.mock('./k8s/api/v2/fetch', () => ({ backendFetch: testRunner.fn() }));
afterEach(() => {
  testRunner.unstubAllGlobals();
});

it('uses trusted desktop IPC rather than navigating the file renderer', async () => {
  const oidcLogout = testRunner.fn().mockResolvedValue(undefined);
  testRunner.stubGlobal('desktopApi', { oidcLogout });
  await redirectToOIDCLogout('team/cluster');
  expect(oidcLogout).toHaveBeenCalledWith('team/cluster');
  expect(backendFetch).not.toHaveBeenCalled();
});

it('resolves a backend-relative transition against the application backend origin', async () => {
  testRunner.stubGlobal('desktopApi', undefined);
  testRunner.stubGlobal('location', { href: '' });
  testRunner.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  testRunner.mocked(backendFetch).mockResolvedValue({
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
  testRunner.stubGlobal('desktopApi', undefined);
  testRunner.stubGlobal('location', { href: '' });
  testRunner.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  testRunner.mocked(backendFetch).mockResolvedValue({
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
  testRunner.stubGlobal('desktopApi', undefined);
  testRunner.stubGlobal('location', { href: '' });
  testRunner.mocked(getAppUrl).mockReturnValue('https://headlamp.example/base/');
  testRunner.mocked(backendFetch).mockResolvedValue({
    json: async () => ({
      redirectURL: 'https://idp.example.com/logout',
    }),
  } as Response);

  await redirectToOIDCLogout('main');
  expect(window.location.href).toBe('https://idp.example.com/logout');
});
