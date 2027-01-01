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
import Pod, { KubePod } from '../../../lib/k8s/pod';
import { TestContext } from '../../../test';
import { podList } from '../../pod/storyHelper';
import { PodGlance } from './PodGlance';

const runningPod = podList.find(pod => pod.metadata.name === 'running') as KubePod;
const failingPod = podList.find(pod => pod.metadata.name === 'imagepullbackoff') as KubePod;
const multiContainerPod = {
  ...runningPod,
  metadata: { ...runningPod.metadata, name: 'multi-container' },
  spec: {
    ...runningPod.spec,
    containers: [
      ...runningPod.spec.containers,
      { name: 'sidecar', image: 'busybox:1.36', imagePullPolicy: 'IfNotPresent' },
    ],
  },
} as KubePod;

export default {
  title: 'ResourceMap/PodGlance',
  component: PodGlance,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<{ pod: Pod }> = args => <PodGlance {...args} />;

export const Running = Template.bind({});
Running.args = {
  pod: new Pod(runningPod),
};

export const MultipleContainers = Template.bind({});
MultipleContainers.args = {
  pod: new Pod(multiContainerPod),
};

export const ImagePullBackOff = Template.bind({});
ImagePullBackOff.args = {
  pod: new Pod(failingPod),
};
