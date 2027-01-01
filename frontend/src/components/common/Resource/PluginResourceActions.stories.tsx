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

import { Meta, StoryFn } from '@storybook/react';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { TestContext } from '../../../test';
import { PluginResourceActions } from './PluginResourceActions';

export default {
  title: 'Resource/PluginResourceActions',
  component: PluginResourceActions,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<typeof PluginResourceActions> = args => <PluginResourceActions {...args} />;

export const Default = Template.bind({});
Default.args = {
  resource: { kind: 'Deployment', metadata: { name: 'example' } } as KubeObject,
  actions: [
    { id: 'reconcile', label: 'Reconcile', icon: 'mdi:refresh', type: 'primary', action: () => {} },
    { id: 'suspend', label: 'Suspend', icon: 'mdi:pause', action: () => {} },
  ],
};
