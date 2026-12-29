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

import { ComponentProps, ReactElement } from 'react';

rstest.mock('@iconify/react', () => ({ Icon: () => null }));
rstest.mock('../../lib/k8s/cluster', () => ({ KubeObject: class KubeObject {} }));
rstest.mock('../../lib/k8s/deployment', () => ({ default: class Deployment {} }));
rstest.mock('../../lib/k8s/pod', () => ({ default: class Pod {} }));
rstest.mock('../../lib/k8s/replicaSet', () => ({ default: class ReplicaSet {} }));
rstest.mock('../../lib/k8s/service', () => ({ default: class Service {} }));
rstest.mock('../../test', () => ({
  API_BASE: 'http://localhost',
  TestContext: ({ children }: { children: ReactElement }) => children,
}));
rstest.mock('../pod/storyHelper', () => ({ podList: [{ metadata: {} }] }));
rstest.mock('./GraphView', () => ({ GraphView: () => null }));

test('BasicExample disables default relation discovery', async () => {
  const { GraphView } = await import('./GraphView');
  const { BasicExample } = await import('./GraphView.stories');
  const story = BasicExample() as ReactElement<{
    children: ReactElement<ComponentProps<typeof GraphView>>;
  }>;
  const graphView = story.props.children;

  expect(graphView.type).toBe(GraphView);
  expect(graphView.props.defaultRelations).toEqual([]);
});
