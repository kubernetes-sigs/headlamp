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
import { expect, Page } from '@playwright/test';

export class ServicesPage {
  constructor(private page: Page) {}

  async a11y() {
    const axeBuilder = new AxeBuilder({ page: this.page });
    const accessibilityResults = await axeBuilder.analyze();
    expect(accessibilityResults.violations).toStrictEqual([]);
  }

  async navigateToServices() {
    // Click on the "Network" button
    await this.page.click('span:has-text("Network")');
    // Wait for the page to load
    await this.page.waitForLoadState('load');
  }

  async clickOnServicesSection() {
    // Wait for the Services tab to load
    await this.page.waitForSelector('span:has-text("Services")');
    // Click on the "Services" section
    await this.page.click('span:has-text("Services")');
    // Wait for the page to load
    await this.page.waitForLoadState('load');
  }

  /**
   * Opens a service's details page from the services table.
   *
   * @param serviceName - The exact name of the service to open.
   */
  async goToParticularService(serviceName: string) {
    // Scope the match to the resource table; the Headlamp sidebar also
    // contains a link with the app name.
    await this.page
      .getByRole('table')
      .getByRole('link', { name: serviceName, exact: true })
      .click();
    // Wait for the page to load
    await this.page.waitForLoadState('load');
    // Wait for section to load
    await this.page.waitForSelector('h1:has-text("Service")');
  }
}
