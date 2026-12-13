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

import { Meta, StoryFn } from '@storybook/react';
import React from 'react';
import { TestContext } from '../../../test';
import A8RInfo from './A8RInfo';

export default {
  title: 'Resource/A8RInfo',
  component: A8RInfo,
  argTypes: {},
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<typeof A8RInfo> = args => <A8RInfo {...args} />;

export const Default = Template.bind({});
Default.args = {
  annotations: {
    'a8r.io/description': 'Core payment processing service handling transactions',
    'a8r.io/owner': 'Billing Team',
    'a8r.io/repository': 'https://github.com/kubernetes-sigs/headlamp',
    'a8r.io/documentation': 'https://headlamp.dev/docs/latest/',
    'a8r.io/chat': 'https://kubernetes.slack.com/messages/headlamp',
    'a8r.io/bugs': 'https://github.com/kubernetes-sigs/headlamp/issues',
    'a8r.io/logs': 'https://grafana.example.com/logs',
    'a8r.io/uptime': 'https://status.example.com',
  },
};

export const TextOnly = Template.bind({});
TextOnly.args = {
  annotations: {
    'a8r.io/description': 'Backend cluster-local cache broker',
    'a8r.io/owner': 'Platform Infrastructure Team',
    'a8r.io/dependencies': 'etcd, redis-cluster',
  },
};

export const Empty = Template.bind({});
Empty.args = {
  annotations: {},
};
