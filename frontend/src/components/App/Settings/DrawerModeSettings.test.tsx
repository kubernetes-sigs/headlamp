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
import { setDetailDrawerEnabled, setDetailsDrawerLocation } from '../../../redux/drawerModeSlice';
import defaultStore from '../../../redux/stores/store';
import { TestContext } from '../../../test';
import DrawerModeSettings from './DrawerModeSettings';

describe('DrawerModeSettings', () => {
  beforeEach(() => {
    defaultStore.dispatch(setDetailDrawerEnabled(true));
    defaultStore.dispatch(setDetailsDrawerLocation('split-right'));
  });

  it('renders Window and Full page options with position controls when drawer is enabled', () => {
    render(
      <TestContext store={defaultStore}>
        <DrawerModeSettings />
      </TestContext>
    );

    const windowBtn = screen.getByRole('button', { name: 'Window' });
    const fullPageBtn = screen.getByRole('button', { name: 'Full page' });
    expect(windowBtn).toHaveAttribute('aria-pressed', 'true');
    expect(fullPageBtn).toHaveAttribute('aria-pressed', 'false');

    const positionGroup = screen.getByRole('group', { name: 'Details window position' });
    expect(positionGroup).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Right' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Left' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Bottom' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('toggles between Full page and Window modes and hides position options in Full page mode', () => {
    render(
      <TestContext store={defaultStore}>
        <DrawerModeSettings />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Full page' }));

    expect(defaultStore.getState().drawerMode.isDetailDrawerEnabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Full page' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('button', { name: 'Window' })).toHaveAttribute('aria-pressed', 'false');
    expect(
      screen.queryByRole('group', { name: 'Details window position' })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Window' }));

    expect(defaultStore.getState().drawerMode.isDetailDrawerEnabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Window' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('group', { name: 'Details window position' })).toBeInTheDocument();
  });

  it('updates details drawer position when selecting Left, Bottom, or Right', () => {
    render(
      <TestContext store={defaultStore}>
        <DrawerModeSettings />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Left' }));
    expect(defaultStore.getState().drawerMode.detailsDrawerLocation).toBe('split-left');
    expect(screen.getByRole('button', { name: 'Left' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Right' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Bottom' }));
    expect(defaultStore.getState().drawerMode.detailsDrawerLocation).toBe('split-bottom');
    expect(screen.getByRole('button', { name: 'Bottom' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Left' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Right' }));
    expect(defaultStore.getState().drawerMode.detailsDrawerLocation).toBe('split-right');
    expect(screen.getByRole('button', { name: 'Right' })).toHaveAttribute('aria-pressed', 'true');
  });
});
