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

import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DeviceClass from '../../lib/k8s/deviceClass';
import { TestContext } from '../../test';
import DeviceClassDetails from './DeviceClassDetails';
import { DEVICE_CLASS_DUMMY_DATA } from './storyHelper';

const details = rstest.hoisted(() => ({ extraInfo: undefined as any }));
rstest.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    details.extraInfo = props.extraInfo;
    return null;
  },
}));

function capacityRow(deviceClass: DeviceClass) {
  render(
    <TestContext>
      <MemoryRouter>
        <DeviceClassDetails name={deviceClass.getName()} />
      </MemoryRouter>
    </TestContext>
  );
  return details
    .extraInfo(deviceClass)
    .find((row: { name: string }) => row.name === 'Extended Resource Capacity');
}

it('shows the extended-resource capacity request as sorted lines', () => {
  const [base] = DEVICE_CLASS_DUMMY_DATA;
  const row = capacityRow(
    new DeviceClass({
      ...base,
      spec: {
        ...base.spec,
        extendedResourceName: 'example.com/gpu',
        extendedResourceRequest: { capacity: { requests: { memory: '10Gi', cores: '1' } } },
      },
    })
  );

  expect(row.hide).toBe(false);
  render(row.value);
  expect(screen.getByText('cores: 1').nextSibling).toHaveTextContent('memory: 10Gi');
});

it('hides the capacity row when the DeviceClass has no extended-resource request', () => {
  const [base] = DEVICE_CLASS_DUMMY_DATA;
  expect(capacityRow(new DeviceClass(base)).hide).toBe(true);
  expect(
    capacityRow(
      new DeviceClass({
        ...base,
        spec: { ...base.spec, extendedResourceRequest: { capacity: {} } },
      })
    ).hide
  ).toBe(true);
});
