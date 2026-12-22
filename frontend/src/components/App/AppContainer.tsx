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

import GlobalStyles from '@mui/material/GlobalStyles';
import type { Theme } from '@mui/material/styles';
import { createBrowserHistory, createHashHistory } from 'history';
import { SnackbarProvider } from 'notistack';
import React, { useEffect } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { DesktopBackendApi, initializeDesktopBackend } from '../../helpers/backendTokenFetch';
import { getBaseUrl } from '../../helpers/getBaseUrl';
import { isElectron } from '../../helpers/isElectron';
import Plugins from '../../plugin/Plugins';
import { useTypedSelector } from '../../redux/hooks';
import store from '../../redux/stores/store';
import { uiSlice } from '../../redux/uiSlice';
import ReleaseNotes from '../common/ReleaseNotes/ReleaseNotes';
import Welcome from '../common/Welcome/Welcome';
import { MonacoEditorLoaderInitializer } from '../monaco/MonacoEditorLoaderInitializer';
import ClusterRouter from './ClusterRouter';
import Layout from './Layout';
import { PreviousRouteProvider } from './RouteSwitcher';

// Listen for the open-about-dialog event from the Electron app menu
window.desktopApi?.receive('open-about-dialog', () => {
  store.dispatch(uiSlice.actions.setVersionDialogOpen(true));
});

/**
 * Validates if a redirect path is safe to use
 * @param redirectPath - The path to validate
 * @returns true if the path is safe, false otherwise
 */
export const isValidRedirectPath = (redirectPath: string): boolean => {
  if (!redirectPath) {
    return false;
  }

  const trimmedPath = redirectPath.trim();

  // Reject empty paths
  if (trimmedPath === '') {
    return false;
  }

  // Reject paths that start with dangerous protocols
  const dangerousProtocols = ['javascript:', 'data:', 'vbscript:', 'file:', 'ftp:'];
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(trimmedPath);
  } catch {
    decodedPath = trimmedPath;
  }
  const lowerPath = decodedPath.toLowerCase();
  if (dangerousProtocols.some(protocol => lowerPath.startsWith(protocol))) {
    return false;
  }

  // Reject absolute URLs (external redirects), including scheme-based forms
  // without slashes (e.g. http:evil.com), which the URL parser still treats
  // as absolute
  if (/^https?:/.test(lowerPath)) {
    return false;
  }

  // Reject protocol-relative URLs (//example.com)
  if (lowerPath.startsWith('//')) {
    return false;
  }

  // Allow relative paths that start with / or are relative paths
  // This ensures we only allow internal navigation
  return true;
};

/**
 * QueryParamRedirect is a component that checks for a 'to' query parameter and redirects accordingly
 * This should be placed near the top of your component hierarchy,
 * typically in your main App component
 * @returns null - This component doesn't render anything visible
 */
const QueryParamRedirect = () => {
  const history = useHistory();
  const location = useLocation();

  useEffect(() => {
    // Get the current URL search params
    const searchParams = new URLSearchParams(location.search);

    // Check if 'to' parameter exists
    const redirectPath = searchParams.get('to');

    if (redirectPath) {
      // Validate the redirect path for security
      if (!isValidRedirectPath(redirectPath)) {
        console.warn('QueryParamRedirect: Invalid redirect path blocked:', redirectPath);
        return;
      }

      // Create a new URLSearchParams without the 'to' parameter
      const newSearchParams = new URLSearchParams(searchParams);
      newSearchParams.delete('to');

      // Construct the new URL without the 'to' parameter
      const newSearch = newSearchParams.toString();
      const newPathWithSearch = redirectPath + (newSearch ? `?${newSearch}` : '');

      // Perform the redirect
      history.replace(newPathWithSearch);
    }
  }, [location.search, history]);

  return null;
};

/**
 * Notify Electron main process after React renders and paints a new route (issue #3948).
 *
 * Electron's WebContents 'did-navigate-in-page' event fires immediately when
 * the URL hash changes, before React has committed the new route components
 * to the DOM. As a result, applying zoom on 'did-navigate-in-page' can miss
 * the newly mounted DOM elements, causing them to paint at default 100% scale.
 * RouteZoomSync waits for double-requestAnimationFrame after location changes
 * to ensure React has fully rendered and painted the new route before notifying
 * Electron to enforce the cached zoom factor.
 */
export function RouteZoomSync() {
  const location = useLocation();

  useEffect(() => {
    if (!isElectron() || !window.desktopApi) {
      return;
    }

    let innerFrame = 0;
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        window.desktopApi?.send('route-changed');
      });
    });

    return () => {
      cancelAnimationFrame(outerFrame);
      cancelAnimationFrame(innerFrame);
    };
  }, [location.pathname, location.search, location.hash]);

  return null;
}

const Router = ({ children }: React.PropsWithChildren<{}>) => {
  const [history] = React.useState(() =>
    isElectron() ? createHashHistory() : createBrowserHistory({ basename: getBaseUrl() })
  );
  return <ClusterRouter history={history}>{children}</ClusterRouter>;
};

export const getSuccessSnackbarBackground = (theme: Theme) =>
  theme.palette.mode === 'dark' ? theme.palette.success.light : theme.palette.success.main;

export default function AppContainer() {
  // Desktop rendering waits until both authenticated backend connection details arrive.
  const [desktopBackendReady, setDesktopBackendReady] = React.useState(!window.desktopApi);
  const arePluginsLoaded = useTypedSelector(state => state.plugins.loaded);
  const isThemeConfigReady = useTypedSelector(state => state.theme.backendConfigReady);

  useEffect(() => {
    if (!window.desktopApi) {
      return;
    }

    return initializeDesktopBackend(
      window.desktopApi as unknown as DesktopBackendApi,
      () => setDesktopBackendReady(true),
      () => setDesktopBackendReady(false)
    );
  }, []);

  if (!desktopBackendReady) {
    return null;
  }

  return (
    <SnackbarProvider
      anchorOrigin={{
        vertical: 'bottom',
        horizontal: 'left',
      }}
    >
      <GlobalStyles
        styles={theme => ({
          '.notistack-MuiContent-success': {
            backgroundColor: getSuccessSnackbarBackground(theme),
          },
          ':root': {
            '@media (prefers-reduced-motion: reduce)': {
              '& *': {
                animationDuration: '0.01ms !important',
                animationIterationCount: '1 !important',
                transitionDuration: '0.01ms !important',
                scrollBehavior: 'auto !important',
              },
            },
          },
        })}
      />
      <Router>
        <PreviousRouteProvider>
          <RouteZoomSync />
          <MonacoEditorLoaderInitializer>
            <Plugins />
            <Layout />
          </MonacoEditorLoaderInitializer>
          <QueryParamRedirect />
        </PreviousRouteProvider>
        {arePluginsLoaded && isThemeConfigReady && <Welcome />}
      </Router>
      {arePluginsLoaded && isThemeConfigReady && <ReleaseNotes />}
    </SnackbarProvider>
  );
}
