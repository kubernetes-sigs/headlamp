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
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphControlButton, GraphControls } from './GraphControls';

const mocks = vi.hoisted(() => ({
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
  storeState: {
    transform: [0, 0, 1] as [number, number, number],
    minZoom: 0.5,
    maxZoom: 2,
  },
}));

vi.mock('@xyflow/react', () => ({
  useReactFlow: () => ({
    zoomIn: mocks.zoomIn,
    zoomOut: mocks.zoomOut,
  }),
  useStore: (selector: (state: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('GraphControlButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders children with the given title and invokes onClick when clicked', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(
      <GraphControlButton title="Fit view" onClick={onClick}>
        <span>fit</span>
      </GraphControlButton>
    );

    const button = screen.getByRole('button', { name: 'fit' });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('title', 'Fit view');
    expect(screen.getByText('fit')).toBeInTheDocument();

    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('does not invoke onClick when disabled', async () => {
    // Skip pointer-events CSS check because disabled MUI Button sets pointer-events: none.
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onClick = vi.fn();

    render(
      <GraphControlButton disabled title="Locked action" onClick={onClick}>
        <span>locked</span>
      </GraphControlButton>
    );

    const button = screen.getByRole('button', { name: 'locked' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Locked action');

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('GraphControls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.storeState = {
      transform: [0, 0, 1],
      minZoom: 0.5,
      maxZoom: 2,
    };
  });

  it('renders zoom controls and calls zoomIn and zoomOut when clicked', async () => {
    const user = userEvent.setup();

    render(<GraphControls />);

    expect(screen.getByRole('group', { name: 'Graph controls' })).toBeInTheDocument();
    const zoomInButton = screen.getByRole('button', { name: 'Zoom in' });
    const zoomOutButton = screen.getByRole('button', { name: 'Zoom out' });

    expect(zoomInButton).toBeEnabled();
    expect(zoomOutButton).toBeEnabled();

    await user.click(zoomInButton);
    await user.click(zoomOutButton);

    expect(mocks.zoomIn).toHaveBeenCalledTimes(1);
    expect(mocks.zoomOut).toHaveBeenCalledTimes(1);
  });

  it('disables Zoom out when zoom reaches or falls below minZoom', () => {
    mocks.storeState.transform = [0, 0, 0.5];
    const { rerender } = render(<GraphControls />);

    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeEnabled();

    mocks.storeState.transform = [0, 0, 0.25];
    rerender(<GraphControls />);

    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeEnabled();
  });

  it('disables Zoom in when zoom reaches or exceeds maxZoom', () => {
    mocks.storeState.transform = [0, 0, 2];
    const { rerender } = render(<GraphControls />);

    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeEnabled();

    mocks.storeState.transform = [0, 0, 2.5];
    rerender(<GraphControls />);

    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeEnabled();
  });

  it('renders optional children alongside the zoom controls', async () => {
    const user = userEvent.setup();
    const onCustomClick = vi.fn();

    render(
      <GraphControls>
        <GraphControlButton title="Reset view" onClick={onCustomClick}>
          <span>reset</span>
        </GraphControlButton>
      </GraphControls>
    );

    const resetButton = screen.getByRole('button', { name: 'reset' });
    expect(resetButton).toHaveAttribute('title', 'Reset view');
    await user.click(resetButton);
    expect(onCustomClick).toHaveBeenCalledTimes(1);
  });
});
