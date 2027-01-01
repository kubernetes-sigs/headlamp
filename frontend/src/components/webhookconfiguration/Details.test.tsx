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

import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ValidatingWebhookConfiguration from '../../lib/k8s/validatingWebhookConfiguration';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { lightTheme } from '../App/defaultAppThemes';
import WebhookConfigurationDetails from './Details';
import { createVWC } from './storyHelper';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Resource')>()),
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

/** Renders the Webhooks section of a configuration whose webhook has the given clientConfig. */
function renderWebhooks(clientConfig: Record<string, unknown>) {
  const json = createVWC(false);
  json.webhooks[0].clientConfig = clientConfig as any;
  const item = new ValidatingWebhookConfiguration(json as any);

  render(
    <TestContext>
      <WebhookConfigurationDetails resourceClass={ValidatingWebhookConfiguration} name="vwc" />
    </TestContext>
  );
  const Section = mockDetailsGrid.mock.calls[0][0].extraSections(item)[0].section;
  render(
    <ThemeProvider theme={createMuiTheme(lightTheme)}>
      <TestContext>
        <Section />
      </TestContext>
    </ThemeProvider>
  );
}

describe('WebhookConfigurationDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('says the CA bundle is not specified when the webhook has none', () => {
    renderWebhooks({ url: 'https://webhook.example.com/validate' });

    expect(screen.getByText('Not specified')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('••••••••')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'toggle field visibility' })
    ).not.toBeInTheDocument();
  });

  it('keeps the CA bundle hidden until it is revealed', () => {
    renderWebhooks({
      url: 'https://webhook.example.com/validate',
      caBundle: 'dGhpcy1pcy1hLXRlc3QK',
    });

    expect(screen.getByDisplayValue('••••••••')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'toggle field visibility' }));
    expect(screen.getByDisplayValue('this-is-a-test')).toBeInTheDocument();
  });
});
