/*
 * Copyright 2026 The Kubernetes Authors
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

import { useEffect } from 'react';
import { getAppUrl } from '../helpers/getAppUrl';
import { getHeadlampWebSocketProtocol } from '../helpers/getHeadlampAPIHeaders';
import { isDevMode } from '../helpers/isDevMode';
import { isElectron } from '../helpers/isElectron';

/** Must match ReloadProtocol in reload_notifier.go. */
const RELOAD_PROTOCOL = 'plugin-reload.headlamp.dev';
const MIN_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;

/**
 * Reloads the page when the backend reports that plugins changed.
 *
 * Cluster requests also carry this signal, in the X-Reload header. This covers
 * pages that make no cluster requests, like Settings. It only runs in the app
 * and in dev mode, where plugins are developed.
 */
export function usePluginReloadSocket() {
  useEffect(() => {
    if (!isElectron() && !isDevMode()) {
      return;
    }

    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = MIN_RECONNECT_DELAY;
    let stopped = false;
    // How many plugin changes the backend had seen when this page last connected.
    let version: number | undefined;

    function reconnectLater() {
      if (stopped) {
        return;
      }
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, MAX_RECONNECT_DELAY);
    }

    function connect() {
      const tokenProtocol = getHeadlampWebSocketProtocol();
      try {
        socket = new WebSocket(
          `${getAppUrl().replace(/^http/, 'ws')}wsPluginReload`,
          tokenProtocol ? [RELOAD_PROTOCOL, tokenProtocol] : [RELOAD_PROTOCOL]
        );
      } catch {
        // The app has no backend address until its port is confirmed.
        reconnectLater();
        return;
      }
      socket.onopen = () => {
        delay = MIN_RECONNECT_DELAY;
      };
      socket.onmessage = event => {
        if (event.data === 'reload') {
          window.location.reload();
          return;
        }
        const current = Number(event.data);
        if (Number.isNaN(current)) {
          return;
        }
        // Plugins changed while this page was disconnected. A lower number only
        // means that the backend restarted.
        if (version !== undefined && current > version) {
          window.location.reload();
        }
        version = current;
      };
      socket.onclose = reconnectLater;
    }

    connect();

    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, []);
}
