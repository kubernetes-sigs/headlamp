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
import { TestContext } from '../../../test';
import KubeconfigDownloadDialog, {
  KubeconfigDownloadDialogProps,
} from './KubeconfigDownloadDialog';

export default {
  title: 'home/KubeconfigDownloadDialog',
  component: KubeconfigDownloadDialog,
  argTypes: {
    onClose: { action: 'closed' },
  },
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<KubeconfigDownloadDialogProps> = args => (
  <KubeconfigDownloadDialog {...args} />
);

/** The dialog as it opens: it explains the kubeconfig and that kubelogin is required. */
export const Default = Template.bind({});
Default.args = {
  open: true,
  cluster: 'my-cluster',
};
