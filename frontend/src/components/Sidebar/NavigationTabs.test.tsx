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

import { configureStore } from '@reduxjs/toolkit';
import { fireEvent, render, screen } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import reducers from '../../redux/reducers/reducers';
import { TestContext } from '../../test';
import NavigationTabs from './NavigationTabs';
import { DefaultSidebars } from './sidebarSlice';
import { useSidebarItems } from './useSidebarItems';

vi.mock('./useSidebarItems', () => ({
  useSidebarItems: vi.fn(),
}));

vi.mock('../../lib/router', () => ({
  getRoute: vi.fn().mockReturnValue(undefined),
  createRouteURL: vi.fn().mockReturnValue('/mock-path'),
}));

function LocationProbe() {
  return <span data-testid="loc-pathname">{useLocation().pathname}</span>;
}

describe('NavigationTabs', () => {
  const mockStore = (selectedItem: string | null) => {
    return configureStore({
      reducer: reducers,
      preloadedState: {
        sidebar: {
          entries: {},
          filters: [],
          homeFilters: [],
          selected: { item: selectedItem, sidebar: DefaultSidebars.IN_CLUSTER },
          isVisible: true,
          isSidebarOpen: false,
        },
      },
    });
  };

  it('renders level 1 tabs correctly and highlights the correct active tab when some tabs are hidden', () => {
    const mockItems = [
      {
        name: 'network',
        label: 'Network',
        subList: [
          {
            name: 'services',
            label: 'Services',
            hide: false,
          },
          {
            name: 'endpoints',
            label: 'Endpoints',
            hide: true,
          },
          {
            name: 'NetworkPolicies',
            label: 'Network Policies',
            hide: false,
          },
        ],
      },
    ];

    vi.mocked(useSidebarItems).mockReturnValue(mockItems);

    const store = mockStore('NetworkPolicies');

    render(
      <TestContext store={store}>
        <NavigationTabs />
      </TestContext>
    );

    // Services should be rendered as a tab
    const servicesTab = screen.getByRole('tab', { name: 'Services' });
    expect(servicesTab).toBeInTheDocument();
    expect(servicesTab).toHaveAttribute('aria-selected', 'false');

    // Endpoints should not be rendered as a tab since it is hidden
    expect(screen.queryByRole('tab', { name: 'Endpoints' })).not.toBeInTheDocument();

    // Network Policies should be rendered as a tab and should be selected
    const netPoliciesTab = screen.getByRole('tab', { name: 'Network Policies' });
    expect(netPoliciesTab).toBeInTheDocument();
    expect(netPoliciesTab).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps every selected cluster when navigating to a cluster URL tab', () => {
    vi.mocked(useSidebarItems).mockReturnValue([
      {
        name: 'plugin-root',
        label: 'Plugin Root',
        subList: [
          { name: 'plugin-a', label: 'Plugin A', url: '/plugin-a', useClusterURL: true },
          {
            name: 'plugin-b',
            label: 'Plugin B',
            url: '/plugin-b',
            useClusterURL: true,
            subList: [
              { name: 'plugin-b-one', label: 'Plugin B One', url: '/b-one', useClusterURL: true },
              { name: 'plugin-b-two', label: 'Plugin B Two', url: '/b-two', useClusterURL: true },
            ],
          },
        ],
      },
    ]);
    window.history.pushState({}, '', '/c/a+b/b-one');

    try {
      render(
        <TestContext store={mockStore('plugin-b-one')}>
          <NavigationTabs />
          <LocationProbe />
        </TestContext>
      );

      fireEvent.click(screen.getByRole('tab', { name: 'Plugin A' }));
      expect(screen.getByTestId('loc-pathname').textContent).toBe('/c/a+b/plugin-a');

      fireEvent.click(screen.getByRole('tab', { name: 'Plugin B Two' }));
      expect(screen.getByTestId('loc-pathname').textContent).toBe('/c/a+b/b-two');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});
