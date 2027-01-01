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
import React from 'react';
import ShowHideLabel from './ShowHideLabel';

describe('ShowHideLabel', () => {
  it('does not render a toggle button when initialized expanded with short text', () => {
    render(
      <ShowHideLabel show maxChars={256}>
        Short message
      </ShowHideLabel>
    );

    expect(screen.getByText('Short message')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('does not render a toggle button when collapsed with short text', () => {
    render(<ShowHideLabel maxChars={256}>Short message</ShowHideLabel>);

    expect(screen.getByText('Short message')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('toggles between expanded and collapsed states for long text', () => {
    const longText = 'a'.repeat(20);
    render(
      <ShowHideLabel show maxChars={10}>
        {longText}
      </ShowHideLabel>
    );

    expect(screen.getByText(longText)).toBeInTheDocument();
    const collapseButton = screen.getByRole('button', { name: 'Collapse' });
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(collapseButton);

    expect(screen.getByText(`${'a'.repeat(10)}…`)).toBeInTheDocument();
    const expandButton = screen.getByRole('button', { name: 'Expand' });
    expect(expandButton).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(expandButton);

    expect(screen.getByText(longText)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
  });
});
