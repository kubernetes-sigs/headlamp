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
import { describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import PortForwardStartDialog, { PortForwardStartDialogProps } from './PortForwardStartDialog';

function renderDialog(overrides: Partial<PortForwardStartDialogProps> = {}) {
  const props: PortForwardStartDialogProps = {
    open: true,
    podName: 'web-pod-0',
    namespace: 'default',
    containerPort: 80,
    onCancel: vi.fn(),
    onConfirm: vi.fn(),
    ...overrides,
  };

  const result = render(
    <TestContext>
      <PortForwardStartDialog {...props} />
    </TestContext>
  );

  return { ...result, props };
}

describe('PortForwardStartDialog', () => {
  it('renders target metadata and standard port helper text when open', () => {
    renderDialog();

    expect(screen.getByRole('dialog', { name: 'Start Port Forward' })).toBeInTheDocument();
    expect(screen.getByText(/Target:\s*web-pod-0 \(default\)/)).toBeInTheDocument();
    expect(screen.getByText(/Container Port:\s*80/)).toBeInTheDocument();

    const input = screen.getByLabelText('Local Port');
    expect(input).toHaveAttribute('placeholder', 'e.g. 8080');
    expect(screen.getByText('Leave empty to auto-assign an available port.')).toBeInTheDocument();
  });

  it('does not render the dialog when open is false', () => {
    renderDialog({ open: false });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders Docker Desktop placeholder and helper text when isDockerDesktop is true', () => {
    renderDialog({ isDockerDesktop: true });

    const input = screen.getByLabelText('Local Port');
    expect(input).toHaveAttribute('placeholder', 'e.g. 30080');
    expect(
      screen.getByText('Leave empty to auto-assign from range 30000-32000.')
    ).toBeInTheDocument();
  });

  it('calls onConfirm with undefined when submitted empty or whitespace-only', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderDialog({ onConfirm });

    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(onConfirm).toHaveBeenCalledWith(undefined);

    onConfirm.mockClear();
    await user.type(screen.getByLabelText('Local Port'), '   ');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(onConfirm).toHaveBeenCalledWith(undefined);
  });

  it('trims and normalizes numeric input and submits on Enter', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderDialog({ onConfirm });

    const input = screen.getByLabelText('Local Port');
    await user.type(input, ' 08080 {Enter}');

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm).toHaveBeenCalledWith('8080');
  });

  it.each(['0', '65536', '80.5', 'abc'])(
    'rejects invalid standard port %s with validation error',
    async invalidPort => {
      const user = userEvent.setup();
      const onConfirm = vi.fn();
      renderDialog({ onConfirm });

      const input = screen.getByLabelText('Local Port');
      await user.type(input, invalidPort);
      await user.click(screen.getByRole('button', { name: 'Start' }));

      expect(onConfirm).not.toHaveBeenCalled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText('Please enter a valid port number (1-65535).')).toBeInTheDocument();
    }
  );

  it.each(['8080', '29999', '32001'])(
    'rejects out-of-range Docker Desktop port %s',
    async invalidPort => {
      const user = userEvent.setup();
      const onConfirm = vi.fn();
      renderDialog({ isDockerDesktop: true, onConfirm });

      const input = screen.getByLabelText('Local Port');
      await user.type(input, invalidPort);
      await user.click(screen.getByRole('button', { name: 'Start' }));

      expect(onConfirm).not.toHaveBeenCalled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(
        screen.getByText('Docker Desktop requires ports in range 30000-32000.')
      ).toBeInTheDocument();
    }
  );

  it.each(['30000', '32000'])('accepts Docker Desktop boundary port %s', async validPort => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderDialog({ isDockerDesktop: true, onConfirm });

    await user.type(screen.getByLabelText('Local Port'), validPort);
    await user.click(screen.getByRole('button', { name: 'Start' }));

    expect(onConfirm).toHaveBeenCalledWith(validPort);
  });

  it('calls onCancel when Cancel is clicked or Escape is pressed', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    renderDialog({ onCancel });

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('resets input value and error state when reopened or when defaultPort changes', async () => {
    const user = userEvent.setup();
    const baseProps: PortForwardStartDialogProps = {
      open: true,
      defaultPort: '8080',
      podName: 'web-pod-0',
      namespace: 'default',
      containerPort: 80,
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    };

    const { rerender } = render(
      <TestContext>
        <PortForwardStartDialog {...baseProps} />
      </TestContext>
    );

    const input = screen.getByLabelText('Local Port');
    expect(input).toHaveValue('8080');

    await user.clear(input);
    await user.type(input, '99999');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(input).toHaveAttribute('aria-invalid', 'true');

    rerender(
      <TestContext>
        <PortForwardStartDialog {...baseProps} open={false} />
      </TestContext>
    );
    rerender(
      <TestContext>
        <PortForwardStartDialog {...baseProps} open />
      </TestContext>
    );

    const reopenedInput = screen.getByLabelText('Local Port');
    expect(reopenedInput).toHaveValue('8080');
    expect(reopenedInput).toHaveAttribute('aria-invalid', 'false');
    expect(
      screen.queryByText('Please enter a valid port number (1-65535).')
    ).not.toBeInTheDocument();

    await user.clear(reopenedInput);
    await user.type(reopenedInput, '99999');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(reopenedInput).toHaveAttribute('aria-invalid', 'true');

    rerender(
      <TestContext>
        <PortForwardStartDialog {...baseProps} open defaultPort="9090" />
      </TestContext>
    );

    const updatedInput = screen.getByLabelText('Local Port');
    expect(updatedInput).toHaveValue('9090');
    expect(updatedInput).toHaveAttribute('aria-invalid', 'false');
    expect(
      screen.queryByText('Please enter a valid port number (1-65535).')
    ).not.toBeInTheDocument();
  });
});
