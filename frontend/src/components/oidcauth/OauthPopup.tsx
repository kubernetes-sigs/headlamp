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

import Button from '@mui/material/Button';
import React, { ReactNode } from 'react';
import { AUTH_STATUS_KEY } from './constants';

interface OauthPopupProps {
  width?: number;
  height?: number;
  url: string;
  title?: string;
  onClose?: () => any;
  onCode: (params: any) => any;
  children?: ReactNode;
  button: typeof Button;
}

const defaultOauthPopupProps = {
  onClose: () => {},
  width: 500,
  height: 500,
  url: '',
  title: '',
};

const OAUTH_POPUP_TIMEOUT_MS = 5 * 60 * 1000;
const OAUTH_POPUP_POLL_INTERVAL_MS = 500;

const OauthPopup: React.FC<OauthPopupProps> = props => {
  const externalWindowRef = React.useRef<Window | null>(null);
  const storageListenerRef = React.useRef<(() => void) | null>(null);
  const popupTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const intervalRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const hasLoggedStorageErrorRef = React.useRef<boolean>(false);

  const cleanupPopup = React.useCallback(
    (closeWindow = false) => {
      const popupWindow = externalWindowRef.current;

      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }

      if (storageListenerRef.current) {
        window.removeEventListener('storage', storageListenerRef.current);
        storageListenerRef.current = null;
      }

      if (popupTimeoutRef.current !== null) {
        clearTimeout(popupTimeoutRef.current);
        popupTimeoutRef.current = null;
      }

      if (closeWindow && popupWindow) {
        popupWindow.close();
        externalWindowRef.current = null;
        return;
      }

      if (popupWindow?.closed) {
        externalWindowRef.current = null;
      }
    },
    [externalWindowRef]
  );

  React.useEffect(() => {
    return () => {
      cleanupPopup(true);
    };
  }, [cleanupPopup]);

  const createPopup = () => {
    const { url, title, width, height, onCode } = { ...defaultOauthPopupProps, ...props };
    const left = window.screenX + ((window.outerWidth - width) as number) / 2;
    const top = window.screenY + ((window.outerHeight - height) as number) / 2.5;

    const windowFeatures = `toolbar=0,scrollbars=1,status=1,resizable=0,location=1,menuBar=0,width=${width},height=${height},top=${top},left=${left}`;

    cleanupPopup(true);
    hasLoggedStorageErrorRef.current = false;

    try {
      localStorage.removeItem(AUTH_STATUS_KEY);
    } catch (e) {
      if (!hasLoggedStorageErrorRef.current) {
        console.error('Error occurred while clearing previous auth status from localStorage', e);
        hasLoggedStorageErrorRef.current = true;
      }
    }

    externalWindowRef.current = window.open(url, title, windowFeatures);

    const consumeAuthStatus = (): boolean => {
      try {
        const authStatus = localStorage.getItem(AUTH_STATUS_KEY);
        if (authStatus) {
          onCode(authStatus);
          localStorage.removeItem(AUTH_STATUS_KEY);
          cleanupPopup(true);
          return true;
        }
      } catch (e) {
        if (!hasLoggedStorageErrorRef.current) {
          console.error('Error occurred while closing auth window', e);
          hasLoggedStorageErrorRef.current = true;
        }
        if (intervalRef.current !== null) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
      }
      return false;
    };

    const storageListener = () => {
      consumeAuthStatus();
    };

    storageListenerRef.current = storageListener;
    window.addEventListener('storage', storageListener);

    if (!externalWindowRef.current) {
      cleanupPopup();
      props.onClose?.();
      return;
    }

    // Safari's ITP suppresses cross-window storage events, so poll localStorage
    // while keeping the listener alive across provider-isolated window.closed.
    intervalRef.current = setInterval(() => {
      consumeAuthStatus();
    }, OAUTH_POPUP_POLL_INTERVAL_MS);

    popupTimeoutRef.current = setTimeout(() => {
      cleanupPopup(true);
      props.onClose?.();
    }, OAUTH_POPUP_TIMEOUT_MS);
  };

  return <props.button onClick={createPopup}>{props.children}</props.button>;
};

export default OauthPopup;
