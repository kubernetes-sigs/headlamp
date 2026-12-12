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

import { useQuery } from '@tanstack/react-query';
import React, { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { Redirect, Route, RouteProps, Switch, useHistory } from 'react-router-dom';
import { getProductName } from '../../helpers/getProductInfo';
import { getCluster, getSelectedClusters } from '../../lib/cluster';
import { useCluster, useClustersConf } from '../../lib/k8s';
import { getClusterAuthQueryState } from '../../lib/k8s/clusterAuthType';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { getDefaultRoutes } from '../../lib/router/getDefaultRoutes';
import { getRoutePath } from '../../lib/router/getRoutePath';
import { getRouteUseClusterURL } from '../../lib/router/getRouteUseClusterURL';
import { NotFoundRoute } from '../../lib/router/notFoundRoute';
import { Route as RouteType } from '../../lib/router/Route';
import { useTypedSelector } from '../../redux/hooks';
import { uiSlice } from '../../redux/uiSlice';
import { testAuthWithRetry } from '../authchooser/testAuthWithRetry';
import ErrorBoundary from '../common/ErrorBoundary';
import ErrorComponent from '../common/ErrorPage';
import { useSidebarItem } from '../Sidebar';

export default function RouteSwitcher(props: { requiresToken: () => boolean }) {
  // The NotFoundRoute always has to be evaluated in the last place.
  const routes = useTypedSelector(state => state.routes.routes);
  const routeFilters = useTypedSelector(state => state.routes.routeFilters);
  const defaultRoutes = Object.values(getDefaultRoutes()).concat(NotFoundRoute);
  const clusters = useClustersConf();
  const filteredRoutes = Object.values(routes)
    .concat(defaultRoutes)
    .filter(
      route =>
        !(
          routeFilters.length > 0 &&
          routeFilters.filter(f => f(route)).length !== routeFilters.length
        ) && !route.disabled
    );

  return (
    <Suspense fallback={null}>
      <Switch>
        {filteredRoutes.map((route, index) =>
          route.name === 'OidcAuth' ? (
            <Route path={route.path} render={() => <RouteComponent route={route} />} key={index} />
          ) : (
            <AuthRoute
              path={getRoutePath(route)}
              sidebar={route.sidebar}
              requiresAuth={!route.noAuthRequired}
              requiresCluster={getRouteUseClusterURL(route)}
              exact={!!route.exact}
              clusters={clusters}
              requiresToken={props.requiresToken}
              children={
                <RouteComponent route={route} key={`${getRoutePath(route)}-${getCluster()}`} />
              }
              key={`${getRoutePath(route)}-${getCluster()}`}
            />
          )
        )}
      </Switch>
    </Suspense>
  );
}

function RouteErrorBoundary(props: { error: Error; route: RouteType }) {
  const { error, route } = props;
  const { t } = useTranslation();
  return (
    <ErrorComponent
      title={t('Uh-oh! Something went wrong.')}
      error={error}
      message={t('translation|Error loading {{ routeName }}', { routeName: route.name })}
    />
  );
}

function RouteComponent({ route }: { route: RouteType }) {
  const { t } = useTranslation();
  const dispatch = useDispatch();
  React.useEffect(() => {
    dispatch(uiSlice.actions.setHideAppBar(route.hideAppBar));
  }, [route.hideAppBar, dispatch]);

  React.useEffect(() => {
    dispatch(uiSlice.actions.setIsFullWidth(route.isFullWidth));
  }, [route.isFullWidth, dispatch]);

  return (
    <PageTitle
      title={t(
        route.name
          ? route.name
          : typeof route.sidebar === 'string'
          ? route.sidebar
          : route.sidebar?.item || ''
      )}
    >
      <ErrorBoundary
        fallback={(props: { error: Error }) => (
          <RouteErrorBoundary error={props.error} route={route} />
        )}
      >
        <route.component />
      </ErrorBoundary>
    </PageTitle>
  );
}

function PageTitle({
  title,
  children,
}: {
  title: string | null | undefined;
  children: React.ReactNode;
}) {
  const cluster = useCluster();

  React.useEffect(() => {
    const productName = getProductName() || 'Headlamp';
    document.title = [cluster, title, productName].filter(Boolean).join(' - ');
  }, [cluster, title]);

  return <>{children}</>;
}

interface AuthRouteProps {
  children: React.ReactNode;
  sidebar: RouteType['sidebar'];
  requiresAuth: boolean;
  requiresCluster: boolean;
  requiresToken: () => boolean;
  [otherProps: string]: any;
}

export function getAuthRedirectRoute(
  currentCluster: string | null,
  clusterConf: {
    auth_type?: string;
    uses_service_account_token?: boolean;
    meta_data?: { hasExecAuth?: boolean };
  } | null,
  isError: boolean,
  isExplicitAuthError: boolean,
  isExecAuthError = false
) {
  if (!currentCluster) {
    return 'chooser';
  }
  if (clusterConf?.auth_type === 'oidc' || clusterConf?.meta_data?.hasExecAuth || isExecAuthError) {
    return 'login';
  }
  if (isError && isExplicitAuthError && !clusterConf?.uses_service_account_token) {
    return 'token';
  }
  return 'login';
}

export function AuthRoute(props: AuthRouteProps) {
  const {
    children,
    sidebar,
    requiresAuth = true,
    requiresCluster = true,
    computedMatch = {},
    ...other
  } = props;

  useSidebarItem(sidebar, computedMatch);
  const cluster = useCluster();
  const config = useTypedSelector(state => state.config);
  const clusters = useClustersConf();
  const { clusterConfig: clusterConf, queryKey: authQueryKey } = getClusterAuthQueryState(
    cluster,
    config,
    clusters
  );
  const configQuery = useQuery({
    queryKey: ['cluster-fetch'],
    queryFn: async () => undefined,
    enabled: false,
  });
  const isConfigPending = configQuery.isPending || configQuery.isFetching;
  const query = useQuery({
    // Public policy and origin only: credential writes reset this cache separately.
    queryKey: authQueryKey,
    queryFn: () => testAuthWithRetry(cluster!),
    enabled: !!cluster && requiresAuth && (!!clusterConf || !isConfigPending),
    retry: 0,
  });

  const currentCluster = getCluster();
  const authError = query.error as any;
  const isExplicitAuthError = [401, 403].includes(authError?.status);

  // Once the cluster successfully accepts the token, clear the flag that marked
  // previous OIDC sign-in as rejected by the API server. See Issue #2848
  React.useEffect(() => {
    if (cluster && clusterConf?.auth_type === 'oidc' && query.isSuccess) {
      try {
        sessionStorage.removeItem(`oidc-login-attempted.${cluster}`);
      } catch {
        // sessionStorage unavailable (e.g. private browsing with strict settings).
      }
    }
  }, [cluster, clusterConf?.auth_type, query.isSuccess]);

  const redirectRoute = getAuthRedirectRoute(
    currentCluster,
    clusterConf ?? null,
    query.isError,
    isExplicitAuthError,
    Boolean(authError?.isExecAuthError)
  );

  function getRenderer({ location }: RouteProps) {
    if (!requiresAuth) {
      return children;
    }

    if (requiresCluster) {
      if (getSelectedClusters().length > 1) {
        // In multi-cluster mode, we do not know if one of them requires a token.
        return children;
      }
    }

    if (query.isSuccess) {
      return children;
    }

    if (query.isError) {
      return (
        <Redirect
          to={{
            pathname: createRouteURL(redirectRoute),
            state: { from: location },
          }}
        />
      );
    }

    return null;
  }

  // If no auth is required for the view, or the token is set up, then
  // render the assigned component. Otherwise redirect to the login route.
  return <Route {...other} render={getRenderer} />;
}

const PreviousRouteContext = React.createContext<number>(0);

export function PreviousRouteProvider({ children }: React.PropsWithChildren<{}>) {
  const history = useHistory();
  const [locationInfo, setLocationInfo] = React.useState<number>(0);

  React.useEffect(() => {
    const unlisten = history.listen((location, action) => {
      if (action === 'PUSH') {
        setLocationInfo(levels => levels + 1);
      } else if (action === 'POP') {
        setLocationInfo(levels => levels - 1);
      }
    });
    return unlisten;
  }, [history]);

  return (
    <PreviousRouteContext.Provider value={locationInfo}>{children}</PreviousRouteContext.Provider>
  );
}

export function useHasPreviousRoute() {
  const routeLevels = React.useContext(PreviousRouteContext);
  return routeLevels >= 1;
}
