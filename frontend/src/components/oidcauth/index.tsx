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

import Typography from '@mui/material/Typography';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useHistory, useLocation } from 'react-router-dom';
import { formatClusterPathParam } from '../../lib/cluster';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { setConfig } from '../../redux/configSlice';
import { useTypedSelector } from '../../redux/hooks';
import { AUTH_STATUS_KEY } from './constants';

const STORAGE_ERROR_MESSAGE =
  'Unable to access browser storage to complete authentication. Please enable cookies and storage in your browser settings and try again.';

const handledAuthUrls = new Set<string>();

export function resetHandledAuthUrls() {
  handledAuthUrls.clear();
}

/** Signals OIDC authentication completion via localStorage for the popup handler or navigates in full-page mode. */
function OIDCAuth() {
  const { search } = useLocation();
  const history = useHistory();
  const dispatch = useDispatch();
  const clusters = useTypedSelector(state => state.config.clusters);
  const params = new URLSearchParams(search);
  const cluster = params.get('cluster');
  const { t } = useTranslation();
  const [runtimeStorageError, setRuntimeStorageError] = useState<{
    search: string;
    message: string;
  } | null>(null);

  // Set by the backend when the login was started from OauthPopup. Not derived from
  // window.opener, which an IdP's Cross-Origin-Opener-Policy can sever.
  const isPopup = params.get('popup') === 'true';
  const storageError = useMemo(() => {
    if (!cluster) {
      return null;
    }
    try {
      if (isPopup) {
        const probeKey = `oidc-storage-check.${cluster}`;
        localStorage.setItem(probeKey, 'true');
        localStorage.removeItem(probeKey);
      } else {
        sessionStorage.setItem(`oidc-login-attempted.${cluster}`, 'true');
      }
      return null;
    } catch {
      return t(STORAGE_ERROR_MESSAGE);
    }
  }, [cluster, isPopup, t]);

  const effectiveStorageError =
    storageError ?? (runtimeStorageError?.search === search ? runtimeStorageError.message : null);

  useEffect(() => {
    if (effectiveStorageError || !cluster || handledAuthUrls.has(search)) {
      return;
    }

    let cancelled = false;

    if (isPopup) {
      try {
        localStorage.setItem(AUTH_STATUS_KEY, 'success');
      } catch (e) {
        console.error('Failed to persist auth status in localStorage', e);
        const message = t(STORAGE_ERROR_MESSAGE);
        queueMicrotask(() => {
          if (!cancelled) {
            setRuntimeStorageError(prev => (prev?.search === search ? prev : { search, message }));
          }
        });
        return () => {
          cancelled = true;
        };
      }
    }

    handledAuthUrls.add(search);

    if (clusters?.[cluster] && clusters[cluster].useToken !== false) {
      const updatedClusters = {
        ...clusters,
        [cluster]: {
          ...clusters[cluster],
          useToken: false,
        },
      };
      dispatch(setConfig({ clusters: updatedClusters }));
    }

    if (!isPopup) {
      let returnUrl = '';
      try {
        returnUrl = sessionStorage.getItem('oidc_return_url') || '';
        if (returnUrl) {
          sessionStorage.removeItem('oidc_return_url');
        }
      } catch (e) {
        console.error('Failed to get return URL from sessionStorage', e);
      }

      if (!returnUrl && cluster) {
        const clusterPath = formatClusterPathParam([cluster]);
        returnUrl =
          createRouteURL('cluster', { clusterPathParam: clusterPath }) || `/c/${clusterPath}/`;
      }

      if (!returnUrl) {
        returnUrl = '/';
      }

      history.replace(returnUrl);
    }

    return () => {
      cancelled = true;
    };
  }, [cluster, clusters, dispatch, effectiveStorageError, history, isPopup, search, t]);

  if (effectiveStorageError) {
    return (
      <Typography color="error" role="alert">
        {effectiveStorageError}
      </Typography>
    );
  }

  return <Typography color="textPrimary">{t('Redirecting to main page…')}</Typography>;
}

export default OIDCAuth;
