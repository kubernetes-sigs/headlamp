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

import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { HeadlampPage } from './headlampPage';

// The shared config dismisses the Welcome dialog; start from a fresh profile instead.
test.use({ storageState: { cookies: [], origins: [] } });

test('shows the Welcome dialog on first use and remembers "Don\'t show again"', async ({
  page,
}) => {
  await page.goto('/');

  const welcome = page.getByRole('dialog', { name: 'Welcome to Headlamp' });
  await expect(welcome).toBeVisible();
  await expect(welcome.getByRole('heading', { name: 'Quick start' })).toBeVisible();

  await welcome.getByRole('checkbox', { name: "Don't show again" }).check();
  await welcome.getByRole('button', { name: 'Close' }).click();

  await expect(welcome).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('headlamp.welcome.dismissed'))).toBe(
    'true'
  );
});

test('does not show the Welcome dialog again once it is closed on a signed-in cluster', async ({
  page,
}) => {
  // Opening the cluster directly, like a bookmark or the single-cluster redirect, doesn't
  // record a recent cluster.
  const token = process.env.HEADLAMP_TEST_TOKEN;
  if (token) {
    await new HeadlampPage(page).setAuthCookie('test', token);
  }
  await page.goto('/c/test');

  const welcome = page.getByRole('dialog', { name: 'Welcome to Headlamp' });
  // The page only renders once plugins have loaded, which is also when the dialog mounts.
  const overview = page.getByRole('heading', { name: 'Overview' });
  await expect(welcome).toBeVisible();
  // Escape rather than the close button, which a plugin's popover can cover.
  await page.keyboard.press('Escape');
  await expect(welcome).toBeHidden();
  await expect(overview).toBeVisible();

  await page.reload();

  await expect(overview).toBeVisible();
  await expect(welcome).toBeHidden();
  expect(
    await page.evaluate(() => ({
      dismissed: localStorage.getItem('headlamp.welcome.dismissed'),
      recentClusters: localStorage.getItem('recent_clusters'),
    }))
  ).toEqual({ dismissed: null, recentClusters: null });
});

for (const { viewport, colorScheme } of [
  { viewport: { width: 1280, height: 800 }, colorScheme: 'light' },
  { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' },
  { viewport: { width: 320, height: 640 }, colorScheme: 'light' },
  { viewport: { width: 320, height: 640 }, colorScheme: 'dark' },
] as const) {
  test.describe(`welcome accessibility at ${viewport.width}px in ${colorScheme} mode`, () => {
    test.use({ viewport, colorScheme });

    test('supports keyboard navigation, descriptions, reflow, and Escape', async ({ page }) => {
      await page.goto('/');

      const welcome = page.getByRole('dialog', { name: 'Welcome to Headlamp', exact: true });
      await expect(welcome).toBeVisible();
      await expect(
        welcome.getByRole('heading', { level: 1, name: 'Welcome to Headlamp' })
      ).toBeFocused();

      await page.keyboard.press('Tab');
      await expect(welcome.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      const dontShowAgain = welcome.getByRole('checkbox', { name: "Don't show again" });
      await expect(dontShowAgain).toBeFocused();
      await page.keyboard.press('Shift+Tab');

      const tooltips = welcome.getByRole('checkbox', { name: 'Disable guided tooltips' });
      await expect(tooltips).toBeFocused();
      await expect(tooltips).toHaveAccessibleDescription(
        'Disable helpful tooltips for navigating Headlamp'
      );
      await page.keyboard.press('Space');
      await expect(tooltips).toBeChecked();
      await expect
        .poll(() =>
          page.evaluate(() => JSON.parse(localStorage.getItem('settings') ?? '{}').tutorialTooltips)
        )
        .toBe(false);

      expect(await welcome.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
      expect(
        (
          await new AxeBuilder({ page })
            .include('[role="dialog"]')
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
            .analyze()
        ).violations
      ).toEqual([]);

      await page.keyboard.press('Escape');
      await expect(welcome).toBeHidden();
      expect(
        await page.evaluate(() => localStorage.getItem('headlamp.welcome.dismissed'))
      ).toBeNull();
    });
  });
}
