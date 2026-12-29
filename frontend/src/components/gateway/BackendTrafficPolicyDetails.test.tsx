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

import { render } from '@testing-library/react';
import { TestContext } from '../../test';
import BackendTrafficPolicyDetails from './BackendTrafficPolicyDetails';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

describe('BackendTrafficPolicyDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('loads the policy from the given cluster', () => {
    render(
      <TestContext>
        <BackendTrafficPolicyDetails name="policy-a" namespace="apps" cluster="cluster-b" />
      </TestContext>
    );

    expect(mockDetailsGrid.mock.calls[0][0]).toMatchObject({
      name: 'policy-a',
      namespace: 'apps',
      cluster: 'cluster-b',
    });
  });
});
