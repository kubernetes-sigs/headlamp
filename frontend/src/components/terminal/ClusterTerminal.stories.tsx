/*
 * Copyright 2026 The Kubernetes Authors.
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
import { Meta, StoryFn } from '@storybook/react';
import configReducer, { initialState as configInitialState } from '../../redux/configSlice';
import { TestContext } from '../../test';
import ClusterTerminal from './ClusterTerminal';

export default {
  title: 'Terminal/ClusterTerminal',
  component: ClusterTerminal,
} as Meta;

export const NoClusterSelected: StoryFn = () => (
  <TestContext>
    <ClusterTerminal />
  </TestContext>
);

class StoryWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = StoryWebSocket.CONNECTING;
  readonly OPEN = StoryWebSocket.OPEN;
  readonly CLOSING = StoryWebSocket.CLOSING;
  readonly CLOSED = StoryWebSocket.CLOSED;
  binaryType = '';
  bufferedAmount = 0;
  extensions = '';
  protocol = 'base64url.headlamp.connection.k8s.io.configured';
  readyState = StoryWebSocket.CONNECTING;
  url: string;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;

  constructor(url: string | URL) {
    this.url = url.toString();
    queueMicrotask(() => {
      this.readyState = StoryWebSocket.OPEN;
      this.onopen?.(new Event('open'));
      const encoder = new TextEncoder();
      const output = encoder.encode(
        'Welcome to the Headlamp cluster terminal.\r\n' +
          '\r\n' +
          'main@headlamp-terminals:/$ kubectl get nodes\r\n' +
          'NAME           STATUS   ROLES           AGE   VERSION\r\n' +
          'worker-node    Ready    <none>          7d    v1.31.4\r\n' +
          '\r\n' +
          'main@headlamp-terminals:/$ '
      );
      const frame = new Uint8Array(output.length + 1);
      frame.set(output, 1);
      this.onmessage?.(new MessageEvent('message', { data: frame.buffer }));
    });
  }

  close() {
    this.readyState = StoryWebSocket.CLOSED;
  }

  send() {}

  addEventListener() {}
  dispatchEvent() {
    return true;
  }
  removeEventListener() {}
}

const connectedStore = configureStore({
  reducer: {
    config: configReducer,
  },
  preloadedState: {
    config: {
      ...configInitialState,
      clusterTerminalEnabled: true,
      allClusters: {
        main: {
          name: 'main',
          auth_type: 'oidc',
          terminal_enabled: true,
        },
      },
      clusters: {
        main: {
          name: 'main',
          auth_type: 'oidc',
          terminal_enabled: true,
        },
      },
    },
  },
});

function ConnectedTerminal() {
  return (
    <TestContext store={connectedStore}>
      <ClusterTerminal
        appUrl="http://localhost:6006/"
        clusterName="main"
        webSocketConstructor={StoryWebSocket as unknown as typeof WebSocket}
      />
    </TestContext>
  );
}

export const Connected: StoryFn = () => <ConnectedTerminal />;

Connected.parameters = {
  storyshots: {
    waitForState: () => {
      if (
        !document.querySelector('.xterm-accessibility-tree')?.textContent?.includes('worker-node')
      ) {
        throw new Error('Waiting for the connected terminal output to render');
      }
      document.querySelector('.xterm-rows')?.replaceChildren();
    },
  },
};
