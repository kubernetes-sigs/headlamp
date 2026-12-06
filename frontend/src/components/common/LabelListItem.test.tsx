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

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TestContext } from '../../test';
import LabelListItem, { LabelListItemProps } from './LabelListItem';

describe('LabelListItem', () => {
  it.each<[string, LabelListItemProps]>([
    ['omitted', {}],
    ['empty', { labels: [] }],
  ])('renders nothing when labels is %s', (_, props) => {
    const { container } = render(
      <TestContext>
        <LabelListItem {...props} />
      </TestContext>
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('renders a single label with matching tooltip text', () => {
    render(
      <TestContext>
        <LabelListItem labels={['ReadWriteOnce']} />
      </TestContext>
    );

    expect(screen.getByText('ReadWriteOnce')).toHaveAttribute('aria-label', 'ReadWriteOnce');
  });

  it('joins multiple labels with commas and separates tooltip lines with newlines', () => {
    render(
      <TestContext>
        <LabelListItem labels={['app=web', 'tier=frontend']} />
      </TestContext>
    );

    expect(screen.getByText('app=web, tier=frontend')).toHaveAttribute(
      'aria-label',
      'app=web\ntier=frontend'
    );
  });

  it('renders numeric labels', () => {
    render(
      <TestContext>
        <LabelListItem labels={[80, 443]} />
      </TestContext>
    );

    expect(screen.getByText('80, 443')).toHaveAttribute('aria-label', '80\n443');
  });

  it('displays all labels in the tooltip on hover', async () => {
    const user = userEvent.setup();

    render(
      <TestContext>
        <LabelListItem labels={['80/TCP', '443/TCP']} />
      </TestContext>
    );

    await user.hover(screen.getByText('80/TCP, 443/TCP'));

    const tooltip = await screen.findByRole('tooltip');
    // Disable jest-dom whitespace normalization so newline separation stays verified.
    expect(tooltip).toHaveTextContent('80/TCP\n443/TCP', { normalizeWhitespace: false });
  });

  it('updates rendered text and tooltip when labels change', () => {
    const { rerender } = render(
      <TestContext>
        <LabelListItem labels={['10.0.0.1:80', '10.0.0.2:443']} />
      </TestContext>
    );

    expect(screen.getByText('10.0.0.1:80, 10.0.0.2:443')).toHaveAttribute(
      'aria-label',
      '10.0.0.1:80\n10.0.0.2:443'
    );

    rerender(
      <TestContext>
        <LabelListItem labels={['10.0.0.3:8443']} />
      </TestContext>
    );

    expect(screen.queryByText('10.0.0.1:80, 10.0.0.2:443')).not.toBeInTheDocument();
    expect(screen.getByText('10.0.0.3:8443')).toHaveAttribute('aria-label', '10.0.0.3:8443');
  });
});
