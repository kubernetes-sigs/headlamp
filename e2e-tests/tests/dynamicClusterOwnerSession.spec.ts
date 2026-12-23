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

import { APIRequestContext, expect, request as playwrightRequest, test } from '@playwright/test';
import { encodeDynamicKubeconfig, serverForCluster } from './dynamicClusterSecurityHelpers';

const ownerSessionHeader = 'x-headlamp-dynamic-owner';
const ownerSessionCookie = 'headlamp-dynamic-owner';
// The trusted, server-configured cluster whose login creates owner sessions.
const trustedCluster = 'test';

async function establishOwnerSession(context: APIRequestContext) {
  const endpoint = `/clusters/${trustedCluster}/dynamic-owner-session`;
  let response = await context.post(endpoint);
  if (
    response.status() === 409 &&
    response.headers()['x-headlamp-dynamic-owner-retry'] === 'required'
  ) {
    response = await context.post(endpoint);
  }

  return response;
}

test.describe('shared stateless owner sessions', () => {
  const token = process.env.HEADLAMP_TEST_TOKEN ?? '';
  test.skip(!token, 'HEADLAMP_TEST_TOKEN is required');

  test('stateless requests require a validated Headlamp login', async ({ request }) => {
    const server = await serverForCluster(request, trustedCluster);
    const kubeconfig = encodeDynamicKubeconfig({
      name: 'login-required',
      server,
      token,
    });

    const anonymous = await request.get('/clusters/login-required/version', {
      headers: { KUBECONFIG: kubeconfig },
    });
    expect(anonymous.status()).toBe(401);
    expect(anonymous.headers()[ownerSessionHeader]).toBe('required');

    const invalid = await request.get('/clusters/login-required/version', {
      headers: {
        Authorization: 'Bearer not-a-valid-token',
        KUBECONFIG: kubeconfig,
      },
    });
    expect(invalid.status()).toBe(401);
    expect(invalid.headers()[ownerSessionHeader]).toBeUndefined();
  });

  test('a browser login session owns stateless clusters until logout', async ({ baseURL }) => {
    const browser = await playwrightRequest.newContext({ baseURL });

    try {
      const server = await serverForCluster(browser, trustedCluster);
      const clusterName = `owner-session-${Date.now()}`;
      const headers = {
        KUBECONFIG: encodeDynamicKubeconfig({
          name: clusterName,
          server,
          token,
        }),
      };

      const login = await browser.post(`/clusters/${trustedCluster}/set-token`, {
        data: { token },
      });
      expect(login.status()).toBe(200);

      // The login cookie is scoped to the trusted cluster path, so it never
      // reaches stateless cluster routes on its own.
      const beforeSession = await browser.get(`/clusters/${clusterName}/version`, { headers });
      expect(beforeSession.status()).toBe(401);

      const session = await establishOwnerSession(browser);
      expect(session.status()).toBe(204);

      const cookie = (await browser.storageState()).cookies.find(
        candidate => candidate.name === ownerSessionCookie
      );
      expect(cookie?.httpOnly).toBe(true);
      expect(cookie?.sameSite).toBe('Strict');
      expect(cookie?.value).not.toContain(token);

      const owned = await browser.get(`/clusters/${clusterName}/version`, {
        headers,
      });
      expect(owned.status()).toBe(200);

      const config = await (await browser.get('/config')).json();
      expect(config.clusters.map((cluster: { name: string }) => cluster.name)).toContain(
        clusterName
      );

      // An owner session alone is not a login and cannot renew itself.
      const sessionOnly = await playwrightRequest.newContext({
        baseURL,
        storageState: { cookies: [cookie!], origins: [] },
      });
      try {
        const renewal = await sessionOnly.post(`/clusters/${trustedCluster}/dynamic-owner-session`);
        expect(renewal.status()).toBe(401);
      } finally {
        await sessionOnly.dispose();
      }

      const encodedCluster = Buffer.from(trustedCluster).toString('base64url');
      const logout = await browser.post(`/encoded-clusters/${encodedCluster}/clear-token`, {
        data: {},
      });
      expect(logout.status()).toBe(200);

      const afterLogout = await browser.get(`/clusters/${clusterName}/version`, { headers });
      expect(afterLogout.status()).toBe(401);
    } finally {
      await browser.dispose();
    }
  });

  test('Alice switching to Bob fences her HTTP and idle WebSocket state only', async ({
    browser,
    baseURL,
  }) => {
    const aliceToken = process.env.HEADLAMP_TEST_TOKEN ?? '';
    const bobToken = process.env.HEADLAMP_TEST_ALT_TOKEN ?? '';
    test.skip(!aliceToken || !bobToken, 'Two valid Headlamp tokens are required');

    const alice = await browser.newContext({ baseURL });
    const bob = await browser.newContext({ baseURL });

    try {
      const server = await serverForCluster(alice.request, trustedCluster);
      const clusterName = `account-switch-${Date.now()}`;
      const kubeconfig = encodeDynamicKubeconfig({
        name: clusterName,
        server,
        token: aliceToken,
      });

      expect(
        (
          await alice.request.post(`/clusters/${trustedCluster}/set-token`, {
            data: { token: aliceToken },
          })
        ).status()
      ).toBe(200);
      expect((await establishOwnerSession(alice.request)).status()).toBe(204);
      expect(
        (
          await alice.request.get(`/clusters/${clusterName}/version`, {
            headers: { KUBECONFIG: kubeconfig },
          })
        ).status()
      ).toBe(200);

      expect(
        (
          await bob.request.post(`/clusters/${trustedCluster}/set-token`, {
            data: { token: bobToken },
          })
        ).status()
      ).toBe(200);
      expect((await establishOwnerSession(bob.request)).status()).toBe(204);

      const alicePage = await alice.newPage();
      const bobPage = await bob.newPage();
      await alicePage.goto(baseURL!);
      await bobPage.goto(baseURL!);

      const openSocket = async (page: typeof alicePage) => {
        await page.evaluate(url => {
          const socket = new WebSocket(url.replace(/^http/, 'ws') + '/wsMultiplexer', [
            'headlamp.multiplexer.v2.k8s.io',
            'headlamp.multiplexer.k8s.io',
          ]);
          Object.assign(window, { accountSwitchSocket: socket });
        }, baseURL!);
        await page.waitForFunction(
          () =>
            (window as typeof window & { accountSwitchSocket?: WebSocket }).accountSwitchSocket
              ?.readyState === WebSocket.OPEN
        );
      };

      // No subscriptions have been submitted yet. The owner is bound at the
      // handshake and must still be fenced by Alice's account transition.
      await openSocket(alicePage);
      await openSocket(bobPage);

      const aliceSwitch = await alice.request.post(`/clusters/${trustedCluster}/set-token`, {
        data: { token: bobToken },
      });
      expect(aliceSwitch.status()).toBe(200);
      await alicePage.waitForFunction(
        () =>
          (window as typeof window & { accountSwitchSocket?: WebSocket }).accountSwitchSocket
            ?.readyState === WebSocket.CLOSED
      );
      expect(
        await bobPage.evaluate(
          () =>
            (window as typeof window & { accountSwitchSocket: WebSocket }).accountSwitchSocket
              .readyState
        )
      ).toBe(1);

      const bobConfig = await bob.request.get('/config');
      expect(
        (await bobConfig.json()).clusters.map((cluster: { name: string }) => cluster.name)
      ).not.toContain(clusterName);

      const staleAliceCapability = await alice.request.get(`/clusters/${clusterName}/version`);
      expect(staleAliceCapability.status()).toBe(404);

      expect((await establishOwnerSession(alice.request)).status()).toBe(204);
      expect(
        (
          await alice.request.get(`/clusters/${clusterName}/version`, {
            headers: { KUBECONFIG: kubeconfig },
          })
        ).status()
      ).toBe(200);
    } finally {
      await alice.close();
      await bob.close();
    }
  });
});
