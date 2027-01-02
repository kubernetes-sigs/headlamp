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

import { render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route } from 'react-router-dom';
import { setConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import OIDCAuth, { resetHandledAuthUrls } from './index';

vi.mock('react-i18next', async importOriginal => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

describe('OIDCAuth component', () => {
  beforeEach(() => {
    resetHandledAuthUrls();
    localStorage.clear();
    sessionStorage.clear();
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': { name: 'test-cluster', auth_type: 'oidc' } as any,
          'my-cluster': { name: 'my-cluster', auth_type: 'oidc' } as any,
        },
      })
    );
  });

  it('renders redirecting message correctly', () => {
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/oidc']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    expect(screen.getByText('Redirecting to main page…')).toBeInTheDocument();
  });

  it('sets auth_status in localStorage when cluster is present in popup mode', async () => {
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/oidc?cluster=test-cluster&popup=true']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(localStorage.getItem('auth_status')).toBe('success');
    });
  });

  it('does not set auth_status in localStorage when cluster is absent in popup mode', () => {
    localStorage.setItem('auth_status', 'previous');

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/oidc?popup=true']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    expect(localStorage.getItem('auth_status')).toBe('previous');
  });

  it('navigates to return URL from sessionStorage in full-page mode', async () => {
    sessionStorage.setItem('oidc_return_url', '/c/test-cluster/workloads');
    let currentPath = '';

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster']}>
          <OIDCAuth />
          <Route
            path="*"
            render={({ location }) => {
              currentPath = location.pathname;
              return null;
            }}
          />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(currentPath).toBe('/c/test-cluster/workloads');
      expect(sessionStorage.getItem('oidc_return_url')).toBeNull();
      expect(sessionStorage.getItem('oidc-login-attempted.test-cluster')).toBe('true');
    });
  });

  it('navigates to cluster dashboard when no return URL is saved in full-page mode', async () => {
    let currentPath = '';

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=my-cluster']}>
          <OIDCAuth />
          <Route
            path="*"
            render={({ location }) => {
              currentPath = location.pathname;
              return null;
            }}
          />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(currentPath).toBe('/c/my-cluster/');
      expect(sessionStorage.getItem('oidc-login-attempted.my-cluster')).toBe('true');
    });
  });

  it('signals the opener and does not navigate in popup mode even without window.opener', async () => {
    // Simulates an IdP with Cross-Origin-Opener-Policy: same-origin severing the opener.
    expect(window.opener).toBeFalsy();
    sessionStorage.setItem('oidc_return_url', '/c/test-cluster/workloads');
    let currentPath = '/auth';

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster&popup=true']}>
          <OIDCAuth />
          <Route
            path="*"
            render={({ location }) => {
              currentPath = location.pathname;
              return null;
            }}
          />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(localStorage.getItem('auth_status')).toBe('success');
    });

    expect(currentPath).toBe('/auth');
    expect(sessionStorage.getItem('oidc_return_url')).toBe('/c/test-cluster/workloads');
  });

  it('records oidc-login-attempted in sessionStorage upon handling full-page callback', async () => {
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(sessionStorage.getItem('oidc-login-attempted.test-cluster')).toBe('true');
    });
  });

  it('renders an error and halts navigation when sessionStorage throws in full-page mode', async () => {
    const storage = vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue({
      length: 0,
      clear: vi.fn(),
      getItem: vi.fn(),
      key: vi.fn(),
      removeItem: vi.fn(),
      setItem: vi.fn(() => {
        throw new Error('QuotaExceededError or SecurityError');
      }),
    });

    let currentPath = '/auth';

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster']}>
          <OIDCAuth />
          <Route
            path="*"
            render={({ location }) => {
              currentPath = location.pathname;
              return null;
            }}
          />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          'Unable to access browser storage to complete authentication. Please enable cookies and storage in your browser settings and try again.'
        )
      ).toBeInTheDocument();
    });

    expect(currentPath).toBe('/auth');
    storage.mockRestore();
  });

  it('renders an error instead of throwing when localStorage throws in popup mode', async () => {
    const storage = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      length: 0,
      clear: vi.fn(),
      getItem: vi.fn(),
      key: vi.fn(),
      removeItem: vi.fn(),
      setItem: vi.fn(() => {
        throw new Error('QuotaExceededError or SecurityError');
      }),
    });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster&popup=true']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          'Unable to access browser storage to complete authentication. Please enable cookies and storage in your browser settings and try again.'
        )
      ).toBeInTheDocument();
    });

    storage.mockRestore();
  });

  it('renders an error alert when the probe passes but persisting auth_status throws in popup mode', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      length: 0,
      clear: vi.fn(),
      getItem: vi.fn(),
      key: vi.fn(),
      removeItem: vi.fn(),
      setItem: vi.fn((key: string) => {
        if (key === 'auth_status') {
          throw new Error('QuotaExceededError');
        }
      }),
    });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/auth?cluster=test-cluster&popup=true']}>
          <OIDCAuth />
        </MemoryRouter>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Unable to access browser storage to complete authentication. Please enable cookies and storage in your browser settings and try again.'
      );
    });

    expect(screen.queryByText('Redirecting to main page…')).not.toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalled();

    storage.mockRestore();
    errorSpy.mockRestore();
  });
});
