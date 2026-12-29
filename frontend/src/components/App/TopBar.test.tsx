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

import { Icon } from '@iconify/react';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { logout } from '../../lib/auth';
import { useSelectedClusters } from '../../lib/k8s';
import { canLogoutFromProvider } from '../../lib/k8s/clusterAuthType';
import { redirectToOIDCLogout } from '../../lib/oidcLogout';
import { setWhetherSidebarOpen, type SidebarState } from '../Sidebar/sidebarSlice';
import TopBar, { AppBarActionsMenu } from './TopBar';

// ── Mocks needed to prevent circular-dependency crashes when TopBar.tsx is ──
// imported (it transitively loads k8s resource classes through lib/k8s and
// several child components).

const mockDispatch = rstest.hoisted(() => testRunner.fn());
let sidebarState: Pick<SidebarState, 'isSidebarOpen' | 'isSidebarOpenUserSelected'>;

rstest.mock('../../lib/k8s', () => ({
  useCluster: testRunner.fn(),
  useClustersConf: testRunner.fn(),
  useSelectedClusters: testRunner.fn(() => []),
}));
rstest.mock('../../lib/k8s/api/v1/clusterApi', () => ({
  getClusterUserInfo: testRunner.fn(),
}));
rstest.mock('../../lib/k8s/clusterAuthType', () => ({
  canLogoutFromProvider: testRunner.fn(),
}));
rstest.mock('../../lib/auth', () => ({ logout: testRunner.fn() }));
rstest.mock('../../lib/oidcLogout', () => ({ redirectToOIDCLogout: testRunner.fn() }));
rstest.mock('../../helpers/getProductInfo', () => ({
  getDisplayVersion: testRunner.fn(() => '0.0.0'),
  getProductName: testRunner.fn(() => 'Headlamp'),
}));
rstest.mock('../../lib/router/createRouteURL', () => ({
  createRouteURL: testRunner.fn(() => '/'),
}));
rstest.mock('../../redux/hooks', () => ({
  useTypedSelector: testRunner.fn((selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      actionButtons: {
        appBarActions: [],
        appBarActionsProcessors: [],
      },
      sidebar: sidebarState,
      ui: {
        hideAppBar: false,
      },
    })
  ),
}));
rstest.mock('../../redux/uiSlice', () => ({
  uiSlice: { actions: { setVersionDialogOpen: testRunner.fn() } },
}));
rstest.mock('../cluster/Chooser', () => ({
  ClusterTitle: () => null,
  useClusterTitleVisible: testRunner.fn(() => false),
}));
rstest.mock('../globalSearch/GlobalSearch', () => ({ GlobalSearch: () => null }));
rstest.mock('../Sidebar/HeadlampButton', () => ({
  default: ({ onToggleOpen }: { onToggleOpen: () => void }) => (
    <button onClick={onToggleOpen}>Toggle sidebar</button>
  ),
}));
rstest.mock('./AppLogo', () => ({ AppLogo: () => null }));
rstest.mock('../App/Settings', () => ({
  navigateToClusterSettings: testRunner.fn(),
  SettingsButton: () => null,
}));
rstest.mock('@tanstack/react-query', () => ({ useQueries: testRunner.fn(() => []) }));
rstest.mock('react-redux', () => ({
  useDispatch: () => mockDispatch,
  useSelector: testRunner.fn(),
}));
rstest.mock('react-router-dom', () => ({
  useHistory: testRunner.fn(() => ({ push: testRunner.fn(), location: { pathname: '/' } })),
}));
rstest.mock('react-i18next', () => ({
  useTranslation: testRunner.fn(() => ({ t: (k: string) => k })),
}));
rstest.mock('@mui/material/useMediaQuery', () => ({ default: testRunner.fn(() => false) }));

// ErrorBoundary uses a React class component — render it as a pass-through in tests.
rstest.mock('../common/ErrorBoundary', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const mockUseSelectedClusters = testRunner.mocked(useSelectedClusters);
const mockProviderLogout = testRunner.mocked(canLogoutFromProvider);
const mockLogout = testRunner.mocked(logout);
const mockRedirectToOIDCLogout = testRunner.mocked(redirectToOIDCLogout);
const theme = createTheme({
  palette: {
    navbar: {
      background: '#fff',
      color: '#000',
    },
  },
});

beforeEach(() => {
  testRunner.clearAllMocks();
  mockUseSelectedClusters.mockReturnValue([]);
  testRunner.mocked(useMediaQuery).mockReturnValue(false);
  sidebarState = { isSidebarOpen: false, isSidebarOpenUserSelected: false };
});

describe('TopBar sidebar toggle', () => {
  it.each([
    {
      name: 'opens by default on small screens without a user selection',
      isSidebarOpen: true,
      isSidebarOpenUserSelected: undefined,
      expectedOpen: true,
    },
    {
      name: 'closes a user-selected open sidebar on small screens',
      isSidebarOpen: true,
      isSidebarOpenUserSelected: true,
      expectedOpen: false,
    },
    {
      name: 'opens a user-selected closed sidebar on small screens',
      isSidebarOpen: false,
      isSidebarOpenUserSelected: false,
      expectedOpen: true,
    },
  ])('$name', ({ isSidebarOpen, isSidebarOpenUserSelected, expectedOpen }) => {
    sidebarState = { isSidebarOpen, isSidebarOpenUserSelected };
    testRunner.mocked(useMediaQuery).mockReturnValue(true);

    render(
      <ThemeProvider theme={theme}>
        <TopBar />
      </ThemeProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Toggle sidebar' }));

    expect(mockDispatch).toHaveBeenCalledWith(setWhetherSidebarOpen(expectedOpen));
  });

  it('does not render a sidebar toggle on large screens', () => {
    testRunner.mocked(useMediaQuery).mockReturnValue(false);

    render(
      <ThemeProvider theme={theme}>
        <TopBar />
      </ThemeProvider>
    );

    expect(screen.queryByRole('button', { name: 'Toggle sidebar' })).not.toBeInTheDocument();
  });
});

describe('AppBarActionsMenu', () => {
  it('passes a MenuItem element action through without double-wrapping', () => {
    const action = {
      id: 'test-action',
      action: <MenuItem>direct item</MenuItem>,
    };
    render(<AppBarActionsMenu appBarActions={[action]} />);

    // Exactly one menuitem, not two nested ones.
    const items = screen.getAllByRole('menuitem');
    expect(items).toHaveLength(1);

    // The menuitem must not contain another menuitem or button inside it.
    expect(items[0].querySelector('[role="menuitem"], [role="button"], button')).toBeNull();
  });

  it('wraps a non-MenuItem element action in a MenuItem', () => {
    const action = {
      id: 'test-action',
      action: <span>element action</span>,
    };
    render(<AppBarActionsMenu appBarActions={[action]} />);

    const item = screen.getByRole('menuitem');
    expect(item).toHaveTextContent('element action');
  });

  it('wraps a function action in a MenuItem', () => {
    const action = {
      id: 'test-action',
      action: () => <span>inner content</span>,
    };
    render(<AppBarActionsMenu appBarActions={[action]} />);

    const item = screen.getByRole('menuitem');
    expect(item).toHaveTextContent('inner content');
  });

  it('renders nothing for a null action', () => {
    const action = { id: 'test-action', action: null };
    const { container } = render(<AppBarActionsMenu appBarActions={[action]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing for a false action', () => {
    const action = { id: 'test-action', action: false as unknown as null };
    const { container } = render(<AppBarActionsMenu appBarActions={[action]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('USER mobile action: single menuitem with no nested interactive element', () => {
    // This mirrors the USER action in PureTopBar's allAppBarActionsMobile.
    // The old code used a Box role="button" inside the MenuItem — this test
    // would have caught that regression.
    const handleMenuClose = testRunner.fn();
    const handleProfileMenuOpen = testRunner.fn();

    const action = {
      id: 'user-action',
      action: (
        <MenuItem
          aria-controls="user-menu"
          aria-haspopup="true"
          onClick={event => {
            handleMenuClose();
            handleProfileMenuOpen(event);
          }}
        >
          <ListItemIcon>
            <Icon icon="mdi:account" />
          </ListItemIcon>
          <ListItemText>Account of current user</ListItemText>
        </MenuItem>
      ),
    };

    render(<AppBarActionsMenu appBarActions={[action]} />);

    const items = screen.getAllByRole('menuitem');
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('[role="button"], [role="menuitem"], button')).toBeNull();
  });
});

describe('TopBar logout', () => {
  it('clears every selected cluster before redirecting through the first OIDC cluster', async () => {
    mockUseSelectedClusters.mockReturnValue([
      'token-cluster',
      'first-oidc-cluster',
      'second-oidc-cluster',
    ]);
    mockProviderLogout.mockImplementation(cluster => cluster !== 'token-cluster');
    mockLogout.mockResolvedValue(undefined);
    mockRedirectToOIDCLogout.mockResolvedValue(undefined);

    render(
      <ThemeProvider theme={theme}>
        <TopBar />
      </ThemeProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Account of current user' }));
    fireEvent.click(await screen.findByText('Log out from all'));

    await waitFor(() => {
      expect(mockRedirectToOIDCLogout).toHaveBeenCalledWith('first-oidc-cluster');
    });
    expect(mockLogout.mock.calls).toEqual([
      ['token-cluster', true],
      ['first-oidc-cluster', true],
      ['second-oidc-cluster', true],
    ]);
    expect(mockRedirectToOIDCLogout).toHaveBeenCalledTimes(1);
  });

  it('redirects through OIDC even when its preliminary token clear fails', async () => {
    mockUseSelectedClusters.mockReturnValue(['oidc-cluster', 'token-cluster']);
    mockProviderLogout.mockImplementation(cluster => cluster === 'oidc-cluster');
    mockLogout.mockImplementation(cluster =>
      cluster === 'oidc-cluster'
        ? Promise.reject(new Error('clear failed'))
        : Promise.resolve(undefined)
    );
    mockRedirectToOIDCLogout.mockResolvedValue(undefined);

    render(
      <ThemeProvider theme={theme}>
        <TopBar />
      </ThemeProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Account of current user' }));
    fireEvent.click(await screen.findByText('Log out from all'));

    await waitFor(() => {
      expect(mockRedirectToOIDCLogout).toHaveBeenCalledWith('oidc-cluster');
    });
    expect(mockRedirectToOIDCLogout.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...mockLogout.mock.invocationCallOrder)
    );
  });
});
