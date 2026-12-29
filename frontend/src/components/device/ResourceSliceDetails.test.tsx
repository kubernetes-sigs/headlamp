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
import { MemoryRouter } from 'react-router-dom';
import { TestContext } from '../../test';
import ResourceSliceDetails from './ResourceSliceDetails';

const details = rstest.hoisted(() => ({ extraInfo: undefined as any }));
rstest.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    details.extraInfo = props.extraInfo;
    return null;
  },
}));

it('shows skipped node operations only when provided', () => {
  render(
    <TestContext>
      <MemoryRouter>
        <ResourceSliceDetails name="slice" />
      </MemoryRouter>
    </TestContext>
  );
  const slice = { spec: { pool: {}, skipNodeOperations: ['NodeUnprepareResources'] }, devices: [] };
  expect(details.extraInfo(slice)).toContainEqual({
    name: 'Skipped Node Operations',
    value: 'NodeUnprepareResources',
  });
  expect(details.extraInfo({ ...slice, spec: { pool: {} } })).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'Skipped Node Operations' })])
  );
});
