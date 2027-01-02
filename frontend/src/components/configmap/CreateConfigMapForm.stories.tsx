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
import { TestContext } from '../../test';
import CreateConfigMapForm, { CreateConfigMapFormProps } from './CreateConfigMapForm';

export default {
  title: 'configmap/CreateConfigMapForm',
  component: CreateConfigMapForm,
  argTypes: { onChange: { action: 'changed' } },
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<CreateConfigMapFormProps> = args => {
  const [resource, setResource] = React.useState(args.resource);
  return (
    <CreateConfigMapForm
      {...args}
      resource={resource}
      onChange={next => {
        setResource(next);
        args.onChange?.(next);
      }}
    />
  );
};

/** Empty form: just the metadata fields and no data entries yet. */
export const Empty = Template.bind({});
Empty.args = {
  resource: {},
};

/** A few simple key/value entries. */
export const WithData = Template.bind({});
WithData.args = {
  resource: {
    metadata: { name: 'app-config', namespace: 'default', labels: { app: 'my-app' } },
    data: { LOG_LEVEL: 'info', CACHE_TTL: '300' },
  },
};

/** A value that spans several lines, like a config file. */
export const MultilineValue = Template.bind({});
MultilineValue.args = {
  resource: {
    metadata: { name: 'nginx-config', namespace: 'default' },
    data: {
      'nginx.conf':
        'server {\n  listen 80;\n  location / {\n    root /usr/share/nginx/html;\n  }\n}',
      mode: 'production',
    },
  },
};

/** Keys that Kubernetes would reject: shown inline so the user can fix them. */
export const InvalidKeys = Template.bind({});
InvalidKeys.args = {
  resource: {
    metadata: { name: 'bad-keys' },
    data: { 'has space': 'x', 'slash/key': 'y' },
  },
};
