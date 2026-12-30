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

/// <reference types="node" />
import { expect, Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { runA11yScan } from './a11yHelper';

export class HeadlampPage {
  private testURL: string;

  constructor(private page: Page) {
    this.testURL = process.env.HEADLAMP_TEST_URL || '/';
  }

  async a11y() {
    await runA11yScan(this.page, expect);
  }

  async authenticate(token?: string) {
    await this.page.waitForSelector('h1:has-text("Authentication")');

    // Check to see if already authenticated
    if (await this.page.isVisible('button:has-text("Authenticate")')) {
      this.hasToken(token || '');

      // Fill in the token
      await this.page.locator('#token').fill(token || '');

      // Click on the "Authenticate" button and wait for navigation
      await Promise.all([
        this.page.waitForNavigation(),
        this.page.click('button:has-text("Authenticate")'),
      ]);
    }
  }

  /**
   * Opens a cluster, authenticating with the token when one is given.
   *
   * The token is stored as the backend's per-cluster auth cookie instead of being submitted
   * through the login form, which keeps tests fast. The login form itself is covered by the
   * multi-cluster login/logout tests and the Helm test, which call authenticate() directly.
   */
  async navigateToCluster(name: string, token?: string) {
    const authHeading = this.page.getByRole('heading', {
      level: 1,
      name: 'Authentication',
    });
    const overviewHeading = this.page.getByRole('heading', {
      name: 'Overview',
    });

    if (!token) {
      await this.navigateTopage(`/c/${name}`);
      // Clusters that authenticate with a client certificate open straight to the Overview.
      await expect(authHeading.or(overviewHeading).first()).toBeVisible();
      if (await authHeading.isVisible()) {
        await this.authenticate(token);
      }
      return;
    }

    await this.setAuthCookie(name, token);
    // Authenticated cluster pages keep polling, so wait for the page itself instead of
    // network idle.
    await this.page.goto(`${this.testURL}/c/${name}`);

    await expect(authHeading.or(overviewHeading).first()).toBeVisible();
    await expect(authHeading, `the auth cookie for cluster "${name}" was rejected`).toBeHidden();
  }

  /**
   * Stores a token the same way the backend does after a successful login (see
   * backend/pkg/auth/cookies.go): the cookie name uses the sanitized cluster name, the path uses
   * the raw one, and long tokens are split across numbered cookies.
   */
  async setAuthCookie(cluster: string, token: string) {
    const testURL = new URL(process.env.HEADLAMP_TEST_URL || 'http://localhost:3000');
    const basePath = testURL.pathname.replace(/\/+$/, '');
    const cookieCluster = cluster.replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 50);
    const multiplexerCluster = createHash('sha256').update(cluster).digest('base64url');
    const chunks = token.match(/[\s\S]{1,3800}/g) ?? [];
    let expires: number | undefined;
    try {
      const payload = token.split('.')[1];
      const parsed = payload
        ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
        : undefined;
      if (typeof parsed?.exp === 'number') expires = parsed.exp;
    } catch {
      // Opaque fixture tokens have no JWT expiry; the route will require reauthentication.
    }
    const oldCookies = await this.page.context().cookies();
    const clusterCookiePath = `${basePath}/clusters/${cluster}`;
    const multiplexerCookiePath = `${basePath}/wsMultiplexer`;

    for (const cookie of oldCookies) {
      if (
        cookie.domain === testURL.hostname &&
        cookie.path === clusterCookiePath &&
        (cookie.name.startsWith(`headlamp-auth-${cookieCluster}.`) ||
          cookie.name === `headlamp-auth-expiry-${cookieCluster}`)
      ) {
        await this.page.context().clearCookies({
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
        });
      } else if (
        cookie.domain === testURL.hostname &&
        cookie.path === multiplexerCookiePath &&
        cookie.name.startsWith(`headlamp-multiplexer-auth-${multiplexerCluster}.`)
      ) {
        await this.page.context().clearCookies({
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
        });
      }
    }

    await this.page.context().addCookies([
      ...chunks.map((value, index) => ({
        name: `headlamp-auth-${cookieCluster}.${index}`,
        value,
        domain: testURL.hostname,
        path: `${basePath}/clusters/${cluster}`,
        httpOnly: true,
        secure: testURL.protocol === 'https:',
        sameSite: 'Strict' as const,
      })),
      ...(expires
        ? [
            {
              name: `headlamp-auth-expiry-${cookieCluster}`,
              value: String(expires),
              domain: testURL.hostname,
              path: `${basePath}/clusters/${cluster}`,
              expires,
              httpOnly: true,
              secure: testURL.protocol === 'https:',
              sameSite: 'Strict' as const,
            },
          ]
        : []),
      ...chunks.map((value, index) => ({
        name: `headlamp-multiplexer-auth-${multiplexerCluster}.${index}`,
        value,
        domain: testURL.hostname,
        path: `${basePath}/wsMultiplexer`,
        httpOnly: true,
        secure: testURL.protocol === 'https:',
        sameSite: 'Strict' as const,
      })),
    ]);
  }

  async hasURLContaining(pattern: RegExp) {
    await expect(this.page).toHaveURL(pattern);
  }

  async hasTitleContaining(pattern: RegExp) {
    await expect(this.page).toHaveTitle(pattern);
  }

  async hasToken(token: string) {
    expect(token).not.toBe('');
  }

  async hasNetworkTab() {
    const networkTab = this.page.locator('span:has-text("Network")').first();
    expect(await networkTab.textContent()).toBe('Network');
  }

  async hasSecurityTab() {
    const securityTab = this.page.locator('span:has-text("Security")').first();
    expect(await securityTab.textContent()).toBe('Security');
  }

  async hasGlobalSearch() {
    const globalSearch = this.page.getByPlaceholder(/^Search$/);

    await expect(globalSearch).toBeVisible();
    await expect(globalSearch).toHaveValue(/^$/);
    await expect(globalSearch).not.toBeFocused();

    return globalSearch;
  }

  async checkPageContent(text: string) {
    await this.page.waitForSelector(`:has-text("${text}")`);
    const pageContent = await this.page.content();
    expect(pageContent).toContain(text);
  }

  async pageLocatorContent(locator: string, text: string) {
    const pageContent = this.page.locator(locator).textContent();
    expect(await pageContent).toContain(text);
  }

  async navigateTopage(path: string, title?: RegExp) {
    await this.page.goto(`${this.testURL}${path}`, {
      waitUntil: 'networkidle',
    });
    await this.page.waitForLoadState('load');
    if (title) {
      await this.hasTitleContaining(title);
    }
  }

  async logout() {
    // Click on the account button to open the user menu
    await this.page.click('button[aria-controls="primary-user-menu"]');

    // Wait for the logout option to be visible and click on it
    // Use .first() instead of a text match to avoid locale-dependent failures on non-English runs
    const logoutMenuItem = this.page.locator('#primary-user-menu').getByRole('menuitem').first();
    await logoutMenuItem.waitFor({ state: 'visible' });
    await logoutMenuItem.click();
    await this.page.waitForLoadState('load');

    // Expects the URL to contain c/test/token
    // await this.hasURLContaining(/.*token/);
  }

  async tableHasHeaders(tableSelector: string, expectedHeaders: string[]) {
    // Get all table headers
    const headers = await this.page.$$eval(`${tableSelector} th`, ths =>
      ths.map(th => {
        if (th && th.textContent) {
          // Table header also contains a number, displayed during multi-sorting, so we remove it
          return th.textContent.trim().replace('0', '');
        }
      }),
    );

    // Check if all expected headers are present in the table
    for (const header of expectedHeaders) {
      if (!headers.includes(header)) {
        throw new Error(`Table does not contain header: ${header}`);
      }
    }
  }

  async tableContains(text: string | RegExp, options?: { timeout?: number }) {
    await expect(this.page.locator('table')).toContainText(text, options);
  }

  async clickOnPlugin(pluginName: string) {
    await this.page.click(`a:has-text("${pluginName}")`);
    await this.page.waitForLoadState('load');
  }

  async checkRows() {
    // Get value of rows per page
    const rowsDisplayed1 = await this.getRowsDisplayed();
    const firstRowLink = this.page.locator('tbody tr').first().getByRole('link').first();
    const firstRowHref = await firstRowLink.getAttribute('href');
    expect(firstRowHref).toBeTruthy();

    // Click on the next page button
    const nextPageButton = this.page.getByRole('button', {
      name: 'Go to next page',
    });
    await nextPageButton.click();

    // Get value of rows per page after clicking next page button
    const rowsDisplayed2 = await this.getRowsDisplayed();

    // Check if the rows displayed are different
    expect(rowsDisplayed1).not.toBe(rowsDisplayed2);

    // The caption alone can advance while the table keeps showing the previous page
    await expect(firstRowLink).not.toHaveAttribute('href', firstRowHref!);
  }

  async getRowsDisplayed() {
    const paginationCaption = this.page.locator("span:has-text(' of ')");
    const captionText = await paginationCaption.textContent();
    return captionText;
  }
}
