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
import { render, screen } from '@testing-library/react';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { createRef, type Ref } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import SquareButton, { SquareButtonProps } from './SquareButton';

const theme = createMuiTheme({ name: 'light', base: 'light' });

function renderSquareButton(props: Partial<SquareButtonProps> = {}, ref?: Ref<HTMLButtonElement>) {
  return render(
    <ThemeProvider theme={theme}>
      <SquareButton icon="mdi:plus-box" label="Add cluster" ref={ref} {...props} />
    </ThemeProvider>
  );
}

describe('SquareButton', () => {
  it('renders a button displaying the label', () => {
    renderSquareButton();

    expect(screen.getByRole('button', { name: 'Add cluster' })).toBeInTheDocument();
    expect(screen.getByText('Add cluster')).toBeInTheDocument();
  });

  it('calls onClick when clicked', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    renderSquareButton({ onClick });

    await user.click(screen.getByRole('button', { name: 'Add cluster' }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('does not call onClick when disabled', async () => {
    // Skip the pointer-events CSS check because disabled ButtonBase sets pointer-events to none.
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onClick = vi.fn();

    renderSquareButton({ disabled: true, onClick });

    const button = screen.getByRole('button', { name: 'Add cluster' });
    expect(button).toBeDisabled();

    await user.click(button);

    expect(onClick).not.toHaveBeenCalled();
  });

  it('forwards ref to the underlying button element', () => {
    const ref = createRef<HTMLButtonElement>();

    renderSquareButton({}, ref);

    expect(ref.current).toBe(screen.getByRole('button', { name: 'Add cluster' }));
  });

  it('shows the label in a tooltip on hover', async () => {
    const user = userEvent.setup();

    renderSquareButton({ label: 'Create workload' });

    await user.hover(screen.getByText('Create workload'));

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Create workload');
  });
});
