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

import { configureStore } from '@reduxjs/toolkit';
import { Meta, StoryFn } from '@storybook/react';
import { http, HttpResponse } from 'msw';
import Node from '../../lib/k8s/node';
import reducers from '../../redux/reducers/reducers';
import { initialAdminSettingsState } from '../../settings/adminSettingsSlice';
import { parseAdminSettings } from '../../settings/parseAdminSettings';
import { API_BASE, TestContext } from '../../test';
import { NodeShellAction } from './NodeShellAction';
import { NODE_DETAILED_DATA } from './storyHelper';

const CLUSTER_NAME = 'minikube';

function createNode(operatingSystem: string) {
  return new Node(
    {
      ...NODE_DETAILED_DATA,
      status: {
        ...NODE_DETAILED_DATA.status,
        nodeInfo: {
          ...NODE_DETAILED_DATA.status.nodeInfo!,
          operatingSystem,
        },
      },
    },
    CLUSTER_NAME
  );
}

function storeWithNodeShell(enabled = true) {
  return configureStore({
    reducer: reducers,
    preloadedState: {
      adminSettings: {
        ...initialAdminSettingsState,
        ...parseAdminSettings({
          defaults: {
            clusters: {
              '*': {
                nodeShellTerminal: {
                  // Lock display mode so persisted cluster_settings in localStorage cannot override story state.
                  isEnabled: { $value: enabled, $display: 'disabled' },
                },
              },
            },
          },
        }),
      },
    },
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({
        serializableCheck: false,
      }),
  });
}

function authHandlers(allowed: boolean, reason = '') {
  return {
    msw: {
      handlers: {
        story: [
          http.post(
            `${API_BASE}/clusters/${CLUSTER_NAME}/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`,
            () => HttpResponse.json({ status: { allowed, reason, code: allowed ? 200 : 403 } })
          ),
        ],
      },
    },
  };
}

interface NodeShellActionStoryProps {
  item: Node | null;
  enabled?: boolean;
}

export default {
  title: 'node/NodeShellAction',
  component: NodeShellAction,
  argTypes: {},
} as Meta<typeof NodeShellAction>;

const Template: StoryFn<NodeShellActionStoryProps> = ({ item, enabled = true }) => (
  <TestContext store={storeWithNodeShell(enabled)}>
    <NodeShellAction item={item} />
  </TestContext>
);

export const Default = Template.bind({});
Default.args = {
  item: createNode('linux'),
};
Default.parameters = authHandlers(true);

export const NonLinuxNode = Template.bind({});
NonLinuxNode.args = {
  item: createNode('windows'),
};
NonLinuxNode.parameters = authHandlers(true);

export const Unauthorized = Template.bind({});
Unauthorized.args = {
  item: createNode('linux'),
};
Unauthorized.parameters = authHandlers(false, 'User cannot exec pods');

export const DisabledInSettings = Template.bind({});
DisabledInSettings.args = {
  item: createNode('linux'),
  enabled: false,
};
DisabledInSettings.parameters = authHandlers(true);
