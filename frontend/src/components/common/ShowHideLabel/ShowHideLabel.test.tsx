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
import { describe, expect, it } from 'vitest';
import { TestContext } from '../../../test';
import ShowHideLabel from './ShowHideLabel';

describe('ShowHideLabel', () => {
  it('uses a caller-provided label ID for the label and its expand button', () => {
    const labelId = 'caller-provided-label-id';
    const text = 'A long label that can be expanded';

    render(
      <TestContext>
        <ShowHideLabel labelId={labelId} maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    const button = screen.getByRole('button', { name: 'Expand' });
    expect(document.getElementById(labelId)).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-controls', labelId);

    fireEvent.click(button);

    expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
      'aria-controls',
      labelId
    );
    expect(document.getElementById(labelId)).toBeInTheDocument();
  });

  it('updates its expanded state when the show prop changes', () => {
    const text = 'A long label that can be expanded';
    const { rerender } = render(
      <TestContext>
        <ShowHideLabel show={false} maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.queryByText(text)).not.toBeInTheDocument();

    rerender(
      <TestContext>
        <ShowHideLabel show maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getByText(text)).toBeInTheDocument();

    rerender(
      <TestContext>
        <ShowHideLabel show={false} maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.queryByText(text)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));

    expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getByText(text)).toBeInTheDocument();

    rerender(
      <TestContext>
        <ShowHideLabel show maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    rerender(
      <TestContext>
        <ShowHideLabel show={false} maxChars={10}>
          {text}
        </ShowHideLabel>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.queryByText(text)).not.toBeInTheDocument();
  });
});
