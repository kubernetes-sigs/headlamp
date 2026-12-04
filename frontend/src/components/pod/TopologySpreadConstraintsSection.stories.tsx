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
import { TestContext } from '../../test';
import { TOPOLOGY_SPREAD_CONSTRAINTS } from './storyHelper';
import TopologySpreadConstraintsSection, {
  type TopologySpreadConstraintsSectionProps,
} from './TopologySpreadConstraintsSection';

export default {
  title: 'Pod/TopologySpreadConstraintsSection',
  component: TopologySpreadConstraintsSection,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<TopologySpreadConstraintsSectionProps> = args => (
  <TopologySpreadConstraintsSection {...args} />
);

/** A zone constraint the scheduler must meet, and a node constraint it tries to meet. */
export const ZoneAndNode = Template.bind({});
ZoneAndNode.args = { constraints: TOPOLOGY_SPREAD_CONSTRAINTS };

export const NoConstraints = Template.bind({});
NoConstraints.args = { constraints: [] };
