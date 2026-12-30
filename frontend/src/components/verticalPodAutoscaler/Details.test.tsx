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

import { render } from '@testing-library/react';
import { TestContext } from '../../test';
import VpaDetails from './Details';

const { mockDetailsGrid } = rs.hoisted(() => ({
  mockDetailsGrid: testRunner.fn(),
}));

rs.mock('../../lib/k8s/vpa', () => ({
  default: { kind: 'VerticalPodAutoscaler' },
}));

rs.mock('../common/Link', () => ({
  default: ({ children }: any) => <a href="/reference">{children}</a>,
}));

rs.mock('../common/Label', () => ({
  DateLabel: () => null,
}));

rs.mock('../common/SimpleTable', () => ({
  default: () => null,
}));

rs.mock('../common/SectionBox', () => ({
  default: () => null,
}));

rs.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

describe('VpaDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('renders a raw target reference as plain text after a group mismatch', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-vpa' }}>
        <VpaDetails />
      </TestContext>
    );
    const props = mockDetailsGrid.mock.calls[0][0];
    const reference = props
      .extraInfo({
        referenceObject: null,
        spec: {
          targetRef: {
            apiVersion: 'example.com/v1',
            kind: 'Deployment',
            name: 'custom-deployment',
          },
        },
      })
      .find((field: any) => field.name.includes('Reference'));

    expect(reference.value).toBe('Deployment/custom-deployment');
  });
});
